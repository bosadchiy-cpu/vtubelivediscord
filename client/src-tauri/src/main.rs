#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod facelink;
mod stream;

use std::{
    collections::BTreeSet,
    fs,
    io::Write,
    path::{Component, Path},
    thread,
    time::{Duration, Instant},
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WindowEvent,
};

const LIVE2D_EXT: [&str; 6] = ["json", "moc3", "png", "jpg", "jpeg", "webp"];

const MAX_MODEL: u64 = 200 * 1024 * 1024; // the server's limit

/// Returns the model bytes to upload: a .vrm as-is, a Live2D model zipped (only the files its model3.json uses).
/// async: runs off the main thread, so reading a big file never freezes the windows.
#[tauri::command(async)]
fn read_model(path: String) -> Result<tauri::ipc::Response, String> {
    let p = Path::new(&path);
    let lower = path.to_lowercase();
    let bytes = if lower.ends_with(".vrm") {
        if fs::metadata(p).map_err(|e| e.to_string())?.len() > MAX_MODEL {
            return Err("Модель больше 200 МБ".into());
        }
        fs::read(p).map_err(|e| e.to_string())?
    } else if lower.ends_with(".model3.json") {
        zip_model(p)?
    } else {
        return Err("Выберите файл .vrm или .model3.json".into());
    };
    Ok(tauri::ipc::Response::new(bytes))
}

/// Files a model3.json refers to (moc, textures, physics, pose, display info, expressions, motions),
/// relative to its folder. Only plain relative paths: nothing absolute, no "..".
fn model_files(json: &serde_json::Value) -> BTreeSet<String> {
    let r = &json["FileReferences"];
    let mut out: Vec<&str> = ["Moc", "Physics", "Pose", "DisplayInfo", "UserData"].iter().filter_map(|k| r[k].as_str()).collect();
    out.extend(r["Textures"].as_array().into_iter().flatten().filter_map(|t| t.as_str()));
    out.extend(r["Expressions"].as_array().into_iter().flatten().filter_map(|e| e["File"].as_str()));
    for list in r["Motions"].as_object().into_iter().flat_map(|m| m.values()) {
        out.extend(list.as_array().into_iter().flatten().filter_map(|x| x["File"].as_str()));
    }
    out.into_iter()
        .map(|s| s.replace('\\', "/"))
        .filter(|s| !s.is_empty() && Path::new(s).components().all(|c| matches!(c, Component::Normal(_))))
        .filter(|s| LIVE2D_EXT.iter().any(|e| s.to_lowercase().ends_with(&format!(".{e}"))))
        .collect()
}

/// Zips the model3.json and exactly the files it uses: never the rest of the folder, which may be
/// Downloads or Desktop with the user's own files.
fn zip_model(model: &Path) -> Result<Vec<u8>, String> {
    use zip::{write::SimpleFileOptions, CompressionMethod};
    let root = model.parent().ok_or("Неверный путь")?;
    let text = fs::read_to_string(model).map_err(|e| e.to_string())?;
    let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| "Файл .model3.json повреждён")?;
    let refs = model_files(&json);
    if !refs.iter().any(|f| f.to_lowercase().ends_with(".moc3")) {
        return Err("В .model3.json нет ссылки на файл .moc3".into());
    }
    let name = model.file_name().and_then(|n| n.to_str()).ok_or("Неверный путь")?.to_string();
    let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let mut total = 0u64;
    let err = |e: zip::result::ZipError| e.to_string();
    for rel in std::iter::once(&name).chain(refs.iter()) {
        let Ok(bytes) = fs::read(root.join(rel)) else {
            if rel.to_lowercase().ends_with(".moc3") || rel == &name {
                return Err(format!("Не найден файл модели: {rel}"));
            }
            continue; // a missing motion or expression should not block the upload
        };
        total += bytes.len() as u64;
        if total > MAX_MODEL {
            return Err("Модель больше 200 МБ".into());
        }
        // Images are already compressed: store them to save CPU.
        let packed = rel.ends_with(".json") || rel.to_lowercase().ends_with(".moc3");
        let method = if packed { CompressionMethod::Deflated } else { CompressionMethod::Stored };
        w.start_file(rel.as_str(), SimpleFileOptions::default().compression_method(method)).map_err(err)?;
        w.write_all(&bytes).map_err(|e| e.to_string())?;
    }
    Ok(w.finish().map_err(err)?.into_inner())
}

