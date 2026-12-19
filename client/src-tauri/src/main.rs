#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod facelink;
mod stream;

use std::{fs, io::Write, path::Path};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WindowEvent,
};

const LIVE2D_EXT: [&str; 6] = ["json", "moc3", "png", "jpg", "jpeg", "webp"];

/// Returns the model bytes to upload: a .vrm as-is, a Live2D model folder zipped (only the files a renderer needs).
#[tauri::command]
fn read_model(path: String) -> Result<tauri::ipc::Response, String> {
    let p = Path::new(&path);
    let lower = path.to_lowercase();
    let bytes = if lower.ends_with(".vrm") {
        fs::read(p).map_err(|e| e.to_string())?
    } else if lower.ends_with(".model3.json") {
        zip_dir(p.parent().ok_or("Неверный путь")?).map_err(|e| e.to_string())?
    } else {
        return Err("Выберите файл .vrm или .model3.json".into());
    };
    Ok(tauri::ipc::Response::new(bytes))
}

fn zip_dir(root: &Path) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    use zip::{write::SimpleFileOptions, CompressionMethod};
    let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for e in fs::read_dir(&dir)? {
            let path = e?.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let ext = path.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
            if !LIVE2D_EXT.contains(&ext.as_str()) {
                continue;
            }
            // Images are already compressed: store them to save CPU.
            let method = if ext == "json" || ext == "moc3" { CompressionMethod::Deflated } else { CompressionMethod::Stored };
            let rel = path.strip_prefix(root)?.to_string_lossy().replace('\\', "/");
            w.start_file(rel, SimpleFileOptions::default().compression_method(method))?;
            w.write_all(&fs::read(&path)?)?;
        }
    }
    Ok(w.finish()?.into_inner())
}

/// "Always on top" that also beats the taskbar. The taskbar is a topmost window too, and activating
/// it lifts it above other topmost windows, so a foreground-change hook puts the overlay back on top
/// at that moment (no polling). Off = a normal window, which the taskbar always covers.
#[cfg(windows)]
mod on_top {
    use std::sync::atomic::{AtomicIsize, Ordering::Relaxed};
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    static OVERLAY: AtomicIsize = AtomicIsize::new(0); // overlay HWND while "on top" is on, else 0

    fn place(h: isize, top: bool) {
        let after = if top { HWND_TOPMOST } else { HWND_NOTOPMOST };
        unsafe { SetWindowPos(h as HWND, after, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER) };
    }
    pub fn set(h: isize, top: bool) {
        OVERLAY.store(if top { h } else { 0 }, Relaxed);
        place(h, top);
    }
    pub fn clear() {
        OVERLAY.store(0, Relaxed); // the HWND value may be reused by another window later
    }
    unsafe extern "system" fn on_foreground(_: HWINEVENTHOOK, _: u32, _: HWND, _: i32, _: i32, _: u32, _: u32) {
        let h = OVERLAY.load(Relaxed);
        if h != 0 {
            place(h, true);
        }
    }
    /// Must run on the main thread: out-of-context events are delivered through its message loop.
    pub fn install() {
        unsafe { SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, std::ptr::null_mut(), Some(on_foreground), 0, 0, WINEVENT_OUTOFCONTEXT) };
    }
}

#[tauri::command]
fn set_on_top(window: tauri::WebviewWindow, on: bool) {
    #[cfg(windows)]
    if let Ok(h) = window.hwnd() {
        on_top::set(h.0 as isize, on);
    }
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(stream::Streams::default())
        .invoke_handler(tauri::generate_handler![read_model, set_on_top, facelink::vmc_send, stream::start_stream, stream::stop_stream])
        .setup(|app| {
            #[cfg(windows)]
            on_top::install();
            let show = MenuItem::with_id(app, "show", "Открыть Avatar Link", true, None::<&str>)?;
            let lock = MenuItem::with_id(app, "lock", "Закрепить / переместить аватар", true, None::<&str>)?;
            let top = MenuItem::with_id(app, "top", "Аватар поверх окон: вкл / выкл", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &lock, &top, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Avatar Link")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => show_main(app),
                    "lock" => {
                        let _ = app.emit_to("overlay", "overlay-toggle-lock", ());
                    }
                    "top" => {
                        let _ = app.emit_to("overlay", "overlay-toggle-top", ());
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        // Closing the main window keeps streaming/watching running from the tray.
        .on_window_event(|w, e| match e {
            WindowEvent::CloseRequested { api, .. } if w.label() == "main" => {
                api.prevent_close();
                let _ = w.hide();
            }
            #[cfg(windows)]
            WindowEvent::Destroyed if w.label() == "overlay" => on_top::clear(),
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("failed to run Avatar Link");
}
