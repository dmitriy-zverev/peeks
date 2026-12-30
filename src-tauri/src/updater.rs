use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State, Url};
use tauri_plugin_updater::UpdaterExt;

const STABLE_ENDPOINT: &str =
    "https://github.com/dmitriy-zverev/snapcode/releases/latest/download/latest.json";
const BETA_ENDPOINT: &str =
    "https://github.com/dmitriy-zverev/snapcode/releases/download/beta/latest-beta.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UpdateChannel {
    Stable,
    Beta,
}

fn normalize_channel(channel: Option<&str>) -> UpdateChannel {
    match channel.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("beta") => UpdateChannel::Beta,
        _ => UpdateChannel::Stable,
    }
}

fn manifest_url_for_channel(channel: UpdateChannel) -> &'static str {
    match channel {
        UpdateChannel::Stable => STABLE_ENDPOINT,
        UpdateChannel::Beta => BETA_ENDPOINT,
    }
}

fn is_prerelease_version(version: &str) -> bool {
    version.trim().trim_start_matches('v').contains('-')
}

fn update_allowed_for_channel(channel: UpdateChannel, version: &str) -> bool {
    match channel {
        UpdateChannel::Stable => !is_prerelease_version(version),
        UpdateChannel::Beta => true,
    }
}

#[derive(Default)]
pub struct PendingUpdate(pub Mutex<Option<Vec<u8>>>);

fn localized(ru: &str, en: &str) -> String {
    if crate::tray::is_english() {
        en.to_string()
    } else {
        ru.to_string()
    }
}

fn init_updater_error(err: impl std::fmt::Display) -> String {
    format!(
        "{}: {err}",
        localized(
            "Не удалось инициализировать обновления",
            "Failed to initialize updater"
        )
    )
}

fn build_updater(app: &AppHandle, channel: UpdateChannel) -> Result<tauri_plugin_updater::Updater, String> {
    let url = Url::parse(manifest_url_for_channel(channel)).map_err(init_updater_error)?;
    app.updater_builder()
        .endpoints(vec![url])
        .map_err(init_updater_error)?
        .build()
        .map_err(init_updater_error)
}

fn check_updates_error(err: impl std::fmt::Display) -> String {
    format!(
        "{}: {err}",
        localized(
            "Не удалось проверить обновления",
            "Failed to check for updates"
        )
    )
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
pub async fn check_update(
    app: AppHandle,
    channel: Option<String>,
) -> Result<Option<UpdateInfo>, String> {
    let channel = normalize_channel(channel.as_deref());
    let updater = build_updater(&app, channel)?;
    let update = updater
        .check()
        .await
        .map_err(check_updates_error)?
        .filter(|update| update_allowed_for_channel(channel, &update.version));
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
    channel: Option<String>,
) -> Result<String, String> {
    let channel = normalize_channel(channel.as_deref());
    let updater = build_updater(&app, channel)?;
    let Some(update) = updater
        .check()
        .await
        .map_err(check_updates_error)?
        .filter(|update| update_allowed_for_channel(channel, &update.version))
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
pub async fn install_update(
    app: AppHandle,
    state: State<'_, PendingUpdate>,
    channel: Option<String>,
) -> Result<(), String> {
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
    let channel = normalize_channel(channel.as_deref());
    let updater = build_updater(&app, channel)?;
    let Some(update) = updater
        .check()
        .await
        .map_err(check_updates_error)?
        .filter(|update| update_allowed_for_channel(channel, &update.version))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_defaults_to_stable() {
        assert_eq!(normalize_channel(None), UpdateChannel::Stable);
        assert_eq!(normalize_channel(Some("")), UpdateChannel::Stable);
        assert_eq!(normalize_channel(Some("stable")), UpdateChannel::Stable);
    }

    #[test]
    fn channel_accepts_beta_case_insensitively() {
        assert_eq!(normalize_channel(Some("beta")), UpdateChannel::Beta);
        assert_eq!(normalize_channel(Some(" BETA ")), UpdateChannel::Beta);
    }

    #[test]
    fn invalid_channel_falls_back_to_stable() {
        assert_eq!(normalize_channel(Some("nightly")), UpdateChannel::Stable);
        assert_eq!(normalize_channel(Some("prerelease")), UpdateChannel::Stable);
    }

    #[test]
    fn manifest_url_matches_channel() {
        assert_eq!(
            manifest_url_for_channel(UpdateChannel::Stable),
            "https://github.com/dmitriy-zverev/snapcode/releases/latest/download/latest.json"
        );
        assert_eq!(
            manifest_url_for_channel(UpdateChannel::Beta),
            "https://github.com/dmitriy-zverev/snapcode/releases/download/beta/latest-beta.json"
        );
    }

    #[test]
    fn detects_prerelease_versions() {
        assert!(is_prerelease_version("0.4.0-beta.1"));
        assert!(is_prerelease_version("v0.4.0-beta.1"));
        assert!(is_prerelease_version("1.0.0-rc.1"));
        assert!(!is_prerelease_version("0.4.0"));
        assert!(!is_prerelease_version("v0.4.0"));
        assert!(!is_prerelease_version("0.4.0+build.7"));
    }

    #[test]
    fn stable_channel_rejects_prerelease_and_accepts_stable() {
        assert!(!update_allowed_for_channel(
            UpdateChannel::Stable,
            "0.4.0-beta.1"
        ));
        assert!(update_allowed_for_channel(
            UpdateChannel::Stable,
            "0.4.0"
        ));
    }

    #[test]
    fn beta_channel_accepts_prerelease_and_stable() {
        assert!(update_allowed_for_channel(
            UpdateChannel::Beta,
            "0.4.0-beta.1"
        ));
        assert!(update_allowed_for_channel(UpdateChannel::Beta, "0.4.0"));
    }
}
