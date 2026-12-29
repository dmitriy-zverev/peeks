use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::Engine as _;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;

use crate::opencode_api::{self, ServiceInfo};

/// Shared state of the single background OpenCode task.
#[derive(Clone)]
pub struct TaskState {
    inner: Arc<Mutex<TaskInner>>,
    path_env: Arc<Mutex<String>>,
    running: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
    exited: Arc<AtomicBool>,
    run_counter: Arc<AtomicU64>,
    models_cache: Arc<Mutex<Option<(String, Vec<ModelOption>)>>>,
    chat: Arc<Mutex<ChatStore>>,
}

struct TaskInner {
    pid: Option<u32>,
    /// Active command executed through the OpenCode HTTP API: (session id, service).
    api_session: Option<(String, ServiceInfo)>,
    run_id: u64,
}

const MAX_PROMPT_HISTORY: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct ChatEntry {
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    user_prompt: String,
    #[serde(default)]
    response: String,
    #[serde(default)]
    attachments: u32,
    #[serde(default)]
    cancelled: bool,
    #[serde(default)]
    error: Option<String>,
    /// Sent prompts for this workspace in chronological order (oldest first).
    #[serde(default)]
    history: Vec<String>,
    #[serde(skip)]
    active_run: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChatStateView {
    pub session_id: String,
    pub user_prompt: String,
    pub response: String,
    pub attachments: u32,
    pub cancelled: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChatSyncView {
    pub state: Option<ChatStateView>,
    pub running: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    pub updated: i64,
    pub directory: String,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChatCard {
    pub id: String,
    pub user_prompt: String,
    pub response: String,
    pub attachments: u32,
    pub created: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionContentMatch {
    pub session_id: String,
    pub snippet: String,
    pub hits: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UsageMeter {
    #[serde(default)]
    pub percent: f64,
    #[serde(default)]
    pub limited: bool,
    #[serde(default, rename(deserialize = "resetsAt", serialize = "resets_at"))]
    pub resets_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct GoUsage {
    pub rolling: UsageMeter,
    pub weekly: UsageMeter,
    pub monthly: Option<UsageMeter>,
    pub usage_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct SpendStats {
    pub cost: f64,
    pub tokens_input: i64,
    pub tokens_output: i64,
    pub tokens_reasoning: i64,
    pub tokens_cache_read: i64,
    pub tokens_cache_write: i64,
    pub tokens_total: i64,
    pub sessions: i64,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct UsageInfo {
    pub go: Option<GoUsage>,
    pub session: SpendStats,
    pub total: SpendStats,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct ChatStoreFile {
    #[serde(default)]
    entries: HashMap<String, ChatEntry>,
}

struct ChatStore {
    path: Option<PathBuf>,
    entries: HashMap<String, ChatEntry>,
}

fn save_chat_store(store: &ChatStore) {
    let Some(path) = &store.path else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let file = ChatStoreFile {
        entries: store.entries.clone(),
    };
    if let Ok(json) = serde_json::to_string_pretty(&file) {
        let tmp = path.with_extension("json.tmp");
        if fs::write(&tmp, json).is_ok() {
            let _ = fs::rename(&tmp, path);
        }
    }
}

impl TaskState {
    pub fn new(path_env: String, data_dir: PathBuf) -> Self {
        let chat_path = data_dir.join("chat-state.json");
        let mut entries = fs::read_to_string(&chat_path)
            .ok()
            .and_then(|text| serde_json::from_str::<ChatStoreFile>(&text).ok())
            .map(|file| file.entries)
            .unwrap_or_default();
        // Migrate chat-state files written before prompt history was stored.
        for entry in entries.values_mut() {
            let prompt = entry.user_prompt.trim();
            if entry.history.is_empty() && !prompt.is_empty() {
                entry.history.push(prompt.to_string());
            }
        }
        Self {
            inner: Arc::new(Mutex::new(TaskInner {
                pid: None,
                api_session: None,
                run_id: 0,
            })),
            path_env: Arc::new(Mutex::new(path_env)),
            running: Arc::new(AtomicBool::new(false)),
            cancelled: Arc::new(AtomicBool::new(false)),
            exited: Arc::new(AtomicBool::new(true)),
            run_counter: Arc::new(AtomicU64::new(0)),
            models_cache: Arc::new(Mutex::new(None)),
            chat: Arc::new(Mutex::new(ChatStore {
                path: Some(chat_path),
                entries,
            })),
        }
    }

    pub fn path_env(&self) -> String {
        self.path_env.lock().unwrap().clone()
    }

    fn next_run_id(&self) -> u64 {
        self.run_counter.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    fn chat_session(&self, workspace: &str) -> Option<String> {
        let store = self.chat.lock().unwrap();
        store
            .entries
            .get(workspace)
            .map(|entry| entry.session_id.trim().to_string())
            .filter(|id| !id.is_empty())
    }

    fn chat_set_session(&self, workspace: &str, session_id: &str) {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return;
        }
        let mut store = self.chat.lock().unwrap();
        let entry = store.entries.entry(workspace.to_string()).or_default();
        if entry.session_id != session_id {
            entry.session_id = session_id.to_string();
            save_chat_store(&store);
        }
    }

    fn chat_start_exchange(
        &self,
        workspace: &str,
        run_id: u64,
        user_prompt: &str,
        attachments: usize,
    ) {
        let mut store = self.chat.lock().unwrap();
        let entry = store.entries.entry(workspace.to_string()).or_default();
        entry.user_prompt = user_prompt.to_string();
        entry.response.clear();
        entry.attachments = attachments as u32;
        entry.cancelled = false;
        entry.error = None;
        entry.active_run = Some(run_id);
        let prompt = user_prompt.trim();
        if !prompt.is_empty() && entry.history.last().map(String::as_str) != Some(prompt) {
            entry.history.push(prompt.to_string());
            if entry.history.len() > MAX_PROMPT_HISTORY {
                let overflow = entry.history.len() - MAX_PROMPT_HISTORY;
                entry.history.drain(..overflow);
            }
        }
        save_chat_store(&store);
    }

    fn chat_history(&self, workspace: &str) -> Vec<String> {
        let store = self.chat.lock().unwrap();
        store
            .entries
            .get(workspace)
            .map(|entry| entry.history.clone())
            .unwrap_or_default()
    }

    /// Store a previously selected OpenCode session as the current exchange
    /// for `workspace`, keeping the workspace prompt history intact.
    fn chat_set_exchange(
        &self,
        workspace: &str,
        session_id: &str,
        user_prompt: &str,
        response: &str,
        attachments: u32,
    ) {
        let mut store = self.chat.lock().unwrap();
        let entry = store.entries.entry(workspace.to_string()).or_default();
        entry.session_id = session_id.to_string();
        entry.user_prompt = user_prompt.to_string();
        entry.response = response.to_string();
        entry.attachments = attachments;
        entry.cancelled = false;
        entry.error = None;
        entry.active_run = None;
        save_chat_store(&store);
    }

    fn chat_update_outcome(
        &self,
        workspace: &str,
        run_id: u64,
        response: String,
        cancelled: bool,
        error: Option<String>,
    ) {
        let mut store = self.chat.lock().unwrap();
        let Some(entry) = store.entries.get_mut(workspace) else {
            return;
        };
        if entry.active_run != Some(run_id) {
            return;
        }
        entry.response = response;
        entry.cancelled = cancelled;
        entry.error = error;
        entry.active_run = None;
        save_chat_store(&store);
    }

    fn chat_clear(&self, workspace: &str) {
        let mut store = self.chat.lock().unwrap();
        let Some(entry) = store.entries.get_mut(workspace) else {
            return;
        };
        entry.session_id.clear();
        entry.user_prompt.clear();
        entry.response.clear();
        entry.attachments = 0;
        entry.cancelled = false;
        entry.error = None;
        entry.active_run = None;
        save_chat_store(&store);
    }

    fn chat_view(&self, workspace: &str) -> Option<ChatStateView> {
        let store = self.chat.lock().unwrap();
        let entry = store.entries.get(workspace)?;
        let has_state = !entry.session_id.trim().is_empty()
            || !entry.user_prompt.is_empty()
            || !entry.response.is_empty()
            || entry.error.is_some()
            || entry.cancelled;
        if !has_state {
            return None;
        }
        Some(ChatStateView {
            session_id: entry.session_id.clone(),
            user_prompt: entry.user_prompt.clone(),
            response: entry.response.clone(),
            attachments: entry.attachments,
            cancelled: entry.cancelled,
            error: entry.error.clone(),
        })
    }
}

/// Events emitted to the frontend on the `opencode-event` channel.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OpenCodeEvent {
    Started {
        run_id: u64,
        pid: u32,
    },
    Text {
        run_id: u64,
        part_id: String,
        text: String,
    },
    Tool {
        run_id: u64,
        tool: String,
        status: String,
        title: Option<String>,
    },
    StepStart {
        run_id: u64,
    },
    StepFinish {
        run_id: u64,
        reason: Option<String>,
    },
    Log {
        run_id: u64,
        line: String,
    },
    Stderr {
        run_id: u64,
        line: String,
    },
    Error {
        run_id: u64,
        message: String,
    },
    Done {
        run_id: u64,
        exit_code: Option<i32>,
        success: bool,
        cancelled: bool,
        error: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct BinaryStatus {
    pub ok: bool,
    pub path: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ModelOption {
    pub id: String,
    pub provider: String,
    pub model: String,
}

fn model_ref_to_string(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Object(map) => {
            let provider = map
                .get("providerID")
                .or_else(|| map.get("providerId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let model = map
                .get("model")
                .or_else(|| map.get("modelID"))
                .or_else(|| map.get("modelId"))
                .or_else(|| map.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match (provider, model) {
                (Some(provider), Some(model)) => Some(format!("{provider}/{model}")),
                (None, Some(model)) => Some(model.to_string()),
                _ => None,
            }
        }
        _ => None,
    }
}

/// Resolve the model OpenCode currently uses for its default `build` agent from
/// the documents returned by `opencode debug config`.
pub fn parse_current_model(value: &Value) -> Option<String> {
    let docs = value.as_array()?;
    let mut build_model: Option<String> = None;
    let mut top_model: Option<String> = None;

    for doc in docs {
        if doc.get("type").and_then(Value::as_str) != Some("document") {
            continue;
        }
        let Some(info) = doc.get("info") else {
            continue;
        };
        for agents_key in ["agents", "agent"] {
            if let Some(model) = info
                .get(agents_key)
                .and_then(|agents| agents.get("build"))
                .and_then(|build| build.get("model"))
                .and_then(model_ref_to_string)
            {
                build_model = Some(model);
            }
        }
        if let Some(model) = info.get("model").and_then(model_ref_to_string) {
            top_model = Some(model);
        }
    }

    build_model.or(top_model)
}

pub fn parse_models_output(stdout: &str) -> Vec<ModelOption> {
    let mut seen = std::collections::HashSet::new();
    let mut models = Vec::new();
    for line in stdout.lines() {
        let id = line.trim();
        if id.is_empty()
            || id.starts_with('#')
            || id.chars().any(char::is_whitespace)
            || !seen.insert(id.to_string())
        {
            continue;
        }
        let (provider, model) = match id.split_once('/') {
            Some((provider, model)) => (provider.to_string(), model.to_string()),
            None => ("opencode".to_string(), id.to_string()),
        };
        models.push(ModelOption {
            id: id.to_string(),
            provider,
            model,
        });
    }
    models
}

pub fn get_current_model_blocking(
    binary_path: &str,
    cwd: &str,
    path_env: &str,
) -> Result<Option<String>, String> {
    let output = Command::new(binary_path)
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
    let value: Value = serde_json::from_slice(&output.stdout)
        .map_err(|err| format!("Некорректный ответ opencode debug config: {err}"))?;
    Ok(parse_current_model(&value))
}

pub fn list_models_blocking(
    binary_path: &str,
    cwd: &str,
    path_env: &str,
) -> Result<Vec<ModelOption>, String> {
    let output = Command::new(binary_path)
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

/// Translate one NDJSON line from `opencode run --format json` into UI events.
pub fn translate_event(run_id: u64, value: &Value) -> Vec<OpenCodeEvent> {
    let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "text" => {
            let part = value.get("part");
            let part_id = part
                .and_then(|p| p.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let text = part
                .and_then(|p| p.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if text.is_empty() {
                vec![]
            } else {
                vec![OpenCodeEvent::Text {
                    run_id,
                    part_id,
                    text: text.to_string(),
                }]
            }
        }
        "tool_use" | "tool" => {
            let part = value.get("part");
            let tool = part
                .and_then(|p| p.get("tool"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let state = part.and_then(|p| p.get("state"));
            let status = state
                .and_then(|s| s.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("running")
                .to_string();
            let title = state
                .and_then(|s| s.get("title"))
                .and_then(Value::as_str)
                .map(str::to_string);
            vec![OpenCodeEvent::Tool {
                run_id,
                tool,
                status,
                title,
            }]
        }
        "step_start" => vec![OpenCodeEvent::StepStart { run_id }],
        "step_finish" => {
            let reason = value
                .get("part")
                .and_then(|p| p.get("reason"))
                .and_then(Value::as_str)
                .map(str::to_string);
            vec![OpenCodeEvent::StepFinish { run_id, reason }]
        }
        "error" => {
            let error = value.get("error");
            let message = error
                .and_then(|e| {
                    e.get("data")
                        .and_then(|d| d.get("message"))
                        .or_else(|| e.get("message"))
                })
                .and_then(Value::as_str)
                .or_else(|| value.get("message").and_then(Value::as_str))
                .unwrap_or("Неизвестная ошибка OpenCode");
            vec![OpenCodeEvent::Error {
                run_id,
                message: message.to_string(),
            }]
        }
        _ => vec![],
    }
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

pub fn expand_tilde(path: &str) -> String {
    if path == "~" {
        return std::env::var("HOME").unwrap_or_else(|_| path.to_string());
    }
    if let Some(rest) = path.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            return format!("{home}/{rest}");
        }
    }
    path.to_string()
}

pub fn home_dir() -> String {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".to_string());
    fs::canonicalize(&home)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or(home)
}

/// Expand `~`, require the directory to exist and return its canonical path.
pub fn resolve_directory(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    let raw = if trimmed.is_empty() {
        expand_tilde("~")
    } else {
        expand_tilde(trimmed)
    };
    let path = PathBuf::from(&raw);
    let canonical = fs::canonicalize(&path).map_err(|_| format!("Директория не найдена: {raw}"))?;
    if !canonical.is_dir() {
        return Err(format!("Это не директория: {raw}"));
    }
    Ok(canonical.to_string_lossy().into_owned())
}

fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

fn search_in_path(name: &str, path_env: &str) -> Option<String> {
    let mut dirs: Vec<String> = path_env
        .split(':')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    for extra in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        if !dirs.iter().any(|d| d == extra) {
            dirs.push(extra.to_string());
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        for rel in [".opencode/bin", ".local/bin", ".bun/bin", ".cargo/bin"] {
            dirs.push(format!("{home}/{rel}"));
        }
    }
    for dir in dirs {
        let candidate = PathBuf::from(dir).join(name);
        if is_executable(&candidate) {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

/// Find the `opencode` binary via an explicit override or a login-shell PATH.
pub fn resolve_binary(override_path: &str, path_env: &str) -> Result<String, String> {
    let override_path = override_path.trim();
    if !override_path.is_empty() {
        let expanded = expand_tilde(override_path);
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
        return search_in_path(override_path, path_env)
            .ok_or_else(|| format!("Бинарник «{override_path}» не найден в PATH"));
    }
    search_in_path("opencode", path_env).ok_or_else(|| {
        "opencode не найден в PATH. Установите OpenCode или укажите путь к бинарнику в настройках."
            .to_string()
    })
}

/// Minimal POSIX-like word splitting for the "extra CLI flags" setting.
pub fn split_shell_words(input: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut has_word = false;
    let mut chars = input.chars().peekable();
    let mut quote: Option<char> = None;

    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                } else if c == '\\' && q == '"' {
                    if let Some(next) = chars.next() {
                        current.push(next);
                    }
                } else {
                    current.push(c);
                }
            }
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    has_word = true;
                }
                '\\' => {
                    if let Some(next) = chars.next() {
                        current.push(next);
                        has_word = true;
                    }
                }
                c if c.is_whitespace() => {
                    if has_word {
                        words.push(std::mem::take(&mut current));
                        has_word = false;
                    }
                }
                other => {
                    current.push(other);
                    has_word = true;
                }
            },
        }
    }
    if has_word {
        words.push(current);
    }
    words
}

pub fn build_args(
    prompt: &str,
    files: &[String],
    model: Option<&str>,
    extra_args: Option<&str>,
    session: Option<&str>,
) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "run".to_string(),
        "--format".to_string(),
        "json".to_string(),
    ];
    if let Some(session) = session.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--session".to_string());
        args.push(session.to_string());
    }
    if let Some(model) = model.map(str::trim).filter(|m| !m.is_empty()) {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    for file in files {
        if !file.trim().is_empty() && Path::new(file).is_file() {
            args.push("--file".to_string());
            args.push(file.clone());
        }
    }
    if let Some(extra) = extra_args {
        args.extend(split_shell_words(extra));
    }
    if prompt.starts_with('-') {
        args.push("--".to_string());
    }
    args.push(prompt.to_string());
    args
}

#[tauri::command]
pub fn check_opencode(state: State<'_, TaskState>, binary: Option<String>) -> BinaryStatus {
    let path_env = state.path_env();
    match resolve_binary(binary.as_deref().unwrap_or(""), &path_env) {
        Ok(path) => BinaryStatus {
            ok: true,
            path: Some(path),
            message: None,
        },
        Err(message) => BinaryStatus {
            ok: false,
            path: None,
            message: Some(message),
        },
    }
}

/// True when `opencode auth list --format json` reports at least one stored
/// connection (provider credential). Used by the first-run setup guide.
pub fn parse_auth_has_credentials(value: &Value) -> bool {
    value
        .as_array()
        .map(|providers| {
            providers.iter().any(|provider| {
                provider
                    .get("connections")
                    .and_then(Value::as_array)
                    .map(|connections| !connections.is_empty())
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

pub fn has_auth_blocking(binary_path: &str, path_env: &str) -> Result<bool, String> {
    let output = Command::new(binary_path)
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

#[tauri::command]
pub fn check_opencode_auth(
    state: State<'_, TaskState>,
    binary: Option<String>,
) -> Result<bool, String> {
    let path_env = state.path_env();
    let binary_path = resolve_binary(binary.as_deref().unwrap_or(""), &path_env)?;
    has_auth_blocking(&binary_path, &path_env)
}

#[tauri::command]
pub fn get_current_model(
    state: State<'_, TaskState>,
    binary: Option<String>,
    workspace: Option<String>,
) -> Result<Option<String>, String> {
    let path_env = state.path_env();
    let binary_path = resolve_binary(binary.as_deref().unwrap_or(""), &path_env)?;
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    get_current_model_blocking(&binary_path, &cwd, &path_env)
}

#[tauri::command]
pub async fn list_opencode_models(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
) -> Result<Vec<ModelOption>, String> {
    let (path_env, binary_path, cwd) = {
        let state = app.state::<TaskState>();
        let path_env = state.path_env();
        let binary_path = resolve_binary(binary.as_deref().unwrap_or(""), &path_env)?;
        let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
        (path_env, binary_path, cwd)
    };
    let cache_key = format!("{binary_path}|{cwd}");
    if let Some(models) = app
        .state::<TaskState>()
        .models_cache
        .lock()
        .unwrap()
        .as_ref()
        .filter(|(key, _)| *key == cache_key)
        .map(|(_, models)| models.clone())
    {
        return Ok(models);
    }

    let binary_for_task = binary_path.clone();
    let cwd_for_task = cwd.clone();
    let path_env_for_task = path_env.clone();
    let models = tauri::async_runtime::spawn_blocking(move || {
        list_models_blocking(&binary_for_task, &cwd_for_task, &path_env_for_task)
    })
    .await
    .map_err(|err| format!("Ошибка загрузки моделей: {err}"))??;

    *app.state::<TaskState>().models_cache.lock().unwrap() = Some((cache_key, models.clone()));
    Ok(models)
}

#[tauri::command]
pub fn get_home_dir() -> String {
    home_dir()
}

#[tauri::command]
pub fn resolve_workspace(path: String) -> Result<String, String> {
    resolve_directory(&path)
}

#[tauri::command]
pub fn frontend_ready(app: AppHandle) {
    crate::window::show_on_startup(&app);
}

#[tauri::command]
pub fn run_opencode(
    app: AppHandle,
    state: State<'_, TaskState>,
    prompt: String,
    display_prompt: Option<String>,
    cwd: String,
    files: Option<Vec<String>>,
    model: Option<String>,
    extra_args: Option<String>,
    binary: Option<String>,
    command: Option<String>,
    skills: Option<Vec<String>>,
) -> Result<u64, String> {
    let command_name = command
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    if command_name.is_none() && prompt.trim().is_empty() {
        return Err("Пустой запрос".to_string());
    }

    let work_dir = resolve_directory(&cwd)?;
    let path_env = state.path_env();
    let binary_path = resolve_binary(binary.as_deref().unwrap_or(""), &path_env)?;
    let files = files.unwrap_or_default();
    let display_prompt = display_prompt
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            if command_name.is_some() {
                if prompt.trim().is_empty() {
                    format!("/{}", command_name.as_deref().unwrap_or(""))
                } else {
                    format!("/{} {}", command_name.as_deref().unwrap_or(""), prompt)
                }
            } else {
                prompt.clone()
            }
        });

    if let Some(command_name) = command_name {
        let skills = skills.unwrap_or_default();
        return start_command_run(
            app,
            state.inner().clone(),
            binary_path,
            path_env,
            work_dir,
            command_name,
            prompt,
            display_prompt,
            files,
            model,
            skills,
        );
    }

    let task = state.inner().clone();
    let run_id = task.next_run_id();
    {
        let mut inner = task.inner.lock().unwrap();
        if inner.pid.is_some() || inner.api_session.is_some() || task.is_running() {
            return Err("Задача уже выполняется".to_string());
        }
        inner.run_id = run_id;
    }

    let chat_session = task.chat_session(&work_dir);
    let args = build_args(
        &prompt,
        &files,
        model.as_deref(),
        extra_args.as_deref(),
        chat_session.as_deref(),
    );

    let mut command = Command::new(&binary_path);
    command
        .args(&args)
        .current_dir(&work_dir)
        .env("PATH", &path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            return Err(format!("Не удалось запустить opencode: {err}"));
        }
    };
    let pid = child.id();
    let Some(stdout) = child.stdout.take() else {
        return Err("Не удалось захватить stdout opencode".to_string());
    };
    let Some(stderr) = child.stderr.take() else {
        return Err("Не удалось захватить stderr opencode".to_string());
    };

    {
        let mut inner = task.inner.lock().unwrap();
        inner.pid = Some(pid);
    }
    task.running.store(true, Ordering::SeqCst);
    task.cancelled.store(false, Ordering::SeqCst);
    task.exited.store(false, Ordering::SeqCst);

    crate::tray::set_tray_working(&app, true);

    let _ = app.emit("opencode-event", OpenCodeEvent::Started { run_id, pid });

    let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let chat_workspace = work_dir.clone();
    task.chat_start_exchange(&chat_workspace, run_id, &display_prompt, files.len());
    let text_parts: Arc<Mutex<(Vec<String>, HashMap<String, String>)>> =
        Arc::new(Mutex::new((Vec::new(), HashMap::new())));

    // stdout reader: raw chunks on `opencode-stream`, structured events on `opencode-event`
    let app_out = app.clone();
    let task_out = task.clone();
    let workspace_out = work_dir.clone();
    let text_parts_out = Arc::clone(&text_parts);
    let stdout_handle = thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let line = line.trim_end_matches('\r').to_string();
            if line.trim().is_empty() {
                continue;
            }
            let _ = app_out.emit("opencode-stream", line.clone());
            match serde_json::from_str::<Value>(&line) {
                Ok(value) => {
                    if let Some(session_id) = value.get("sessionID").and_then(Value::as_str) {
                        task_out.chat_set_session(&workspace_out, session_id);
                    }
                    if value.get("type").and_then(Value::as_str) == Some("text") {
                        if let Some(part) = value.get("part") {
                            let part_id = part
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let text = part
                                .get("text")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            if !text.is_empty() {
                                let mut parts = text_parts_out.lock().unwrap();
                                let id = if part_id.is_empty() {
                                    format!("part-{}", parts.0.len())
                                } else {
                                    part_id
                                };
                                if !parts.1.contains_key(&id) {
                                    parts.0.push(id.clone());
                                }
                                parts.1.insert(id, text);
                            }
                        }
                    }
                    for event in translate_event(run_id, &value) {
                        let _ = app_out.emit("opencode-event", event);
                    }
                }
                Err(_) => {
                    let _ = app_out.emit("opencode-event", OpenCodeEvent::Log { run_id, line });
                }
            }
        }
    });

    // stderr reader
    let app_err = app.clone();
    let stderr_tail_err = Arc::clone(&stderr_tail);
    let stderr_handle = thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(Result::ok) {
            let line = line.trim_end_matches('\r').to_string();
            if line.trim().is_empty() {
                continue;
            }
            {
                let mut tail = stderr_tail_err.lock().unwrap();
                tail.push_back(line.clone());
                while tail.len() > 40 {
                    tail.pop_front();
                }
            }
            let _ = app_err.emit(
                "opencode-event",
                OpenCodeEvent::Stderr {
                    run_id,
                    line: line.clone(),
                },
            );
        }
    });

    // waiter
    let task_wait = task.clone();
    let app_wait = app.clone();
    let workspace_wait = work_dir.clone();
    let text_parts_wait = Arc::clone(&text_parts);
    thread::spawn(move || {
        let status = child.wait();
        task_wait.exited.store(true, Ordering::SeqCst);
        let _ = stdout_handle.join();
        let _ = stderr_handle.join();

        let exit_code = status.as_ref().ok().and_then(|s| s.code());
        let spawn_error = status.as_ref().err().map(|e| e.to_string());
        let cancelled = task_wait.cancelled.load(Ordering::SeqCst);

        {
            let mut inner = task_wait.inner.lock().unwrap();
            if inner.run_id == run_id {
                inner.pid = None;
            }
        }
        task_wait.running.store(false, Ordering::SeqCst);
        crate::tray::set_tray_working(&app_wait, false);

        let success = status.map(|s| s.success()).unwrap_or(false) && !cancelled;

        let error = if success || cancelled {
            None
        } else {
            let stderr_text = stderr_tail
                .lock()
                .unwrap()
                .iter()
                .cloned()
                .collect::<Vec<_>>()
                .join("\n");
            if !stderr_text.trim().is_empty() {
                Some(stderr_text)
            } else if let Some(err) = spawn_error {
                Some(format!("Ошибка процесса opencode: {err}"))
            } else {
                Some(format!(
                    "opencode завершился с кодом {}",
                    exit_code
                        .map(|c| c.to_string())
                        .unwrap_or_else(|| "неизвестно".to_string())
                ))
            }
        };

        let response = {
            let parts = text_parts_wait.lock().unwrap();
            parts
                .0
                .iter()
                .filter_map(|id| parts.1.get(id))
                .filter(|text| !text.trim().is_empty())
                .cloned()
                .collect::<Vec<_>>()
                .join("\n\n")
        };
        task_wait.chat_update_outcome(&workspace_wait, run_id, response, cancelled, error.clone());

        let _ = app_wait.emit(
            "opencode-event",
            OpenCodeEvent::Done {
                run_id,
                exit_code,
                success,
                cancelled,
                error,
            },
        );

        if !cancelled {
            let window_visible = app_wait
                .get_webview_window("main")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            if !window_visible {
                let body = match (success, crate::tray::is_english()) {
                    (true, false) => "OpenCode завершил задачу",
                    (false, false) => "OpenCode завершил задачу с ошибкой",
                    (true, true) => "OpenCode finished the task",
                    (false, true) => "OpenCode finished with an error",
                };
                let _ = app_wait
                    .notification()
                    .builder()
                    .title("Snapcode")
                    .body(body)
                    .show();
            }
        }
    });

    Ok(run_id)
}

const SSE_EVENT_TYPES: &[&str] = &[
    "session.step.started",
    "session.text.delta",
    "session.text.ended",
    "session.tool.input.started",
    "session.tool.called",
    "session.tool.success",
    "session.tool.failed",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
];

struct CommandRunInput {
    binary_path: String,
    path_env: String,
    work_dir: String,
    command: String,
    args_text: String,
    display_prompt: String,
    files: Vec<String>,
    model: Option<String>,
    skills: Vec<String>,
}

fn parse_model_ref(model: &str) -> Option<Value> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (provider, rest) = trimmed.split_once('/')?;
    let (id, variant) = match rest.split_once('#') {
        Some((id, variant)) => (id, Some(variant)),
        None => (rest, None),
    };
    let provider = provider.trim();
    let id = id.trim();
    if provider.is_empty() || id.is_empty() {
        return None;
    }
    let mut value = json!({ "providerID": provider, "id": id });
    if let Some(variant) = variant.map(str::trim).filter(|v| !v.is_empty()) {
        value["variant"] = json!(variant);
    }
    Some(value)
}

fn path_to_file_url(path: &str) -> String {
    let mut out = String::from("file://");
    for &byte in path.as_bytes() {
        let safe = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/');
        if safe {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn extract_api_error(body: &str, status: u16) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        if let Some(message) = value.get("message").and_then(Value::as_str) {
            return message.to_string();
        }
        if let Some(message) = value
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
        {
            return message.to_string();
        }
        if let Some(message) = value.get("error").and_then(Value::as_str) {
            return message.to_string();
        }
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        format!("HTTP {status}")
    } else {
        trimmed.chars().take(300).collect()
    }
}

fn derive_tool_title(input: Option<&Value>) -> Option<String> {
    let object = input?.as_object()?;
    for key in [
        "command",
        "cmd",
        "pattern",
        "filePath",
        "file_path",
        "path",
        "url",
        "query",
        "description",
        "title",
        "name",
    ] {
        if let Some(text) = object.get(key).and_then(Value::as_str) {
            let first_line = text.trim().lines().next().unwrap_or("").trim();
            if !first_line.is_empty() {
                let mut short: String = first_line.chars().take(80).collect();
                if first_line.chars().count() > 80 {
                    short.push('…');
                }
                return Some(short);
            }
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn start_command_run(
    app: AppHandle,
    task: TaskState,
    binary_path: String,
    path_env: String,
    work_dir: String,
    command: String,
    args_text: String,
    display_prompt: String,
    files: Vec<String>,
    model: Option<String>,
    skills: Vec<String>,
) -> Result<u64, String> {
    let run_id = task.next_run_id();
    {
        let mut inner = task.inner.lock().unwrap();
        if inner.pid.is_some() || inner.api_session.is_some() || task.is_running() {
            return Err("Задача уже выполняется".to_string());
        }
        inner.run_id = run_id;
        inner.api_session = None;
        inner.pid = None;
    }
    task.running.store(true, Ordering::SeqCst);
    task.cancelled.store(false, Ordering::SeqCst);
    task.exited.store(false, Ordering::SeqCst);
    crate::tray::set_tray_working(&app, true);
    let _ = app.emit("opencode-event", OpenCodeEvent::Started { run_id, pid: 0 });

    let app_for_task = app.clone();
    let task_for_async = task.clone();
    let input = CommandRunInput {
        binary_path,
        path_env,
        work_dir,
        command,
        args_text,
        display_prompt,
        files,
        model,
        skills,
    };

    tauri::async_runtime::spawn(async move {
        let (success, cancelled, error) =
            run_command_api(&app_for_task, &task_for_async, run_id, input).await;
        let cancelled_final =
            cancelled || (task_for_async.cancelled.load(Ordering::SeqCst) && !success);
        {
            let mut inner = task_for_async.inner.lock().unwrap();
            if inner.run_id == run_id {
                inner.api_session = None;
                inner.pid = None;
            }
        }
        task_for_async.exited.store(true, Ordering::SeqCst);
        task_for_async.running.store(false, Ordering::SeqCst);
        crate::tray::set_tray_working(&app_for_task, false);
        let _ = app_for_task.emit(
            "opencode-event",
            OpenCodeEvent::Done {
                run_id,
                exit_code: if success { Some(0) } else { None },
                success,
                cancelled: cancelled_final,
                error: if cancelled_final { None } else { error },
            },
        );
        if !cancelled_final {
            let window_visible = app_for_task
                .get_webview_window("main")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            if !window_visible {
                let body = match (success, crate::tray::is_english()) {
                    (true, false) => "OpenCode завершил задачу",
                    (false, false) => "OpenCode завершил задачу с ошибкой",
                    (true, true) => "OpenCode finished the task",
                    (false, true) => "OpenCode finished with an error",
                };
                let _ = app_for_task
                    .notification()
                    .builder()
                    .title("Snapcode")
                    .body(body)
                    .show();
            }
        }
    });

    Ok(run_id)
}

fn handle_api_event(
    app: &AppHandle,
    run_id: u64,
    session_id: &str,
    payload: &str,
    texts: &mut HashMap<String, String>,
    text_order: &mut Vec<String>,
    tool_names: &mut HashMap<String, String>,
    tool_titles: &mut HashMap<String, String>,
) -> Option<(bool, bool, Option<String>)> {
    let value: Value = serde_json::from_str(payload).ok()?;
    let event_type = value.get("type").and_then(Value::as_str).unwrap_or("");
    let data = value.get("data");
    let data_session = data
        .and_then(|d| d.get("sessionID"))
        .and_then(Value::as_str);
    if data_session != Some(session_id) {
        return None;
    }
    let emit = |event: OpenCodeEvent| {
        let _ = app.emit("opencode-event", event);
    };

    match event_type {
        "session.step.started" => {
            emit(OpenCodeEvent::StepStart { run_id });
        }
        "session.text.delta" => {
            let message_id = data
                .and_then(|d| d.get("assistantMessageID"))
                .and_then(Value::as_str)
                .unwrap_or("assistant");
            let ordinal = data
                .and_then(|d| d.get("ordinal"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let delta = data
                .and_then(|d| d.get("delta"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !delta.is_empty() {
                let key = format!("{message_id}:{ordinal}");
                if !texts.contains_key(&key) {
                    text_order.push(key.clone());
                }
                let entry = texts.entry(key.clone()).or_default();
                entry.push_str(delta);
                emit(OpenCodeEvent::Text {
                    run_id,
                    part_id: key,
                    text: entry.clone(),
                });
            }
        }
        "session.text.ended" => {
            let message_id = data
                .and_then(|d| d.get("assistantMessageID"))
                .and_then(Value::as_str)
                .unwrap_or("assistant");
            let ordinal = data
                .and_then(|d| d.get("ordinal"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let text = data
                .and_then(|d| d.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let key = format!("{message_id}:{ordinal}");
            if !texts.contains_key(&key) {
                text_order.push(key.clone());
            }
            texts.insert(key.clone(), text.to_string());
            emit(OpenCodeEvent::Text {
                run_id,
                part_id: key,
                text: text.to_string(),
            });
        }
        "session.tool.input.started" => {
            let call_id = data
                .and_then(|d| d.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let tool = data
                .and_then(|d| d.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool");
            if !call_id.is_empty() {
                tool_names.insert(call_id.to_string(), tool.to_string());
            }
            emit(OpenCodeEvent::Tool {
                run_id,
                tool: tool.to_string(),
                status: "running".to_string(),
                title: None,
            });
        }
        "session.tool.called" => {
            let call_id = data
                .and_then(|d| d.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let tool = tool_names
                .get(call_id)
                .cloned()
                .unwrap_or_else(|| "tool".to_string());
            let title = derive_tool_title(data.and_then(|d| d.get("input")));
            if let Some(title) = &title {
                tool_titles.insert(call_id.to_string(), title.clone());
            }
            emit(OpenCodeEvent::Tool {
                run_id,
                tool,
                status: "running".to_string(),
                title,
            });
        }
        "session.tool.success" | "session.tool.failed" => {
            let call_id = data
                .and_then(|d| d.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let tool = tool_names
                .get(call_id)
                .cloned()
                .unwrap_or_else(|| "tool".to_string());
            let title = tool_titles.get(call_id).cloned();
            emit(OpenCodeEvent::Tool {
                run_id,
                tool,
                status: if event_type.ends_with("failed") {
                    "error".to_string()
                } else {
                    "completed".to_string()
                },
                title,
            });
        }
        "session.execution.succeeded" => {
            return Some((true, false, None));
        }
        "session.execution.failed" => {
            let error = data
                .and_then(|d| d.get("error"))
                .map(|err| {
                    err.get("message")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| err.to_string())
                })
                .unwrap_or_else(|| "OpenCode завершил выполнение с ошибкой".to_string());
            return Some((false, false, Some(error)));
        }
        "session.execution.interrupted" => {
            let reason = data
                .and_then(|d| d.get("reason"))
                .and_then(Value::as_str)
                .unwrap_or("user");
            if reason == "user" {
                return Some((false, true, None));
            }
            return Some((
                false,
                false,
                Some(format!("OpenCode прервал выполнение ({reason})")),
            ));
        }
        _ => {}
    }
    None
}

async fn run_command_api(
    app: &AppHandle,
    task: &TaskState,
    run_id: u64,
    input: CommandRunInput,
) -> (bool, bool, Option<String>) {
    let binary_path = input.binary_path.clone();
    let path_env = input.path_env.clone();
    let service = match tauri::async_runtime::spawn_blocking(move || {
        opencode_api::ensure_service(&binary_path, &path_env)
    })
    .await
    {
        Ok(Ok(service)) => service,
        Ok(Err(error)) => return (false, false, Some(error)),
        Err(error) => {
            return (
                false,
                false,
                Some(format!("Ошибка сервиса OpenCode: {error}")),
            )
        }
    };
    let client = match opencode_api::http_client() {
        Ok(client) => client,
        Err(error) => return (false, false, Some(error)),
    };

    let existing_session = task.chat_session(&input.work_dir);
    let mut session_body = json!({
        "title": format!("/{}", input.command),
        "location": { "directory": input.work_dir },
    });
    if let Some(model) = input.model.as_deref().and_then(parse_model_ref) {
        session_body["model"] = model;
    }
    if let Some(session_id) = existing_session.as_deref() {
        session_body["id"] = json!(session_id);
    }
    let session_url = format!("{}/api/session", service.url);
    let mut session_response = match client
        .post(&session_url)
        .basic_auth("opencode", Some(&service.password))
        .json(&session_body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => return (false, false, Some(format!("OpenCode API: {error}"))),
    };
    let mut session_status = session_response.status();
    let mut session_text = session_response.text().await.unwrap_or_default();
    if !session_status.is_success() && existing_session.is_some() {
        // The stored session may be gone or belong to another location; fall
        // back to creating a fresh session with the default server ID.
        if let Some(object) = session_body.as_object_mut() {
            object.remove("id");
        }
        session_response = match client
            .post(&session_url)
            .basic_auth("opencode", Some(&service.password))
            .json(&session_body)
            .send()
            .await
        {
            Ok(response) => response,
            Err(error) => return (false, false, Some(format!("OpenCode API: {error}"))),
        };
        session_status = session_response.status();
        session_text = session_response.text().await.unwrap_or_default();
    }
    if !session_status.is_success() {
        return (
            false,
            false,
            Some(format!(
                "Не удалось создать сессию OpenCode: {}",
                extract_api_error(&session_text, session_status.as_u16())
            )),
        );
    }
    let session_id = serde_json::from_str::<Value>(&session_text)
        .ok()
        .and_then(|value| {
            value
                .pointer("/data/id")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    let Some(session_id) = session_id else {
        return (
            false,
            false,
            Some("OpenCode API вернул неожиданный ответ при создании сессии".to_string()),
        );
    };
    task.chat_set_session(&input.work_dir, &session_id);

    {
        let mut inner = task.inner.lock().unwrap();
        if inner.run_id == run_id {
            inner.api_session = Some((session_id.clone(), service.clone()));
        }
    }

    if task.cancelled.load(Ordering::SeqCst) {
        opencode_api::interrupt_session(&service, &session_id).await;
        return (false, true, None);
    }

    let sse_url = format!("{}/api/event", service.url);
    let sse_params: Vec<(&str, &str)> = SSE_EVENT_TYPES
        .iter()
        .map(|event_type| ("types", *event_type))
        .collect();
    let sse_response = match client
        .get(&sse_url)
        .basic_auth("opencode", Some(&service.password))
        .query(&sse_params)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            opencode_api::interrupt_session(&service, &session_id).await;
            return (
                false,
                false,
                Some(format!(
                    "Не удалось подключиться к событиям OpenCode: {error}"
                )),
            );
        }
    };
    if !sse_response.status().is_success() {
        let status = sse_response.status().as_u16();
        opencode_api::interrupt_session(&service, &session_id).await;
        return (
            false,
            false,
            Some(format!("OpenCode API /api/event: HTTP {status}")),
        );
    }

    let mut command_body = json!({
        "name": input.command,
        "text": input.args_text,
    });
    let file_entries: Vec<Value> = input
        .files
        .iter()
        .filter(|path| Path::new(path).is_file())
        .map(|path| json!({ "uri": path_to_file_url(path) }))
        .collect();
    if !file_entries.is_empty() {
        command_body["files"] = Value::Array(file_entries);
    }
    if !input.skills.is_empty() {
        let skills: Vec<Value> = input.skills.iter().map(|id| json!({ "id": id })).collect();
        command_body["skills"] = Value::Array(skills);
    }

    let command_url = format!("{}/api/session/{}/command", service.url, session_id);
    let command_response = match client
        .post(&command_url)
        .basic_auth("opencode", Some(&service.password))
        .json(&command_body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            opencode_api::interrupt_session(&service, &session_id).await;
            return (false, false, Some(format!("OpenCode API: {error}")));
        }
    };
    let command_status = command_response.status();
    if !command_status.is_success() {
        let body = command_response.text().await.unwrap_or_default();
        opencode_api::interrupt_session(&service, &session_id).await;
        return (
            false,
            false,
            Some(format!(
                "Команда /{} не выполнена: {}",
                input.command,
                extract_api_error(&body, command_status.as_u16())
            )),
        );
    }

    task.chat_start_exchange(
        &input.work_dir,
        run_id,
        &input.display_prompt,
        input.files.len(),
    );

    let mut stream = sse_response.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    let mut data_lines: Vec<String> = Vec::new();
    let mut texts: HashMap<String, String> = HashMap::new();
    let mut text_order: Vec<String> = Vec::new();
    let mut tool_names: HashMap<String, String> = HashMap::new();
    let mut tool_titles: HashMap<String, String> = HashMap::new();
    let mut outcome: Option<(bool, bool, Option<String>)> = None;

    while outcome.is_none() {
        let Some(chunk) = stream.next().await else {
            break;
        };
        let bytes = match chunk {
            Ok(bytes) => bytes,
            Err(error) => {
                outcome = Some(if task.cancelled.load(Ordering::SeqCst) {
                    (false, true, None)
                } else {
                    (
                        false,
                        false,
                        Some(format!("Поток событий OpenCode прерван: {error}")),
                    )
                });
                break;
            }
        };
        buffer.extend_from_slice(&bytes);
        while let Some(newline) = buffer.iter().position(|byte| *byte == b'\n') {
            let mut line_bytes: Vec<u8> = buffer.drain(..=newline).collect();
            line_bytes.pop();
            if line_bytes.last() == Some(&b'\r') {
                line_bytes.pop();
            }
            let line = String::from_utf8_lossy(&line_bytes).to_string();
            if line.is_empty() {
                if !data_lines.is_empty() {
                    let payload = data_lines.join("\n");
                    data_lines.clear();
                    if let Some(result) = handle_api_event(
                        app,
                        run_id,
                        &session_id,
                        &payload,
                        &mut texts,
                        &mut text_order,
                        &mut tool_names,
                        &mut tool_titles,
                    ) {
                        outcome = Some(result);
                        break;
                    }
                }
            } else if let Some(rest) = line.strip_prefix("data:") {
                data_lines.push(rest.trim_start().to_string());
            }
        }
    }

    let outcome = outcome.unwrap_or_else(|| {
        if task.cancelled.load(Ordering::SeqCst) {
            (false, true, None)
        } else {
            (
                false,
                false,
                Some("Соединение с OpenCode завершилось без результата".to_string()),
            )
        }
    });
    let response = text_order
        .iter()
        .filter_map(|key| texts.get(key))
        .filter(|text| !text.trim().is_empty())
        .cloned()
        .collect::<Vec<_>>()
        .join("\n\n");
    task.chat_update_outcome(
        &input.work_dir,
        run_id,
        response,
        outcome.1,
        outcome.2.clone(),
    );
    outcome
}

pub fn stop_task(state: &TaskState) {
    let (pid, api_session) = {
        let inner = state.inner.lock().unwrap();
        (inner.pid, inner.api_session.clone())
    };
    if !state.is_running() {
        return;
    }
    state.cancelled.store(true, Ordering::SeqCst);

    if let Some((session_id, service)) = api_session {
        tauri::async_runtime::spawn(async move {
            opencode_api::interrupt_session(&service, &session_id).await;
        });
        return;
    }

    let Some(pid) = pid else { return };
    unsafe {
        libc::kill(pid as i32, libc::SIGTERM);
    }
    let exited = Arc::clone(&state.exited);
    thread::spawn(move || {
        for _ in 0..20 {
            thread::sleep(Duration::from_millis(100));
            if exited.load(Ordering::SeqCst) {
                return;
            }
        }
        // Process has been reaped by the waiter? Then it is gone; never signal
        // a potentially reused PID.
        if !exited.load(Ordering::SeqCst) {
            unsafe {
                libc::kill(pid as i32, libc::SIGKILL);
            }
        }
    });
}

#[tauri::command]
pub fn stop_opencode(state: State<'_, TaskState>) {
    stop_task(&state);
}

#[tauri::command]
pub fn get_chat_state(
    state: State<'_, TaskState>,
    workspace: String,
) -> Result<Option<ChatStateView>, String> {
    let cwd = resolve_directory(&workspace)?;
    Ok(state.chat_view(&cwd))
}

struct StoredExchange {
    user_prompt: String,
    response: String,
    attachments: u32,
    running: bool,
}

fn parse_stored_exchange(value: &Value) -> Option<StoredExchange> {
    let user_prompt = value
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let attachments = value.get("files").and_then(Value::as_u64).unwrap_or(0) as u32;
    let response = value
        .get("parts")
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n")
        })
        .unwrap_or_default();
    let running = value.get("running").and_then(Value::as_u64).unwrap_or(0) != 0;
    Some(StoredExchange {
        user_prompt,
        response,
        attachments,
        running,
    })
}

fn read_stored_exchange(session_id: &str) -> Option<StoredExchange> {
    let db_path = opencode_storage_path()?;
    let sqlite = if Path::new("/usr/bin/sqlite3").is_file() {
        "/usr/bin/sqlite3"
    } else {
        "sqlite3"
    };
    let uri = format!("file:{}?mode=ro", db_path.to_string_lossy());
    let escaped = session_id.replace('\'', "''");
    let sql = format!(
        "SELECT json_object('running', CASE WHEN coalesce(s.time_busy,0) > coalesce(s.time_idle,0) THEN 1 ELSE 0 END, 'text', coalesce((SELECT json_extract(data,'$.text') FROM session_message WHERE session_id='{escaped}' AND type='user' ORDER BY seq DESC LIMIT 1), ''), 'files', coalesce((SELECT json_array_length(data,'$.files') FROM session_message WHERE session_id='{escaped}' AND type='user' ORDER BY seq DESC LIMIT 1), 0), 'parts', coalesce((SELECT json_group_array(text) FROM (SELECT json_extract(sp.data,'$.text') AS text FROM session_part sp JOIN session_message sm ON sm.id = sp.message_id WHERE sp.session_id='{escaped}' AND sp.type='text' AND json_extract(sp.data,'$.type')='text' AND sm.type='assistant' AND sm.seq > coalesce((SELECT max(seq) FROM session_message WHERE session_id='{escaped}' AND type='user'), 0) ORDER BY sm.seq, sp.ordinal)), json('[]'))) FROM session_v2 s WHERE s.id='{escaped}' LIMIT 1"
    );
    let output = Command::new(sqlite)
        .args(["-batch", "-noheader", &uri, &sql])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout.lines().next()?.trim();
    let value: Value = serde_json::from_str(line).ok()?;
    parse_stored_exchange(&value)
}

/// Pull the latest exchange of the stored session from OpenCode's own storage
/// so responses produced by another client (TUI, Desktop, another session
/// runner) appear in Snapcode without resending the prompt.
#[tauri::command]
pub async fn sync_chat_state(
    state: State<'_, TaskState>,
    workspace: String,
) -> Result<ChatSyncView, String> {
    let cwd = resolve_directory(&workspace)?;
    if state.is_running() {
        return Ok(ChatSyncView {
            state: state.chat_view(&cwd),
            running: true,
        });
    }
    let Some(session_id) = state.chat_session(&cwd) else {
        return Ok(ChatSyncView {
            state: state.chat_view(&cwd),
            running: false,
        });
    };
    let session_for_read = session_id.clone();
    let stored =
        tauri::async_runtime::spawn_blocking(move || read_stored_exchange(&session_for_read))
            .await
            .ok()
            .flatten();
    let Some(stored) = stored else {
        return Ok(ChatSyncView {
            state: state.chat_view(&cwd),
            running: false,
        });
    };
    let current = state.chat_view(&cwd);
    let running = stored.running;
    let has_prompt = !stored.user_prompt.trim().is_empty() || stored.attachments > 0;
    if has_prompt {
        let mut response = stored.response.clone();
        if let Some(view) = &current {
            let same_prompt = view.user_prompt.trim() == stored.user_prompt.trim();
            if same_prompt
                && !running
                && response.trim().is_empty()
                && !view.response.trim().is_empty()
            {
                response = view.response.clone();
            }
        }
        let needs_update = match &current {
            Some(view) => {
                view.user_prompt != stored.user_prompt
                    || view.response != response
                    || view.attachments != stored.attachments
            }
            None => true,
        };
        if needs_update {
            state.chat_set_exchange(
                &cwd,
                &session_id,
                &stored.user_prompt,
                &response,
                stored.attachments,
            );
        }
    }
    Ok(ChatSyncView {
        state: state.chat_view(&cwd),
        running,
    })
}

#[tauri::command]
pub fn clear_chat_state(state: State<'_, TaskState>, workspace: String) -> Result<(), String> {
    let cwd = resolve_directory(&workspace)?;
    state.chat_clear(&cwd);
    Ok(())
}

#[tauri::command]
pub fn get_prompt_history(
    state: State<'_, TaskState>,
    workspace: String,
) -> Result<Vec<String>, String> {
    let cwd = resolve_directory(&workspace)?;
    Ok(state.chat_history(&cwd))
}

fn parse_sessions(value: &Value) -> Vec<SessionSummary> {
    let mut sessions: Vec<SessionSummary> = value
        .get("data")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if id.is_empty() {
                        return None;
                    }
                    if item
                        .get("parentID")
                        .and_then(Value::as_str)
                        .map(|parent| !parent.trim().is_empty())
                        .unwrap_or(false)
                    {
                        return None;
                    }
                    let title = item
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let updated = item
                        .pointer("/time/updated")
                        .and_then(Value::as_i64)
                        .or_else(|| item.pointer("/time/created").and_then(Value::as_i64))
                        .unwrap_or(0);
                    let directory = item
                        .pointer("/location/directory")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    Some(SessionSummary {
                        id,
                        title,
                        updated,
                        directory,
                        active: false,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    sessions.sort_by(|a, b| b.updated.cmp(&a.updated));
    sessions
}

/// Extract the last user prompt + assistant text from the OpenCode message
/// list (fetched newest-first with `order=desc`).
fn parse_last_exchange(value: &Value) -> (String, String, u32) {
    let Some(items) = value.get("data").and_then(Value::as_array) else {
        return (String::new(), String::new(), 0);
    };
    let ordered: Vec<&Value> = items.iter().rev().collect();
    let collect_assistant = |messages: &[&Value]| -> String {
        let mut texts: Vec<String> = Vec::new();
        for message in messages {
            if message.get("type").and_then(Value::as_str) != Some("assistant") {
                continue;
            }
            let Some(content) = message.get("content").and_then(Value::as_array) else {
                continue;
            };
            for item in content {
                if item.get("type").and_then(Value::as_str) != Some("text") {
                    continue;
                }
                let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                if !text.trim().is_empty() {
                    texts.push(text.trim().to_string());
                }
            }
        }
        texts.join("\n\n")
    };
    let Some(user_index) = ordered
        .iter()
        .rposition(|message| message.get("type").and_then(Value::as_str) == Some("user"))
    else {
        let response = collect_assistant(&ordered);
        return (String::new(), response, 0);
    };
    let user = ordered[user_index];
    let user_prompt = user
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let attachments = user
        .get("files")
        .and_then(Value::as_array)
        .map(|files| files.len() as u32)
        .unwrap_or(0);
    let response = collect_assistant(&ordered[user_index + 1..]);
    (user_prompt, response, attachments)
}

#[tauri::command]
pub async fn list_opencode_sessions(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
) -> Result<Vec<SessionSummary>, String> {
    let state = app.state::<TaskState>().inner().clone();
    let path_env = state.path_env();
    let binary_path = resolve_binary(binary.as_deref().unwrap_or(""), &path_env)?;
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    let service = tauri::async_runtime::spawn_blocking(move || {
        opencode_api::ensure_service(&binary_path, &path_env)
    })
    .await
    .map_err(|err| format!("Ошибка запуска сервиса OpenCode: {err}"))??;
    let client = opencode_api::http_client()?;
    let value = opencode_api::fetch_json(
        &client,
        &service,
        "/api/session?parentID=null&archived=false&order=desc&limit=200",
        &cwd,
    )
    .await?;
    let active = state.chat_session(&cwd);
    let mut sessions = parse_sessions(&value);
    for session in &mut sessions {
        session.active = active.as_deref() == Some(session.id.as_str());
    }
    Ok(sessions)
}

fn append_cards_from_messages(value: &Value, cards: &mut Vec<ChatCard>) {
    let Some(items) = value.get("data").and_then(Value::as_array) else {
        return;
    };
    for message in items {
        match message.get("type").and_then(Value::as_str) {
            Some("user") => {
                let text = message
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let attachments = message
                    .get("files")
                    .and_then(Value::as_array)
                    .map(|files| files.len() as u32)
                    .unwrap_or(0);
                if text.trim().is_empty() && attachments == 0 {
                    continue;
                }
                let id = message
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let created = message
                    .pointer("/time/created")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                cards.push(ChatCard {
                    id,
                    user_prompt: text,
                    response: String::new(),
                    attachments,
                    created,
                });
            }
            Some("assistant") => {
                let Some(card) = cards.last_mut() else {
                    continue;
                };
                let Some(content) = message.get("content").and_then(Value::as_array) else {
                    continue;
                };
                for item in content {
                    if item.get("type").and_then(Value::as_str) != Some("text") {
                        continue;
                    }
                    let text = item
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if text.is_empty() {
                        continue;
                    }
                    if !card.response.is_empty() {
                        card.response.push_str("\n\n");
                    }
                    card.response.push_str(text);
                }
            }
            _ => {}
        }
    }
}

#[tauri::command]
pub async fn get_session_cards(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
) -> Result<Vec<ChatCard>, String> {
    let state = app.state::<TaskState>().inner().clone();
    let path_env = state.path_env();
    let binary_path = resolve_binary(binary.as_deref().unwrap_or(""), &path_env)?;
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    let Some(session_id) = state.chat_session(&cwd) else {
        return Ok(Vec::new());
    };
    let service = tauri::async_runtime::spawn_blocking(move || {
        opencode_api::ensure_service(&binary_path, &path_env)
    })
    .await
    .map_err(|err| format!("Ошибка запуска сервиса OpenCode: {err}"))??;
    let client = opencode_api::http_client()?;
    let mut cards: Vec<ChatCard> = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..20 {
        let mut params: Vec<(&str, &str)> = vec![("limit", "100")];
        if let Some(current) = cursor.as_deref() {
            params.push(("cursor", current));
        } else {
            params.push(("order", "asc"));
        }
        let value = match opencode_api::fetch_json_query(
            &client,
            &service,
            &format!("/api/session/{session_id}/message"),
            &cwd,
            &params,
        )
        .await
        {
            Ok(value) => value,
            Err(err) if err.contains("HTTP 404") => return Ok(Vec::new()),
            Err(err) => return Err(err),
        };
        append_cards_from_messages(&value, &mut cards);
        let next = value
            .pointer("/cursor/next")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        match next {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    Ok(cards)
}

fn opencode_storage_path() -> Option<PathBuf> {
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        if !xdg.trim().is_empty() {
            let path = PathBuf::from(xdg).join("opencode").join("opencode.db");
            if path.is_file() {
                return Some(path);
            }
        }
    }
    let home = std::env::var("HOME").ok()?;
    let path = PathBuf::from(home)
        .join(".local")
        .join("share")
        .join("opencode")
        .join("opencode.db");
    if path.is_file() {
        Some(path)
    } else {
        None
    }
}

fn normalize_content_search(text: &str) -> String {
    text.to_lowercase().replace('ё', "е")
}

fn make_content_snippet(text: &str, lower: &str, index: usize, length: usize) -> String {
    let mut start = index.saturating_sub(56);
    while start > 0 && !lower.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = (index + length + 72).min(lower.len());
    while end < lower.len() && !lower.is_char_boundary(end) {
        end += 1;
    }
    let source = if text.len() == lower.len()
        && text.is_char_boundary(start)
        && text.is_char_boundary(end)
    {
        &text[start..end]
    } else {
        &lower[start..end]
    };
    let mut snippet = source.trim().to_string();
    if start > 0 {
        snippet = format!("…{snippet}");
    }
    if end < lower.len() {
        snippet = format!("{snippet}…");
    }
    snippet
}

fn search_session_content_blocking(query: &str) -> Result<Vec<SessionContentMatch>, String> {
    let terms: Vec<String> = normalize_content_search(query)
        .split_whitespace()
        .filter(|term| !term.is_empty())
        .map(str::to_string)
        .collect();
    if terms.is_empty() {
        return Ok(Vec::new());
    }
    let Some(db_path) = opencode_storage_path() else {
        return Ok(Vec::new());
    };
    let sqlite = if Path::new("/usr/bin/sqlite3").is_file() {
        "/usr/bin/sqlite3"
    } else {
        "sqlite3"
    };
    let uri = format!("file:{}?mode=ro", db_path.to_string_lossy());
    let sql = "SELECT session_id || char(9247) || replace(replace(replace(json_extract(data,'$.text'), char(10), ' '), char(13), ' '), char(9), ' ') FROM session_message WHERE type='user' AND json_extract(data,'$.text') IS NOT NULL UNION ALL SELECT session_part.session_id || char(9247) || replace(replace(replace(json_extract(data,'$.text'), char(10), ' '), char(13), ' '), char(9), ' ') FROM session_part WHERE type='text' AND json_extract(data,'$.type')='text'";
    let mut child = Command::new(sqlite)
        .args(["-batch", "-noheader", &uri, sql])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("Не удалось запустить sqlite3: {err}"))?;
    let Some(stdout) = child.stdout.take() else {
        return Err("Не удалось прочитать результаты поиска".to_string());
    };
    let reader = BufReader::new(stdout);
    let mut matches: HashMap<String, (u32, String)> = HashMap::new();
    for line in reader.lines().map_while(Result::ok) {
        let Some((session_id, text)) = line.split_once('\u{241f}') else {
            continue;
        };
        if session_id.is_empty() || text.is_empty() {
            continue;
        }
        let lower = normalize_content_search(text);
        let mut first_match: Option<(usize, usize)> = None;
        let mut all = true;
        for term in &terms {
            match lower.find(term.as_str()) {
                Some(index) => {
                    if first_match.is_none() {
                        first_match = Some((index, term.len()));
                    }
                }
                None => {
                    all = false;
                    break;
                }
            }
        }
        if !all {
            continue;
        }
        let entry = matches
            .entry(session_id.to_string())
            .or_insert_with(|| (0, String::new()));
        entry.0 = entry.0.saturating_add(1);
        if entry.1.is_empty() {
            if let Some((index, length)) = first_match {
                entry.1 = make_content_snippet(text, &lower, index, length);
            }
        }
    }
    let _ = child.wait();
    let mut results: Vec<SessionContentMatch> = matches
        .into_iter()
        .map(|(session_id, (hits, snippet))| SessionContentMatch {
            session_id,
            snippet,
            hits,
        })
        .collect();
    results.sort_by(|a, b| {
        b.hits
            .cmp(&a.hits)
            .then_with(|| a.session_id.cmp(&b.session_id))
    });
    results.truncate(200);
    Ok(results)
}

#[tauri::command]
pub async fn search_session_content(query: String) -> Result<Vec<SessionContentMatch>, String> {
    tauri::async_runtime::spawn_blocking(move || search_session_content_blocking(&query))
        .await
        .map_err(|err| format!("Ошибка поиска по сессиям: {err}"))?
}

fn parse_go_usage(value: &Value) -> Option<GoUsage> {
    let data = value.get("data")?;
    let go = data.get("go")?.as_object()?;
    let rolling = serde_json::from_value::<UsageMeter>(go.get("rolling")?.clone()).ok()?;
    let weekly = serde_json::from_value::<UsageMeter>(go.get("weekly")?.clone()).ok()?;
    let monthly = go
        .get("monthly")
        .and_then(|meter| serde_json::from_value::<UsageMeter>(meter.clone()).ok());
    let usage_url = data
        .pointer("/workspace/usageURL")
        .and_then(Value::as_str)
        .filter(|url| !url.is_empty())
        .map(str::to_string);
    Some(GoUsage {
        rolling,
        weekly,
        monthly,
        usage_url,
    })
}

fn parse_spend_row(line: &str) -> Option<(&str, SpendStats)> {
    let mut parts = line.split('\u{1f}');
    let kind = parts.next()?.trim();
    let cost = parts.next()?.trim().parse::<f64>().unwrap_or(0.0);
    let tokens_input = parts.next()?.trim().parse::<i64>().unwrap_or(0);
    let tokens_output = parts.next()?.trim().parse::<i64>().unwrap_or(0);
    let tokens_reasoning = parts.next()?.trim().parse::<i64>().unwrap_or(0);
    let tokens_cache_read = parts.next()?.trim().parse::<i64>().unwrap_or(0);
    let tokens_cache_write = parts.next()?.trim().parse::<i64>().unwrap_or(0);
    let sessions = parts.next()?.trim().parse::<i64>().unwrap_or(0);
    let tokens_total = tokens_input
        .saturating_add(tokens_output)
        .saturating_add(tokens_reasoning)
        .saturating_add(tokens_cache_read)
        .saturating_add(tokens_cache_write);
    Some((
        kind,
        SpendStats {
            cost,
            tokens_input,
            tokens_output,
            tokens_reasoning,
            tokens_cache_read,
            tokens_cache_write,
            tokens_total,
            sessions,
        },
    ))
}

fn parse_local_spend(output: &str) -> (SpendStats, SpendStats) {
    let mut session = SpendStats::default();
    let mut total = SpendStats::default();
    for line in output.lines() {
        if let Some((kind, stats)) = parse_spend_row(line) {
            if kind == "session" {
                session = stats;
            } else if kind == "total" {
                total = stats;
            }
        }
    }
    (session, total)
}

fn local_spend_stats(session_id: &str) -> (SpendStats, SpendStats) {
    let empty = (SpendStats::default(), SpendStats::default());
    let Some(db_path) = opencode_storage_path() else {
        return empty;
    };
    let sqlite = if Path::new("/usr/bin/sqlite3").is_file() {
        "/usr/bin/sqlite3"
    } else {
        "sqlite3"
    };
    let uri = format!("file:{}?mode=ro", db_path.to_string_lossy());
    let escaped = session_id.replace('\'', "''");
    let columns = "coalesce(sum(cost),0)||char(31)||coalesce(sum(tokens_input),0)||char(31)||coalesce(sum(tokens_output),0)||char(31)||coalesce(sum(tokens_reasoning),0)||char(31)||coalesce(sum(tokens_cache_read),0)||char(31)||coalesce(sum(tokens_cache_write),0)||char(31)||count(*)";
    let sql = format!(
        "SELECT 'session'||char(31)||{columns} FROM session_v2 WHERE id='{escaped}' UNION ALL SELECT 'total'||char(31)||{columns} FROM session_v2 WHERE coalesce(json_extract(model,'$.providerID'),'') != 'opencode-go'"
    );
    let output = match Command::new(sqlite)
        .args(["-batch", "-noheader", &uri, &sql])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    {
        Ok(output) if output.status.success() => output,
        _ => return empty,
    };
    parse_local_spend(&String::from_utf8_lossy(&output.stdout))
}

async fn fetch_go_usage(binary: &str, path_env: &str, cwd: &str) -> Option<GoUsage> {
    let binary = binary.to_string();
    let path_env = path_env.to_string();
    let service = tauri::async_runtime::spawn_blocking(move || {
        opencode_api::ensure_service(&binary, &path_env)
    })
    .await
    .ok()?
    .ok()?;
    let client = opencode_api::http_client().ok()?;
    let value = opencode_api::fetch_json(&client, &service, "/api/experimental/usage/limits", cwd)
        .await
        .ok()?;
    parse_go_usage(&value)
}

/// OpenCode Go allowance (5-hour / weekly limits) plus local token and cost
/// totals used as a fallback when no Go subscription is active.
#[tauri::command]
pub async fn get_usage_info(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
) -> Result<UsageInfo, String> {
    let state = app.state::<TaskState>().inner().clone();
    let path_env = state.path_env();
    let cwd = resolve_directory(workspace.as_deref().unwrap_or("")).unwrap_or_else(|_| home_dir());
    let session_id = state.chat_session(&cwd).unwrap_or_default();
    let binary_arg = binary.unwrap_or_default();
    let (go, spend) = futures_util::join!(
        async {
            match resolve_binary(&binary_arg, &path_env) {
                Ok(binary_path) => fetch_go_usage(&binary_path, &path_env, &cwd).await,
                Err(_) => None,
            }
        },
        async {
            tauri::async_runtime::spawn_blocking(move || local_spend_stats(&session_id))
                .await
                .unwrap_or_default()
        }
    );
    Ok(UsageInfo {
        go,
        session: spend.0,
        total: spend.1,
    })
}

#[tauri::command]
pub async fn select_chat_session(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
    session_id: String,
) -> Result<ChatStateView, String> {
    let session_id = session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("Не указан идентификатор сессии".to_string());
    }
    let state = app.state::<TaskState>().inner().clone();
    let path_env = state.path_env();
    let binary_path = resolve_binary(binary.as_deref().unwrap_or(""), &path_env)?;
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    let service = tauri::async_runtime::spawn_blocking(move || {
        opencode_api::ensure_service(&binary_path, &path_env)
    })
    .await
    .map_err(|err| format!("Ошибка запуска сервиса OpenCode: {err}"))??;
    let client = opencode_api::http_client()?;
    let value = opencode_api::fetch_json(
        &client,
        &service,
        &format!("/api/session/{session_id}/message?order=desc&limit=50"),
        &cwd,
    )
    .await?;
    let (user_prompt, response, attachments) = parse_last_exchange(&value);
    state.chat_set_exchange(&cwd, &session_id, &user_prompt, &response, attachments);
    Ok(state.chat_view(&cwd).unwrap_or(ChatStateView {
        session_id,
        user_prompt,
        response,
        attachments,
        cancelled: false,
        error: None,
    }))
}

/// Save a pasted image (data URL or raw base64) to `/tmp/opencode_shot_*`.
#[tauri::command]
pub fn save_temp_image(data: String, extension: Option<String>) -> Result<String, String> {
    let (meta, payload) = match data.split_once(',') {
        Some((head, rest)) if head.starts_with("data:") => (head.to_string(), rest.to_string()),
        _ => (String::new(), data),
    };
    let ext_from_meta = meta
        .strip_prefix("data:image/")
        .and_then(|s| s.split(';').next())
        .map(|s| s.to_string());
    let raw_ext = extension
        .or(ext_from_meta)
        .unwrap_or_else(|| "png".to_string());
    let ext: String = raw_ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(5)
        .collect::<String>()
        .to_lowercase();
    let ext = if ext.is_empty() {
        "png".to_string()
    } else {
        ext
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload.trim())
        .map_err(|e| format!("Не удалось декодировать изображение: {e}"))?;
    if bytes.is_empty() {
        return Err("Пустое изображение".to_string());
    }
    let mut path = format!("/tmp/opencode_shot_{}.{ext}", now_millis());
    let mut attempt = 0u32;
    while Path::new(&path).exists() {
        attempt += 1;
        path = format!("/tmp/opencode_shot_{}_{attempt}.{ext}", now_millis());
        if attempt > 100 {
            return Err("Не удалось создать временный файл".to_string());
        }
    }
    fs::write(&path, bytes).map_err(|e| format!("Не удалось сохранить изображение: {e}"))?;
    Ok(path)
}

/// Read a local image as a data URL for previews inside the webview.
#[tauri::command]
pub fn read_image_data_url(path: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    let metadata = fs::metadata(&p).map_err(|e| format!("Файл недоступен: {e}"))?;
    if !metadata.is_file() {
        return Err("Это не файл".to_string());
    }
    if metadata.len() > 30 * 1024 * 1024 {
        return Err("Изображение слишком большое (максимум 30 МБ)".to_string());
    }
    let bytes = fs::read(&p).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "heic" | "heif" => "image/heic",
        "tif" | "tiff" => "image/tiff",
        _ => "application/octet-stream",
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{mime};base64,{encoded}"))
}

/// Capture an interactive area screenshot with the native macOS tool.
/// Returns `None` when the user cancels with Esc.
#[tauri::command]
pub async fn capture_screenshot(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_shell::ShellExt;

    let path = format!("/tmp/opencode_shot_{}.png", now_millis());
    let output = app
        .shell()
        .command("/usr/sbin/screencapture")
        .args(["-i", &path])
        .output()
        .await
        .map_err(|e| format!("Не удалось запустить screencapture: {e}"))?;

    if Path::new(&path)
        .metadata()
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
    {
        Ok(Some(path))
    } else {
        let _ = fs::remove_file(&path);
        let _ = output;
        Ok(None)
    }
}

/// Delete temporary screenshots created by the app. Without arguments deletes all of them.
#[tauri::command]
pub fn cleanup_temp_screenshots(paths: Option<Vec<String>>) {
    match paths {
        Some(list) => {
            for path in list {
                let is_temp = Path::new(&path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.starts_with("opencode_shot_"))
                    .unwrap_or(false);
                let in_tmp = path.starts_with("/tmp/") || path.starts_with("/private/tmp/");
                if is_temp && in_tmp {
                    let _ = fs::remove_file(&path);
                }
            }
        }
        None => cleanup_all_temp_screenshots(),
    }
}

pub fn cleanup_all_temp_screenshots() {
    if let Ok(entries) = fs::read_dir("/tmp") {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("opencode_shot_") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_auth_list_credentials() {
        let empty = serde_json::json!([]);
        assert!(!parse_auth_has_credentials(&empty));
        let without = serde_json::json!([
            {"id": "openai", "name": "OpenAI", "connections": []}
        ]);
        assert!(!parse_auth_has_credentials(&without));
        let with = serde_json::json!([
            {"id": "openai", "name": "OpenAI", "connections": [{"type": "credential", "id": "cred_1"}]}
        ]);
        assert!(parse_auth_has_credentials(&with));
        assert!(!parse_auth_has_credentials(&serde_json::json!({})));
    }

    #[test]
    fn splits_extra_flags() {
        assert_eq!(
            split_shell_words("--auto --agent 'build' \"my model\""),
            vec!["--auto", "--agent", "build", "my model"]
        );
        assert!(split_shell_words("   ").is_empty());
    }

    #[test]
    fn builds_cli_args() {
        let args = build_args("hello", &[], Some("provider/model"), Some("--auto"), None);
        assert_eq!(
            args,
            vec![
                "run",
                "--format",
                "json",
                "--model",
                "provider/model",
                "--auto",
                "hello"
            ]
        );
    }

    #[test]
    fn builds_cli_args_with_session() {
        let args = build_args("hello", &[], None, None, Some("ses_123"));
        assert_eq!(
            args,
            vec!["run", "--format", "json", "--session", "ses_123", "hello"]
        );
    }

    #[test]
    fn adds_separator_for_dash_prompt() {
        let args = build_args("-list files", &[], None, None, None);
        assert_eq!(args.last().unwrap(), "-list files");
        assert!(args.contains(&"--".to_string()));
    }

    #[test]
    fn persists_chat_session_and_exchange_per_workspace() {
        let dir = std::env::temp_dir().join(format!("snapcode_chat_test_{}", now_millis()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = TaskState::new(String::new(), dir.clone());
        assert_eq!(state.chat_session("/tmp/ws-a"), None);

        state.chat_set_session("/tmp/ws-a", "ses_a");
        state.chat_start_exchange("/tmp/ws-a", 7, "first", 1);
        state.chat_update_outcome("/tmp/ws-a", 7, "answer".into(), false, None);
        // Stale run must not overwrite the entry.
        state.chat_update_outcome("/tmp/ws-a", 6, "stale".into(), true, None);
        state.chat_start_exchange("/tmp/ws-a", 8, "second", 0);
        state.chat_update_outcome("/tmp/ws-a", 8, "answer 2".into(), false, None);
        // Consecutive duplicates are not stored twice.
        state.chat_start_exchange("/tmp/ws-a", 9, "second", 0);
        state.chat_update_outcome("/tmp/ws-a", 9, "answer 2".into(), false, None);
        assert_eq!(state.chat_session("/tmp/ws-b"), None);
        let view = state.chat_view("/tmp/ws-a").unwrap();
        assert_eq!(view.session_id, "ses_a");
        assert_eq!(view.user_prompt, "second");
        assert_eq!(view.response, "answer 2");
        assert_eq!(view.attachments, 0);
        assert!(!view.cancelled);
        assert_eq!(state.chat_history("/tmp/ws-a"), vec!["first", "second"]);

        // Reload from disk: the session and prompt history survive a restart.
        drop(state);
        let reloaded = TaskState::new(String::new(), dir.clone());
        assert_eq!(reloaded.chat_session("/tmp/ws-a").as_deref(), Some("ses_a"));
        assert_eq!(
            reloaded.chat_view("/tmp/ws-a").unwrap().response,
            "answer 2"
        );
        assert_eq!(reloaded.chat_history("/tmp/ws-a"), vec!["first", "second"]);

        reloaded.chat_set_exchange("/tmp/ws-a", "ses_b", "old prompt", "old response", 2);
        assert_eq!(reloaded.chat_session("/tmp/ws-a").as_deref(), Some("ses_b"));
        assert_eq!(
            reloaded.chat_view("/tmp/ws-a").unwrap().response,
            "old response"
        );
        assert_eq!(reloaded.chat_history("/tmp/ws-a"), vec!["first", "second"]);

        reloaded.chat_clear("/tmp/ws-a");
        assert_eq!(reloaded.chat_session("/tmp/ws-a"), None);
        assert!(reloaded.chat_view("/tmp/ws-a").is_none());
        // «Новый чат» resets the session but keeps the prompt history.
        assert_eq!(reloaded.chat_history("/tmp/ws-a"), vec!["first", "second"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_sessions_and_last_exchange() {
        let sessions = parse_sessions(&json!({
            "data": [
                { "id": "ses_a", "title": "First", "time": { "updated": 100 }, "location": { "directory": "/ws" } },
                { "id": "ses_child", "parentID": "ses_a", "title": "Child", "time": { "updated": 300 } },
                { "id": "", "title": "Broken" },
                { "id": "ses_b", "title": "Second", "time": { "created": 50, "updated": 200 } }
            ]
        }));
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0].id, "ses_b");
        assert_eq!(sessions[1].id, "ses_a");
        assert_eq!(sessions[1].directory, "/ws");

        // Newest-first API payload, as returned with order=desc.
        let exchange = parse_last_exchange(&json!({
            "data": [
                { "type": "idle" },
                { "type": "assistant", "content": [
                    { "type": "reasoning", "text": "hidden" },
                    { "type": "text", "text": "8371" }
                ] },
                { "type": "user", "text": "What number?", "files": [{ "uri": "file:///a.png" }] },
                { "type": "assistant", "content": [{ "type": "text", "text": "Earlier" }] },
                { "type": "user", "text": "First prompt" }
            ]
        }));
        assert_eq!(exchange.0, "What number?");
        assert_eq!(exchange.1, "8371");
        assert_eq!(exchange.2, 1);
    }

    #[test]
    fn collects_session_cards_in_order() {
        let mut cards = Vec::new();
        append_cards_from_messages(
            &json!({
                "data": [
                    { "id": "u1", "type": "user", "text": "First", "time": { "created": 10 } },
                    { "id": "a1", "type": "assistant", "content": [
                        { "type": "reasoning", "text": "hidden" },
                        { "type": "text", "text": "One" },
                        { "type": "text", "text": "Two" }
                    ] },
                    { "id": "i1", "type": "idle" },
                    { "id": "u2", "type": "user", "text": "Second", "files": [{ "uri": "file:///a.png" }], "time": { "created": 20 } },
                    { "id": "a2", "type": "assistant", "content": [{ "type": "text", "text": "Reply" }] }
                ]
            }),
            &mut cards,
        );
        assert_eq!(cards.len(), 2);
        assert_eq!(cards[0].id, "u1");
        assert_eq!(cards[0].response, "One\n\nTwo");
        assert_eq!(cards[1].user_prompt, "Second");
        assert_eq!(cards[1].response, "Reply");
        assert_eq!(cards[1].attachments, 1);
        assert_eq!(cards[1].created, 20);
    }

    #[test]
    fn translates_text_event() {
        let value = json!({
            "type": "text",
            "part": { "id": "p1", "type": "text", "text": "Привет" }
        });
        let events = translate_event(7, &value);
        assert_eq!(events.len(), 1);
        match &events[0] {
            OpenCodeEvent::Text {
                run_id,
                part_id,
                text,
            } => {
                assert_eq!(*run_id, 7);
                assert_eq!(part_id, "p1");
                assert_eq!(text, "Привет");
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[test]
    fn translates_tool_event() {
        let value = json!({
            "type": "tool_use",
            "part": {
                "tool": "bash",
                "state": { "status": "running", "title": "ls -la" }
            }
        });
        match &translate_event(1, &value)[0] {
            OpenCodeEvent::Tool {
                tool,
                status,
                title,
                ..
            } => {
                assert_eq!(tool, "bash");
                assert_eq!(status, "running");
                assert_eq!(title.as_deref(), Some("ls -la"));
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[test]
    fn tolerates_unknown_events() {
        assert!(translate_event(1, &json!({"type": "unknown"})).is_empty());
    }

    #[test]
    fn expands_tilde() {
        let home = std::env::var("HOME").unwrap();
        assert_eq!(expand_tilde("~"), home);
        assert_eq!(expand_tilde("~/Projects"), format!("{home}/Projects"));
        assert_eq!(expand_tilde("/tmp"), "/tmp");
    }

    /// Opt-in smoke test against the installed `opencode` CLI:
    /// `cargo test real_opencode_smoke -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_opencode_smoke() {
        let path_env = std::env::var("PATH").unwrap_or_default();
        let binary = resolve_binary("", &path_env).expect("opencode binary in PATH");
        let args = build_args("Say OK and nothing else", &[], None, None, None);
        let output = Command::new(&binary)
            .args(&args)
            .current_dir("/tmp")
            .env("PATH", &path_env)
            .output()
            .expect("spawn opencode");
        assert!(
            output.status.success(),
            "opencode failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut texts = Vec::new();
        for line in stdout.lines() {
            if let Ok(value) = serde_json::from_str::<Value>(line) {
                for event in translate_event(1, &value) {
                    if let OpenCodeEvent::Text { text, .. } = event {
                        texts.push(text);
                    }
                }
            }
        }
        let combined = texts.join(" ");
        assert!(
            combined.to_lowercase().contains("ok"),
            "unexpected opencode output: {combined}"
        );
    }

    #[test]
    fn parses_current_model_from_build_agent() {
        let value = json!([
            {
                "type": "document",
                "path": "/Users/me/.config/opencode/opencode.json",
                "info": { "model": "openai/gpt-5" }
            },
            {
                "type": "document",
                "path": "/Users/me/.config/opencode/opencode.jsonc",
                "info": {
                    "agents": {
                        "plan": { "model": { "providerID": "opencode-go", "model": "glm-5.3" } },
                        "build": { "model": { "providerID": "opencode-go", "model": "deepseek-v4.1-flash" } }
                    }
                }
            }
        ]);
        assert_eq!(
            parse_current_model(&value).as_deref(),
            Some("opencode-go/deepseek-v4.1-flash")
        );
    }

    #[test]
    fn parses_current_model_fallback_to_top_level() {
        let value = json!([
            { "type": "document", "info": { "agents": { "build": { "model": "opencode-go/glm-5.3" } } } },
            { "type": "document", "info": { "model": "anthropic/claude-sonnet-4-6" } }
        ]);
        assert_eq!(
            parse_current_model(&value).as_deref(),
            Some("opencode-go/glm-5.3")
        );
        let only_top = json!([
            { "type": "document", "info": { "model": { "providerID": "openai", "model": "gpt-5" } } }
        ]);
        assert_eq!(
            parse_current_model(&only_top).as_deref(),
            Some("openai/gpt-5")
        );
        assert_eq!(parse_current_model(&json!([])), None);
    }

    #[test]
    fn parses_model_ref_for_api() {
        assert_eq!(
            parse_model_ref("opencode-go/deepseek-v4.1-flash#high"),
            Some(json!({
                "providerID": "opencode-go",
                "id": "deepseek-v4.1-flash",
                "variant": "high"
            }))
        );
        assert_eq!(
            parse_model_ref("openrouter/xiaomi/mimo-v2"),
            Some(json!({
                "providerID": "openrouter",
                "id": "xiaomi/mimo-v2"
            }))
        );
        assert_eq!(parse_model_ref("bad"), None);
    }

    #[test]
    fn builds_file_urls_and_titles() {
        assert_eq!(
            path_to_file_url("/tmp/my file #1.png"),
            "file:///tmp/my%20file%20%231.png"
        );
        assert_eq!(
            derive_tool_title(Some(&json!({"command": "echo hi", "path": "/tmp"}))).as_deref(),
            Some("echo hi")
        );
        assert_eq!(
            derive_tool_title(Some(&json!({"pattern": "src/**/*.rs"}))).as_deref(),
            Some("src/**/*.rs")
        );
        assert_eq!(derive_tool_title(Some(&json!({}))), None);
    }

    #[test]
    fn derives_api_error_messages() {
        assert_eq!(
            extract_api_error(r#"{"message":"Command not found"}"#, 404),
            "Command not found"
        );
        assert_eq!(extract_api_error("", 500), "HTTP 500");
    }

    #[test]
    fn parses_stored_exchange_and_running_flag() {
        let exchange = parse_stored_exchange(&json!({
            "running": 1,
            "text": "External prompt",
            "files": 2,
            "parts": ["First part", "  ", "Second part"]
        }))
        .expect("stored exchange");
        assert_eq!(exchange.user_prompt, "External prompt");
        assert_eq!(exchange.attachments, 2);
        assert_eq!(exchange.response, "First part\n\nSecond part");
        assert!(exchange.running);

        let done = parse_stored_exchange(&json!({
            "running": 0,
            "text": "Done prompt",
            "parts": []
        }))
        .expect("done exchange");
        assert_eq!(done.response, "");
        assert!(!done.running);
    }

    #[test]
    fn parses_usage_limits_and_spend_rows() {
        let go = parse_go_usage(&json!({
            "data": {
                "workspace": { "usageURL": "https://opencode.ai/console/wrk/test/activity" },
                "go": {
                    "rolling": { "percent": 8, "limited": false, "resetsAt": 1798571420000i64 },
                    "weekly": { "percent": 7, "limited": true, "resetsAt": 1799020800000i64 }
                }
            }
        }))
        .expect("go usage");
        assert_eq!(go.rolling.percent, 8.0);
        assert!(!go.rolling.limited);
        assert_eq!(go.weekly.resets_at, 1799020800000);
        assert!(go.weekly.limited);
        let serialized = serde_json::to_value(&go.rolling).expect("serialize meter");
        assert_eq!(
            serialized.get("resets_at").and_then(Value::as_i64),
            Some(1798571420000i64)
        );
        assert!(serialized.get("resetsAt").is_none());
        assert_eq!(
            go.usage_url.as_deref(),
            Some("https://opencode.ai/console/wrk/test/activity")
        );
        assert!(parse_go_usage(&json!({ "data": { "go": null } })).is_none());

        let rows = "session\u{1f}0.42\u{1f}100\u{1f}20\u{1f}5\u{1f}300\u{1f}1\u{1f}2\ntotal\u{1f}17.45\u{1f}1000\u{1f}200\u{1f}50\u{1f}3000\u{1f}1\u{1f}9\n";
        let (session, total) = parse_local_spend(rows);
        assert!((session.cost - 0.42).abs() < 1e-9);
        assert_eq!(session.tokens_total, 426);
        assert_eq!(session.sessions, 2);
        assert!((total.cost - 17.45).abs() < 1e-9);
        assert_eq!(total.tokens_total, 4251);
        assert_eq!(total.sessions, 9);
    }

    #[test]
    fn parses_models_output() {
        let models = parse_models_output(
            "anthropic/claude-sonnet-4-6\nopencode-go/deepseek-v4.1-flash\n\nbad line\nopenrouter/xiaomi/mimo-v2\nanthropic/claude-sonnet-4-6\n",
        );
        assert_eq!(models.len(), 3);
        assert_eq!(
            models[1],
            ModelOption {
                id: "opencode-go/deepseek-v4.1-flash".to_string(),
                provider: "opencode-go".to_string(),
                model: "deepseek-v4.1-flash".to_string(),
            }
        );
        assert_eq!(models[2].provider, "openrouter");
        assert_eq!(models[2].model, "xiaomi/mimo-v2");
    }

    #[test]
    #[ignore]
    fn real_models_smoke() {
        let path_env = std::env::var("PATH").unwrap_or_default();
        let binary = resolve_binary("", &path_env).expect("opencode binary in PATH");
        let home = home_dir();
        let current = get_current_model_blocking(&binary, &home, &path_env).expect("current model");
        println!("current model: {current:?}");
        let models = list_models_blocking(&binary, &home, &path_env).expect("model list");
        println!("models: {}", models.len());
        assert!(!models.is_empty());
    }
}
