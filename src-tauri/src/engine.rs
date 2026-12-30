use std::{
    collections::VecDeque,
    fs,
    io::{BufRead, BufReader},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};

use serde::Serialize;
use serde_json::{json, Value};

use crate::opencode::{
    build_args, expand_tilde, is_executable, parse_current_model, parse_models_output,
    search_in_path,
};

/// Where the resolved engine binary came from, in resolution priority order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineSource {
    Bundled,
    Override,
    Path,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedEngine {
    pub binary: String,
    pub source: EngineSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EngineStatus {
    pub ok: bool,
    pub path: Option<String>,
    pub source: Option<EngineSource>,
    pub version: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ModelOption {
    pub id: String,
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone)]
pub struct EngineService {
    pub url: String,
    pub password: String,
}

/// A running app-private engine server process and how to reach it.
pub struct EngineServer {
    pub service: EngineService,
    pub child: Child,
}

/// Extract the URL printed by `opencode serve` on startup.
pub fn parse_server_url(line: &str) -> Option<String> {
    let trimmed = line.trim();
    let marker = "server listening on ";
    let start = trimmed.find(marker)? + marker.len();
    let url = trimmed[start..].split_whitespace().next()?;
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return None;
    }
    Some(url.trim_end_matches('/').to_string())
}

/// Extract the password printed by `opencode serve` on startup.
pub fn parse_server_password(line: &str) -> Option<String> {
    let trimmed = line.trim();
    let marker = "server password";
    let start = trimmed.find(marker)? + marker.len();
    let password = trimmed[start..].trim();
    if password.is_empty() {
        None
    } else {
        Some(password.split_whitespace().next()?.to_string())
    }
}

#[derive(Debug, Clone, Default)]
pub struct EngineRunSpec {
    pub prompt: String,
    pub files: Vec<String>,
    pub model: Option<String>,
    pub extra_args: Option<String>,
    pub session: Option<String>,
}

/// Directory inside Snapcode's app data that holds the managed engine profile.
pub const PROFILE_DIR_NAME: &str = "engine-config";

/// System prompt written into the managed profile for the `build` agent.
pub const MANAGED_SYSTEM_PROMPT: &str = "You are Snapcode, a friendly and careful personal assistant. \
Help the user get things done in plain language. Prefer read-only inspection first, keep changes \
focused and minimal, explain consequential actions before taking them, and ask for confirmation \
when something is ambiguous or risky.";

/// Pure generator for the managed `opencode.json` profile. Rules are ordered so
/// that explicit capabilities win over the fallback: OpenCode applies the last
/// matching permission rule.
pub fn managed_profile_config() -> Value {
    json!({
        "$schema": "https://opencode.ai/config.json",
        "update": "disable",
        "default_agent": "build",
        "agents": {
            "build": {
                "system": MANAGED_SYSTEM_PROMPT
            }
        },
        "permissions": [
            { "action": "*", "resource": "*", "effect": "ask" },
            { "action": "edit", "resource": "*", "effect": "ask" },
            { "action": "shell", "resource": "*", "effect": "ask" },
            { "action": "external_directory", "resource": "*", "effect": "ask" },
            { "action": "execute", "resource": "*", "effect": "ask" },
            { "action": "subagent", "resource": "*", "effect": "ask" },
            { "action": "read", "resource": "*", "effect": "allow" },
            { "action": "glob", "resource": "*", "effect": "allow" },
            { "action": "grep", "resource": "*", "effect": "allow" },
            { "action": "skill", "resource": "*", "effect": "allow" },
            { "action": "question", "resource": "*", "effect": "allow" },
            { "action": "webfetch", "resource": "*", "effect": "allow" },
            { "action": "websearch", "resource": "*", "effect": "allow" }
        ]
    })
}

/// Serialized contents of the managed profile file.
pub fn managed_profile_json() -> String {
    let mut text = serde_json::to_string_pretty(&managed_profile_config())
        .unwrap_or_else(|_| "{}".to_string());
    text.push('\n');
    text
}