/// "Always on top" that also beats the taskbar. The taskbar is a topmost window too, and activating
/// it lifts it above other topmost windows, so a foreground-change hook puts the overlays back on top
/// at that moment (no polling). Off = a normal window, which the taskbar always covers.
#[cfg(windows)]
mod on_top {
    use std::{collections::BTreeMap, sync::Mutex};
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    static OVERLAYS: Mutex<BTreeMap<String, isize>> = Mutex::new(BTreeMap::new()); // label -> HWND of those with "on top" on

    fn place(h: isize, top: bool) {
        let after = if top { HWND_TOPMOST } else { HWND_NOTOPMOST };
        unsafe { SetWindowPos(h as HWND, after, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER) };
    }
    pub fn set(label: &str, h: isize, top: bool) {
        if top {
            OVERLAYS.lock().unwrap().insert(label.into(), h);
        } else {
            clear(label);
        }
        place(h, top);
    }
    pub fn clear(label: &str) {
        OVERLAYS.lock().unwrap().remove(label); // the HWND value may be reused by another window later
    }
    unsafe extern "system" fn on_foreground(_: HWINEVENTHOOK, _: u32, _: HWND, _: i32, _: i32, _: u32, _: u32) {
        let all = OVERLAYS.lock().unwrap().clone(); // not locked while placing: that calls window procedures
        for h in all.into_values() {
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
        on_top::set(window.label(), h.0 as isize, on);
    }
}

/// Forgets a saved "Block" for the camera and the microphone of our page, so the next request asks
/// the user again. Grants nothing by itself.
#[tauri::command(async)] // waits for the main thread, so it must not run on it
fn allow_media(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    {
        use webview2_com::{Microsoft::Web::WebView2::Win32::*, SetPermissionStateCompletedHandler};
        use windows_core::{Interface, HSTRING};
        let err = |e: &dyn std::fmt::Display| format!("Не удалось сбросить запрет камеры и микрофона: {e}");
        let origin = HSTRING::from(window.url().map_err(|e| err(&e))?.origin().ascii_serialization());
        let (tx, rx) = std::sync::mpsc::channel();
        window
            .with_webview(move |w| {
                let reset = || unsafe {
                    let profile = w.controller().CoreWebView2()?.cast::<ICoreWebView2_13>()?.Profile()?.cast::<ICoreWebView2Profile4>()?;
                    for kind in [COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE] {
                        let tx = tx.clone();
                        let done = SetPermissionStateCompletedHandler::create(Box::new(move |r| {
                            let _ = tx.send(r);
                            Ok(())
                        }));
                        profile.SetPermissionState(kind, &origin, COREWEBVIEW2_PERMISSION_STATE_DEFAULT, &done)?;
                    }
                    Ok(())
                };
                if let Err(e) = reset() {
                    let _ = tx.send(Err(e));
                }
            })
            .map_err(|e| err(&e))?;
        for _ in 0..2 {
            rx.recv_timeout(Duration::from_secs(5)).map_err(|e| err(&e))?.map_err(|e| err(&e))?;
        }
    }
    Ok(())
}

/// A dead page process leaves its window blank for ever and wry ignores it. Load the page again, at most
/// once a minute per window; if the browser process behind all windows died, restart the program.
#[cfg(windows)]
fn revive() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, ProcessFailedEventHandler};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SHUTTINGDOWN};
    const PAUSE: Duration = Duration::from_secs(60);
    let start = Instant::now();
    tauri::plugin::Builder::new("revive")
        .on_webview_ready(move |view| {
            let v = view.clone();
            let mut next = start; // no reload before this time
            let _ = view.with_webview(move |w| {
                let failed = ProcessFailedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    unsafe { args.ProcessFailedKind(&mut kind)? };
                    if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                        let (v, at) = (v.clone(), next.max(Instant::now()));
                        next = at + PAUSE;
                        thread::spawn(move || {
                            thread::sleep(at.saturating_duration_since(Instant::now()));
                            let _ = v.reload();
                        });
                    } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED && unsafe { GetSystemMetrics(SM_SHUTTINGDOWN) } == 0 {
                        // Dead right after the start: another start would end the same way.
                        if start.elapsed() < PAUSE { v.app_handle().exit(1) } else { v.app_handle().request_restart() }
                    }
                    Ok(())
                }));
                let _ = unsafe { w.controller().CoreWebView2().and_then(|c| c.add_ProcessFailed(&failed, &mut 0)) };
            });
        })
        .build()
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// To one avatar window; it passes the change on to the others.
fn tell_overlays(app: &AppHandle, event: &str) {
    if let Some(label) = app.webview_windows().into_keys().find(|l| l.starts_with("overlay-")) {
        let _ = app.emit_to(label, event, ());
    }
}

