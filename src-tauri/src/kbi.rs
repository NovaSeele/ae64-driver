// Read-only USB keyboard discovery and HID descriptor inspection (DESIGN KBI §5, CONTRACT §4).
// Opens no device during listing; reading opens with desired access 0 only: no command, no
// report and no setting reaches the device (Windows itself may ask it for its maker and product names, a standard USB read).

use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbiListed {
    pub id: String,
    pub vendor_id: u16,
    pub product_id: u16,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbiInterface {
    pub number: u8,
    pub class: Option<u8>,
    pub subclass: Option<u8>,
    pub protocol: Option<u8>,
    pub endpoints: Vec<()>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbiReportSize {
    pub id: u8,
    pub bytes: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbiCollection {
    pub usage_page: u16,
    pub usage: u16,
    pub inputs: Vec<KbiReportSize>,
    pub outputs: Vec<KbiReportSize>,
    pub features: Vec<KbiReportSize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbiDevice {
    pub vendor_id: u16,
    pub product_id: u16,
    pub maker: String,
    pub product: String,
    pub device_version: String,
    pub usb_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbiReadResult {
    pub device: KbiDevice,
    pub interfaces: Vec<KbiInterface>,
    pub collections: Vec<KbiCollection>,
}

// ---------- Pure logic (OS-independent, unit-tested below) ----------

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct UsbInstanceId {
    vendor_id: u16,
    product_id: u16,
    mi: Option<u8>,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ValueCap {
    report_id: u8,
    is_alias: bool,
    is_range: bool,
    usage_min: u16,
    usage_max: u16,
    bit_size: u16,
    report_count: u16,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ButtonCap {
    report_id: u8,
    is_alias: bool,
    bit_field: u16,
    is_range: bool,
    usage_min: u16,
    usage_max: u16,
    report_count: u16,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Default)]
struct TokenRegistry {
    next_id: u64,
    by_instance: HashMap<String, String>,
    by_token: HashMap<String, String>,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl TokenRegistry {
    fn get_or_insert(&mut self, instance_id: &str) -> String {
        let key = instance_id.to_ascii_uppercase();
        if let Some(tok) = self.by_instance.get(&key) {
            return tok.clone();
        }
        self.next_id += 1;
        let tok = format!("k{}", self.next_id);
        self.by_instance.insert(key.clone(), tok.clone());
        self.by_token.insert(tok.clone(), key);
        tok
    }

    fn resolve(&self, token: &str) -> Option<String> {
        self.by_token.get(token).cloned()
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_hex_u16_exact(s: &str) -> Option<u16> {
    if s.len() != 4 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u16::from_str_radix(s, 16).ok()
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_hex_u8_exact(s: &str) -> Option<u8> {
    if s.len() != 2 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u8::from_str_radix(s, 16).ok()
}

#[cfg_attr(not(windows), allow(dead_code))]
fn strip_prefix_ignore_ascii_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let head = s.get(..prefix.len())?;
    if head.eq_ignore_ascii_case(prefix) {
        s.get(prefix.len()..)
    } else {
        None
    }
}

/// Parse a Windows USB device instance ID: `USB\VID_xxxx&PID_xxxx[\...]` or `USB\VID_xxxx&PID_xxxx&MI_xx\...`.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_usb_instance_id(id: &str) -> Option<UsbInstanceId> {
    let mut parts = id.split('\\');
    let enumerator = parts.next()?;
    if !enumerator.eq_ignore_ascii_case("USB") {
        return None;
    }
    let hw = parts.next()?;
    let instance = parts.next()?;
    if instance.is_empty() {
        return None;
    }

    let mut vendor_id = None;
    let mut product_id = None;
    let mut mi = None;

    for token in hw.split('&') {
        if let Some(rest) = strip_prefix_ignore_ascii_case(token, "VID_") {
            vendor_id = parse_hex_u16_exact(rest);
        } else if let Some(rest) = strip_prefix_ignore_ascii_case(token, "PID_") {
            product_id = parse_hex_u16_exact(rest);
        } else if let Some(rest) = strip_prefix_ignore_ascii_case(token, "MI_") {
            // A malformed MI_ token must fail rather than masquerade as a non-MI root node.
            mi = Some(parse_hex_u8_exact(rest)?);
        }
    }

    Some(UsbInstanceId {
        vendor_id: vendor_id?,
        product_id: product_id?,
        mi,
    })
}

/// True for Bluetooth enumerators (`BTH\`, `BTHENUM\`, `BTHLE\`, `BTHLEDEVICE\`), used to stop parent climbing
/// before reaching an internal USB Bluetooth controller.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_bluetooth_instance_id(id: &str) -> bool {
    let enumerator = id.split('\\').next().unwrap_or("");
    enumerator
        .get(..3)
        .is_some_and(|p| p.eq_ignore_ascii_case("BTH"))
}

/// Extract `(class, subclass, protocol)` from `DEVPKEY_Device_CompatibleIds` entries (`USB\Class_xx&SubClass_yy&Prot_zz`).
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_usb_class_from_compat_ids<S: AsRef<str>>(ids: &[S]) -> (Option<u8>, Option<u8>, Option<u8>) {
    let mut best: (Option<u8>, Option<u8>, Option<u8>) = (None, None, None);
    let mut best_score = 0u8;

    for raw in ids {
        let Some(rest) = strip_prefix_ignore_ascii_case(raw.as_ref(), "USB\\") else {
            continue;
        };
        let mut class = None;
        let mut subclass = None;
        let mut protocol = None;
        for token in rest.split('&') {
            if let Some(hex) = strip_prefix_ignore_ascii_case(token, "Class_") {
                class = parse_hex_u8_exact(hex);
            } else if let Some(hex) = strip_prefix_ignore_ascii_case(token, "SubClass_") {
                subclass = parse_hex_u8_exact(hex);
            } else if let Some(hex) = strip_prefix_ignore_ascii_case(token, "Prot_") {
                protocol = parse_hex_u8_exact(hex);
            }
        }
        if class.is_none() {
            continue;
        }
        let score = 1 + u8::from(subclass.is_some()) + u8::from(protocol.is_some());
        if score > best_score {
            best = (class, subclass, protocol);
            best_score = score;
            if score == 3 {
                break;
            }
        }
    }

    best
}

/// Format a USB BCD version word per CONTRACT §1: `major.minor.sub` from `v>>8`, `(v>>4)&15`, `v&15`.
#[cfg_attr(not(windows), allow(dead_code))]
fn format_bcd_version(v: u16) -> String {
    format!("{}.{}.{}", v >> 8, (v >> 4) & 0x0f, v & 0x0f)
}

/// Decode a NUL-terminated (or bounded) UTF-16 buffer to `String`.
#[cfg_attr(not(windows), allow(dead_code))]
fn utf16_nul_to_string(buf: &[u16], max_units: usize) -> String {
    let bounded = &buf[..buf.len().min(max_units)];
    let end = bounded.iter().position(|&c| c == 0).unwrap_or(bounded.len());
    String::from_utf16_lossy(&bounded[..end])
}

/// Decode a Windows `REG_MULTI_SZ` / `DEVPROP_TYPE_STRING_LIST` UTF-16 buffer.
#[cfg_attr(not(windows), allow(dead_code))]
fn utf16_multi_sz_to_strings(buf: &[u16], max_units: usize, max_items: usize) -> Vec<String> {
    let bounded = &buf[..buf.len().min(max_units)];
    let mut out = Vec::new();
    let mut start = 0;
    while start < bounded.len() && out.len() < max_items {
        let rel_end = bounded[start..]
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(bounded.len() - start);
        if rel_end == 0 {
            break;
        }
        out.push(String::from_utf16_lossy(&bounded[start..start + rel_end]));
        start += rel_end + 1;
    }
    out
}

/// Compute payload byte lengths per report ID for one report type (Input/Output/Feature) in a collection.
/// Per CONTRACT §4:
/// - Single report ID for this report type => exact `report_byte_length - 1`.
/// - Multiple report IDs => sum of value and button capability bits rounded up to bytes (clamped to `report_byte_length - 1`).
#[cfg_attr(not(windows), allow(dead_code))]
fn compute_report_sizes(
    report_byte_length: u16,
    value_caps: &[ValueCap],
    button_caps: &[ButtonCap],
) -> Vec<KbiReportSize> {
    if report_byte_length == 0 {
        return Vec::new();
    }
    let max_payload = report_byte_length.saturating_sub(1);
    let mut bits_by_id: BTreeMap<u8, u64> = BTreeMap::new();

    for cap in value_caps {
        if cap.is_alias {
            continue;
        }
        let usages: u64 = if cap.is_range && cap.usage_max >= cap.usage_min {
            u64::from(cap.usage_max - cap.usage_min) + 1
        } else {
            1
        };
        let count = u64::from(cap.report_count.max(1));
        let bits = usages
            .saturating_mul(u64::from(cap.bit_size))
            .saturating_mul(count);
        let entry = bits_by_id.entry(cap.report_id).or_insert(0);
        *entry = entry.saturating_add(bits);
    }

    for cap in button_caps {
        if cap.is_alias {
            continue;
        }
        // HID Main Item BitField bit 1 (0x0002): 1 = Variable (1 bit per button), 0 = Array (index slots).
        let is_variable = (cap.bit_field & 0x0002) != 0;
        let range_len: u64 = if cap.is_range && cap.usage_max >= cap.usage_min {
            u64::from(cap.usage_max - cap.usage_min) + 1
        } else {
            1
        };
        let count = u64::from(cap.report_count.max(1));
        let bits = if is_variable {
            range_len.saturating_mul(count)
        } else {
            // Array item: `ReportCount` slots, each holding an index into the usage range (8 or 16 bits).
            let slot_bits: u64 = if range_len > 256 { 16 } else { 8 };
            slot_bits.saturating_mul(count)
        };
        let entry = bits_by_id.entry(cap.report_id).or_insert(0);
        *entry = entry.saturating_add(bits);
    }

    if bits_by_id.is_empty() {
        return if max_payload > 0 {
            vec![KbiReportSize {
                id: 0,
                bytes: max_payload,
            }]
        } else {
            Vec::new()
        };
    }

    if bits_by_id.len() == 1 {
        let (&id, _) = bits_by_id.iter().next().unwrap();
        return vec![KbiReportSize {
            id,
            bytes: max_payload,
        }];
    }

    bits_by_id
        .into_iter()
        .map(|(id, bits)| {
            let bytes = bits.div_ceil(8).min(u64::from(max_payload)) as u16;
            KbiReportSize { id, bytes }
        })
        .collect()
}

#[cfg_attr(not(windows), allow(dead_code))]
fn tokens() -> &'static Mutex<TokenRegistry> {
    static TOKENS: OnceLock<Mutex<TokenRegistry>> = OnceLock::new();
    TOKENS.get_or_init(|| Mutex::new(TokenRegistry::default()))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn read_lock() -> &'static Mutex<()> {
    static READ_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    READ_LOCK.get_or_init(|| Mutex::new(()))
}

// ---------- Windows implementation ----------

#[cfg(windows)]
mod win {
    use super::*;
    use std::collections::HashSet;
    use std::ffi::c_void;
    use std::mem::{offset_of, size_of, zeroed};
    use std::ptr;

    use windows_sys::core::GUID;
    use windows_sys::Win32::Devices::DeviceAndDriverInstallation::{
        CM_Get_Child, CM_Get_DevNode_PropertyW, CM_Get_Device_IDW, CM_Get_Device_ID_Size,
        CM_Get_Parent, CM_Get_Sibling, CM_Locate_DevNodeW, SetupDiDestroyDeviceInfoList,
        SetupDiEnumDeviceInterfaces, SetupDiGetClassDevsW, SetupDiGetDeviceInterfaceDetailW,
        CM_LOCATE_DEVNODE_NORMAL, CR_BUFFER_SMALL, CR_SUCCESS, DIGCF_DEVICEINTERFACE,
        DIGCF_PRESENT, HDEVINFO, SP_DEVICE_INTERFACE_DATA, SP_DEVICE_INTERFACE_DETAIL_DATA_W,
        SP_DEVINFO_DATA,
    };
    use windows_sys::Win32::Devices::HumanInterfaceDevice::{
        HidD_FreePreparsedData, HidD_GetAttributes, HidD_GetManufacturerString,
        HidD_GetPreparsedData, HidD_GetProductString, HidP_Feature, HidP_GetButtonCaps,
        HidP_GetCaps, HidP_GetValueCaps, HidP_Input, HidP_Output, GUID_DEVINTERFACE_HID,
        HIDD_ATTRIBUTES, HIDP_BUTTON_CAPS, HIDP_CAPS, HIDP_REPORT_TYPE, HIDP_STATUS_SUCCESS,
        HIDP_VALUE_CAPS, PHIDP_PREPARSED_DATA,
    };
    use windows_sys::Win32::Devices::Properties::{
        DEVPKEY_Device_BusReportedDeviceDesc, DEVPKEY_Device_CompatibleIds, DEVPROPTYPE,
        DEVPROP_TYPE_STRING, DEVPROP_TYPE_STRING_LIST,
    };
    use windows_sys::Win32::Foundation::{
        CloseHandle, DEVPROPKEY, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    // GUID_DEVINTERFACE_KEYBOARD = {884b96c3-56ef-11d1-bc8c-00a0c91405dd} (ntddkbd.h).
    const GUID_DEVINTERFACE_KEYBOARD: GUID = GUID {
        data1: 0x884b_96c3,
        data2: 0x56ef,
        data3: 0x11d1,
        data4: [0xbc, 0x8c, 0x00, 0xa0, 0xc9, 0x14, 0x05, 0xdd],
    };

    const MAX_PARENT_DEPTH: usize = 16;
    const MAX_CHILDREN: usize = 64;
    const MAX_INTERFACES: usize = 32;
    const MAX_COLLECTIONS: usize = 64;
    const MAX_ENUM_ITEMS: u32 = 1024;
    const MAX_INSTANCE_ID_U16: usize = 1024;
    const MAX_DEVICE_PATH_U16: usize = 2048;
    const MAX_PROP_BYTES: usize = 16 * 1024;
    const MAX_COMPAT_IDS: usize = 64;
    const MAX_STRING_U16: usize = 256;
    const MAX_CAPS: usize = 1024;

    struct DevInfoSet(HDEVINFO);
    impl Drop for DevInfoSet {
        fn drop(&mut self) {
            unsafe {
                let _ = SetupDiDestroyDeviceInfoList(self.0);
            }
        }
    }

    struct WinHandle(HANDLE);
    impl Drop for WinHandle {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    struct PreparsedData(PHIDP_PREPARSED_DATA);
    impl Drop for PreparsedData {
        fn drop(&mut self) {
            unsafe {
                let _ = HidD_FreePreparsedData(self.0);
            }
        }
    }

    fn open_dev_info_set(interface_guid: &GUID) -> Option<DevInfoSet> {
        let handle = unsafe {
            SetupDiGetClassDevsW(
                interface_guid,
                ptr::null(),
                ptr::null_mut(),
                DIGCF_PRESENT | DIGCF_DEVICEINTERFACE,
            )
        };
        if handle == 0 || handle == INVALID_HANDLE_VALUE as isize {
            None
        } else {
            Some(DevInfoSet(handle))
        }
    }

    fn enum_interface_entries(interface_guid: &GUID, need_path: bool) -> Vec<(u32, Vec<u16>)> {
        let Some(set) = open_dev_info_set(interface_guid) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let path_offset = offset_of!(SP_DEVICE_INTERFACE_DETAIL_DATA_W, DevicePath);

        for index in 0..MAX_ENUM_ITEMS {
            let mut iface_data: SP_DEVICE_INTERFACE_DATA = unsafe { zeroed() };
            iface_data.cbSize = size_of::<SP_DEVICE_INTERFACE_DATA>() as u32;
            let ok = unsafe {
                SetupDiEnumDeviceInterfaces(
                    set.0,
                    ptr::null(),
                    interface_guid,
                    index,
                    &mut iface_data,
                )
            };
            if ok == 0 {
                break;
            }

            let mut required_bytes: u32 = 0;
            unsafe {
                SetupDiGetDeviceInterfaceDetailW(
                    set.0,
                    &iface_data,
                    ptr::null_mut(),
                    0,
                    &mut required_bytes,
                    ptr::null_mut(),
                );
            }
            let min_bytes = size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32;
            let max_bytes = (path_offset + (MAX_DEVICE_PATH_U16 + 1) * 2) as u32;
            if required_bytes < min_bytes || required_bytes > max_bytes {
                continue;
            }

            let word_len = (required_bytes as usize).div_ceil(size_of::<u32>());
            let mut buf = vec![0u32; word_len];
            let detail_ptr = buf.as_mut_ptr().cast::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>();
            unsafe {
                (*detail_ptr).cbSize = size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32;
            }
            let mut devinfo: SP_DEVINFO_DATA = unsafe { zeroed() };
            devinfo.cbSize = size_of::<SP_DEVINFO_DATA>() as u32;

            let ok = unsafe {
                SetupDiGetDeviceInterfaceDetailW(
                    set.0,
                    &iface_data,
                    detail_ptr,
                    required_bytes,
                    ptr::null_mut(),
                    &mut devinfo,
                )
            };
            if ok == 0 {
                continue;
            }

            let path_w = if need_path {
                let tail_bytes = (required_bytes as usize).saturating_sub(path_offset);
                let max_u16 = (tail_bytes / 2).min(MAX_DEVICE_PATH_U16);
                let slice = unsafe {
                    let p = ptr::addr_of!((*detail_ptr).DevicePath) as *const u16;
                    std::slice::from_raw_parts(p, max_u16)
                };
                let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
                let mut v = Vec::with_capacity(end + 1);
                v.extend_from_slice(&slice[..end]);
                v.push(0);
                v
            } else {
                Vec::new()
            };

            out.push((devinfo.DevInst, path_w));
        }

        out
    }

    fn get_device_id(devinst: u32) -> Option<String> {
        let mut len_chars: u32 = 0;
        let cr = unsafe { CM_Get_Device_ID_Size(&mut len_chars, devinst, 0) };
        if cr != CR_SUCCESS || len_chars == 0 || len_chars as usize > MAX_INSTANCE_ID_U16 {
            return None;
        }
        let mut buf = vec![0u16; len_chars as usize + 1];
        let cr = unsafe { CM_Get_Device_IDW(devinst, buf.as_mut_ptr(), buf.len() as u32, 0) };
        if cr != CR_SUCCESS {
            return None;
        }
        Some(utf16_nul_to_string(&buf, MAX_INSTANCE_ID_U16))
    }

    fn get_devnode_prop_u16(
        devinst: u32,
        key: &DEVPROPKEY,
        expected_type: DEVPROPTYPE,
    ) -> Option<Vec<u16>> {
        let mut prop_type: DEVPROPTYPE = 0;
        let mut byte_len: u32 = 0;
        let cr = unsafe {
            CM_Get_DevNode_PropertyW(
                devinst,
                key,
                &mut prop_type,
                ptr::null_mut(),
                &mut byte_len,
                0,
            )
        };
        if (cr != CR_BUFFER_SMALL && cr != CR_SUCCESS)
            || byte_len == 0
            || byte_len as usize > MAX_PROP_BYTES
        {
            return None;
        }
        let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
        let mut actual_bytes = (buf.len() * 2) as u32;
        let cr = unsafe {
            CM_Get_DevNode_PropertyW(
                devinst,
                key,
                &mut prop_type,
                buf.as_mut_ptr().cast::<u8>(),
                &mut actual_bytes,
                0,
            )
        };
        if cr != CR_SUCCESS || prop_type != expected_type {
            return None;
        }
        let units = (actual_bytes as usize / 2).min(buf.len());
        buf.truncate(units);
        Some(buf)
    }

    fn get_bus_reported_desc(devinst: u32) -> Option<String> {
        let buf = get_devnode_prop_u16(
            devinst,
            &DEVPKEY_Device_BusReportedDeviceDesc,
            DEVPROP_TYPE_STRING,
        )?;
        let s = utf16_nul_to_string(&buf, MAX_STRING_U16);
        if s.trim().is_empty() {
            None
        } else {
            Some(s)
        }
    }

    fn get_compatible_ids(devinst: u32) -> Vec<String> {
        let Some(buf) = get_devnode_prop_u16(
            devinst,
            &DEVPKEY_Device_CompatibleIds,
            DEVPROP_TYPE_STRING_LIST,
        ) else {
            return Vec::new();
        };
        utf16_multi_sz_to_strings(&buf, MAX_PROP_BYTES / 2, MAX_COMPAT_IDS)
    }

    /// Climb parents from `start_devinst` to the nearest USB device node `USB\VID_xxxx&PID_xxxx\...` without `&MI_`.
    fn find_usb_device_ancestor(start_devinst: u32) -> Option<(u32, String, UsbInstanceId)> {
        let mut cur = start_devinst;
        for _ in 0..MAX_PARENT_DEPTH {
            if let Some(id) = get_device_id(cur) {
                if is_bluetooth_instance_id(&id) {
                    return None;
                }
                if let Some(parsed) = parse_usb_instance_id(&id) {
                    if parsed.mi.is_none() {
                        return Some((cur, id, parsed));
                    }
                }
            }
            let mut parent: u32 = 0;
            let cr = unsafe { CM_Get_Parent(&mut parent, cur, 0) };
            if cr != CR_SUCCESS || parent == 0 || parent == cur {
                break;
            }
            cur = parent;
        }
        None
    }

    fn locate_present_devnode(instance_id: &str) -> Option<u32> {
        let mut wide: Vec<u16> = instance_id.encode_utf16().collect();
        wide.push(0);
        let mut devinst: u32 = 0;
        let cr = unsafe {
            CM_Locate_DevNodeW(&mut devinst, wide.as_mut_ptr(), CM_LOCATE_DEVNODE_NORMAL)
        };
        if cr == CR_SUCCESS && devinst != 0 {
            Some(devinst)
        } else {
            None
        }
    }

    fn is_descendant_of(start_devinst: u32, target_ancestor: u32) -> bool {
        let mut cur = start_devinst;
        for _ in 0..MAX_PARENT_DEPTH {
            if cur == target_ancestor {
                return true;
            }
            let mut parent: u32 = 0;
            let cr = unsafe { CM_Get_Parent(&mut parent, cur, 0) };
            if cr != CR_SUCCESS || parent == 0 || parent == cur {
                break;
            }
            cur = parent;
        }
        false
    }

    fn read_usb_interfaces(usb_devinst: u32) -> Vec<KbiInterface> {
        let mut by_num: BTreeMap<u8, KbiInterface> = BTreeMap::new();
        let mut child: u32 = 0;
        let mut cr = unsafe { CM_Get_Child(&mut child, usb_devinst, 0) };
        let mut visited = 0usize;

        while cr == CR_SUCCESS && child != 0 && visited < MAX_CHILDREN {
            visited += 1;
            if let Some(child_id) = get_device_id(child) {
                if let Some(parsed) = parse_usb_instance_id(&child_id) {
                    if let Some(mi) = parsed.mi {
                        let compat = get_compatible_ids(child);
                        let (class, subclass, protocol) = parse_usb_class_from_compat_ids(&compat);
                        by_num.entry(mi).or_insert(KbiInterface {
                            number: mi,
                            class,
                            subclass,
                            protocol,
                            endpoints: Vec::new(),
                        });
                    }
                }
            }
            let mut sibling: u32 = 0;
            cr = unsafe { CM_Get_Sibling(&mut sibling, child, 0) };
            child = sibling;
        }

        if by_num.is_empty() {
            let compat = get_compatible_ids(usb_devinst);
            let (class, subclass, protocol) = parse_usb_class_from_compat_ids(&compat);
            return vec![KbiInterface {
                number: 0,
                class,
                subclass,
                protocol,
                endpoints: Vec::new(),
            }];
        }

        by_num.into_values().take(MAX_INTERFACES).collect()
    }

    fn open_hid_metadata_only(path_w: &[u16]) -> Option<WinHandle> {
        let h = unsafe {
            CreateFileW(
                path_w.as_ptr(),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                ptr::null(),
                OPEN_EXISTING,
                0,
                ptr::null_mut(),
            )
        };
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(WinHandle(h))
        }
    }

    fn read_hid_string(
        handle: HANDLE,
        getter: unsafe extern "system" fn(HANDLE, *mut c_void, u32) -> bool,
    ) -> Option<String> {
        let mut buf = [0u16; MAX_STRING_U16];
        let ok = unsafe { getter(handle, buf.as_mut_ptr().cast::<c_void>(), (buf.len() * 2) as u32) };
        if !ok {
            return None;
        }
        let s = utf16_nul_to_string(&buf, MAX_STRING_U16);
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }

    fn read_value_caps(
        ppd: PHIDP_PREPARSED_DATA,
        report_type: HIDP_REPORT_TYPE,
        count: u16,
    ) -> Vec<ValueCap> {
        let capped = (count as usize).min(MAX_CAPS) as u16;
        if capped == 0 {
            return Vec::new();
        }
        let mut raw = vec![unsafe { zeroed::<HIDP_VALUE_CAPS>() }; capped as usize];
        let mut len = capped;
        let status = unsafe { HidP_GetValueCaps(report_type, raw.as_mut_ptr(), &mut len, ppd) };
        if status != HIDP_STATUS_SUCCESS {
            return Vec::new();
        }
        raw.truncate((len as usize).min(raw.len()));
        raw.into_iter()
            .map(|c| {
                let is_range = c.IsRange;
                let (usage_min, usage_max) = unsafe {
                    if is_range {
                        (c.Anonymous.Range.UsageMin, c.Anonymous.Range.UsageMax)
                    } else {
                        (c.Anonymous.NotRange.Usage, c.Anonymous.NotRange.Usage)
                    }
                };
                ValueCap {
                    report_id: c.ReportID,
                    is_alias: c.IsAlias,
                    is_range,
                    usage_min,
                    usage_max,
                    bit_size: c.BitSize,
                    report_count: c.ReportCount,
                }
            })
            .collect()
    }

    fn read_button_caps(
        ppd: PHIDP_PREPARSED_DATA,
        report_type: HIDP_REPORT_TYPE,
        count: u16,
    ) -> Vec<ButtonCap> {
        let capped = (count as usize).min(MAX_CAPS) as u16;
        if capped == 0 {
            return Vec::new();
        }
        let mut raw = vec![unsafe { zeroed::<HIDP_BUTTON_CAPS>() }; capped as usize];
        let mut len = capped;
        let status = unsafe { HidP_GetButtonCaps(report_type, raw.as_mut_ptr(), &mut len, ppd) };
        if status != HIDP_STATUS_SUCCESS {
            return Vec::new();
        }
        raw.truncate((len as usize).min(raw.len()));
        raw.into_iter()
            .map(|c| {
                let is_range = c.IsRange;
                let (usage_min, usage_max) = unsafe {
                    if is_range {
                        (c.Anonymous.Range.UsageMin, c.Anonymous.Range.UsageMax)
                    } else {
                        (c.Anonymous.NotRange.Usage, c.Anonymous.NotRange.Usage)
                    }
                };
                ButtonCap {
                    report_id: c.ReportID,
                    is_alias: c.IsAlias,
                    bit_field: c.BitField,
                    is_range,
                    usage_min,
                    usage_max,
                    report_count: c.ReportCount,
                }
            })
            .collect()
    }

    fn read_collection(handle: HANDLE) -> Option<KbiCollection> {
        let mut raw_ppd: PHIDP_PREPARSED_DATA = 0;
        let ok = unsafe { HidD_GetPreparsedData(handle, &mut raw_ppd) };
        if !ok || raw_ppd == 0 {
            return None;
        }
        let ppd = PreparsedData(raw_ppd);

        let mut caps: HIDP_CAPS = unsafe { zeroed() };
        if unsafe { HidP_GetCaps(ppd.0, &mut caps) } != HIDP_STATUS_SUCCESS {
            return None;
        }

        let in_vals = read_value_caps(ppd.0, HidP_Input, caps.NumberInputValueCaps);
        let in_btns = read_button_caps(ppd.0, HidP_Input, caps.NumberInputButtonCaps);
        let out_vals = read_value_caps(ppd.0, HidP_Output, caps.NumberOutputValueCaps);
        let out_btns = read_button_caps(ppd.0, HidP_Output, caps.NumberOutputButtonCaps);
        let feat_vals = read_value_caps(ppd.0, HidP_Feature, caps.NumberFeatureValueCaps);
        let feat_btns = read_button_caps(ppd.0, HidP_Feature, caps.NumberFeatureButtonCaps);

        Some(KbiCollection {
            usage_page: caps.UsagePage,
            usage: caps.Usage,
            inputs: compute_report_sizes(caps.InputReportByteLength, &in_vals, &in_btns),
            outputs: compute_report_sizes(caps.OutputReportByteLength, &out_vals, &out_btns),
            features: compute_report_sizes(caps.FeatureReportByteLength, &feat_vals, &feat_btns),
        })
    }

    pub(super) fn list_sync() -> Vec<KbiListed> {
        let kbd_entries = enum_interface_entries(&GUID_DEVINTERFACE_KEYBOARD, false);
        // Keyed by uppercase USB device instance ID -> (vendor_id, product_id, name).
        let mut seen: HashMap<String, (u16, u16, String)> = HashMap::new();
        let mut order: Vec<String> = Vec::new();

        for (kbd_devinst, _) in kbd_entries {
            let Some((usb_devinst, usb_id, parsed)) = find_usb_device_ancestor(kbd_devinst) else {
                continue;
            };
            let key = usb_id.to_ascii_uppercase();
            if let Some(entry) = seen.get_mut(&key) {
                if entry.2.is_empty() {
                    if let Some(desc) = get_bus_reported_desc(kbd_devinst) {
                        entry.2 = desc;
                    }
                }
                continue;
            }
            let name = get_bus_reported_desc(usb_devinst)
                .or_else(|| get_bus_reported_desc(kbd_devinst))
                .unwrap_or_default();
            seen.insert(key.clone(), (parsed.vendor_id, parsed.product_id, name));
            order.push(key);
        }

        let mut reg = tokens().lock().unwrap_or_else(|e| e.into_inner());
        let mut listed = Vec::with_capacity(order.len());
        for key in order {
            if let Some((vendor_id, product_id, name)) = seen.remove(&key) {
                let id = reg.get_or_insert(&key);
                listed.push(KbiListed {
                    id,
                    vendor_id,
                    product_id,
                    name,
                });
            }
        }
        listed
    }

    pub(super) fn read_sync(id: &str) -> Result<KbiReadResult, String> {
        let _guard = read_lock().lock().unwrap_or_else(|e| e.into_inner());

        let usb_instance_id = {
            let reg = tokens().lock().unwrap_or_else(|e| e.into_inner());
            reg.resolve(id).ok_or_else(|| "unknown-device".to_string())?
        };

        let usb_devinst =
            locate_present_devnode(&usb_instance_id).ok_or_else(|| "unplugged".to_string())?;
        let parsed = parse_usb_instance_id(&usb_instance_id)
            .ok_or_else(|| "unknown-device".to_string())?;

        let interfaces = read_usb_interfaces(usb_devinst);
        let hid_entries = enum_interface_entries(&GUID_DEVINTERFACE_HID, true);

        let mut attrs: Option<HIDD_ATTRIBUTES> = None;
        let mut maker: Option<String> = None;
        let mut product: Option<String> = None;
        let mut collections: Vec<KbiCollection> = Vec::new();
        let mut opened_count: usize = 0;
        let mut seen_paths: HashSet<Vec<u16>> = HashSet::new();

        for (hid_devinst, path_w) in hid_entries {
            if path_w.len() <= 1
                || !is_descendant_of(hid_devinst, usb_devinst)
                || !find_usb_device_ancestor(hid_devinst)
                    .is_some_and(|(anc, _, _)| anc == usb_devinst)
            {
                continue;
            }
            if !seen_paths.insert(path_w.clone()) {
                continue;
            }
            let Some(handle) = open_hid_metadata_only(&path_w) else {
                continue;
            };
            opened_count += 1;

            if attrs.is_none() {
                let mut a: HIDD_ATTRIBUTES = unsafe { zeroed() };
                a.Size = size_of::<HIDD_ATTRIBUTES>() as u32;
                if unsafe { HidD_GetAttributes(handle.0, &mut a) } {
                    attrs = Some(a);
                }
            }
            if maker.is_none() {
                maker = read_hid_string(handle.0, HidD_GetManufacturerString);
            }
            if product.is_none() {
                product = read_hid_string(handle.0, HidD_GetProductString);
            }
            if collections.len() < MAX_COLLECTIONS {
                if let Some(col) = read_collection(handle.0) {
                    collections.push(col);
                }
            }
        }

        if opened_count == 0 || (collections.is_empty() && attrs.is_none()) {
            return if locate_present_devnode(&usb_instance_id).is_none() {
                Err("unplugged".to_string())
            } else {
                Err("failed".to_string())
            };
        }

        collections.sort_by(|a, b| {
            (a.usage_page, a.usage, &a.inputs, &a.outputs, &a.features).cmp(&(
                b.usage_page,
                b.usage,
                &b.inputs,
                &b.outputs,
                &b.features,
            ))
        });

        let (vendor_id, product_id, version_word) = match attrs {
            Some(a) => (a.VendorID, a.ProductID, a.VersionNumber),
            None => (parsed.vendor_id, parsed.product_id, 0),
        };

        Ok(KbiReadResult {
            device: KbiDevice {
                vendor_id,
                product_id,
                maker: maker.unwrap_or_default(),
                product: product.unwrap_or_default(),
                device_version: format_bcd_version(version_word),
                usb_version: None,
            },
            interfaces,
            collections,
        })
    }
}

#[cfg(not(windows))]
mod win {
    use super::*;

    pub(super) fn list_sync() -> Vec<KbiListed> {
        Vec::new()
    }

    pub(super) fn read_sync(_id: &str) -> Result<KbiReadResult, String> {
        Err("unknown-device".to_string())
    }
}

#[tauri::command]
pub async fn kbi_list() -> Vec<KbiListed> {
    tauri::async_runtime::spawn_blocking(win::list_sync)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn kbi_read(id: String) -> Result<KbiReadResult, String> {
    tauri::async_runtime::spawn_blocking(move || win::read_sync(&id))
        .await
        .map_err(|_| "failed".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_usb_instance_id_handles_root_composite_and_non_usb() {
        assert_eq!(
            parse_usb_instance_id(r"USB\VID_1CA6&PID_1506\00000001"),
            Some(UsbInstanceId {
                vendor_id: 0x1ca6,
                product_id: 0x1506,
                mi: None,
            })
        );
        assert_eq!(
            parse_usb_instance_id(r"usb\vid_046d&pid_c31c&mi_01\7&2a3b4c&0&0001"),
            Some(UsbInstanceId {
                vendor_id: 0x046d,
                product_id: 0xc31c,
                mi: Some(1),
            })
        );
        assert_eq!(
            parse_usb_instance_id(r"USB\VID_1234&PID_ABCD&MI_0F\inst"),
            Some(UsbInstanceId {
                vendor_id: 0x1234,
                product_id: 0xabcd,
                mi: Some(0x0f),
            })
        );
        // Non-USB, malformed, or missing fields
        assert_eq!(parse_usb_instance_id(r"HID\VID_1CA6&PID_1506&MI_00\8&abcd"), None);
        assert_eq!(parse_usb_instance_id(r"BTHENUM\{00001124-0000-1000-8000-00805F9B34FB}\1"), None);
        assert_eq!(parse_usb_instance_id(r"ACPI\PNP0303\4&1234&0"), None);
        assert_eq!(parse_usb_instance_id(r"USB\ROOT_HUB30\4&1234&0"), None);
        assert_eq!(parse_usb_instance_id(r"USB\VID_1CA6&PID_1506"), None);
        assert_eq!(parse_usb_instance_id(r"USB\VID_1CA6&PID_1506\"), None);
        assert_eq!(parse_usb_instance_id(r"USB\VID_1CA6&PID_1506&MI_ZZ\inst"), None);
        assert_eq!(parse_usb_instance_id(r"USB\VID_1CA&PID_1506\inst"), None);
    }

    #[test]
    fn bluetooth_enumerator_detection() {
        assert!(is_bluetooth_instance_id(r"BTH\MS_BTHBRB\7&1234"));
        assert!(is_bluetooth_instance_id(r"BTHENUM\DEV_AABBCC\8&1234"));
        assert!(is_bluetooth_instance_id(r"bthledevice\{00001812}\9&1234"));
        assert!(!is_bluetooth_instance_id(r"USB\VID_1CA6&PID_1506\1"));
        assert!(!is_bluetooth_instance_id(r"HID\VID_1CA6&PID_1506\1"));
    }

    #[test]
    fn parse_compatible_ids_picks_most_specific_usb_class() {
        let full = [
            r"USB\DevClass_00&SubClass_00&Prot_00",
            r"USB\Class_03",
            r"USB\Class_03&SubClass_01",
            r"USB\Class_03&SubClass_01&Prot_01",
        ];
        assert_eq!(parse_usb_class_from_compat_ids(&full), (Some(3), Some(1), Some(1)));

        let partial = [r"usb\class_ff&subclass_0a", r"HID_DEVICE_SYSTEM_KEYBOARD"];
        assert_eq!(parse_usb_class_from_compat_ids(&partial), (Some(0xff), Some(0x0a), None));

        let class_only = [r"USB\Class_03"];
        assert_eq!(parse_usb_class_from_compat_ids(&class_only), (Some(3), None, None));

        let none = [r"USB\COMPOSITE", r"USB\DevClass_EF&SubClass_02&Prot_01"];
        assert_eq!(parse_usb_class_from_compat_ids(&none), (None, None, None));
    }

    #[test]
    fn format_bcd_version_matches_contract() {
        assert_eq!(format_bcd_version(0x0000), "0.0.0");
        assert_eq!(format_bcd_version(0x0123), "1.2.3");
        assert_eq!(format_bcd_version(0x1025), "16.2.5");
        assert_eq!(format_bcd_version(0xffff), "255.15.15");
    }

    #[test]
    fn utf16_decoders_handle_nul_bounds_surrogates_and_multi_sz() {
        let ok: Vec<u16> = "Everglide\0extra".encode_utf16().collect();
        assert_eq!(utf16_nul_to_string(&ok, 64), "Everglide");
        assert_eq!(utf16_nul_to_string(&ok, 4), "Ever");

        // Unterminated buffer is bounded safely.
        let no_nul: Vec<u16> = "ABCDEF".encode_utf16().collect();
        assert_eq!(utf16_nul_to_string(&no_nul, 3), "ABC");

        // Lone surrogate becomes replacement char without panicking.
        let lone = [b'A' as u16, 0xD800, b'B' as u16, 0];
        assert_eq!(utf16_nul_to_string(&lone, 16), "A\u{FFFD}B");

        // Multi-SZ stops at double NUL and respects max_items.
        let mut multi: Vec<u16> = Vec::new();
        multi.extend("USB\\Class_03&SubClass_01&Prot_01".encode_utf16());
        multi.push(0);
        multi.extend("USB\\Class_03".encode_utf16());
        multi.push(0);
        multi.push(0);
        multi.extend("IGNORED".encode_utf16());
        multi.push(0);
        assert_eq!(
            utf16_multi_sz_to_strings(&multi, 256, 16),
            vec!["USB\\Class_03&SubClass_01&Prot_01", "USB\\Class_03"]
        );
        assert_eq!(
            utf16_multi_sz_to_strings(&multi, 256, 1),
            vec!["USB\\Class_03&SubClass_01&Prot_01"]
        );
    }

    #[test]
    fn compute_report_sizes_single_id_uses_exact_caps_length() {
        // Boot keyboard: 8 modifier bits + 8 constant pad bits + 6*8 array bits = 8 payload bytes (InputReportByteLength = 9).
        let buttons = [
            ButtonCap {
                report_id: 0,
                is_alias: false,
                bit_field: 0x02, // Variable
                is_range: true,
                usage_min: 0xe0,
                usage_max: 0xe7,
                report_count: 1,
            },
            ButtonCap {
                report_id: 0,
                is_alias: false,
                bit_field: 0x00, // Array
                is_range: true,
                usage_min: 0x00,
                usage_max: 0x65,
                report_count: 6,
            },
        ];
        // Even though data caps sum to 56 bits (7 bytes), single-ID rule uses exact 9 - 1 = 8.
        assert_eq!(
            compute_report_sizes(9, &[], &buttons),
            vec![KbiReportSize { id: 0, bytes: 8 }]
        );

        // No reports when ReportByteLength is 0.
        assert_eq!(compute_report_sizes(0, &[], &buttons), vec![]);

        // Empty caps with non-empty report falls back to id 0 with report_byte_length - 1.
        assert_eq!(
            compute_report_sizes(65, &[], &[]),
            vec![KbiReportSize { id: 0, bytes: 64 }]
        );
    }

    #[test]
    fn compute_report_sizes_multiple_ids_values_variable_and_array_buttons() {
        let values = [
            // Report ID 2: 3 axes (UsageMin..=UsageMax) of 16 bits = 48 bits = 6 bytes.
            ValueCap {
                report_id: 2,
                is_alias: false,
                is_range: true,
                usage_min: 0x30,
                usage_max: 0x32,
                bit_size: 16,
                report_count: 1,
            },
            // Report ID 5: vendor raw 64-byte payload (NotRange, 8-bit x 64 = 512 bits = 64 bytes).
            ValueCap {
                report_id: 5,
                is_alias: false,
                is_range: false,
                usage_min: 0x01,
                usage_max: 0x01,
                bit_size: 8,
                report_count: 64,
            },
            // Alias must not double-count bits.
            ValueCap {
                report_id: 5,
                is_alias: true,
                is_range: false,
                usage_min: 0x02,
                usage_max: 0x02,
                bit_size: 8,
                report_count: 64,
            },
        ];
        let buttons = [
            // Report ID 1: 8 variable modifiers (8 bits) + 6-key array 0..=0x65 (6 * 8 = 48 bits) => 56 bits = 7 bytes.
            ButtonCap {
                report_id: 1,
                is_alias: false,
                bit_field: 0x02,
                is_range: true,
                usage_min: 0xe0,
                usage_max: 0xe7,
                report_count: 1,
            },
            ButtonCap {
                report_id: 1,
                is_alias: false,
                bit_field: 0x00,
                is_range: true,
                usage_min: 0x00,
                usage_max: 0x65,
                report_count: 6,
            },
            // Report ID 3: Consumer 16-bit array 0..=0x029C (range > 256 -> 16-bit slot x 1 = 2 bytes).
            ButtonCap {
                report_id: 3,
                is_alias: false,
                bit_field: 0x00,
                is_range: true,
                usage_min: 0x0000,
                usage_max: 0x029c,
                report_count: 1,
            },
            // Report ID 4: 9 variable buttons (NotRange with ReportCount = 9) => 9 bits -> rounds up to 2 bytes.
            ButtonCap {
                report_id: 4,
                is_alias: false,
                bit_field: 0x02,
                is_range: false,
                usage_min: 0x01,
                usage_max: 0x01,
                report_count: 9,
            },
        ];

        assert_eq!(
            compute_report_sizes(65, &values, &buttons),
            vec![
                KbiReportSize { id: 1, bytes: 7 },
                KbiReportSize { id: 2, bytes: 6 },
                KbiReportSize { id: 3, bytes: 2 },
                KbiReportSize { id: 4, bytes: 2 },
                KbiReportSize { id: 5, bytes: 64 },
            ]
        );
    }

    #[test]
    fn compute_report_sizes_handles_malformed_ranges_and_clamps_to_max() {
        let values = [
            ValueCap {
                report_id: 1,
                is_alias: false,
                is_range: true,
                usage_min: 0x50,
                usage_max: 0x10, // reversed range: treated as 1 usage, no underflow
                bit_size: 8,
                report_count: 1,
            },
            ValueCap {
                report_id: 2,
                is_alias: false,
                is_range: false,
                usage_min: 1,
                usage_max: 1,
                bit_size: u16::MAX,
                report_count: u16::MAX, // huge bits: saturates and clamps to report_byte_length - 1
            },
        ];
        assert_eq!(
            compute_report_sizes(17, &values, &[]),
            vec![
                KbiReportSize { id: 1, bytes: 1 },
                KbiReportSize { id: 2, bytes: 16 },
            ]
        );
    }

    #[test]
    fn token_registry_is_stable_case_insensitive_and_opaque() {
        let mut reg = TokenRegistry::default();
        let a = reg.get_or_insert(r"USB\VID_1CA6&PID_1506\0001");
        let a_again = reg.get_or_insert(r"usb\vid_1ca6&pid_1506\0001");
        let b = reg.get_or_insert(r"USB\VID_046D&PID_C31C\0002");

        assert_eq!(a, "k1");
        assert_eq!(a_again, "k1");
        assert_eq!(b, "k2");
        assert_eq!(
            reg.resolve("k1").as_deref(),
            Some(r"USB\VID_1CA6&PID_1506\0001")
        );
        assert_eq!(reg.resolve("k99"), None);
        assert_eq!(reg.resolve(r"USB\VID_1CA6&PID_1506\0001"), None);
    }

    #[test]
    fn serde_json_shape_matches_contract() {
        let listed = KbiListed {
            id: "k1".into(),
            vendor_id: 0x1ca6,
            product_id: 0x1506,
            name: "AE64 Max".into(),
        };
        let v = serde_json::to_value(&listed).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "id": "k1",
                "vendorId": 0x1ca6,
                "productId": 0x1506,
                "name": "AE64 Max"
            })
        );

        let read = KbiReadResult {
            device: KbiDevice {
                vendor_id: 0x1ca6,
                product_id: 0x1506,
                maker: "Everglide".into(),
                product: "AE64 Max".into(),
                device_version: "1.0.0".into(),
                usb_version: None,
            },
            interfaces: vec![KbiInterface {
                number: 0,
                class: Some(3),
                subclass: Some(1),
                protocol: Some(1),
                endpoints: vec![],
            }],
            collections: vec![KbiCollection {
                usage_page: 0xffb0,
                usage: 0x0001,
                inputs: vec![KbiReportSize { id: 0, bytes: 64 }],
                outputs: vec![KbiReportSize { id: 0, bytes: 64 }],
                features: vec![],
            }],
        };
        let v = serde_json::to_value(&read).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "device": {
                    "vendorId": 0x1ca6,
                    "productId": 0x1506,
                    "maker": "Everglide",
                    "product": "AE64 Max",
                    "deviceVersion": "1.0.0",
                    "usbVersion": null
                },
                "interfaces": [{
                    "number": 0,
                    "class": 3,
                    "subclass": 1,
                    "protocol": 1,
                    "endpoints": []
                }],
                "collections": [{
                    "usagePage": 0xffb0,
                    "usage": 1,
                    "inputs": [{ "id": 0, "bytes": 64 }],
                    "outputs": [{ "id": 0, "bytes": 64 }],
                    "features": []
                }]
            })
        );
    }

    #[test]
    fn unknown_token_returns_unknown_device_without_touching_hardware() {
        assert_eq!(win::read_sync("not-a-valid-token"), Err("unknown-device".into()));
    }

    #[test]
    #[ignore]
    fn live_kbi_list_opens_no_device() {
        let items = win::list_sync();
        for item in &items {
            assert!(item.id.starts_with('k'));
            assert!(item.vendor_id != 0);
            assert!(item.product_id != 0);
        }
    }
}
