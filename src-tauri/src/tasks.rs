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

/// Emits the lightweight `task-due` notification to the frontend.
type DueCallback = Box<dyn Fn(serde_json::Value) + Send>;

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
    Once {
        run_at: i64,
    },
    Interval {
        minutes: u32,
        anchor: i64,
    },
    Daily {
        hour: u8,
        minute: u8,
    },
    /// `days` uses ISO weekday numbers: 1 = Monday … 7 = Sunday.
    Weekdays {
        days: Vec<u8>,
        hour: u8,
        minute: u8,
    },
}

impl TaskSchedule {
    pub fn is_valid(&self) -> bool {
        match self {
            TaskSchedule::Once { run_at } => *run_at > 0,
            TaskSchedule::Interval { minutes, anchor } => *minutes > 0 && *anchor > 0,
            TaskSchedule::Daily { hour, minute } => *hour < 24 && *minute < 60,
            TaskSchedule::Weekdays {
                days,
                hour,
                minute,
            } => {
                *hour < 24
                    && *minute < 60
                    && !days.is_empty()
                    && days.iter().all(|day| (1..=7).contains(day))
            }
        }
    }

    /// Next occurrence strictly after `now`, or `None` if the schedule has no
    /// future occurrence left.
    pub fn next_run_at(&self, now: i64) -> Option<i64> {
        match self {
            TaskSchedule::Once { run_at } => (*run_at > now).then_some(*run_at),
            TaskSchedule::Interval { minutes, anchor } => {
                if *minutes == 0 {
                    return None;
                }
                Some(next_interval_after(*anchor, i64::from(*minutes) * 60_000, now))
            }
            TaskSchedule::Daily { hour, minute } => next_daily_after(now, *hour, *minute),
            TaskSchedule::Weekdays {
                days,
                hour,
                minute,
            } => {
                if days.is_empty() || days.iter().any(|day| !(1..=7).contains(day)) {
                    return None;
                }
                next_weekdays_after(now, days, *hour, *minute)
            }
        }
    }
}

