use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::lifecycle_gate::{
    compute_active_task_count, confirm_daemon_action, format_task_count, is_session_active,
    probe_daemon_snapshot, request_app_exit, session_display_title, session_recency_key,
    session_urgency_rank, truncate_chars, try_begin_lifecycle_action, ActiveWorkSummary,
    CatalogSessionEntry, DaemonHealthSnapshot, DaemonProbeSnapshot, UpdateInstallOutcome,
    DAEMON_GRACEFUL_STOP_TIMEOUT,
};
use crate::{
    check_for_update, focus_main_window, initial_workspace, is_same_origin, lock,
    navigate_to_bootstrap, origin_of, runtime_credentials, start_runtime_async,
    stop_runtime_gracefully, update_check_notice, update_check_notice_dialog, updates_disabled,
    ApplicationState, UpdateCheckResult, STOP_UNCONFIRMED_START_ERROR,
};

pub(crate) const TRAY_ID: &str = "qwen-code-tray";
const MAX_ACTIVE_SESSIONS: usize = 5;
const MAX_RECENT_SESSIONS: usize = 5;
const MAX_MENU_TITLE_CHARS: usize = 44;
const MAX_ERROR_LABEL_CHARS: usize = 56;
const POLL_INTERVAL: Duration = Duration::from_secs(5);
const CACHE_FRESHNESS: Duration = Duration::from_secs(15);

fn is_cached_active_fresh(age: Duration) -> bool {
    age <= CACHE_FRESHNESS
}

