use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use tauri_plugin_updater::Update;
use url::Url;

use crate::{
    hide_main_window, lock, runtime_credentials, save_window_state, start_runtime_async,
    stop_runtime_gracefully, tray, ApplicationState,
};

pub(crate) const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
pub(crate) const DAEMON_GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const DAEMON_PID_EXIT_TIMEOUT: Duration = Duration::from_secs(2);
const CATALOG_REQUEST_BODY: &str =
    r#"{"workspaces":"all","options":{"sortBy":"recencyAt","archiveState":"active","size":20}}"#;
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
    pub sessions: usize,
    #[serde(default)]
    pub pending_permissions: usize,
    #[serde(default)]
    pub active_prompts: usize,
    #[serde(default)]
    pub active_work: bool,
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
    #[serde(default)]
    workspaces: Vec<SessionCatalogWorkspace>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionCatalogWorkspace {
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    sessions: Vec<CatalogSessionEntry>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ActiveWorkSummary {
    pub active_count: usize,
    pub active_prompts: usize,
    pub pending_permissions: usize,
    pub active_work: bool,
    pub active_titles: Vec<String>,
    pub probe_failed: bool,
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
            Some("active" | "unknown")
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
        .build()
        .into()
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
    let body = response
        .into_body()
        .read_to_string()
        .map_err(|error| format!("Failed to read health response: {error}"))?;
    serde_json::from_str::<DaemonHealthSnapshot>(&body)
        .map_err(|error| format!("Failed to parse health response: {error}"))
}

pub(crate) fn fetch_session_catalog(
    base_url: &Url,
    token: &str,
) -> Result<Vec<CatalogSessionEntry>, String> {
    let url = base_url
        .join("sessions/catalog")
        .map_err(|error| format!("Failed to construct session catalog URL: {error}"))?;
    let agent = build_probe_agent();
    let response = agent
        .post(url.as_str())
        .header("Authorization", &format!("Bearer {token}"))
        .header("Content-Type", "application/json")
        .send(CATALOG_REQUEST_BODY)
        .map_err(|error| format!("Session catalog request failed: {error}"))?;
    let body = response
        .into_body()
        .read_to_string()
        .map_err(|error| format!("Failed to read session catalog response: {error}"))?;
    let parsed: SessionCatalogResponse = serde_json::from_str(&body)
        .map_err(|error| format!("Failed to parse session catalog response: {error}"))?;

    let mut sessions = Vec::new();
    for workspace in parsed.workspaces {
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
    Ok(sessions)
}

pub(crate) fn probe_active_work(
    base_url: &Url,
    token: &str,
    cached_hint: Option<&ActiveWorkSummary>,
) -> ActiveWorkSummary {
    let health = match probe_daemon_health(base_url, token) {
        Ok(health) => health,
        Err(_) => {
            if let Some(hint) = cached_hint.filter(|hint| hint.active_count > 0) {
                let mut fallback = hint.clone();
                fallback.probe_failed = true;
                return fallback;
            }
            return ActiveWorkSummary {
                probe_failed: true,
                ..ActiveWorkSummary::default()
            };
        }
    };

    let might_have_active_sessions =
        health.active_prompts > 0 || health.active_work || health.pending_permissions > 0;
    let mut active_sessions = if might_have_active_sessions || health.sessions > 0 {
        fetch_session_catalog(base_url, token)
            .unwrap_or_default()
            .into_iter()
            .filter(is_session_active)
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };

    active_sessions.sort_by(|a, b| {
        session_recency_key(b)
            .cmp(session_recency_key(a))
            .then_with(|| a.session_id.cmp(&b.session_id))
    });

    let active_count = compute_active_task_count(&health, active_sessions.len());
    let active_titles = active_sessions
        .iter()
        .take(MAX_DIALOG_TITLES)
        .map(|session| truncate_chars(&session_display_title(session), MAX_DIALOG_TITLE_CHARS))
        .collect();

    ActiveWorkSummary {
        active_count,
        active_prompts: health.active_prompts,
        pending_permissions: health.pending_permissions,
        active_work: health.active_work,
        active_titles,
        probe_failed: false,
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
    let mut message = format!(
        "Qwen Code currently has {} running.\n\n{action_effect}",
        format_task_count(work.active_count),
    );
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
    if let Some(work) = active_work.filter(|work| work.active_count > 0) {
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
    if work.active_count == 0 {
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
        let active_work = probe_app_active_work(&app);
        let can_hide_to_tray = cfg!(target_os = "macos") || tray::is_available(&app);
        let decision = match active_work {
            Some(ref work) if work.active_count > 0 && can_hide_to_tray => {
                let message = format_active_work_warning(
                    "Quitting will stop the local daemon and interrupt active turns. You can keep running in the system tray instead.",
                    work,
                );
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
            Some(ref work) if work.active_count > 0 => {
                let message = format_active_work_warning(
                    "Quitting will stop the local daemon and interrupt active turns.",
                    work,
                );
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
            _ => ExitDecision::QuitAnyway,
        };

        match decision {
            ExitDecision::KeepInTray => {
                save_window_state(&app);
                hide_main_window(&app);
            }
            ExitDecision::QuitAnyway => {
                let state = app.state::<ApplicationState>();
                if state.exit_confirmed.swap(true, Ordering::SeqCst) {
                    return;
                }
                tray::shutdown(&app);
                save_window_state(&app);
                let _ = stop_runtime_gracefully(
                    &app,
                    DAEMON_GRACEFUL_STOP_TIMEOUT,
                    DAEMON_PID_EXIT_TIMEOUT,
                );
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
    state.exit_confirmed.store(false, Ordering::SeqCst);
    if had_daemon {
        if let Some((workspace, create_if_missing)) = recovery_workspace {
            let _ = start_runtime_async(app.clone(), workspace, create_if_missing);
        }
    }
    tray::request_refresh(app);
}

async fn confirm_update_install(
    app: &AppHandle,
    version: &str,
    active_work: Option<&ActiveWorkSummary>,
    require_idle_confirmation: bool,
) -> Result<bool, String> {
    let has_active_work = active_work.is_some_and(|work| work.active_count > 0);
    if !has_active_work && !require_idle_confirmation {
        return Ok(true);
    }
    let message = format_update_confirm_message(version, active_work);
    let (title, kind, confirm_button) = if has_active_work {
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

pub(crate) async fn confirm_and_install_update(
    app: &AppHandle,
    update: Update,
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

    let version = update.version.clone();
    let active_work = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || probe_app_active_work(&app)
    })
    .await
    .map_err(|error| format!("Failed to inspect active daemon tasks: {error}"))?;

    let has_active_work = active_work
        .as_ref()
        .is_some_and(|work| work.active_count > 0);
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
            .is_some_and(|work| work.active_count > 0)
            && !confirm_update_install(app, &version, late_active_work.as_ref(), false).await?
        {
            return Ok(UpdateInstallOutcome::Cancelled);
        }
    }

    if state.exit_confirmed.swap(true, Ordering::SeqCst) {
        return Ok(UpdateInstallOutcome::Cancelled);
    }
    let had_daemon = runtime_credentials(app).is_some()
        || state.starting.load(Ordering::SeqCst) != 0
        || lock(&state.pending_runtime).is_some();
    let recovery_workspace = lock(&state.last_workspace).clone();

    // Gracefully stop the bundled daemon and poll for PID exit before running
    // the platform installer so binary/runtime file locks are released.
    let stop_ok = match tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || {
            save_window_state(&app);
            let stopped = stop_runtime_gracefully(
                &app,
                DAEMON_GRACEFUL_STOP_TIMEOUT,
                DAEMON_PID_EXIT_TIMEOUT,
            );
            *lock(&app.state::<ApplicationState>().origin) = None;
            stopped
        }
    })
    .await
    {
        Ok(stopped) => stopped,
        Err(error) => {
            restore_daemon_after_failed_update(app, had_daemon, recovery_workspace.clone());
            return Err(format!(
                "Failed while stopping local daemon for update: {error}"
            ));
        }
    };
    if !stop_ok {
        restore_daemon_after_failed_update(app, had_daemon, recovery_workspace);
        return Err(format!(
            "Local daemon did not exit before installing update {version}; update was cancelled."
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
        compute_active_task_count, fetch_session_catalog, format_active_work_warning,
        format_update_confirm_message, interpret_exit_dialog_result, is_session_active,
        probe_active_work, probe_daemon_health, truncate_chars, try_begin_lifecycle_action_flag,
        ActiveWorkSummary, CatalogSessionEntry, DaemonHealthSnapshot, ExitDecision, CANCEL_LABEL,
        KEEP_RUNNING_IN_TRAY_LABEL, QUIT_ANYWAY_LABEL,
    };
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;
    use std::thread;
    use tauri_plugin_dialog::MessageDialogResult;
    use url::Url;

    fn spawn_mock_daemon(
        health_body: &'static str,
        catalog_body: &'static str,
        expected_token: &'static str,
        expected_requests: usize,
    ) -> (Url, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock daemon");
        let port = listener.local_addr().expect("local addr").port();
        let handle = thread::spawn(move || {
            for _ in 0..expected_requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buffer = [0_u8; 4096];
                let bytes = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..bytes]);
                let auth_ok = request.lines().any(|line| {
                    line.eq_ignore_ascii_case(&format!("authorization: bearer {expected_token}"))
                });
                let first_line = request.lines().next().unwrap_or("");
                let (status, body) = if !auth_ok {
                    ("401 Unauthorized", r#"{"error":"unauthorized"}"#)
                } else if first_line.starts_with("GET /health?deep=true") {
                    ("200 OK", health_body)
                } else if first_line.starts_with("POST /sessions/catalog") {
                    ("200 OK", catalog_body)
                } else {
                    ("404 Not Found", r#"{"error":"not_found"}"#)
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        (
            Url::parse(&format!("http://127.0.0.1:{port}/")).expect("mock URL"),
            handle,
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
        };
        assert_eq!(compute_active_task_count(&health, 1), 1);
        assert_eq!(compute_active_task_count(&health, 3), 3);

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
        let sessions = fetch_session_catalog(&url, "tok-123").expect("catalog");
        server.join().expect("server finishes");

        assert!(!work.probe_failed);
        assert_eq!(work.active_count, 2);
        assert_eq!(work.active_prompts, 1);
        assert!(work.active_work);
        assert_eq!(work.active_titles, vec!["Fix auth bug", "Older active"]);
        assert_eq!(sessions[0].workspace_id.as_deref(), Some("ws-1"));
        assert_eq!(sessions[0].workspace_cwd.as_deref(), Some("/repo"));
    }

    #[test]
    fn probe_active_work_falls_back_to_cached_active_hint_on_probe_failure() {
        let dead_url = Url::parse("http://127.0.0.1:1/").expect("dead URL");
        let cached = ActiveWorkSummary {
            active_count: 2,
            active_prompts: 2,
            pending_permissions: 0,
            active_work: true,
            active_titles: vec!["Build release".to_string()],
            probe_failed: false,
        };
        let work = probe_active_work(&dead_url, "tok", Some(&cached));
        assert!(work.probe_failed);
        assert_eq!(work.active_count, 2);
        assert_eq!(work.active_titles, vec!["Build release"]);

        let fail_open = probe_active_work(&dead_url, "tok", None);
        assert!(fail_open.probe_failed);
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
            active_prompts: 4,
            pending_permissions: 0,
            active_work: true,
            active_titles: vec![
                "Task A".to_string(),
                "Task B".to_string(),
                "Task C".to_string(),
            ],
            probe_failed: false,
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
    }

    #[test]
    fn truncate_chars_handles_multibyte_utf8_and_whitespace() {
        assert_eq!(truncate_chars("  hello\n   world  ", 20), "hello world");
        assert_eq!(truncate_chars("你好世界测试标题", 5), "你好世界…");
    }
}
