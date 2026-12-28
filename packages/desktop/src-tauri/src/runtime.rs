#[cfg(target_os = "linux")]
use crate::runtime_recovery::{RecoveryHandle, RecoveryNamespace};
#[cfg(unix)]
use command_group::{CommandGroup, GroupChild, Signal, UnixChildExt};
use rand::RngCore;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, MutexGuard, OnceLock,
};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use url::Url;

const LISTEN_PREFIX: &str = "qwen serve listening on ";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(45);
const HEALTH_RETRY_INTERVAL: Duration = Duration::from_millis(100);
const HEALTH_REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GracefulStopOutcome {
    NoChild,
    Exited,
    Unverified,
}

impl GracefulStopOutcome {
    pub(crate) fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Self::Unverified, _) | (_, Self::Unverified) => Self::Unverified,
            (Self::Exited, _) | (_, Self::Exited) => Self::Exited,
            (Self::NoChild, Self::NoChild) => Self::NoChild,
        }
    }

    pub(crate) fn verified(self) -> bool {
        !matches!(self, Self::Unverified)
    }
}
const FAILURE_OUTPUT_LIMIT: usize = 16 * 1024;
static NEXT_RUNTIME_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

struct SharedChildInner {
    child: Mutex<Option<GroupChild>>,
    outcome: OnceLock<GracefulStopOutcome>,
    stop_unconfirmed: Arc<AtomicBool>,
}

#[derive(Clone)]
pub(crate) struct SharedChild {
    inner: Arc<SharedChildInner>,
}

impl SharedChild {
    #[cfg(all(unix, test))]
    fn new(child: GroupChild) -> Self {
        Self::from_child(Some(child), Arc::default())
    }

    #[cfg(test)]
    fn empty() -> Self {
        Self::from_child(None, Arc::default())
    }

    #[cfg(test)]
    pub(crate) fn seeded_for_test(outcome: GracefulStopOutcome) -> Self {
        let handle = Self::empty();
        handle.stop_with_operation(|_| outcome);
        handle
    }

    fn from_child(child: Option<GroupChild>, stop_unconfirmed: Arc<AtomicBool>) -> Self {
        Self {
            inner: Arc::new(SharedChildInner {
                child: Mutex::new(child),
                outcome: OnceLock::new(),
                stop_unconfirmed,
            }),
        }
    }

    fn lock_child(&self) -> MutexGuard<'_, Option<GroupChild>> {
        match self.inner.child.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn stop_with(&self, graceful_timeout: Option<Duration>) -> GracefulStopOutcome {
        self.stop_with_operation(move |taken| match taken {
            Some(mut child) => {
                let waited = match graceful_timeout {
                    Some(timeout) => stop_runtime_child_gracefully(&mut child, timeout),
                    None => stop_runtime_child(&mut child),
                };
                stop_outcome(true, waited)
            }
            None => stop_outcome(false, false),
        })
    }

    fn stop_with_operation<F>(&self, operation: F) -> GracefulStopOutcome
    where
        F: FnOnce(Option<GroupChild>) -> GracefulStopOutcome,
    {
        *self.inner.outcome.get_or_init(|| {
            let taken = self.lock_child().take();
            let outcome = operation(taken);
            // Startup cleanup can drop the last pending handle before the next
            // stop sees it. Publish failure before releasing any waiting caller.
            if !outcome.verified() {
                crate::latch_stop_unconfirmed(&self.inner.stop_unconfirmed);
            }
            outcome
        })
    }
}

#[cfg(windows)]
mod windows_job;
#[cfg(windows)]
use windows_job::{spawn_runtime_group, GroupChild};

#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeStopped {
    pub(crate) runtime_id: u64,
    pub(crate) status: String,
}

pub struct DesktopRuntime {
    id: u64,
    pub base_url: Url,
    token: String,
    child: SharedChild,
    stopping: Arc<AtomicBool>,
    #[cfg(target_os = "linux")]
    recovery: Option<Arc<RecoveryHandle>>,
    monitored: AtomicBool,
}

impl DesktopRuntime {
    pub fn id(&self) -> u64 {
        self.id
    }

    pub fn start(
        app: &AppHandle,
        workspace: &Path,
        conversations_dir: Option<&Path>,
        log_path: &Path,
        on_spawned: impl FnOnce(SharedChild, Arc<AtomicBool>),
    ) -> Result<Self, String> {
        let id = NEXT_RUNTIME_ID.fetch_add(1, Ordering::Relaxed);
        let layout = RuntimeLayout::resolve(app)?;
        #[cfg(target_os = "linux")]
        let recovery_disabled = crate::desktop_state::settings_persistence_disabled();
        #[cfg(target_os = "linux")]
        let recovery_namespace = RecoveryNamespace::capture(
            app.path()
                .home_dir()
                .map_err(|error| format!("Failed to identify Desktop home directory: {error}"))?,
            std::env::var_os("QWEN_DESKTOP_RUNTIME_DIR")
                .is_some()
                .then_some(layout.entry.as_path()),
            app.package_info().version.to_string(),
        )?;
        #[cfg(target_os = "linux")]
        let recovery_directory = app
            .path()
            .app_data_dir()
            .map_err(|error| format!("Failed to resolve Desktop recovery directory: {error}"))?
            .join("runtime-recovery");
        #[cfg(target_os = "linux")]
        if let Some(recovery) = RecoveryHandle::find(
            &recovery_directory,
            workspace,
            &recovery_namespace,
            recovery_disabled,
        )? {
            if wait_for_recovered_health(&recovery)? {
                return Ok(Self {
                    id,
                    base_url: recovery.url().clone(),
                    token: recovery.token().to_string(),
                    child: SharedChild::from_child(
                        None,
                        Arc::clone(&app.state::<crate::ApplicationState>().stop_unconfirmed),
                    ),
                    stopping: Arc::new(AtomicBool::new(false)),
                    monitored: AtomicBool::new(false),
                    recovery: Some(Arc::new(recovery)),
                });
            }
            recovery.remove_if_stopped()?;
        }
        // Callers pass a workspace already resolved by resolve_workspace.
        let token = random_token();
        let mut command = Command::new(&layout.node);
        command
            .arg(&layout.entry)
            .args(runtime_arguments(workspace, conversations_dir))
            .current_dir(workspace)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("QWEN_CODE_DESKTOP", "1")
            .env("QWEN_SERVER_TOKEN", &token);
        apply_daemon_env(&mut command);

        let log = Arc::new(Mutex::new(open_log(log_path)?));
        let mut child = spawn_runtime_group(&mut command)
            .map_err(|error| format!("Failed to start bundled Qwen Code runtime: {error}"))?;
        let stdout = child.inner().stdout.take();
        let stderr = child.inner().stderr.take();
        let child = SharedChild::from_child(
            Some(child),
            Arc::clone(&app.state::<crate::ApplicationState>().stop_unconfirmed),
        );
        let (Some(stdout), Some(stderr)) = (stdout, stderr) else {
            stop_runtime_handle(&child);
            return Err("Bundled runtime output was not captured.".to_string());
        };
        let failure_output = Arc::new(Mutex::new(String::new()));
        if std::env::var_os("QWEN_CLI_ENTRY").is_some() {
            append_log(
                &log,
                "desktop",
                "Ignoring inherited QWEN_CLI_ENTRY to use the bundled CLI.",
            );
        }
        let (listen_sender, listen_receiver) = std::sync::mpsc::channel();
        capture_stdout(
            stdout,
            Arc::clone(&failure_output),
            Arc::clone(&log),
            listen_sender,
        );
        capture_stderr(stderr, Arc::clone(&failure_output), log);

        // Share the child before blocking on startup so a concurrent stop
        // (app exit, restart, or a newer start) can kill an in-flight daemon
        // instead of orphaning it in its own process group.
        let stopping = Arc::new(AtomicBool::new(false));
        on_spawned(child.clone(), Arc::clone(&stopping));

        let base_url = match wait_for_listening(&child, listen_receiver, &token, &failure_output) {
            Ok(url) => url,
            Err(error) => {
                stop_runtime_handle(&child);
                return Err(error);
            }
        };
        #[cfg(target_os = "linux")]
        let recovery = {
            let pid = child
                .lock_child()
                .as_mut()
                .map(|process| process.inner().id())
                .ok_or_else(|| {
                    "Desktop startup was stopped before recovery registration.".to_string()
                })?;
            match RecoveryHandle::publish(
                &recovery_directory,
                workspace,
                &recovery_namespace,
                pid,
                &base_url,
                &token,
                recovery_disabled,
            ) {
                Ok(recovery) => recovery.map(Arc::new),
                Err(error) => {
                    stop_runtime_handle(&child);
                    return Err(error);
                }
            }
        };
        Ok(Self {
            id,
            base_url,
            token,
            child,
            stopping,
            #[cfg(target_os = "linux")]
            recovery,
            monitored: AtomicBool::new(false),
        })
    }