const MENU_OPEN_WINDOW: &str = "tray:open-window";
const MENU_NEW_SESSION: &str = "tray:new-session";
const MENU_START_DAEMON: &str = "tray:start-daemon";
const MENU_RESTART_DAEMON: &str = "tray:restart-daemon";
const MENU_STOP_DAEMON: &str = "tray:stop-daemon";
const MENU_CHECK_UPDATES: &str = "tray:check-updates";
const MENU_INSTALL_UPDATE: &str = "tray:install-update";
const MENU_QUIT: &str = "tray:quit";
const MENU_SESSION_ACTIVE_PREFIX: &str = "tray:session:active:";
const MENU_SESSION_RECENT_PREFIX: &str = "tray:session:recent:";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TrayDaemonStatus {
    Starting,
    RunningActive { active_count: usize },
    RunningUnknown { active_count: usize },
    RunningIdle,
    Stopped { error: Option<String> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TraySessionKind {
    WaitingForInput,
    ActivePrompt,
    BackgroundTask,
    ActivityUnknown,
    RecentFailed,
    RecentCompleted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TraySessionTarget {
    pub session_id: String,
    pub workspace_id: Option<String>,
    pub workspace_cwd: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TraySessionItem {
    pub session_id: String,
    pub workspace_id: Option<String>,
    pub workspace_cwd: Option<String>,
    pub title: String,
    pub workspace_label: Option<String>,
    pub kind: TraySessionKind,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TraySnapshot {
    pub status: TrayDaemonStatus,
    pub active_sessions: Vec<TraySessionItem>,
    pub overflow_active_count: usize,
    pub recent_sessions: Vec<TraySessionItem>,
    pub available_update: Option<String>,
    pub update_checking: bool,
}

struct CachedActiveState {
    summary: ActiveWorkSummary,
    captured_at: Instant,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum CachedActiveUpdate {
    Keep,
    Clear,
    Set(ActiveWorkSummary),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SnapshotCacheFlow {
    NoState,
    Starting,
    NoCredentials,
    ProbeFailed,
    Probed,
}

fn cache_update_for(flow: SnapshotCacheFlow, summary: ActiveWorkSummary) -> CachedActiveUpdate {
    match flow {
        SnapshotCacheFlow::ProbeFailed => CachedActiveUpdate::Keep,
        SnapshotCacheFlow::Probed => CachedActiveUpdate::Set(summary),
        SnapshotCacheFlow::NoState
        | SnapshotCacheFlow::Starting
        | SnapshotCacheFlow::NoCredentials => CachedActiveUpdate::Clear,
    }
}

pub(crate) struct TrayController {
    tray: TrayIcon<Wry>,
    last_snapshot: Mutex<Option<TraySnapshot>>,
    menu_targets: Mutex<HashMap<String, TraySessionTarget>>,
    cached_active: Mutex<Option<CachedActiveState>>,
    available_update: Mutex<Option<String>>,
    update_checking: AtomicBool,
    refresh_signal: (Mutex<bool>, Condvar),
    shutdown: AtomicBool,
}

impl TrayController {
    pub(crate) fn request_refresh(&self) {
        let (mutex, condvar) = &self.refresh_signal;
        *lock(mutex) = true;
        condvar.notify_all();
    }

    pub(crate) fn shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        self.request_refresh();
    }

    pub(crate) fn set_available_update(&self, version: Option<String>) {
        *lock(&self.available_update) = version;
        self.request_refresh();
    }

    pub(crate) fn cached_active_work(&self) -> Option<ActiveWorkSummary> {
        let guard = lock(&self.cached_active);
        let cached = guard.as_ref()?;
        if is_cached_active_fresh(cached.captured_at.elapsed()) {
            Some(cached.summary.clone())
        } else {
            None
        }
    }
}

pub(crate) fn init_tray(app: &AppHandle) -> Result<Arc<TrayController>, String> {
    let initial_snapshot = TraySnapshot {
        status: TrayDaemonStatus::Starting,
        active_sessions: Vec::new(),
        overflow_active_count: 0,
        recent_sessions: Vec::new(),
        available_update: None,
        update_checking: false,
    };
    let (initial_menu, initial_targets) = build_tray_menu(app, &initial_snapshot)?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&initial_menu)
        .tooltip(format_tooltip(&initial_snapshot))
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| {
            handle_menu_event(app, event.id().as_ref());
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder.title(format_macos_title(&initial_snapshot.status));
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                focus_main_window(tray.app_handle());
            }
            _ => {}
        });
    }

    let tray = builder
        .build(app)
        .map_err(|error| format!("Failed to initialize system tray: {error}"))?;

    let controller = Arc::new(TrayController {
        tray,
        last_snapshot: Mutex::new(Some(initial_snapshot)),
        menu_targets: Mutex::new(initial_targets),
        cached_active: Mutex::new(None),
        available_update: Mutex::new(None),
        update_checking: AtomicBool::new(false),
        refresh_signal: (Mutex::new(false), Condvar::new()),
        shutdown: AtomicBool::new(false),
    });

    Ok(controller)
}

pub(crate) fn start_poller(app: &AppHandle) {
    if let Some(controller) = current_controller(app) {
        spawn_poller(app.clone(), controller);
    }
}

pub(crate) fn is_available(app: &AppHandle) -> bool {
    current_controller(app).is_some()
}

pub(crate) fn request_refresh(app: &AppHandle) {
    if let Some(controller) = current_controller(app) {
        controller.request_refresh();
    }
}

pub(crate) fn shutdown(app: &AppHandle) {
    if let Some(controller) = current_controller(app) {
        controller.shutdown();
    }
}

pub(crate) fn set_available_update(app: &AppHandle, version: Option<String>) {
    if let Some(controller) = current_controller(app) {
        controller.set_available_update(version);
    }
}

pub(crate) fn cached_active_work(app: &AppHandle) -> Option<ActiveWorkSummary> {
    current_controller(app).and_then(|controller| controller.cached_active_work())
}

fn current_controller(app: &AppHandle) -> Option<Arc<TrayController>> {
    let state = app.try_state::<ApplicationState>()?;
    let controller = lock(&state.tray).clone();
    controller
}

fn spawn_poller(app: AppHandle, controller: Arc<TrayController>) {
    thread::spawn(move || {
        // Perform an immediate refresh once setup finishes, then poll on a
        // steady cadence or whenever lifecycle events wake the condvar.
        loop {
            if controller.shutdown.load(Ordering::SeqCst) {
                return;
            }
            refresh_once(&app, &controller);

            let (mutex, condvar) = &controller.refresh_signal;
            let mut signaled = lock(mutex);
            if !*signaled && !controller.shutdown.load(Ordering::SeqCst) {
                let (guard, _) = match condvar.wait_timeout(signaled, POLL_INTERVAL) {
                    Ok(result) => result,
                    Err(poisoned) => poisoned.into_inner(),
                };
                signaled = guard;
            }
            *signaled = false;
        }
    });
}

fn refresh_once(app: &AppHandle, controller: &TrayController) {
    let available_update = lock(&controller.available_update).clone();
    let update_checking = controller.update_checking.load(Ordering::SeqCst);

    let (snapshot, cache_update) = collect_snapshot(app, available_update, update_checking);
    match cache_update {
        CachedActiveUpdate::Keep => {}
        CachedActiveUpdate::Clear => {
            *lock(&controller.cached_active) = None;
        }
        CachedActiveUpdate::Set(summary) => {
            *lock(&controller.cached_active) = Some(CachedActiveState {
                summary,
                captured_at: Instant::now(),
            });
        }
    }

    {
        let last = lock(&controller.last_snapshot);
        if last.as_ref() == Some(&snapshot) {
            return;
        }
    }

    let Ok((menu, targets)) = build_tray_menu(app, &snapshot) else {
        return;
    };
    let previous_targets = {
        let mut menu_targets = lock(&controller.menu_targets);
        std::mem::replace(&mut *menu_targets, targets)
    };
    if controller.tray.set_menu(Some(menu)).is_err() {
        *lock(&controller.menu_targets) = previous_targets;
        return;
    }
    let _ = controller.tray.set_tooltip(Some(format_tooltip(&snapshot)));
    #[cfg(target_os = "macos")]
    {
        let _ = controller
            .tray
            .set_title(Some(format_macos_title(&snapshot.status)));
    }
    *lock(&controller.last_snapshot) = Some(snapshot);
}

fn running_unknown_snapshot(
    available_update: Option<String>,
    update_checking: bool,
) -> TraySnapshot {
    TraySnapshot {
        status: TrayDaemonStatus::RunningUnknown { active_count: 0 },
        active_sessions: Vec::new(),
        overflow_active_count: 0,
        recent_sessions: Vec::new(),
        available_update,
        update_checking,
    }
}

fn collect_snapshot(
    app: &AppHandle,
    available_update: Option<String>,
    update_checking: bool,
) -> (TraySnapshot, CachedActiveUpdate) {
    let empty_snapshot = |status: TrayDaemonStatus| TraySnapshot {
        status,
        active_sessions: Vec::new(),
        overflow_active_count: 0,
        recent_sessions: Vec::new(),
        available_update: available_update.clone(),
        update_checking,
    };
    let Some(state) = app.try_state::<ApplicationState>() else {
        return (
            empty_snapshot(TrayDaemonStatus::Stopped { error: None }),
            cache_update_for(SnapshotCacheFlow::NoState, ActiveWorkSummary::default()),
        );
    };

    if state.starting.load(Ordering::SeqCst) != 0 {
        return (
            empty_snapshot(TrayDaemonStatus::Starting),
            cache_update_for(SnapshotCacheFlow::Starting, ActiveWorkSummary::default()),
        );
    }

    let Some((base_url, token)) = runtime_credentials(app) else {
        let error = lock(&state.last_error)
            .as_ref()
            .map(|failure| failure.message.clone());
        return (
            empty_snapshot(TrayDaemonStatus::Stopped { error }),
            cache_update_for(
                SnapshotCacheFlow::NoCredentials,
                ActiveWorkSummary::default(),
            ),
        );
    };

    snapshot_from_probe(
        probe_daemon_snapshot(&base_url, &token, true).map_err(|_| ()),
        available_update,
        update_checking,
    )
}

fn snapshot_from_probe(
    probe: Result<DaemonProbeSnapshot, ()>,
    available_update: Option<String>,
    update_checking: bool,
) -> (TraySnapshot, CachedActiveUpdate) {
    let Ok(probe) = probe else {
        // The daemon is still registered but the probe could not be read:
        // render unknown instead of freezing a stale snapshot, while leaving
        // the last cached active hint to expire on its own TTL.
        return (
            running_unknown_snapshot(available_update, update_checking),
            cache_update_for(SnapshotCacheFlow::ProbeFailed, ActiveWorkSummary::default()),
        );
    };
    let (snapshot, active_summary) = build_tray_snapshot(
        &probe.health,
        &probe.sessions,
        available_update,
        update_checking,
        probe.incomplete,
    );
    (
        snapshot,
        cache_update_for(SnapshotCacheFlow::Probed, active_summary),
    )
}

pub(crate) fn build_tray_snapshot(
    health: &DaemonHealthSnapshot,
    sessions: &[CatalogSessionEntry],
    available_update: Option<String>,
    update_checking: bool,
    probe_incomplete: bool,
) -> (TraySnapshot, ActiveWorkSummary) {
    let visible: Vec<&CatalogSessionEntry> = sessions
        .iter()
        .filter(|session| !session.is_archived)
        .collect();

    let distinct_workspaces: HashSet<&str> = visible
        .iter()
        .filter_map(|session| {
            session
                .workspace_cwd
                .as_deref()
                .filter(|cwd| !cwd.is_empty())
        })
        .collect();
    let multi_workspace = distinct_workspaces.len() > 1;

    let mut active_raw: Vec<&CatalogSessionEntry> = visible
        .iter()
        .copied()
        .filter(|session| is_session_active(session))
        .collect();
    let mut recent_raw: Vec<&CatalogSessionEntry> = visible
        .iter()
        .copied()
        .filter(|session| !is_session_active(session))
        .collect();

    let sort_by_recency = |a: &&CatalogSessionEntry, b: &&CatalogSessionEntry| {
        session_recency_key(b)
            .cmp(session_recency_key(a))
            .then_with(|| a.session_id.cmp(&b.session_id))
    };
    active_raw.sort_by(|a, b| {
        session_urgency_rank(a)
            .cmp(&session_urgency_rank(b))
            .then_with(|| sort_by_recency(a, b))
    });
    recent_raw.sort_by(sort_by_recency);

    let active_count = compute_active_task_count(health, active_raw.len());
    let active_sessions: Vec<TraySessionItem> = active_raw
        .iter()
        .take(MAX_ACTIVE_SESSIONS)
        .map(|session| to_tray_session_item(session, multi_workspace, true))
        .collect();
    let overflow_active_count = active_count.saturating_sub(active_sessions.len());

    let recent_sessions: Vec<TraySessionItem> = recent_raw
        .iter()
        .take(MAX_RECENT_SESSIONS)
        .map(|session| to_tray_session_item(session, multi_workspace, false))
        .collect();

    let status = if probe_incomplete {
        TrayDaemonStatus::RunningUnknown { active_count }
    } else if active_count > 0 {
        TrayDaemonStatus::RunningActive { active_count }
    } else {
        TrayDaemonStatus::RunningIdle
    };

    let active_summary = ActiveWorkSummary {
        active_count,
        active_titles: active_sessions
            .iter()
            .take(3)
            .map(|item| item.title.clone())
            .collect(),
        probe_incomplete,
    };

    (
        TraySnapshot {
            status,
            active_sessions,
            overflow_active_count,
            recent_sessions,
            available_update,
            update_checking,
        },
        active_summary,
    )
}

fn to_tray_session_item(
    session: &CatalogSessionEntry,
    multi_workspace: bool,
    active: bool,
) -> TraySessionItem {
    let kind = if active {
        if session.is_waiting_for_permission || session.is_waiting_for_user_question {
            TraySessionKind::WaitingForInput
        } else if session.has_active_prompt || session.pending_prompt_count > 0 {
            TraySessionKind::ActivePrompt
        } else if session.has_running_background_tasks {
            TraySessionKind::BackgroundTask
        } else if matches!(
            session.active_work_state.as_deref(),
            Some("unknown" | "unsupported")
        ) {
            TraySessionKind::ActivityUnknown
        } else {
            TraySessionKind::BackgroundTask
        }
    } else if session.has_turn_error {
        TraySessionKind::RecentFailed
    } else {
        TraySessionKind::RecentCompleted
    };

    let workspace_label = if multi_workspace {
        session
            .workspace_cwd
            .as_deref()
            .and_then(workspace_basename)
    } else {
        None
    };

    TraySessionItem {
        session_id: session.session_id.clone(),
        workspace_id: session.workspace_id.clone(),
        workspace_cwd: session.workspace_cwd.clone(),
        title: truncate_chars(&session_display_title(session), MAX_MENU_TITLE_CHARS),
        workspace_label,
        kind,
    }
}

fn workspace_basename(cwd: &str) -> Option<String> {
    let trimmed = cwd.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return None;
    }
    Path::new(trimmed)
        .file_name()
        .and_then(|name| name.to_str())
        .map(|name| truncate_chars(name, 18))
        .filter(|name| !name.is_empty())
}

pub(crate) fn format_status_header(status: &TrayDaemonStatus) -> String {
    match status {
        TrayDaemonStatus::Starting => "Daemon: Starting…".to_string(),
        TrayDaemonStatus::RunningActive { active_count } => {
            format!("Daemon: Running · {}", format_task_count(*active_count))
        }
        TrayDaemonStatus::RunningUnknown { .. } => "Daemon: Running · activity unknown".to_string(),
        TrayDaemonStatus::RunningIdle => "Daemon: Idle".to_string(),
        TrayDaemonStatus::Stopped { .. } => "Daemon: Stopped".to_string(),
    }
}

pub(crate) fn format_tooltip(snapshot: &TraySnapshot) -> String {
    match &snapshot.status {
        TrayDaemonStatus::Starting => "Qwen Code — Starting daemon…".to_string(),
        TrayDaemonStatus::RunningActive { active_count } => {
            format!("Qwen Code — Running · {}", format_task_count(*active_count))
        }
        TrayDaemonStatus::RunningUnknown { .. } => {
            "Qwen Code — Running · activity unknown".to_string()
        }
        TrayDaemonStatus::RunningIdle => "Qwen Code — Idle".to_string(),
        TrayDaemonStatus::Stopped { error: Some(err) } => {
            format!(
                "Qwen Code — Stopped ({})",
                truncate_chars(err, MAX_ERROR_LABEL_CHARS)
            )
        }
        TrayDaemonStatus::Stopped { error: None } => "Qwen Code — Daemon stopped".to_string(),
    }
}

#[cfg(any(test, target_os = "macos"))]
pub(crate) fn format_macos_title(status: &TrayDaemonStatus) -> String {
    match status {
        TrayDaemonStatus::RunningActive { active_count } => active_count.to_string(),
        TrayDaemonStatus::RunningUnknown { .. } => "?".to_string(),
        TrayDaemonStatus::Starting => "…".to_string(),
        TrayDaemonStatus::RunningIdle | TrayDaemonStatus::Stopped { .. } => String::new(),
    }
}

pub(crate) fn format_session_menu_label(item: &TraySessionItem) -> String {
    let (prefix, suffix) = match item.kind {
        TraySessionKind::WaitingForInput => ("◆ ", " (waiting)"),
        TraySessionKind::ActivePrompt => ("● ", ""),
        TraySessionKind::BackgroundTask => ("● ", " (bg)"),
        TraySessionKind::ActivityUnknown => ("● ", " (unknown)"),
        TraySessionKind::RecentFailed => ("✕ ", ""),
        TraySessionKind::RecentCompleted => ("✓ ", ""),
    };
    let mut label = format!("{prefix}{}{suffix}", item.title);
    if let Some(ws) = item.workspace_label.as_deref() {
        label.push_str(&format!(" [{ws}]"));
    }
    label
}

pub(crate) fn escape_menu_label(label: &str) -> String {
    // muda treats a single `&` as a mnemonic marker and drops it on every
    // platform; double ampersands render one literal `&`.
    label.replace('&', "&&")
}

fn session_menu_target(
    section_prefix: &str,
    item: &TraySessionItem,
) -> (String, TraySessionTarget) {
    let workspace = item
        .workspace_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .or(item.workspace_cwd.as_deref())
        .unwrap_or("");
    let id = format!(
        "{section_prefix}{}:{workspace}:{}",
        workspace.len(),
        item.session_id
    );
    (
        id,
        TraySessionTarget {
            session_id: item.session_id.clone(),
            workspace_id: item.workspace_id.clone(),
            workspace_cwd: item.workspace_cwd.clone(),
        },
    )
}

fn show_active_section(snapshot: &TraySnapshot) -> bool {
    !snapshot.active_sessions.is_empty() || snapshot.overflow_active_count > 0
}

fn show_new_session_item(status: &TrayDaemonStatus) -> bool {
    matches!(
        status,
        TrayDaemonStatus::RunningActive { .. }
            | TrayDaemonStatus::RunningUnknown { .. }
            | TrayDaemonStatus::RunningIdle
    )
}

fn show_start_daemon_item(status: &TrayDaemonStatus) -> bool {
    matches!(status, TrayDaemonStatus::Stopped { .. })
}

#[derive(Debug, PartialEq, Eq)]
struct TraySessionMenuEntry {
    id: String,
    label: String,
    target: TraySessionTarget,
}

#[derive(Debug, PartialEq, Eq)]
struct TrayActiveMenuPlan {
    header: String,
    sessions: Vec<TraySessionMenuEntry>,
    overflow: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrayDaemonMenuAction {
    Start,
    RestartAndStop,
}

#[derive(Debug, PartialEq, Eq)]
enum TrayUpdateMenuPlan {
    Checking,
    Install(String),
    Check,
}

#[derive(Debug, PartialEq, Eq)]
struct TrayMenuPlan {
    status_label: String,
    error_label: Option<String>,
    active: Option<TrayActiveMenuPlan>,
    recent: Vec<TraySessionMenuEntry>,
    new_session_enabled: bool,
    daemon_action: TrayDaemonMenuAction,
    update: TrayUpdateMenuPlan,
}

fn tray_menu_plan(snapshot: &TraySnapshot) -> TrayMenuPlan {
    let error_label = match &snapshot.status {
        TrayDaemonStatus::Stopped { error: Some(err) } => Some(escape_menu_label(&truncate_chars(
            err,
            MAX_ERROR_LABEL_CHARS,
        ))),
        _ => None,
    };
    let active = if show_active_section(snapshot) {
        let active_total = match snapshot.status {
            TrayDaemonStatus::RunningActive { active_count }
            | TrayDaemonStatus::RunningUnknown { active_count } => active_count,
            _ => snapshot.active_sessions.len(),
        };
        let sessions = snapshot
            .active_sessions
            .iter()
            .map(|item| {
                let (id, target) = session_menu_target(MENU_SESSION_ACTIVE_PREFIX, item);
                TraySessionMenuEntry {
                    id,
                    label: escape_menu_label(&format_session_menu_label(item)),
                    target,
                }
            })
            .collect();
        let overflow = (snapshot.overflow_active_count > 0)
            .then(|| format!("… and {} more active", snapshot.overflow_active_count));
        Some(TrayActiveMenuPlan {
            header: format!("Active Tasks ({active_total})"),
            sessions,
            overflow,
        })
    } else {
        None
    };
    let recent = snapshot
        .recent_sessions
        .iter()
        .map(|item| {
            let (id, target) = session_menu_target(MENU_SESSION_RECENT_PREFIX, item);
            TraySessionMenuEntry {
                id,
                label: escape_menu_label(&format_session_menu_label(item)),
                target,
            }
        })
        .collect();
    let update = if snapshot.update_checking {
        TrayUpdateMenuPlan::Checking
    } else if let Some(version) = snapshot.available_update.as_deref() {
        TrayUpdateMenuPlan::Install(escape_menu_label(&format!(
            "Restart and Update to v{version}…"
        )))
    } else {
        TrayUpdateMenuPlan::Check
    };
    TrayMenuPlan {
        status_label: escape_menu_label(&format_status_header(&snapshot.status)),
        error_label,
        active,
        recent,
        new_session_enabled: show_new_session_item(&snapshot.status),
        daemon_action: if show_start_daemon_item(&snapshot.status) {
            TrayDaemonMenuAction::Start
        } else {
            TrayDaemonMenuAction::RestartAndStop
        },
        update,
    }
}

fn build_tray_menu(
    app: &AppHandle,
    snapshot: &TraySnapshot,
) -> Result<(Menu<Wry>, HashMap<String, TraySessionTarget>), String> {
    let plan = tray_menu_plan(snapshot);
    let mut targets = HashMap::new();
    let mut builder = MenuBuilder::new(app);

    let status_item = MenuItemBuilder::with_id("tray:status", plan.status_label)
        .enabled(false)
        .build(app)
        .map_err(|error| format!("Failed to build status menu item: {error}"))?;
    builder = builder.item(&status_item);

    if let Some(error_label) = plan.error_label {
        let error_item = MenuItemBuilder::with_id("tray:status-error", error_label)
            .enabled(false)
            .build(app)
            .map_err(|error| format!("Failed to build error menu item: {error}"))?;
        builder = builder.item(&error_item);
    }

    if let Some(active) = plan.active {
        builder = builder.item(
            &PredefinedMenuItem::separator(app)
                .map_err(|error| format!("Failed to build separator: {error}"))?,
        );
        let section = MenuItemBuilder::with_id("tray:section:active", active.header)
            .enabled(false)
            .build(app)
            .map_err(|error| format!("Failed to build active header: {error}"))?;
        builder = builder.item(&section);

        for entry in active.sessions {
            targets.insert(entry.id.clone(), entry.target);
            let menu_item = MenuItemBuilder::with_id(&entry.id, entry.label)
                .build(app)
                .map_err(|error| format!("Failed to build active session item: {error}"))?;
            builder = builder.item(&menu_item);
        }

        if let Some(overflow) = active.overflow {
            let more = MenuItemBuilder::with_id("tray:active-overflow", overflow)
                .enabled(false)
                .build(app)
                .map_err(|error| format!("Failed to build overflow item: {error}"))?;
            builder = builder.item(&more);
        }
    }

    if !plan.recent.is_empty() {
        builder = builder.item(
            &PredefinedMenuItem::separator(app)
                .map_err(|error| format!("Failed to build separator: {error}"))?,
        );
        let section = MenuItemBuilder::with_id("tray:section:recent", "Recent Sessions")
            .enabled(false)
            .build(app)
            .map_err(|error| format!("Failed to build recent header: {error}"))?;
        builder = builder.item(&section);

        for entry in plan.recent {
            targets.insert(entry.id.clone(), entry.target);
            let menu_item = MenuItemBuilder::with_id(&entry.id, entry.label)
                .build(app)
                .map_err(|error| format!("Failed to build recent session item: {error}"))?;
            builder = builder.item(&menu_item);
        }
    }

    builder = builder.item(
        &PredefinedMenuItem::separator(app)
            .map_err(|error| format!("Failed to build separator: {error}"))?,
    );
    let open_item = MenuItemBuilder::with_id(MENU_OPEN_WINDOW, "Open Qwen Code")
        .build(app)
        .map_err(|error| format!("Failed to build open item: {error}"))?;
    let new_session_item = MenuItemBuilder::with_id(MENU_NEW_SESSION, "New Session")
        .enabled(plan.new_session_enabled)
        .build(app)
        .map_err(|error| format!("Failed to build new session item: {error}"))?;
    builder = builder.item(&open_item).item(&new_session_item);

    builder = builder.item(
        &PredefinedMenuItem::separator(app)
            .map_err(|error| format!("Failed to build separator: {error}"))?,
    );
    match plan.daemon_action {
        TrayDaemonMenuAction::Start => {
            let start_item = MenuItemBuilder::with_id(MENU_START_DAEMON, "Start Local Daemon")
                .build(app)
                .map_err(|error| format!("Failed to build start daemon item: {error}"))?;
            builder = builder.item(&start_item);
        }
        TrayDaemonMenuAction::RestartAndStop => {
            let restart_item =
                MenuItemBuilder::with_id(MENU_RESTART_DAEMON, "Restart Local Daemon")
                    .build(app)
                    .map_err(|error| format!("Failed to build restart daemon item: {error}"))?;
            let stop_item = MenuItemBuilder::with_id(MENU_STOP_DAEMON, "Stop Local Daemon")
                .build(app)
                .map_err(|error| format!("Failed to build stop daemon item: {error}"))?;
            builder = builder.item(&restart_item).item(&stop_item);
        }
    }

    match plan.update {
        TrayUpdateMenuPlan::Checking => {
            let checking_item =
                MenuItemBuilder::with_id("tray:checking-updates", "Checking for Updates…")
                    .enabled(false)
                    .build(app)
                    .map_err(|error| format!("Failed to build checking updates item: {error}"))?;
            builder = builder.item(&checking_item);
        }
        TrayUpdateMenuPlan::Install(label) => {
            let update_item = MenuItemBuilder::with_id(MENU_INSTALL_UPDATE, label)
                .build(app)
                .map_err(|error| format!("Failed to build install update item: {error}"))?;
            builder = builder.item(&update_item);
        }
        TrayUpdateMenuPlan::Check => {
            let check_item = MenuItemBuilder::with_id(MENU_CHECK_UPDATES, "Check for Updates…")
                .build(app)
                .map_err(|error| format!("Failed to build check updates item: {error}"))?;
            builder = builder.item(&check_item);
        }
    }

    builder = builder.item(
        &PredefinedMenuItem::separator(app)
            .map_err(|error| format!("Failed to build separator: {error}"))?,
    );
    let quit_item = MenuItemBuilder::with_id(MENU_QUIT, "Quit Qwen Code")
        .build(app)
        .map_err(|error| format!("Failed to build quit item: {error}"))?;
    builder = builder.item(&quit_item);

    let menu = builder
        .build()
        .map_err(|error| format!("Failed to assemble tray menu: {error}"))?;
    Ok((menu, targets))
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        MENU_OPEN_WINDOW => focus_main_window(app),
        MENU_NEW_SESSION => trigger_new_session(app),
        MENU_START_DAEMON => start_daemon_from_tray(app.clone()),
        MENU_RESTART_DAEMON => restart_daemon_from_tray(app.clone()),
        MENU_STOP_DAEMON => stop_daemon_from_tray(app.clone()),
        MENU_CHECK_UPDATES => check_or_install_update_from_tray(app.clone(), true),
        MENU_INSTALL_UPDATE => check_or_install_update_from_tray(app.clone(), false),
        MENU_QUIT => request_app_exit(app.clone()),
        session_id
            if session_id.starts_with(MENU_SESSION_ACTIVE_PREFIX)
                || session_id.starts_with(MENU_SESSION_RECENT_PREFIX) =>
        {
            if let Some(target) = lookup_session_target(app, session_id) {
                open_session_in_main_window(app, &target);
            }
        }
        _ => {}
    }
}

fn lookup_session_target(app: &AppHandle, menu_id: &str) -> Option<TraySessionTarget> {
    let controller = current_controller(app)?;
    let target = lock(&controller.menu_targets).get(menu_id).cloned();
    target
}

pub(crate) fn build_open_session_script(
    session_id: &str,
    workspace_cwd: Option<&str>,
) -> Result<String, String> {
    let detail = match workspace_cwd.filter(|cwd| !cwd.is_empty()) {
        Some(cwd) => serde_json::json!({
            "sessionId": session_id,
            "workspaceCwd": cwd,
        }),
        None => serde_json::json!({
            "sessionId": session_id,
        }),
    };
    let serialized = serde_json::to_string(&detail)
        .map_err(|error| format!("Failed to serialize session navigation payload: {error}"))?;
    Ok(format!(
        "window.dispatchEvent(new CustomEvent('qwen:open-session', {{ detail: {serialized} }}));"
    ))
}

pub(crate) fn build_new_session_script() -> &'static str {
    "window.dispatchEvent(new CustomEvent('qwen:new-session'));"
}

