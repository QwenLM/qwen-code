use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use tauri_plugin_updater::Update;
use url::Url;

use crate::{
    hide_main_window, lock, runtime_credentials, save_window_state, start_runtime_async,
    stop_runtime_gracefully, tray, ApplicationState, STOP_UNCONFIRMED_START_ERROR,
};

pub(crate) const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
pub(crate) const CATALOG_TIMEOUT: Duration = Duration::from_secs(8);
pub(crate) const DAEMON_GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_CATALOG_PAGES: usize = 5;
const MAX_DIALOG_TITLES: usize = 3;
const MAX_DIALOG_TITLE_CHARS: usize = 48;

pub(crate) const KEEP_RUNNING_IN_TRAY_LABEL: &str = "Keep Running in Tray";
pub(crate) const QUIT_ANYWAY_LABEL: &str = "Quit Anyway";
pub(crate) const CANCEL_LABEL: &str = "Cancel";

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DaemonHealthSnapshot {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub sessions: usize,
    #[serde(default)]
    pub pending_permissions: usize,
    #[serde(default)]
    pub active_prompts: usize,
    #[serde(default)]
    pub active_work: bool,
    #[serde(default)]
    pub active_work_reporting: Option<String>,
    #[serde(default)]
    pub active_work_stale_ms: Option<u64>,
    #[serde(default)]
    pub channel_alive: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogSessionEntry {
    pub session_id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_cwd: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub has_active_prompt: bool,
    #[serde(default)]
    pub pending_prompt_count: usize,
    #[serde(default)]
    pub active_work_state: Option<String>,
    #[serde(default)]
    pub has_running_background_tasks: bool,
    #[serde(default)]
    pub is_waiting_for_permission: bool,
    #[serde(default)]
    pub is_waiting_for_user_question: bool,
    #[serde(default)]
    pub has_turn_error: bool,
    #[serde(default)]
    pub is_archived: bool,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub recency_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SessionCatalogResponse {
    workspaces: Vec<SessionCatalogWorkspace>,
    #[serde(default)]
    error: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionCatalogWorkspace {
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    sessions: Vec<CatalogSessionEntry>,
    #[serde(default)]
    error: Option<serde_json::Value>,
    #[serde(default)]
    next_cursor: Option<String>,
    #[serde(default)]
    live_merge_failed: bool,
    #[serde(default)]
    truncated: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SessionCatalogFetch {
    pub sessions: Vec<CatalogSessionEntry>,
    pub incomplete: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ActiveWorkSummary {
    pub active_count: usize,
    pub active_titles: Vec<String>,
    pub probe_incomplete: bool,
}

impl ActiveWorkSummary {
    pub(crate) fn needs_warning(&self) -> bool {
        self.active_count > 0 || self.probe_incomplete
    }
}

#[derive(Debug, Clone)]
pub(crate) struct DaemonProbeSnapshot {
    pub health: DaemonHealthSnapshot,
    pub sessions: Vec<CatalogSessionEntry>,
    pub incomplete: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ExitDecision {
    KeepInTray,
    QuitAnyway,
    Cancel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UpdateInstallOutcome {
    Installed,
    Cancelled,
    AlreadyInProgress,
}

struct AtomicFlagReset<'a>(&'a AtomicBool);

impl Drop for AtomicFlagReset<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub(crate) struct LifecycleActionGuard(Arc<AtomicBool>);

impl Drop for LifecycleActionGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub(crate) fn try_begin_lifecycle_action(app: &AppHandle) -> Option<LifecycleActionGuard> {
    let state = app.state::<ApplicationState>();
    try_begin_lifecycle_action_flag(&state.lifecycle_action)
}

fn try_begin_lifecycle_action_flag(flag: &Arc<AtomicBool>) -> Option<LifecycleActionGuard> {
    flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .ok()
        .map(|_| LifecycleActionGuard(Arc::clone(flag)))
}

pub(crate) fn is_session_active(session: &CatalogSessionEntry) -> bool {
    if session.is_archived {
        return false;
    }
    session.has_active_prompt
        || session.pending_prompt_count > 0
        || session.has_running_background_tasks
        || session.is_waiting_for_permission
        || session.is_waiting_for_user_question
        || matches!(
            session.active_work_state.as_deref(),
            Some("active" | "unknown" | "unsupported")
        )
}

pub(crate) fn compute_active_task_count(
    health: &DaemonHealthSnapshot,
    active_session_count: usize,
) -> usize {
    let signal_floor = if health.active_work || health.pending_permissions > 0 {
        1
    } else {
        0
    };
    health
        .active_prompts
        .max(active_session_count)
        .max(signal_floor)
}

pub(crate) fn session_urgency_rank(session: &CatalogSessionEntry) -> u8 {
    if session.is_waiting_for_permission || session.is_waiting_for_user_question {
        0
    } else if session.has_active_prompt || session.pending_prompt_count > 0 {
        1
    } else {
        2
    }
}

pub(crate) fn claim_commit(flag: &AtomicBool) -> bool {
    !flag.swap(true, Ordering::SeqCst)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UpdateStopGuard {
    Proceed,
    Reject,
    RollbackClaimAndReject,
}

pub(crate) fn update_stop_guard(
    stop_unconfirmed: bool,
    exit_confirmed_claimed: bool,
) -> UpdateStopGuard {
    if !stop_unconfirmed {
        UpdateStopGuard::Proceed
    } else if exit_confirmed_claimed {
        UpdateStopGuard::RollbackClaimAndReject
    } else {
        UpdateStopGuard::Reject
    }
}

pub(crate) fn update_commit_blocks_user_exit(
    exit_confirmed: bool,
    update_in_progress: bool,
) -> bool {
    exit_confirmed && update_in_progress
}

#[cfg(any(not(target_os = "macos"), test))]
pub(crate) fn should_prevent_window_close(
    exit_confirmed: bool,
    daemon_present: bool,
    stop_unconfirmed: bool,
) -> bool {
    exit_confirmed || daemon_present || stop_unconfirmed
}

pub(crate) fn update_failure_recovery(
    exit_confirmed: &AtomicBool,
    had_daemon: bool,
    recovery_workspace: Option<(std::path::PathBuf, bool)>,
) -> Option<(std::path::PathBuf, bool)> {
    exit_confirmed.store(false, Ordering::SeqCst);
    daemon_recovery_workspace(had_daemon, recovery_workspace)
}

fn daemon_recovery_workspace(
    had_daemon: bool,
    recovery_workspace: Option<(std::path::PathBuf, bool)>,
) -> Option<(std::path::PathBuf, bool)> {
    if had_daemon {
        recovery_workspace
    } else {
        None
    }
}

pub(crate) fn update_confirmation_required(
    active_work: Option<&ActiveWorkSummary>,
    require_idle_confirmation: bool,
) -> bool {
    active_work.is_some_and(ActiveWorkSummary::needs_warning) || require_idle_confirmation
}

pub(crate) fn session_recency_key(session: &CatalogSessionEntry) -> &str {
    session
        .recency_at
        .as_deref()
        .or(session.updated_at.as_deref())
        .or(session.created_at.as_deref())
        .unwrap_or("")
}

pub(crate) fn session_display_title(session: &CatalogSessionEntry) -> String {
    if let Some(name) = session
        .display_name
        .as_deref()
        .map(collapse_whitespace)
        .filter(|value| !value.is_empty())
    {
        return name;
    }
    let short_id: String = session.session_id.chars().take(8).collect();
    if short_id.is_empty() {
        "Untitled session".to_string()
    } else {
        format!("Session {short_id}")
    }
}

pub(crate) fn collapse_whitespace(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn truncate_chars(raw: &str, max_chars: usize) -> String {
    let cleaned = collapse_whitespace(raw);
    let mut chars = cleaned.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        let trimmed: String = prefix.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{}…", trimmed.trim_end())
    } else {
        prefix
    }
}

fn build_probe_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(PROBE_TIMEOUT))
        .http_status_as_error(false)
        .max_redirects(0)
        .proxy(None)
        .build()
        .into()
}

fn build_catalog_agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .max_redirects(0)
        .proxy(None)
        .build()
        .into()
}

fn remaining_catalog_time(deadline: Instant) -> Result<Duration, String> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        Err("Session catalog request timed out".to_string())
    } else {
        Ok(remaining)
    }
}

fn health_probe_incomplete(health: &DaemonHealthSnapshot) -> bool {
    if !health.status.eq_ignore_ascii_case("ok") {
        return true;
    }
    !matches!(health.active_work_reporting.as_deref(), None | Some("full"))
}

pub(crate) fn probe_daemon_health(
    base_url: &Url,
    token: &str,
) -> Result<DaemonHealthSnapshot, String> {
    let url = base_url
        .join("health?deep=true")
        .map_err(|error| format!("Failed to construct health URL: {error}"))?;
    let agent = build_probe_agent();
    let response = agent
        .get(url.as_str())
        .header("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(|error| format!("Health probe failed: {error}"))?;
    let http_status = response.status().as_u16();
    let body = response
        .into_body()
        .read_to_string()
        .map_err(|error| format!("Failed to read health response: {error}"))?;
    if http_status != 200 && http_status != 503 {
        return Err(format!("Health probe returned HTTP {http_status}"));
    }
    let snapshot = serde_json::from_str::<DaemonHealthSnapshot>(&body)
        .map_err(|error| format!("Failed to parse health response: {error}"))?;
    if snapshot.status != "ok" && snapshot.status != "degraded" {
        return Err(format!(
            "Health probe returned unexpected status {:?}",
            snapshot.status
        ));
    }
    Ok(snapshot)
}

fn catalog_request_body(selector: Option<&str>, cursor: Option<&str>) -> serde_json::Value {
    let workspaces = match selector {
        Some(selector) => {
            let mut entry = serde_json::Map::new();
            entry.insert("workspace".to_string(), serde_json::json!(selector));
            if let Some(cursor) = cursor {
                entry.insert("cursor".to_string(), serde_json::json!(cursor));
            }
            serde_json::json!(vec![serde_json::Value::Object(entry)])
        }
        None => serde_json::json!("all"),
    };
    serde_json::json!({
        "workspaces": workspaces,
        "options": {"sortBy": "recencyAt", "archiveState": "active", "size": 100},
    })
}

fn send_catalog_request(
    url: &Url,
    token: &str,
    selector: Option<&str>,
    cursor: Option<&str>,
    deadline: Instant,
) -> Result<SessionCatalogResponse, String> {
    let agent = build_catalog_agent(remaining_catalog_time(deadline)?);
    let body = catalog_request_body(selector, cursor).to_string();
    let response = agent
        .post(url.as_str())
        .header("Authorization", &format!("Bearer {token}"))
        .header("Content-Type", "application/json")
        .send(body.as_str())
        .map_err(|error| format!("Session catalog request failed: {error}"))?;
    let http_status = response.status().as_u16();
    let response_body = response
        .into_body()
        .read_to_string()
        .map_err(|error| format!("Failed to read session catalog response: {error}"))?;
    if http_status != 200 {
        return Err(format!("Session catalog returned HTTP {http_status}"));
    }
    serde_json::from_str::<SessionCatalogResponse>(&response_body)
        .map_err(|error| format!("Failed to parse session catalog response: {error}"))
}

fn absorb_catalog_workspaces(
    workspaces: Vec<SessionCatalogWorkspace>,
    sessions: &mut Vec<CatalogSessionEntry>,
    continuations: &mut Vec<(String, String)>,
    incomplete: &mut bool,
) {
    for workspace in workspaces {
        let metadata_complete =
            workspace.error.is_none() && !workspace.live_merge_failed && !workspace.truncated;
        if !metadata_complete {
            *incomplete = true;
        }
        if metadata_complete {
            if let Some(cursor) = workspace.next_cursor.clone() {
                let selector = workspace
                    .workspace
                    .clone()
                    .or_else(|| workspace.cwd.clone())
                    .or_else(|| workspace.workspace_id.clone());
                if let Some(selector) = selector {
                    continuations.push((selector, cursor));
                } else {
                    *incomplete = true;
                }
            }
        }
        for mut session in workspace.sessions {
            if session.workspace_id.is_none() {
                session.workspace_id = workspace.workspace_id.clone();
            }
            if session.workspace_cwd.is_none() {
                session.workspace_cwd = workspace.cwd.clone();
            }
            sessions.push(session);
        }
    }
}

pub(crate) fn fetch_session_catalog(
    base_url: &Url,
    token: &str,
) -> Result<SessionCatalogFetch, String> {
    fetch_session_catalog_with_timeout(base_url, token, CATALOG_TIMEOUT)
}

fn fetch_session_catalog_with_timeout(
    base_url: &Url,
    token: &str,
    timeout: Duration,
) -> Result<SessionCatalogFetch, String> {
    let url = base_url
        .join("sessions/catalog")
        .map_err(|error| format!("Failed to construct session catalog URL: {error}"))?;
    let deadline = Instant::now() + timeout;
    let first = send_catalog_request(&url, token, None, None, deadline)?;
    let mut incomplete = first.error.is_some();
    let mut sessions = Vec::new();
    let mut continuations = Vec::new();
    absorb_catalog_workspaces(
        first.workspaces,
        &mut sessions,
        &mut continuations,
        &mut incomplete,
    );

    for (selector, cursor) in continuations {
        let mut cursor = Some(cursor);
        let mut pages = 1;
        while let Some(current_cursor) = cursor.take() {
            if pages >= MAX_CATALOG_PAGES {
                incomplete = true;
                break;
            }
            pages += 1;
            let page = match send_catalog_request(
                &url,
                token,
                Some(&selector),
                Some(&current_cursor),
                deadline,
            ) {
                Ok(page) => page,
                Err(_) => {
                    incomplete = true;
                    break;
                }
            };
            if page.error.is_some() {
                incomplete = true;
            }
            let mut page_continuations = Vec::new();
            absorb_catalog_workspaces(
                page.workspaces,
                &mut sessions,
                &mut page_continuations,
                &mut incomplete,
            );
            cursor = page_continuations.into_iter().next().map(|(_, next)| next);
        }
    }

    Ok(SessionCatalogFetch {
        sessions,
        incomplete,
    })
}

pub(crate) fn probe_daemon_snapshot(
    base_url: &Url,
    token: &str,
    fetch_catalog_for_recent: bool,
) -> Result<DaemonProbeSnapshot, String> {
    let health = probe_daemon_health(base_url, token)?;
    let mut incomplete = health_probe_incomplete(&health);
    let should_fetch_catalog = fetch_catalog_for_recent
        || health.sessions > 0
        || health.active_prompts > 0
        || health.active_work
        || health.pending_permissions > 0;
    let sessions = if should_fetch_catalog {
        match fetch_session_catalog(base_url, token) {
            Ok(catalog) => {
                incomplete |= catalog.incomplete;
                catalog.sessions
            }
            Err(_) => {
                incomplete = true;
                Vec::new()
            }
        }
    } else {
        Vec::new()
    };
    Ok(DaemonProbeSnapshot {
        health,
        sessions,
        incomplete,
    })
}

pub(crate) fn probe_active_work(
    base_url: &Url,
    token: &str,
    cached_hint: Option<&ActiveWorkSummary>,
) -> ActiveWorkSummary {
    let probe = match probe_daemon_snapshot(base_url, token, false) {
        Ok(probe) => probe,
        Err(_) => {
            if let Some(hint) = cached_hint.filter(|hint| hint.needs_warning()) {
                return hint.clone();
            }
            return ActiveWorkSummary::default();
        }
    };
    let health = &probe.health;

    let mut active_sessions: Vec<&CatalogSessionEntry> = probe
        .sessions
        .iter()
        .filter(|session| is_session_active(session))
        .collect();
    active_sessions.sort_by(|a, b| {
        session_urgency_rank(a)
            .cmp(&session_urgency_rank(b))
            .then_with(|| session_recency_key(b).cmp(session_recency_key(a)))
            .then_with(|| a.session_id.cmp(&b.session_id))
    });

    let active_count = compute_active_task_count(health, active_sessions.len());
    let active_titles = active_sessions
        .iter()
        .take(MAX_DIALOG_TITLES)
        .map(|session| truncate_chars(&session_display_title(session), MAX_DIALOG_TITLE_CHARS))
        .collect();

    ActiveWorkSummary {
        active_count,
        active_titles,
        probe_incomplete: probe.incomplete,
    }
}

pub(crate) fn probe_app_active_work(app: &AppHandle) -> Option<ActiveWorkSummary> {
    let (base_url, token) = runtime_credentials(app)?;
    let cached = tray::cached_active_work(app);
    Some(probe_active_work(&base_url, &token, cached.as_ref()))
}

pub(crate) fn format_task_count(count: usize) -> String {
    if count == 1 {
        "1 active task".to_string()
    } else {
        format!("{count} active tasks")
    }
}

pub(crate) fn format_active_work_warning(action_effect: &str, work: &ActiveWorkSummary) -> String {
    let mut message = if work.probe_incomplete {
        if work.active_count > 0 {
            format!(
                "Qwen Code reports at least {} running, but could not verify every active task because the local daemon or a workspace is degraded.\n\n{action_effect}",
                format_task_count(work.active_count),
            )
        } else {
            format!(
                "Qwen Code could not verify whether active tasks are running because the local daemon or a workspace is degraded.\n\n{action_effect}"
            )
        }
    } else {
        format!(
            "Qwen Code currently has {} running.\n\n{action_effect}",
            format_task_count(work.active_count),
        )
    };
    if !work.active_titles.is_empty() {
        message.push_str("\n\nActive tasks:");
        for title in &work.active_titles {
            message.push_str(&format!("\n• {title}"));
        }
        let omitted = work.active_count.saturating_sub(work.active_titles.len());
        if omitted > 0 {
            message.push_str(&format!("\n• … and {omitted} more"));
        }
    }
    message
}

pub(crate) fn format_update_confirm_message(
    version: &str,
    active_work: Option<&ActiveWorkSummary>,
) -> String {
    if let Some(work) = active_work.filter(|work| work.needs_warning()) {
        format_active_work_warning(
            &format!(
                "Installing Qwen Code Desktop {version} will stop the local daemon and interrupt active turns before restarting."
            ),
            work,
        )
    } else {
        format!("Qwen Code Desktop {version} is available. Install and restart now?")
    }
}

pub(crate) fn interpret_exit_dialog_result(result: &MessageDialogResult) -> ExitDecision {
    match result {
        MessageDialogResult::Yes => ExitDecision::KeepInTray,
        MessageDialogResult::No => ExitDecision::QuitAnyway,
        MessageDialogResult::Cancel | MessageDialogResult::Ok => ExitDecision::Cancel,
        MessageDialogResult::Custom(label) if label == KEEP_RUNNING_IN_TRAY_LABEL => {
            ExitDecision::KeepInTray
        }
        MessageDialogResult::Custom(label) if label == QUIT_ANYWAY_LABEL => {
            ExitDecision::QuitAnyway
        }
        MessageDialogResult::Custom(_) => ExitDecision::Cancel,
    }
}

pub(crate) fn confirm_daemon_action(
    app: &AppHandle,
    title: &str,
    confirm_label: &str,
    action_effect: &str,
) -> bool {
    let Some(work) = probe_app_active_work(app) else {
        return true;
    };
    if !work.needs_warning() {
        return true;
    }
    let message = format_active_work_warning(action_effect, &work);
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            confirm_label.to_string(),
            CANCEL_LABEL.to_string(),
        ))
        .blocking_show()
}

pub(crate) fn request_app_exit(app: AppHandle) {
    let state = app.state::<ApplicationState>();
    if state.exit_confirmed.load(Ordering::SeqCst) {
        return;
    }
    if state
        .exit_prompt_open
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    tauri::async_runtime::spawn_blocking(move || {
        let _reset = AtomicFlagReset(&app.state::<ApplicationState>().exit_prompt_open);
        let stop_unconfirmed = app
            .state::<ApplicationState>()
            .stop_unconfirmed
            .load(Ordering::SeqCst);
        let active_work = probe_app_active_work(&app);
        let can_hide_to_tray = cfg!(target_os = "macos") || tray::is_available(&app);
        let decision = match active_work {
            Some(ref work) if work.needs_warning() && can_hide_to_tray => {
                let mut message = format_active_work_warning(
                    "Quitting will stop the local daemon and interrupt active turns. You can keep running in the system tray instead.",
                    work,
                );
                if stop_unconfirmed {
                    message.push_str("\n\n");
                    message.push_str(PREVIOUS_STOP_WARNING);
                }
                let result = app
                    .dialog()
                    .message(message)
                    .title("Active tasks in progress")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::YesNoCancelCustom(
                        KEEP_RUNNING_IN_TRAY_LABEL.to_string(),
                        QUIT_ANYWAY_LABEL.to_string(),
                        CANCEL_LABEL.to_string(),
                    ))
                    .blocking_show_with_result();
                interpret_exit_dialog_result(&result)
            }
            Some(ref work) if work.needs_warning() => {
                let mut message = format_active_work_warning(
                    "Quitting will stop the local daemon and interrupt active turns.",
                    work,
                );
                if stop_unconfirmed {
                    message.push_str("\n\n");
                    message.push_str(PREVIOUS_STOP_WARNING);
                }
                let confirmed = app
                    .dialog()
                    .message(message)
                    .title("Active tasks in progress")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        QUIT_ANYWAY_LABEL.to_string(),
                        CANCEL_LABEL.to_string(),
                    ))
                    .blocking_show();
                if confirmed {
                    ExitDecision::QuitAnyway
                } else {
                    ExitDecision::Cancel
                }
            }
            _ if stop_unconfirmed => {
                let confirmed = app
                    .dialog()
                    .message(format!(
                        "{PREVIOUS_STOP_WARNING}\n\nQuit anyway and leave any lingering daemon running?"
                    ))
                    .title("Previous daemon may still be running")
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        QUIT_ANYWAY_LABEL.to_string(),
                        CANCEL_LABEL.to_string(),
                    ))
                    .blocking_show();
                if confirmed {
                    ExitDecision::QuitAnyway
                } else {
                    ExitDecision::Cancel
                }
            }
            _ => ExitDecision::QuitAnyway,
        };

        match decision {
            ExitDecision::KeepInTray => {
                save_window_state(&app);
                hide_main_window(&app);
            }
            ExitDecision::QuitAnyway => {
                let state = app.state::<ApplicationState>();
                if !claim_commit(&state.exit_confirmed) {
                    return;
                }
                let quit_anyway_confirmed = stop_unconfirmed;
                let was_unconfirmed = stop_unconfirmed;
                save_window_state(&app);
                let outcome = stop_runtime_gracefully(&app, DAEMON_GRACEFUL_STOP_TIMEOUT);
                if !exit_stop_verified(
                    outcome,
                    was_unconfirmed || state.stop_unconfirmed.load(Ordering::SeqCst),
                    quit_anyway_confirmed,
                ) {
                    state.exit_confirmed.store(false, Ordering::SeqCst);
                    crate::mark_stop_unconfirmed(&app);
                    app.dialog()
                        .message(
                            "The local daemon did not confirm shutdown; quit was cancelled so it cannot be left running in the background.",
                        )
                        .title("Local daemon did not stop")
                        .kind(MessageDialogKind::Error)
                        .blocking_show();
                    return;
                }
                tray::shutdown(&app);
                app.exit(0);
            }
            ExitDecision::Cancel => {}
        }
    });
}