fn main() {
    // The stream's wss:// and the updater's https:// share one process-wide TLS backend.
    #[allow(deprecated)] // only flags missing post-quantum key exchange
    let _ = rustls::crypto::ring::default_provider().install_default();
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(revive());
    builder
        // A second launch (shortcut clicked while the app sits in the tray) just shows the running one.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_main(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(stream::Streams::default())
        .invoke_handler(tauri::generate_handler![read_model, set_on_top, facelink::vmc_send, stream::start_stream, stream::stop_stream, stream::set_stream_fps, allow_media])
        .setup(|app| {
            #[cfg(windows)]
            on_top::install();
            let show = MenuItem::with_id(app, "show", "Открыть Vtubster", true, None::<&str>)?;
            let lock = MenuItem::with_id(app, "lock", "Закрепить / переместить аватар", true, None::<&str>)?;
            let top = MenuItem::with_id(app, "top", "Аватар поверх окон: вкл / выкл", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &lock, &top, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Vtubster")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => show_main(app),
                    "lock" => tell_overlays(app, "overlay-toggle-lock"),
                    "top" => tell_overlays(app, "overlay-toggle-top"),
                    "quit" => {
                        // The page gives the webcam its automatic exposure back.
                        let _ = app.emit_to("main", "quit", ());
                        let app = app.clone();
                        thread::spawn(move || {
                            thread::sleep(Duration::from_millis(500));
                            app.exit(0);
                        });
                    }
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
            WindowEvent::Destroyed => on_top::clear(w.label()),
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("failed to run Vtubster");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn model_zip_takes_only_referenced_files_inside_the_folder() {
        let j = serde_json::json!({ "FileReferences": {
            "Moc": "m.moc3", "Textures": ["tex/0.png", "../secret.png", "C:/Users/x/a.png"],
            "Physics": "p.physics3.json", "Expressions": [{ "File": "e\\smile.exp3.json" }],
            "Motions": { "Idle": [{ "File": "mo/idle.motion3.json", "Sound": "v.wav" }] } } });
        let f = model_files(&j);
        assert_eq!(f.into_iter().collect::<Vec<_>>(), ["e/smile.exp3.json", "m.moc3", "mo/idle.motion3.json", "p.physics3.json", "tex/0.png"]);

        let dir = std::env::temp_dir().join(format!("al-zip-{}", std::process::id()));
        fs::create_dir_all(dir.join("tex")).unwrap();
        fs::write(dir.join("m.model3.json"), j.to_string()).unwrap();
        fs::write(dir.join("m.moc3"), b"MOC3").unwrap();
        fs::write(dir.join("tex/0.png"), b"png").unwrap();
        fs::write(dir.join("private.png"), b"photo").unwrap();
        let zip = zip_model(&dir.join("m.model3.json")).unwrap();
        let names: Vec<String> = zip::ZipArchive::new(std::io::Cursor::new(zip)).unwrap().file_names().map(String::from).collect();
        fs::remove_dir_all(&dir).unwrap();
        assert!(names.contains(&"m.model3.json".to_string()) && names.contains(&"m.moc3".to_string()) && names.contains(&"tex/0.png".to_string()));
        assert!(!names.iter().any(|n| n.contains("private")), "{names:?}");
    }

    /// Needs WebView2: kills the page process of a hidden window and waits for a fresh page.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn a_dead_page_is_loaded_again() {
        let mut cx = tauri::generate_context!();
        cx.config_mut().identifier = "app.avatarlink.test".into();
        cx.config_mut().app.windows.clear();
        let code = tauri::Builder::default()
            .any_thread()
            .plugin(revive())
            .setup(|app| {
                let w = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External("about:blank".parse()?))
                    .visible(false)
                    .data_directory(std::env::temp_dir().join("al-wv"))
                    .build()?;
                let app = app.handle().clone();
                thread::spawn(move || {
                    let ask = |js: &str| {
                        let (tx, rx) = std::sync::mpsc::channel();
                        w.eval_with_callback(js, move |r| { let _ = tx.send(r); }).unwrap();
                        rx.recv_timeout(Duration::from_secs(3)).unwrap_or_default()
                    };
                    let old = ask("window.old = 1");
                    w.with_webview(|w| unsafe {
                        let none = windows_core::w!("{}");
                        w.controller().CoreWebView2().unwrap().CallDevToolsProtocolMethod(windows_core::w!("Page.crash"), none, None).unwrap();
                    }).unwrap();
                    thread::sleep(Duration::from_secs(3));
                    let new = ask("typeof old");
                    println!("before {old}, after {new}");
                    app.exit((old != "1" || new != "\"undefined\"") as i32);
                });
                Ok(())
            })
            .build(cx)
            .unwrap()
            .run_return(|_, _| {});
        assert_eq!(code, 0);
    }
}