    #[cfg(test)]
    pub(crate) fn for_test(id: u64) -> Self {
        Self {
            id,
            base_url: Url::parse("http://127.0.0.1:1/").expect("test runtime URL"),
            token: "test-token".to_string(),
            child: SharedChild::from_child(None, Arc::new(AtomicBool::new(false))),
            stopping: Arc::new(AtomicBool::new(false)),
            monitored: AtomicBool::new(false),
            #[cfg(target_os = "linux")]
            recovery: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn is_monitored(&self) -> bool {
        self.monitored.load(Ordering::SeqCst)
    }

    pub fn monitor_with<F>(&self, emit: F)
    where
        F: Fn(RuntimeStopped) + Send + Sync + 'static,
    {
        self.monitored.store(true, Ordering::SeqCst);
        monitor_runtime(
            self.id,
            self.child.clone(),
            Arc::clone(&self.stopping),
            #[cfg(target_os = "linux")]
            self.recovery.clone(),
            emit,
        );
    }

    pub fn stop(&self) -> GracefulStopOutcome {
        self.stop_with(None, true)
    }

    pub fn stop_gracefully(&self, graceful_timeout: Duration) -> GracefulStopOutcome {
        self.stop_with(Some(graceful_timeout), true)
    }

    // A cancelled startup must detach from a survivor, never stop it.
    pub fn stop_owned(&self) {
        self.stop_with(None, false);
    }

    fn stop_with(&self, timeout: Option<Duration>, _stop_adopted: bool) -> GracefulStopOutcome {
        self.stopping.store(true, Ordering::SeqCst);
        let outcome = self.child.stop_with(timeout);
        #[cfg(target_os = "linux")]
        if let Some(recovery) = &self.recovery {
            if _stop_adopted && outcome == GracefulStopOutcome::NoChild {
                return match recovery.stop() {
                    Ok(()) => GracefulStopOutcome::Exited,
                    Err(error) => {
                        eprintln!("{error}");
                        GracefulStopOutcome::Unverified
                    }
                };
            }
            if let Err(error) = recovery.remove_if_stopped() {
                eprintln!("{error}");
            }
        }
        outcome
    }

    pub fn base_url(&self) -> &Url {
        &self.base_url
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn authenticated_web_url(&self) -> Url {
        let mut url = self.base_url.clone();
        url.set_fragment(Some(&format!("token={}", self.token)));
        url
    }

    pub fn authenticated_session_url(&self, session_id: &str, workspace_id: Option<&str>) -> Url {
        let mut url = self.base_url.clone();
        if let Ok(mut segments) = url.path_segments_mut() {
            segments.clear();
            segments.push("session");
            segments.push(session_id);
        }
        if let Some(id) = workspace_id.filter(|value| !value.is_empty()) {
            url.query_pairs_mut().append_pair("workspace", id);
        }
        url.set_fragment(Some(&format!("token={}", self.token)));
        url
    }
}

impl Drop for DesktopRuntime {
    fn drop(&mut self) {
        self.stop_owned();
    }
}

#[cfg(unix)]
fn spawn_runtime_group(command: &mut Command) -> std::io::Result<GroupChild> {
    command.group_spawn()
}

struct RuntimeLayout {
    node: PathBuf,
    entry: PathBuf,
}

impl RuntimeLayout {
    fn resolve(app: &AppHandle) -> Result<Self, String> {
        let root = if let Some(path) = std::env::var_os("QWEN_DESKTOP_RUNTIME_DIR") {
            PathBuf::from(path)
        } else if cfg!(debug_assertions) {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("runtime")
                .join("qwen-code")
        } else {
            app.path()
                .resource_dir()
                .map_err(|error| format!("Failed to resolve desktop resources: {error}"))?
                .join("runtime")
                .join("qwen-code")
        };
        let (node, entry) = layout_from_root(root);
        require_file(&node, "Node.js runtime")?;
        require_file(&entry, "Qwen Code runtime entry")?;
        Ok(Self { node, entry })
    }
}

fn layout_from_root(root: PathBuf) -> (PathBuf, PathBuf) {
    let node = if cfg!(windows) {
        root.join("node").join("node.exe")
    } else {
        root.join("node").join("bin").join("node")
    };
    let entry = root.join("lib").join("cli-entry.js");
    // Tauri's resource_dir() returns `\\?\` verbatim paths on Windows, and
    // Node's entry-script resolution cannot handle that prefix (#8929).
    (
        dunce::simplified(&node).to_path_buf(),
        dunce::simplified(&entry).to_path_buf(),
    )
}

fn require_file(path: &Path, description: &str) -> Result<(), String> {
    if path.is_file() {
        return Ok(());
    }
    Err(format!("{description} is missing at {}", path.display()))
}

fn ensure_supported_workspace_path(path: &Path) -> Result<(), String> {
    if matches!(
        path.components().next(),
        Some(Component::Prefix(prefix)) if prefix.kind().is_verbatim()
    ) {
        return Err(format!(
            "Desktop workspace path uses an unsupported Windows extended-length form: {}. Choose a local drive path; network (UNC) shares, paths over 260 characters, and names ending in a dot or space are not supported.",
            path.display()
        ));
    }
    Ok(())
}

pub(crate) fn resolve_workspace(configured: &Path) -> Result<PathBuf, String> {
    // dunce::canonicalize strips the Windows `\\?\` prefix when safe (#8615).
    let workspace = dunce::canonicalize(configured).map_err(|error| {
        format!(
            "Failed to resolve desktop workspace {}: {error}",
            configured.display()
        )
    })?;
    ensure_supported_workspace_path(&workspace)?;
    if workspace.is_dir() {
        Ok(workspace)
    } else {
        Err(format!(
            "Desktop workspace is not a directory: {}",
            workspace.display()
        ))
    }
}

fn random_token() -> String {
    use std::fmt::Write as _;
    let mut bytes = [0_u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    let mut token = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(token, "{byte:02x}");
    }
    token
}

fn capture_stdout(
    stdout: impl Read + Send + 'static,
    failure_output: Arc<Mutex<String>>,
    log: Arc<Mutex<File>>,
    listen_sender: std::sync::mpsc::Sender<Url>,
) {
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            append_failure_output(&failure_output, &line);
            append_log(&log, "stdout", &line);
            if let Some(url) = parse_listening_url(&line) {
                let _ = listen_sender.send(url);
            }
        }
    });
}