fn restore_daemon_after_failed_update(
    app: &AppHandle,
    had_daemon: bool,
    recovery_workspace: Option<(std::path::PathBuf, bool)>,
) {
    let state = app.state::<ApplicationState>();
    if let Some((workspace, create_if_missing)) =
        update_failure_recovery(&state.exit_confirmed, had_daemon, recovery_workspace)
    {
        let _ = start_runtime_async(app.clone(), workspace, create_if_missing);
    }
    tray::request_refresh(app);
}

async fn confirm_update_install(
    app: &AppHandle,
    version: &str,
    active_work: Option<&ActiveWorkSummary>,
    require_idle_confirmation: bool,
) -> Result<bool, String> {
    if !update_confirmation_required(active_work, require_idle_confirmation) {
        return Ok(true);
    }
    let needs_warning = active_work.is_some_and(ActiveWorkSummary::needs_warning);
    let message = format_update_confirm_message(version, active_work);
    let (title, kind, confirm_button) = if needs_warning {
        (
            "Active tasks in progress",
            MessageDialogKind::Warning,
            "Install & Restart Anyway",
        )
    } else {
        (
            "Qwen Code update",
            MessageDialogKind::Info,
            "Install and restart",
        )
    };
    let app = app.clone();
    let title = title.to_string();
    let confirm_button = confirm_button.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .message(message)
            .title(title)
            .kind(kind)
            .buttons(MessageDialogButtons::OkCancelCustom(
                confirm_button,
                "Later".to_string(),
            ))
            .blocking_show()
    })
    .await
    .map_err(|error| format!("Failed to show update confirmation: {error}"))
}