fn window_is_on_runtime_origin(app: &AppHandle, window: &tauri::WebviewWindow) -> bool {
    let Ok(current_url) = window.url() else {
        return false;
    };
    let Ok(current_origin) = origin_of(&current_url) else {
        return false;
    };
    let state = app.state::<ApplicationState>();
    let matched = lock(&state.origin)
        .as_ref()
        .is_some_and(|runtime_origin| is_same_origin(&current_origin, runtime_origin));
    matched
}

fn open_session_in_main_window(app: &AppHandle, target: &TraySessionTarget) {
    focus_main_window(app);
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window_is_on_runtime_origin(app, &window) {
        if let Ok(script) =
            build_open_session_script(&target.session_id, target.workspace_cwd.as_deref())
        {
            let _ = window.eval(&script);
            return;
        }
    }
    let state = app.state::<ApplicationState>();
    let target_url = lock(&state.runtime).as_ref().map(|runtime| {
        runtime.authenticated_session_url(&target.session_id, target.workspace_id.as_deref())
    });
    if let Some(url) = target_url {
        let _ = window.navigate(url);
    }
}

fn trigger_new_session(app: &AppHandle) {
    focus_main_window(app);
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window_is_on_runtime_origin(app, &window) {
        let _ = window.eval(build_new_session_script());
        return;
    }
    let state = app.state::<ApplicationState>();
    let target_url = lock(&state.runtime)
        .as_ref()
        .map(|runtime| runtime.authenticated_web_url());
    if let Some(url) = target_url {
        let _ = window.navigate(url);
    }
}

