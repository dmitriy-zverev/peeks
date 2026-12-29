use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_updater::UpdaterExt;

#[derive(Default)]
pub struct PendingUpdate(pub Mutex<Option<Vec<u8>>>);

fn localized(ru: &str, en: &str) -> String {
    if crate::tray::is_english() {
        en.to_string()
    } else {
        ru.to_string()
    }
}

#[derive(Serialize)]
pub struct UpdateInfo {
    version: String,
    notes: String,
    date: String,
}

#[derive(Clone, Serialize)]
struct UpdateProgress {
    downloaded: u64,
    total: Option<u64>,
    finished: bool,
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    let updater = app.updater().map_err(|err| {
        format!(
            "{}: {err}",
            localized(
                "Не удалось инициализировать обновления",
                "Failed to initialize updater"
            )
        )
    })?;
    let update = updater.check().await.map_err(|err| {
        format!(
            "{}: {err}",
            localized(
                "Не удалось проверить обновления",
                "Failed to check for updates"
            )
        )
    })?;
    Ok(update.map(|update| UpdateInfo {
        version: update.version.clone(),
        notes: update.body.clone().unwrap_or_default(),
        date: update.date.map(|date| date.to_string()).unwrap_or_default(),
    }))
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: State<'_, PendingUpdate>,
) -> Result<String, String> {
    let updater = app.updater().map_err(|err| {
        format!(
            "{}: {err}",
            localized(
                "Не удалось инициализировать обновления",
                "Failed to initialize updater"
            )
        )
    })?;
    let Some(update) = updater.check().await.map_err(|err| {
        format!(
            "{}: {err}",
            localized(
                "Не удалось проверить обновления",
                "Failed to check for updates"
            )
        )
    })?
    else {
        return Err(localized("Обновлений нет", "No updates available"));
    };

    let progress_app = app.clone();
    let finished_app = app.clone();
    let mut downloaded = 0u64;
    let bytes = update
        .download(
            move |chunk_length, content_length| {
                downloaded += chunk_length as u64;
                let _ = progress_app.emit(
                    "update-progress",
                    UpdateProgress {
                        downloaded,
                        total: content_length,
                        finished: false,
                    },
                );
            },
            move || {
                let _ = finished_app.emit(
                    "update-progress",
                    UpdateProgress {
                        downloaded: 0,
                        total: None,
                        finished: true,
                    },
                );
            },
        )
        .await
        .map_err(|err| {
            format!(
                "{}: {err}",
                localized("Не удалось скачать обновление", "Failed to download update")
            )
        })?;

    *state
        .0
        .lock()
        .map_err(|_| "Update state lock poisoned".to_string())? = Some(bytes);
    Ok(update.version.clone())
}

#[tauri::command]
pub async fn install_update(app: AppHandle, state: State<'_, PendingUpdate>) -> Result<(), String> {
    let bytes = state
        .0
        .lock()
        .map_err(|_| "Update state lock poisoned".to_string())?
        .take()
        .ok_or_else(|| {
            localized(
                "Обновление ещё не скачано",
                "Update has not been downloaded yet",
            )
        })?;
    let updater = app.updater().map_err(|err| {
        format!(
            "{}: {err}",
            localized(
                "Не удалось инициализировать обновления",
                "Failed to initialize updater"
            )
        )
    })?;
    let Some(update) = updater.check().await.map_err(|err| {
        format!(
            "{}: {err}",
            localized(
                "Не удалось проверить обновления",
                "Failed to check for updates"
            )
        )
    })?
    else {
        return Err(localized("Обновлений нет", "No updates available"));
    };

    update.install(bytes).map_err(|err| {
        format!(
            "{}: {err}",
            localized(
                "Не удалось установить обновление",
                "Failed to install update"
            )
        )
    })?;
    app.restart();
}

#[tauri::command]
pub fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    let result = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
    result.map_err(|err| {
        format!(
            "{}: {err}",
            localized(
                "Не удалось изменить автозапуск",
                "Failed to change launch at login"
            )
        )
    })
}

#[tauri::command]
pub fn get_autostart(app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().map_err(|err| {
        format!(
            "{}: {err}",
            localized(
                "Не удалось проверить автозапуск",
                "Failed to check launch at login"
            )
        )
    })
}