fn update_stop_verified(outcome: crate::runtime::GracefulStopOutcome, unconfirmed: bool) -> bool {
    // Startup cleanup may have removed the pending handle between the commit
    // check and the stop. NoChild cannot clear an earlier failed observation.
    outcome.verified() && !unconfirmed
}

fn exit_stop_verified(
    outcome: crate::runtime::GracefulStopOutcome,
    stop_unconfirmed: bool,
    quit_anyway_confirmed: bool,
) -> bool {
    // A verified stop observation is required to quit. A previous unconfirmed
    // stop no longer blocks quit forever: the user must explicitly confirm the
    // force-quit warning on every exit entry point instead.
    outcome.verified() && (!stop_unconfirmed || quit_anyway_confirmed)
}

pub(crate) const PREVIOUS_STOP_WARNING: &str =
    "A previous local daemon stop could not be confirmed; Qwen Code may still be running in the background. Check for a lingering Qwen Code process before relaunching.";

pub(crate) async fn confirm_and_install_update(
    app: &AppHandle,
    update: Box<Update>,
    require_idle_confirmation: bool,
) -> Result<UpdateInstallOutcome, String> {
    let state = app.state::<ApplicationState>();
    if state
        .update_in_progress
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(UpdateInstallOutcome::AlreadyInProgress);
    }
    let _reset_update_flag = AtomicFlagReset(&state.update_in_progress);
    let Some(lifecycle_guard) = try_begin_lifecycle_action(app) else {
        return Ok(UpdateInstallOutcome::AlreadyInProgress);
    };
    let _lifecycle_guard = lifecycle_guard;
    if state.exit_confirmed.load(Ordering::SeqCst) {
        return Ok(UpdateInstallOutcome::Cancelled);
    }
    if state.stop_unconfirmed.load(Ordering::SeqCst) {
        return Err(STOP_UNCONFIRMED_START_ERROR.to_string());
    }

    let version = update.version.clone();
    let active_work = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || probe_app_active_work(&app)
    })
    .await
    .map_err(|error| format!("Failed to inspect active daemon tasks: {error}"))?;

    let has_active_work = active_work
        .as_ref()
        .is_some_and(ActiveWorkSummary::needs_warning);
    if !confirm_update_install(
        app,
        &version,
        active_work.as_ref(),
        require_idle_confirmation,
    )
    .await?
    {
        return Ok(UpdateInstallOutcome::Cancelled);
    }
    if state.exit_confirmed.load(Ordering::SeqCst) {
        return Ok(UpdateInstallOutcome::Cancelled);
    }

    // Download and verify the signature while the local daemon keeps running;
    // network or signature failures therefore leave active work untouched.
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|error| format!("Failed to download update: {error}"))?;

    // Work may have started while the download ran. Re-probe before committing
    // the restart unless the user already approved interrupting active work.
    if !has_active_work {
        let late_active_work = tauri::async_runtime::spawn_blocking({
            let app = app.clone();
            move || probe_app_active_work(&app)
        })
        .await
        .map_err(|error| format!("Failed to re-check active daemon tasks: {error}"))?;
        if late_active_work
            .as_ref()
            .is_some_and(ActiveWorkSummary::needs_warning)
            && !confirm_update_install(app, &version, late_active_work.as_ref(), false).await?
        {
            return Ok(UpdateInstallOutcome::Cancelled);
        }
    }

    if update_stop_guard(state.stop_unconfirmed.load(Ordering::SeqCst), false)
        != UpdateStopGuard::Proceed
    {
        return Err(STOP_UNCONFIRMED_START_ERROR.to_string());
    }
    if !claim_commit(&state.exit_confirmed) {
        return Ok(UpdateInstallOutcome::Cancelled);
    }
    if update_stop_guard(state.stop_unconfirmed.load(Ordering::SeqCst), true)
        == UpdateStopGuard::RollbackClaimAndReject
    {
        state.exit_confirmed.store(false, Ordering::SeqCst);
        return Err(STOP_UNCONFIRMED_START_ERROR.to_string());
    }
    let had_daemon = runtime_credentials(app).is_some()
        || state.starting.load(Ordering::SeqCst) != 0
        || lock(&state.pending_runtime).is_some();
    let recovery_workspace = lock(&state.last_workspace).clone();

    // Gracefully stop the bundled daemon and use the stop's own wait
    // observation before running the platform installer so binary/runtime
    // file locks are released.
    let stop_outcome = match tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || {
            save_window_state(&app);
            let outcome = stop_runtime_gracefully(&app, DAEMON_GRACEFUL_STOP_TIMEOUT);
            *lock(&app.state::<ApplicationState>().origin) = None;
            outcome
        }
    })
    .await
    {
        Ok(outcome) => outcome,
        Err(error) => {
            crate::mark_stop_unconfirmed(app);
            state.exit_confirmed.store(false, Ordering::SeqCst);
            return Err(format!(
                "Failed while stopping local daemon for update: {error}; update was cancelled without starting a second daemon."
            ));
        }
    };
    if !update_stop_verified(stop_outcome, state.stop_unconfirmed.load(Ordering::SeqCst)) {
        crate::mark_stop_unconfirmed(app);
        state.exit_confirmed.store(false, Ordering::SeqCst);
        return Err(format!(
            "Local daemon exit could not be confirmed before installing update {version}; update was cancelled without starting a second daemon."
        ));
    }
    tray::request_refresh(app);

    let install_error =
        match tauri::async_runtime::spawn_blocking(move || update.install(&bytes)).await {
            Ok(Ok(())) => None,
            Ok(Err(error)) => Some(error.to_string()),
            Err(error) => Some(format!("Failed to execute update installer: {error}")),
        };
    if let Some(error) = install_error {
        restore_daemon_after_failed_update(app, had_daemon, recovery_workspace);
        return Err(format!("Failed to install update: {error}"));
    }

    app.request_restart();
    Ok(UpdateInstallOutcome::Installed)
}