fn capture_stderr(
    stderr: impl Read + Send + 'static,
    failure_output: Arc<Mutex<String>>,
    log: Arc<Mutex<File>>,
) {
    thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            append_failure_output(&failure_output, &line);
            append_log(&log, "stderr", &line);
        }
    });
}

fn append_failure_output(output: &Mutex<String>, line: &str) {
    let mut output = match output.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if output.len() >= FAILURE_OUTPUT_LIMIT {
        return;
    }
    let remaining = FAILURE_OUTPUT_LIMIT - output.len();
    let mut end = line.len().min(remaining);
    while end > 0 && !line.is_char_boundary(end) {
        end -= 1;
    }
    if end == 0 {
        return;
    }
    output.push_str(&line[..end]);
    if output.len() < FAILURE_OUTPUT_LIMIT {
        output.push('\n');
    }
}

fn open_log(path: &Path) -> Result<File, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create desktop log directory: {error}"))?;
    }
    File::options()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("Failed to open desktop runtime log: {error}"))
}

#[cfg(windows)]
fn stop_runtime_child(child: &mut GroupChild) -> bool {
    child.terminate_and_wait(Duration::from_secs(2))
}

#[cfg(unix)]
fn kill_group_alive(pgid: i32) -> bool {
    if pgid <= 0 {
        return false;
    }
    let result = unsafe { libc::kill(-pgid, 0) };
    if result == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(any(target_os = "linux", test))]
fn proc_stat_group(stat: &[u8]) -> Option<(i32, bool)> {
    // Linux comm can contain ')' and arbitrary bytes, including truncated UTF-8.
    let end = stat.iter().rposition(|byte| *byte == b')')?;
    let mut fields = std::str::from_utf8(&stat[end + 1..])
        .ok()?
        .split_ascii_whitespace();
    let state = fields.next()?;
    let pgid = fields.nth(1)?.parse().ok()?;
    Some((pgid, !matches!(state, "Z" | "X" | "x")))
}

#[cfg(target_os = "linux")]
fn process_group_alive(pgid: i32) -> bool {
    if !kill_group_alive(pgid) {
        return false;
    }
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return kill_group_alive(pgid);
    };
    let mut saw_zombie = false;
    for entry in entries.flatten() {
        let Ok(_pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let Ok(stat) = std::fs::read(entry.path().join("stat")) else {
            continue;
        };
        let Some((member_pgid, alive)) = proc_stat_group(&stat) else {
            continue;
        };
        if member_pgid == pgid {
            if alive {
                return true;
            }
            saw_zombie = true;
        }
    }
    // An incomplete /proc scan is not proof of exit. Only ignore a group
    // that is still present when we actually observed its zombie members.
    !saw_zombie && kill_group_alive(pgid)
}

#[cfg(all(unix, not(target_os = "linux")))]
fn process_group_alive(pgid: i32) -> bool {
    kill_group_alive(pgid)
}

#[cfg(unix)]
fn wait_for_process_group_exit(child: &mut GroupChild, timeout: Duration) -> bool {
    let pgid = child.id() as i32;
    let deadline = Instant::now() + timeout;
    loop {
        // Reap the leader without blocking past the deadline, even if a
        // signal failed or the process is stuck in uninterruptible I/O.
        if matches!(child.try_wait(), Ok(Some(_))) && !process_group_alive(pgid) {
            return true;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        thread::sleep(STOP_POLL_INTERVAL.min(deadline - now));
    }
}

#[cfg(unix)]
fn stop_runtime_child(child: &mut GroupChild) -> bool {
    let _ = child.kill();
    wait_for_process_group_exit(child, Duration::from_secs(2))
}

#[cfg(all(unix, test))]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if result == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(unix)]
fn stop_runtime_child_gracefully(child: &mut GroupChild, graceful_timeout: Duration) -> bool {
    let _ = child.signal(Signal::SIGTERM);
    wait_for_process_group_exit(child, graceful_timeout) || stop_runtime_child(child)
}

#[cfg(windows)]
fn stop_runtime_child_gracefully(child: &mut GroupChild, _graceful_timeout: Duration) -> bool {
    // Always terminate the whole job, even if the leader already exited.
    stop_runtime_child(child)
}

fn stop_outcome(took_child: bool, wait_succeeded: bool) -> GracefulStopOutcome {
    match (took_child, wait_succeeded) {
        (false, _) => GracefulStopOutcome::NoChild,
        (true, true) => GracefulStopOutcome::Exited,
        (true, false) => GracefulStopOutcome::Unverified,
    }
}

// Pending and running handles share one stop and its final observation.
pub(crate) fn stop_runtime_handle(child: &SharedChild) -> GracefulStopOutcome {
    child.stop_with(None)
}

// Report success only after observing the entire process group or job exit.
pub(crate) fn graceful_stop_runtime_handle(
    child: &SharedChild,
    graceful_timeout: Duration,
) -> GracefulStopOutcome {
    child.stop_with(Some(graceful_timeout))
}

fn append_log(log: &Mutex<File>, stream: &str, line: &str) {
    let mut log = match log.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let _ = writeln!(log, "[{stream}] {line}");
    let _ = log.flush();
}

fn monitor_exit_signal(stopping: bool, exit: Option<String>) -> Option<String> {
    if stopping {
        None
    } else {
        exit
    }
}

fn monitor_runtime<F>(
    id: u64,
    child: SharedChild,
    stopping: Arc<AtomicBool>,
    #[cfg(target_os = "linux")] recovery: Option<Arc<RecoveryHandle>>,
    emit: F,
) where
    F: Fn(RuntimeStopped) + Send + Sync + 'static,
{
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(250));
        if stopping.load(Ordering::SeqCst) {
            return;
        }
        let exit = {
            let mut guard = child.lock_child();
            if let Some(process) = guard.as_mut() {
                match process.try_wait() {
                    Ok(Some(status)) => Some(status.to_string()),
                    Ok(None) => None,
                    Err(error) => Some(format!("failed to inspect daemon: {error}")),
                }
            } else {
                #[cfg(target_os = "linux")]
                {
                    match recovery.as_ref().map(|recovery| recovery.is_alive()) {
                        Some(Ok(true)) => None,
                        Some(Ok(false)) => Some("adopted daemon exited".to_string()),
                        Some(Err(error)) => Some(error),
                        None => return,
                    }
                }
                #[cfg(not(target_os = "linux"))]
                return;
            }
        };
        if let Some(status) = exit {
            let _ = stop_runtime_handle(&child);
            #[cfg(target_os = "linux")]
            if let Some(recovery) = &recovery {
                if let Err(error) = recovery.remove_if_stopped() {
                    eprintln!("{error}");
                }
            }
            if let Some(status) = monitor_exit_signal(stopping.load(Ordering::SeqCst), Some(status))
            {
                emit(RuntimeStopped {
                    runtime_id: id,
                    status,
                });
            }
            return;
        }
    });
}

