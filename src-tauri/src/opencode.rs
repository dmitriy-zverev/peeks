use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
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

use crate::engine::{
    ensure_managed_profile, AgentEngine, EngineRunSpec, EngineStatus, OpenCodeEngine,
    PROFILE_DIR_NAME,
};
use crate::opencode_api::ServiceInfo;

pub use crate::engine::ModelOption;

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
    profile_dir: PathBuf,
    engine_server: Arc<Mutex<Option<PrivateServer>>>,
}

struct PrivateServer {
    binary: String,
    service: ServiceInfo,
    child: Child,
}

struct TaskInner {
    pid: Option<u32>,
    /// Active command executed through the OpenCode HTTP API: (session id, service).
    api_session: Option<(String, ServiceInfo)>,
    run_id: u64,
    pending_permission: VecDeque<PendingPermission>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PendingPermission {
    pub request_id: String,
    pub session_id: String,
    pub run_id: u64,
    pub action: String,
    pub resources: Vec<String>,
    pub message: Option<String>,
    pub target: String,
    pub timestamp: u128,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PermissionReplyPlan {
    pub pending: PendingPermission,
    pub decision: &'static str,
    pub message: Option<&'static str>,
}

pub const PERMISSION_DENIED_MESSAGE: &str =
    "Пользователь отклонил это действие. Не повторяйте его; продолжите задачу другим безопасным способом.";

const MAX_PROMPT_HISTORY: usize = 100;
static NEXT_TAB_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct SessionTab {
    #[serde(default)]
    id: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    draft: bool,
}

impl SessionTab {
    fn fresh_draft() -> Self {
        SessionTab {
            id: fresh_tab_id(),
            session_id: String::new(),
            title: String::new(),
            draft: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SessionTabView {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub draft: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionTabsView {
    pub tabs: Vec<SessionTabView>,
    pub active_tab: String,
    pub state: Option<ChatStateView>,
}

pub struct CloseTabResult {
    pub active_changed: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct CloseSessionTabView {
    pub tabs: SessionTabsView,
    pub active_changed: bool,
}

/// Chat state for one workspace; persisted to `chat-state.json`.
///
/// Deserialization is deliberately tolerant per field and per entry: an old or
/// partially corrupted file must never discard the rest of the saved chats.
#[derive(Debug, Clone, Serialize, Default)]
struct ChatEntry {
    session_id: String,
    user_prompt: String,
    response: String,
    attachments: u32,
    cancelled: bool,
    error: Option<String>,
    /// Sent prompts for this workspace in chronological order (oldest first).
    history: Vec<String>,
    /// Open session tabs for this workspace, in display order.
    tabs: Vec<SessionTab>,
    /// Id of the currently active tab in `tabs`.
    active_tab: String,
    #[serde(skip)]
    active_run: Option<u64>,
}

impl<'de> Deserialize<'de> for ChatEntry {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        let Some(object) = value.as_object() else {
            return Ok(ChatEntry::default());
        };
        let text = |key: &str| -> String {
            object
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        let attachments = object
            .get("attachments")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32;
        let cancelled = object
            .get("cancelled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let error = object
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string);
        let history = object
            .get("history")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let tabs = object
            .get("tabs")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(parse_session_tab).collect())
            .unwrap_or_default();
        let active_tab = object
            .get("active_tab")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        Ok(ChatEntry {
            session_id: text("session_id"),
            user_prompt: text("user_prompt"),
            response: text("response"),
            attachments,
            cancelled,
            error,
            history,
            tabs,
            active_tab,
            active_run: None,
        })
    }
}

impl ChatEntry {
    /// Clear the stored exchange of the active tab while keeping its session
    /// id, tabs and prompt history intact.
    fn clear_exchange(&mut self) {
        self.user_prompt.clear();
        self.response.clear();
        self.attachments = 0;
        self.cancelled = false;
        self.error = None;
        self.active_run = None;
    }
}

fn parse_session_tab(value: &Value) -> Option<SessionTab> {
    let object = value.as_object()?;
    let text = |key: &str| -> String {
        object
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let session_id = text("session_id");
    let draft = object
        .get("draft")
        .and_then(Value::as_bool)
        .unwrap_or(session_id.is_empty());
    Some(SessionTab {
        id: text("id"),
        session_id,
        title: text("title"),
        draft,
    })
}

fn fresh_tab_id() -> String {
    format!(
        "tab_{}_{}",
        now_millis(),
        NEXT_TAB_ID.fetch_add(1, Ordering::SeqCst)
    )
}

fn derive_tab_title(prompt: &str) -> String {
    prompt
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("")
        .chars()
        .take(120)
        .collect()
}

/// Ensure the entry has a valid tab list and active tab, migrating the legacy
/// single-session chat state into one saved tab without losing its exchange.
fn normalize_tabs_entry(entry: &mut ChatEntry) -> bool {
    let mut changed = false;

    let mut tabs: Vec<SessionTab> = Vec::with_capacity(entry.tabs.len());
    let mut seen_ids: Vec<String> = Vec::new();
    let mut seen_sessions: Vec<String> = Vec::new();
    for mut tab in entry.tabs.drain(..) {
        let trimmed_id = tab.id.trim().to_string();
        if trimmed_id != tab.id {
            tab.id = trimmed_id;
            changed = true;
        }
        if tab.id.is_empty() || seen_ids.iter().any(|id| id == &tab.id) {
            tab.id = fresh_tab_id();
            changed = true;
        }
        let trimmed_session = tab.session_id.trim().to_string();
        if trimmed_session != tab.session_id {
            tab.session_id = trimmed_session;
            changed = true;
        }
        if !tab.session_id.is_empty() {
            if seen_sessions.iter().any(|id| id == &tab.session_id) {
                changed = true;
                continue;
            }
            seen_sessions.push(tab.session_id.clone());
            if tab.draft {
                tab.draft = false;
                changed = true;
            }
        } else if !tab.draft {
            tab.draft = true;
            changed = true;
        }
        seen_ids.push(tab.id.clone());
        tabs.push(tab);
    }
    entry.tabs = tabs;

    if entry.tabs.is_empty() {
        let has_legacy_state = !entry.session_id.trim().is_empty()
            || !entry.user_prompt.is_empty()
            || !entry.response.is_empty()
            || entry.error.is_some()
            || entry.cancelled;
        let tab = if has_legacy_state {
            let session_id = entry.session_id.trim().to_string();
            SessionTab {
                id: fresh_tab_id(),
                draft: session_id.is_empty(),
                title: derive_tab_title(&entry.user_prompt),
                session_id,
            }
        } else {
            SessionTab::fresh_draft()
        };
        entry.active_tab = tab.id.clone();
        entry.session_id = tab.session_id.clone();
        entry.tabs.push(tab);
        changed = true;
    } else {
        let active_id = entry.active_tab.clone();
        if !entry.tabs.iter().any(|tab| tab.id == active_id) {
            entry.active_tab = entry.tabs[0].id.clone();
            changed = true;
        }
        let active_id = entry.active_tab.clone();
        if let Some(index) = entry.tabs.iter().position(|tab| tab.id == active_id) {
            let active_session = entry.tabs[index].session_id.clone();
            if active_session != entry.session_id.trim() {
                entry.session_id = active_session;
                changed = true;
            }
            if entry.tabs[index].title.is_empty() && !entry.user_prompt.trim().is_empty() {
                entry.tabs[index].title = derive_tab_title(&entry.user_prompt);
                changed = true;
            }
        }
    }
    changed
}

fn ensure_entry_tabs(store: &mut ChatStore, workspace: &str) -> bool {
    let entry = store.entries.entry(workspace.to_string()).or_default();
    normalize_tabs_entry(entry)
}

fn entry_chat_view(entry: &ChatEntry) -> Option<ChatStateView> {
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
        // Migrate chat-state files written before prompt history / session tabs
        // were stored. The migration result is persisted so tab ids stay stable.
        let mut migrated = false;
        for entry in entries.values_mut() {
            let prompt = entry.user_prompt.trim();
            if entry.history.is_empty() && !prompt.is_empty() {
                entry.history.push(prompt.to_string());
                migrated = true;
            }
            if normalize_tabs_entry(entry) {
                migrated = true;
            }
        }
        let store = ChatStore {
            path: Some(chat_path),
            entries,
        };
        if migrated {
            save_chat_store(&store);
        }
        let profile_dir = data_dir.join(PROFILE_DIR_NAME);
        let _ = ensure_managed_profile(&profile_dir);
        Self {
            inner: Arc::new(Mutex::new(TaskInner {
                pid: None,
                api_session: None,
                run_id: 0,
                pending_permission: VecDeque::new(),
            })),
            path_env: Arc::new(Mutex::new(path_env)),
            running: Arc::new(AtomicBool::new(false)),
            cancelled: Arc::new(AtomicBool::new(false)),
            exited: Arc::new(AtomicBool::new(true)),
            run_counter: Arc::new(AtomicU64::new(0)),
            models_cache: Arc::new(Mutex::new(None)),
            chat: Arc::new(Mutex::new(store)),
            profile_dir,
            engine_server: Arc::new(Mutex::new(None)),
        }
    }

    pub fn path_env(&self) -> String {
        self.path_env.lock().unwrap().clone()
    }

    pub fn profile_dir(&self) -> PathBuf {
        self.profile_dir.clone()
    }

    /// Ensure the app-private `opencode serve` process is running for this
    /// binary. Restarts it when the resolved binary changes or the process died.
    pub(crate) fn server(&self, binary: &str, path_env: &str) -> Result<ServiceInfo, String> {
        // Inspect or discard the current server under the lock, but never hold
        // the lock across the blocking `start_server` call: `active_service`
        // and `reply_permission` need it while the server is booting.
        {
            let mut guard = self.engine_server.lock().unwrap();
            if let Some(existing) = guard.as_mut() {
                if existing.binary == binary && matches!(existing.child.try_wait(), Ok(None)) {
                    return Ok(existing.service.clone());
                }
            }
            if let Some(mut stale) = guard.take() {
                let _ = stale.child.kill();
                let _ = stale.child.wait();
            }
        }
        let profile_dir = self.profile_dir();
        let started = OpenCodeEngine.start_server(binary, path_env, &profile_dir)?;
        let service = started.service.clone();
        let mut guard = self.engine_server.lock().unwrap();
        if let Some(existing) = guard.as_mut() {
            if existing.binary == binary && matches!(existing.child.try_wait(), Ok(None)) {
                // A concurrent call started a matching server while this one
                // was booting; prefer it and stop the redundant process.
                let mut redundant = started.child;
                let _ = redundant.kill();
                let _ = redundant.wait();
                return Ok(existing.service.clone());
            }
        }
        if let Some(mut stale) = guard.take() {
            let _ = stale.child.kill();
            let _ = stale.child.wait();
        }
        *guard = Some(PrivateServer {
            binary: binary.to_string(),
            service: service.clone(),
            child: started.child,
        });
        Ok(service)
    }

    pub(crate) fn active_service(&self) -> Option<ServiceInfo> {
        let mut guard = self.engine_server.lock().unwrap();
        let alive = guard
            .as_mut()
            .map(|server| matches!(server.child.try_wait(), Ok(None)))
            .unwrap_or(false);
        if alive {
            guard.as_ref().map(|server| server.service.clone())
        } else {
            None
        }
    }

    pub(crate) fn shutdown_server(&self) {
        let mut guard = self.engine_server.lock().unwrap();
        if let Some(mut server) = guard.take() {
            let _ = server.child.kill();
            let _ = server.child.wait();
        }
    }

    pub(crate) fn register_permission(&self, pending: PendingPermission) {
        let mut inner = self.inner.lock().unwrap();
        // A duplicate event for the same request id is idempotent: keep the
        // entry that is already queued instead of prompting twice.
        if !inner
            .pending_permission
            .iter()
            .any(|queued| queued.request_id == pending.request_id)
        {
            inner.pending_permission.push_back(pending);
        }
    }

    /// Re-insert a pending permission after a failed reply POST when no entry
    /// with the same request id is queued anymore.
    pub(crate) fn restore_permission(&self, pending: PendingPermission) {
        let mut inner = self.inner.lock().unwrap();
        if !inner
            .pending_permission
            .iter()
            .any(|queued| queued.request_id == pending.request_id)
        {
            inner.pending_permission.push_front(pending);
        }
    }

    #[cfg(test)]
    pub(crate) fn pending_permission(&self) -> Option<PendingPermission> {
        self.inner
            .lock()
            .unwrap()
            .pending_permission
            .front()
            .cloned()
    }

    #[cfg(test)]
    pub(crate) fn pending_permission_count(&self) -> usize {
        self.inner.lock().unwrap().pending_permission.len()
    }

    #[cfg(test)]
    pub(crate) fn clear_pending_permission(&self) -> Option<PendingPermission> {
        self.inner.lock().unwrap().pending_permission.pop_front()
    }

    pub(crate) fn clear_pending_if_request(&self, request_id: &str) -> Option<PendingPermission> {
        let mut inner = self.inner.lock().unwrap();
        let index = inner
            .pending_permission
            .iter()
            .position(|pending| pending.request_id == request_id)?;
        inner.pending_permission.remove(index)
    }

    /// Validate a reply against the pending request bound to `run_id`, remove
    /// it and build the engine reply payload.
    pub(crate) fn resolve_permission(
        &self,
        run_id: u64,
        request_id: &str,
        decision: &str,
    ) -> Result<PermissionReplyPlan, String> {
        let decision = match decision.trim() {
            "once" => "once",
            "always" => "always",
            "reject" => "reject",
            other => return Err(format!("Неизвестное решение по разрешению: {other}")),
        };
        let mut inner = self.inner.lock().unwrap();
        if inner.pending_permission.is_empty() {
            return Err("Запрос разрешения устарел или не найден".to_string());
        }
        let Some(index) = inner
            .pending_permission
            .iter()
            .position(|pending| pending.run_id == run_id && pending.request_id == request_id)
        else {
            return Err("Запрос разрешения устарел или не относится к текущему запуску".to_string());
        };
        let pending = inner.pending_permission.remove(index).unwrap();
        let message = if decision == "reject" {
            Some(PERMISSION_DENIED_MESSAGE)
        } else {
            None
        };
        Ok(PermissionReplyPlan {
            pending,
            decision,
            message,
        })
    }

    /// Drop every pending permission matching `run_id` (or all when `None`)
    /// and best-effort deny each in the engine.
    pub(crate) fn reject_pending_permission(&self, run_id: Option<u64>) {
        let pending: Vec<PendingPermission> = {
            let mut inner = self.inner.lock().unwrap();
            let mut removed = Vec::new();
            match run_id {
                Some(run) => {
                    let mut index = 0;
                    while index < inner.pending_permission.len() {
                        if inner.pending_permission[index].run_id == run {
                            if let Some(item) = inner.pending_permission.remove(index) {
                                removed.push(item);
                            }
                        } else {
                            index += 1;
                        }
                    }
                }
                None => {
                    while let Some(item) = inner.pending_permission.pop_front() {
                        removed.push(item);
                    }
                }
            }
            removed
        };
        if pending.is_empty() {
            return;
        }
        let Some(service) = self.active_service() else {
            return;
        };
        tauri::async_runtime::spawn(async move {
            for pending in pending {
                let _ = post_permission_reply(
                    &service,
                    &pending.session_id,
                    &pending.request_id,
                    "reject",
                    Some(PERMISSION_DENIED_MESSAGE),
                )
                .await;
            }
        });
    }

    fn next_run_id(&self) -> u64 {
        self.run_counter.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(crate) fn is_running(&self) -> bool {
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
        self.chat_bind_session(workspace, session_id, "");
    }

    /// Bind an OpenCode session id to the active tab (usually a draft). If the
    /// session is already open in another tab, focus that tab instead of
    /// creating a duplicate.
    fn chat_bind_session(&self, workspace: &str, session_id: &str, title: &str) {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return;
        }
        let title = title.trim();
        let mut store = self.chat.lock().unwrap();
        let _ = ensure_entry_tabs(&mut store, workspace);
        {
            let entry = store.entries.get_mut(workspace).unwrap();
            if let Some(index) = entry
                .tabs
                .iter()
                .position(|tab| tab.session_id == session_id)
            {
                let existing_id = entry.tabs[index].id.clone();
                if entry.active_tab != existing_id {
                    entry.active_tab = existing_id;
                    entry.session_id = session_id.to_string();
                    entry.clear_exchange();
                }
                if !title.is_empty() {
                    entry.tabs[index].title = title.to_string();
                }
            } else {
                let active_id = entry.active_tab.clone();
                if let Some(index) = entry.tabs.iter().position(|tab| tab.id == active_id) {
                    let tab = &mut entry.tabs[index];
                    tab.session_id = session_id.to_string();
                    tab.draft = false;
                    if !title.is_empty() {
                        tab.title = title.to_string();
                    } else if tab.title.is_empty() && !entry.user_prompt.trim().is_empty() {
                        tab.title = derive_tab_title(&entry.user_prompt);
                    }
                    entry.session_id = session_id.to_string();
                }
            }
        }
        save_chat_store(&store);
    }

    /// Update tab titles from freshly fetched OpenCode session summaries.
    /// Empty titles are ignored so a resolved title is never erased.
    fn chat_refresh_tab_titles(&self, workspace: &str, titles: &[(String, String)]) -> bool {
        let mut store = self.chat.lock().unwrap();
        let _ = ensure_entry_tabs(&mut store, workspace);
        let Some(entry) = store.entries.get_mut(workspace) else {
            return false;
        };
        let mut changed = false;
        for (session_id, title) in titles {
            let session_id = session_id.trim();
            let title = title.trim();
            if session_id.is_empty() || title.is_empty() {
                continue;
            }
            for tab in entry.tabs.iter_mut() {
                if tab.session_id == session_id && tab.title != title {
                    tab.title = title.to_string();
                    changed = true;
                }
            }
        }
        if changed {
            save_chat_store(&store);
        }
        changed
    }

    fn chat_start_exchange(
        &self,
        workspace: &str,
        run_id: u64,
        user_prompt: &str,
        attachments: usize,
    ) {
        let mut store = self.chat.lock().unwrap();
        let _ = ensure_entry_tabs(&mut store, workspace);
        let entry = store.entries.get_mut(workspace).unwrap();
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
        let active_id = entry.active_tab.clone();
        if let Some(tab) = entry.tabs.iter_mut().find(|tab| tab.id == active_id) {
            if tab.title.is_empty() && !prompt.is_empty() {
                tab.title = derive_tab_title(prompt);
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
        let _ = ensure_entry_tabs(&mut store, workspace);
        let entry = store.entries.get_mut(workspace).unwrap();
        let session_id = session_id.trim();
        let active_id = entry.active_tab.clone();
        let Some(active_index) = entry.tabs.iter().position(|tab| tab.id == active_id) else {
            return;
        };
        // Never hijack an active tab that belongs to a different session.
        let active_session = entry.tabs[active_index].session_id.trim();
        let can_bind = active_session.is_empty() || active_session == session_id;
        if !can_bind {
            return;
        }
        entry.session_id = session_id.to_string();
        entry.user_prompt = user_prompt.to_string();
        entry.response = response.to_string();
        entry.attachments = attachments;
        entry.cancelled = false;
        entry.error = None;
        entry.active_run = None;
        let tab = &mut entry.tabs[active_index];
        if !session_id.is_empty() {
            tab.session_id = session_id.to_string();
            tab.draft = false;
        }
        if tab.title.is_empty() && !entry.user_prompt.trim().is_empty() {
            tab.title = derive_tab_title(&entry.user_prompt);
        }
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
        entry.clear_exchange();
        let draft = SessionTab::fresh_draft();
        entry.active_tab = draft.id.clone();
        entry.tabs = vec![draft];
        save_chat_store(&store);
    }

    fn chat_view(&self, workspace: &str) -> Option<ChatStateView> {
        let store = self.chat.lock().unwrap();
        let entry = store.entries.get(workspace)?;
        entry_chat_view(entry)
    }

    fn tabs_view(&self, workspace: &str) -> SessionTabsView {
        let mut store = self.chat.lock().unwrap();
        let dirty = ensure_entry_tabs(&mut store, workspace);
        let entry = store.entries.get(workspace).unwrap();
        let view = SessionTabsView {
            tabs: entry
                .tabs
                .iter()
                .map(|tab| SessionTabView {
                    id: tab.id.clone(),
                    session_id: tab.session_id.clone(),
                    title: tab.title.clone(),
                    draft: tab.draft,
                })
                .collect(),
            active_tab: entry.active_tab.clone(),
            state: entry_chat_view(entry),
        };
        if dirty {
            save_chat_store(&store);
        }
        view
    }

    /// Open or focus a saved OpenCode session tab, store its latest exchange
    /// and make it active.
    fn chat_open_session_tab(
        &self,
        workspace: &str,
        session_id: &str,
        title: &str,
        user_prompt: &str,
        response: &str,
        attachments: u32,
    ) {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return;
        }
        let mut store = self.chat.lock().unwrap();
        let _ = ensure_entry_tabs(&mut store, workspace);
        let entry = store.entries.get_mut(workspace).unwrap();
        let active_id = entry.active_tab.clone();
        let active_exchange_untouched = entry.user_prompt.trim().is_empty()
            && entry.response.trim().is_empty()
            && entry.error.is_none()
            && !entry.cancelled
            && entry.active_run.is_none();
        let target_index = if let Some(index) = entry
            .tabs
            .iter()
            .position(|tab| tab.session_id == session_id)
        {
            index
        } else if let Some(index) = entry.tabs.iter().position(|tab| {
            tab.draft
                && tab.session_id.is_empty()
                && tab.title.is_empty()
                && (tab.id != active_id || active_exchange_untouched)
        }) {
            index
        } else {
            entry.tabs.push(SessionTab {
                id: fresh_tab_id(),
                session_id: session_id.to_string(),
                title: String::new(),
                draft: false,
            });
            entry.tabs.len() - 1
        };
        let resolved_title = if title.trim().is_empty() {
            derive_tab_title(user_prompt)
        } else {
            title.trim().to_string()
        };
        let target_id = {
            let tab = &mut entry.tabs[target_index];
            tab.session_id = session_id.to_string();
            tab.draft = false;
            if !resolved_title.is_empty() {
                tab.title = resolved_title;
            }
            tab.id.clone()
        };
        entry.active_tab = target_id;
        entry.session_id = session_id.to_string();
        entry.user_prompt = user_prompt.to_string();
        entry.response = response.to_string();
        entry.attachments = attachments;
        entry.cancelled = false;
        entry.error = None;
        entry.active_run = None;
        save_chat_store(&store);
    }

    /// Create a draft tab unless the active tab is already an untouched draft.
    fn chat_create_draft(&self, workspace: &str) {
        let mut store = self.chat.lock().unwrap();
        let dirty = ensure_entry_tabs(&mut store, workspace);
        let entry = store.entries.get_mut(workspace).unwrap();
        let active_id = entry.active_tab.clone();
        let active_is_untouched_draft = entry
            .tabs
            .iter()
            .find(|tab| tab.id == active_id)
            .map(|tab| {
                tab.draft
                    && tab.session_id.is_empty()
                    && tab.title.is_empty()
                    && entry.user_prompt.is_empty()
                    && entry.response.is_empty()
                    && entry.error.is_none()
                    && !entry.cancelled
            })
            .unwrap_or(false);
        if active_is_untouched_draft {
            if dirty {
                save_chat_store(&store);
            }
            return;
        }
        let draft = SessionTab::fresh_draft();
        entry.active_tab = draft.id.clone();
        entry.tabs.push(draft);
        entry.session_id.clear();
        entry.clear_exchange();
        save_chat_store(&store);
    }

    /// Switch the active tab and clear the stored exchange; the caller (or the
    /// frontend) reloads the target session's latest exchange from OpenCode.
    /// Returns `Ok(true)` when the active tab changed.
    fn chat_switch_tab(&self, workspace: &str, tab_id: &str) -> Result<bool, String> {
        let tab_id = tab_id.trim();
        let mut store = self.chat.lock().unwrap();
        let dirty = ensure_entry_tabs(&mut store, workspace);
        let target = store
            .entries
            .get(workspace)
            .and_then(|entry| entry.tabs.iter().find(|tab| tab.id == tab_id).cloned());
        let Some(target) = target else {
            if dirty {
                save_chat_store(&store);
            }
            return Err("Вкладка не найдена".to_string());
        };
        let entry = store.entries.get_mut(workspace).unwrap();
        let changed = entry.active_tab != tab_id;
        if !changed {
            if dirty {
                save_chat_store(&store);
            }
            return Ok(false);
        }
        entry.active_tab = tab_id.to_string();
        entry.session_id = target.session_id;
        entry.clear_exchange();
        save_chat_store(&store);
        Ok(true)
    }

    /// Close a tab: never deletes the OpenCode session. Closing the active tab
    /// activates the right neighbor, else the left neighbor, else a fresh draft.
    fn chat_close_tab(&self, workspace: &str, tab_id: &str) -> CloseTabResult {
        let tab_id = tab_id.trim();
        let mut store = self.chat.lock().unwrap();
        let dirty = ensure_entry_tabs(&mut store, workspace);
        let entry = store.entries.get_mut(workspace).unwrap();
        let Some(index) = entry.tabs.iter().position(|tab| tab.id == tab_id) else {
            if dirty {
                save_chat_store(&store);
            }
            return CloseTabResult {
                active_changed: false,
            };
        };
        let was_active = entry.active_tab == tab_id;
        entry.tabs.remove(index);
        let mut active_changed = false;
        if was_active {
            active_changed = true;
            if entry.tabs.is_empty() {
                entry.tabs.push(SessionTab::fresh_draft());
            }
            let next_index = if index < entry.tabs.len() {
                index
            } else {
                entry.tabs.len() - 1
            };
            let next = &entry.tabs[next_index];
            entry.active_tab = next.id.clone();
            entry.session_id = next.session_id.clone();
            entry.clear_exchange();
        }
        save_chat_store(&store);
        CloseTabResult { active_changed }
    }
}

pub(crate) async fn ensure_service(
    state: &TaskState,
    binary: &str,
    path_env: &str,
) -> Result<ServiceInfo, String> {
    let state = state.clone();
    let binary = binary.to_string();
    let path_env = path_env.to_string();
    tauri::async_runtime::spawn_blocking(move || state.server(&binary, &path_env))
        .await
        .map_err(|err| format!("Ошибка запуска сервиса OpenCode: {err}"))?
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
    PermissionRequested {
        run_id: u64,
        request_id: String,
        action: String,
        resources: Vec<String>,
        message: Option<String>,
        target: String,
    },
    Done {
        run_id: u64,
        exit_code: Option<i32>,
        success: bool,
        cancelled: bool,
        error: Option<String>,
    },
}

pub type BinaryStatus = EngineStatus;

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

pub(crate) fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

pub(crate) fn search_in_path(name: &str, path_env: &str) -> Option<String> {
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
    args.push("--standalone".to_string());
    if prompt.starts_with('-') {
        args.push("--".to_string());
    }
    args.push(prompt.to_string());
    args
}

#[tauri::command]
pub async fn check_opencode(
    app: AppHandle,
    binary: Option<String>,
) -> BinaryStatus {
    let (path_env, profile_dir) = {
        let state = app.state::<TaskState>();
        (state.path_env(), state.profile_dir())
    };
    let binary = binary.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        OpenCodeEngine.status(&binary, &path_env, &profile_dir)
    })
    .await
    .unwrap_or_else(|err| BinaryStatus {
        ok: false,
        path: None,
        source: None,
        version: None,
        message: Some(format!("Ошибка проверки OpenCode: {err}")),
    })
}

/// Provider IDs with at least one stored connection in `opencode auth list --format json`.
pub fn parse_connected_providers(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|providers| {
            let mut ids: Vec<String> = providers
                .iter()
                .filter_map(|provider| {
                    let connections = provider.get("connections").and_then(Value::as_array)?;
                    if connections.is_empty() {
                        return None;
                    }
                    let id = provider.get("id").and_then(Value::as_str)?.trim();
                    if id.is_empty() {
                        None
                    } else {
                        Some(id.to_string())
                    }
                })
                .collect();
            ids.sort_unstable();
            ids.dedup();
            ids
        })
        .unwrap_or_default()
}

#[tauri::command]
pub async fn check_opencode_auth(
    app: AppHandle,
    binary: Option<String>,
) -> Result<bool, String> {
    let (path_env, profile_dir) = {
        let state = app.state::<TaskState>();
        (state.path_env(), state.profile_dir())
    };
    let binary = binary.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = OpenCodeEngine.resolve(&binary, &path_env)?;
        OpenCodeEngine.auth_configured(&resolved.binary, &path_env, &profile_dir)
    })
    .await
    .map_err(|err| format!("Ошибка проверки авторизации OpenCode: {err}"))?
}

#[tauri::command]
pub async fn get_connected_providers(
    app: AppHandle,
    binary: Option<String>,
) -> Result<Vec<String>, String> {
    let (path_env, profile_dir) = {
        let state = app.state::<TaskState>();
        (state.path_env(), state.profile_dir())
    };
    let binary = binary.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = OpenCodeEngine.resolve(&binary, &path_env)?;
        OpenCodeEngine.connected_providers(&resolved.binary, &path_env, &profile_dir)
    })
    .await
    .map_err(|err| format!("Ошибка проверки подключённых провайдеров: {err}"))?
}