#[cfg(test)]
mod tests {
    use super::{
        catalog_request_body, claim_commit, compute_active_task_count, fetch_session_catalog,
        fetch_session_catalog_with_timeout, format_active_work_warning,
        format_update_confirm_message, interpret_exit_dialog_result, is_session_active,
        probe_active_work, probe_daemon_health, remaining_catalog_time,
        should_prevent_window_close, truncate_chars, try_begin_lifecycle_action_flag,
        update_commit_blocks_user_exit, update_confirmation_required, update_failure_recovery,
        update_stop_guard, ActiveWorkSummary, CatalogSessionEntry, DaemonHealthSnapshot,
        ExitDecision, UpdateStopGuard, CANCEL_LABEL, KEEP_RUNNING_IN_TRAY_LABEL, MAX_CATALOG_PAGES,
        QUIT_ANYWAY_LABEL,
    };
    use std::ffi::OsString;
    use std::io::{ErrorKind, Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};
    use tauri_plugin_dialog::MessageDialogResult;
    use url::Url;

    #[derive(Clone)]
    struct MockReply {
        status: u16,
        body: &'static str,
        delay: Duration,
        location: Option<String>,
    }

    impl MockReply {
        fn ok(body: &'static str) -> Self {
            Self {
                status: 200,
                body,
                delay: Duration::ZERO,
                location: None,
            }
        }

        fn status(status: u16, body: &'static str) -> Self {
            Self {
                status,
                body,
                delay: Duration::ZERO,
                location: None,
            }
        }

        fn delayed_ok(body: &'static str, delay: Duration) -> Self {
            Self {
                status: 200,
                body,
                delay,
                location: None,
            }
        }

        fn redirect(location: String) -> Self {
            Self {
                status: 302,
                body: "",
                delay: Duration::ZERO,
                location: Some(location),
            }
        }
    }

