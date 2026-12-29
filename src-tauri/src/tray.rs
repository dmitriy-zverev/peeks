use std::{
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager,
};

use crate::opencode::{cleanup_all_temp_screenshots, stop_task, TaskState};

static WORKING: AtomicBool = AtomicBool::new(false);
static PULSE_RUNNING: AtomicBool = AtomicBool::new(false);

const TRAY_ID: &str = "main-tray";
const IDLE_TOOLTIP: &str = "Snapcode — готов";
const WORKING_TOOLTIP: &str = "Snapcode — работает в фоне";

pub fn setup_tray(app: &App) -> tauri::Result<()> {
    let toggle = MenuItemBuilder::with_id("toggle", "Открыть / Скрыть").build(app)?;
    let stop = MenuItemBuilder::with_id("stop", "Остановить текущую задачу").build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Настройки…").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Выход").build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[&toggle, &stop, &settings])
        .separator()
        .item(&quit)
        .build()?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon_templated(tauri::include_image!("./icons/tray-idle.png"))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip(IDLE_TOOLTIP)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "toggle" => crate::window::toggle(app),
            "stop" => {
                let state = app.state::<TaskState>();
                stop_task(&state);
            }
            "settings" => {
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
        let _ = tray.set_tooltip(Some(IDLE_TOOLTIP));
        return;
    }

    let _ = tray.set_icon_templated(Some(tauri::include_image!("./icons/tray-working.png")));
    let _ = tray.set_tooltip(Some(WORKING_TOOLTIP));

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
            let _ = tray.set_tooltip(Some(IDLE_TOOLTIP));
        }
        PULSE_RUNNING.store(false, Ordering::SeqCst);
    });
}
