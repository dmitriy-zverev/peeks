use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::Duration,
};

use serde::Serialize;
use serde_json::Value;

use crate::opencode::{
    build_args, expand_tilde, is_executable, parse_auth_has_credentials, parse_current_model,
    parse_models_output, search_in_path,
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

#[derive(Debug, Clone, Default)]
pub struct EngineRunSpec {
    pub prompt: String,
    pub files: Vec<String>,
    pub model: Option<String>,
    pub extra_args: Option<String>,
    pub session: Option<String>,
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
    fn status(&self, override_path: &str, path_env: &str) -> EngineStatus;
    fn version(&self, binary: &str, path_env: &str) -> Option<String>;
    fn models(&self, binary: &str, cwd: &str, path_env: &str) -> Result<Vec<ModelOption>, String>;
    fn current_model(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
    ) -> Result<Option<String>, String>;
    fn debug_config(&self, binary: &str, cwd: &str, path_env: &str) -> Result<Value, String>;
    fn auth_configured(&self, binary: &str, path_env: &str) -> Result<bool, String>;
    fn service(&self, binary: &str, path_env: &str) -> Result<EngineService, String>;
    fn spawn_run(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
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

    fn service_url(binary: &str, path_env: &str) -> Option<String> {
        let output = Command::new(binary)
            .args(["service", "status"])
            .env("PATH", path_env)
            .output()
            .ok()?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        stdout
            .lines()
            .map(str::trim)
            .find(|line| line.starts_with("http://") || line.starts_with("https://"))
            .map(|line| line.trim_end_matches('/').to_string())
    }

    fn end_service_url(binary: &str, path_env: &str) -> Result<String, String> {
        let mut url = Self::service_url(binary, path_env);
        if url.is_none() {
            let _ = Command::new(binary)
                .args(["service", "start"])
                .env("PATH", path_env)
                .output();
            for _ in 0..25 {
                thread::sleep(Duration::from_millis(120));
                url = Self::service_url(binary, path_env);
                if url.is_some() {
                    break;
                }
            }
        }
        url.ok_or_else(|| {
            "Фоновый сервис OpenCode недоступен. Запустите `opencode service start`.".to_string()
        })
    }
}

fn config_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("opencode");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".to_string());
    PathBuf::from(home).join(".config").join("opencode")
}

fn read_service_password() -> Option<String> {
    let path = config_dir().join("service.json");
    let text = fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    value
        .get("password")
        .and_then(Value::as_str)
        .map(str::to_string)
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

    fn status(&self, override_path: &str, path_env: &str) -> EngineStatus {
        let resolution = self.resolve(override_path, path_env);
        let source = resolution.as_ref().ok().map(|resolved| resolved.source);
        engine_status(resolution, |binary| {
            fallback_version(
                source.unwrap_or(EngineSource::Path),
                self.version(binary, path_env),
            )
        })
    }

    fn version(&self, binary: &str, path_env: &str) -> Option<String> {
        let output = Command::new(binary)
            .arg("--version")
            .env("PATH", path_env)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        parse_version(&String::from_utf8_lossy(&output.stdout))
    }

    fn models(&self, binary: &str, cwd: &str, path_env: &str) -> Result<Vec<ModelOption>, String> {
        let output = Command::new(binary)
            .arg("models")
            .current_dir(cwd)
            .env("PATH", path_env)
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
    ) -> Result<Option<String>, String> {
        let value = self.debug_config(binary, cwd, path_env)?;
        Ok(parse_current_model(&value))
    }

    fn debug_config(&self, binary: &str, cwd: &str, path_env: &str) -> Result<Value, String> {
        let output = Command::new(binary)
            .args(["debug", "config"])
            .current_dir(cwd)
            .env("PATH", path_env)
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

    fn auth_configured(&self, binary: &str, path_env: &str) -> Result<bool, String> {
        let output = Command::new(binary)
            .args(["auth", "list", "--format", "json"])
            .env("PATH", path_env)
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
        Ok(parse_auth_has_credentials(&value))
    }

    fn service(&self, binary: &str, path_env: &str) -> Result<EngineService, String> {
        let url = Self::end_service_url(binary, path_env)?;
        let password = read_service_password().ok_or_else(|| {
            "Не найден пароль сервиса OpenCode (~/.config/opencode/service.json).".to_string()
        })?;
        Ok(EngineService { url, password })
    }

    fn spawn_run(
        &self,
        binary: &str,
        cwd: &str,
        path_env: &str,
        spec: &EngineRunSpec,
    ) -> Result<Child, String> {
        let args = build_args(
            &spec.prompt,
            &spec.files,
            spec.model.as_deref(),
            spec.extra_args.as_deref(),
            spec.session.as_deref(),
        );
        Command::new(binary)
            .args(&args)
            .current_dir(cwd)
            .env("PATH", path_env)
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
