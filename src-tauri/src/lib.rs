mod fonts;
mod opencode;
mod opencode_api;
mod tasks;
mod tray;
mod updater;
mod window;

use opencode::TaskState;
use tauri::Manager;

/// Build a PATH from the user's login shell plus the inherited environment.
/// GUI apps on macOS do not read `.zshrc`, so this is what makes Homebrew / user
/// installed `opencode` discoverable.
fn login_path_env() -> String {
    let shell_path = std::process::Command::new("/bin/zsh")
        .args(["-l", "-c", "printf '%s' \"$PATH\""])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let current = std::env::var("PATH").unwrap_or_default();
    let mut parts: Vec<String> = Vec::new();
    for part in shell_path.split(':').chain(current.split(':')) {
        if !part.is_empty() && !parts.iter().any(|p| p == part) {
            parts.push(part.to_string());
        }
    }
    parts.join(":")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(|app| {
            let path_env = login_path_env();
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("com.dmitriy-zverev.snapcode"));

            // Replace the default macOS menu without the Hide (Cmd+H) item so
            // Cmd+H reaches the webview and opens the chat history instead.
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{Menu, PredefinedMenuItem, Submenu};
                let app_menu = Submenu::with_items(
                    app,
                    "Snapcode",
                    true,
                    &[
                        &PredefinedMenuItem::about(app, None, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::services(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::hide_others(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::quit(app, None)?,
                    ],
                )?;
                let file_menu = Submenu::with_items(
                    app,
                    "File",
                    true,
                    &[&PredefinedMenuItem::close_window(app, None)?],
                )?;
                let edit_menu = Submenu::with_items(
                    app,
                    "Edit",
                    true,
                    &[
                        &PredefinedMenuItem::undo(app, None)?,
                        &PredefinedMenuItem::redo(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::cut(app, None)?,
                        &PredefinedMenuItem::copy(app, None)?,
                        &PredefinedMenuItem::paste(app, None)?,
                        &PredefinedMenuItem::select_all(app, None)?,
                    ],
                )?;
                let window_menu = Submenu::with_items(
                    app,
                    "Window",
                    true,
                    &[
                        &PredefinedMenuItem::minimize(app, None)?,
                        &PredefinedMenuItem::maximize(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::close_window(app, None)?,
                    ],
                )?;
                let menu =
                    Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &window_menu])?;
                app.set_menu(menu)?;
            }

            app.manage(TaskState::new(path_env, data_dir.clone()));
            let tasks = tasks::TaskManager::new(app.handle().clone(), data_dir);
            app.manage(tasks);
            app.manage(updater::PendingUpdate::default());
            tray::setup_tray(app)?;
            window::configure_main_overlay(app.handle());

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            opencode::check_opencode,
            opencode::check_opencode_auth,
            updater::check_update,
            updater::download_update,
            updater::install_update,
            updater::set_autostart,
            updater::get_autostart,
            opencode::get_current_model,
            opencode::list_opencode_models,
            opencode_api::get_opencode_palette,
            opencode::get_home_dir,
            opencode::resolve_workspace,
            opencode::frontend_ready,
            opencode::run_opencode,
            opencode::stop_opencode,
            opencode::get_chat_state,
            opencode::get_session_tabs,
            opencode::open_session_tab,
            opencode::switch_session_tab,
            opencode::close_session_tab,
            opencode::create_draft_tab,
            opencode::bind_session_tab,
            opencode::refresh_session_tab_titles,
            opencode::sync_chat_state,
            opencode::clear_chat_state,
            opencode::get_prompt_history,
            opencode::list_opencode_sessions,
            opencode::select_chat_session,
            opencode::get_session_cards,
            opencode::search_session_content,
            opencode::get_usage_info,
            fonts::list_font_families,
            opencode::save_temp_image,
            opencode::read_image_data_url,
            opencode::capture_screenshot,
            opencode::cleanup_temp_screenshots,
            tasks::create_task,
            tasks::list_tasks,
            tasks::update_task,
            tasks::set_task_enabled,
            tasks::delete_task,
            tasks::claim_due_task,
            tasks::complete_task_run,
            tasks::notify_task_result,
            tray::update_tray_shortcuts,
            tray::set_app_language,
            window::open_settings_window,
            window::close_settings_window,
            window::set_window_height,
            window::open_menu_space,
            window::close_menu_space,
            window::show_main_window,
            window::hide_main_window,
            window::toggle_main_window,
        ]);

    let mut app = builder
        .build(tauri::generate_context!())
        .expect("error while building Snapcode");

    // The accessory policy must be in effect before AppKit creates the main
    // window; switching it after window creation prevents that window from
    // joining other applications' full-screen Spaces.
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<TaskState>() {
                opencode::stop_task(&state);
            }
            if let Some(tasks) = app_handle.try_state::<tasks::TaskManager>() {
                tasks.shutdown();
            }
            opencode::cleanup_all_temp_screenshots();
        }
    });
}
