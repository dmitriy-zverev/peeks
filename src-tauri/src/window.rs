use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, LogicalPosition, Manager, WebviewWindow};

static STARTED: AtomicBool = AtomicBool::new(false);

/// Position the window horizontally centered, near the top of the active screen
/// (Spotlight style). The window keeps its top edge, so growing it expands downward.
pub fn position_window(window: &WebviewWindow) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };

    let scale = monitor.scale_factor();
    let monitor_x = monitor.position().x as f64 / scale;
    let monitor_y = monitor.position().y as f64 / scale;
    let monitor_w = monitor.size().width as f64 / scale;
    let monitor_h = monitor.size().height as f64 / scale;

    let win_scale = window.scale_factor().unwrap_or(scale);
    let (win_w, win_h) = window
        .outer_size()
        .map(|s| (s.width as f64 / win_scale, s.height as f64 / win_scale))
        .unwrap_or((720.0, 124.0));

    let x = monitor_x + (monitor_w - win_w) / 2.0;
    let y = monitor_y + (monitor_h - win_h) * 0.16;
    let _ = window.set_position(LogicalPosition::new(x.round(), y.round()));
}

/// Show the main window centered, focus it and tell the frontend to focus the prompt.
pub fn show(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    position_window(&window);
    let _ = window.show();
    let _ = window.set_focus();
    let _ = app.emit("window-shown", ());
}

pub fn show_on_startup(app: &AppHandle) {
    if !STARTED.swap(true, Ordering::SeqCst) {
        show(app);
    }
}

pub fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

pub fn toggle(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let visible = window.is_visible().unwrap_or(false);
    if visible {
        let _ = window.hide();
    } else {
        show(app);
    }
}

#[tauri::command]
pub fn show_main_window(app: AppHandle) {
    show(&app);
}

#[tauri::command]
pub fn hide_main_window(app: AppHandle) {
    hide(&app);
}

#[tauri::command]
pub fn toggle_main_window(app: AppHandle) {
    toggle(&app);
}
