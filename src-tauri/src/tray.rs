use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    thread,
    time::Duration,
};

use tauri::{
    menu::{MenuBuilder, MenuItem, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager, Wry,
};

use crate::opencode::{cleanup_all_temp_screenshots, stop_task, TaskState};

static WORKING: AtomicBool = AtomicBool::new(false);
static LANG_EN: AtomicBool = AtomicBool::new(false);
static PULSE_RUNNING: AtomicBool = AtomicBool::new(false);
static TOGGLE_DISPLAY: OnceLock<Mutex<String>> = OnceLock::new();

const TRAY_ID: &str = "main-tray";
const DEFAULT_TOGGLE_ACCELERATOR: &str = "CommandOrControl+Shift+Space";
const DEFAULT_SCREENSHOT_ACCELERATOR: &str = "CommandOrControl+Shift+S";

/// Tray menu items whose second column shows the user's hotkeys.
pub struct TrayMenuItems {
    toggle: MenuItem<Wry>,
    screenshot: MenuItem<Wry>,
    stop: MenuItem<Wry>,
    settings: MenuItem<Wry>,
    updates: MenuItem<Wry>,
    quit: MenuItem<Wry>,
}

pub fn is_english() -> bool {
    LANG_EN.load(Ordering::SeqCst)
}

fn pretty_shortcut(shortcut: &str) -> String {
    let mut out = String::new();
    for raw in shortcut.split('+') {
        let token = raw.trim();
        if token.is_empty() {
            continue;
        }
        let upper = token.to_uppercase();
        let mapped = match upper.as_str() {
            "COMMANDORCONTROL" | "COMMANDORCTRL" | "CMDORCTRL" | "CMDORCONTROL" | "COMMAND"
            | "CMD" | "SUPER" | "META" => Some("⌘"),
            "SHIFT" => Some("⇧"),
            "ALT" | "OPTION" => Some("⌥"),
            "CONTROL" | "CTRL" => Some("⌃"),
            "SPACE" => Some("Space"),
            "ENTER" | "RETURN" => Some("Enter"),
            "BACKSPACE" => Some("⌫"),
            "DELETE" => Some("⌦"),
            "ESCAPE" | "ESC" => Some("Esc"),
            "TAB" => Some("⇥"),
            _ => None,
        };
        match mapped {
            Some(part) => out.push_str(part),
            None => out.push_str(token),
        }
    }
    if out.is_empty() {
        shortcut.to_string()
    } else {
        out
    }
}

fn toggle_display() -> String {
    TOGGLE_DISPLAY
        .get_or_init(|| Mutex::new(pretty_shortcut(DEFAULT_TOGGLE_ACCELERATOR)))
        .lock()
        .map(|display| display.clone())
        .unwrap_or_else(|_| "⌘⇧Space".to_string())
}

fn tooltip_for(working: bool) -> String {
    let hotkey = toggle_display();
    if is_english() {
        if working {
            format!("Snapcode — working in background · {hotkey}")
        } else {
            format!("Snapcode — ready · {hotkey}")
        }
    } else if working {
        format!("Snapcode — работает в фоне · {hotkey}")
    } else {
        format!("Snapcode — готов · {hotkey}")
    }
}

pub fn setup_tray(app: &App) -> tauri::Result<()> {
    let toggle = MenuItemBuilder::with_id("toggle", "Открыть / Скрыть")
        .accelerator(DEFAULT_TOGGLE_ACCELERATOR)
        .build(app)?;
    let screenshot = MenuItemBuilder::with_id("screenshot", "Скриншот в чат")
        .accelerator(DEFAULT_SCREENSHOT_ACCELERATOR)
        .build(app)?;
    let stop = MenuItemBuilder::with_id("stop", "Остановить текущую задачу").build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Настройки…").build(app)?;
    let updates = MenuItemBuilder::with_id("updates", "Проверить обновления…").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Выход").build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[&toggle, &screenshot, &stop, &settings, &updates])
        .separator()
        .item(&quit)
        .build()?;

    app.manage(TrayMenuItems {
        toggle: toggle.clone(),
        screenshot: screenshot.clone(),
        stop: stop.clone(),
        settings: settings.clone(),
        updates: updates.clone(),
        quit: quit.clone(),
    });

    TrayIconBuilder::with_id(TRAY_ID)
        .icon_templated(tauri::include_image!("./icons/tray-idle.png"))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip(tooltip_for(false))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "toggle" => crate::window::toggle(app),
            "screenshot" => {
                // The frontend runs the interactive capture and attaches the
                // result to the prompt, exactly like the global hotkey does.
                let _ = app.emit("take-screenshot", ());
            }
            "stop" => {
                let state = app.state::<TaskState>();
                stop_task(&state);
            }
            "settings" => {
                crate::window::show(app);
                let _ = app.emit("open-settings", ());
            }
            "updates" => {
                crate::window::show(app);
                let _ = app.emit("open-settings", ());
            }
            "quit" => {
                let state = app.state::<TaskState>();
                stop_task(&state);
                cleanup_all_temp_screenshots();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                // A left click on the status item already blurs (and therefore
                // hides) the panel, so always show/focus instead of toggling.
                // The "Открыть / Скрыть" menu item provides explicit toggling.
                crate::window::show(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

/// Sync the hotkey hints shown in the tray menu and tooltip with the user's
/// configured shortcuts.
#[tauri::command]
pub fn update_tray_shortcuts(app: AppHandle, toggle: String, screenshot: String) {
    let toggle = toggle.trim().to_string();
    let screenshot = screenshot.trim().to_string();

    if let Some(items) = app.try_state::<TrayMenuItems>() {
        let _ = items.toggle.set_accelerator(Some(toggle.as_str()));
        let _ = items.screenshot.set_accelerator(Some(screenshot.as_str()));
    }
    if let Ok(mut display) = TOGGLE_DISPLAY
        .get_or_init(|| Mutex::new(pretty_shortcut(DEFAULT_TOGGLE_ACCELERATOR)))
        .lock()
    {
        *display = pretty_shortcut(&toggle);
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tooltip_for(WORKING.load(Ordering::SeqCst))));
    }
}

/// Switch tray menu labels, tooltip and the settings window title between
/// Russian and English.
#[tauri::command]
pub fn set_app_language(app: AppHandle, language: String) {
    let en = language == "en";
    LANG_EN.store(en, Ordering::SeqCst);
    if let Some(items) = app.try_state::<TrayMenuItems>() {
        let _ = items.toggle.set_text(if en {
            "Show / Hide"
        } else {
            "Открыть / Скрыть"
        });
        let _ = items.screenshot.set_text(if en {
            "Screenshot to chat"
        } else {
            "Скриншот в чат"
        });
        let _ = items.stop.set_text(if en {
            "Stop current task"
        } else {
            "Остановить текущую задачу"
        });
        let _ = items.settings.set_text(if en {
            "Settings…"
        } else {
            "Настройки…"
        });
        let _ = items.updates.set_text(if en {
            "Check for updates…"
        } else {
            "Проверить обновления…"
        });
        let _ = items.quit.set_text(if en { "Quit" } else { "Выход" });
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tooltip_for(WORKING.load(Ordering::SeqCst))));
    }
    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.set_title(if en {
            "Snapcode Settings"
        } else {
            "Настройки Snapcode"
        });
    }
}