fn parse_listening_url(line: &str) -> Option<Url> {
    let rest = line.strip_prefix(LISTEN_PREFIX)?;
    let raw_url = rest.split_whitespace().next()?;
    let url = Url::parse(raw_url).ok()?;
    if url.scheme() == "http" && url.host_str() == Some("127.0.0.1") {
        Some(url)
    } else {
        None
    }
}

enum StartupChildState {
    Running,
    Exited(String),
    // A concurrent stop took the child out of the shared handle while startup
    // was still in flight.
    Stopped,
}

fn startup_child_state(child: &SharedChild) -> Result<StartupChildState, String> {
    let mut guard = child.lock_child();
    let Some(process) = guard.as_mut() else {
        return Ok(StartupChildState::Stopped);
    };
    match process.try_wait() {
        Ok(Some(status)) => Ok(StartupChildState::Exited(status.to_string())),
        Ok(None) => Ok(StartupChildState::Running),
        Err(error) => Err(format!("Failed to inspect bundled runtime: {error}")),
    }
}

fn wait_for_listening(
    child: &SharedChild,
    listen_receiver: std::sync::mpsc::Receiver<Url>,
    token: &str,
    failure_output: &Mutex<String>,
) -> Result<Url, String> {
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        match startup_child_state(child)? {
            StartupChildState::Running => {}
            StartupChildState::Exited(status) => {
                return Err(startup_error(
                    &format!("Bundled runtime exited with status {status}."),
                    failure_output,
                ));
            }
            StartupChildState::Stopped => {
                return Err(startup_error(
                    "Runtime startup was stopped before the daemon was ready.",
                    failure_output,
                ));
            }
        }
        match listen_receiver.recv_timeout(HEALTH_RETRY_INTERVAL) {
            Ok(url) => return wait_for_health(child, url, token, deadline, failure_output),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(startup_error(
                    "Bundled runtime closed stdout before reporting its listening URL.",
                    failure_output,
                ));
            }
        }
        if Instant::now() >= deadline {
            return Err(startup_error(
                "Timed out waiting for the bundled runtime to listen.",
                failure_output,
            ));
        }
    }
}

fn build_health_wait_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(HEALTH_REQUEST_TIMEOUT))
        .max_redirects(0)
        .proxy(None)
        .build()
        .into()
}

fn wait_for_health(
    child: &SharedChild,
    base_url: Url,
    token: &str,
    deadline: Instant,
    failure_output: &Mutex<String>,
) -> Result<Url, String> {
    // `?deep=true` matters: the serve fast path answers a shallow `/health`
    // from its bootstrap app before the real runtime (and the Web Shell) is
    // mounted. Deep health stays 503 (`reason: "bootstrap"`) until the
    // runtime app is ready, so navigating after a 200 cannot race into the
    // deferred-runtime window.
    let health_url = base_url
        .join("health?deep=true")
        .map_err(|error| format!("Failed to construct runtime health URL: {error}"))?;
    let agent = build_health_wait_agent();
    while Instant::now() < deadline {
        match startup_child_state(child)? {
            StartupChildState::Running => {}
            StartupChildState::Exited(status) => {
                return Err(startup_error(
                    &format!("Bundled runtime exited with status {status}."),
                    failure_output,
                ));
            }
            StartupChildState::Stopped => {
                return Err(startup_error(
                    "Runtime startup was stopped before the daemon was ready.",
                    failure_output,
                ));
            }
        }
        let response = agent
            .get(health_url.as_str())
            .header("Authorization", &format!("Bearer {token}"))
            .call();
        if response.is_ok_and(|response| {
            response
                .into_body()
                .read_to_string()
                .is_ok_and(|body| body.contains("\"status\":\"ok\""))
        }) {
            return Ok(base_url);
        }
        thread::sleep(HEALTH_RETRY_INTERVAL);
    }
    Err(startup_error(
        "Timed out waiting for the bundled runtime health check.",
        failure_output,
    ))
}

#[cfg(target_os = "linux")]
fn wait_for_recovered_health(recovery: &RecoveryHandle) -> Result<bool, String> {
    let health_url = recovery
        .url()
        .join("health?deep=true")
        .map_err(|error| format!("Failed to construct recovery health URL: {error}"))?;
    let agent = build_health_wait_agent();
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    while Instant::now() < deadline {
        if !recovery.is_alive()? {
            return Ok(false);
        }
        let response = agent
            .get(health_url.as_str())
            .header("Authorization", &format!("Bearer {}", recovery.token()))
            .call();
        if response.is_ok_and(|response| {
            response.into_body().read_to_string().is_ok_and(|body| {
                serde_json::from_str::<serde_json::Value>(&body).is_ok_and(|body| {
                    body.get("status").and_then(|status| status.as_str()) == Some("ok")
                })
            })
        }) {
            return Ok(true);
        }
        thread::sleep(HEALTH_RETRY_INTERVAL);
    }
    Err("The previous Desktop backend is alive but could not be authenticated; no competing backend was started.".to_string())
}

fn startup_error(message: &str, output: &Mutex<String>) -> String {
    let output = match output.lock() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    };
    if output.trim().is_empty() {
        message.to_string()
    } else {
        format!("{message}\n\nRuntime output:\n{}", output.trim())
    }
}

fn runtime_arguments(workspace: &Path, conversations_dir: Option<&Path>) -> Vec<OsString> {
    let mut args: Vec<OsString> = [
        OsString::from("serve"),
        OsString::from("--port"),
        OsString::from("0"),
        OsString::from("--hostname"),
        OsString::from("127.0.0.1"),
        OsString::from("--require-auth"),
        OsString::from("--workspace"),
        workspace.as_os_str().to_owned(),
    ]
    .into_iter()
    .collect();
    if let Some(dir) = conversations_dir {
        args.push(OsString::from("--conversations-dir"));
        args.push(dir.as_os_str().to_owned());
    }
    args.push(OsString::from("--no-open"));
    args
}

// macOS apps launched from Finder or Dock run in launchd's GUI domain and
// inherit its minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin), so the daemon's
// shell subprocesses cannot find user tooling such as gh, docker, Homebrew
// installs, or CLIs under ~/.local/bin (#12690). The standard user locations
// are prepended and the inherited PATH is kept after them. Other platforms
// inherit a full session PATH and are left untouched.
#[cfg(target_os = "macos")]
fn daemon_path_prepend_entries() -> Vec<String> {
    let mut entries = vec![
        "/opt/homebrew/bin".to_string(),
        "/opt/homebrew/sbin".to_string(),
        "/usr/local/bin".to_string(),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        entries.push(format!("{}/.local/bin", home.to_string_lossy()));
    }
    entries
}

#[cfg(not(target_os = "macos"))]
fn daemon_path_prepend_entries() -> Vec<String> {
    Vec::new()
}

// Prepend entries that are not already present in `inherited`. Entries that
// are present keep their original position; the inherited value is preserved
// verbatim as the tail (no empty entry when `inherited` is empty).
fn merged_daemon_path(inherited: &str, prepend: &[String]) -> String {
    let mut merged: Vec<String> = Vec::new();
    for entry in prepend {
        if !inherited
            .split(':')
            .any(|existing| existing == entry.as_str())
        {
            merged.push(entry.clone());
        }
    }
    if !inherited.is_empty() {
        merged.extend(inherited.split(':').map(str::to_owned));
    }
    merged.join(":")
}

fn apply_daemon_env(command: &mut Command) {
    // ACP children must use the same bundled entry as the daemon (process.argv[1]).
    command.env_remove("QWEN_CLI_ENTRY");

    // macOS GUI apps inherit launchd's minimal PATH, which hides user tooling.
    let prepend = daemon_path_prepend_entries();
    if prepend.is_empty() {
        return;
    }
    let inherited = std::env::var_os("PATH")
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    command.env("PATH", merged_daemon_path(&inherited, &prepend));
}

