use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::engine::{AgentEngine, OpenCodeEngine};
use crate::opencode::{resolve_directory, TaskState};

pub type ServiceInfo = crate::engine::EngineService;

#[derive(Debug, Clone, Serialize)]
pub struct CommandOption {
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SkillOption {
    pub id: String,
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Palette {
    pub commands: Vec<CommandOption>,
    pub skills: Vec<SkillOption>,
}

pub fn http_client() -> Result<reqwest::Client, String> {
    // reqwest is built without a default TLS provider (only the local HTTP
    // service is used), but rustls still requires a process-wide provider
    // before a Client can be constructed; installing it is idempotent.
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(5))
        .build()
        .map_err(|err| format!("Не удалось создать HTTP-клиент: {err}"))
}

pub async fn interrupt_session(service: &ServiceInfo, session_id: &str) {
    let Ok(client) = http_client() else {
        return;
    };
    let url = format!(
        "{}/api/session/{}/interrupt",
        service.url.trim_end_matches('/'),
        session_id
    );
    let _ = client
        .post(&url)
        .basic_auth("opencode", Some(&service.password))
        .send()
        .await;
}

pub(crate) async fn fetch_json(
    client: &reqwest::Client,
    service: &ServiceInfo,
    path: &str,
    cwd: &str,
) -> Result<Value, String> {
    fetch_json_query(client, service, path, cwd, &[]).await
}

pub(crate) async fn fetch_json_query(
    client: &reqwest::Client,
    service: &ServiceInfo,
    path: &str,
    cwd: &str,
    extra: &[(&str, &str)],
) -> Result<Value, String> {
    let url = format!("{}{}", service.url.trim_end_matches('/'), path);
    let mut params: Vec<(&str, &str)> = vec![("location[directory]", cwd)];
    params.extend_from_slice(extra);
    let response = client
        .get(&url)
        .basic_auth("opencode", Some(&service.password))
        .query(&params)
        .send()
        .await
        .map_err(|err| format!("OpenCode API {path}: {err}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let message = serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|value| {
                value
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_else(|| body.trim().chars().take(200).collect());
        return Err(format!(
            "OpenCode API {path}: HTTP {} {message}",
            status.as_u16()
        ));
    }
    response
        .json::<Value>()
        .await
        .map_err(|err| format!("OpenCode API {path}: некорректный ответ: {err}"))
}

fn field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

pub fn parse_commands(value: &Value) -> Vec<CommandOption> {
    value
        .get("data")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = field(item, "name");
                    if name.is_empty() {
                        return None;
                    }
                    Some(CommandOption {
                        name,
                        description: field(item, "description"),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub fn parse_skills(value: &Value) -> Vec<SkillOption> {
    value
        .get("data")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = field(item, "id");
                    if id.is_empty() {
                        return None;
                    }
                    let name = field(item, "name");
                    Some(SkillOption {
                        name: if name.is_empty() { id.clone() } else { name },
                        id,
                        description: field(item, "description"),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub async fn fetch_commands(
    client: &reqwest::Client,
    service: &ServiceInfo,
    cwd: &str,
) -> Result<Vec<CommandOption>, String> {
    let value = OpenCodeEngine
        .fetch_json(client, service, "/api/command", cwd)
        .await?;
    Ok(parse_commands(&value))
}

pub async fn fetch_skills(
    client: &reqwest::Client,
    service: &ServiceInfo,
    cwd: &str,
) -> Result<Vec<SkillOption>, String> {
    let value = OpenCodeEngine
        .fetch_json(client, service, "/api/skill", cwd)
        .await?;
    Ok(parse_skills(&value))
}

/// Commands and skills available to OpenCode for the given workspace, in the
/// same registry the TUI uses for `/` and `@skill-id` completion.
#[tauri::command]
pub async fn get_opencode_palette(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
) -> Result<Palette, String> {
    let (path_env, profile_dir, binary_path, cwd) = {
        let state = app.state::<TaskState>();
        let path_env = state.path_env();
        let profile_dir = state.profile_dir();
        let binary_path = OpenCodeEngine.resolve(binary.as_deref().unwrap_or(""), &path_env)?.binary;
        let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
        (path_env, profile_dir, binary_path, cwd)
    };

    let service = tauri::async_runtime::spawn_blocking(move || {
        OpenCodeEngine.service(&binary_path, &path_env, &profile_dir)
    })
    .await
    .map_err(|err| format!("Ошибка запуска сервиса OpenCode: {err}"))??;

    let client = http_client()?;
    let (commands, skills) = futures_util::try_join!(
        fetch_commands(&client, &service, &cwd),
        fetch_skills(&client, &service, &cwd)
    )?;
    Ok(Palette { commands, skills })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_palette_payloads() {
        let commands = parse_commands(&json!({
            "data": [
                { "name": "quick", "description": "Fast path" },
                { "name": "no-desc" },
                { "description": "missing name" }
            ]
        }));
        assert_eq!(commands.len(), 2);
        assert_eq!(commands[0].name, "quick");
        assert_eq!(commands[0].description, "Fast path");
        assert_eq!(commands[1].description, "");

        let skills = parse_skills(&json!({
            "data": [
                { "id": "opencode", "name": "OpenCode", "description": "Docs", "content": "..." },
                { "id": "no-name", "description": "Skill" }
            ]
        }));
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0].id, "opencode");
        assert_eq!(skills[1].name, "no-name");
    }
}
