use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

/// Upper bound on the number of stored scheduled tasks.
pub const MAX_TASKS: usize = 200;

static NEXT_TASK_ID: AtomicU64 = AtomicU64::new(1);

pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn fresh_task_id(now: i64) -> String {
    format!(
        "task_{}_{}",
        now,
        NEXT_TASK_ID.fetch_add(1, Ordering::SeqCst)
    )
}

/// Schedule definition. Tagged so later tickets can add recurring kinds
/// without changing the task document or the IPC shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TaskSchedule {
    Once { run_at: i64 },
}

impl TaskSchedule {
    /// Next occurrence strictly after `now`, or `None` if the schedule has no
    /// future occurrence left.
    pub fn next_run_at(&self, now: i64) -> Option<i64> {
        match self {
            TaskSchedule::Once { run_at } => (*run_at > now).then_some(*run_at),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScheduledTask {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub workspace: String,
    pub schedule: TaskSchedule,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub last_run_at: Option<i64>,
    #[serde(default)]
    pub next_run_at: Option<i64>,
    #[serde(default)]
    pub last_status: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

fn default_enabled() -> bool {
    true
}

fn parse_task(value: &Value) -> Option<ScheduledTask> {
    let object = value.as_object()?;
    let text = |key: &str| -> String {
        object
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let id = text("id");
    let prompt = text("prompt");
    let workspace = text("workspace");
    if id.is_empty() || prompt.is_empty() || workspace.is_empty() {
        return None;
    }
    let schedule: TaskSchedule =
        serde_json::from_value(object.get("schedule")?.clone()).ok()?;
    match &schedule {
        TaskSchedule::Once { run_at } if *run_at <= 0 => return None,
        TaskSchedule::Once { .. } => {}
    }
    let enabled = object
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let created_at = object
        .get("created_at")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let last_run_at = object.get("last_run_at").and_then(Value::as_i64);
    let mut next_run_at = object.get("next_run_at").and_then(Value::as_i64);
    if next_run_at.is_none() && enabled {
        match &schedule {
            TaskSchedule::Once { run_at } => next_run_at = Some(*run_at),
        }
    }
    let last_status = object
        .get("last_status")
        .and_then(Value::as_str)
        .map(str::to_string);
    let last_error = object
        .get("last_error")
        .and_then(Value::as_str)
        .map(str::to_string);
    Some(ScheduledTask {
        id,
        prompt,
        workspace,
        schedule,
        enabled,
        created_at,
        last_run_at,
        next_run_at,
        last_status,
        last_error,
    })
}

#[derive(Debug, Default)]
struct TaskStore {
    path: Option<PathBuf>,
    tasks: Vec<ScheduledTask>,
}

impl TaskStore {
    fn new(data_dir: PathBuf) -> Self {
        let path = data_dir.join("tasks.json");
        let mut store = TaskStore {
            path: Some(path.clone()),
            tasks: Vec::new(),
        };
        if let Ok(text) = fs::read_to_string(&path) {
            store.load_from_text(&text);
        }
        store
    }

    fn load_from_text(&mut self, text: &str) {
        let Ok(value) = serde_json::from_str::<Value>(text) else {
            return;
        };
        let list = match &value {
            Value::Array(items) => Some(items),
            Value::Object(object) => object.get("tasks").and_then(Value::as_array),
            _ => None,
        };
        let Some(items) = list else { return };
        let mut tasks: Vec<ScheduledTask> = Vec::new();
        for item in items {
            let Some(task) = parse_task(item) else {
                continue;
            };
            if tasks.iter().any(|existing| existing.id == task.id) {
                continue;
            }
            if tasks.len() >= MAX_TASKS {
                break;
            }
            tasks.push(task);
        }
        self.tasks = tasks;
    }

    fn save(&self) {
        let Some(path) = &self.path else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let document = serde_json::json!({
            "version": 1,
            "tasks": self.tasks,
        });
        let Ok(json) = serde_json::to_string_pretty(&document) else {
            return;
        };
        let tmp = path.with_extension("json.tmp");
        if fs::write(&tmp, json).is_ok() {
            let _ = fs::rename(&tmp, path);
        }
    }

    fn create(
        &mut self,
        prompt: String,
        workspace: String,
        schedule: TaskSchedule,
        now: i64,
    ) -> Result<ScheduledTask, String> {
        let prompt = prompt.trim().to_string();
        if prompt.is_empty() {
            return Err("task_prompt_empty".to_string());
        }
        let workspace = workspace.trim().to_string();
        if workspace.is_empty() {
            return Err("task_workspace_unavailable".to_string());
        }
        let next_run_at = schedule
            .next_run_at(now)
            .ok_or_else(|| "task_schedule_past".to_string())?;
        if self.tasks.len() >= MAX_TASKS {
            return Err("task_limit_reached".to_string());
        }
        let task = ScheduledTask {
            id: fresh_task_id(now),
            prompt,
            workspace,
            schedule,
            enabled: true,
            created_at: now,
            last_run_at: None,
            next_run_at: Some(next_run_at),
            last_status: None,
            last_error: None,
        };
        self.tasks.push(task.clone());
        self.save();
        Ok(task)
    }

    fn list(&self) -> Vec<ScheduledTask> {
        let mut tasks = self.tasks.clone();
        tasks.sort_by(|a, b| match (a.next_run_at, b.next_run_at) {
            (Some(left), Some(right)) => left.cmp(&right),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a.created_at.cmp(&b.created_at),
        });
        tasks
    }

    fn claim_due(&mut self, now: i64) -> Option<ScheduledTask> {
        let index = self
            .tasks
            .iter()
            .enumerate()
            .filter(|(_, task)| task.enabled)
            .filter_map(|(index, task)| {
                task.next_run_at
                    .filter(|at| *at <= now)
                    .map(|at| (index, at))
            })
            .min_by(|(a_index, a_at), (b_index, b_at)| {
                a_at
                    .cmp(b_at)
                    .then_with(|| self.tasks[*a_index].created_at.cmp(&self.tasks[*b_index].created_at))
            })
            .map(|(index, _)| index)?;
        let task = &mut self.tasks[index];
        match task.schedule {
            TaskSchedule::Once { .. } => {
                // Claiming a one-time task disables it so the same occurrence
                // can never be claimed twice, including after a restart.
                task.enabled = false;
                task.next_run_at = None;
            }
        }
        task.last_status = Some("running".to_string());
        let claimed = task.clone();
        self.save();
        Some(claimed)
    }

    fn complete(
        &mut self,
        id: &str,
        success: bool,
        error: Option<String>,
        now: i64,
    ) -> Option<ScheduledTask> {
        let task = self.tasks.iter_mut().find(|task| task.id == id)?;
        task.last_run_at = Some(now);
        task.last_status = Some(if success { "completed" } else { "failed" }.to_string());
        task.last_error = if success { None } else { error };
        match task.schedule {
            TaskSchedule::Once { .. } => {
                task.enabled = false;
                task.next_run_at = None;
            }
        }
        let view = task.clone();
        self.save();
        Some(view)
    }

    /// `(due tasks as (id, next_run_at), earliest future next_run_at)`.
    fn due_and_earliest(&self, now: i64) -> (Vec<(String, i64)>, Option<i64>) {
        let mut due = Vec::new();
        let mut earliest_future: Option<i64> = None;
        for task in &self.tasks {
            if !task.enabled {
                continue;
            }
            let Some(at) = task.next_run_at else {
                continue;
            };
            if at <= now {
                due.push((task.id.clone(), at));
            } else {
                earliest_future = Some(match earliest_future {
                    Some(current) => current.min(at),
                    None => at,
                });
            }
        }
        due.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        (due, earliest_future)
    }
}

/// Owns the task store and the single scheduler worker thread.
pub struct TaskManager {
    store: Arc<Mutex<TaskStore>>,
    wake: Arc<(Mutex<u64>, Condvar)>,
    shutdown: Arc<AtomicBool>,
    worker: Mutex<Option<thread::JoinHandle<()>>>,
}

impl TaskManager {
    pub fn new(app: AppHandle, data_dir: PathBuf) -> Self {
        let store = Arc::new(Mutex::new(TaskStore::new(data_dir)));
        let wake = Arc::new((Mutex::new(0u64), Condvar::new()));
        let shutdown = Arc::new(AtomicBool::new(false));
        let worker_store = Arc::clone(&store);
        let worker_wake = Arc::clone(&wake);
        let worker_shutdown = Arc::clone(&shutdown);
        let handle = thread::Builder::new()
            .name("snapcode-scheduler".to_string())
            .spawn(move || {
                scheduler_loop(app, worker_store, worker_wake, worker_shutdown);
            })
            .ok();
        TaskManager {
            store,
            wake,
            shutdown,
            worker: Mutex::new(handle),
        }
    }

    fn notify(&self) {
        let (lock, condvar) = &*self.wake;
        let mut generation = lock.lock().unwrap();
        *generation = generation.wrapping_add(1);
        condvar.notify_all();
    }

    fn with_store<F, R>(&self, mutate: F) -> R
    where
        F: FnOnce(&mut TaskStore) -> R,
    {
        let result = {
            let mut store = self.store.lock().unwrap();
            mutate(&mut store)
        };
        self.notify();
        result
    }

    pub fn create(
        &self,
        prompt: String,
        workspace: String,
        schedule: TaskSchedule,
        now: i64,
    ) -> Result<ScheduledTask, String> {
        self.with_store(|store| store.create(prompt, workspace, schedule, now))
    }

    pub fn list(&self) -> Vec<ScheduledTask> {
        self.store.lock().unwrap().list()
    }

    pub fn claim_due(&self, now: i64) -> Option<ScheduledTask> {
        self.with_store(|store| store.claim_due(now))
    }

    pub fn complete(
        &self,
        id: &str,
        success: bool,
        error: Option<String>,
        now: i64,
    ) -> Option<ScheduledTask> {
        self.with_store(|store| store.complete(id, success, error, now))
    }

    pub fn shutdown(&self) {
        if self.shutdown.swap(true, Ordering::SeqCst) {
            return;
        }
        self.notify();
        let handle = self.worker.lock().unwrap().take();
        if let Some(handle) = handle {
            let _ = handle.join();
        }
    }
}

impl Drop for TaskManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn scheduler_loop(
    app: AppHandle,
    store: Arc<Mutex<TaskStore>>,
    wake: Arc<(Mutex<u64>, Condvar)>,
    shutdown: Arc<AtomicBool>,
) {
    let mut notified: HashMap<String, i64> = HashMap::new();
    loop {
        if shutdown.load(Ordering::SeqCst) {
            break;
        }
        let generation = { *wake.0.lock().unwrap() };
        let now = now_millis();
        let (due, earliest_future) = { store.lock().unwrap().due_and_earliest(now) };

        let due_map: HashMap<String, i64> = due.iter().cloned().collect();
        notified.retain(|id, at| due_map.get(id) == Some(at));

        let newly_due: Vec<String> = due
            .iter()
            .filter(|(id, _)| !notified.contains_key(id))
            .map(|(id, _)| id.clone())
            .collect();
        if !newly_due.is_empty() {
            for (id, at) in &due {
                notified.insert(id.clone(), *at);
            }
            let payload = serde_json::json!({
                "task_ids": newly_due,
                "due_at": now,
            });
            let _ = app.emit("task-due", payload);
        }

        let (lock, condvar) = &*wake;
        let generation_now = lock.lock().unwrap();
        if shutdown.load(Ordering::SeqCst) {
            break;
        }
        if *generation_now == generation {
            if due.is_empty() {
                if let Some(at) = earliest_future {
                    let remaining = at.saturating_sub(now_millis()).max(0) as u64;
                    drop(
                        condvar
                            .wait_timeout(generation_now, Duration::from_millis(remaining))
                            .unwrap(),
                    );
                } else {
                    drop(condvar.wait(generation_now).unwrap());
                }
            } else {
                // Due tasks were already announced and nothing changed yet;
                // sleep until a mutation (claim/create/complete) or shutdown.
                drop(condvar.wait(generation_now).unwrap());
            }
        }
    }
}

#[tauri::command]
pub fn create_task(
    state: State<'_, TaskManager>,
    prompt: String,
    workspace: String,
    schedule: TaskSchedule,
) -> Result<ScheduledTask, String> {
    let workspace = crate::opencode::resolve_directory(&workspace)
        .map_err(|_| "task_workspace_unavailable".to_string())?;
    state.create(prompt, workspace, schedule, now_millis())
}

#[tauri::command]
pub fn list_tasks(state: State<'_, TaskManager>) -> Vec<ScheduledTask> {
    state.list()
}

#[tauri::command]
pub fn claim_due_task(state: State<'_, TaskManager>) -> Option<ScheduledTask> {
    state.claim_due(now_millis())
}

#[tauri::command]
pub fn complete_task_run(
    state: State<'_, TaskManager>,
    task_id: String,
    success: bool,
    error: Option<String>,
) -> Option<ScheduledTask> {
    state.complete(&task_id, success, error, now_millis())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("snapcode_tasks_{name}_{}", now_millis()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn once(run_at: i64) -> TaskSchedule {
        TaskSchedule::Once { run_at }
    }

    #[test]
    fn once_schedule_next_run_is_future_only() {
        let schedule = once(5_000);
        assert_eq!(schedule.next_run_at(4_999), Some(5_000));
        assert_eq!(schedule.next_run_at(5_000), None);
        assert_eq!(schedule.next_run_at(5_001), None);
    }

    #[test]
    fn store_round_trips_and_writes_atomically() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("tasks.json");
        let mut store = TaskStore::new(dir.clone());
        let task = store
            .create("  check mail  ".into(), "/tmp/ws".into(), once(10_000), 1_000)
            .unwrap();
        assert_eq!(task.prompt, "check mail");
        assert_eq!(task.workspace, "/tmp/ws");
        assert_eq!(task.next_run_at, Some(10_000));
        assert!(task.enabled);
        assert_eq!(task.created_at, 1_000);
        assert!(path.exists());
        assert!(!dir.join("tasks.json.tmp").exists());

        let reloaded = TaskStore::new(dir.clone());
        assert_eq!(reloaded.list(), vec![task]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_rejects_past_empty_and_invalid_input() {
        let dir = temp_dir("validate");
        let mut store = TaskStore::new(dir.clone());
        assert_eq!(
            store
                .create("".into(), "/tmp/ws".into(), once(10_000), 1_000)
                .unwrap_err(),
            "task_prompt_empty"
        );
        assert_eq!(
            store
                .create("hi".into(), "/tmp/ws".into(), once(1_000), 1_000)
                .unwrap_err(),
            "task_schedule_past"
        );
        assert_eq!(
            store
                .create("hi".into(), "".into(), once(10_000), 1_000)
                .unwrap_err(),
            "task_workspace_unavailable"
        );
        assert!(store.list().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_or_malformed_store_falls_back_to_valid_tasks() {
        let dir = temp_dir("corrupt");
        let path = dir.join("tasks.json");
        std::fs::write(&path, "{not json").unwrap();
        let empty = TaskStore::new(dir.clone());
        assert!(empty.list().is_empty());

        let mixed = serde_json::json!({
            "version": 1,
            "tasks": [
                {
                    "id": "task_ok",
                    "prompt": "Valid",
                    "workspace": "/tmp/ws",
                    "schedule": { "kind": "once", "run_at": 50_000 },
                    "enabled": true,
                    "created_at": 1_000,
                    "next_run_at": 50_000
                },
                { "id": "missing-prompt", "workspace": "/tmp/ws" },
                {
                    "id": "bad-schedule",
                    "prompt": "Bad",
                    "workspace": "/tmp/ws",
                    "schedule": { "kind": "once", "run_at": 0 }
                },
                "nonsense"
            ]
        });
        std::fs::write(&path, mixed.to_string()).unwrap();
        let store = TaskStore::new(dir.clone());
        let tasks = store.list();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, "task_ok");
        assert_eq!(tasks[0].prompt, "Valid");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn store_caps_the_number_of_tasks() {
        let dir = temp_dir("cap");
        let mut store = TaskStore::new(dir.clone());
        for index in 0..MAX_TASKS {
            store
                .create(
                    format!("prompt {index}"),
                    "/tmp/ws".into(),
                    once(100_000 + index as i64),
                    1_000,
                )
                .unwrap();
        }
        let error = store
            .create("overflow".into(), "/tmp/ws".into(), once(200_000), 1_000)
            .unwrap_err();
        assert_eq!(error, "task_limit_reached");
        assert_eq!(store.list().len(), MAX_TASKS);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn due_task_is_claimed_exactly_once_and_survives_restart() {
        let dir = temp_dir("claim");
        let mut store = TaskStore::new(dir.clone());
        let task = store
            .create("run me".into(), "/tmp/ws".into(), once(5_000), 1_000)
            .unwrap();
        assert!(store.claim_due(4_999).is_none());

        let claimed = store.claim_due(5_000).expect("task is due");
        assert_eq!(claimed.id, task.id);
        assert!(!claimed.enabled);
        assert_eq!(claimed.next_run_at, None);
        assert_eq!(claimed.last_status.as_deref(), Some("running"));
        assert!(store.claim_due(5_000).is_none());
        assert!(store.claim_due(9_000).is_none());

        // A restart must not run the one-time task again.
        let mut reloaded = TaskStore::new(dir.clone());
        let tasks = reloaded.list();
        assert_eq!(tasks.len(), 1);
        assert!(!tasks[0].enabled);
        assert_eq!(tasks[0].next_run_at, None);
        assert!(reloaded.claim_due(9_000).is_none());

        let completed = reloaded
            .complete(&task.id, true, None, 7_000)
            .expect("task exists");
        assert_eq!(completed.last_run_at, Some(7_000));
        assert_eq!(completed.last_status.as_deref(), Some("completed"));
        assert_eq!(completed.last_error, None);

        let again = TaskStore::new(dir.clone());
        let stored = again.list();
        assert_eq!(stored[0].last_status.as_deref(), Some("completed"));
        assert_eq!(stored[0].last_run_at, Some(7_000));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn claims_earliest_due_task_and_skips_disabled_ones() {
        let dir = temp_dir("earliest");
        let mut store = TaskStore::new(dir.clone());
        let later = store
            .create("later".into(), "/tmp/ws".into(), once(8_000), 1_000)
            .unwrap();
        let earlier = store
            .create("earlier".into(), "/tmp/ws".into(), once(6_000), 1_000)
            .unwrap();
        let disabled = store
            .create("disabled".into(), "/tmp/ws".into(), once(5_500), 1_000)
            .unwrap();
        store
            .tasks
            .iter_mut()
            .find(|task| task.id == disabled.id)
            .unwrap()
            .enabled = false;
        store.save();

        assert_eq!(store.claim_due(7_000).unwrap().id, earlier.id);
        assert_eq!(store.claim_due(7_000), None);
        assert_eq!(store.claim_due(8_000).unwrap().id, later.id);
        let (due, earliest) = store.due_and_earliest(8_000);
        assert!(due.is_empty());
        assert_eq!(earliest, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_run_is_recorded_without_rescheduling_once_task() {
        let dir = temp_dir("failed");
        let mut store = TaskStore::new(dir.clone());
        let task = store
            .create("boom".into(), "/tmp/ws".into(), once(5_000), 1_000)
            .unwrap();
        store.claim_due(5_000).unwrap();
        let failed = store
            .complete(&task.id, false, Some("boom".into()), 6_000)
            .unwrap();
        assert_eq!(failed.last_status.as_deref(), Some("failed"));
        assert_eq!(failed.last_error.as_deref(), Some("boom"));
        assert!(!failed.enabled);
        assert_eq!(failed.next_run_at, None);
        assert!(store.claim_due(10_000).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn due_and_earliest_splits_due_tasks_from_future_tasks() {
        let dir = temp_dir("due");
        let mut store = TaskStore::new(dir.clone());
        store
            .create("a".into(), "/tmp/ws".into(), once(10_000), 1_000)
            .unwrap();
        store
            .create("b".into(), "/tmp/ws".into(), once(20_000), 1_000)
            .unwrap();
        let (due, earliest) = store.due_and_earliest(5_000);
        assert!(due.is_empty());
        assert_eq!(earliest, Some(10_000));
        let (due, earliest) = store.due_and_earliest(15_000);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].1, 10_000);
        assert_eq!(earliest, Some(20_000));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