fn resolve_tray_workspace(app: &AppHandle) -> Result<(std::path::PathBuf, bool), String> {
    let state = app.state::<ApplicationState>();
    if let Some(last) = lock(&state.last_workspace).clone() {
        return Ok(last);
    }
    initial_workspace(app)
}

fn show_stop_unconfirmed_error(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .message(STOP_UNCONFIRMED_START_ERROR)
            .title("Previous daemon may still be running")
            .kind(MessageDialogKind::Error)
            .blocking_show();
    });
}

const LIFECYCLE_BUSY_MESSAGE: &str =
    "Another update or local daemon action is already in progress. Try again when it finishes.";

fn show_lifecycle_busy_error(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .message(LIFECYCLE_BUSY_MESSAGE)
            .title("Local daemon action in progress")
            .kind(MessageDialogKind::Info)
            .blocking_show();
    });
}

fn start_daemon_from_tray(app: AppHandle) {
    let Some(_guard) = try_begin_lifecycle_action(&app) else {
        show_lifecycle_busy_error(&app);
        return;
    };
    let state = app.state::<ApplicationState>();
    if state.update_in_progress.load(Ordering::SeqCst)
        || state.exit_confirmed.load(Ordering::SeqCst)
    {
        return;
    }
    if state.stop_unconfirmed.load(Ordering::SeqCst) {
        show_stop_unconfirmed_error(&app);
        return;
    }
    match resolve_tray_workspace(&app) {
        Ok((workspace, create_if_missing)) => {
            let started = start_runtime_async(app.clone(), workspace, create_if_missing);
            if !started
                && app
                    .state::<ApplicationState>()
                    .stop_unconfirmed
                    .load(Ordering::SeqCst)
            {
                show_stop_unconfirmed_error(&app);
            }
            request_refresh(&app);
        }
        Err(error) => {
            tauri::async_runtime::spawn_blocking(move || {
                app.dialog()
                    .message(error)
                    .title("Failed to start local daemon")
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
            });
        }
    }
}

