// Hides the console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod kbi;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;

// The page talks to the keyboard itself (WebHID) for all configuration and firmware work. The shell adds two narrow
// capabilities: (1) window close hold while a firmware or calibration session runs (DESIGN FW §3.4), and (2) read-only
// USB keyboard listing and HID descriptor inspection before connecting (DESIGN KBI §5; opens with access 0 only, no
// command and no setting).
// Note (DESIGN DUP §4): HOLD_CLOSE only intercepts window close requests; it does not stop tauri-plugin-updater's
// process exit during install. The page checks that it is safe before calling install().
static HOLD_CLOSE: AtomicBool = AtomicBool::new(false);

/// The page's firmware session started (true) or ended (false).
#[tauri::command]
fn hold_close(on: bool) {
    HOLD_CLOSE.store(on, Ordering::SeqCst);
}

/// "Close anyway" in the page's dialog.
#[tauri::command]
fn force_close(window: tauri::Window) {
    HOLD_CLOSE.store(false, Ordering::SeqCst);
    let _ = window.close();
}

/// Returns "installed" for an NSIS-installed build, else "portable".
#[tauri::command]
fn install_kind() -> &'static str {
    if matches!(
        tauri::utils::platform::bundle_type(),
        Some(tauri::utils::config::BundleType::Nsis)
    ) {
        "installed"
    } else {
        "portable"
    }
}

fn main() {
    tauri::Builder::default()
        // open_url is scoped in capabilities/default.json to the Firmware page's maker link
        // (https://hub.xsyd.top/storage/firmware/*) and the portable app's latest release page
        // (https://github.com/NovaSeele/ae64-driver/releases/latest). No automatic link handling: the page calls it itself.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            hold_close,
            force_close,
            install_kind,
            kbi::kbi_list,
            kbi::kbi_read,
        ])
        // A page (re)load starts without a session: release the hold, so a webview that reloaded mid-session can still be
        // closed (FW review FW-2). The page also calls hold_close(false) at start-up.
        .on_page_load(|_webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                HOLD_CLOSE.store(false, Ordering::SeqCst);
            }
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if HOLD_CLOSE.load(Ordering::SeqCst) {
                    api.prevent_close();
                    if let Some(w) = window.app_handle().get_webview_window(window.label()) {
                        let _ = w.eval("window.dispatchEvent(new Event('ae64:close-blocked'))");
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running EverDriver");
}