/// Switch the tray icon between idle and a pulsing "working in background" state.
pub fn set_tray_working(app: &AppHandle, working: bool) {
    WORKING.store(working, Ordering::SeqCst);
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };

    // `set_icon` resets the macOS template flag (the icon would render as solid
    // black pixels, invisible on a dark menu bar). Always use the templated
    // setter so macOS tints the icon like the system status items.
    if !working {
        let _ = tray.set_icon_templated(Some(tauri::include_image!("./icons/tray-idle.png")));
        let _ = tray.set_tooltip(Some(tooltip_for(false)));
        return;
    }

    let _ = tray.set_icon_templated(Some(tauri::include_image!("./icons/tray-working.png")));
    let _ = tray.set_tooltip(Some(tooltip_for(true)));

    if PULSE_RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }

    let app = app.clone();
    thread::spawn(move || {
        let mut alt = true;
        while WORKING.load(Ordering::SeqCst) {
            if let Some(tray) = app.tray_by_id(TRAY_ID) {
                let image = if alt {
                    tauri::include_image!("./icons/tray-working-alt.png")
                } else {
                    tauri::include_image!("./icons/tray-working.png")
                };
                let _ = tray.set_icon_templated(Some(image));
            }
            alt = !alt;
            thread::sleep(Duration::from_millis(550));
        }
        if let Some(tray) = app.tray_by_id(TRAY_ID) {
            let _ = tray.set_icon_templated(Some(tauri::include_image!("./icons/tray-idle.png")));
            let _ = tray.set_tooltip(Some(tooltip_for(false)));
        }
        PULSE_RUNNING.store(false, Ordering::SeqCst);
    });
}