#[tauri::command]
pub async fn get_current_model(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
) -> Result<Option<String>, String> {
    let (path_env, profile_dir) = {
        let state = app.state::<TaskState>();
        (state.path_env(), state.profile_dir())
    };
    let binary = binary.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = OpenCodeEngine.resolve(&binary, &path_env)?;
        let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
        OpenCodeEngine.current_model(&resolved.binary, &cwd, &path_env, &profile_dir)
    })
    .await
    .map_err(|err| format!("Ошибка загрузки текущей модели OpenCode: {err}"))?
}

#[tauri::command]
pub async fn list_opencode_models(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
) -> Result<Vec<ModelOption>, String> {
    let (path_env, profile_dir, binary_path, cwd) = {
        let state = app.state::<TaskState>();
        let path_env = state.path_env();
        let profile_dir = state.profile_dir();
        let binary_path = OpenCodeEngine.resolve(binary.as_deref().unwrap_or(""), &path_env)?.binary;
        let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
        (path_env, profile_dir, binary_path, cwd)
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
    let profile_for_task = profile_dir.clone();
    let models = tauri::async_runtime::spawn_blocking(move || {
        OpenCodeEngine.models(
            &binary_for_task,
            &cwd_for_task,
            &path_env_for_task,
            &profile_for_task,
        )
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

/// Default workspace: the Peeks project folder when it is available on this
/// machine (development or a local build), otherwise the user's home directory.
pub fn default_workspace() -> String {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(root) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
        candidates.push(root.to_path_buf());
    }
    let home = home_dir();
    candidates.push(
        PathBuf::from(&home).join("Documents/workspace/github.com/dmitriy-zverev/peeks"),
    );
    for candidate in candidates {
        if candidate.join("engine-version.json").is_file() {
            if let Ok(resolved) = fs::canonicalize(&candidate) {
                return resolved.to_string_lossy().into_owned();
            }
        }
    }
    home
}

#[tauri::command]
pub fn get_default_workspace() -> String {
    default_workspace()
}

#[tauri::command]
pub fn resolve_workspace(path: String) -> Result<String, String> {
    if path.trim().is_empty() {
        return resolve_directory(&default_workspace());
    }
    resolve_directory(&path)
}

#[tauri::command]
pub fn frontend_ready(app: AppHandle) {
    crate::window::show_on_startup(&app);
}

fn truncate_notification_text(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        return collapsed;
    }
    let mut short: String = collapsed.chars().take(max_chars.saturating_sub(1)).collect();
    short.push('…');
    short
}

/// Reuses the existing Peeks notification builder for normal and scheduled
/// runs, optionally including the prompt and a short result/error excerpt.
pub(crate) fn send_task_notification(
    app: &AppHandle,
    success: bool,
    prompt: Option<&str>,
    detail: Option<&str>,
) {
    let english = crate::tray::is_english();
    let mut body = match (success, english) {
        (true, false) => "OpenCode завершил задачу".to_string(),
        (false, false) => "OpenCode завершил задачу с ошибкой".to_string(),
        (true, true) => "OpenCode finished the task".to_string(),
        (false, true) => "OpenCode finished with an error".to_string(),
    };
    if let Some(prompt) = prompt.map(str::trim).filter(|value| !value.is_empty()) {
        body.push_str(": ");
        body.push_str(&truncate_notification_text(prompt, 60));
    }
    if let Some(detail) = detail.map(str::trim).filter(|value| !value.is_empty()) {
        body.push_str(" — ");
        body.push_str(&truncate_notification_text(detail, 80));
    }
    let _ = app.notification().builder().title("Peeks").body(body).show();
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
    notify_always: Option<bool>,
) -> Result<u64, String> {
    let notify_always = notify_always.unwrap_or(false);
    let command_name = command
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    if command_name.is_none() && prompt.trim().is_empty() {
        return Err("Пустой запрос".to_string());
    }

    let work_dir = resolve_directory(&cwd)?;
    let path_env = state.path_env();
    let profile_dir = state.profile_dir();
    let binary_path = OpenCodeEngine.resolve(binary.as_deref().unwrap_or(""), &path_env)?.binary;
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
        return start_api_run(
            app,
            state.inner().clone(),
            binary_path,
            path_env,
            work_dir,
            display_prompt,
            files,
            model,
            ApiRunKind::Command {
                command: command_name,
                args_text: prompt,
                skills,
            },
            notify_always,
        );
    }

    let has_extra_args = extra_args
        .as_deref()
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);
    if !has_extra_args {
        return start_api_run(
            app,
            state.inner().clone(),
            binary_path,
            path_env,
            work_dir,
            display_prompt,
            files,
            model,
            ApiRunKind::Prompt { text: prompt },
            notify_always,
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
    task.reject_pending_permission(None);

    let chat_session = task.chat_session(&work_dir);
    let spec = EngineRunSpec {
        prompt,
        files: files.clone(),
        model,
        extra_args,
        session: chat_session,
    };
    let mut child =
        OpenCodeEngine.spawn_run(&binary_path, &work_dir, &path_env, &profile_dir, &spec)?;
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

    crate::tray::set_tray_state(&app, crate::tray::TrayState::Working);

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
    let prompt_wait = display_prompt.clone();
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

        let success = status.map(|s| s.success()).unwrap_or(false) && !cancelled;
        let tray_state = if cancelled {
            crate::tray::TrayState::Idle
        } else if success {
            crate::tray::TrayState::Done
        } else {
            crate::tray::TrayState::Notification
        };
        crate::tray::set_tray_state(&app_wait, tray_state);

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
        task_wait.chat_update_outcome(&workspace_wait, run_id, response.clone(), cancelled, error.clone());

        let notify_detail = if success {
            response
        } else {
            error.clone().unwrap_or_default()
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
            if notify_always || !window_visible {
                send_task_notification(
                    &app_wait,
                    success,
                    Some(&prompt_wait),
                    Some(&notify_detail),
                );
            }
        }
    });

    Ok(run_id)
}