/// Write the managed profile into `profile_dir/opencode.json`.
pub fn ensure_managed_profile(profile_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(profile_dir)
        .map_err(|err| format!("Не удалось создать профиль движка: {err}"))?;
    let path = profile_dir.join("opencode.json");
    let contents = managed_profile_json();
    if fs::read_to_string(&path).ok().as_deref() != Some(contents.as_str()) {
        fs::write(&path, contents)
            .map_err(|err| format!("Не удалось записать профиль движка: {err}"))?;
    }
    Ok(())
}

/// Apply PATH and the managed profile isolation variables to an engine process.
pub fn configure_engine_command(cmd: &mut Command, path_env: &str, profile_dir: &Path) {
    cmd.env("PATH", path_env)
        .env("OPENCODE_CONFIG_DIR", profile_dir)
        .env("OPENCODE_CONFIG_PROJECT_DISABLE", "1")
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1");
}

/// Engine-specific lookups needed to apply the shared resolution order.
pub trait EngineResolver {
    fn resolve_override(&self, value: &str, path_env: &str) -> Result<String, String>;
    fn resolve_bundled(&self) -> Option<String>;
    fn resolve_path(&self, path_env: &str) -> Result<String, String>;
}

/// Resolve the engine binary using the shared priority contract:
/// explicit override -> bundled sidecar -> login-shell PATH.
pub fn resolve_engine<R: EngineResolver + ?Sized>(
    resolver: &R,
    override_path: &str,
    path_env: &str,
) -> Result<ResolvedEngine, String> {
    let override_path = override_path.trim();
    if !override_path.is_empty() {
        return Ok(ResolvedEngine {
            binary: resolver.resolve_override(override_path, path_env)?,
            source: EngineSource::Override,
        });
    }
    if let Some(binary) = resolver.resolve_bundled() {
        return Ok(ResolvedEngine {
            binary,
            source: EngineSource::Bundled,
        });
    }
    Ok(ResolvedEngine {
        binary: resolver.resolve_path(path_env)?,
        source: EngineSource::Path,
    })
}

/// Build the engine status from a resolution result and a version lookup.
pub fn engine_status<F>(resolution: Result<ResolvedEngine, String>, read_version: F) -> EngineStatus
where
    F: FnOnce(&str) -> Option<String>,
{
    match resolution {
        Ok(resolved) => {
            let version = read_version(&resolved.binary);
            EngineStatus {
                ok: true,
                path: Some(resolved.binary),
                source: Some(resolved.source),
                version,
                message: None,
            }
        }
        Err(message) => EngineStatus {
            ok: false,
            path: None,
            source: None,
            version: None,
            message: Some(message),
        },
    }
}

