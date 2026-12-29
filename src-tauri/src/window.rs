use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewWindow};

pub const WINDOW_WIDTH: f64 = 720.0;
const DEFAULT_WINDOW_HEIGHT: f64 = 126.0;

static STARTED: AtomicBool = AtomicBool::new(false);

/// Center the window on the active screen. `height_override` lets the resize
/// animation pass the exact logical height so the window stays centered while
/// it grows or shrinks.
pub fn position_window(window: &WebviewWindow, height_override: Option<f64>) {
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
        .map(|s| {
            (
                WINDOW_WIDTH,
                height_override.unwrap_or(s.height as f64 / win_scale),
            )
        })
        .unwrap_or((
            WINDOW_WIDTH,
            height_override.unwrap_or(DEFAULT_WINDOW_HEIGHT),
        ));

    let x = monitor_x + (monitor_w - win_w) / 2.0;
    let y = monitor_y + (monitor_h - win_h) / 2.0;
    let _ = window.set_position(LogicalPosition::new(x.round(), y.round()));
}

/// Show the main window centered, focus it and tell the frontend to focus the prompt.
pub fn show(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    position_window(&window, None);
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

/// Resize the window to the given logical height and keep it centered on screen.
#[tauri::command]
pub fn set_window_height(app: AppHandle, height: f64) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let height = height.clamp(80.0, 2000.0);
    let _ = window.set_size(LogicalSize::new(WINDOW_WIDTH, height));
    position_window(&window, Some(height));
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