/// Build a plain-language target for a permission request from its resources
/// or metadata, truncated to keep the confirmation dialog readable.
pub fn permission_target(
    action: &str,
    resources: &[String],
    metadata: Option<&Value>,
    message: Option<&str>,
) -> String {
    let cleaned: Vec<&str> = resources
        .iter()
        .map(|resource| resource.trim())
        .filter(|resource| !resource.is_empty())
        .collect();
    let mut target = if !cleaned.is_empty() {
        cleaned.join(", ")
    } else {
        metadata
            .and_then(Value::as_object)
            .and_then(|object| {
                [
                    "command",
                    "cmd",
                    "filePath",
                    "file_path",
                    "path",
                    "url",
                    "query",
                    "description",
                    "title",
                    "name",
                ]
                .iter()
                .find_map(|key| {
                    object
                        .get(*key)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                        .map(str::to_string)
                })
            })
            .unwrap_or_default()
    };
    if target.is_empty() {
        target = message
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or(action)
            .to_string();
    }
    if target.chars().count() > 200 {
        let mut short: String = target.chars().take(199).collect();
        short.push('…');
        target = short;
    }
    target
}

async fn post_permission_reply(
    service: &ServiceInfo,
    session_id: &str,
    request_id: &str,
    decision: &str,
    message: Option<&str>,
) -> Result<(), String> {
    let client = OpenCodeEngine.http_client()?;
    let url = format!(
        "{}/api/session/{}/permission/{}/reply",
        service.url.trim_end_matches('/'),
        session_id,
        request_id
    );
    let mut body = json!({ "decision": decision });
    if let Some(message) = message {
        body["message"] = json!(message);
    }
    let response = client
        .post(&url)
        .basic_auth("opencode", Some(&service.password))
        .json(&body)
        .send()
        .await
        .map_err(|err| format!("OpenCode API: {err}"))?;
    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        return Err(format!(
            "OpenCode API: {}",
            extract_api_error(&text, status.as_u16())
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn reply_permission(
    state: State<'_, TaskState>,
    run_id: u64,
    request_id: String,
    decision: String,
) -> Result<(), String> {
    let plan = state.resolve_permission(run_id, &request_id, &decision)?;
    let Some(service) = state.active_service() else {
        state.restore_permission(plan.pending);
        return Err("Сервер OpenCode недоступен".to_string());
    };
    match post_permission_reply(
        &service,
        &plan.pending.session_id,
        &plan.pending.request_id,
        plan.decision,
        plan.message,
    )
    .await
    {
        Ok(()) => Ok(()),
        Err(err) => {
            state.restore_permission(plan.pending);
            Err(err)
        }
    }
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
    "permission.asked",
    "permission.replied",
];

enum ApiRunKind {
    Command {
        command: String,
        args_text: String,
        skills: Vec<String>,
    },
    Prompt {
        text: String,
    },
}

struct ApiRunInput {
    binary_path: String,
    path_env: String,
    work_dir: String,
    display_prompt: String,
    files: Vec<String>,
    model: Option<String>,
    kind: ApiRunKind,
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

/// Hide internal runtime/API errors from user-visible task notifications.
fn public_error_message(message: &str) -> String {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let technical = trimmed.len() > 240
        || trimmed.contains('\n')
        || trimmed.contains('\r')
        || trimmed.starts_with('{')
        || trimmed.starts_with('[')
        || trimmed.contains("ClientError")
        || trimmed.contains("UnexpectedStatus")
        || trimmed.contains("bun:ffi")
        || trimmed.contains("/$bunfs/")
        || trimmed.contains("TypeError")
        || trimmed.contains("ReferenceError")
        || trimmed.contains("SyntaxError")
        || trimmed.contains(" at ")
        || trimmed.contains("[cause]")
        || trimmed.contains("HTTP 5")
        || trimmed.contains("Internal Server Error")
        || trimmed.contains("panicked");
    if technical {
        "Не удалось выполнить задачу".to_string()
    } else {
        trimmed.to_string()
    }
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
fn start_api_run(
    app: AppHandle,
    task: TaskState,
    binary_path: String,
    path_env: String,
    work_dir: String,
    display_prompt: String,
    files: Vec<String>,
    model: Option<String>,
    kind: ApiRunKind,
    notify_always: bool,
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
    // A new run invalidates any stale permission prompt from a previous run.
    task.reject_pending_permission(None);
    task.running.store(true, Ordering::SeqCst);
    task.cancelled.store(false, Ordering::SeqCst);
    task.exited.store(false, Ordering::SeqCst);
    crate::tray::set_tray_state(&app, crate::tray::TrayState::Working);
    let _ = app.emit("opencode-event", OpenCodeEvent::Started { run_id, pid: 0 });

    let app_for_task = app.clone();
    let task_for_async = task.clone();
    let input = ApiRunInput {
        binary_path,
        path_env,
        work_dir,
        display_prompt,
        files,
        model,
        kind,
    };

    tauri::async_runtime::spawn(async move {
        let notify_prompt = input.display_prompt.clone();
        let notify_workspace = input.work_dir.clone();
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
        let tray_state = if cancelled_final {
            crate::tray::TrayState::Idle
        } else if success {
            crate::tray::TrayState::Done
        } else {
            crate::tray::TrayState::Notification
        };
        crate::tray::set_tray_state(&app_for_task, tray_state);
        task_for_async.reject_pending_permission(Some(run_id));
        let notify_detail = if success {
            task_for_async
                .chat_view(&notify_workspace)
                .map(|view| view.response)
                .unwrap_or_default()
        } else {
            error
                .as_deref()
                .map(public_error_message)
                .unwrap_or_default()
        };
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
            if notify_always || !window_visible {
                send_task_notification(
                    &app_for_task,
                    success,
                    Some(&notify_prompt),
                    Some(&notify_detail),
                );
            }
        }
    });

    Ok(run_id)
}

fn handle_api_event(
    app: &AppHandle,
    task: &TaskState,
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
        "permission.asked" => {
            let Some(data) = data else { return None };
            let request_id = data
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if request_id.is_empty() {
                return None;
            }
            let action = data
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let resources: Vec<String> = data
                .get("resources")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let message = data
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string);
            let metadata = data.get("metadata");
            let target = permission_target(&action, &resources, metadata, message.as_deref());
            task.register_permission(PendingPermission {
                request_id: request_id.clone(),
                session_id: session_id.to_string(),
                run_id,
                action: action.clone(),
                resources: resources.clone(),
                message: message.clone(),
                target: target.clone(),
                timestamp: now_millis(),
            });
            emit(OpenCodeEvent::PermissionRequested {
                run_id,
                request_id,
                action,
                resources,
                message,
                target,
            });
        }
        "permission.replied" => {
            if let Some(request_id) = data
                .and_then(|d| d.get("requestID"))
                .and_then(Value::as_str)
            {
                task.clear_pending_if_request(request_id);
            }
        }
        _ => {}
    }
    None
}

async fn run_command_api(
    app: &AppHandle,
    task: &TaskState,
    run_id: u64,
    input: ApiRunInput,
) -> (bool, bool, Option<String>) {
    let service = match ensure_service(task, &input.binary_path, &input.path_env).await {
        Ok(service) => service,
        Err(error) => return (false, false, Some(error)),
    };
    let client = match OpenCodeEngine.http_client() {
        Ok(client) => client,
        Err(error) => return (false, false, Some(error)),
    };

    let existing_session = task.chat_session(&input.work_dir);
    let title = match &input.kind {
        ApiRunKind::Command { command, .. } => format!("/{command}"),
        ApiRunKind::Prompt { text } => {
            let title = derive_tab_title(text);
            if title.is_empty() {
                "Peeks".to_string()
            } else {
                title
            }
        }
    };
    let mut session_body = json!({
        "title": title,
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
        OpenCodeEngine.interrupt_session(&service, &session_id).await;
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
            OpenCodeEngine.interrupt_session(&service, &session_id).await;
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
        OpenCodeEngine.interrupt_session(&service, &session_id).await;
        return (
            false,
            false,
            Some(format!("OpenCode API /api/event: HTTP {status}")),
        );
    }

    let file_entries: Vec<Value> = input
        .files
        .iter()
        .filter(|path| Path::new(path).is_file())
        .map(|path| json!({ "uri": path_to_file_url(path) }))
        .collect();
    let (request_url, request_body, failure_prefix) = match &input.kind {
        ApiRunKind::Command {
            command,
            args_text,
            skills,
        } => {
            let mut body = json!({
                "name": command,
                "text": args_text,
            });
            if !file_entries.is_empty() {
                body["files"] = Value::Array(file_entries);
            }
            if !skills.is_empty() {
                let skills: Vec<Value> = skills.iter().map(|id| json!({ "id": id })).collect();
                body["skills"] = Value::Array(skills);
            }
            (
                format!("{}/api/session/{}/command", service.url, session_id),
                body,
                format!("Команда /{command} не выполнена: "),
            )
        }
        ApiRunKind::Prompt { text } => (
            format!("{}/api/session/{}/prompt", service.url, session_id),
            json!({
                "text": text,
                "files": Value::Array(file_entries),
                "delivery": "steer",
            }),
            "Не удалось отправить запрос в OpenCode: ".to_string(),
        ),
    };

    let request_response = match client
        .post(&request_url)
        .basic_auth("opencode", Some(&service.password))
        .json(&request_body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            OpenCodeEngine.interrupt_session(&service, &session_id).await;
            return (false, false, Some(format!("OpenCode API: {error}")));
        }
    };
    let request_status = request_response.status();
    if !request_status.is_success() {
        let body = request_response.text().await.unwrap_or_default();
        OpenCodeEngine.interrupt_session(&service, &session_id).await;
        return (
            false,
            false,
            Some(format!(
                "{failure_prefix}{}",
                extract_api_error(&body, request_status.as_u16())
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
                        task,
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
    state.reject_pending_permission(None);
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
            OpenCodeEngine.interrupt_session(&service, &session_id).await;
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

#[tauri::command]
pub fn get_session_tabs(
    state: State<'_, TaskState>,
    workspace: String,
) -> Result<SessionTabsView, String> {
    let cwd = resolve_directory(&workspace)?;
    Ok(state.tabs_view(&cwd))
}

async fn fetch_last_exchange(
    state: &TaskState,
    binary: Option<&str>,
    cwd: &str,
    session_id: &str,
) -> Result<(String, String, u32), String> {
    let path_env = state.path_env();
    let binary_path = OpenCodeEngine.resolve(binary.unwrap_or(""), &path_env)?.binary;
    let cwd_owned = cwd.to_string();
    let service = ensure_service(state, &binary_path, &path_env).await?;
    let client = OpenCodeEngine.http_client()?;
    let value = OpenCodeEngine.fetch_json(
        &client,
        &service,
        &format!("/api/session/{session_id}/message?order=desc&limit=50"),
        &cwd_owned,
    )
    .await?;
    Ok(parse_last_exchange(&value))
}

/// Open or focus a saved session tab, load its latest exchange from OpenCode
/// and switch to it.
#[tauri::command]
pub async fn open_session_tab(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
    session_id: String,
    title: String,
) -> Result<SessionTabsView, String> {
    let session_id = session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("Не указан идентификатор сессии".to_string());
    }
    let state = app.state::<TaskState>().inner().clone();
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    let (user_prompt, response, attachments) =
        fetch_last_exchange(&state, binary.as_deref(), &cwd, &session_id).await?;
    state.chat_open_session_tab(
        &cwd,
        &session_id,
        &title,
        &user_prompt,
        &response,
        attachments,
    );
    Ok(state.tabs_view(&cwd))
}

/// Switch to an existing tab, loading the target session's latest exchange
/// from OpenCode storage/API (draft tabs just clear the exchange).
#[tauri::command]
pub async fn switch_session_tab(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
    tab_id: String,
) -> Result<SessionTabsView, String> {
    let state = app.state::<TaskState>().inner().clone();
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    let view = state.tabs_view(&cwd);
    let Some(tab) = view
        .tabs
        .iter()
        .find(|tab| tab.id == tab_id.trim())
        .cloned()
    else {
        return Err("Вкладка не найдена".to_string());
    };
    if tab.id == view.active_tab {
        if !tab.session_id.is_empty() {
            let (user_prompt, response, attachments) =
                fetch_last_exchange(&state, binary.as_deref(), &cwd, &tab.session_id).await?;
            state.chat_set_exchange(&cwd, &tab.session_id, &user_prompt, &response, attachments);
        }
        return Ok(state.tabs_view(&cwd));
    }
    let exchange = if tab.session_id.is_empty() {
        None
    } else {
        Some(fetch_last_exchange(&state, binary.as_deref(), &cwd, &tab.session_id).await?)
    };
    state.chat_switch_tab(&cwd, &tab.id)?;
    if let Some((user_prompt, response, attachments)) = exchange {
        state.chat_set_exchange(&cwd, &tab.session_id, &user_prompt, &response, attachments);
    }
    Ok(state.tabs_view(&cwd))
}

/// Close a tab without deleting its OpenCode session. When the active tab
/// closes, the right neighbor (or left neighbor, or a fresh draft) becomes
/// active and its latest exchange is loaded best-effort.
#[tauri::command]
pub async fn close_session_tab(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
    tab_id: String,
) -> Result<CloseSessionTabView, String> {
    let state = app.state::<TaskState>().inner().clone();
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    let result = state.chat_close_tab(&cwd, &tab_id);
    if result.active_changed {
        let view = state.tabs_view(&cwd);
        if let Some(active) = view.tabs.iter().find(|tab| tab.id == view.active_tab) {
            if !active.session_id.is_empty() {
                if let Ok((user_prompt, response, attachments)) =
                    fetch_last_exchange(&state, binary.as_deref(), &cwd, &active.session_id).await
                {
                    state.chat_set_exchange(
                        &cwd,
                        &active.session_id,
                        &user_prompt,
                        &response,
                        attachments,
                    );
                }
            }
        }
    }
    Ok(CloseSessionTabView {
        tabs: state.tabs_view(&cwd),
        active_changed: result.active_changed,
    })
}

#[tauri::command]
pub fn create_draft_tab(
    state: State<'_, TaskState>,
    workspace: String,
) -> Result<SessionTabsView, String> {
    let cwd = resolve_directory(&workspace)?;
    state.chat_create_draft(&cwd);
    Ok(state.tabs_view(&cwd))
}

#[tauri::command]
pub fn bind_session_tab(
    state: State<'_, TaskState>,
    workspace: String,
    session_id: String,
    title: Option<String>,
) -> Result<SessionTabsView, String> {
    let cwd = resolve_directory(&workspace)?;
    state.chat_bind_session(&cwd, &session_id, title.as_deref().unwrap_or(""));
    Ok(state.tabs_view(&cwd))
}

/// Refresh titles of open session tabs from OpenCode session summaries. Does
/// not touch OpenCode when the workspace only has draft tabs.
#[tauri::command]
pub async fn refresh_session_tab_titles(
    app: AppHandle,
    binary: Option<String>,
    workspace: Option<String>,
) -> Result<SessionTabsView, String> {
    let state = app.state::<TaskState>().inner().clone();
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    let view = state.tabs_view(&cwd);
    if !view.tabs.iter().any(|tab| !tab.session_id.trim().is_empty()) {
        return Ok(view);
    }
    let path_env = state.path_env();
    let binary_path = OpenCodeEngine.resolve(binary.as_deref().unwrap_or(""), &path_env)?.binary;
    let cwd_owned = cwd.clone();
    let service = ensure_service(&state, &binary_path, &path_env).await?;
    let client = OpenCodeEngine.http_client()?;
    let value = OpenCodeEngine.fetch_json(
        &client,
        &service,
        "/api/session?parentID=null&archived=false&order=desc&limit=200",
        &cwd_owned,
    )
    .await?;
    let titles: Vec<(String, String)> = parse_sessions(&value)
        .into_iter()
        .filter(|session| !session.title.trim().is_empty())
        .map(|session| (session.id, session.title))
        .collect();
    state.chat_refresh_tab_titles(&cwd, &titles);
    Ok(state.tabs_view(&cwd))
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
/// runner) appear in Peeks without resending the prompt.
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
    let binary_path = OpenCodeEngine.resolve(binary.as_deref().unwrap_or(""), &path_env)?.binary;
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    let service = ensure_service(&state, &binary_path, &path_env).await?;
    let client = OpenCodeEngine.http_client()?;
    let value = OpenCodeEngine.fetch_json(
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
    let binary_path = OpenCodeEngine.resolve(binary.as_deref().unwrap_or(""), &path_env)?.binary;
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    let Some(session_id) = state.chat_session(&cwd) else {
        return Ok(Vec::new());
    };
    let service = ensure_service(&state, &binary_path, &path_env).await?;
    let client = OpenCodeEngine.http_client()?;
    let mut cards: Vec<ChatCard> = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..20 {
        let mut params: Vec<(&str, &str)> = vec![("limit", "100")];
        if let Some(current) = cursor.as_deref() {
            params.push(("cursor", current));
        } else {
            params.push(("order", "asc"));
        }
        let value = match OpenCodeEngine.fetch_json_query(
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

async fn fetch_go_usage(
    state: &TaskState,
    binary: &str,
    path_env: &str,
    cwd: &str,
) -> Option<GoUsage> {
    let service = ensure_service(state, binary, path_env).await.ok()?;
    let client = OpenCodeEngine.http_client().ok()?;
    let value = OpenCodeEngine.fetch_json(&client, &service, "/api/experimental/usage/limits", cwd)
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
            match OpenCodeEngine.resolve(&binary_arg, &path_env) {
                Ok(resolved) => {
                    fetch_go_usage(&state, &resolved.binary, &path_env, &cwd).await
                }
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
    let binary_path = OpenCodeEngine.resolve(binary.as_deref().unwrap_or(""), &path_env)?.binary;
    let cwd = resolve_directory(workspace.as_deref().unwrap_or(""))?;
    let service = ensure_service(&state, &binary_path, &path_env).await?;
    let client = OpenCodeEngine.http_client()?;
    let value = OpenCodeEngine.fetch_json(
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
        assert!(parse_connected_providers(&empty).is_empty());
        let without = serde_json::json!([
            {"id": "openai", "name": "OpenAI", "connections": []}
        ]);
        assert!(parse_connected_providers(&without).is_empty());
        let with = serde_json::json!([
            {"id": "openai", "name": "OpenAI", "connections": [{"type": "credential", "id": "cred_1"}]}
        ]);
        assert_eq!(parse_connected_providers(&with), vec!["openai".to_string()]);
        assert!(parse_connected_providers(&serde_json::json!({})).is_empty());
    }

    #[test]
    fn parses_connected_provider_ids() {
        let value = serde_json::json!([
            {"id": "openai", "connections": [{"type": "credential", "id": "cred_1"}]},
            {"id": "deepseek", "connections": []},
            {"id": "opencode-go", "connections": [{"type": "credential", "id": "cred_2"}]},
            {"id": "openai", "connections": [{"type": "env", "name": "X"}]},
            {"connections": [{"type": "credential", "id": "cred_3"}]}
        ]);
        assert_eq!(
            parse_connected_providers(&value),
            vec!["openai".to_string(), "opencode-go".to_string()]
        );
        assert_eq!(parse_connected_providers(&serde_json::json!([])), Vec::<String>::new());
        assert_eq!(parse_connected_providers(&serde_json::json!({})), Vec::<String>::new());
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
                "--standalone",
                "hello"
            ]
        );
    }

    #[test]
    fn builds_cli_args_with_session() {
        let args = build_args("hello", &[], None, None, Some("ses_123"));
        assert_eq!(
            args,
            vec![
                "run",
                "--format",
                "json",
                "--session",
                "ses_123",
                "--standalone",
                "hello"
            ]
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
        let dir = std::env::temp_dir().join(format!("peeks_chat_test_{}", now_millis()));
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

        reloaded.chat_set_exchange("/tmp/ws-a", "ses_a", "old prompt", "old response", 2);
        assert_eq!(reloaded.chat_session("/tmp/ws-a").as_deref(), Some("ses_a"));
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

    fn temp_state_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("peeks_{name}_{}", now_millis()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn migrates_legacy_chat_entry_into_one_session_tab() {
        let dir = temp_state_dir("tabs_legacy");
        let legacy = json!({
            "entries": {
                "/tmp/ws-legacy": {
                    "session_id": "ses_old",
                    "user_prompt": "Old prompt",
                    "response": "Old answer",
                    "attachments": 2,
                    "history": ["Old prompt"]
                }
            }
        });
        std::fs::write(dir.join("chat-state.json"), legacy.to_string()).unwrap();
        let state = TaskState::new(String::new(), dir.clone());
        let view = state.tabs_view("/tmp/ws-legacy");
        assert_eq!(view.tabs.len(), 1);
        assert_eq!(view.tabs[0].session_id, "ses_old");
        assert!(!view.tabs[0].draft);
        assert_eq!(view.active_tab, view.tabs[0].id);
        assert_eq!(view.tabs[0].title, "Old prompt");
        let state_view = state.chat_view("/tmp/ws-legacy").unwrap();
        assert_eq!(state_view.session_id, "ses_old");
        assert_eq!(state_view.user_prompt, "Old prompt");
        assert_eq!(state_view.response, "Old answer");
        assert_eq!(state_view.attachments, 2);
        assert_eq!(state.chat_history("/tmp/ws-legacy"), vec!["Old prompt"]);

        // Migration is persisted: reload keeps the same tab id and state.
        drop(state);
        let reloaded = TaskState::new(String::new(), dir.clone());
        let again = reloaded.tabs_view("/tmp/ws-legacy");
        assert_eq!(again.tabs.len(), 1);
        assert_eq!(again.tabs[0].id, view.tabs[0].id);
        assert_eq!(again.active_tab, view.active_tab);
        assert_eq!(again.tabs[0].title, "Old prompt");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tolerates_malformed_chat_state_and_tab_fields() {
        let dir = temp_state_dir("tabs_malformed");
        std::fs::write(dir.join("chat-state.json"), "{not json").unwrap();
        let state = TaskState::new(String::new(), dir.clone());
        let view = state.tabs_view("/tmp/ws-any");
        assert_eq!(view.tabs.len(), 1);
        assert!(view.tabs[0].draft);
        assert_eq!(view.tabs[0].session_id, "");
        assert_eq!(view.active_tab, view.tabs[0].id);
        drop(state);

        let mixed = json!({
            "entries": {
                "/tmp/ws-bad-tabs": {
                    "session_id": "ses_x",
                    "tabs": "not-an-array",
                    "active_tab": 42
                },
                "/tmp/ws-dangling": {
                    "session_id": "ses_y",
                    "tabs": [
                        { "id": "t1", "session_id": "ses_y", "title": "Y", "draft": false }
                    ],
                    "active_tab": "missing"
                },
                "/tmp/ws-junk": "oops"
            }
        });
        std::fs::write(dir.join("chat-state.json"), mixed.to_string()).unwrap();
        let state = TaskState::new(String::new(), dir.clone());
        let bad = state.tabs_view("/tmp/ws-bad-tabs");
        assert_eq!(bad.tabs.len(), 1);
        assert_eq!(bad.tabs[0].session_id, "ses_x");
        assert_eq!(bad.active_tab, bad.tabs[0].id);
        let dangling = state.tabs_view("/tmp/ws-dangling");
        assert_eq!(dangling.tabs.len(), 1);
        assert_eq!(dangling.active_tab, "t1");
        assert_eq!(dangling.tabs[0].title, "Y");
        let junk = state.tabs_view("/tmp/ws-junk");
        assert_eq!(junk.tabs.len(), 1);
        assert!(junk.tabs[0].draft);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persists_open_tabs_and_active_tab_across_restart() {
        let dir = temp_state_dir("tabs_persist");
        let state = TaskState::new(String::new(), dir.clone());
        // Fresh workspace starts with one draft tab.
        let initial = state.tabs_view("/tmp/ws-a");
        assert_eq!(initial.tabs.len(), 1);
        assert!(initial.tabs[0].draft);

        // Opening a saved session from the fresh draft replaces the untouched draft.
        state.chat_open_session_tab("/tmp/ws-a", "ses_a", "First", "Prompt A", "Answer A", 0);
        let first = state.tabs_view("/tmp/ws-a");
        assert_eq!(first.tabs.len(), 1);
        assert_eq!(first.tabs[0].session_id, "ses_a");
        assert_eq!(first.tabs[0].title, "First");
        assert_eq!(first.active_tab, initial.tabs[0].id);

        state.chat_open_session_tab("/tmp/ws-a", "ses_b", "Second", "Prompt B", "Answer B", 1);
        let two = state.tabs_view("/tmp/ws-a");
        assert_eq!(two.tabs.len(), 2);
        assert_eq!(two.tabs[1].session_id, "ses_b");
        assert_eq!(two.active_tab, two.tabs[1].id);

        // Reopening focuses the existing tab without duplicates and keeps its title.
        state.chat_open_session_tab("/tmp/ws-a", "ses_a", "", "", "", 0);
        let focused = state.tabs_view("/tmp/ws-a");
        assert_eq!(focused.tabs.len(), 2);
        assert_eq!(focused.active_tab, first.active_tab);
        assert_eq!(focused.tabs[0].title, "First");

        // Draft creation adds a tab only when not already on a draft.
        state.chat_create_draft("/tmp/ws-a");
        let with_draft = state.tabs_view("/tmp/ws-a");
        assert_eq!(with_draft.tabs.len(), 3);
        assert!(with_draft.tabs[2].draft);
        assert_eq!(with_draft.active_tab, with_draft.tabs[2].id);
        state.chat_create_draft("/tmp/ws-a");
        assert_eq!(state.tabs_view("/tmp/ws-a").tabs.len(), 3);

        // Switch back to ses_b and restore after a restart.
        state.chat_switch_tab("/tmp/ws-a", &two.tabs[1].id).unwrap();
        let before = state.tabs_view("/tmp/ws-a");
        assert_eq!(before.active_tab, two.tabs[1].id);
        let ids: Vec<String> = before.tabs.iter().map(|t| t.id.clone()).collect();
        drop(state);
        let reloaded = TaskState::new(String::new(), dir.clone());
        let after = reloaded.tabs_view("/tmp/ws-a");
        assert_eq!(after.tabs.iter().map(|t| t.id.clone()).collect::<Vec<_>>(), ids);
        assert_eq!(after.active_tab, two.tabs[1].id);
        assert_eq!(reloaded.chat_session("/tmp/ws-a").as_deref(), Some("ses_b"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn closing_tabs_picks_neighbor_and_falls_back_to_fresh_draft() {
        let dir = temp_state_dir("tabs_close");
        let state = TaskState::new(String::new(), dir.clone());
        state.chat_open_session_tab("/tmp/ws", "ses_a", "A", "pa", "ra", 0);
        state.chat_open_session_tab("/tmp/ws", "ses_b", "B", "pb", "rb", 0);
        state.chat_open_session_tab("/tmp/ws", "ses_c", "C", "pc", "rc", 0);
        let ids: Vec<String> = state
            .tabs_view("/tmp/ws")
            .tabs
            .iter()
            .map(|t| t.id.clone())
            .collect();
        assert_eq!(ids.len(), 3);

        // Active is C. Closing active B picks the right neighbor C.
        state.chat_switch_tab("/tmp/ws", &ids[1]).unwrap();
        let closed = state.chat_close_tab("/tmp/ws", &ids[1]);
        assert!(closed.active_changed);
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 2);
        assert_eq!(view.active_tab, ids[2]);
        assert_eq!(state.chat_session("/tmp/ws").as_deref(), Some("ses_c"));

        // Closing an inactive tab leaves the active tab alone.
        let closed = state.chat_close_tab("/tmp/ws", &ids[0]);
        assert!(!closed.active_changed);
        assert_eq!(state.tabs_view("/tmp/ws").active_tab, ids[2]);

        // Closing active C (no right neighbor) picks the left neighbor... or draft.
        let closed = state.chat_close_tab("/tmp/ws", &ids[2]);
        assert!(closed.active_changed);
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 1);
        assert!(view.tabs[0].draft);
        assert_eq!(view.active_tab, view.tabs[0].id);
        assert_eq!(state.chat_session("/tmp/ws"), None);

        // Reopening a closed session adds it back as a saved tab.
        state.chat_open_session_tab("/tmp/ws", "ses_a", "A again", "pa", "ra", 0);
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 1);
        assert_eq!(view.tabs[0].session_id, "ses_a");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn closing_left_neighbor_when_no_right_tab() {
        let dir = temp_state_dir("tabs_close_left");
        let state = TaskState::new(String::new(), dir.clone());
        state.chat_open_session_tab("/tmp/ws", "ses_a", "A", "pa", "ra", 0);
        state.chat_open_session_tab("/tmp/ws", "ses_b", "B", "pb", "rb", 0);
        state.chat_open_session_tab("/tmp/ws", "ses_c", "C", "pc", "rc", 0);
        let view = state.tabs_view("/tmp/ws");
        let ids: Vec<String> = view.tabs.iter().map(|t| t.id.clone()).collect();
        // Active is C (last); closing it picks the left neighbor B.
        let closed = state.chat_close_tab("/tmp/ws", &ids[2]);
        assert!(closed.active_changed);
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 2);
        assert_eq!(view.active_tab, ids[1]);
        assert_eq!(state.chat_session("/tmp/ws").as_deref(), Some("ses_b"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn draft_tab_binds_new_session_and_derives_title() {
        let dir = temp_state_dir("tabs_draft");
        let state = TaskState::new(String::new(), dir.clone());
        let initial = state.tabs_view("/tmp/ws");
        let draft_id = initial.tabs[0].id.clone();
        state.chat_create_draft("/tmp/ws");
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 1);
        assert_eq!(view.active_tab, draft_id);

        state.chat_start_exchange("/tmp/ws", 1, "Fix the login bug\nsecond line", 0);
        state.chat_bind_session("/tmp/ws", "ses_new", "");
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 1);
        assert_eq!(view.tabs[0].id, draft_id);
        assert_eq!(view.tabs[0].session_id, "ses_new");
        assert!(!view.tabs[0].draft);
        assert_eq!(view.tabs[0].title, "Fix the login bug");
        assert_eq!(state.chat_session("/tmp/ws").as_deref(), Some("ses_new"));

        // Binding an already-open session focuses its tab instead of duplicating.
        state.chat_open_session_tab("/tmp/ws", "ses_other", "Other", "p", "r", 0);
        state.chat_bind_session("/tmp/ws", "ses_new", "");
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 2);
        assert_eq!(view.active_tab, draft_id);

        // The run path (chat_set_session) binds the active draft as well.
        state.chat_create_draft("/tmp/ws");
        let draft2 = state.tabs_view("/tmp/ws").active_tab;
        state.chat_start_exchange("/tmp/ws", 2, "Second prompt", 0);
        state.chat_set_session("/tmp/ws", "ses_cli");
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 3);
        let tab = view.tabs.iter().find(|t| t.id == draft2).unwrap();
        assert_eq!(tab.session_id, "ses_cli");
        assert!(!tab.draft);
        assert_eq!(tab.title, "Second prompt");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_draft_replaces_untouched_draft_but_not_used_draft() {
        let dir = temp_state_dir("tabs_draft_dedupe");
        let state = TaskState::new(String::new(), dir.clone());
        let initial = state.tabs_view("/tmp/ws");
        let first_id = initial.active_tab.clone();

        // Pressing + on an untouched draft focuses it instead of adding another.
        state.chat_create_draft("/tmp/ws");
        let same = state.tabs_view("/tmp/ws");
        assert_eq!(same.tabs.len(), 1);
        assert_eq!(same.active_tab, first_id);

        // A draft that already has a prompt is no longer untouched.
        state.chat_start_exchange("/tmp/ws", 1, "First prompt", 0);
        state.chat_create_draft("/tmp/ws");
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 2);
        assert_eq!(view.tabs[0].id, first_id);
        assert_eq!(view.tabs[0].title, "First prompt");
        assert_ne!(view.active_tab, first_id);
        let second_id = view.active_tab.clone();

        // Repeated + on the new untouched draft keeps it as the only active draft.
        state.chat_create_draft("/tmp/ws");
        let again = state.tabs_view("/tmp/ws");
        assert_eq!(again.tabs.len(), 2);
        assert_eq!(again.active_tab, second_id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn closing_drafts_keeps_other_tabs_and_resets_only_draft() {
        let dir = temp_state_dir("tabs_close_draft");
        let state = TaskState::new(String::new(), dir.clone());
        state.chat_open_session_tab("/tmp/ws", "ses_a", "A", "pa", "ra", 0);
        state.chat_open_session_tab("/tmp/ws", "ses_b", "B", "pb", "rb", 0);
        let two = state.tabs_view("/tmp/ws");
        let a_id = two.tabs[0].id.clone();
        let b_id = two.tabs[1].id.clone();

        // Closing the active draft picks the left neighbor and keeps sessions.
        state.chat_create_draft("/tmp/ws");
        let draft_view = state.tabs_view("/tmp/ws");
        assert_eq!(draft_view.tabs.len(), 3);
        let draft_id = draft_view.active_tab.clone();
        let closed = state.chat_close_tab("/tmp/ws", &draft_id);
        assert!(closed.active_changed);
        let after = state.tabs_view("/tmp/ws");
        assert_eq!(after.tabs.len(), 2);
        assert!(after.tabs.iter().all(|tab| !tab.draft));
        assert_eq!(after.tabs.iter().filter(|t| t.session_id == "ses_a").count(), 1);
        assert_eq!(after.tabs.iter().filter(|t| t.session_id == "ses_b").count(), 1);
        assert_eq!(after.active_tab, b_id);
        assert_eq!(state.chat_session("/tmp/ws").as_deref(), Some("ses_b"));

        // Closing an inactive draft discards only that draft.
        state.chat_create_draft("/tmp/ws");
        let draft2 = state.tabs_view("/tmp/ws").active_tab.clone();
        state.chat_switch_tab("/tmp/ws", &a_id).unwrap();
        let closed = state.chat_close_tab("/tmp/ws", &draft2);
        assert!(!closed.active_changed);
        let after2 = state.tabs_view("/tmp/ws");
        assert_eq!(after2.tabs.len(), 2);
        assert_eq!(after2.active_tab, a_id);
        assert!(after2.tabs.iter().all(|tab| tab.id != draft2));
        assert_eq!(state.chat_session("/tmp/ws").as_deref(), Some("ses_a"));

        // Closing the only draft falls back to a fresh draft tab.
        let only = state.tabs_view("/tmp/ws-only");
        assert_eq!(only.tabs.len(), 1);
        assert!(only.tabs[0].draft);
        let old_id = only.active_tab.clone();
        let closed = state.chat_close_tab("/tmp/ws-only", &old_id);
        assert!(closed.active_changed);
        let fresh = state.tabs_view("/tmp/ws-only");
        assert_eq!(fresh.tabs.len(), 1);
        assert!(fresh.tabs[0].draft);
        assert_eq!(fresh.tabs[0].session_id, "");
        assert_ne!(fresh.active_tab, old_id);
        assert_eq!(fresh.active_tab, fresh.tabs[0].id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn draft_tabs_persist_across_restart_without_opencode_sessions() {
        let dir = temp_state_dir("tabs_draft_persist");
        let state = TaskState::new(String::new(), dir.clone());
        let initial = state.tabs_view("/tmp/ws");
        let draft_id = initial.tabs[0].id.clone();
        assert!(initial.tabs[0].draft);
        assert_eq!(initial.tabs[0].session_id, "");
        assert_eq!(state.chat_session("/tmp/ws"), None);
        assert!(state.chat_view("/tmp/ws").is_none());

        drop(state);
        let reloaded = TaskState::new(String::new(), dir.clone());
        let after = reloaded.tabs_view("/tmp/ws");
        assert_eq!(after.tabs.len(), 1);
        assert_eq!(after.tabs[0].id, draft_id);
        assert!(after.tabs[0].draft);
        assert_eq!(after.tabs[0].session_id, "");
        assert_eq!(after.active_tab, draft_id);
        assert_eq!(reloaded.chat_session("/tmp/ws"), None);

        // A second tab (saved session + active draft) also survives a restart.
        reloaded.chat_open_session_tab("/tmp/ws", "ses_a", "Saved", "p", "r", 0);
        reloaded.chat_create_draft("/tmp/ws");
        let before = reloaded.tabs_view("/tmp/ws");
        let draft2 = before.active_tab.clone();
        assert_eq!(before.tabs.len(), 2);
        drop(reloaded);
        let again = TaskState::new(String::new(), dir.clone());
        let after2 = again.tabs_view("/tmp/ws");
        assert_eq!(after2.tabs.len(), 2);
        assert_eq!(after2.active_tab, draft2);
        let tab = after2.tabs.iter().find(|t| t.id == draft2).unwrap();
        assert!(tab.draft);
        assert_eq!(tab.session_id, "");
        assert_eq!(again.chat_session("/tmp/ws"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refreshes_tab_titles_from_opencode_session_metadata() {
        let dir = temp_state_dir("tabs_title");
        let state = TaskState::new(String::new(), dir.clone());
        state.chat_open_session_tab("/tmp/ws", "ses_a", "History title", "pa", "ra", 0);
        state.chat_create_draft("/tmp/ws");
        let draft_id = state.tabs_view("/tmp/ws").active_tab.clone();
        state.chat_start_exchange("/tmp/ws", 1, "Prompt-derived title\nmore", 0);
        state.chat_set_session("/tmp/ws", "ses_new");
        let bound = state.tabs_view("/tmp/ws");
        let tab = bound.tabs.iter().find(|t| t.id == draft_id).unwrap();
        assert_eq!(tab.session_id, "ses_new");
        assert!(!tab.draft);
        assert_eq!(tab.title, "Prompt-derived title");

        // Empty or unknown session entries never erase a resolved title.
        let changed = state.chat_refresh_tab_titles(
            "/tmp/ws",
            &[
                ("ses_new".to_string(), "Real OpenCode title".to_string()),
                ("ses_a".to_string(), String::new()),
                ("missing".to_string(), "Nope".to_string()),
            ],
        );
        assert!(changed);
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(
            view.tabs.iter().find(|t| t.session_id == "ses_new").unwrap().title,
            "Real OpenCode title"
        );
        assert_eq!(
            view.tabs.iter().find(|t| t.session_id == "ses_a").unwrap().title,
            "History title"
        );
        assert!(!state.chat_refresh_tab_titles(
            "/tmp/ws",
            &[("ses_new".to_string(), "Real OpenCode title".to_string())]
        ));

        // Binding with an explicit title overrides the derived title too.
        state.chat_bind_session("/tmp/ws", "ses_new", "Bind title");
        assert_eq!(
            state
                .tabs_view("/tmp/ws")
                .tabs
                .iter()
                .find(|t| t.session_id == "ses_new")
                .unwrap()
                .title,
            "Bind title"
        );

        // The resolved title persists across restart.
        drop(state);
        let reloaded = TaskState::new(String::new(), dir.clone());
        assert_eq!(
            reloaded
                .tabs_view("/tmp/ws")
                .tabs
                .iter()
                .find(|t| t.session_id == "ses_new")
                .unwrap()
                .title,
            "Bind title"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn switching_tabs_makes_target_active_and_sync_keeps_tabs() {
        let dir = temp_state_dir("tabs_switch");
        let state = TaskState::new(String::new(), dir.clone());
        state.chat_open_session_tab("/tmp/ws", "ses_a", "A", "pa", "ra", 0);
        state.chat_open_session_tab("/tmp/ws", "ses_b", "B", "pb", "rb", 0);
        let view = state.tabs_view("/tmp/ws");
        let a = view
            .tabs
            .iter()
            .find(|t| t.session_id == "ses_a")
            .unwrap()
            .id
            .clone();
        assert!(state.chat_switch_tab("/tmp/ws", &a).unwrap());
        let switched = state.tabs_view("/tmp/ws");
        assert_eq!(switched.active_tab, a);
        assert_eq!(state.chat_session("/tmp/ws").as_deref(), Some("ses_a"));
        assert!(state
            .chat_view("/tmp/ws")
            .map(|v| v.user_prompt.is_empty() && v.response.is_empty())
            .unwrap_or(true));
        assert!(state.chat_switch_tab("/tmp/ws", "missing").is_err());

        // External sync writes the active tab's exchange without touching tabs.
        state.chat_set_exchange("/tmp/ws", "ses_a", "external prompt", "external answer", 0);
        let after = state.tabs_view("/tmp/ws");
        assert_eq!(after.tabs, switched.tabs);
        assert_eq!(after.active_tab, a);
        assert_eq!(after.state.unwrap().response, "external answer");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_exchange_does_not_hijack_tab_with_different_session() {
        let dir = temp_state_dir("tabs_exchange_mismatch");
        let state = TaskState::new(String::new(), dir.clone());
        state.chat_open_session_tab("/tmp/ws", "ses_a", "A", "prompt a", "answer a", 0);
        let before = state.tabs_view("/tmp/ws");

        // A mismatched session id must leave the active tab and exchange intact.
        state.chat_set_exchange("/tmp/ws", "ses_b", "prompt b", "answer b", 2);
        let after = state.tabs_view("/tmp/ws");
        assert_eq!(after.tabs, before.tabs);
        assert_eq!(after.active_tab, before.active_tab);
        assert_eq!(state.chat_session("/tmp/ws").as_deref(), Some("ses_a"));
        let view = state.chat_view("/tmp/ws").unwrap();
        assert_eq!(view.session_id, "ses_a");
        assert_eq!(view.user_prompt, "prompt a");
        assert_eq!(view.response, "answer a");
        assert_eq!(view.attachments, 0);

        // Matching the active tab still updates its exchange.
        state.chat_set_exchange("/tmp/ws", "ses_a", "new prompt", "new answer", 1);
        let view = state.chat_view("/tmp/ws").unwrap();
        assert_eq!(view.session_id, "ses_a");
        assert_eq!(view.user_prompt, "new prompt");
        assert_eq!(view.response, "new answer");
        assert_eq!(view.attachments, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_session_reuses_only_untouched_draft_tab() {
        let dir = temp_state_dir("tabs_draft_reuse");
        let state = TaskState::new(String::new(), dir.clone());
        let draft_id = state.tabs_view("/tmp/ws").active_tab.clone();
        // The active draft has an error, so it is no longer untouched.
        state.chat_start_exchange("/tmp/ws", 1, "", 0);
        state.chat_update_outcome("/tmp/ws", 1, String::new(), false, Some("boom".into()));
        state.chat_open_session_tab("/tmp/ws", "ses_a", "A", "pa", "ra", 0);
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 2);
        assert_eq!(view.tabs[0].id, draft_id);
        assert!(view.tabs[0].draft);
        assert_eq!(view.tabs[1].session_id, "ses_a");

        // An untouched inactive draft tab is still reused for a new session.
        state.chat_open_session_tab("/tmp/ws", "ses_b", "B", "pb", "rb", 0);
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 2);
        assert_eq!(view.tabs[0].id, draft_id);
        assert_eq!(view.tabs[0].session_id, "ses_b");
        assert!(!view.tabs[0].draft);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_chat_state_resets_tabs_to_fresh_draft() {
        let dir = temp_state_dir("tabs_clear");
        let state = TaskState::new(String::new(), dir.clone());
        state.chat_open_session_tab("/tmp/ws", "ses_a", "A", "pa", "ra", 0);
        state.chat_start_exchange("/tmp/ws", 1, "Someone asked", 0);
        state.chat_clear("/tmp/ws");
        let view = state.tabs_view("/tmp/ws");
        assert_eq!(view.tabs.len(), 1);
        assert!(view.tabs[0].draft);
        assert_eq!(view.active_tab, view.tabs[0].id);
        assert_eq!(state.chat_session("/tmp/ws"), None);
        assert!(state.chat_view("/tmp/ws").is_none());
        assert_eq!(state.chat_history("/tmp/ws"), vec!["Someone asked"]);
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
        let binary = OpenCodeEngine
            .resolve("", &path_env)
            .expect("opencode binary in PATH")
            .binary;
        let spec = EngineRunSpec {
            prompt: "Say OK and nothing else".to_string(),
            ..EngineRunSpec::default()
        };
        let profile_dir = std::env::temp_dir().join("peeks-profile-smoke");
        ensure_managed_profile(&profile_dir).expect("profile");
        let output = OpenCodeEngine
            .spawn_run(&binary, "/tmp", &path_env, &profile_dir, &spec)
            .expect("spawn opencode")
            .wait_with_output()
            .expect("wait for opencode");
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
        let binary = OpenCodeEngine
            .resolve("", &path_env)
            .expect("opencode binary in PATH")
            .binary;
        let home = home_dir();
        let profile_dir = std::env::temp_dir().join("peeks-profile-smoke");
        ensure_managed_profile(&profile_dir).expect("profile");
        let current = OpenCodeEngine
            .current_model(&binary, &home, &path_env, &profile_dir)
            .expect("current model");
        println!("current model: {current:?}");
        let models = OpenCodeEngine
            .models(&binary, &home, &path_env, &profile_dir)
            .expect("model list");
        println!("models: {}", models.len());
        assert!(!models.is_empty());
    }

    #[test]
    fn background_scheduled_run_persists_only_in_its_own_workspace_chat() {
        let dir = temp_state_dir("background_chat");
        let state = TaskState::new(String::new(), dir.clone());

        // User's visible workspace has its own prompt/answer.
        state.chat_start_exchange("/tmp/ws-active", 1, "active prompt", 0);
        state.chat_update_outcome("/tmp/ws-active", 1, "active answer".into(), false, None);

        // A scheduled run executes against another workspace.
        state.chat_start_exchange("/tmp/ws-task", 2, "scheduled prompt", 0);
        state.chat_update_outcome("/tmp/ws-task", 2, "scheduled answer".into(), false, None);

        let active = state.chat_view("/tmp/ws-active").unwrap();
        assert_eq!(active.user_prompt, "active prompt");
        assert_eq!(active.response, "active answer");

        let task = state.chat_view("/tmp/ws-task").unwrap();
        assert_eq!(task.user_prompt, "scheduled prompt");
        assert_eq!(task.response, "scheduled answer");

        // Both survive a backend restart independently.
        let reloaded = TaskState::new(String::new(), dir.clone());
        assert_eq!(
            reloaded.chat_view("/tmp/ws-active").unwrap().response,
            "active answer"
        );
        assert_eq!(
            reloaded.chat_view("/tmp/ws-task").unwrap().response,
            "scheduled answer"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod permission_tests {
    use super::*;

    fn pending(run_id: u64, request_id: &str) -> PendingPermission {
        PendingPermission {
            request_id: request_id.to_string(),
            session_id: "ses_1".to_string(),
            run_id,
            action: "shell".to_string(),
            resources: vec!["rm -rf build".to_string()],
            message: None,
            target: "rm -rf build".to_string(),
            timestamp: 1,
        }
    }

    fn temp_state(name: &str) -> TaskState {
        let dir = std::env::temp_dir().join(format!(
            "peeks_permission_test_{name}_{}",
            now_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        TaskState::new(String::new(), dir)
    }

    #[test]
    fn permission_target_uses_resources_first() {
        assert_eq!(
            permission_target("shell", &["rm -rf build".to_string()], None, None),
            "rm -rf build"
        );
        assert_eq!(
            permission_target(
                "edit",
                &["/tmp/a.txt".to_string(), "/tmp/b.txt".to_string()],
                None,
                None
            ),
            "/tmp/a.txt, /tmp/b.txt"
        );
    }

    #[test]
    fn permission_target_falls_back_to_metadata_message_and_action() {
        let metadata = json!({ "command": "  ls -la  " });
        assert_eq!(
            permission_target("shell", &[], Some(&metadata), None),
            "ls -la"
        );
        assert_eq!(
            permission_target("shell", &[], Some(&json!({})), Some("нужен доступ к сети")),
            "нужен доступ к сети"
        );
        assert_eq!(permission_target("custom_action", &[], None, None), "custom_action");
    }

    #[test]
    fn permission_target_truncates_long_values() {
        let long = "x".repeat(300);
        let target = permission_target("shell", &[long], None, None);
        assert_eq!(target.chars().count(), 200);
        assert!(target.ends_with('…'));
    }

    #[test]
    fn sse_stream_subscribes_to_permission_events() {
        assert!(SSE_EVENT_TYPES.contains(&"permission.asked"));
        assert!(SSE_EVENT_TYPES.contains(&"permission.replied"));
    }

    #[test]
    fn pending_permission_add_and_reply_once() {
        let state = temp_state("reply_once");
        state.register_permission(pending(7, "per_1"));
        assert!(state.pending_permission().is_some());

        let plan = state.resolve_permission(7, "per_1", "once").unwrap();
        assert_eq!(plan.decision, "once");
        assert_eq!(plan.message, None);
        assert_eq!(plan.pending.request_id, "per_1");
        assert_eq!(plan.pending.session_id, "ses_1");
        assert!(state.pending_permission().is_none());

        // Replaying the same id now fails as stale.
        assert!(state.resolve_permission(7, "per_1", "always").is_err());
    }

    #[test]
    fn pending_permission_reject_carries_denial_message() {
        let state = temp_state("reject");
        state.register_permission(pending(7, "per_2"));

        let plan = state.resolve_permission(7, "per_2", "reject").unwrap();
        assert_eq!(plan.decision, "reject");
        let message = plan.message.expect("denial message");
        assert!(message.contains("отклонил"));
        assert!(message.contains("продолжите"));
        assert!(state.pending_permission().is_none());
    }

    #[test]
    fn pending_permission_rejects_unknown_decision_and_keeps_pending() {
        let state = temp_state("unknown_decision");
        state.register_permission(pending(7, "per_3"));
        assert!(state.resolve_permission(7, "per_3", "maybe").is_err());
        assert!(state.pending_permission().is_some());
    }

    #[test]
    fn pending_permission_mismatch_run_or_request_keeps_pending() {
        let state = temp_state("mismatch");
        state.register_permission(pending(7, "per_4"));

        assert!(state.resolve_permission(8, "per_4", "once").is_err());
        assert!(state.resolve_permission(7, "per_other", "once").is_err());
        assert_eq!(state.pending_permission().unwrap().request_id, "per_4");

        let plan = state.resolve_permission(7, "per_4", "always").unwrap();
        assert_eq!(plan.decision, "always");
        assert!(state.pending_permission().is_none());
    }

    #[test]
    fn cancellation_clears_and_returns_pending_for_rejection() {
        let state = temp_state("cancel");
        state.register_permission(pending(7, "per_5"));

        let cleared = state.clear_pending_permission().expect("pending cleared");
        assert_eq!(cleared.request_id, "per_5");
        assert!(state.pending_permission().is_none());
        // Cancel/spawn rejection clears synchronously even without a live server.
        state.reject_pending_permission(None);
        assert!(state.pending_permission().is_none());
    }

    #[test]
    fn new_run_rejects_only_matching_or_all_pending() {
        let state = temp_state("new_run");
        state.register_permission(pending(7, "per_6"));
        state.reject_pending_permission(Some(8));
        assert!(state.pending_permission().is_some());

        state.reject_pending_permission(Some(7));
        assert!(state.pending_permission().is_none());
    }

    #[test]
    fn engine_replied_event_clears_matching_request_only() {
        let state = temp_state("replied");
        state.register_permission(pending(7, "per_7"));
        assert!(state.clear_pending_if_request("per_other").is_none());
        assert!(state.pending_permission().is_some());
        assert!(state.clear_pending_if_request("per_7").is_some());
        assert!(state.pending_permission().is_none());
    }

    #[test]
    fn multiple_pending_permissions_are_queued_in_order() {
        let state = temp_state("queue");
        state.register_permission(pending(7, "per_a"));
        state.register_permission(pending(7, "per_b"));
        state.register_permission(pending(7, "per_c"));
        assert_eq!(state.pending_permission_count(), 3);
        assert_eq!(state.pending_permission().unwrap().request_id, "per_a");

        // Resolving a later request leaves earlier ones untouched.
        let plan = state.resolve_permission(7, "per_b", "once").unwrap();
        assert_eq!(plan.pending.request_id, "per_b");
        assert_eq!(state.pending_permission_count(), 2);
        assert_eq!(state.pending_permission().unwrap().request_id, "per_a");

        let first = state.clear_pending_permission().expect("first popped");
        assert_eq!(first.request_id, "per_a");
        assert_eq!(state.pending_permission().unwrap().request_id, "per_c");
        assert!(state.clear_pending_permission().is_some());
        assert!(state.pending_permission().is_none());
    }

    #[test]
    fn duplicate_permission_request_id_is_idempotent() {
        let state = temp_state("duplicate");
        state.register_permission(pending(7, "per_dup"));
        state.register_permission(pending(7, "per_dup"));
        assert_eq!(state.pending_permission_count(), 1);
        assert!(state.resolve_permission(7, "per_dup", "once").is_ok());
        assert!(state.pending_permission().is_none());
    }

    #[test]
    fn engine_replied_event_removes_matching_request_in_middle() {
        let state = temp_state("replied_middle");
        state.register_permission(pending(7, "per_1"));
        state.register_permission(pending(7, "per_2"));
        state.register_permission(pending(7, "per_3"));
        assert_eq!(
            state
                .clear_pending_if_request("per_2")
                .unwrap()
                .request_id,
            "per_2"
        );
        assert_eq!(state.pending_permission_count(), 2);
        assert_eq!(state.pending_permission().unwrap().request_id, "per_1");
        assert!(state.clear_pending_if_request("per_2").is_none());
        let remaining = state.clear_pending_permission().unwrap();
        assert_eq!(remaining.request_id, "per_1");
        assert_eq!(state.pending_permission().unwrap().request_id, "per_3");
    }

    #[test]
    fn reject_pending_permission_removes_all_matching_run() {
        let state = temp_state("reject_all");
        state.register_permission(pending(7, "per_1"));
        state.register_permission(pending(8, "per_2"));
        state.register_permission(pending(7, "per_3"));
        state.register_permission(pending(8, "per_4"));

        state.reject_pending_permission(Some(7));
        assert_eq!(state.pending_permission_count(), 2);
        assert_eq!(state.pending_permission().unwrap().request_id, "per_2");

        state.reject_pending_permission(Some(8));
        assert_eq!(state.pending_permission_count(), 0);
        assert!(state.pending_permission().is_none());

        state.register_permission(pending(9, "per_5"));
        state.register_permission(pending(9, "per_6"));
        state.reject_pending_permission(None);
        assert_eq!(state.pending_permission_count(), 0);
    }

    #[test]
    fn restore_permission_reinserts_failed_request_without_duplicates() {
        let state = temp_state("restore");
        state.register_permission(pending(7, "per_1"));
        state.register_permission(pending(7, "per_2"));

        let plan = state.resolve_permission(7, "per_2", "once").unwrap();
        state.restore_permission(plan.pending.clone());
        assert_eq!(state.pending_permission_count(), 2);
        assert_eq!(state.pending_permission().unwrap().request_id, "per_2");

        // Restoring an id that is already queued does not duplicate it.
        state.restore_permission(plan.pending);
        assert_eq!(state.pending_permission_count(), 2);
        assert!(state.resolve_permission(7, "per_2", "once").is_ok());
        assert!(state.resolve_permission(7, "per_1", "once").is_ok());
        assert!(state.pending_permission().is_none());
    }

    #[test]
    fn default_workspace_points_at_peeks_project_when_available() {
        let workspace = default_workspace();
        assert!(Path::new(&workspace).join("engine-version.json").is_file());
        let resolved = resolve_workspace(String::new()).unwrap();
        assert_eq!(resolved, crate::opencode::resolve_directory(&workspace).unwrap());
    }
}