fn restart_daemon_from_tray(app: AppHandle) {
    let Some(action_guard) = try_begin_lifecycle_action(&app) else {
        show_lifecycle_busy_error(&app);
        return;
    };
    let state = app.state::<ApplicationState>();
    if state.update_in_progress.load(Ordering::SeqCst)
        || state.exit_confirmed.load(Ordering::SeqCst)
    {
        return;
    }
    if state.stop_unconfirmed.load(Ordering::SeqCst) {
        show_stop_unconfirmed_error(&app);
        return;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _action_guard = action_guard;
        if app
            .state::<ApplicationState>()
            .exit_confirmed
            .load(Ordering::SeqCst)
        {
            return;
        }
        let confirmed = confirm_daemon_action(
            &app,
            "Restart local daemon?",
            "Restart Daemon",
            "Restarting the local daemon will interrupt active turns.",
        );
        if !confirmed {
            return;
        }
        let stop_outcome = stop_runtime_gracefully(&app, DAEMON_GRACEFUL_STOP_TIMEOUT);
        let state = app.state::<ApplicationState>();
        *lock(&state.origin) = None;
        if state.exit_confirmed.load(Ordering::SeqCst) {
            return;
        }
        if !stop_outcome.verified() {
            crate::mark_stop_unconfirmed(&app);
            app.dialog()
                .message(
                    "The local daemon did not confirm shutdown; restart was cancelled to avoid starting a second daemon.",
                )
                .title("Local daemon did not stop")
                .kind(MessageDialogKind::Error)
                .blocking_show();
            request_refresh(&app);
            return;
        }
        match resolve_tray_workspace(&app) {
            Ok((workspace, create_if_missing)) => {
                let started = start_runtime_async(app.clone(), workspace, create_if_missing);
                if !started
                    && app
                        .state::<ApplicationState>()
                        .stop_unconfirmed
                        .load(Ordering::SeqCst)
                {
                    show_stop_unconfirmed_error(&app);
                }
            }
            Err(error) => {
                let _ = navigate_to_bootstrap(&app);
                app.dialog()
                    .message(error)
                    .title("Failed to restart local daemon")
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
            }
        }
        request_refresh(&app);
    });
}

fn stop_daemon_from_tray(app: AppHandle) {
    let Some(action_guard) = try_begin_lifecycle_action(&app) else {
        show_lifecycle_busy_error(&app);
        return;
    };
    let state = app.state::<ApplicationState>();
    if state.update_in_progress.load(Ordering::SeqCst)
        || state.exit_confirmed.load(Ordering::SeqCst)
    {
        return;
    }
    if state.stop_unconfirmed.load(Ordering::SeqCst) {
        show_stop_unconfirmed_error(&app);
        return;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _action_guard = action_guard;
        if app
            .state::<ApplicationState>()
            .exit_confirmed
            .load(Ordering::SeqCst)
        {
            return;
        }
        let confirmed = confirm_daemon_action(
            &app,
            "Stop local daemon?",
            "Stop Daemon",
            "Stopping the local daemon will interrupt active turns.",
        );
        if !confirmed {
            return;
        }
        let stop_outcome = stop_runtime_gracefully(&app, DAEMON_GRACEFUL_STOP_TIMEOUT);
        let state = app.state::<ApplicationState>();
        if state.exit_confirmed.load(Ordering::SeqCst) {
            return;
        }
        if !stop_outcome.verified() {
            crate::mark_stop_unconfirmed(&app);
            app.dialog()
                .message(
                    "The local daemon did not confirm shutdown and was not marked as stopped. Check for a lingering Qwen Code process before restarting.",
                )
                .title("Local daemon did not stop")
                .kind(MessageDialogKind::Error)
                .blocking_show();
            request_refresh(&app);
            return;
        }
        *lock(&state.origin) = None;
        *lock(&state.last_error) = None;
        state.manually_stopped.store(true, Ordering::SeqCst);
        let _ = navigate_to_bootstrap(&app);
        request_refresh(&app);
    });
}

