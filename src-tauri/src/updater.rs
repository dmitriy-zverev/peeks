use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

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
pub async fn install_update(app: AppHandle) -> Result<(), String> {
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
        return Ok(());
    };

    let progress_app = app.clone();
    let mut downloaded = 0u64;
    let finished_app = app.clone();
    update
        .download_and_install(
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
                localized(
                    "Не удалось установить обновление",
                    "Failed to install update"
                )
            )
        })?;

    app.restart();
}
