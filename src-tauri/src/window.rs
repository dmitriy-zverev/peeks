use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewWindow};

pub const WINDOW_WIDTH: f64 = 720.0;
const DEFAULT_WINDOW_HEIGHT: f64 = 126.0;
/// Transparent area added above the card when a menu has to open upward.
const MENU_LIFT: f64 = 440.0;

static STARTED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Copy, Serialize)]
pub struct MenuPlacement {
    pub flip_up: bool,
    pub lift: f64,
}

struct MenuMetrics {
    monitor_y: f64,
    monitor_h: f64,
    win_x: f64,
    win_y: f64,
}

fn menu_metrics(window: &WebviewWindow) -> Option<MenuMetrics> {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())?;
    let scale = monitor.scale_factor();
    let monitor_y = monitor.position().y as f64 / scale;
    let monitor_h = monitor.size().height as f64 / scale;
    let win_scale = window.scale_factor().unwrap_or(scale);
    let pos = window.outer_position().ok()?;
    Some(MenuMetrics {
        monitor_y,
        monitor_h,
        win_x: pos.x as f64 / win_scale,
        win_y: pos.y as f64 / win_scale,
    })
}

/// Expand the window for an open dropdown menu while keeping the card itself
/// at the exact same screen position. Prefers opening downward; flips upward
/// when there is not enough room below the window.
#[tauri::command]
pub fn open_menu_space(app: AppHandle, compact_height: f64, menu_height: f64) -> MenuPlacement {
    let fallback = MenuPlacement {
        flip_up: false,
        lift: 0.0,
    };
    let Some(window) = app.get_webview_window("main") else {
        return fallback;
    };
    let Some(metrics) = menu_metrics(&window) else {
        return fallback;
    };
    let monitor_y = metrics.monitor_y;
    let win_x = metrics.win_x;
    let win_y = metrics.win_y;

    let needed_height = compact_height.max(menu_height);
    let available_below = monitor_y + metrics.monitor_h - win_y;

    if available_below >= needed_height {
        // Open downward: keep the top-left corner fixed and just grow the
        // transparent window below the card.
        let _ = window.set_size(LogicalSize::new(WINDOW_WIDTH, needed_height));
        let _ = window.set_position(LogicalPosition::new(win_x, win_y));
        MenuPlacement {
            flip_up: false,
            lift: 0.0,
        }
    } else {
        let available_above = win_y - monitor_y;
        if available_above >= MENU_LIFT {
            // Flip upward: move the window top up, add transparent space above
            // the card (the frontend pads the card down by `lift`), so the
            // card stays in place and the menu opens into the added area.
            let _ = window.set_position(LogicalPosition::new(win_x, win_y - MENU_LIFT));
            let _ = window.set_size(LogicalSize::new(WINDOW_WIDTH, compact_height + MENU_LIFT));
            MenuPlacement {
                flip_up: true,
                lift: MENU_LIFT,
            }
        } else {
            let _ = window.set_size(LogicalSize::new(WINDOW_WIDTH, needed_height));
            let _ = window.set_position(LogicalPosition::new(win_x, win_y));
            MenuPlacement {
                flip_up: false,
                lift: 0.0,
            }
        }
    }
}

/// Restore the compact window after a dropdown menu closed, keeping the card
/// anchored at the same screen position.
#[tauri::command]
pub fn close_menu_space(app: AppHandle, compact_height: f64, lift: f64) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let win_scale = window.scale_factor().unwrap_or(1.0);
    if lift > 0.0 {
        if let Ok(pos) = window.outer_position() {
            let x = pos.x as f64 / win_scale;
            let y = pos.y as f64 / win_scale;
            let _ = window.set_position(LogicalPosition::new(x, y + lift));
        }
    }
    let _ = window.set_size(LogicalSize::new(WINDOW_WIDTH, compact_height));
}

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