#[cfg(test)]
mod tests {
    use super::{
        append_failure_output, apply_daemon_env, build_health_wait_agent,
        daemon_path_prepend_entries, merged_daemon_path, monitor_exit_signal, parse_listening_url,
        resolve_workspace, runtime_arguments, stop_runtime_handle, DesktopRuntime,
        GracefulStopOutcome, RuntimeStopped, SharedChild, FAILURE_OUTPUT_LIMIT,
    };
    #[cfg(unix)]
    use super::{
        graceful_stop_runtime_handle, is_pid_alive, process_group_alive, spawn_runtime_group,
        stop_outcome, wait_for_listening,
    };
    #[cfg(windows)]
    use super::{layout_from_root, spawn_runtime_group, stop_runtime_child_gracefully};
    use std::path::Path;
    #[cfg(windows)]
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::time::Duration;
    use url::Url;

    #[test]
    fn resolve_workspace_strips_windows_verbatim_prefix() {
        let dir = std::env::temp_dir().join(format!("qwen-desktop-ws-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create temp workspace");
        let resolved = resolve_workspace(&dir).expect("resolve workspace");
        std::fs::remove_dir_all(&dir).expect("cleanup temp workspace");
        let resolved = resolved.to_string_lossy();
        assert!(
            !resolved.starts_with("\\\\?\\"),
            "workspace keeps the verbatim prefix: {resolved}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn rejects_residual_windows_verbatim_workspace_paths() {
        for path in [
            r"\\?\C:\workspace",
            r"\\?\UNC\server\share",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1",
        ] {
            let error = super::ensure_supported_workspace_path(Path::new(path))
                .expect_err("reject residual verbatim path");
            assert!(error.contains("unsupported Windows extended-length form"));
        }
    }

    #[cfg(windows)]
    #[test]
    fn resolve_workspace_rejects_residual_verbatim_paths() {
        use std::os::windows::ffi::OsStrExt;

        let base =
            std::env::temp_dir().join(format!("qwen-desktop-long-ws-{}", std::process::id()));
        let mut workspace = PathBuf::from(format!(r"\\?\{}", base.display()));
        while workspace.as_os_str().encode_wide().count() <= 270 {
            workspace.push("long-workspace-component");
        }
        std::fs::create_dir_all(&workspace).expect("create long workspace");
        let result = resolve_workspace(&workspace);
        std::fs::remove_dir_all(PathBuf::from(format!(r"\\?\{}", base.display())))
            .expect("cleanup long workspace");
        let error = result.expect_err("reject long workspace");
        assert!(error.contains("unsupported Windows extended-length form"));
    }

    // The bundled runtime is a console application, so it must be created
    // with `CREATE_NO_WINDOW`: the probe child reports its own attached
    // console window, and there must be none (#9043).
    #[cfg(windows)]
    #[test]
    fn runtime_child_gets_no_windows_console() {
        let probe = concat!(
            "Add-Type -Namespace QwenDesktop -Name ConsoleProbe",
            " -MemberDefinition '[DllImport(\"kernel32.dll\")]",
            " public static extern IntPtr GetConsoleWindow();';",
            " [QwenDesktop.ConsoleProbe]::GetConsoleWindow().ToInt64()",
        );
        let mut command = std::process::Command::new("powershell.exe");
        command
            .args(["-NoProfile", "-NonInteractive", "-Command", probe])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let child = spawn_runtime_group(&mut command).expect("spawn hidden runtime child");
        let output = child
            .process
            .wait_with_output()
            .expect("collect hidden runtime child output");
        assert!(
            output.status.success(),
            "console probe child failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            "0",
            "the runtime child must not receive a console window"
        );
    }

    #[cfg(windows)]
    #[test]
    fn runtime_layout_strips_windows_verbatim_prefix() {
        let root = PathBuf::from(r"\\?\C:\Users\user\AppData\Local\Qwen Code Desktop")
            .join("runtime")
            .join("qwen-code");
        let (node, entry) = layout_from_root(root);
        for path in [node, entry] {
            let path = path.to_string_lossy();
            assert!(
                !path.starts_with("\\\\?\\"),
                "runtime path keeps the verbatim prefix: {path}"
            );
        }
    }

    #[test]
    fn parses_loopback_listening_line() {
        let url = parse_listening_url(
            "qwen serve listening on http://127.0.0.1:49152 (mode=stdio, workspace=/tmp)",
        )
        .expect("listening URL");
        assert_eq!(url.as_str(), "http://127.0.0.1:49152/");
    }

    #[test]
    fn rejects_non_loopback_listening_line() {
        assert!(parse_listening_url(
            "qwen serve listening on http://0.0.0.0:4170 (mode=stdio, workspace=/tmp)"
        )
        .is_none());
    }

    #[test]
    fn carries_the_daemon_token_only_in_the_url_fragment() {
        let runtime = DesktopRuntime {
            id: 1,
            base_url: Url::parse("http://127.0.0.1:49152/").expect("base URL"),
            token: "secret-token".to_string(),
            child: super::SharedChild::empty(),
            stopping: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            #[cfg(target_os = "linux")]
            recovery: None,
            monitored: std::sync::atomic::AtomicBool::new(false),
        };
        assert_eq!(
            runtime.authenticated_web_url().as_str(),
            "http://127.0.0.1:49152/#token=secret-token"
        );
        assert_eq!(runtime.base_url().as_str(), "http://127.0.0.1:49152/");
        assert_eq!(runtime.token(), "secret-token");
        assert_eq!(
            runtime
                .authenticated_session_url("sess/1 2", Some("ws_alpha"))
                .as_str(),
            "http://127.0.0.1:49152/session/sess%2F1%202?workspace=ws_alpha#token=secret-token"
        );
        assert_eq!(
            runtime.authenticated_session_url("sess-1", None).as_str(),
            "http://127.0.0.1:49152/session/sess-1#token=secret-token"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cancelled_adoption_detaches_without_stopping_the_survivor() {
        use crate::runtime_recovery::{RecoveryHandle, RecoveryNamespace};
        use std::os::unix::fs::DirBuilderExt;
        use std::sync::atomic::AtomicBool;
        use std::sync::Arc;

        let directory =
            std::env::temp_dir().join(format!("qwen-cancelled-adoption-{}", std::process::id()));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .unwrap();
        let mut child = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let base_url = Url::parse("http://127.0.0.1:49152/").unwrap();
        let namespace =
            RecoveryNamespace::capture(directory.clone(), None, "test-runtime".to_string())
                .unwrap();
        let recovery = Arc::new(
            RecoveryHandle::publish(
                &directory,
                &directory,
                &namespace,
                child.id(),
                &base_url,
                &"a".repeat(64),
                false,
            )
            .unwrap()
            .unwrap(),
        );
        let runtime = DesktopRuntime {
            id: 1,
            base_url,
            token: "a".repeat(64),
            child: super::SharedChild::empty(),
            monitored: AtomicBool::new(false),
            stopping: Arc::new(AtomicBool::new(false)),
            recovery: Some(Arc::clone(&recovery)),
        };
        runtime.stop_owned();
        assert!(recovery.is_alive().unwrap());
        assert!(
            RecoveryHandle::find(&directory, &directory, &namespace, false)
                .unwrap()
                .is_some()
        );
        assert_eq!(
            runtime.stop_gracefully(Duration::from_secs(5)),
            super::GracefulStopOutcome::Exited
        );
        assert!(!recovery.is_alive().unwrap());
        child.wait().unwrap();
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn runtime_arguments_enable_ephemeral_authenticated_web_shell() {
        let args = runtime_arguments(Path::new("/tmp/workspace"), None);
        let args: Vec<_> = args
            .iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "serve",
                "--port",
                "0",
                "--hostname",
                "127.0.0.1",
                "--require-auth",
                "--workspace",
                "/tmp/workspace",
                "--no-open",
            ]
        );
    }

    #[test]
    fn runtime_arguments_forward_the_selected_conversations_dir() {
        let args = runtime_arguments(
            Path::new("/tmp/workspace"),
            Some(Path::new("/Users/dev/QwenConversations")),
        );
        let args: Vec<_> = args
            .iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "serve",
                "--port",
                "0",
                "--hostname",
                "127.0.0.1",
                "--require-auth",
                "--workspace",
                "/tmp/workspace",
                "--conversations-dir",
                "/Users/dev/QwenConversations",
                "--no-open",
            ]
        );
    }

    #[test]
    fn merged_daemon_path_prepends_missing_entries() {
        let merged = merged_daemon_path(
            "/usr/bin:/bin:/usr/sbin:/sbin",
            &[
                "/opt/homebrew/bin".to_string(),
                "/opt/homebrew/sbin".to_string(),
                "/usr/local/bin".to_string(),
                "/Users/dev/.local/bin".to_string(),
            ],
        );
        assert_eq!(
            merged,
            "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/Users/dev/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        );
    }

    #[test]
    fn merged_daemon_path_keeps_inherited_entries_in_place() {
        let merged = merged_daemon_path(
            "/opt/homebrew/bin:/usr/bin",
            &[
                "/opt/homebrew/bin".to_string(),
                "/opt/homebrew/sbin".to_string(),
                "/usr/local/bin".to_string(),
            ],
        );
        assert_eq!(
            merged,
            "/opt/homebrew/sbin:/usr/local/bin:/opt/homebrew/bin:/usr/bin",
        );
    }

    #[test]
    fn merged_daemon_path_without_inherited_has_no_empty_entry() {
        assert_eq!(
            merged_daemon_path("", &["/opt/homebrew/bin".to_string()]),
            "/opt/homebrew/bin"
        );
    }

    #[test]
    fn daemon_path_prepend_entries_match_the_platform() {
        let entries = daemon_path_prepend_entries();
        #[cfg(target_os = "macos")]
        {
            let home = std::env::var("HOME").expect("HOME is set on macOS");
            assert_eq!(
                entries,
                [
                    "/opt/homebrew/bin".to_string(),
                    "/opt/homebrew/sbin".to_string(),
                    "/usr/local/bin".to_string(),
                    format!("{home}/.local/bin"),
                ]
            );
        }
        #[cfg(not(target_os = "macos"))]
        {
            assert!(entries.is_empty());
        }
    }

    #[test]
    fn daemon_ignores_inherited_cli_entry() {
        let mut command = std::process::Command::new("node");
        apply_daemon_env(&mut command);
        assert!(command
            .get_envs()
            .any(|(key, value)| key == "QWEN_CLI_ENTRY" && value.is_none()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn apply_daemon_env_prepends_macos_locations() {
        // The inherited PATH is whatever this process has, so recompute the
        // expected value from the same inputs instead of asserting a fixed
        // prefix: missing entries are prepended (in order) and the inherited
        // value is kept verbatim as the tail.
        let inherited = std::env::var_os("PATH")
            .expect("inherited PATH")
            .to_string_lossy()
            .into_owned();
        let home = std::env::var("HOME").expect("HOME is set on macOS");
        let expected_dirs = [
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            &format!("{home}/.local/bin"),
        ];
        let mut command = std::process::Command::new("echo");
        apply_daemon_env(&mut command);
        let path = command
            .get_envs()
            .find(|(key, _)| *key == "PATH")
            .expect("PATH is set")
            .1
            .expect("PATH has a value")
            .to_string_lossy()
            .into_owned();
        let inherited_entries: Vec<&str> = inherited.split(':').collect();
        let expected: Vec<&str> = expected_dirs
            .iter()
            .copied()
            .filter(|dir| !inherited_entries.contains(dir))
            .chain(inherited_entries.iter().copied())
            .collect();
        assert_eq!(
            path,
            expected.join(":"),
            "daemon PATH does not follow the prepend contract"
        );
        for dir in &expected_dirs {
            assert!(
                path.split(':').any(|entry| entry == *dir),
                "missing {dir} in daemon PATH: {path}"
            );
        }
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn apply_daemon_env_preserves_path_off_macos() {
        let mut command = std::process::Command::new("echo");
        apply_daemon_env(&mut command);
        assert!(command.get_envs().all(|(key, _)| key != "PATH"));
    }

    #[test]
    fn runtime_stopped_payload_uses_camel_case_runtime_id() {
        let payload = RuntimeStopped {
            runtime_id: 7,
            status: "exited".to_string(),
        };

        assert_eq!(
            serde_json::to_value(payload).expect("payload"),
            serde_json::json!({ "runtimeId": 7, "status": "exited" }),
        );
    }

    #[test]
    fn failure_output_limit_respects_utf8_boundaries() {
        let output = Mutex::new("a".repeat(FAILURE_OUTPUT_LIMIT - 1));
        append_failure_output(&output, "中");
        assert_eq!(
            output.lock().expect("output").len(),
            FAILURE_OUTPUT_LIMIT - 1
        );
    }

    #[cfg(unix)]
    fn spawn_sleep(seconds: &str) -> command_group::GroupChild {
        use command_group::CommandGroup;
        std::process::Command::new("sleep")
            .arg(seconds)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .group_spawn()
            .expect("spawn sleep")
    }

    // A pending stop (app exit / restart while startup is still in flight)
    // must reap the child it took from the shared handle.
    #[cfg(unix)]
    #[test]
    fn pending_stop_reaps_a_child_taken_from_the_shared_handle() {
        let handle = SharedChild::new(spawn_sleep("30"));
        let started = std::time::Instant::now();
        assert_eq!(stop_runtime_handle(&handle), GracefulStopOutcome::Exited);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(10),
            "stop blocked, so the child was not killed"
        );
        assert!(handle.lock_child().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn wait_for_listening_reports_a_stop_during_startup() {
        let handle = SharedChild::new(spawn_sleep("30"));
        let failure_output = Mutex::new(String::new());
        let (_listen_sender, listen_receiver) = std::sync::mpsc::channel::<Url>();
        let stopper = handle.clone();
        let stopper_thread = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(200));
            stop_runtime_handle(&stopper);
        });

        let error = wait_for_listening(&handle, listen_receiver, "token", &failure_output)
            .expect_err("startup should fail when stopped in flight");
        assert!(
            error.contains("stopped before the daemon was ready"),
            "unexpected startup error: {error}"
        );
        stopper_thread.join().expect("stopper thread joins");
    }

    #[cfg(unix)]
    #[test]
    fn graceful_stop_reports_exited_after_sigterm() {
        use command_group::CommandGroup;
        let marker_dir = std::env::temp_dir().join(format!(
            "qwen-desktop-sigterm-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("unix epoch")
                .as_nanos()
        ));
        std::fs::create_dir_all(&marker_dir).expect("create marker dir");
        let ready_file = marker_dir.join("ready");
        let caught_file = marker_dir.join("caught");
        let script = r#"trap 'echo caught > "$2"; exit 0' TERM; echo ready > "$1"; read -r unused"#;
        let child = std::process::Command::new("sh")
            .args(["-c", script, "leader"])
            .arg(&ready_file)
            .arg(&caught_file)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .group_spawn()
            .expect("spawn trap shell");
        let pid = child.id();
        let ready_deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !ready_file.exists() && std::time::Instant::now() < ready_deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(ready_file.exists(), "trap shell never became ready");
        assert!(is_pid_alive(pid));

        let handle = SharedChild::new(child);
        let started = std::time::Instant::now();
        let outcome = graceful_stop_runtime_handle(&handle, std::time::Duration::from_secs(3));
        let caught = std::fs::read_to_string(&caught_file).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&marker_dir);

        assert_eq!(
            outcome,
            GracefulStopOutcome::Exited,
            "expected observed exit after SIGTERM"
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "SIGTERM exit should not wait out the full grace window"
        );
        assert!(
            caught.contains("caught"),
            "expected process to run its SIGTERM trap before exiting"
        );
        assert!(handle.lock_child().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn graceful_stop_escalates_to_kill_when_sigterm_is_ignored() {
        use command_group::CommandGroup;
        let marker_dir = std::env::temp_dir().join(format!(
            "qwen-desktop-sigkill-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("unix epoch")
                .as_nanos()
        ));
        std::fs::create_dir_all(&marker_dir).expect("create marker dir");
        let ready_file = marker_dir.join("ready");
        let script = r#"trap '' TERM; echo ready > "$1"; read -r unused"#;
        let child = std::process::Command::new("sh")
            .args(["-c", script, "leader"])
            .arg(&ready_file)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .group_spawn()
            .expect("spawn term-ignoring shell");
        let ready_deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !ready_file.exists() && std::time::Instant::now() < ready_deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(
            ready_file.exists(),
            "term-ignoring shell never became ready"
        );

        let pgid = child.id() as i32;
        let handle = SharedChild::new(child);
        let started = std::time::Instant::now();
        let outcome = graceful_stop_runtime_handle(&handle, std::time::Duration::from_millis(200));
        let elapsed = started.elapsed();
        let group_alive = process_group_alive(pgid);
        let _ = std::fs::remove_dir_all(&marker_dir);

        assert_eq!(
            outcome,
            GracefulStopOutcome::Exited,
            "expected observed exit after SIGKILL escalation"
        );
        assert!(
            elapsed >= std::time::Duration::from_millis(180),
            "expected graceful window before SIGKILL escalation, elapsed: {elapsed:?}"
        );
        assert!(elapsed < std::time::Duration::from_secs(2));
        assert!(!group_alive, "process group survived SIGKILL escalation");
    }

    #[cfg(unix)]
    #[test]
    fn graceful_stop_waits_for_group_members_after_leader_exits() {
        use command_group::CommandGroup;
        let marker_dir = std::env::temp_dir().join(format!(
            "qwen-desktop-group-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("unix epoch")
                .as_nanos()
        ));
        std::fs::create_dir_all(&marker_dir).expect("create marker dir");
        let ready_file = marker_dir.join("ready");
        let caught_file = marker_dir.join("caught");
        // Keep the worker in a shell builtin. Forking sleep after announcing
        // readiness races delivery of SIGTERM to the shell and its new child.
        // Save stdin on fd 3 because the background shell gets /dev/null.
        let script = r#"
            exec 3<&0
            (trap 'echo caught > "$2"; exit 0' TERM; echo ready > "$1"; read -r unused <&3) &
            exit 0
        "#;
        let mut child = std::process::Command::new("sh")
            .args(["-c", script, "worker"])
            .arg(&ready_file)
            .arg(&caught_file)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .group_spawn()
            .expect("spawn group");
        let pgid = child.id() as i32;
        let ready_deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while std::time::Instant::now() < ready_deadline {
            if ready_file.exists() && child.try_wait().expect("poll group leader").is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(
            ready_file.exists(),
            "worker never installed its SIGTERM trap"
        );
        assert!(child.try_wait().expect("poll group leader").is_some());
        assert!(process_group_alive(pgid), "worker exited before stop");
        let handle = SharedChild::new(child);
        let outcome = graceful_stop_runtime_handle(&handle, std::time::Duration::from_secs(3));
        let group_alive = process_group_alive(pgid);
        let caught = std::fs::read_to_string(&caught_file).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&marker_dir);

        assert_eq!(outcome, GracefulStopOutcome::Exited);
        assert!(
            caught.contains("caught"),
            "SIGTERM must reach group members after the leader exits"
        );
        assert!(
            !group_alive,
            "a process-group member outlived the reported stop"
        );
    }

    #[cfg(unix)]
    #[test]
    fn graceful_stop_of_empty_handle_reports_no_child() {
        let handle = SharedChild::empty();
        assert_eq!(
            graceful_stop_runtime_handle(&handle, std::time::Duration::from_millis(1)),
            GracefulStopOutcome::NoChild
        );
        assert_eq!(stop_runtime_handle(&handle), GracefulStopOutcome::NoChild);
    }

    #[cfg(unix)]
    #[test]
    fn stop_outcome_merge_prefers_unverified_and_exited() {
        use super::GracefulStopOutcome::{Exited, NoChild, Unverified};
        for left in [NoChild, Exited, Unverified] {
            for right in [NoChild, Exited, Unverified] {
                let expected = if left == Unverified || right == Unverified {
                    Unverified
                } else if left == Exited || right == Exited {
                    Exited
                } else {
                    NoChild
                };
                assert_eq!(left.merge(right), expected, "{left:?} + {right:?}");
            }
        }
    }

    #[test]
    fn linux_proc_stat_handles_non_utf8_and_parentheses_in_worker_names() {
        assert_eq!(
            super::proc_stat_group(b"8 (foo) \xff) S 7 42 1"),
            Some((42, true))
        );
        assert_eq!(
            super::proc_stat_group(b"8 (worker) Z 7 42 1"),
            Some((42, false))
        );
        assert_eq!(super::proc_stat_group(b"8 (partial) R"), None);
    }

    #[cfg(unix)]
    #[test]
    fn group_wait_times_out_without_blocking_on_a_live_child() {
        let mut child = spawn_sleep("10");
        let started = std::time::Instant::now();
        let exited = super::wait_for_process_group_exit(&mut child, Duration::from_millis(50));
        let elapsed = started.elapsed();
        assert!(super::stop_runtime_child(&mut child));
        assert!(!exited);
        assert!(elapsed < Duration::from_secs(2));
    }

    #[test]
    fn failed_startup_cleanup_blocks_replacement_after_the_handle_is_dropped() {
        let flag = std::sync::Arc::default();
        let handle = SharedChild::from_child(None, std::sync::Arc::clone(&flag));
        handle.stop_with_operation(|_| GracefulStopOutcome::Unverified);
        drop(handle);
        assert!(flag.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn concurrent_stops_wait_for_in_flight_and_propagate_failure() {
        let handle = SharedChild::empty();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let first_handle = handle.clone();
        let first = std::thread::spawn(move || {
            first_handle.stop_with_operation(|_| {
                let _ = entered_tx.send(());
                let _ = release_rx.recv();
                GracefulStopOutcome::Unverified
            })
        });
        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("first stop entered");
        let (second_done_tx, second_done_rx) = std::sync::mpsc::channel();
        let second_handle = handle.clone();
        let second = std::thread::spawn(move || {
            let outcome = second_handle.stop_with(Some(Duration::from_millis(10)));
            let _ = second_done_tx.send(outcome);
        });
        assert!(
            second_done_rx
                .recv_timeout(Duration::from_millis(150))
                .is_err(),
            "second stop reported success while cleanup was still in flight"
        );
        release_tx.send(()).expect("release first stop");
        assert_eq!(
            first.join().expect("first joins"),
            GracefulStopOutcome::Unverified
        );
        assert_eq!(
            second_done_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("second completes"),
            GracefulStopOutcome::Unverified
        );
        second.join().expect("second joins");
        assert_eq!(
            stop_runtime_handle(&handle),
            GracefulStopOutcome::Unverified,
            "completed failed stop must keep propagating"
        );
    }

    #[cfg(unix)]
    #[test]
    fn stop_outcome_keeps_unverified_wait_result() {
        assert_eq!(stop_outcome(false, true), GracefulStopOutcome::NoChild);
        assert_eq!(stop_outcome(true, true), GracefulStopOutcome::Exited);
        assert_eq!(stop_outcome(true, false), GracefulStopOutcome::Unverified);
    }

    #[test]
    fn monitor_exit_signal_suppresses_stops_we_initiated() {
        assert_eq!(
            monitor_exit_signal(false, Some("exit status: 1".to_string())),
            Some("exit status: 1".to_string())
        );
        assert_eq!(
            monitor_exit_signal(true, Some("exit status: 0".to_string())),
            None
        );
        assert_eq!(monitor_exit_signal(false, None), None);
        assert_eq!(monitor_exit_signal(true, None), None);
    }

    #[cfg(unix)]
    #[test]
    fn monitor_with_emits_when_a_committed_runtime_exits_naturally() {
        use std::sync::atomic::AtomicBool;
        use std::sync::Arc;
        let mut command = std::process::Command::new("sh");
        command.args(["-c", "sleep 0.3"]);
        let child = spawn_runtime_group(&mut command).expect("spawn monitor child");
        let runtime = DesktopRuntime {
            id: 99,
            base_url: url::Url::parse("http://127.0.0.1:1/").expect("runtime URL"),
            token: "test-token".to_string(),
            child: SharedChild::from_child(Some(child), Arc::new(AtomicBool::new(false))),
            stopping: Arc::new(AtomicBool::new(false)),
            monitored: AtomicBool::new(false),
            #[cfg(target_os = "linux")]
            recovery: None,
        };
        let (sender, receiver) = std::sync::mpsc::channel();
        runtime.monitor_with(move |stopped| {
            let _ = sender.send(stopped);
        });
        assert!(runtime.is_monitored());
        let stopped = receiver
            .recv_timeout(Duration::from_secs(5))
            .expect("natural exit notification");
        assert_eq!(stopped.runtime_id, 99);
        assert!(!stopped.status.is_empty());
    }

    #[test]
    fn health_wait_agent_does_not_follow_redirects() {
        use std::io::{ErrorKind, Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;

        let steal_listener = TcpListener::bind("127.0.0.1:0").expect("bind steal listener");
        steal_listener
            .set_nonblocking(true)
            .expect("nonblocking steal listener");
        let steal_url = format!(
            "http://127.0.0.1:{}/health",
            steal_listener.local_addr().expect("steal addr").port()
        );
        let steal_hits = Arc::new(AtomicUsize::new(0));
        let steal_stop = Arc::new(AtomicBool::new(false));
        let steal_hits_thread = Arc::clone(&steal_hits);
        let steal_stop_thread = Arc::clone(&steal_stop);
        let steal_handle = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(6);
            while !steal_stop_thread.load(Ordering::SeqCst) && std::time::Instant::now() < deadline
            {
                match steal_listener.accept() {
                    Ok((mut stream, _)) => {
                        steal_hits_thread.fetch_add(1, Ordering::SeqCst);
                        let _ = stream.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"status\":\"ok\"}",
                        );
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let redirect_listener = TcpListener::bind("127.0.0.1:0").expect("bind redirect listener");
        let redirect_port = redirect_listener
            .local_addr()
            .expect("redirect addr")
            .port();
        let redirect_handle = std::thread::spawn(move || {
            let (mut stream, _) = redirect_listener.accept().expect("accept health request");
            let mut request = [0_u8; 1024];
            let _ = stream.read(&mut request);
            let response = format!(
                "HTTP/1.1 302 Found\r\nLocation: {steal_url}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();
        });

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
        let proxy_handle = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(6);
            while !proxy_stop_thread.load(Ordering::SeqCst) && std::time::Instant::now() < deadline
            {
                match proxy_listener.accept() {
                    Ok((mut stream, _)) => {
                        proxy_hits_thread.fetch_add(1, Ordering::SeqCst);
                        let _ = stream.write_all(
                            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        let saved_proxy_env = [
            "ALL_PROXY",
            "all_proxy",
            "HTTP_PROXY",
            "http_proxy",
            "HTTPS_PROXY",
            "https_proxy",
            "NO_PROXY",
            "no_proxy",
        ]
        .map(|key| (key, std::env::var_os(key)));
        for key in [
            "ALL_PROXY",
            "all_proxy",
            "HTTP_PROXY",
            "http_proxy",
            "HTTPS_PROXY",
            "https_proxy",
        ] {
            std::env::set_var(key, &proxy_url);
        }
        std::env::remove_var("NO_PROXY");
        std::env::remove_var("no_proxy");

        let health_url = format!("http://127.0.0.1:{redirect_port}/health?deep=true");
        let response_result = build_health_wait_agent()
            .get(&health_url)
            .header("Authorization", "Bearer secret-token")
            .call();
        for (key, value) in saved_proxy_env {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
        let response = response_result.expect("redirect response is returned without following it");
        assert_eq!(response.status().as_u16(), 302);
        redirect_handle.join().expect("redirect server finishes");
        steal_stop.store(true, Ordering::SeqCst);
        steal_handle.join().expect("steal server finishes");
        proxy_stop.store(true, Ordering::SeqCst);
        proxy_handle.join().expect("proxy recorder finishes");
        assert_eq!(
            steal_hits.load(Ordering::SeqCst),
            0,
            "health polling must not contact redirect targets"
        );
        assert_eq!(
            proxy_hits.load(Ordering::SeqCst),
            0,
            "health polling must bypass proxy environment variables"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_stop_waits_for_job_workers_after_leader_exits() {
        let mut command = std::process::Command::new("cmd");
        command
            .args([
                "/D",
                "/C",
                "start",
                "/B",
                "ping.exe",
                "-n",
                "30",
                "127.0.0.1",
            ])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let mut child = spawn_runtime_group(&mut command).expect("spawn parent");
        let leader_deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut leader_exited = false;
        while std::time::Instant::now() < leader_deadline {
            match child.try_wait() {
                Ok(Some(_)) => {
                    leader_exited = true;
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                Err(error) => panic!("failed to poll job leader: {error}"),
            }
        }
        assert!(
            leader_exited,
            "the leader must exit while its background worker stays in the job"
        );
        assert!(child.active_processes().expect("query job") > 0);
        assert!(
            stop_runtime_child_gracefully(&mut child, Duration::from_secs(2)),
            "stop must wait until the whole Windows job is empty"
        );
        assert_eq!(child.active_processes().expect("query stopped job"), 0);
    }
}