fn check_or_install_update_from_tray(app: AppHandle, require_idle_confirmation: bool) {
    let Some(controller) = current_controller(&app) else {
        return;
    };
    let state = app.state::<ApplicationState>();
    if state.update_in_progress.load(Ordering::SeqCst)
        || state.lifecycle_action.load(Ordering::SeqCst)
        || state.exit_confirmed.load(Ordering::SeqCst)
    {
        return;
    }
    if state.stop_unconfirmed.load(Ordering::SeqCst) {
        show_stop_unconfirmed_error(&app);
        return;
    }
    if controller
        .update_checking
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    controller.request_refresh();

    tauri::async_runtime::spawn(async move {
        if updates_disabled() {
            controller.update_checking.store(false, Ordering::SeqCst);
            controller.request_refresh();
            let _ = tauri::async_runtime::spawn_blocking({
                let app = app.clone();
                move || {
                    app.dialog()
                        .message("Desktop updates are disabled in this environment.")
                        .title("Qwen Code update")
                        .kind(MessageDialogKind::Info)
                        .blocking_show();
                }
            })
            .await;
            return;
        }

        let check_result = check_for_update(&app).await;
        controller.update_checking.store(false, Ordering::SeqCst);

        match check_result {
            Ok(UpdateCheckResult::Available(update)) => {
                let version = update.version.clone();
                controller.set_available_update(Some(version.clone()));
                match crate::lifecycle_gate::confirm_and_install_update(
                    &app,
                    update,
                    require_idle_confirmation,
                )
                .await
                {
                    Ok(UpdateInstallOutcome::Installed | UpdateInstallOutcome::Cancelled) => {}
                    Ok(UpdateInstallOutcome::AlreadyInProgress) => {
                        let _ = tauri::async_runtime::spawn_blocking({
                            let app = app.clone();
                            move || {
                                app.dialog()
                                    .message(
                                        "Another update or local daemon action is already in progress.",
                                    )
                                    .title("Qwen Code update")
                                    .kind(MessageDialogKind::Info)
                                    .blocking_show();
                            }
                        })
                        .await;
                    }
                    Err(error) => {
                        let _ = tauri::async_runtime::spawn_blocking({
                            let app = app.clone();
                            move || {
                                app.dialog()
                                    .message(format!(
                                        "Qwen Code Desktop {version} could not be installed.\n\n{error}"
                                    ))
                                    .title("Qwen Code update failed")
                                    .kind(MessageDialogKind::Error)
                                    .blocking_show();
                            }
                        })
                        .await;
                    }
                }
            }
            Ok(result) => {
                let Some(notice) = update_check_notice(&result) else {
                    return;
                };
                controller.set_available_update(None);
                let (title, message) =
                    update_check_notice_dialog(notice, env!("CARGO_PKG_VERSION"));
                let _ = tauri::async_runtime::spawn_blocking({
                    let app = app.clone();
                    move || {
                        app.dialog()
                            .message(message)
                            .title(title)
                            .kind(MessageDialogKind::Info)
                            .blocking_show();
                    }
                })
                .await;
            }
            Err(error) => {
                controller.request_refresh();
                let _ = tauri::async_runtime::spawn_blocking({
                    let app = app.clone();
                    move || {
                        app.dialog()
                            .message(error)
                            .title("Update check failed")
                            .kind(MessageDialogKind::Error)
                            .blocking_show();
                    }
                })
                .await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        build_new_session_script, build_open_session_script, build_tray_snapshot, cache_update_for,
        escape_menu_label, format_macos_title, format_session_menu_label, format_status_header,
        format_tooltip, is_cached_active_fresh, running_unknown_snapshot, snapshot_from_probe,
        to_tray_session_item, tray_menu_plan, CachedActiveUpdate, SnapshotCacheFlow,
        TrayActiveMenuPlan, TrayDaemonMenuAction, TrayDaemonStatus, TrayMenuPlan, TraySessionItem,
        TraySessionKind, TraySnapshot, TrayUpdateMenuPlan, CACHE_FRESHNESS, MAX_ACTIVE_SESSIONS,
        MAX_MENU_TITLE_CHARS, MAX_RECENT_SESSIONS, MENU_SESSION_ACTIVE_PREFIX,
        MENU_SESSION_RECENT_PREFIX,
    };
    use crate::lifecycle_gate::{ActiveWorkSummary, CatalogSessionEntry, DaemonHealthSnapshot};
    use std::time::Duration;

    fn make_session(
        id: &str,
        title: Option<&str>,
        cwd: &str,
        recency: &str,
        active: bool,
    ) -> CatalogSessionEntry {
        CatalogSessionEntry {
            session_id: id.to_string(),
            workspace_cwd: Some(cwd.to_string()),
            display_name: title.map(str::to_string),
            has_active_prompt: active,
            recency_at: Some(recency.to_string()),
            ..CatalogSessionEntry::default()
        }
    }

    #[test]
    fn build_tray_snapshot_partitions_caps_and_counts_overflow() {
        let mut sessions = Vec::new();
        for i in 1..=7 {
            sessions.push(make_session(
                &format!("act-{i}"),
                Some(&format!("Active Task {i}")),
                "/repo-a",
                &format!("2026-12-22T10:0{i}:00.000Z"),
                true,
            ));
        }
        for i in 1..=6 {
            let mut recent = make_session(
                &format!("rec-{i}"),
                Some(&format!("Recent Task {i}")),
                "/repo-a",
                &format!("2026-12-22T09:0{i}:00.000Z"),
                false,
            );
            recent.has_turn_error = i == 6;
            sessions.push(recent);
        }
        // Archived sessions must never appear.
        let mut archived = make_session(
            "arch-1",
            Some("Archived"),
            "/repo-a",
            "2026-12-22T12:00:00.000Z",
            true,
        );
        archived.is_archived = true;
        sessions.push(archived);

        let health = DaemonHealthSnapshot {
            status: "ok".to_string(),
            sessions: 13,
            active_prompts: 7,
            active_work: true,
            channel_alive: true,
            ..DaemonHealthSnapshot::default()
        };

        let (snapshot, summary) =
            build_tray_snapshot(&health, &sessions, Some("0.31.0".to_string()), false, false);

        assert_eq!(
            snapshot.status,
            TrayDaemonStatus::RunningActive { active_count: 7 }
        );
        assert_eq!(snapshot.active_sessions.len(), MAX_ACTIVE_SESSIONS);
        assert_eq!(snapshot.overflow_active_count, 2);
        assert_eq!(snapshot.active_sessions[0].session_id, "act-7");
        assert_eq!(snapshot.active_sessions[4].session_id, "act-3");
        assert_eq!(MAX_RECENT_SESSIONS, 5);
        assert_eq!(snapshot.recent_sessions.len(), 5);
        assert_eq!(snapshot.recent_sessions[0].session_id, "rec-6");
        assert_eq!(
            snapshot.recent_sessions[0].kind,
            TraySessionKind::RecentFailed
        );
        assert_eq!(
            snapshot.recent_sessions[1].kind,
            TraySessionKind::RecentCompleted
        );
        // Single workspace should not add workspace tags.
        assert!(snapshot.active_sessions[0].workspace_label.is_none());
        assert_eq!(summary.active_count, 7);
        assert_eq!(summary.active_titles.len(), 3);
    }

    #[test]
    fn build_tray_snapshot_tags_workspace_basename_when_multiple_workspaces_exist() {
        let mut waiting = make_session(
            "s-wait",
            Some("Need approval"),
            "/Users/dev/alpha-repo",
            "2026-12-22T10:02:00.000Z",
            false,
        );
        waiting.is_waiting_for_permission = true;

        let mut bg = make_session(
            "s-bg",
            None,
            "/Users/dev/beta-repo",
            "2026-12-22T10:01:00.000Z",
            false,
        );
        bg.has_running_background_tasks = true;

        let health = DaemonHealthSnapshot {
            status: "ok".to_string(),
            sessions: 2,
            pending_permissions: 1,
            active_work: true,
            ..DaemonHealthSnapshot::default()
        };

        let (snapshot, _) = build_tray_snapshot(&health, &[waiting, bg], None, false, false);
        assert_eq!(snapshot.active_sessions.len(), 2);
        assert_eq!(
            snapshot.active_sessions[0].kind,
            TraySessionKind::WaitingForInput
        );
        assert_eq!(
            snapshot.active_sessions[0].workspace_label.as_deref(),
            Some("alpha-repo")
        );
        assert_eq!(
            format_session_menu_label(&snapshot.active_sessions[0]),
            "◆ Need approval (waiting) [alpha-repo]"
        );
        assert_eq!(
            snapshot.active_sessions[1].kind,
            TraySessionKind::BackgroundTask
        );
        assert_eq!(
            format_session_menu_label(&snapshot.active_sessions[1]),
            "● Session s-bg (bg) [beta-repo]"
        );
    }

    #[test]
    fn unknown_activity_sessions_are_active_not_recent() {
        let mut session = make_session(
            "s-unknown",
            Some("Investigate sync"),
            "/repo-a",
            "2026-12-22T10:02:00.000Z",
            false,
        );
        session.active_work_state = Some("unknown".to_string());
        let health = DaemonHealthSnapshot {
            status: "ok".to_string(),
            sessions: 1,
            active_work: true,
            ..DaemonHealthSnapshot::default()
        };

        let (snapshot, summary) = build_tray_snapshot(&health, &[session], None, false, false);
        assert_eq!(
            snapshot.status,
            TrayDaemonStatus::RunningActive { active_count: 1 }
        );
        assert_eq!(snapshot.active_sessions.len(), 1);
        assert_eq!(
            snapshot.active_sessions[0].kind,
            TraySessionKind::ActivityUnknown
        );
        assert!(snapshot.recent_sessions.is_empty());
        assert_eq!(summary.active_titles, vec!["Investigate sync"]);
        assert_eq!(
            format_session_menu_label(&snapshot.active_sessions[0]),
            "● Investigate sync (unknown)"
        );
    }

    #[test]
    fn incomplete_activity_renders_unknown_status_in_tray() {
        let session = make_session(
            "s-active",
            Some("Running task"),
            "/repo-a",
            "2026-12-22T10:02:00.000Z",
            true,
        );
        let health = DaemonHealthSnapshot {
            status: "degraded".to_string(),
            reason: Some("acp_channel_quarantined".to_string()),
            sessions: 1,
            active_prompts: 1,
            active_work: true,
            active_work_reporting: Some("partial".to_string()),
            active_work_stale_ms: Some(1200),
            ..DaemonHealthSnapshot::default()
        };
        let (snapshot, summary) = build_tray_snapshot(&health, &[session], None, false, true);
        assert_eq!(
            snapshot.status,
            TrayDaemonStatus::RunningUnknown { active_count: 1 }
        );
        assert!(summary.probe_incomplete);
        assert_eq!(
            format_status_header(&snapshot.status),
            "Daemon: Running · activity unknown"
        );
        assert_eq!(
            format_tooltip(&snapshot),
            "Qwen Code — Running · activity unknown"
        );
        assert_eq!(format_macos_title(&snapshot.status), "?");

        let idle_unknown = build_tray_snapshot(
            &DaemonHealthSnapshot {
                status: "ok".to_string(),
                ..DaemonHealthSnapshot::default()
            },
            &[],
            None,
            false,
            true,
        )
        .0;
        assert_eq!(
            idle_unknown.status,
            TrayDaemonStatus::RunningUnknown { active_count: 0 }
        );
    }

    #[test]
    fn active_prompt_ranks_between_waiting_and_background_with_label() {
        let mut waiting = make_session(
            "s-wait",
            Some("Waiting"),
            "/repo",
            "2026-12-22T08:00:00.000Z",
            false,
        );
        waiting.is_waiting_for_permission = true;
        let prompt = make_session(
            "s-prompt",
            Some("Running prompt"),
            "/repo",
            "2026-12-22T09:00:00.000Z",
            true,
        );
        let mut background = make_session(
            "s-bg",
            Some("Background"),
            "/repo",
            "2026-12-22T10:00:00.000Z",
            false,
        );
        background.has_running_background_tasks = true;
        let health = DaemonHealthSnapshot {
            status: "ok".to_string(),
            sessions: 3,
            active_prompts: 1,
            active_work: true,
            ..DaemonHealthSnapshot::default()
        };
        let (snapshot, _) =
            build_tray_snapshot(&health, &[background, prompt, waiting], None, false, false);
        let ids: Vec<_> = snapshot
            .active_sessions
            .iter()
            .map(|item| item.session_id.as_str())
            .collect();
        assert_eq!(ids, vec!["s-wait", "s-prompt", "s-bg"]);
        assert_eq!(
            snapshot.active_sessions[1].kind,
            TraySessionKind::ActivePrompt
        );
        assert_eq!(
            format_session_menu_label(&snapshot.active_sessions[1]),
            "● Running prompt"
        );
    }

    #[test]
    fn session_menu_ids_include_workspace_identity_for_both_sections() {
        let mut a = make_session(
            "shared",
            Some("A"),
            "/ws-a",
            "2026-12-22T10:00:00.000Z",
            true,
        );
        a.workspace_id = Some("ws-a".to_string());
        let mut b = make_session(
            "shared",
            Some("B"),
            "/ws-b",
            "2026-12-22T10:00:00.000Z",
            true,
        );
        b.workspace_id = Some("ws-b".to_string());
        let mut recent_a = a.clone();
        recent_a.has_active_prompt = false;
        recent_a.workspace_id = Some(String::new());
        let mut recent_b = b.clone();
        recent_b.has_active_prompt = false;
        recent_b.workspace_id = Some(String::new());
        let (snapshot, _) = build_tray_snapshot(
            &DaemonHealthSnapshot {
                status: "ok".to_string(),
                sessions: 4,
                active_prompts: 2,
                active_work: true,
                active_work_reporting: Some("full".to_string()),
                ..DaemonHealthSnapshot::default()
            },
            &[a, b, recent_a, recent_b],
            None,
            false,
            false,
        );
        let plan = tray_menu_plan(&snapshot);
        let active = plan.active.expect("active section").sessions;
        let targets: std::collections::HashMap<_, _> = active
            .into_iter()
            .chain(plan.recent)
            .map(|entry| (entry.id, entry.target))
            .collect();
        assert_eq!(targets.len(), 4, "duplicate menu IDs overwrote targets");
        for name in ["ws-a", "ws-b"] {
            let active = &targets[&format!("{MENU_SESSION_ACTIVE_PREFIX}4:{name}:shared")];
            assert_eq!(active.workspace_id.as_deref(), Some(name));
            let cwd = format!("/{name}");
            let recent = &targets[&format!("{MENU_SESSION_RECENT_PREFIX}5:{cwd}:shared")];
            assert_eq!(recent.workspace_cwd.as_deref(), Some(cwd.as_str()));
        }
    }

    #[test]
    fn cached_active_work_freshness_is_bounded() {
        assert!(is_cached_active_fresh(CACHE_FRESHNESS));
        assert!(!is_cached_active_fresh(
            CACHE_FRESHNESS + Duration::from_millis(1)
        ));
    }

    #[test]
    fn waiting_sessions_rank_before_newer_background_sessions() {
        let mut sessions = vec![make_session(
            "waiting-oldest",
            Some("Need approval"),
            "/repo-a",
            "2026-12-22T08:00:00.000Z",
            false,
        )];
        sessions[0].is_waiting_for_permission = true;
        for i in 1..=MAX_ACTIVE_SESSIONS {
            sessions.push(make_session(
                &format!("bg-{i}"),
                Some(&format!("Background {i}")),
                "/repo-a",
                &format!("2026-12-22T10:0{i}:00.000Z"),
                false,
            ));
            let last = sessions.last_mut().expect("session");
            last.has_running_background_tasks = true;
        }
        let health = DaemonHealthSnapshot {
            status: "ok".to_string(),
            sessions: sessions.len(),
            active_work: true,
            active_work_reporting: Some("full".to_string()),
            ..DaemonHealthSnapshot::default()
        };
        let (snapshot, _) = build_tray_snapshot(&health, &sessions, None, false, false);
        assert_eq!(snapshot.active_sessions.len(), MAX_ACTIVE_SESSIONS);
        assert_eq!(snapshot.active_sessions[0].session_id, "waiting-oldest");
        assert_eq!(
            snapshot.active_sessions[0].kind,
            TraySessionKind::WaitingForInput
        );
        assert_eq!(snapshot.overflow_active_count, 1);
    }

    #[test]
    fn health_floor_count_survives_empty_catalog_for_overflow() {
        let health = DaemonHealthSnapshot {
            status: "ok".to_string(),
            active_prompts: 2,
            active_work: true,
            active_work_reporting: Some("full".to_string()),
            ..DaemonHealthSnapshot::default()
        };
        let (snapshot, _) = build_tray_snapshot(&health, &[], None, false, false);
        assert_eq!(
            snapshot.status,
            TrayDaemonStatus::RunningActive { active_count: 2 }
        );
        assert!(snapshot.active_sessions.is_empty());
        assert_eq!(snapshot.overflow_active_count, 2);
    }

    #[test]
    fn probe_failure_snapshot_is_unknown_with_empty_lists_and_keeps_update_state() {
        let snapshot = running_unknown_snapshot(Some("0.32.0".to_string()), true);
        assert_eq!(
            snapshot.status,
            TrayDaemonStatus::RunningUnknown { active_count: 0 }
        );
        assert!(snapshot.active_sessions.is_empty());
        assert!(snapshot.recent_sessions.is_empty());
        assert_eq!(snapshot.overflow_active_count, 0);
        assert_eq!(snapshot.available_update.as_deref(), Some("0.32.0"));
        assert!(snapshot.update_checking);
    }

    #[test]
    fn unsupported_activity_sessions_are_shown_as_unknown_not_recent() {
        let mut session = make_session(
            "s-unsupported",
            Some("Legacy child"),
            "/repo-a",
            "2026-12-22T10:02:00.000Z",
            false,
        );
        session.active_work_state = Some("unsupported".to_string());
        let health = DaemonHealthSnapshot {
            status: "ok".to_string(),
            sessions: 1,
            active_work_reporting: Some("partial".to_string()),
            ..DaemonHealthSnapshot::default()
        };
        let (snapshot, summary) = build_tray_snapshot(&health, &[session], None, false, true);
        assert_eq!(snapshot.active_sessions.len(), 1);
        assert_eq!(
            snapshot.active_sessions[0].kind,
            TraySessionKind::ActivityUnknown
        );
        assert!(snapshot.recent_sessions.is_empty());
        assert_eq!(summary.active_titles, vec!["Legacy child"]);
    }

    #[test]
    fn menu_labels_escape_muda_mnemonics() {
        assert_eq!(
            escape_menu_label("Fix R&D && ship <alpha>"),
            "Fix R&&D &&&& ship <alpha>"
        );
    }

    #[test]
    fn status_tooltip_and_macos_title_cover_all_daemon_states() {
        let active_status = TrayDaemonStatus::RunningActive { active_count: 3 };
        assert_eq!(
            format_status_header(&active_status),
            "Daemon: Running · 3 active tasks"
        );
        assert_eq!(format_macos_title(&active_status), "3");

        let unknown_status = TrayDaemonStatus::RunningUnknown { active_count: 2 };
        assert_eq!(
            format_status_header(&unknown_status),
            "Daemon: Running · activity unknown"
        );
        assert_eq!(format_macos_title(&unknown_status), "?");

        let idle_status = TrayDaemonStatus::RunningIdle;
        assert_eq!(format_status_header(&idle_status), "Daemon: Idle");
        assert_eq!(format_macos_title(&idle_status), "");

        let starting_status = TrayDaemonStatus::Starting;
        assert_eq!(format_status_header(&starting_status), "Daemon: Starting…");
        assert_eq!(format_macos_title(&starting_status), "…");

        let snapshot = |status| TraySnapshot {
            status,
            active_sessions: Vec::new(),
            overflow_active_count: 0,
            recent_sessions: Vec::new(),
            available_update: None,
            update_checking: false,
        };
        assert_eq!(
            format_tooltip(&snapshot(TrayDaemonStatus::Starting)),
            "Qwen Code — Starting daemon…"
        );
        assert_eq!(
            format_tooltip(&snapshot(active_status.clone())),
            "Qwen Code — Running · 3 active tasks"
        );
        assert_eq!(
            format_tooltip(&snapshot(unknown_status.clone())),
            "Qwen Code — Running · activity unknown"
        );
        assert_eq!(
            format_tooltip(&snapshot(TrayDaemonStatus::RunningIdle)),
            "Qwen Code — Idle"
        );
        let stopped_snapshot = snapshot(TrayDaemonStatus::Stopped {
            error: Some("port bind failed".to_string()),
        });
        assert_eq!(
            format_status_header(&stopped_snapshot.status),
            "Daemon: Stopped"
        );
        assert_eq!(
            format_tooltip(&stopped_snapshot),
            "Qwen Code — Stopped (port bind failed)"
        );
        assert_eq!(format_macos_title(&stopped_snapshot.status), "");
        let stopped_without_error = snapshot(TrayDaemonStatus::Stopped { error: None });
        assert_eq!(
            format_tooltip(&stopped_without_error),
            "Qwen Code — Daemon stopped"
        );
        assert_eq!(format_macos_title(&stopped_without_error.status), "");
    }

    #[test]
    fn tray_menu_plan_pins_sections_actions_and_update_rows() {
        let base = |status| TraySnapshot {
            status,
            active_sessions: Vec::new(),
            overflow_active_count: 0,
            recent_sessions: Vec::new(),
            available_update: None,
            update_checking: false,
        };
        assert_eq!(
            tray_menu_plan(&base(TrayDaemonStatus::RunningIdle)),
            TrayMenuPlan {
                status_label: "Daemon: Idle".to_string(),
                error_label: None,
                active: None,
                recent: Vec::new(),
                new_session_enabled: true,
                daemon_action: TrayDaemonMenuAction::RestartAndStop,
                update: TrayUpdateMenuPlan::Check,
            }
        );

        let mut overflow_snapshot = base(TrayDaemonStatus::RunningActive { active_count: 3 });
        overflow_snapshot.overflow_active_count = 3;
        let overflow_plan = tray_menu_plan(&overflow_snapshot);
        assert_eq!(
            overflow_plan.status_label,
            "Daemon: Running · 3 active tasks"
        );
        assert_eq!(
            overflow_plan.active,
            Some(TrayActiveMenuPlan {
                header: "Active Tasks (3)".to_string(),
                sessions: Vec::new(),
                overflow: Some("… and 3 more active".to_string()),
            })
        );
        assert!(overflow_plan.new_session_enabled);
        assert_eq!(
            overflow_plan.daemon_action,
            TrayDaemonMenuAction::RestartAndStop
        );

        let item = TraySessionItem {
            session_id: "s-1".to_string(),
            workspace_id: Some("ws-1".to_string()),
            workspace_cwd: Some("/repo-a".to_string()),
            title: "Review R&D".to_string(),
            workspace_label: Some("repo-a".to_string()),
            kind: TraySessionKind::ActivePrompt,
        };
        let mut active_snapshot = base(TrayDaemonStatus::RunningIdle);
        active_snapshot.active_sessions = vec![item.clone()];
        let active_plan = tray_menu_plan(&active_snapshot);
        let active = active_plan.active.expect("active section");
        assert_eq!(active.header, "Active Tasks (1)");
        assert_eq!(active.overflow, None);
        assert_eq!(active.sessions.len(), 1);
        assert!(active.sessions[0]
            .id
            .starts_with(MENU_SESSION_ACTIVE_PREFIX));
        assert_eq!(active.sessions[0].label, "● Review R&&D [repo-a]");
        assert_eq!(active.sessions[0].target.session_id, "s-1");
        assert_eq!(
            active.sessions[0].target.workspace_id.as_deref(),
            Some("ws-1")
        );

        let mut recent_snapshot = base(TrayDaemonStatus::Stopped { error: None });
        recent_snapshot.recent_sessions = vec![TraySessionItem {
            kind: TraySessionKind::RecentCompleted,
            ..item
        }];
        let recent_plan = tray_menu_plan(&recent_snapshot);
        assert_eq!(recent_plan.status_label, "Daemon: Stopped");
        assert_eq!(recent_plan.error_label, None);
        assert_eq!(recent_plan.recent.len(), 1);
        assert!(recent_plan.recent[0]
            .id
            .starts_with(MENU_SESSION_RECENT_PREFIX));
        assert_eq!(recent_plan.recent[0].label, "✓ Review R&&D [repo-a]");
        assert!(!recent_plan.new_session_enabled);
        assert_eq!(recent_plan.daemon_action, TrayDaemonMenuAction::Start);

        let stopped_with_error = tray_menu_plan(&base(TrayDaemonStatus::Stopped {
            error: Some("port bind failed".to_string()),
        }));
        assert_eq!(
            stopped_with_error.error_label.as_deref(),
            Some("port bind failed")
        );
        assert_eq!(
            stopped_with_error.daemon_action,
            TrayDaemonMenuAction::Start
        );

        let mut checking_snapshot = base(TrayDaemonStatus::Starting);
        checking_snapshot.update_checking = true;
        checking_snapshot.available_update = Some("0.32.0".to_string());
        let checking_plan = tray_menu_plan(&checking_snapshot);
        assert_eq!(checking_plan.update, TrayUpdateMenuPlan::Checking);
        assert!(!checking_plan.new_session_enabled);
        assert_eq!(
            checking_plan.daemon_action,
            TrayDaemonMenuAction::RestartAndStop
        );

        let mut install_snapshot = base(TrayDaemonStatus::RunningUnknown { active_count: 1 });
        install_snapshot.available_update = Some("0.32.0".to_string());
        let install_plan = tray_menu_plan(&install_snapshot);
        assert_eq!(
            install_plan.status_label,
            "Daemon: Running · activity unknown"
        );
        assert_eq!(
            install_plan.update,
            TrayUpdateMenuPlan::Install("Restart and Update to v0.32.0…".to_string())
        );
        assert!(install_plan.new_session_enabled);
    }

    #[test]
    fn long_session_titles_are_truncated_to_the_menu_limit() {
        let long_title = "长标题".repeat(30);
        let session = make_session(
            "long",
            Some(&long_title),
            "/repo",
            "2026-12-22T10:02:00.000Z",
            true,
        );
        let item = to_tray_session_item(&session, false, true);
        let expected = format!(
            "{}…",
            long_title
                .chars()
                .take(MAX_MENU_TITLE_CHARS - 1)
                .collect::<String>()
        );
        assert_eq!(item.title, expected);
        assert_eq!(item.title.chars().count(), MAX_MENU_TITLE_CHARS);

        let short = make_session(
            "short",
            Some("短标题"),
            "/repo",
            "2026-12-22T10:02:00.000Z",
            true,
        );
        assert_eq!(to_tray_session_item(&short, false, true).title, "短标题");
    }

    #[test]
    fn open_session_and_new_session_scripts_escape_special_characters() {
        let script = build_open_session_script("sess'\"</script>", Some("/tmp/a'b"))
            .expect("serialize open session script");
        assert!(script.starts_with("window.dispatchEvent(new CustomEvent('qwen:open-session',"));
        assert!(script.contains(r#"\"</script>"#));
        assert!(script.contains("/tmp/a'b"));

        assert!(script.contains("\"sessionId\":"));
        assert!(script.contains("\"workspaceCwd\":"));
        let no_ws = build_open_session_script("sess-1", None).expect("serialize script");
        assert!(no_ws.contains("\"sessionId\":"));
        assert!(!no_ws.contains("workspaceCwd"));

        assert_eq!(
            build_new_session_script(),
            "window.dispatchEvent(new CustomEvent('qwen:new-session'));"
        );
    }

    #[test]
    fn recent_session_labels_show_success_and_error_markers() {
        let ok_item = TraySessionItem {
            session_id: "1".to_string(),
            workspace_id: None,
            workspace_cwd: None,
            title: "Ship release".to_string(),
            workspace_label: None,
            kind: TraySessionKind::RecentCompleted,
        };
        let err_item = TraySessionItem {
            kind: TraySessionKind::RecentFailed,
            ..ok_item.clone()
        };
        assert_eq!(format_session_menu_label(&ok_item), "✓ Ship release");
        assert_eq!(format_session_menu_label(&err_item), "✕ Ship release");
    }

    #[test]
    fn snapshot_cache_updates_keep_only_on_probe_failure() {
        let summary = ActiveWorkSummary {
            active_count: 2,
            active_titles: vec!["Active task".to_string()],
            probe_incomplete: false,
        };
        for flow in [
            SnapshotCacheFlow::NoState,
            SnapshotCacheFlow::Starting,
            SnapshotCacheFlow::NoCredentials,
        ] {
            assert_eq!(
                cache_update_for(flow, summary.clone()),
                CachedActiveUpdate::Clear,
                "{flow:?}"
            );
        }
        assert_eq!(
            cache_update_for(SnapshotCacheFlow::ProbeFailed, summary.clone()),
            CachedActiveUpdate::Keep
        );
        assert_eq!(
            cache_update_for(SnapshotCacheFlow::Probed, summary.clone()),
            CachedActiveUpdate::Set(summary)
        );
        assert!(is_cached_active_fresh(CACHE_FRESHNESS));
        assert!(!is_cached_active_fresh(
            CACHE_FRESHNESS + Duration::from_millis(1)
        ));

        let failed = snapshot_from_probe(Err(()), None, false);
        assert_eq!(failed.1, CachedActiveUpdate::Keep);
        assert_eq!(
            failed.0.status,
            TrayDaemonStatus::RunningUnknown { active_count: 0 }
        );
        let probed = snapshot_from_probe(
            Ok(crate::lifecycle_gate::DaemonProbeSnapshot {
                health: DaemonHealthSnapshot {
                    status: "ok".to_string(),
                    active_work_reporting: Some("full".to_string()),
                    ..DaemonHealthSnapshot::default()
                },
                sessions: Vec::new(),
                incomplete: false,
            }),
            None,
            false,
        );
        assert_eq!(probed.0.status, TrayDaemonStatus::RunningIdle);
        assert!(matches!(probed.1, CachedActiveUpdate::Set(_)));
    }
}