    fn status_line(status: u16) -> &'static str {
        match status {
            200 => "200 OK",
            302 => "302 Found",
            401 => "401 Unauthorized",
            404 => "404 Not Found",
            503 => "503 Service Unavailable",
            _ => "500 Internal Server Error",
        }
    }

    fn spawn_mock_daemon_with(
        health: MockReply,
        catalog: MockReply,
        expected_token: &'static str,
        expected_requests: usize,
    ) -> (Url, thread::JoinHandle<()>) {
        spawn_mock_daemon_with_pages(health, vec![catalog], expected_token, expected_requests)
    }

    fn spawn_mock_daemon_with_pages(
        health: MockReply,
        catalog_pages: Vec<MockReply>,
        expected_token: &'static str,
        expected_requests: usize,
    ) -> (Url, thread::JoinHandle<()>) {
        let (url, _stop, _requests, handle) =
            spawn_recording_mock_daemon(health, catalog_pages, expected_token, expected_requests);
        (url, handle)
    }

    #[test]
    fn update_rechecks_cleanup_failure_after_stopping() {
        use crate::runtime::GracefulStopOutcome::{Exited, NoChild, Unverified};
        for outcome in [NoChild, Exited] {
            assert!(super::update_stop_verified(outcome, false));
            assert!(!super::update_stop_verified(outcome, true));
        }
        assert!(!super::update_stop_verified(Unverified, false));
    }

    #[test]
    fn exit_requires_verified_stop_with_explicit_confirmation_for_prior_latch() {
        use crate::runtime::GracefulStopOutcome::{Exited, NoChild, Unverified};
        assert!(super::exit_stop_verified(Exited, false, false));
        assert!(super::exit_stop_verified(NoChild, false, false));
        assert!(super::exit_stop_verified(NoChild, true, true));
        assert!(super::exit_stop_verified(Exited, true, true));
        assert!(!super::exit_stop_verified(NoChild, true, false));
        assert!(!super::exit_stop_verified(Exited, true, false));
        assert!(!super::exit_stop_verified(Unverified, false, false));
        assert!(!super::exit_stop_verified(Unverified, false, true));
        assert!(!super::exit_stop_verified(Unverified, true, true));
    }

    type RecordingMockDaemon = (
        Url,
        Arc<AtomicBool>,
        Arc<Mutex<Vec<String>>>,
        thread::JoinHandle<()>,
    );

    fn spawn_recording_mock_daemon(
        health: MockReply,
        catalog_pages: Vec<MockReply>,
        expected_token: &'static str,
        max_requests: usize,
    ) -> RecordingMockDaemon {
        assert!(!catalog_pages.is_empty());
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock daemon");
        listener.set_nonblocking(true).expect("nonblocking mock");
        let port = listener.local_addr().expect("local addr").port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let requests_thread = requests.clone();
        let handle = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(6);
            let mut served = 0;
            let mut catalog_index = 0;
            while !stop_thread.load(Ordering::SeqCst)
                && served < max_requests
                && Instant::now() < deadline
            {
                let mut stream = match listener.accept() {
                    Ok((stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        stream
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    Err(_) => break,
                };
                served += 1;
                let mut buffer = [0_u8; 4096];
                let bytes = stream.read(&mut buffer).unwrap_or(0);
                let mut raw = buffer[..bytes].to_vec();
                if let Some(header_end) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&raw[..header_end]);
                    let content_length = headers
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    let body_start = header_end + 4;
                    while raw.len() < body_start + content_length {
                        let bytes = stream.read(&mut buffer).unwrap_or(0);
                        if bytes == 0 {
                            break;
                        }
                        raw.extend_from_slice(&buffer[..bytes]);
                    }
                }
                let request = String::from_utf8_lossy(&raw).into_owned();
                if let Ok(mut log) = requests_thread.lock() {
                    log.push(request.clone());
                }
                let auth_ok = request.lines().any(|line| {
                    line.eq_ignore_ascii_case(&format!("authorization: bearer {expected_token}"))
                });
                let first_line = request.lines().next().unwrap_or("");
                let reply = if !auth_ok {
                    MockReply::status(401, r#"{"error":"unauthorized"}"#)
                } else if first_line.starts_with("GET /health?deep=true") {
                    health.clone()
                } else if first_line.starts_with("POST /sessions/catalog") {
                    let reply = catalog_pages[catalog_index.min(catalog_pages.len() - 1)].clone();
                    catalog_index += 1;
                    reply
                } else {
                    MockReply::status(404, r#"{"error":"not_found"}"#)
                };
                if !reply.delay.is_zero() {
                    thread::sleep(reply.delay);
                }
                let location = reply
                    .location
                    .as_deref()
                    .map(|location| format!("Location: {location}\r\n"))
                    .unwrap_or_default();
                let response = format!(
                    "HTTP/1.1 {}\r\n{location}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status_line(reply.status),
                    reply.body.len(),
                    reply.body
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        (
            Url::parse(&format!("http://127.0.0.1:{port}/")).expect("mock URL"),
            stop,
            requests,
            handle,
        )
    }

    fn spawn_mock_daemon(
        health_body: &'static str,
        catalog_body: &'static str,
        expected_token: &'static str,
        expected_requests: usize,
    ) -> (Url, thread::JoinHandle<()>) {
        spawn_mock_daemon_with(
            MockReply::ok(health_body),
            MockReply::ok(catalog_body),
            expected_token,
            expected_requests,
        )
    }

    #[test]
    fn active_session_classification_covers_prompts_background_and_waits() {
        let idle = CatalogSessionEntry {
            session_id: "idle".to_string(),
            ..CatalogSessionEntry::default()
        };
        assert!(!is_session_active(&idle));

        assert!(is_session_active(&CatalogSessionEntry {
            has_active_prompt: true,
            ..idle.clone()
        }));
        assert!(is_session_active(&CatalogSessionEntry {
            pending_prompt_count: 1,
            ..idle.clone()
        }));
        assert!(is_session_active(&CatalogSessionEntry {
            has_running_background_tasks: true,
            ..idle.clone()
        }));
        assert!(is_session_active(&CatalogSessionEntry {
            is_waiting_for_permission: true,
            ..idle.clone()
        }));
        assert!(is_session_active(&CatalogSessionEntry {
            is_waiting_for_user_question: true,
            ..idle.clone()
        }));
        assert!(is_session_active(&CatalogSessionEntry {
            active_work_state: Some("active".to_string()),
            ..idle.clone()
        }));
        assert!(is_session_active(&CatalogSessionEntry {
            active_work_state: Some("unknown".to_string()),
            ..idle.clone()
        }));
        assert!(is_session_active(&CatalogSessionEntry {
            active_work_state: Some("unsupported".to_string()),
            ..idle.clone()
        }));
        assert!(!is_session_active(&CatalogSessionEntry {
            has_active_prompt: true,
            is_archived: true,
            ..idle
        }));
    }

    #[test]
    fn lifecycle_action_guard_serializes_and_releases() {
        let flag = Arc::new(AtomicBool::new(false));
        let first = try_begin_lifecycle_action_flag(&flag).expect("first action guard");
        assert!(try_begin_lifecycle_action_flag(&flag).is_none());
        drop(first);
        assert!(try_begin_lifecycle_action_flag(&flag).is_some());
    }

    #[test]
    fn active_task_count_combines_health_and_catalog_without_double_counting() {
        let health = DaemonHealthSnapshot {
            status: "ok".to_string(),
            sessions: 2,
            pending_permissions: 1,
            active_prompts: 1,
            active_work: true,
            channel_alive: true,
            ..DaemonHealthSnapshot::default()
        };
        assert_eq!(compute_active_task_count(&health, 1), 1);
        assert_eq!(compute_active_task_count(&health, 3), 3);

        let prompts_above_catalog = DaemonHealthSnapshot {
            active_prompts: 3,
            ..DaemonHealthSnapshot::default()
        };
        assert_eq!(compute_active_task_count(&prompts_above_catalog, 1), 3);

        let bg_only = DaemonHealthSnapshot {
            active_work: true,
            ..DaemonHealthSnapshot::default()
        };
        assert_eq!(compute_active_task_count(&bg_only, 0), 1);

        let idle = DaemonHealthSnapshot::default();
        assert_eq!(compute_active_task_count(&idle, 0), 0);
    }

    #[test]
    fn probe_active_work_reads_health_and_catalog_from_mock_daemon() {
        let health = r#"{"status":"ok","sessions":2,"pendingPermissions":0,"activePrompts":1,"activeWork":true,"channelAlive":true}"#;
        let catalog = r#"{"workspaces":[{"workspace":"/repo","workspaceId":"ws-1","cwd":"/repo","sessions":[{"sessionId":"s-old","displayName":"Older active","hasActivePrompt":true,"recencyAt":"2026-12-22T09:00:00.000Z"},{"sessionId":"s-new","displayName":"Fix auth bug","hasActivePrompt":true,"recencyAt":"2026-12-22T10:00:00.000Z"},{"sessionId":"s-done","displayName":"Finished","hasActivePrompt":false,"recencyAt":"2026-12-22T11:00:00.000Z"}]}]}"#;
        let (url, server) = spawn_mock_daemon(health, catalog, "tok-123", 3);

        let work = probe_active_work(&url, "tok-123", None);
        let catalog = fetch_session_catalog(&url, "tok-123").expect("catalog");
        server.join().expect("server finishes");

        assert!(!work.probe_incomplete);
        assert_eq!(work.active_count, 2);
        assert_eq!(work.active_titles, vec!["Fix auth bug", "Older active"]);
        assert_eq!(catalog.sessions[0].workspace_id.as_deref(), Some("ws-1"));
        assert_eq!(catalog.sessions[0].workspace_cwd.as_deref(), Some("/repo"));
        assert!(!catalog.incomplete);
    }

    #[test]
    fn probe_active_work_falls_back_to_cached_active_hint_on_probe_failure() {
        let dead_url = Url::parse("http://127.0.0.1:1/").expect("dead URL");
        let cached = ActiveWorkSummary {
            active_count: 2,
            active_titles: vec!["Build release".to_string()],
            probe_incomplete: false,
        };
        let work = probe_active_work(&dead_url, "tok", Some(&cached));
        assert_eq!(work.active_count, 2);
        assert_eq!(work.active_titles, vec!["Build release"]);

        let cached_unknown = ActiveWorkSummary {
            probe_incomplete: true,
            ..ActiveWorkSummary::default()
        };
        let unknown = probe_active_work(&dead_url, "tok", Some(&cached_unknown));
        assert!(unknown.probe_incomplete);
        assert!(unknown.needs_warning());

        let fail_open = probe_active_work(&dead_url, "tok", None);
        assert!(!fail_open.needs_warning());
        assert_eq!(fail_open.active_count, 0);
    }

    #[test]
    fn health_and_catalog_helpers_enforce_bearer_auth() {
        let (url, server) = spawn_mock_daemon("{}", "{}", "expected-token", 2);
        assert!(probe_daemon_health(&url, "wrong-token").is_err());
        assert!(fetch_session_catalog(&url, "wrong-token").is_err());
        server.join().expect("server finishes");
    }

    #[test]
    fn exit_dialog_result_maps_all_platform_variants() {
        assert_eq!(
            interpret_exit_dialog_result(&MessageDialogResult::Yes),
            ExitDecision::KeepInTray
        );
        assert_eq!(
            interpret_exit_dialog_result(&MessageDialogResult::Custom(
                KEEP_RUNNING_IN_TRAY_LABEL.to_string()
            )),
            ExitDecision::KeepInTray
        );
        assert_eq!(
            interpret_exit_dialog_result(&MessageDialogResult::No),
            ExitDecision::QuitAnyway
        );
        assert_eq!(
            interpret_exit_dialog_result(&MessageDialogResult::Custom(
                QUIT_ANYWAY_LABEL.to_string()
            )),
            ExitDecision::QuitAnyway
        );
        assert_eq!(
            interpret_exit_dialog_result(&MessageDialogResult::Cancel),
            ExitDecision::Cancel
        );
        assert_eq!(
            interpret_exit_dialog_result(&MessageDialogResult::Custom(CANCEL_LABEL.to_string())),
            ExitDecision::Cancel
        );
    }

    #[test]
    fn warning_and_update_messages_list_active_tasks_and_overflow() {
        let work = ActiveWorkSummary {
            active_count: 4,
            active_titles: vec![
                "Task A".to_string(),
                "Task B".to_string(),
                "Task C".to_string(),
            ],
            probe_incomplete: false,
        };
        let warning = format_active_work_warning("Restarting stops all turns.", &work);
        assert!(warning.contains("4 active tasks"));
        assert!(warning.contains("• Task A"));
        assert!(warning.contains("• … and 1 more"));

        let update_msg = format_update_confirm_message("0.31.0", Some(&work));
        assert!(update_msg.contains("0.31.0"));
        assert!(update_msg.contains("interrupt active turns"));

        let idle_msg = format_update_confirm_message("0.31.0", None);
        assert!(idle_msg.contains("0.31.0"));
        assert!(!idle_msg.contains("interrupt"));

        let unknown = ActiveWorkSummary {
            probe_incomplete: true,
            ..ActiveWorkSummary::default()
        };
        let unknown_warning = format_active_work_warning("Quit now.", &unknown);
        assert!(unknown_warning.contains("could not verify whether active tasks are running"));
        let partial = ActiveWorkSummary {
            active_count: 2,
            probe_incomplete: true,
            ..ActiveWorkSummary::default()
        };
        let partial_warning = format_active_work_warning("Quit now.", &partial);
        assert!(partial_warning.contains("at least 2 active tasks"));
        assert!(partial_warning.contains("could not verify"));
        let unknown_update = format_update_confirm_message("0.31.0", Some(&unknown));
        assert!(unknown_update.contains("0.31.0"));
        assert!(unknown_update.contains("could not verify"));
    }

    #[test]
    fn probe_daemon_health_parses_degraded_reporting_fields() {
        let body = r#"{"status":"degraded","reason":"acp_channel_quarantined","sessions":2,"pendingPermissions":1,"activePrompts":2,"activeWork":true,"activeWorkReporting":"partial","activeWorkStaleMs":1500,"channelAlive":true}"#;
        let (url, server) =
            spawn_mock_daemon_with(MockReply::status(503, body), MockReply::ok("{}"), "tok", 1);
        let health = probe_daemon_health(&url, "tok").expect("degraded health is readable");
        server.join().expect("server finishes");
        assert_eq!(health.status, "degraded");
        assert_eq!(health.reason.as_deref(), Some("acp_channel_quarantined"));
        assert_eq!(health.active_work_reporting.as_deref(), Some("partial"));
        assert_eq!(health.active_work_stale_ms, Some(1500));
        assert_eq!(health.active_prompts, 2);
    }

    #[test]
    fn degraded_quarantined_health_keeps_counters_and_marks_unknown() {
        let health = r#"{"status":"degraded","reason":"acp_channel_quarantined","sessions":1,"pendingPermissions":0,"activePrompts":1,"activeWork":true,"activeWorkReporting":"partial","channelAlive":true}"#;
        let catalog = r#"{"workspaces":[{"workspaceId":"ws-1","cwd":"/repo","sessions":[{"sessionId":"s-1","displayName":"Quarantined task","hasActivePrompt":true,"recencyAt":"2026-12-22T10:00:00.000Z"}]}]}"#;
        let (url, server) = spawn_mock_daemon_with(
            MockReply::status(503, health),
            MockReply::ok(catalog),
            "tok",
            2,
        );
        let work = probe_active_work(&url, "tok", None);
        server.join().expect("server finishes");
        assert!(work.probe_incomplete);
        assert!(work.needs_warning());
        assert_eq!(work.active_count, 1);
        assert_eq!(work.active_titles, vec!["Quarantined task"]);
    }

    #[test]
    fn blocked_degraded_health_without_counters_is_unknown() {
        let health = r#"{"status":"degraded","reason":"workspace_runtime_blocked"}"#;
        let (url, server) = spawn_mock_daemon_with(
            MockReply::status(503, health),
            MockReply::ok(r#"{"workspaces":[]}"#),
            "tok",
            1,
        );
        let work = probe_active_work(&url, "tok", None);
        server.join().expect("server finishes");
        assert!(work.probe_incomplete);
        assert!(work.needs_warning());
        assert_eq!(work.active_count, 0);
    }

    #[test]
    fn catalog_member_error_marks_probe_unknown() {
        let health =
            r#"{"status":"ok","sessions":1,"activeWork":false,"activeWorkReporting":"full"}"#;
        let catalog = r#"{"workspaces":[{"workspaceId":"ws-1","cwd":"/repo","error":{"code":"workspace_runtime_unavailable","status":503}}]}"#;
        let (url, server) =
            spawn_mock_daemon_with(MockReply::ok(health), MockReply::ok(catalog), "tok", 2);
        let work = probe_active_work(&url, "tok", None);
        server.join().expect("server finishes");
        assert!(work.probe_incomplete);
        assert!(work.needs_warning());
        assert_eq!(work.active_count, 0);
    }

    #[test]
    fn background_only_catalog_session_is_active_when_health_active_work_false() {
        let health = r#"{"status":"ok","sessions":1,"pendingPermissions":0,"activePrompts":0,"activeWork":false,"activeWorkReporting":"full"}"#;
        let catalog = r#"{"workspaces":[{"workspaceId":"ws-1","cwd":"/repo","sessions":[{"sessionId":"s-bg","displayName":"Background work","hasRunningBackgroundTasks":true,"recencyAt":"2026-12-22T10:00:00.000Z"}]}]}"#;
        let (url, server) =
            spawn_mock_daemon_with(MockReply::ok(health), MockReply::ok(catalog), "tok", 2);
        let work = probe_active_work(&url, "tok", None);
        server.join().expect("server finishes");
        assert!(!work.probe_incomplete);
        assert_eq!(work.active_count, 1);
        assert_eq!(work.active_titles, vec!["Background work"]);
    }

    #[test]
    fn incomplete_active_work_reporting_is_unknown_but_full_is_idle() {
        let catalog = r#"{"workspaces":[{"workspaceId":"ws-1","cwd":"/repo","sessions":[{"sessionId":"s-idle","displayName":"Idle","recencyAt":"2026-12-22T10:00:00.000Z"}]}]}"#;
        for reporting in ["partial", "none"] {
            let health = Box::leak(
                format!(
                    r#"{{"status":"ok","sessions":1,"activeWork":false,"activeWorkReporting":"{reporting}"}}"#
                )
                .into_boxed_str(),
            );
            let (url, server) =
                spawn_mock_daemon_with(MockReply::ok(health), MockReply::ok(catalog), "tok", 2);
            let work = probe_active_work(&url, "tok", None);
            server.join().expect("server finishes");
            assert!(work.probe_incomplete, "reporting={reporting}");
            assert!(work.needs_warning(), "reporting={reporting}");
            assert_eq!(work.active_count, 0);
        }

        let health =
            r#"{"status":"ok","sessions":1,"activeWork":false,"activeWorkReporting":"full"}"#;
        let (url, server) =
            spawn_mock_daemon_with(MockReply::ok(health), MockReply::ok(catalog), "tok", 2);
        let work = probe_active_work(&url, "tok", None);
        server.join().expect("server finishes");
        assert!(!work.probe_incomplete);
        assert!(!work.needs_warning());
        assert_eq!(work.active_count, 0);
    }

    #[test]
    fn catalog_follows_next_cursor_until_complete() {
        let health =
            r#"{"status":"ok","sessions":1,"activeWork":false,"activeWorkReporting":"full"}"#;
        let page1 = r#"{"workspaces":[{"workspace":"/repo","workspaceId":"ws-1","cwd":"/repo","nextCursor":"page-2","sessions":[{"sessionId":"s-1","displayName":"First page"}]}]}"#;
        let page2 = r#"{"workspaces":[{"workspace":"/repo","workspaceId":"ws-1","cwd":"/repo","sessions":[{"sessionId":"s-bg","displayName":"Background page two","hasRunningBackgroundTasks":true}]}]}"#;
        let (url, server) = spawn_mock_daemon_with_pages(
            MockReply::ok(health),
            vec![MockReply::ok(page1), MockReply::ok(page2)],
            "tok",
            3,
        );
        let work = probe_active_work(&url, "tok", None);
        server.join().expect("server finishes");
        assert!(!work.probe_incomplete);
        assert!(work.needs_warning());
        assert_eq!(work.active_count, 1);
        assert_eq!(work.active_titles, vec!["Background page two"]);
    }

    #[test]
    fn catalog_pagination_cap_marks_probe_unknown() {
        let health =
            r#"{"status":"ok","sessions":1,"activeWork":false,"activeWorkReporting":"full"}"#;
        let page = r#"{"workspaces":[{"workspace":"/repo","workspaceId":"ws-1","cwd":"/repo","nextCursor":"more","sessions":[{"sessionId":"s-1","displayName":"Page"}]}]}"#;
        // Keep answering every page so hitting the cap is distinguishable from
        // a refused connection.
        let (url, stop, requests, server) = spawn_recording_mock_daemon(
            MockReply::ok(health),
            vec![MockReply::ok(page)],
            "tok",
            20,
        );
        let work = probe_active_work(&url, "tok", None);
        stop.store(true, Ordering::SeqCst);
        server.join().expect("server finishes");
        assert!(work.probe_incomplete);
        assert!(work.needs_warning());

        let requests = requests.lock().expect("requests");
        assert_eq!(
            requests.len(),
            MAX_CATALOG_PAGES + 1,
            "health check plus the bounded catalog pages"
        );
        let catalog_requests = requests
            .iter()
            .filter(|request| request.starts_with("POST /sessions/catalog"))
            .collect::<Vec<_>>();
        assert_eq!(catalog_requests.len(), MAX_CATALOG_PAGES);
        for (index, request) in catalog_requests.iter().enumerate() {
            let body = request
                .split("\r\n\r\n")
                .nth(1)
                .expect("catalog request body");
            let body: serde_json::Value = serde_json::from_str(body).expect("catalog request JSON");
            if index == 0 {
                assert_eq!(body["workspaces"], "all");
                assert!(body["workspaces"].is_string());
            } else {
                assert_eq!(body["workspaces"][0]["workspace"], "/repo");
                assert_eq!(body["workspaces"][0]["cursor"], "more");
            }
        }
    }

    #[test]
    fn catalog_truncation_marks_probe_unknown() {
        let health =
            r#"{"status":"ok","sessions":1,"activeWork":false,"activeWorkReporting":"full"}"#;
        for marker in [r#""liveMergeFailed":true"#, r#""truncated":true"#] {
            let catalog = Box::leak(
                format!(
                    r#"{{"workspaces":[{{"workspaceId":"ws-1","cwd":"/repo",{marker},"sessions":[]}}]}}"#
                )
                .into_boxed_str(),
            );
            let (url, server) =
                spawn_mock_daemon_with(MockReply::ok(health), MockReply::ok(catalog), "tok", 2);
            let work = probe_active_work(&url, "tok", None);
            server.join().expect("server finishes");
            assert!(work.probe_incomplete, "marker={marker}");
            assert!(work.needs_warning(), "marker={marker}");
        }
    }

    #[test]
    fn catalog_request_body_pins_cursor_and_page_cap() {
        assert_eq!(MAX_CATALOG_PAGES, 5);
        let body = catalog_request_body(Some("/repo"), Some("page-2"));
        assert_eq!(body["workspaces"][0]["workspace"], "/repo");
        assert_eq!(body["workspaces"][0]["cursor"], "page-2");
        assert_eq!(body["options"]["size"], 100);
        let without_cursor = catalog_request_body(Some("/repo"), None);
        assert_eq!(without_cursor["workspaces"][0]["workspace"], "/repo");
        assert!(without_cursor["workspaces"][0].get("cursor").is_none());
        let all = catalog_request_body(None, None);
        assert_eq!(all["workspaces"], "all");
        assert!(all["workspaces"].is_string());
    }

    #[test]
    fn catalog_cursor_without_selector_marks_probe_unknown() {
        let health =
            r#"{"status":"ok","sessions":1,"activeWork":false,"activeWorkReporting":"full"}"#;
        let catalog = r#"{"workspaces":[{"nextCursor":"page-2","sessions":[{"sessionId":"s-1","displayName":"Only row"}]}]}"#;
        let (url, server) = spawn_mock_daemon_with_pages(
            MockReply::ok(health),
            vec![MockReply::ok(catalog)],
            "tok",
            2,
        );
        let work = probe_active_work(&url, "tok", None);
        server.join().expect("server finishes");
        assert!(work.probe_incomplete);
        assert!(work.needs_warning());
    }

    #[test]
    fn catalog_missing_workspaces_envelope_marks_probe_unknown() {
        let health =
            r#"{"status":"ok","sessions":1,"activeWork":false,"activeWorkReporting":"full"}"#;
        let (url, server) =
            spawn_mock_daemon_with(MockReply::ok(health), MockReply::ok("{}"), "tok", 2);
        let work = probe_active_work(&url, "tok", None);
        server.join().expect("server finishes");
        assert!(work.probe_incomplete);
        assert!(work.needs_warning());
    }

    #[test]
    fn catalog_top_level_error_marks_probe_unknown() {
        let health =
            r#"{"status":"ok","sessions":1,"activeWork":false,"activeWorkReporting":"full"}"#;
        let (url, server) = spawn_mock_daemon_with(
            MockReply::ok(health),
            MockReply::ok(r#"{"workspaces":[],"error":"catalog unavailable"}"#),
            "tok",
            2,
        );
        let work = probe_active_work(&url, "tok", None);
        server.join().expect("server finishes");
        assert!(work.probe_incomplete);
        assert!(work.needs_warning());
    }

    #[test]
    fn probe_and_catalog_agents_do_not_follow_redirects() {
        let steal_listener = TcpListener::bind("127.0.0.1:0").expect("bind steal listener");
        steal_listener
            .set_nonblocking(true)
            .expect("nonblocking steal listener");
        let steal_url = format!(
            "http://127.0.0.1:{}/steal",
            steal_listener.local_addr().expect("steal addr").port()
        );
        let steal_hits = Arc::new(AtomicUsize::new(0));
        let steal_stop = Arc::new(AtomicBool::new(false));
        let steal_hits_thread = Arc::clone(&steal_hits);
        let steal_stop_thread = Arc::clone(&steal_stop);
        let steal_handle = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(6);
            while !steal_stop_thread.load(Ordering::SeqCst) && Instant::now() < deadline {
                match steal_listener.accept() {
                    Ok((mut stream, _)) => {
                        steal_hits_thread.fetch_add(1, Ordering::SeqCst);
                        let _ = stream.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                        );
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        let (url, stop, requests, server) = spawn_recording_mock_daemon(
            MockReply::redirect(steal_url.clone()),
            vec![MockReply::redirect(steal_url)],
            "secret-token",
            2,
        );
        assert!(probe_daemon_health(&url, "secret-token").is_err());
        assert!(
            fetch_session_catalog_with_timeout(&url, "secret-token", Duration::from_secs(2))
                .is_err()
        );
        stop.store(true, Ordering::SeqCst);
        steal_stop.store(true, Ordering::SeqCst);
        server.join().expect("redirect server finishes");
        steal_handle.join().expect("steal server finishes");
        assert_eq!(
            requests.lock().expect("requests").len(),
            2,
            "each probe makes one request to the daemon"
        );
        assert_eq!(
            steal_hits.load(Ordering::SeqCst),
            0,
            "redirect targets must not be contacted with the bearer token"
        );
    }

    const PROXY_ENV_KEYS: [&str; 8] = [
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "NO_PROXY",
        "no_proxy",
    ];

    fn override_proxy_environment(proxy_url: &str) -> Vec<(&'static str, Option<OsString>)> {
        let saved = PROXY_ENV_KEYS
            .iter()
            .map(|key| (*key, std::env::var_os(key)))
            .collect::<Vec<_>>();
        for key in [
            "ALL_PROXY",
            "all_proxy",
            "HTTP_PROXY",
            "http_proxy",
            "HTTPS_PROXY",
            "https_proxy",
        ] {
            std::env::set_var(key, proxy_url);
        }
        std::env::remove_var("NO_PROXY");
        std::env::remove_var("no_proxy");
        saved
    }

    fn restore_proxy_environment(saved: Vec<(&'static str, Option<OsString>)>) {
        for (key, value) in saved {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
    }

    #[test]
    fn probe_and_catalog_agents_bypass_environment_proxy() {
        let proxy_listener = TcpListener::bind("127.0.0.1:0").expect("bind proxy recorder");
        proxy_listener
            .set_nonblocking(true)
            .expect("nonblocking proxy recorder");
        let proxy_url = format!(
            "http://127.0.0.1:{}",
            proxy_listener.local_addr().expect("proxy addr").port()
        );
        let proxy_hits = Arc::new(AtomicUsize::new(0));
        let proxy_stop = Arc::new(AtomicBool::new(false));
        let proxy_hits_thread = Arc::clone(&proxy_hits);
        let proxy_stop_thread = Arc::clone(&proxy_stop);
        let proxy_handle = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(6);
            while !proxy_stop_thread.load(Ordering::SeqCst) && Instant::now() < deadline {
                match proxy_listener.accept() {
                    Ok((mut stream, _)) => {
                        proxy_hits_thread.fetch_add(1, Ordering::SeqCst);
                        let _ = stream.write_all(
                            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        let health =
            r#"{"status":"ok","sessions":1,"activeWork":false,"activeWorkReporting":"full"}"#;
        let (url, stop, requests, server) = spawn_recording_mock_daemon(
            MockReply::ok(health),
            vec![MockReply::ok(r#"{"workspaces":[]}"#)],
            "secret-token",
            2,
        );
        let saved = override_proxy_environment(&proxy_url);
        let health_result = probe_daemon_health(&url, "secret-token");
        let catalog_result =
            fetch_session_catalog_with_timeout(&url, "secret-token", Duration::from_secs(2));
        restore_proxy_environment(saved);
        stop.store(true, Ordering::SeqCst);
        proxy_stop.store(true, Ordering::SeqCst);
        server.join().expect("daemon server finishes");
        proxy_handle.join().expect("proxy recorder finishes");
        assert!(health_result.is_ok());
        assert!(catalog_result.is_ok());
        assert_eq!(requests.lock().expect("requests").len(), 2);
        assert_eq!(
            proxy_hits.load(Ordering::SeqCst),
            0,
            "loopback daemon requests must bypass proxy environment variables"
        );
    }

    #[test]
    fn catalog_pagination_shares_one_deadline() {
        assert!(remaining_catalog_time(Instant::now()).is_err());
        assert!(remaining_catalog_time(Instant::now() + Duration::from_secs(5)).is_ok());
        let page1 = r#"{"workspaces":[{"workspace":"/repo","workspaceId":"ws-1","cwd":"/repo","nextCursor":"page-2","sessions":[{"sessionId":"s-1","displayName":"Page one"}]}]}"#;
        let page2 = r#"{"workspaces":[{"workspace":"/repo","workspaceId":"ws-1","cwd":"/repo","sessions":[{"sessionId":"s-2","displayName":"Page two"}]}]}"#;
        let (url, server) = spawn_mock_daemon_with_pages(
            MockReply::ok("{}"),
            vec![
                MockReply::delayed_ok(page1, Duration::from_millis(300)),
                MockReply::delayed_ok(page2, Duration::from_millis(850)),
            ],
            "tok",
            2,
        );
        let started = Instant::now();
        let fetched = fetch_session_catalog_with_timeout(&url, "tok", Duration::from_millis(1000));
        let elapsed = started.elapsed();
        server.join().expect("server finishes");
        let fetched = fetched.expect("timed-out continuation keeps the fetched page");
        assert!(
            fetched.incomplete,
            "per-page deadline would have completed both pages"
        );
        assert_eq!(fetched.sessions.len(), 1);
        assert_eq!(fetched.sessions[0].session_id, "s-1");
        assert!(
            elapsed < Duration::from_secs(2),
            "shared deadline should stop paging promptly: {elapsed:?}"
        );
    }

    #[test]
    fn continuation_failure_keeps_parsed_rows_and_marks_incomplete() {
        let health =
            r#"{"status":"ok","sessions":2,"activeWork":true,"activeWorkReporting":"full"}"#;
        let page1 = r#"{"workspaces":[{"workspace":"/repo","workspaceId":"ws-1","cwd":"/repo","nextCursor":"page-2","sessions":[{"sessionId":"s-1","displayName":"Page one active","hasActivePrompt":true}]}]}"#;
        let (url, server) = spawn_mock_daemon_with_pages(
            MockReply::ok(health),
            vec![
                MockReply::ok(page1),
                MockReply::status(500, r#"{"error":"boom"}"#),
            ],
            "tok",
            3,
        );
        let work = probe_active_work(&url, "tok", None);
        server.join().expect("server finishes");
        assert!(work.probe_incomplete);
        assert!(work.needs_warning());
        assert_eq!(work.active_count, 1);
        assert_eq!(work.active_titles, vec!["Page one active"]);
    }

    #[test]
    fn catalog_uses_its_own_timeout_above_the_health_probe_budget() {
        let catalog = r#"{"workspaces":[{"workspaceId":"ws-1","cwd":"/repo","sessions":[{"sessionId":"s-1","displayName":"Slow catalog"}]}]}"#;
        let (url, server) = spawn_mock_daemon_with(
            MockReply::ok("{}"),
            MockReply::delayed_ok(catalog, Duration::from_millis(2200)),
            "tok",
            1,
        );
        let started = Instant::now();
        let fetched = fetch_session_catalog(&url, "tok").expect("slow catalog still succeeds");
        let elapsed = started.elapsed();
        server.join().expect("server finishes");
        assert_eq!(fetched.sessions.len(), 1);
        assert!(!fetched.incomplete);
        assert!(
            elapsed >= Duration::from_millis(2000),
            "delay should exceed PROBE_TIMEOUT so a shared 2s agent would time out: {elapsed:?}"
        );
    }

    #[test]
    fn orchestration_predicates_pin_commit_recovery_and_exit_guards() {
        let flag = AtomicBool::new(false);
        assert!(claim_commit(&flag));
        assert!(!claim_commit(&flag));
        let plan = update_failure_recovery(&flag, true, Some((PathBuf::from("/ws"), true)));
        assert_eq!(plan, Some((PathBuf::from("/ws"), true)));
        assert!(!flag.load(Ordering::SeqCst));
        assert!(
            claim_commit(&flag),
            "restart/exit is permitted after rollback"
        );

        let stopped_flag = AtomicBool::new(true);
        assert_eq!(
            update_failure_recovery(&stopped_flag, false, Some((PathBuf::from("/ws"), true))),
            None
        );
        assert!(!stopped_flag.load(Ordering::SeqCst));
        assert_eq!(
            update_failure_recovery(&AtomicBool::new(true), true, None),
            None
        );

        assert_eq!(update_stop_guard(false, false), UpdateStopGuard::Proceed);
        assert_eq!(update_stop_guard(false, true), UpdateStopGuard::Proceed);
        assert_eq!(update_stop_guard(true, false), UpdateStopGuard::Reject);
        assert_eq!(
            update_stop_guard(true, true),
            UpdateStopGuard::RollbackClaimAndReject
        );

        assert!(update_commit_blocks_user_exit(true, true));
        assert!(!update_commit_blocks_user_exit(false, true));
        assert!(!update_commit_blocks_user_exit(true, false));
        assert!(should_prevent_window_close(true, false, false));
        assert!(should_prevent_window_close(false, true, false));
        assert!(should_prevent_window_close(false, false, true));
        assert!(!should_prevent_window_close(false, false, false));

        let incomplete = ActiveWorkSummary {
            probe_incomplete: true,
            ..ActiveWorkSummary::default()
        };
        let idle = ActiveWorkSummary::default();
        assert!(update_confirmation_required(Some(&incomplete), false));
        assert!(!update_confirmation_required(Some(&idle), false));
        assert!(update_confirmation_required(None, true));
        assert!(!update_confirmation_required(None, false));
    }

    #[test]
    fn truncate_chars_handles_multibyte_utf8_and_whitespace() {
        assert_eq!(truncate_chars("  hello\n   world  ", 20), "hello world");
        assert_eq!(truncate_chars("你好世界测试标题", 5), "你好世界…");
    }
}