/// First anchored interval slot strictly after `now`. Advancing from the anchor
/// rather than from the actual completion time keeps long runs from drifting.
fn next_interval_after(anchor: i64, step_ms: i64, now: i64) -> i64 {
    if now < anchor {
        return anchor;
    }
    let step = i128::from(step_ms.max(1));
    let elapsed = i128::from(now) - i128::from(anchor);
    let slots = elapsed / step + 1;
    let next = i128::from(anchor) + slots * step;
    i64::try_from(next).unwrap_or(i64::MAX)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LocalCivil {
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
}

fn local_civil_from_ms(ms: i64) -> Option<LocalCivil> {
    let seconds = ms.div_euclid(1000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let ok = unsafe { !libc::localtime_r(&seconds, &mut tm).is_null() };
    if !ok {
        return None;
    }
    Some(LocalCivil {
        year: tm.tm_year + 1900,
        month: (tm.tm_mon + 1) as u32,
        day: tm.tm_mday as u32,
        hour: tm.tm_hour as u32,
        minute: tm.tm_min as u32,
    })
}

/// Resolve a local wall-clock date/time to a timestamp. `mktime` with
/// `tm_isdst = -1` follows the system timezone and DST rules, keeping daily
/// and weekday wall-clock times stable across DST transitions.
fn local_ms_from_civil(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> Option<i64> {
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    tm.tm_year = year - 1900;
    tm.tm_mon = month as i32 - 1;
    tm.tm_mday = day as i32;
    tm.tm_hour = hour as i32;
    tm.tm_min = minute as i32;
    tm.tm_sec = 0;
    tm.tm_isdst = -1;
    let seconds = unsafe { libc::mktime(&mut tm) };
    if seconds == -1 {
        return None;
    }
    Some((seconds as i64) * 1000)
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's
/// algorithm). Kept pure so wall-clock date stepping is testable.
fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let year = i64::from(year) - if month <= 2 { 1 } else { 0 };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let mp = (i64::from(month) + 9) % 12;
    let doy = (153 * mp + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> (i32, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = year + if month <= 2 { 1 } else { 0 };
    (year as i32, month as u32, day as u32)
}

/// ISO weekday for days since 1970-01-01: 1 = Monday … 7 = Sunday.
fn iso_weekday(days: i64) -> u8 {
    ((days + 3).rem_euclid(7) + 1) as u8
}

fn next_daily_after(now: i64, hour: u8, minute: u8) -> Option<i64> {
    if hour >= 24 || minute >= 60 {
        return None;
    }
    let local = local_civil_from_ms(now)?;
    let base = days_from_civil(local.year, local.month, local.day);
    for offset in 0..=2 {
        let (year, month, day) = civil_from_days(base + offset);
        if let Some(candidate) =
            local_ms_from_civil(year, month, day, u32::from(hour), u32::from(minute))
        {
            if candidate > now {
                return Some(candidate);
            }
        }
    }
    None
}

fn next_weekdays_after(now: i64, days: &[u8], hour: u8, minute: u8) -> Option<i64> {
    if hour >= 24 || minute >= 60 {
        return None;
    }
    let local = local_civil_from_ms(now)?;
    let base = days_from_civil(local.year, local.month, local.day);
    for offset in 0..=8 {
        let date = base + offset;
        if !days.contains(&iso_weekday(date)) {
            continue;
        }
        let (year, month, day) = civil_from_days(date);
        if let Some(candidate) =
            local_ms_from_civil(year, month, day, u32::from(hour), u32::from(minute))
        {
            if candidate > now {
                return Some(candidate);
            }
        }
    }
    None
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
    if !schedule.is_valid() {
        return None;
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
        next_run_at = match &schedule {
            TaskSchedule::Once { run_at } => Some(*run_at),
            _ => schedule.next_run_at(now_millis()),
        };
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
        if !schedule.is_valid() {
            return Err("task_schedule_invalid".to_string());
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

    fn update(
        &mut self,
        id: &str,
        prompt: String,
        schedule: TaskSchedule,
        now: i64,
    ) -> Result<ScheduledTask, String> {
        let prompt = prompt.trim().to_string();
        if prompt.is_empty() {
            return Err("task_prompt_empty".to_string());
        }
        if !schedule.is_valid() {
            return Err("task_schedule_invalid".to_string());
        }
        let next_run_at = schedule
            .next_run_at(now)
            .ok_or_else(|| "task_schedule_past".to_string())?;
        let task = self
            .tasks
            .iter_mut()
            .find(|task| task.id == id)
            .ok_or_else(|| "task_not_found".to_string())?;
        let was_enabled = task.enabled;
        // A completed one-time task is disabled with no next run; editing it
        // reschedules and re-enables it. A paused recurring task stays paused.
        let completed_once =
            matches!(task.schedule, TaskSchedule::Once { .. }) && task.next_run_at.is_none();
        task.prompt = prompt;
        task.schedule = schedule;
        task.enabled = was_enabled || completed_once;
        task.next_run_at = Some(next_run_at);
        let view = task.clone();
        self.save();
        Ok(view)
    }

    /// Pause or resume a task. Pausing keeps the schedule definition and next
    /// run timestamp untouched so the UI can still show them; the scheduler
    /// skips disabled tasks. Resuming recalculates the next future occurrence
    /// from `now`.
    fn set_enabled(
        &mut self,
        id: &str,
        enabled: bool,
        now: i64,
    ) -> Result<ScheduledTask, String> {
        let task = self
            .tasks
            .iter_mut()
            .find(|task| task.id == id)
            .ok_or_else(|| "task_not_found".to_string())?;
        if enabled {
            let next_run_at = task
                .schedule
                .next_run_at(now)
                .ok_or_else(|| "task_schedule_past".to_string())?;
            task.enabled = true;
            task.next_run_at = Some(next_run_at);
        } else {
            task.enabled = false;
        }
        let view = task.clone();
        self.save();
        Ok(view)
    }

    fn delete(&mut self, id: &str) -> Result<(), String> {
        let before = self.tasks.len();
        self.tasks.retain(|task| task.id != id);
        if self.tasks.len() == before {
            return Err("task_not_found".to_string());
        }
        self.save();
        Ok(())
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
            _ => {
                // Recurring tasks advance to the first future slot, coalescing
                // any missed occurrences into this single immediate run.
                task.next_run_at = task.schedule.next_run_at(now);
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
            _ => {
                // Recurring tasks keep their already-advanced future slot,
                // whether the run succeeded or failed.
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

/// Wakes the condition variable on macOS sleep/wake and wall-clock changes so
/// the scheduler recalculates deadlines immediately without periodic wakeups.
#[cfg(target_os = "macos")]
fn observe_system_wakeups(wake: Arc<(Mutex<u64>, Condvar)>) {
    use block2::RcBlock;
    use objc2_app_kit::{NSWorkspace, NSWorkspaceDidWakeNotification};
    use objc2_foundation::{
        NSNotification, NSNotificationCenter, NSSystemClockDidChangeNotification,
    };
    use std::ptr::NonNull;

    let make_block = |wake: Arc<(Mutex<u64>, Condvar)>| {
        let block: RcBlock<dyn Fn(NonNull<NSNotification>)> =
            RcBlock::new(move |_note: NonNull<NSNotification>| {
                let (lock, condvar) = &*wake;
                let mut generation = lock.lock().unwrap();
                *generation = generation.wrapping_add(1);
                condvar.notify_all();
            });
        block
    };

    let workspace = NSWorkspace::sharedWorkspace();
    let workspace_center = workspace.notificationCenter();
    let wake_block = make_block(Arc::clone(&wake));
    let _wake_observer = unsafe {
        workspace_center.addObserverForName_object_queue_usingBlock(
            Some(NSWorkspaceDidWakeNotification),
            None,
            None,
            &wake_block,
        )
    };

    let clock_block = make_block(Arc::clone(&wake));
    let default_center = NSNotificationCenter::defaultCenter();
    let _clock_observer = unsafe {
        default_center.addObserverForName_object_queue_usingBlock(
            Some(NSSystemClockDidChangeNotification),
            None,
            None,
            &clock_block,
        )
    };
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
        let emitter: DueCallback = Box::new(move |payload| {
            let _ = app.emit("task-due", payload);
        });
        let manager = Self::new_with_emitter(data_dir, emitter);
        #[cfg(target_os = "macos")]
        observe_system_wakeups(Arc::clone(&manager.wake));
        manager
    }

    fn new_with_emitter(data_dir: PathBuf, emitter: DueCallback) -> Self {
        let store = Arc::new(Mutex::new(TaskStore::new(data_dir)));
        let wake = Arc::new((Mutex::new(0u64), Condvar::new()));
        let shutdown = Arc::new(AtomicBool::new(false));
        let worker_store = Arc::clone(&store);
        let worker_wake = Arc::clone(&wake);
        let worker_shutdown = Arc::clone(&shutdown);
        let handle = thread::Builder::new()
            .name("snapcode-scheduler".to_string())
            .spawn(move || {
                scheduler_loop(emitter, worker_store, worker_wake, worker_shutdown);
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

    pub fn update(
        &self,
        id: &str,
        prompt: String,
        schedule: TaskSchedule,
        now: i64,
    ) -> Result<ScheduledTask, String> {
        self.with_store(|store| store.update(id, prompt, schedule, now))
    }

    pub fn set_enabled(
        &self,
        id: &str,
        enabled: bool,
        now: i64,
    ) -> Result<ScheduledTask, String> {
        self.with_store(|store| store.set_enabled(id, enabled, now))
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        self.with_store(|store| store.delete(id))
    }

    pub fn claim_due(&self, now: i64) -> Option<ScheduledTask> {
        self.with_store(|store| store.claim_due(now))
    }

    /// Refuse to claim while another OpenCode run owns the single run slot.
    /// The due task stays untouched and will be claimed after the run finishes.
    pub fn claim_due_if_idle(&self, busy: bool, now: i64) -> Option<ScheduledTask> {
        if busy {
            return None;
        }
        self.claim_due(now)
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SchedulerWait {
    /// Due work was already announced; wait for a mutation/claim or shutdown.
    UntilMutation,
    /// Wait up to this bound or until a mutation wakes the worker.
    Sleep(Duration),
    /// No pending tasks at all; wait indefinitely for a mutation/shutdown.
    Idle,
}

fn scheduler_wait(has_due: bool, earliest_future: Option<i64>, now: i64) -> SchedulerWait {
    if has_due {
        return SchedulerWait::UntilMutation;
    }
    match earliest_future {
        Some(at) => SchedulerWait::Sleep(Duration::from_millis(
            at.saturating_sub(now).max(0) as u64,
        )),
        None => SchedulerWait::Idle,
    }
}

/// Pure scheduler tick: computes which due tasks still need a notification and
/// how long the worker should sleep. Kept separate from threads and AppHandle
/// so catch-up/dedup/clock-change behaviour is unit-testable.
struct SchedulerCore {
    notified: HashMap<String, i64>,
}

impl SchedulerCore {
    fn new() -> Self {
        SchedulerCore {
            notified: HashMap::new(),
        }
    }

    fn tick(&mut self, store: &TaskStore, now: i64) -> (Option<Vec<String>>, SchedulerWait) {
        let (due, earliest_future) = store.due_and_earliest(now);
        let due_map: HashMap<String, i64> = due.iter().cloned().collect();
        self.notified
            .retain(|id, at| due_map.get(id) == Some(at));
        let newly_due: Vec<String> = due
            .iter()
            .filter(|(id, _)| !self.notified.contains_key(id))
            .map(|(id, _)| id.clone())
            .collect();
        if !newly_due.is_empty() {
            for (id, at) in &due {
                self.notified.insert(id.clone(), *at);
            }
        }
        let wait = scheduler_wait(!due.is_empty(), earliest_future, now);
        (
            if newly_due.is_empty() {
                None
            } else {
                Some(newly_due)
            },
            wait,
        )
    }
}

fn scheduler_loop(
    emit_due: DueCallback,
    store: Arc<Mutex<TaskStore>>,
    wake: Arc<(Mutex<u64>, Condvar)>,
    shutdown: Arc<AtomicBool>,
) {
    let mut core = SchedulerCore::new();
    loop {
        if shutdown.load(Ordering::SeqCst) {
            break;
        }
        let generation = { *wake.0.lock().unwrap() };
        let now = now_millis();
        let (newly_due, wait) = {
            let store = store.lock().unwrap();
            core.tick(&store, now)
        };
        if let Some(ids) = newly_due {
            let payload = serde_json::json!({
                "task_ids": ids,
                "due_at": now,
            });
            emit_due(payload);
        }

        let (lock, condvar) = &*wake;
        let generation_now = lock.lock().unwrap();
        if shutdown.load(Ordering::SeqCst) {
            break;
        }
        if *generation_now == generation {
            match wait {
                SchedulerWait::UntilMutation => {
                    drop(condvar.wait(generation_now).unwrap());
                }
                SchedulerWait::Sleep(duration) => {
                    drop(condvar.wait_timeout(generation_now, duration).unwrap());
                }
                SchedulerWait::Idle => {
                    drop(condvar.wait(generation_now).unwrap());
                }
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
pub fn update_task(
    state: State<'_, TaskManager>,
    task_id: String,
    prompt: String,
    schedule: TaskSchedule,
) -> Result<ScheduledTask, String> {
    state.update(&task_id, prompt, schedule, now_millis())
}

#[tauri::command]
pub fn set_task_enabled(
    state: State<'_, TaskManager>,
    task_id: String,
    enabled: bool,
) -> Result<ScheduledTask, String> {
    state.set_enabled(&task_id, enabled, now_millis())
}

#[tauri::command]
pub fn delete_task(state: State<'_, TaskManager>, task_id: String) -> Result<(), String> {
    state.delete(&task_id)
}

#[tauri::command]
pub fn claim_due_task(
    state: State<'_, TaskManager>,
    task_state: State<'_, crate::opencode::TaskState>,
) -> Option<ScheduledTask> {
    state.claim_due_if_idle(task_state.is_running(), now_millis())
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

#[tauri::command]
pub fn notify_task_result(
    app: AppHandle,
    success: bool,
    prompt: String,
    detail: Option<String>,
) {
    crate::opencode::send_task_notification(&app, success, Some(&prompt), detail.as_deref());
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

    fn interval(minutes: u32, anchor: i64) -> TaskSchedule {
        TaskSchedule::Interval { minutes, anchor }
    }

    fn daily(hour: u8, minute: u8) -> TaskSchedule {
        TaskSchedule::Daily { hour, minute }
    }

    fn weekdays(days: &[u8], hour: u8, minute: u8) -> TaskSchedule {
        TaskSchedule::Weekdays {
            days: days.to_vec(),
            hour,
            minute,
        }
    }

    /// US Eastern with explicit DST rules, independent of system tzdata files:
    /// DST starts second Sunday in March and ends first Sunday in November.
    const TEST_TZ: &str = "EST5EDT,M3.2.0,M11.1.0";

    static TZ_LOCK: Mutex<()> = Mutex::new(());

    fn with_tz<F, R>(f: F) -> R
    where
        F: FnOnce() -> R,
    {
        let _guard = TZ_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let previous = std::env::var("TZ").ok();
        std::env::set_var("TZ", TEST_TZ);
        unsafe {
            libc::tzset();
        }
        let result = f();
        match previous {
            Some(value) => std::env::set_var("TZ", value),
            None => std::env::remove_var("TZ"),
        }
        unsafe {
            libc::tzset();
        }
        result
    }

    /// UTC timestamp for a civil date/time.
    fn utc_ms(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
        days_from_civil(year, month, day) * 86_400_000
            + (i64::from(hour) * 60 + i64::from(minute)) * 60_000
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

    #[test]
    fn interval_next_run_derives_from_anchor_without_drift() {
        let anchor = utc_ms(2026, 1, 1, 9, 0);
        let step = 15 * 60_000;
        let schedule = interval(15, anchor);
        assert_eq!(schedule.next_run_at(anchor - 1), Some(anchor));
        assert_eq!(schedule.next_run_at(anchor), Some(anchor + step));
        assert_eq!(schedule.next_run_at(anchor + step - 1), Some(anchor + step));
        // At an exact slot, skip to the next anchored slot.
        assert_eq!(
            schedule.next_run_at(anchor + step),
            Some(anchor + 2 * step)
        );
        // A late/overdue check still aligns to the anchor grid, not to `now`.
        assert_eq!(
            schedule.next_run_at(anchor + 50 * 60_000),
            Some(anchor + 60 * 60_000)
        );
    }

    #[test]
    fn invalid_recurring_schedules_are_rejected() {
        let dir = temp_dir("invalid_recurring");
        let mut store = TaskStore::new(dir.clone());
        assert_eq!(
            store
                .create("hi".into(), "/tmp/ws".into(), interval(0, 1_000), 1_000)
                .unwrap_err(),
            "task_schedule_invalid"
        );
        assert_eq!(
            store
                .create("hi".into(), "/tmp/ws".into(), daily(24, 0), 1_000)
                .unwrap_err(),
            "task_schedule_invalid"
        );
        assert_eq!(
            store
                .create("hi".into(), "/tmp/ws".into(), daily(9, 60), 1_000)
                .unwrap_err(),
            "task_schedule_invalid"
        );
        assert_eq!(
            store
                .create(
                    "hi".into(),
                    "/tmp/ws".into(),
                    weekdays(&[], 9, 0),
                    1_000
                )
                .unwrap_err(),
            "task_schedule_invalid"
        );
        assert_eq!(
            store
                .create(
                    "hi".into(),
                    "/tmp/ws".into(),
                    weekdays(&[0, 8], 9, 0),
                    1_000
                )
                .unwrap_err(),
            "task_schedule_invalid"
        );
        assert!(store.list().is_empty());

        let path = dir.join("tasks.json");
        let mixed = serde_json::json!({
            "version": 1,
            "tasks": [
                {
                    "id": "bad-interval",
                    "prompt": "Bad",
                    "workspace": "/tmp/ws",
                    "schedule": { "kind": "interval", "minutes": 0, "anchor": 1_000 }
                },
                {
                    "id": "bad-weekdays",
                    "prompt": "Bad",
                    "workspace": "/tmp/ws",
                    "schedule": { "kind": "weekdays", "days": [], "hour": 9, "minute": 0 }
                },
                {
                    "id": "good-daily",
                    "prompt": "Good",
                    "workspace": "/tmp/ws",
                    "schedule": { "kind": "daily", "hour": 9, "minute": 30 },
                    "enabled": true
                }
            ]
        });
        std::fs::write(&path, mixed.to_string()).unwrap();
        let loaded = TaskStore::new(dir.clone());
        let tasks = loaded.list();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, "good-daily");
        assert_eq!(tasks[0].schedule, daily(9, 30));
        assert!(tasks[0].next_run_at.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn daily_schedule_uses_local_wall_clock_across_dst() {
        with_tz(|| {
            let schedule = daily(9, 0);

            // Same day, before 09:00 local (EST = UTC-5).
            assert_eq!(
                schedule.next_run_at(utc_ms(2026, 3, 7, 13, 0)),
                Some(utc_ms(2026, 3, 7, 14, 0))
            );
            // At 09:00 local, next run is the next day at 09:00 local (EDT).
            assert_eq!(
                schedule.next_run_at(utc_ms(2026, 3, 7, 14, 0)),
                Some(utc_ms(2026, 3, 8, 13, 0))
            );

            // Spring forward (Mar 8 2026): 09:00 local stays 09:00 EDT (UTC-4),
            // so the gap is 23 wall-clock hours, not 24.
            let spring = schedule.next_run_at(utc_ms(2026, 3, 7, 15, 0)).unwrap();
            assert_eq!(spring, utc_ms(2026, 3, 8, 13, 0));
            assert_eq!(spring - utc_ms(2026, 3, 7, 14, 0), 23 * 3_600_000);
            let civil = local_civil_from_ms(spring).unwrap();
            assert_eq!((civil.hour, civil.minute), (9, 0));

            // Fall back (Nov 1 2026): 09:00 local stays 09:00 EST (UTC-5),
            // so the gap is 25 wall-clock hours.
            let fall = schedule.next_run_at(utc_ms(2026, 10, 31, 14, 0)).unwrap();
            assert_eq!(fall, utc_ms(2026, 11, 1, 14, 0));
            assert_eq!(fall - utc_ms(2026, 10, 31, 13, 0), 25 * 3_600_000);
            let civil = local_civil_from_ms(fall).unwrap();
            assert_eq!((civil.hour, civil.minute), (9, 0));
        });
    }

    #[test]
    fn weekday_schedule_skips_weekends_and_follows_dst() {
        with_tz(|| {
            let schedule = weekdays(&[1, 2, 3, 4, 5], 9, 0);

            // Friday Mar 6 2026 10:00 EST -> Monday Mar 9 09:00 EDT.
            assert_eq!(
                schedule.next_run_at(utc_ms(2026, 3, 6, 15, 0)),
                Some(utc_ms(2026, 3, 9, 13, 0))
            );
            // Saturday always rolls to Monday.
            assert_eq!(
                schedule.next_run_at(utc_ms(2026, 3, 7, 16, 0)),
                Some(utc_ms(2026, 3, 9, 13, 0))
            );
            // Monday before 09:00 local runs same day.
            assert_eq!(
                schedule.next_run_at(utc_ms(2026, 3, 9, 12, 0)),
                Some(utc_ms(2026, 3, 9, 13, 0))
            );
            // Monday at/after 09:00 local rolls to Tuesday.
            assert_eq!(
                schedule.next_run_at(utc_ms(2026, 3, 9, 13, 0)),
                Some(utc_ms(2026, 3, 10, 13, 0))
            );
            // Single selected day works too.
            let sunday = weekdays(&[7], 9, 0);
            assert_eq!(
                sunday.next_run_at(utc_ms(2026, 3, 9, 13, 0)),
                Some(utc_ms(2026, 3, 15, 13, 0))
            );
            let civil = local_civil_from_ms(utc_ms(2026, 3, 9, 13, 0)).unwrap();
            assert_eq!((civil.hour, civil.minute), (9, 0));
        });
    }

    #[test]
    fn recurring_claim_coalesces_missed_interval_occurrences() {
        let dir = temp_dir("coalesce_interval");
        let mut store = TaskStore::new(dir.clone());
        let anchor = 1_000_000;
        let step = 15 * 60_000;
        let task = store
            .create(
                "ping".into(),
                "/tmp/ws".into(),
                interval(15, anchor),
                anchor,
            )
            .unwrap();
        assert_eq!(task.next_run_at, Some(anchor + step));

        // Laptop slept for 50 minutes: several slots were missed. Claiming
        // yields exactly one run and advances to the first future anchored slot.
        let now = anchor + 50 * 60_000;
        let claimed = store.claim_due(now).expect("task is due");
        assert_eq!(claimed.id, task.id);
        assert!(claimed.enabled);
        assert_eq!(claimed.next_run_at, Some(anchor + 60 * 60_000));
        assert_eq!(claimed.last_status.as_deref(), Some("running"));
        assert!(store.claim_due(now).is_none());

        let completed = store.complete(&task.id, true, None, now + 1_000).unwrap();
        assert!(completed.enabled);
        assert_eq!(completed.next_run_at, Some(anchor + 60 * 60_000));
        assert_eq!(completed.last_status.as_deref(), Some("completed"));

        // Restart must not replay the coalesced occurrence.
        let reloaded = TaskStore::new(dir.clone());
        let stored = reloaded.list();
        assert_eq!(stored[0].next_run_at, Some(anchor + 60 * 60_000));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recurring_claim_coalesces_missed_daily_occurrences() {
        with_tz(|| {
            let dir = temp_dir("coalesce_daily");
            let mut store = TaskStore::new(dir.clone());
            // Fri Mar 6 2026 08:00 EST -> next Fri 09:00 EST (14:00 UTC).
            let start = utc_ms(2026, 3, 6, 13, 0);
            let task = store
                .create("report".into(), "/tmp/ws".into(), daily(9, 0), start)
                .unwrap();
            assert_eq!(task.next_run_at, Some(utc_ms(2026, 3, 6, 14, 0)));

            // App was down until Tue Mar 10 12:00 EDT (16:00 UTC): 4 slots missed.
            let now = utc_ms(2026, 3, 10, 16, 0);
            let claimed = store.claim_due(now).expect("task is due");
            assert_eq!(claimed.id, task.id);
            // One immediate run, then first future slot Wed Mar 11 09:00 EDT.
            assert_eq!(claimed.next_run_at, Some(utc_ms(2026, 3, 11, 13, 0)));
            assert!(store.claim_due(now).is_none());

            // Failure still advances a recurring task to its next occurrence.
            let failed = store
                .complete(&task.id, false, Some("boom".into()), now + 1_000)
                .unwrap();
            assert!(failed.enabled);
            assert_eq!(failed.last_status.as_deref(), Some("failed"));
            assert_eq!(failed.last_error.as_deref(), Some("boom"));
            assert_eq!(failed.next_run_at, Some(utc_ms(2026, 3, 11, 13, 0)));
            let _ = std::fs::remove_dir_all(&dir);
        });
    }

    #[test]
    fn overdue_once_task_runs_once_then_completes() {
        let dir = temp_dir("overdue_once");
        let mut store = TaskStore::new(dir.clone());
        let task = store
            .create("late".into(), "/tmp/ws".into(), once(5_000), 1_000)
            .unwrap();
        // App starts hours late.
        let claimed = store.claim_due(50_000).expect("overdue task is due");
        assert_eq!(claimed.id, task.id);
        assert!(!claimed.enabled);
        assert_eq!(claimed.next_run_at, None);
        assert!(store.claim_due(50_000).is_none());
        let completed = store.complete(&task.id, true, None, 51_000).unwrap();
        assert!(!completed.enabled);
        assert_eq!(completed.last_status.as_deref(), Some("completed"));
        assert_eq!(completed.last_run_at, Some(51_000));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_changes_prompt_and_schedule_and_persists() {
        with_tz(|| {
        let dir = temp_dir("update");
        let mut store = TaskStore::new(dir.clone());
        let task = store
            .create("old".into(), "/tmp/ws".into(), once(10_000), 1_000)
            .unwrap();
        let updated = store
            .update(&task.id, "  new prompt  ".into(), daily(9, 30), 2_000)
            .unwrap();
        assert_eq!(updated.prompt, "new prompt");
        assert_eq!(updated.schedule, daily(9, 30));
        assert!(updated.enabled);
        assert_eq!(updated.next_run_at, Some(daily(9, 30).next_run_at(2_000).unwrap()));

        // Editing a completed one-time task re-enables it with a future run.
        store.claim_due(updated.next_run_at.unwrap()).unwrap();
        store
            .complete(&task.id, true, None, 3_000)
            .unwrap();
        let rescheduled = store
            .update(&task.id, "again".into(), once(9_000), 4_000)
            .unwrap();
        assert!(rescheduled.enabled);
        assert_eq!(rescheduled.next_run_at, Some(9_000));

        let reloaded = TaskStore::new(dir.clone());
        let stored = reloaded.list();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].prompt, "again");
        assert_eq!(stored[0].schedule, once(9_000));
        assert!(stored[0].enabled);
        assert_eq!(stored[0].next_run_at, Some(9_000));

        assert_eq!(
            store
                .update("missing", "x".into(), once(10_000), 5_000)
                .unwrap_err(),
            "task_not_found"
        );
        assert_eq!(
            store
                .update(&task.id, "   ".into(), once(10_000), 5_000)
                .unwrap_err(),
            "task_prompt_empty"
        );
        assert_eq!(
            store
                .update(&task.id, "x".into(), once(5_000), 5_000)
                .unwrap_err(),
            "task_schedule_past"
        );
        assert_eq!(
            store
                .update(&task.id, "x".into(), interval(0, 1_000), 5_000)
                .unwrap_err(),
            "task_schedule_invalid"
        );
        let _ = std::fs::remove_dir_all(&dir);
        });
    }

    #[test]
    fn paused_task_keeps_schedule_and_is_never_claimed_until_resumed() {
        let dir = temp_dir("pause");
        let mut store = TaskStore::new(dir.clone());
        let anchor = 1_000_000;
        let step = 60_000;
        let task = store
            .create(
                "ping".into(),
                "/tmp/ws".into(),
                interval(1, anchor),
                anchor,
            )
            .unwrap();
        assert_eq!(task.next_run_at, Some(anchor + step));

        let paused = store.set_enabled(&task.id, false, anchor).unwrap();
        assert!(!paused.enabled);
        assert_eq!(paused.schedule, interval(1, anchor));
        assert_eq!(paused.next_run_at, Some(anchor + step));

        // Paused tasks are never claimed, even when long overdue.
        assert!(store.claim_due(anchor + 10 * step).is_none());
        let (due, earliest) = store.due_and_earliest(anchor + 10 * step);
        assert!(due.is_empty());
        assert_eq!(earliest, None);

        // Paused state and retained schedule survive a restart.
        let mut reloaded = TaskStore::new(dir.clone());
        let stored = reloaded.list();
        assert_eq!(stored.len(), 1);
        assert!(!stored[0].enabled);
        assert_eq!(stored[0].schedule, interval(1, anchor));
        assert!(reloaded.claim_due(anchor + 10 * step).is_none());

        // Resuming recalculates the next future run from now and wakes claims.
        let now = anchor + 10 * step + 15_000;
        let resumed = reloaded.set_enabled(&task.id, true, now).unwrap();
        assert!(resumed.enabled);
        assert_eq!(resumed.schedule, interval(1, anchor));
        let expected_next = interval(1, anchor).next_run_at(now).unwrap();
        assert_eq!(resumed.next_run_at, Some(expected_next));
        assert!(expected_next > now);
        assert!(reloaded.claim_due(now).is_none());
        assert_eq!(
            reloaded.claim_due(expected_next).unwrap().id,
            task.id
        );

        // A completed one-time task cannot be resumed without rescheduling.
        let once_task = reloaded
            .create("late".into(), "/tmp/ws".into(), once(100), 50)
            .unwrap();
        reloaded.claim_due(100).unwrap();
        assert_eq!(
            reloaded.set_enabled(&once_task.id, true, 200).unwrap_err(),
            "task_schedule_past"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn delete_removes_task_immediately_cancels_runs_and_persists() {
        let dir = temp_dir("delete");
        let mut store = TaskStore::new(dir.clone());
        let task = store
            .create("bye".into(), "/tmp/ws".into(), once(5_000), 1_000)
            .unwrap();
        store.delete(&task.id).unwrap();
        assert!(store.list().is_empty());
        assert!(store.claim_due(5_000).is_none());
        assert_eq!(
            store.delete(&task.id).unwrap_err(),
            "task_not_found"
        );

        let reloaded = TaskStore::new(dir.clone());
        assert!(reloaded.list().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn editing_a_paused_task_keeps_it_paused() {
        let dir = temp_dir("edit_paused");
        let mut store = TaskStore::new(dir.clone());
        let task = store
            .create(
                "ping".into(),
                "/tmp/ws".into(),
                interval(1, 1_000),
                1_000,
            )
            .unwrap();
        store.set_enabled(&task.id, false, 1_000).unwrap();
        let edited = store
            .update(&task.id, "edited".into(), interval(5, 1_000), 62_000)
            .unwrap();
        assert!(!edited.enabled);
        assert_eq!(edited.prompt, "edited");
        assert_eq!(edited.schedule, interval(5, 1_000));
        // Even far past the new slot it stays paused and unclaimed.
        assert!(store.claim_due(10_000_000).is_none());
        let reloaded = TaskStore::new(dir.clone());
        assert!(!reloaded.list()[0].enabled);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn mock_manager(dir: PathBuf) -> (TaskManager, Arc<Mutex<Vec<Value>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let emitter: DueCallback = Box::new(move |payload| {
            sink.lock().unwrap().push(payload);
        });
        (TaskManager::new_with_emitter(dir, emitter), events)
    }

    #[test]
    fn scheduler_wait_sleeps_until_deadline_without_polling() {
        assert_eq!(scheduler_wait(false, None, 1_000), SchedulerWait::Idle);
        assert_eq!(
            scheduler_wait(false, Some(11_000), 1_000),
            SchedulerWait::Sleep(Duration::from_millis(10_000))
        );
        assert_eq!(
            scheduler_wait(false, Some(10_000_000), 1_000),
            SchedulerWait::Sleep(Duration::from_millis(9_999_000))
        );
        assert_eq!(
            scheduler_wait(true, Some(11_000), 10_000),
            SchedulerWait::UntilMutation
        );
    }

    #[test]
    fn scheduler_core_announces_due_once_even_if_claim_is_missed_then_claims_once() {
        let dir = temp_dir("core_catchup");
        let mut store = TaskStore::new(dir.clone());
        let task = store
            .create("late".into(), "/tmp/ws".into(), once(5_000), 1_000)
            .unwrap();
        let mut core = SchedulerCore::new();

        // Event is emitted before any listener exists; repeated ticks do not spam.
        let (newly, wait) = core.tick(&store, 50_000);
        assert_eq!(newly, Some(vec![task.id.clone()]));
        assert_eq!(wait, SchedulerWait::UntilMutation);
        let (newly, _) = core.tick(&store, 50_001);
        assert_eq!(newly, None);

        // Startup claim catches the overdue occurrence exactly once.
        let claimed = store.claim_due(50_000).expect("overdue task");
        assert_eq!(claimed.id, task.id);
        assert!(store.claim_due(50_000).is_none());

        let (newly, wait) = core.tick(&store, 50_002);
        assert_eq!(newly, None);
        assert_eq!(wait, SchedulerWait::Idle);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn busy_run_defers_claim_without_advancing_task() {
        let dir = temp_dir("busy_defer");
        let (manager, _events) = mock_manager(dir.clone());
        let task = manager
            .create("busy".into(), "/tmp/ws".into(), once(5_000), 1_000)
            .unwrap();

        // While OpenCode is busy, the due task stays pending and untouched.
        assert!(manager.claim_due_if_idle(true, 50_000).is_none());
        let stored = manager.list();
        assert_eq!(stored.len(), 1);
        assert!(stored[0].enabled);
        assert_eq!(stored[0].next_run_at, Some(5_000));
        assert_eq!(stored[0].last_status, None);

        let claimed = manager
            .claim_due_if_idle(false, 50_000)
            .expect("claimed once idle");
        assert_eq!(claimed.id, task.id);
        assert!(manager.claim_due_if_idle(false, 50_000).is_none());
        manager.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_recurring_run_does_not_retry_and_waits_for_next_slot() {
        let dir = temp_dir("no_retry");
        let mut store = TaskStore::new(dir.clone());
        let task = store
            .create("ping".into(), "/tmp/ws".into(), interval(1, 1_000), 1_000)
            .unwrap();
        assert_eq!(task.next_run_at, Some(61_000));
        store.claim_due(61_000).unwrap();
        let failed = store
            .complete(&task.id, false, Some("boom".into()), 61_500)
            .unwrap();
        assert!(failed.enabled);
        assert_eq!(failed.next_run_at, Some(121_000));
        assert!(store.claim_due(61_500).is_none());

        let mut core = SchedulerCore::new();
        let (newly, wait) = core.tick(&store, 61_500);
        assert_eq!(newly, None);
        assert_eq!(
            wait,
            SchedulerWait::Sleep(Duration::from_millis(59_500))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn manager_emits_overdue_task_once_on_startup_and_shuts_down_cleanly() {
        let dir = temp_dir("manager_startup");
        let now = now_millis();
        let mut store = TaskStore::new(dir.clone());
        let task = store
            .create(
                "startup".into(),
                "/tmp/ws".into(),
                once(now - 1_000),
                now - 2_000,
            )
            .unwrap();
        drop(store);

        let (manager, events) = mock_manager(dir.clone());
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while events.lock().unwrap().is_empty()
            && std::time::Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(10));
        }
        let emitted = events.lock().unwrap().clone();
        assert_eq!(emitted.len(), 1);
        let ids = emitted[0]["task_ids"].as_array().unwrap();
        assert_eq!(ids.len(), 1);
        assert_eq!(ids[0].as_str(), Some(task.id.as_str()));

        // Event may be lost before the frontend listener attaches; startup
        // claim still delivers the overdue occurrence exactly once.
        let claimed = manager
            .claim_due_if_idle(false, now_millis())
            .expect("startup catch-up");
        assert_eq!(claimed.id, task.id);
        assert!(manager.claim_due_if_idle(false, now_millis()).is_none());

        thread::sleep(Duration::from_millis(80));
        assert_eq!(events.lock().unwrap().len(), 1);

        let start = std::time::Instant::now();
        manager.shutdown();
        manager.shutdown();
        assert!(start.elapsed() < Duration::from_secs(1));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
