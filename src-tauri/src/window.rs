use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

pub const WINDOW_WIDTH: f64 = 720.0;
const DEFAULT_WINDOW_HEIGHT: f64 = 158.0;
/// Transparent area added above the card when a menu has to open upward.
const MENU_LIFT: f64 = 440.0;
const SETTINGS_WINDOW_LABEL: &str = "settings";
const SETTINGS_WIDTH: f64 = 584.0;
const SETTINGS_HEIGHT: f64 = 724.0;

static STARTED: AtomicBool = AtomicBool::new(false);

/// Make a window behave like a Spotlight-style overlay on macOS: visible on
/// every Space (including other apps' full-screen Spaces), stays fixed while
/// switching Spaces, floats above normal/full-screen windows, and can become
/// key/front even when Snapcode was not the active application.
#[cfg(target_os = "macos")]
unsafe fn apply_overlay_properties(ptr: *mut std::ffi::c_void) {
    use objc2_app_kit::{NSFloatingWindowLevel, NSWindow, NSWindowCollectionBehavior};

    if ptr.is_null() {
        return;
    }
    let ns_window: &NSWindow = &*(ptr as *mut NSWindow);
    ns_window.setLevel(NSFloatingWindowLevel);
    ns_window.setCollectionBehavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::Stationary,
    );
    ns_window.setHidesOnDeactivate(false);
}

#[cfg(target_os = "macos")]
fn activate_overlay_app() {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSApplicationActivationOptions, NSRunningApplication};

    if let Some(mtm) = MainThreadMarker::new() {
        let app = NSApplication::sharedApplication(mtm);
        app.activate();
        #[allow(deprecated)]
        let options = NSApplicationActivationOptions::ActivateAllWindows
            | NSApplicationActivationOptions::ActivateIgnoringOtherApps;
        NSRunningApplication::currentApplication().activateWithOptions(options);
    }
}

/// Must be called on the main thread.
#[cfg(target_os = "macos")]
unsafe fn show_overlay_ns_window(ptr: *mut std::ffi::c_void) {
    if ptr.is_null() {
        return;
    }
    let ns_window: &objc2_app_kit::NSWindow = &*(ptr as *mut objc2_app_kit::NSWindow);
    apply_overlay_properties(ptr);
    ns_window.makeKeyAndOrderFront(None);
    ns_window.orderFrontRegardless();
    activate_overlay_app();
}

/// On macOS 14+ activation can be deferred/retried; keep nudging the app to
/// the front for a short moment after showing so a global-hotkey invocation
/// reliably takes keyboard focus over a full-screen application.
fn schedule_activation_retries(app: &AppHandle, label: &'static str) {
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        std::thread::spawn(move || {
            for delay in [90u64, 190, 320] {
                std::thread::sleep(std::time::Duration::from_millis(delay));
                let handle_for_main = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    let Some(window) = handle_for_main.get_webview_window(label) else {
                        return;
                    };
                    if !window.is_visible().unwrap_or(false) {
                        return;
                    }
                    if let Some(settings) = handle_for_main.get_webview_window("settings") {
                        let settings_open = settings.is_visible().unwrap_or(false);
                        if label == "main" && settings_open {
                            activate_overlay_app();
                            return;
                        }
                    }
                    if let Ok(ptr) = window.ns_window() {
                        unsafe {
                            let ns_window = &*(ptr as *mut objc2_app_kit::NSWindow);
                            ns_window.makeKeyAndOrderFront(None);
                        }
                    }
                    activate_overlay_app();
                });
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, label);
    }
}

/// Must be called on the main thread.
fn bring_to_front(window: &WebviewWindow, activate: bool) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(ptr) = window.ns_window() {
            unsafe {
                if activate {
                    show_overlay_ns_window(ptr);
                } else {
                    apply_overlay_properties(ptr);
                }
            }
            return;
        }
    }
    let _ = window.show();
    let _ = window.set_focus();
    let _ = activate;
}

