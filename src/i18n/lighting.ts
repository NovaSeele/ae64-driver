// Strings for the lighting area (Vietnamese UI, English technical terms). Keys are prefixed 'lighting.'.
export const lightingVi = {
  // Navigation & tabs
  'lighting.tabKeys': 'Bàn phím',
  'lighting.tabStrip': 'Dải đèn viền',
  'lighting.tabKeysSub': 'LED trên và dưới mỗi phím',
  'lighting.tabStripSub': '{n} LED quanh viền bàn phím',
  // Another keyboard: where its strip sits is not known (the AE64's is on the case edge).
  'lighting.tabStripGeneric': 'Dải đèn',
  'lighting.tabStripSubGeneric': '{n} LED, vị trí chưa rõ',
  'lighting.tabStripSubUnknown': 'Vị trí LED chưa rõ',
  'lighting.tabsLabel': 'Chọn vùng điều khiển đèn',
  'lighting.ringLabel': 'Dải đèn viền, 38 LED',
  'lighting.ledLabel': 'LED {n}, {side}',
  'lighting.sideTop': 'cạnh trên',
  'lighting.sideRight': 'cạnh phải',
  'lighting.sideBottom': 'cạnh dưới',
  'lighting.sideLeft': 'cạnh trái',

  // Live preview
  'lighting.livePreview': 'Xem trực tiếp',
  'lighting.livePreviewHint': 'Đọc liên tục từ bàn phím (tới ~60 Hz)',
  'lighting.liveStatus': 'Trực tiếp',
  'lighting.simStatus': 'Mô phỏng',
  'lighting.pausedStatus': 'Tạm dừng',
  'lighting.liveError': 'Lỗi đọc',

  // Power / Open mode
  'lighting.powerTitle': 'Chế độ bật đèn',
  'lighting.modeOff': 'Tắt',
  'lighting.modeBottom': 'Phía dưới',
  'lighting.modeTop': 'Phía trên',
  'lighting.modeBoth': 'Cả hai',
  'lighting.modeOn': 'Bật',
  'lighting.readOnly': 'Bo mạch không nằm trong danh sách được phép ghi: chỉ xem, không thể chỉnh đèn.',
  'lighting.powerHintKeys': 'Mỗi phím có LED phía dưới và phía trên; chọn phía nào sáng.',
  'lighting.powerHintStrip': 'Bật hoặc tắt dải đèn viền.',
  'lighting.powerHintKeysGeneric': 'Bật hoặc tắt đèn phím.',
  'lighting.powerHintStripGeneric': 'Bật hoặc tắt dải đèn.',
  'lighting.powerOffHint': 'Đèn đang tắt. Bật lại ở “Chế độ bật đèn” để chỉnh hiệu ứng, độ sáng và màu.',

  // Effects
  'lighting.effectsTitle': 'Hiệu ứng ánh sáng',
  'lighting.effectsShort': 'Hiệu ứng',
  'lighting.effectsDesc': 'Chọn kiểu chiếu sáng cho vùng đang chọn.',
  'lighting.demoSimNote': 'Demo: khung xem trước chỉ mô phỏng chuyển động để bạn thấy hiệu ứng, độ sáng, tốc độ, hướng và màu thay đổi thế nào. Trên bàn phím thật, khung này đọc đèn trực tiếp từ phím nên hiệu ứng có thể trông khác.',
  'lighting.effectN': 'Hiệu ứng {n}',

  // Effect previews (FXP): the buttons' view, the "Xem thử" preview on the big keyboard
  'lighting.fx.view': 'Hình minh hoạ',
  'lighting.fx.viewOff': 'Tắt',
  'lighting.fx.viewLite': 'Sơ lược',
  'lighting.fx.viewDetail': 'Chi tiết',
  'lighting.fx.viewTip': 'Cách vẽ các nút hiệu ứng. Ở Sơ lược và Chi tiết, rê chuột lên một nút hoặc Tab tới nút đó để xem thử trên bàn phím phía trên; Tắt chỉ hiện số, không xem thử. Chỉ khi bấm chọn mới ghi vào phím.',
  'lighting.fx.gridHint': 'Rê chuột hoặc Tab tới một hiệu ứng để xem thử trên bàn phím. Bấm để chọn.',
  'lighting.fx.gridHintOff': 'Bấm vào một hiệu ứng để chọn. Muốn xem thử trước khi chọn, đổi Hình minh hoạ sang Sơ lược hoặc Chi tiết.',
  'lighting.fx.unknown': 'Chưa rõ',
  'lighting.fx.noPreview': 'Chưa có hình xem trước: chưa rõ hiệu ứng này trông thế nào trên phím thật.',
  'lighting.fx.trying': 'Đang xem thử {label}: mô phỏng, chưa ghi vào phím',
  'lighting.fx.tryingNone': 'Hiệu ứng {n} chưa có hình xem trước',
  'lighting.liveBadge.try': 'Xem thử',

  // Tuning (Brightness, Speed, Direction)
  'lighting.tuningShort': 'Điều chỉnh',
  'lighting.brightness': 'Độ sáng',
  'lighting.speed': 'Tốc độ',
  'lighting.direction': 'Hướng chuyển động',
  'lighting.directionShort': 'Hướng',
  'lighting.directionForward': 'Tiến',
  'lighting.directionBackward': 'Lùi',

  // Palette
  'lighting.paletteTitle': 'Bảng màu',
  'lighting.paletteDesc': '8 màu firmware. Ô 0 là Cầu vồng; các ô 1–7 có thể chỉnh màu tuỳ ý.',
  'lighting.rainbow': 'Cầu vồng',
  'lighting.rainbowSlot': 'RGB Cầu vồng',
  'lighting.paletteSlot': 'Màu {n}',
  'lighting.rainbowHint': 'Chế độ cầu vồng được firmware tính toán tự động qua dải phổ.',
  'lighting.editColorBtn': 'Sửa màu…',
  'lighting.editColorAria': 'Sửa màu {n}',
  'lighting.editColorTitle': 'Sửa màu {n} · Bảng màu {area}',

  // Per-key custom colors
  'lighting.perKeyTitle': 'Màu riêng từng phím',
  'lighting.perKeyDesc': 'Chọn phím trên bàn phím để gán màu tĩnh ghi đè lên hiệu ứng nền.',
  'lighting.pickColor': 'Chọn màu',
  'lighting.applyKeysN': 'Áp dụng cho {count} phím',
  'lighting.applyLedsN': 'Áp dụng cho {count} LED',
  'lighting.applyColor': 'Áp dụng màu',
  'lighting.clearShort': 'Xoá màu',
  'lighting.clearAll': 'Xoá tất cả màu riêng…',
  'lighting.clearAllN': 'Xoá tất cả màu riêng ({count})…',
  'lighting.clearKeyColor': 'Xoá màu phím đã chọn',
  'lighting.clearAllKeyColors': 'Xoá tất cả màu riêng',
  'lighting.confirmClearKeysTitle': 'Xoá tất cả màu riêng của phím?',
  'lighting.confirmClearKeysBody': 'Mọi phím sẽ quay lại theo hiệu ứng nền. Có thể hoàn tác bằng Ctrl+Z.',
  'lighting.spaceNote': 'Phím Space chiếm 5 bóng LED trên mạch; màu được áp dụng đồng bộ cho cả 5 bóng.',

  // Strip custom colors
  'lighting.stripHint': 'Click một LED trên viền để chọn hoặc bỏ chọn',
  'lighting.stripCustomTitle': 'Màu riêng từng LED viền',
  'lighting.stripCustomDesc': 'Gán màu tĩnh riêng cho từng bóng LED trên dải viền 38 bóng.',
  'lighting.selectedLedNone': 'Chưa chọn LED',
  'lighting.selectedLedOne': 'Đã chọn 1 LED',
  'lighting.selectedLeds': 'Đã chọn {count} LED',
  'lighting.selectTop': 'Cạnh trên',
  'lighting.selectBottom': 'Cạnh dưới',
  'lighting.selectLeft': 'Cạnh trái',
  'lighting.selectRight': 'Cạnh phải',
  'lighting.clearStripColor': 'Xoá màu LED đã chọn',
  'lighting.clearAllStripColors': 'Xoá tất cả màu LED',
  'lighting.confirmClearStripTitle': 'Xoá tất cả màu riêng của LED viền?',
  'lighting.confirmClearStripBody': 'Mọi LED trên dải viền sẽ quay lại theo hiệu ứng nền. Có thể hoàn tác bằng Ctrl+Z.',

  // Loading & status
  'lighting.loading': 'Đang đọc cấu hình đèn…',
  'lighting.loadFailed': 'Không thể đọc cấu hình đèn',
  'lighting.reload': 'Đọc lại',

  // Sync labels for history / status
  'lighting.syncBase': 'Đổi cài đặt đèn ({area})',
  'lighting.syncPalette': 'Đổi bảng màu ({area})',
  'lighting.syncMatrix': 'Đổi màu riêng ({area})',
  'lighting.showsLive': 'màu LED đọc từ phím',
  'lighting.showsSim': 'màu LED mô phỏng',
  'lighting.showsSaved': 'màu LED theo cài đặt',
  'lighting.showsOwn': 'màu riêng',
} as const;