/// Parse the version token from engine `--version` output.
pub fn parse_version(output: &str) -> Option<String> {
    let line = output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let token = line.split_whitespace().last()?;
    let token = token
        .strip_prefix('v')
        .or_else(|| token.strip_prefix('V'))
        .unwrap_or(token)
        .trim();
    if token.is_empty() || !token.chars().any(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(token.to_string())
}

/// Boundary the backend uses for all engine work: location/status, model and
/// auth queries, debug config, service startup and streaming runs.
pub trait AgentEngine: Send + Sync {
    fn resolve(&self, override_path: &str, path_env: &str) -> Result<ResolvedEngine, String>;
    fn status(
        &self,
        override_path: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> EngineStatus;
    fn version(&self, binary: &str, path_env: &str, profile_dir: &Path) -> Option<String>;
    fn models(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<Vec<ModelOption>, String>;
    fn current_model(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<Option<String>, String>;
    fn debug_config(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<Value, String>;
    fn auth_configured(
        &self,
        binary: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<bool, String>;
    fn connected_providers(
        &self,
        binary: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<Vec<String>, String>;
    fn start_server(
        &self,
        binary: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<EngineServer, String>;
    fn spawn_run(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
        profile_dir: &Path,
        spec: &EngineRunSpec,
    ) -> Result<Child, String>;
}

/// OpenCode implementation of the engine boundary.
#[derive(Debug, Clone, Copy, Default)]
pub struct OpenCodeEngine;

impl OpenCodeEngine {
    pub fn http_client(&self) -> Result<reqwest::Client, String> {
        crate::opencode_api::http_client()
    }

    pub async fn fetch_json(
        &self,
        client: &reqwest::Client,
        service: &EngineService,
        path: &str,
        cwd: &str,
    ) -> Result<Value, String> {
        crate::opencode_api::fetch_json(client, service, path, cwd).await
    }

    pub async fn fetch_json_query(
        &self,
        client: &reqwest::Client,
        service: &EngineService,
        path: &str,
        cwd: &str,
        extra: &[(&str, &str)],
    ) -> Result<Value, String> {
        crate::opencode_api::fetch_json_query(client, service, path, cwd, extra).await
    }

    pub async fn interrupt_session(&self, service: &EngineService, session_id: &str) {
        crate::opencode_api::interrupt_session(service, session_id).await;
    }
}

const ENGINE_PIN: &str = include_str!("../../engine-version.json");

/// Engine version pinned in `engine-version.json`, without a leading `v`.
pub fn pinned_version() -> Option<String> {
    let value: Value = serde_json::from_str(ENGINE_PIN).ok()?;
    let version = value.get("version").and_then(Value::as_str)?.trim();
    let version = version
        .strip_prefix('v')
        .or_else(|| version.strip_prefix('V'))
        .unwrap_or(version);
    if version.is_empty() {
        None
    } else {
        Some(version.to_string())
    }
}

/// Use the version reported by the binary, falling back to the pinned version
/// for the bundled sidecar when it cannot be executed.
pub fn fallback_version(source: EngineSource, reported: Option<String>) -> Option<String> {
    reported.or_else(|| {
        if source == EngineSource::Bundled {
            pinned_version()
        } else {
            None
        }
    })
}

fn bundled_binary_name() -> &'static str {
    if cfg!(windows) {
        "opencode.exe"
    } else {
        "opencode"
    }
}

/// Locate the bundled sidecar next to the running executable. Tauri copies the
/// sidecar there in dev builds (`target/debug`) and the macOS bundler copies it
/// into `Snapcode.app/Contents/MacOS`.
pub fn bundled_binary_at(exe: &Path) -> Option<String> {
    let dir = exe.parent()?;
    let candidate = dir.join(bundled_binary_name());
    if is_executable(&candidate) {
        Some(candidate.to_string_lossy().into_owned())
    } else {
        None
    }
}

fn bundled_binary() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    bundled_binary_at(&exe)
}

impl EngineResolver for OpenCodeEngine {
    fn resolve_override(&self, value: &str, path_env: &str) -> Result<String, String> {
        let value = value.trim();
        let expanded = expand_tilde(value);
        if expanded.contains('/') {
            let path = Path::new(&expanded);
            return if is_executable(path) {
                Ok(expanded)
            } else {
                Err(format!(
                    "Бинарник opencode не найден или не исполняемый: {expanded}"
                ))
            };
        }
        search_in_path(value, path_env)
            .ok_or_else(|| format!("Бинарник «{value}» не найден в PATH"))
    }

    fn resolve_bundled(&self) -> Option<String> {
        bundled_binary()
    }

    fn resolve_path(&self, path_env: &str) -> Result<String, String> {
        search_in_path("opencode", path_env).ok_or_else(|| {
            "opencode не найден в PATH. Установите OpenCode или укажите путь к бинарнику в настройках."
                .to_string()
        })
    }
}

impl AgentEngine for OpenCodeEngine {
    fn resolve(&self, override_path: &str, path_env: &str) -> Result<ResolvedEngine, String> {
        resolve_engine(self, override_path, path_env)
    }

    fn status(
        &self,
        override_path: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> EngineStatus {
        let resolution = self.resolve(override_path, path_env);
        let source = resolution.as_ref().ok().map(|resolved| resolved.source);
        engine_status(resolution, |binary| {
            fallback_version(
                source.unwrap_or(EngineSource::Path),
                self.version(binary, path_env, profile_dir),
            )
        })
    }

    fn version(&self, binary: &str, path_env: &str, profile_dir: &Path) -> Option<String> {
        let mut cmd = Command::new(binary);
        configure_engine_command(&mut cmd, path_env, profile_dir);
        let output = cmd.arg("--version").output().ok()?;
        if !output.status.success() {
            return None;
        }
        parse_version(&String::from_utf8_lossy(&output.stdout))
    }

    fn models(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<Vec<ModelOption>, String> {
        let mut cmd = Command::new(binary);
        configure_engine_command(&mut cmd, path_env, profile_dir);
        let output = cmd
            .args(["models", "--standalone"])
            .current_dir(cwd)
            .output()
            .map_err(|err| format!("Не удалось запустить opencode: {err}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                "Не удалось получить список моделей OpenCode".to_string()
            } else {
                stderr
            });
        }
        Ok(parse_models_output(&String::from_utf8_lossy(
            &output.stdout,
        )))
    }

    fn current_model(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<Option<String>, String> {
        let value = self.debug_config(binary, cwd, path_env, profile_dir)?;
        Ok(parse_current_model(&value))
    }

    fn debug_config(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<Value, String> {
        let mut cmd = Command::new(binary);
        configure_engine_command(&mut cmd, path_env, profile_dir);
        let output = cmd
            .args(["debug", "config", "--standalone"])
            .current_dir(cwd)
            .output()
            .map_err(|err| format!("Не удалось запустить opencode: {err}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                "Не удалось прочитать конфигурацию OpenCode".to_string()
            } else {
                stderr
            });
        }
        serde_json::from_slice(&output.stdout)
            .map_err(|err| format!("Некорректный ответ opencode debug config: {err}"))
    }

    fn auth_configured(
        &self,
        binary: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<bool, String> {
        Ok(!self.connected_providers(binary, path_env, profile_dir)?.is_empty())
    }

    fn connected_providers(
        &self,
        binary: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<Vec<String>, String> {
        let mut cmd = Command::new(binary);
        configure_engine_command(&mut cmd, path_env, profile_dir);
        let output = cmd
            .args(["auth", "list", "--format", "json", "--standalone"])
            .output()
            .map_err(|err| format!("Не удалось запустить opencode: {err}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                "Не удалось проверить авторизацию OpenCode".to_string()
            } else {
                stderr
            });
        }
        let value: Value = serde_json::from_slice(&output.stdout)
            .map_err(|err| format!("Некорректный ответ opencode auth list: {err}"))?;
        Ok(crate::opencode::parse_connected_providers(&value))
    }

    fn start_server(
        &self,
        binary: &str,
        path_env: &str,
        profile_dir: &Path,
    ) -> Result<EngineServer, String> {
        let mut cmd = Command::new(binary);
        configure_engine_command(&mut cmd, path_env, profile_dir);
        let mut child = cmd
            .args(["serve", "--hostname", "127.0.0.1", "--port", "0"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| format!("Не удалось запустить сервер OpenCode: {err}"))?;
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Не удалось захватить stdout сервера OpenCode".to_string());
        };
        let Some(stderr) = child.stderr.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Не удалось захватить stderr сервера OpenCode".to_string());
        };

        let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let tail_err = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                let line = line.trim_end_matches('\r').to_string();
                if line.trim().is_empty() {
                    continue;
                }
                let mut tail = tail_err.lock().unwrap();
                tail.push_back(line);
                while tail.len() > 40 {
                    tail.pop_front();
                }
            }
        });

        let (tx, rx) = mpsc::channel::<Result<EngineService, String>>();
        let tail_out = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            let mut url: Option<String> = None;
            let mut password: Option<String> = None;
            let mut sent = false;
            for line in reader.lines().map_while(Result::ok) {
                if let Some(found) = parse_server_url(&line) {
                    url = Some(found);
                }
                if let Some(found) = parse_server_password(&line) {
                    password = Some(found);
                }
                if !sent {
                    if let (Some(url), Some(password)) = (&url, &password) {
                        let _ = tx.send(Ok(EngineService {
                            url: url.clone(),
                            password: password.clone(),
                        }));
                        sent = true;
                    }
                }
            }
            if !sent {
                let detail = tail_out
                    .lock()
                    .unwrap()
                    .iter()
                    .cloned()
                    .collect::<Vec<_>>()
                    .join("\n");
                let message = if detail.trim().is_empty() {
                    "Сервер OpenCode завершился до запуска".to_string()
                } else {
                    format!("Сервер OpenCode завершился до запуска: {detail}")
                };
                let _ = tx.send(Err(message));
            }
        });

        match rx.recv_timeout(Duration::from_secs(20)) {
            Ok(Ok(service)) => Ok(EngineServer { service, child }),
            Ok(Err(message)) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(message)
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                Err("Сервер OpenCode не ответил вовремя".to_string())
            }
        }
    }

    fn spawn_run(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
        profile_dir: &Path,
        spec: &EngineRunSpec,
    ) -> Result<Child, String> {
        let args = build_args(
            &spec.prompt,
            &spec.files,
            spec.model.as_deref(),
            spec.extra_args.as_deref(),
            spec.session.as_deref(),
        );
        let mut cmd = Command::new(binary);
        configure_engine_command(&mut cmd, path_env, profile_dir);
        cmd.args(&args)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| format!("Не удалось запустить opencode: {err}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::PathBuf;

    struct FakeResolver {
        override_result: Result<String, String>,
        bundled: Option<String>,
        path_result: Result<String, String>,
        calls: RefCell<Vec<&'static str>>,
    }

    impl FakeResolver {
        fn new(
            override_result: Result<String, String>,
            bundled: Option<String>,
            path_result: Result<String, String>,
        ) -> Self {
            Self {
                override_result,
                bundled,
                path_result,
                calls: RefCell::new(Vec::new()),
            }
        }
    }

    impl EngineResolver for FakeResolver {
        fn resolve_override(&self, value: &str, _path_env: &str) -> Result<String, String> {
            self.calls.borrow_mut().push("override");
            self.override_result
                .clone()
                .map(|path| format!("{path}:{value}"))
        }

        fn resolve_bundled(&self) -> Option<String> {
            self.calls.borrow_mut().push("bundled");
            self.bundled.clone()
        }

        fn resolve_path(&self, _path_env: &str) -> Result<String, String> {
            self.calls.borrow_mut().push("path");
            self.path_result.clone()
        }
    }

    #[test]
    fn explicit_override_wins_over_bundled_and_path() {
        let resolver = FakeResolver::new(
            Ok("/custom/opencode".to_string()),
            Some("/app/opencode".to_string()),
            Ok("/usr/bin/opencode".to_string()),
        );
        let resolved = resolve_engine(&resolver, "  /custom/opencode  ", "/usr/bin").unwrap();
        assert_eq!(resolved.binary, "/custom/opencode:/custom/opencode");
        assert_eq!(resolved.source, EngineSource::Override);
        assert_eq!(*resolver.calls.borrow(), vec!["override"]);
    }

    #[test]
    fn bundled_engine_wins_over_path_when_no_override() {
        let resolver = FakeResolver::new(
            Ok("/custom/opencode".to_string()),
            Some("/app/opencode".to_string()),
            Ok("/usr/bin/opencode".to_string()),
        );
        let resolved = resolve_engine(&resolver, "   ", "/usr/bin").unwrap();
        assert_eq!(resolved.binary, "/app/opencode");
        assert_eq!(resolved.source, EngineSource::Bundled);
        assert_eq!(*resolver.calls.borrow(), vec!["bundled"]);
    }

    #[test]
    fn falls_back_to_login_shell_path() {
        let resolver = FakeResolver::new(
            Ok("/custom/opencode".to_string()),
            None,
            Ok("/usr/bin/opencode".to_string()),
        );
        let resolved = resolve_engine(&resolver, "", "/usr/bin").unwrap();
        assert_eq!(resolved.binary, "/usr/bin/opencode");
        assert_eq!(resolved.source, EngineSource::Path);
        assert_eq!(*resolver.calls.borrow(), vec!["bundled", "path"]);
    }

    #[test]
    fn invalid_override_does_not_fall_through() {
        let resolver = FakeResolver::new(
            Err("override missing".to_string()),
            Some("/app/opencode".to_string()),
            Ok("/usr/bin/opencode".to_string()),
        );
        let err = resolve_engine(&resolver, "/nope/opencode", "/usr/bin").unwrap_err();
        assert_eq!(err, "override missing");
        assert_eq!(*resolver.calls.borrow(), vec!["override"]);
    }

    #[test]
    fn missing_everywhere_reports_error_status() {
        let resolver = FakeResolver::new(
            Ok("/custom/opencode".to_string()),
            None,
            Err("opencode not found".to_string()),
        );
        let resolution = resolve_engine(&resolver, "", "/usr/bin");
        let mut version_looked_up = false;
        let status = engine_status(resolution, |_| {
            version_looked_up = true;
            Some("2.7.0".to_string())
        });
        assert!(!status.ok);
        assert_eq!(status.path, None);
        assert_eq!(status.source, None);
        assert_eq!(status.version, None);
        assert_eq!(status.message.as_deref(), Some("opencode not found"));
        assert!(!version_looked_up);
    }

    #[test]
    fn status_reports_source_and_version() {
        let resolver = FakeResolver::new(
            Ok("/custom/opencode".to_string()),
            None,
            Ok("/usr/bin/opencode".to_string()),
        );
        let resolution = resolve_engine(&resolver, "/custom/opencode", "/usr/bin");
        let status = engine_status(resolution, |binary| {
            assert_eq!(binary, "/custom/opencode:/custom/opencode");
            Some("2.7.0".to_string())
        });
        assert!(status.ok);
        assert_eq!(
            status.path.as_deref(),
            Some("/custom/opencode:/custom/opencode")
        );
        assert_eq!(status.source, Some(EngineSource::Override));
        assert_eq!(status.version.as_deref(), Some("2.7.0"));
        assert_eq!(status.message, None);
    }

    #[test]
    fn status_serializes_source_lowercase() {
        assert_eq!(
            serde_json::to_value(EngineSource::Bundled).unwrap(),
            "bundled"
        );
        assert_eq!(
            serde_json::to_value(EngineSource::Override).unwrap(),
            "override"
        );
        assert_eq!(serde_json::to_value(EngineSource::Path).unwrap(), "path");

        let status = EngineStatus {
            ok: true,
            path: Some("/usr/bin/opencode".to_string()),
            source: Some(EngineSource::Path),
            version: Some("2.7.0".to_string()),
            message: None,
        };
        let value = serde_json::to_value(status).unwrap();
        assert_eq!(value["source"], "path");
        assert_eq!(value["version"], "2.7.0");
        assert_eq!(value["ok"], true);
    }

    #[test]
    fn parses_version_from_cli_output() {
        assert_eq!(parse_version("opencode v2.7.0\n").as_deref(), Some("2.7.0"));
        assert_eq!(parse_version("v2.7.0").as_deref(), Some("2.7.0"));
        assert_eq!(parse_version("2.7.0").as_deref(), Some("2.7.0"));
        assert_eq!(
            parse_version("opencode v2.7.0-beta.1").as_deref(),
            Some("2.7.0-beta.1")
        );
        assert_eq!(parse_version("\n  \n"), None);
        assert_eq!(parse_version("opencode"), None);
    }

    #[test]
    fn pinned_version_comes_from_pin_file() {
        assert_eq!(pinned_version().as_deref(), Some("2.7.0"));
    }

    #[test]
    fn bundled_source_falls_back_to_pinned_version() {
        assert_eq!(
            fallback_version(EngineSource::Bundled, None).as_deref(),
            Some("2.7.0")
        );
        assert_eq!(
            fallback_version(EngineSource::Bundled, Some("2.7.0".to_string())).as_deref(),
            Some("2.7.0")
        );
        assert_eq!(fallback_version(EngineSource::Override, None), None);
        assert_eq!(fallback_version(EngineSource::Path, None), None);
    }

    #[test]
    fn bundled_locator_finds_executable_next_to_exe() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "snapcode-engine-locator-{}-{}",
            std::process::id(),
            "finds"
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let sidecar = dir.join(bundled_binary_name());
        fs::write(&sidecar, b"#!/bin/sh\n").unwrap();
        let mut perms = fs::metadata(&sidecar).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&sidecar, perms).unwrap();

        let exe = dir.join("snapcode");
        assert_eq!(
            bundled_binary_at(&exe),
            Some(sidecar.to_string_lossy().into_owned())
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bundled_locator_ignores_missing_or_non_executable_file() {
        let dir = std::env::temp_dir().join(format!(
            "snapcode-engine-locator-{}-{}",
            std::process::id(),
            "missing"
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("snapcode");
        assert_eq!(bundled_binary_at(&exe), None);

        fs::write(dir.join(bundled_binary_name()), b"not executable").unwrap();
        assert_eq!(bundled_binary_at(&exe), None);

        let _ = fs::remove_dir_all(&dir);
    }

    struct LocatorResolver {
        exe: PathBuf,
        path_result: Result<String, String>,
        calls: RefCell<Vec<&'static str>>,
    }

    impl EngineResolver for LocatorResolver {
        fn resolve_override(&self, value: &str, _path_env: &str) -> Result<String, String> {
            self.calls.borrow_mut().push("override");
            Ok(value.to_string())
        }

        fn resolve_bundled(&self) -> Option<String> {
            self.calls.borrow_mut().push("bundled");
            bundled_binary_at(&self.exe)
        }

        fn resolve_path(&self, _path_env: &str) -> Result<String, String> {
            self.calls.borrow_mut().push("path");
            self.path_result.clone()
        }
    }

    #[test]
    fn locator_bundled_sidecar_wins_over_path_and_override_wins_first() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "snapcode-engine-locator-{}-{}",
            std::process::id(),
            "order"
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let sidecar = dir.join(bundled_binary_name());
        fs::write(&sidecar, b"#!/bin/sh\n").unwrap();
        let mut perms = fs::metadata(&sidecar).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&sidecar, perms).unwrap();
        let exe = dir.join("snapcode");

        let resolver = LocatorResolver {
            exe: exe.clone(),
            path_result: Ok("/usr/bin/opencode".to_string()),
            calls: RefCell::new(Vec::new()),
        };
        let bundled = resolve_engine(&resolver, "", "/usr/bin").unwrap();
        assert_eq!(bundled.binary, sidecar.to_string_lossy());
        assert_eq!(bundled.source, EngineSource::Bundled);
        assert_eq!(*resolver.calls.borrow(), vec!["bundled"]);

        let resolver = LocatorResolver {
            exe,
            path_result: Ok("/usr/bin/opencode".to_string()),
            calls: RefCell::new(Vec::new()),
        };
        let overridden = resolve_engine(&resolver, "/custom/opencode", "/usr/bin").unwrap();
        assert_eq!(overridden.binary, "/custom/opencode");
        assert_eq!(overridden.source, EngineSource::Override);
        assert_eq!(*resolver.calls.borrow(), vec!["override"]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn locator_missing_everywhere_falls_back_to_path_or_error() {
        let dir = std::env::temp_dir().join(format!(
            "snapcode-engine-locator-{}-{}",
            std::process::id(),
            "none"
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("snapcode");

        let resolver = LocatorResolver {
            exe: exe.clone(),
            path_result: Ok("/usr/bin/opencode".to_string()),
            calls: RefCell::new(Vec::new()),
        };
        let fallback = resolve_engine(&resolver, "", "/usr/bin").unwrap();
        assert_eq!(fallback.binary, "/usr/bin/opencode");
        assert_eq!(fallback.source, EngineSource::Path);

        let resolver = LocatorResolver {
            exe,
            path_result: Err("opencode not found".to_string()),
            calls: RefCell::new(Vec::new()),
        };
        let err = resolve_engine(&resolver, "", "/usr/bin").unwrap_err();
        assert_eq!(err, "opencode not found");
        assert_eq!(*resolver.calls.borrow(), vec!["bundled", "path"]);

        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod profile_tests {
    use super::*;
    use std::collections::HashMap;
    use std::ffi::OsString;
    use std::path::PathBuf;

    fn effective_permission(config: &Value, action: &str) -> String {
        let mut effect = "ask".to_string();
        for rule in config["permissions"].as_array().expect("permissions array") {
            let rule_action = rule["action"].as_str().expect("action");
            if rule_action == "*" || rule_action == action {
                effect = rule["effect"].as_str().expect("effect").to_string();
            }
        }
        effect
    }

    #[test]
    fn managed_profile_has_required_top_level_fields() {
        let config = managed_profile_config();
        assert_eq!(config["$schema"], "https://opencode.ai/config.json");
        assert_eq!(config["update"], "disable");
        assert_eq!(config["default_agent"], "build");
        let system = config["agents"]["build"]["system"]
            .as_str()
            .expect("system prompt");
        assert!(system.contains("Snapcode"));
        assert!(system.to_lowercase().contains("confirm"));
    }

    #[test]
    fn managed_profile_permission_defaults_are_safe() {
        let config = managed_profile_config();
        for action in [
            "read",
            "glob",
            "grep",
            "skill",
            "question",
            "webfetch",
            "websearch",
        ] {
            assert_eq!(
                effective_permission(&config, action),
                "allow",
                "{action} should be allowed"
            );
        }
        for action in ["edit", "shell", "external_directory", "execute", "subagent"] {
            assert_eq!(
                effective_permission(&config, action),
                "ask",
                "{action} should require confirmation"
            );
        }
        assert_eq!(effective_permission(&config, "unknown_action"), "ask");
        let rules = config["permissions"].as_array().unwrap();
        assert_eq!(rules.first().unwrap()["action"], "*");
        assert_eq!(rules.first().unwrap()["effect"], "ask");
        assert!(rules.iter().all(|rule| rule["resource"] == "*"));
    }

    #[test]
    fn managed_profile_json_round_trips_with_newline() {
        let text = managed_profile_json();
        assert!(text.ends_with('\n'));
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed, managed_profile_config());
    }

    #[test]
    fn ensure_managed_profile_writes_and_updates_file() {
        let dir = std::env::temp_dir().join(format!(
            "snapcode-profile-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("opencode.json"), "stale").unwrap();

        ensure_managed_profile(&dir).unwrap();

        let text = fs::read_to_string(dir.join("opencode.json")).unwrap();
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed, managed_profile_config());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn configure_engine_command_isolates_profile() {
        let profile = PathBuf::from("/tmp/snapcode-engine-config");
        let mut cmd = Command::new("opencode");
        configure_engine_command(&mut cmd, "/usr/bin:/bin", &profile);
        let envs: HashMap<OsString, Option<OsString>> = cmd
            .get_envs()
            .map(|(key, value)| (key.to_os_string(), value.map(|v| v.to_os_string())))
            .collect();
        assert_eq!(
            envs.get(&OsString::from("OPENCODE_CONFIG_DIR"))
                .and_then(|v| v.clone()),
            Some(OsString::from("/tmp/snapcode-engine-config"))
        );
        assert_eq!(
            envs.get(&OsString::from("OPENCODE_CONFIG_PROJECT_DISABLE"))
                .and_then(|v| v.clone()),
            Some(OsString::from("1"))
        );
        assert_eq!(
            envs.get(&OsString::from("OPENCODE_DISABLE_AUTOUPDATE"))
                .and_then(|v| v.clone()),
            Some(OsString::from("1"))
        );
        assert_eq!(
            envs.get(&OsString::from("PATH")).and_then(|v| v.clone()),
            Some(OsString::from("/usr/bin:/bin"))
        );
    }
}

#[cfg(test)]
mod server_tests {
    use super::*;

    #[test]
    fn parses_server_listening_url() {
        assert_eq!(
            parse_server_url("server listening on http://127.0.0.1:54321").as_deref(),
            Some("http://127.0.0.1:54321")
        );
        assert_eq!(
            parse_server_url("  server listening on http://127.0.0.1:9000/  ").as_deref(),
            Some("http://127.0.0.1:9000")
        );
        assert_eq!(parse_server_url("server password abc"), None);
        assert_eq!(parse_server_url("listening elsewhere"), None);
    }

    #[test]
    fn parses_server_password() {
        assert_eq!(
            parse_server_password("server password s3cr3t").as_deref(),
            Some("s3cr3t")
        );
        assert_eq!(
            parse_server_password("  server password   abc123  ").as_deref(),
            Some("abc123")
        );
        assert_eq!(parse_server_password("server password"), None);
        assert_eq!(parse_server_password("server listening on http://x"), None);
    }
}