/// Apply overlay collection behavior on the main window right after creation
/// so it is allowed to join full-screen Spaces before it is first ordered in.
pub fn configure_main_overlay(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let window_for_main = window.clone();
    let _ = app.run_on_main_thread(move || {
        #[cfg(target_os = "macos")]
        {
            if let Ok(ptr) = window_for_main.ns_window() {
                unsafe {
                    apply_overlay_properties(ptr);
                }
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = &window_for_main;
        }
    });
}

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
    crate::tray::acknowledge_tray_state(app);
    position_window(&window, None);
    let window_for_main = window.clone();
    let _ = app.run_on_main_thread(move || {
        bring_to_front(&window_for_main, true);
    });
    schedule_activation_retries(app, "main");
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

fn position_settings_window(app: &AppHandle, window: &WebviewWindow) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        let _ = window.center();
        return;
    };
    let scale = monitor.scale_factor();
    let monitor_x = monitor.position().x as f64 / scale;
    let monitor_y = monitor.position().y as f64 / scale;
    let monitor_w = monitor.size().width as f64 / scale;
    let monitor_h = monitor.size().height as f64 / scale;

    let main_center = app.get_webview_window("main").and_then(|main| {
        let pos = main.outer_position().ok()?;
        let size = main.outer_size().ok()?;
        let main_scale = main.scale_factor().unwrap_or(scale);
        Some((
            pos.x as f64 / main_scale + WINDOW_WIDTH / 2.0,
            pos.y as f64 / main_scale + size.height as f64 / main_scale / 2.0,
        ))
    });
    let (center_x, center_y) =
        main_center.unwrap_or((monitor_x + monitor_w / 2.0, monitor_y + monitor_h / 2.0));

    let margin = 8.0;
    let wanted_x = center_x - SETTINGS_WIDTH / 2.0;
    let wanted_y = center_y - SETTINGS_HEIGHT / 2.0;
    let min_x = monitor_x + margin;
    let max_x = monitor_x + monitor_w - SETTINGS_WIDTH - margin;
    let min_y = monitor_y + margin;
    let max_y = monitor_y + monitor_h - SETTINGS_HEIGHT - margin;
    let x = if max_x >= min_x {
        wanted_x.clamp(min_x, max_x)
    } else {
        wanted_x
    };
    let y = if max_y >= min_y {
        wanted_y.clamp(min_y, max_y)
    } else {
        wanted_y
    };
    let _ = window.set_position(LogicalPosition::new(x.round(), y.round()));
}

/// Open (or focus) the standalone settings modal window attached above the
/// main Spotlight window.
#[tauri::command]
pub fn open_settings_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(SETTINGS_WINDOW_LABEL) {
        let window_for_main = window.clone();
        let _ = app.run_on_main_thread(move || {
            bring_to_front(&window_for_main, true);
        });
        schedule_activation_retries(&app, SETTINGS_WINDOW_LABEL);
        let _ = app.emit_to("main", "settings-opened", ());
        let _ = app.emit_to(SETTINGS_WINDOW_LABEL, "settings-shown", ());
        return Ok(());
    }

    let builder = WebviewWindowBuilder::new(
        &app,
        SETTINGS_WINDOW_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .title(if crate::tray::is_english() {
        "Snapcode Settings"
    } else {
        "Настройки Snapcode"
    })
    .inner_size(SETTINGS_WIDTH, SETTINGS_HEIGHT)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .visible_on_all_workspaces(true)
    .skip_taskbar(true)
    .visible(false)
    .focused(false);

    let window = builder
        .build()
        .map_err(|err| format!("Не удалось открыть окно настроек: {err}"))?;
    position_settings_window(&app, &window);
    let window_for_main = window.clone();
    let _ = app.run_on_main_thread(move || {
        bring_to_front(&window_for_main, true);
    });
    schedule_activation_retries(&app, SETTINGS_WINDOW_LABEL);
    let _ = app.emit_to("main", "settings-opened", ());
    Ok(())
}

/// Close the settings modal and return focus to the main Spotlight window.
#[tauri::command]
pub fn close_settings_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window(SETTINGS_WINDOW_LABEL) {
        let _ = window.close();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.set_focus();
        let _ = app.emit_to("main", "settings-closed", ());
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
