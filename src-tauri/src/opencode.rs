use std::{
    collections::VecDeque,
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
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;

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
}

struct TaskInner {
    pid: Option<u32>,
    run_id: u64,
}

impl TaskState {
    pub fn new(path_env: String) -> Self {
        Self {
            inner: Arc::new(Mutex::new(TaskInner {
                pid: None,
                run_id: 0,
            })),
            path_env: Arc::new(Mutex::new(path_env)),
            running: Arc::new(AtomicBool::new(false)),
            cancelled: Arc::new(AtomicBool::new(false)),
            exited: Arc::new(AtomicBool::new(true)),
            run_counter: Arc::new(AtomicU64::new(0)),
            models_cache: Arc::new(Mutex::new(None)),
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
) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "run".to_string(),
        "--format".to_string(),
        "json".to_string(),
    ];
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
    cwd: String,
    files: Option<Vec<String>>,
    model: Option<String>,
    extra_args: Option<String>,
    binary: Option<String>,
) -> Result<u64, String> {
    if prompt.trim().is_empty() {
        return Err("Пустой запрос".to_string());
    }

    let task = state.inner().clone();
    let run_id = task.next_run_id();
    {
        let mut inner = task.inner.lock().unwrap();
        if inner.pid.is_some() || task.is_running() {
            return Err("Задача уже выполняется".to_string());
        }
        inner.run_id = run_id;
    }

    let work_dir = resolve_directory(&cwd)?;
    let path_env = task.path_env();
    let binary_path = resolve_binary(binary.as_deref().unwrap_or(""), &path_env)?;
    let files = files.unwrap_or_default();
    let args = build_args(&prompt, &files, model.as_deref(), extra_args.as_deref());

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

    // stdout reader: raw chunks on `opencode-stream`, structured events on `opencode-event`
    let app_out = app.clone();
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
                let body = if success {
                    "OpenCode завершил задачу"
                } else {
                    "OpenCode завершил задачу с ошибкой"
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

pub fn stop_task(state: &TaskState) {
    let pid = { state.inner.lock().unwrap().pid };
    let Some(pid) = pid else { return };
    if !state.is_running() {
        return;
    }
    state.cancelled.store(true, Ordering::SeqCst);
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
    fn splits_extra_flags() {
        assert_eq!(
            split_shell_words("--auto --agent 'build' \"my model\""),
            vec!["--auto", "--agent", "build", "my model"]
        );
        assert!(split_shell_words("   ").is_empty());
    }

    #[test]
    fn builds_cli_args() {
        let args = build_args("hello", &[], Some("provider/model"), Some("--auto"));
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
    fn adds_separator_for_dash_prompt() {
        let args = build_args("-list files", &[], None, None);
        assert_eq!(args.last().unwrap(), "-list files");
        assert!(args.contains(&"--".to_string()));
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
        let args = build_args("Say OK and nothing else", &[], None, None);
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
