use crate::runtime::SkydiveWorkspace;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const HELPER_STOP_GRACE: Duration = Duration::from_millis(350);
const PREVIEW_STOP_GRACE: Duration = Duration::from_secs(6);
const ROUTE_CHECK_TIMEOUT: Duration = Duration::from_secs(4);
const PACKAGED_SKYDIVE: bool = cfg!(all(
    feature = "skydive-bundle",
    not(debug_assertions),
    any(
        target_os = "macos",
        all(target_os = "windows", target_arch = "x86_64")
    )
));

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SkydiveMode {
    Live,
    #[serde(rename = "live-room")]
    LiveRoom,
    #[serde(rename = "live-ink")]
    LiveInk,
    Picture,
    Local,
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SkydivePosition {
    Left,
    Center,
    Right,
}

impl SkydivePosition {
    fn command(self) -> &'static [u8] {
        match self {
            Self::Left => b"dock-left\n",
            Self::Center => b"dock-center\n",
            Self::Right => b"dock-right\n",
        }
    }
}

#[derive(Clone, Copy, Default, serde::Serialize)]
pub(crate) struct ModelModes {
    live: bool,
    #[serde(rename = "liveRoom")]
    live_room: bool,
    #[serde(rename = "liveInk")]
    live_ink: bool,
    picture: bool,
}

impl ModelModes {
    fn permits(self, mode: SkydiveMode) -> bool {
        match mode {
            SkydiveMode::Live => self.live,
            SkydiveMode::LiveRoom => (PACKAGED_SKYDIVE || cfg!(debug_assertions)) && self.live_room,
            SkydiveMode::LiveInk => PACKAGED_SKYDIVE && self.live && self.live_ink,
            SkydiveMode::Picture => self.picture,
            SkydiveMode::Local => true,
        }
    }
}

#[derive(serde::Deserialize)]
struct WorkerRoutes {
    kind: String,
    routes: Vec<serde::de::IgnoredAny>,
}

fn has_worker_route(command: &mut Command) -> bool {
    let Ok(mut child) = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let stdout = child.stdout.take().expect("route worker uses piped stdout");
    let (send, receive) = sync_channel(1);
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout.take(384 * 1024).read_to_end(&mut bytes).is_ok()
            && serde_json::from_slice::<WorkerRoutes>(&bytes)
                .is_ok_and(|reply| reply.kind == "routes" && !reply.routes.is_empty());
        let _ = send.send(result);
    });
    let ready = receive.recv_timeout(ROUTE_CHECK_TIMEOUT).unwrap_or(false);
    let exit = stop_gracefully(&mut child, HELPER_STOP_GRACE);
    ready && exit.is_ok_and(|status| status.success())
}

fn packaged_room_entry(model_entry: &Path) -> Option<PathBuf> {
    let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-arm64",
        ("macos", "x86_64") => "darwin-x64",
        ("windows", "x86_64") => "win32-x64-msvc",
        _ => return None,
    };
    let room = model_entry.ancestors().nth(3)?.join("skydive-room");
    let entry = room.join("dist/device-main.js");
    let binding = room.join(format!(
        "node_modules/@livekit/rtc-ffi-bindings-{platform}/rtc-node.{platform}.node"
    ));
    [
        &entry,
        &binding,
        &room.join("node_modules/@livekit/rtc-node/dist/index.js"),
    ]
    .iter()
    .all(|path| path.is_file() && dunce::canonicalize(path).ok().as_ref() == Some(*path))
    .then_some(entry)
}

fn room_environment(model_entry: &Path) -> Option<[(&'static str, String); 5]> {
    fn origin(name: &str, secure: &str, loopback: &str) -> Option<url::Url> {
        let url = url::Url::parse(&std::env::var(name).ok()?).ok()?;
        let local = matches!(url.host_str(), Some("127.0.0.1" | "[::1]"));
        (url.host().is_some()
            && (url.scheme() == secure || (local && url.scheme() == loopback))
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none())
        .then_some(url)
    }

    if !cfg!(any(
        target_os = "macos",
        all(target_os = "windows", target_arch = "x86_64")
    )) {
        return None;
    }
    let publisher = if PACKAGED_SKYDIVE {
        packaged_room_entry(model_entry)?
    } else if cfg!(debug_assertions) {
        PathBuf::from(std::env::var_os("QWEN_DESKTOP_SKYDIVE_ROOM_ENTRY")?)
    } else {
        return None;
    };
    let gateway = origin("SKYDIVE_GATEWAY_URL", "https", "http")?;
    let livekit = origin("SKYDIVE_LIVEKIT_URL", "wss", "ws")?;
    let model = origin("SKYDIVE_MODEL_API_HOST", "https", "")?;
    let (workspace, region) = model.host_str()?.split_once('.')?;
    let token = std::env::var("SKYDIVE_DEVICE_TOKEN").ok()?;
    if !publisher.is_absolute()
        || !publisher.is_file()
        || model.port().is_some()
        || !matches!(
            region,
            "cn-beijing.maas.aliyuncs.com" | "ap-southeast-1.maas.aliyuncs.com"
        )
        || workspace.is_empty()
        || !workspace
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        || !(32..=128).contains(&token.len())
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    Some([
        ("QWEN_SKYDIVE_ROOM_ENTRY", publisher.to_str()?.to_owned()),
        (
            "SKYDIVE_GATEWAY_URL",
            gateway.origin().ascii_serialization(),
        ),
        (
            "SKYDIVE_LIVEKIT_URL",
            livekit.origin().ascii_serialization(),
        ),
        (
            "SKYDIVE_MODEL_API_HOST",
            model.origin().ascii_serialization(),
        ),
        ("SKYDIVE_DEVICE_TOKEN", token),
    ])
}

pub(crate) fn check_model_modes(
    worker: Option<(PathBuf, PathBuf)>,
    supports_live: bool,
) -> ModelModes {
    let Some((node, entry)) = worker else {
        return ModelModes::default();
    };
    let check = |feature: &str, argument: &str| {
        if !PACKAGED_SKYDIVE && std::env::var(feature).as_deref() != Ok("1") {
            return false;
        }
        let mut command = Command::new(&node);
        command
            .arg(&entry)
            .arg(argument)
            .env_clear()
            .env("QWEN_CODE_DESKTOP", "1");
        let profile_variable = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let Some(profile) = std::env::var_os(profile_variable) else {
            return false;
        };
        command
            .current_dir(&profile)
            .env(profile_variable, &profile);
        for key in ["SystemRoot", "QWEN_HOME"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        has_worker_route(&mut command)
    };
    std::thread::scope(|scope| {
        let picture =
            scope.spawn(|| check("QWEN_DESKTOP_SKYDIVE_PICTURE", "--skydive-picture-worker"));
        let live =
            supports_live && check("QWEN_DESKTOP_SKYDIVE_REALTIME", "--skydive-realtime-worker");
        let live_room = supports_live
            && (PACKAGED_SKYDIVE
                || std::env::var("QWEN_DESKTOP_SKYDIVE_REALTIME").as_deref() == Ok("1"))
            && room_environment(&entry).is_some();
        ModelModes {
            live,
            live_room,
            live_ink: PACKAGED_SKYDIVE && live,
            picture: picture.join().unwrap_or(false),
        }
    })
}

struct PreviewChild {
    process: Child,
    workspace_id: String,
    mode: SkydiveMode,
    wake_writer: SyncSender<()>,
    controls: Arc<Mutex<PreviewControls>>,
    ending: Arc<AtomicBool>,
    cleanup_started: Arc<AtomicBool>,
}

#[derive(Default)]
struct PreviewControls {
    show: bool,
    position: Option<SkydivePosition>,
}

pub(crate) struct PositionTarget {
    preview_generation: u64,
    position_generation: u64,
    child: Arc<AtomicBool>,
}

fn observe_preview_lifecycle(
    mut stderr: impl BufRead,
    ending: &AtomicBool,
    cleanup_started: &AtomicBool,
) {
    const MAX_RECORD_BYTES: usize = 32;
    let mut chunk = Vec::with_capacity(MAX_RECORD_BYTES);
    let mut oversized = false;
    while stderr
        .by_ref()
        .take(MAX_RECORD_BYTES as u64)
        .read_until(b'\n', &mut chunk)
        .is_ok_and(|count| count != 0)
    {
        if let Some((&b'\n', record)) = chunk.split_last() {
            if !oversized {
                match record {
                    b"skydive-revoked" => {
                        cleanup_started.store(true, Ordering::Release);
                        ending.store(true, Ordering::Release);
                    }
                    b"skydive-closing" => ending.store(true, Ordering::Release),
                    _ => {}
                }
            }
            oversized = false;
        } else {
            oversized = true;
        }
        chunk.clear();
    }
}

impl PreviewChild {
    fn new(mut process: Child, workspace_id: String, mode: SkydiveMode) -> Self {
        let mut pipe = process.stdin.take().expect("Skydive uses piped stdin");
        let (wake_writer, receiver) = sync_channel(1);
        let controls = Arc::new(Mutex::new(PreviewControls::default()));
        let ending = Arc::new(AtomicBool::new(false));
        let cleanup_started = Arc::new(AtomicBool::new(false));
        if let Some(lifecycle) = process.stderr.take() {
            let closing = Arc::clone(&ending);
            let cleanup = Arc::clone(&cleanup_started);
            std::thread::spawn(move || {
                observe_preview_lifecycle(BufReader::new(lifecycle), &closing, &cleanup);
            });
        }
        let stop = Arc::clone(&ending);
        let pending = Arc::clone(&controls);
        std::thread::spawn(move || {
            while receiver.recv().is_ok() {
                let Ok(mut queued) = pending.lock() else {
                    break;
                };
                let commands = std::mem::take(&mut *queued);
                drop(queued);
                if stop.load(Ordering::Acquire)
                    || (commands.show && pipe.write_all(b"show\n").is_err())
                    || commands.position.is_some_and(|position| {
                        !stop.load(Ordering::Acquire) && pipe.write_all(position.command()).is_err()
                    })
                {
                    break;
                }
            }
        });
        Self {
            process,
            workspace_id,
            mode,
            wake_writer,
            controls,
            ending,
            cleanup_started,
        }
    }

    fn show(&self) -> bool {
        self.queue(|controls| controls.show = true)
    }

    fn queue(&self, update: impl FnOnce(&mut PreviewControls)) -> bool {
        let Ok(mut controls) = self.controls.lock() else {
            return false;
        };
        if self.ending.load(Ordering::Acquire) {
            return false;
        }
        update(&mut controls);
        matches!(
            self.wake_writer.try_send(()),
            Ok(()) | Err(TrySendError::Full(()))
        )
    }

    fn into_stopping(self) -> Child {
        self.ending.store(true, Ordering::Release);
        drop(self.wake_writer);
        self.process
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HotkeyAction {
    Entry,
    Stop,
}

struct HotkeyHelper {
    process: Child,
    parent_pipe: Option<ChildStdin>,
}

impl HotkeyHelper {
    fn start(
        executable: &Path,
        action: impl Fn(HotkeyAction) + Send + 'static,
    ) -> Result<Self, String> {
        let mut command = Command::new(executable);
        command
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        if let Some(system_root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", system_root);
        }
        let mut process = command
            .spawn()
            .map_err(|error| format!("Could not start the Skydive hotkey helper. {error}"))?;
        let pipe = process
            .stdout
            .take()
            .expect("Skydive hotkeys use piped stdout");
        std::thread::spawn(move || dispatch_hotkeys(pipe, action));
        Ok(Self {
            parent_pipe: process.stdin.take(),
            process,
        })
    }
}

impl Drop for HotkeyHelper {
    fn drop(&mut self) {
        drop(self.parent_pipe.take());
        let _ = stop_gracefully(&mut self.process, HELPER_STOP_GRACE);
    }
}

fn dispatch_hotkeys(output: impl Read, action: impl Fn(HotkeyAction)) {
    let (mut entry_ready, mut stop_ready) = (false, false);
    for tag in BufReader::new(output).bytes().map_while(Result::ok) {
        match tag {
            b'e' if entry_ready => action(HotkeyAction::Entry),
            b's' if stop_ready => action(HotkeyAction::Stop),
            b'e' | b's' => {}
            b'1' => entry_ready = true,
            b'2' => stop_ready = true,
            b'!' => {
                entry_ready = false;
                eprintln!("Skydive entry shortcut unavailable. Use Open Skydive in Desktop.");
            }
            b'?' => {
                stop_ready = false;
                eprintln!("Skydive stop shortcut unavailable. Use Close in the Skydive bar.");
            }
            _ => break,
        }
    }
}

fn stop_gracefully(
    process: &mut Child,
    grace: Duration,
) -> std::io::Result<std::process::ExitStatus> {
    reap_with_grace(process, || grace)
}

fn reap_with_grace(
    process: &mut Child,
    grace: impl Fn() -> Duration,
) -> std::io::Result<std::process::ExitStatus> {
    let started = Instant::now();
    while started.elapsed() < grace() {
        match process.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(_) => break,
        }
    }
    let _ = process.kill();
    process.wait()
}

#[derive(Default)]
pub(crate) struct PreviewStop {
    reaped: Mutex<Option<bool>>,
    finished: Condvar,
}

impl PreviewStop {
    pub(crate) fn wait(&self) -> bool {
        let Ok(reaped) = self.reaped.lock() else {
            return false;
        };
        self.finished
            .wait_timeout_while(
                reaped,
                PREVIEW_STOP_GRACE + Duration::from_secs(1),
                |result| result.is_none(),
            )
            .is_ok_and(|(result, _)| *result == Some(true))
    }
}

#[derive(Default)]
pub(crate) struct SkydivePreview {
    executable: Option<PathBuf>,
    child: Option<PreviewChild>,
    stopping: Option<Arc<PreviewStop>>,
    hotkeys: Option<HotkeyHelper>,
    document_token: Option<String>,
    request_generation: u64,
    position_generation: u64,
    model_worker: Option<(PathBuf, PathBuf)>,
}

impl SkydivePreview {
    pub(crate) fn for_desktop(_app: &tauri::AppHandle) -> Self {
        #[cfg(all(target_os = "macos", debug_assertions))]
        {
            Self {
                executable: std::env::var_os("QWEN_DESKTOP_SKYDIVE_APP")
                    .map(PathBuf::from)
                    .and_then(|path| path.canonicalize().ok())
                    .map(|bundle| bundle.join("Contents/MacOS/Skydive"))
                    .filter(|path| path.is_file()),
                child: None,
                stopping: None,
                hotkeys: None,
                document_token: None,
                request_generation: 0,
                position_generation: 0,
                model_worker: [
                    "QWEN_DESKTOP_SKYDIVE_PICTURE",
                    "QWEN_DESKTOP_SKYDIVE_REALTIME",
                ]
                .iter()
                .any(|name| std::env::var(name).as_deref() == Ok("1"))
                .then(|| crate::runtime::skydive_model_worker(_app))
                .flatten(),
            }
        }
        #[cfg(all(target_os = "windows", debug_assertions))]
        {
            Self {
                executable: std::env::var_os("QWEN_DESKTOP_SKYDIVE_EXE")
                    .map(PathBuf::from)
                    .and_then(|path| path.canonicalize().ok())
                    .filter(|path| {
                        path.is_file()
                            && path.file_name().and_then(|name| name.to_str())
                                == Some("qwen-skydive-preview.exe")
                    }),
                child: None,
                stopping: None,
                hotkeys: None,
                document_token: None,
                request_generation: 0,
                position_generation: 0,
                model_worker: [
                    "QWEN_DESKTOP_SKYDIVE_PICTURE",
                    "QWEN_DESKTOP_SKYDIVE_REALTIME",
                ]
                .iter()
                .any(|name| std::env::var(name).as_deref() == Ok("1"))
                .then(|| crate::runtime::skydive_model_worker(_app))
                .flatten(),
            }
        }
        #[cfg(all(
            feature = "skydive-bundle",
            not(debug_assertions),
            any(
                target_os = "macos",
                all(target_os = "windows", target_arch = "x86_64")
            )
        ))]
        {
            #[cfg(target_os = "macos")]
            if !Command::new("/usr/bin/sw_vers")
                .arg("-productVersion")
                .output()
                .ok()
                .filter(|output| output.status.success())
                .and_then(|output| String::from_utf8(output.stdout).ok())
                .is_some_and(|version| supported_macos_version(&version))
            {
                return Self::default();
            }
            let executable = std::env::current_exe()
                .ok()
                .and_then(|host| packaged_preview(&host));
            let model_worker = executable
                .as_ref()
                .and_then(|_| crate::runtime::skydive_model_worker(_app));
            let mut preview = Self::default();
            preview.executable = executable;
            preview.model_worker = model_worker;
            preview
        }
        #[cfg(not(any(
            all(any(target_os = "macos", target_os = "windows"), debug_assertions),
            all(
                feature = "skydive-bundle",
                not(debug_assertions),
                any(
                    target_os = "macos",
                    all(target_os = "windows", target_arch = "x86_64")
                )
            )
        )))]
        Self::default()
    }

    pub(crate) fn authorize_document(&mut self) -> Option<&str> {
        self.executable.as_ref()?;
        let token = format!("{:032x}", rand::random::<u128>());
        Some(self.document_token.insert(token))
    }

    pub(crate) fn start_hotkeys(
        &mut self,
        action: impl Fn(HotkeyAction) + Send + 'static,
    ) -> Result<(), String> {
        if self.hotkeys.is_some()
            || std::env::var("QWEN_DESKTOP_SKYDIVE_HOTKEYS").as_deref() != Ok("1")
        {
            return Ok(());
        }
        let Some(executable) = self.executable.as_deref() else {
            return Ok(());
        };
        let helper = hotkey_executable(executable)?;
        self.hotkeys = Some(HotkeyHelper::start(&helper, action)?);
        Ok(())
    }

    pub(crate) fn accepts_document(&self, document_token: &str) -> bool {
        self.document_token.as_deref() == Some(document_token)
    }

    pub(crate) fn begin_open(&mut self, document_token: &str) -> Result<u64, String> {
        if !self.accepts_document(document_token) {
            return Err("The Skydive desktop document is no longer active.".to_string());
        }
        self.request_generation += 1;
        Ok(self.request_generation)
    }

    pub(crate) fn begin_position(
        &mut self,
        document_token: &str,
    ) -> Result<PositionTarget, String> {
        let child = Arc::clone(&self.position_child(document_token)?.ending);
        self.position_generation += 1;
        Ok(PositionTarget {
            preview_generation: self.request_generation,
            position_generation: self.position_generation,
            child,
        })
    }

    fn position_child(&mut self, document_token: &str) -> Result<&mut PreviewChild, String> {
        if !self.accepts_document(document_token) {
            return Err("The Skydive desktop document is no longer active.".to_string());
        }
        let Some(child) = &mut self.child else {
            return Err("Open Skydive before changing its position.".to_string());
        };
        if child.ending.load(Ordering::Acquire) || !matches!(child.process.try_wait(), Ok(None)) {
            return Err("Open Skydive before changing its position.".to_string());
        }
        Ok(child)
    }

    pub(crate) fn set_position(
        &mut self,
        document_token: &str,
        target: PositionTarget,
        workspace: &SkydiveWorkspace,
        position: SkydivePosition,
    ) -> Result<(), String> {
        if target.preview_generation != self.request_generation
            || target.position_generation != self.position_generation
        {
            return Err("The Skydive position request was superseded.".to_string());
        }
        let child = self.position_child(document_token)?;
        if !Arc::ptr_eq(&target.child, &child.ending) || child.workspace_id != workspace.id {
            return Err("The Skydive preview is no longer active in this workspace.".to_string());
        }
        if child.queue(|controls| controls.position = Some(position)) {
            Ok(())
        } else {
            Err("The Skydive preview is closing.".to_string())
        }
    }

    pub(crate) fn reveal_existing(
        &mut self,
        document_token: &str,
        generation: u64,
        workspace: &SkydiveWorkspace,
        mode: Option<SkydiveMode>,
    ) -> Result<bool, String> {
        self.check_open_request(document_token, generation)?;
        if self.pending_stop()?.is_some() {
            return Ok(false);
        }
        if let Some(child) = self.child.as_mut() {
            match child.process.try_wait() {
                Ok(Some(_)) => self.child = None,
                Ok(None) => {
                    if child.workspace_id != workspace.id {
                        return Ok(false);
                    }
                    if !child.ending.load(Ordering::Acquire) {
                        if mode.is_some_and(|mode| mode != child.mode) {
                            return Err(
                                "Close the current Skydive preview before changing its mode."
                                    .to_string(),
                            );
                        }
                        if child.show() {
                            return Ok(true);
                        }
                    }
                    self.stop_child();
                    return Ok(false);
                }
                Err(_) => {
                    self.stop_child();
                    return Ok(false);
                }
            }
        }
        Ok(false)
    }

    fn check_open_request(&self, document_token: &str, generation: u64) -> Result<(), String> {
        if !self.accepts_document(document_token) || self.request_generation != generation {
            return Err("The Skydive open request is no longer active.".to_string());
        }
        Ok(())
    }

    fn pending_stop(&mut self) -> Result<Option<Arc<PreviewStop>>, String> {
        let Some(stopping) = &self.stopping else {
            return Ok(None);
        };
        let state = stopping
            .reaped
            .lock()
            .map(|result| *result)
            .unwrap_or(Some(false));
        match state {
            None => Ok(Some(Arc::clone(stopping))),
            Some(true) => {
                self.stopping = None;
                Ok(None)
            }
            Some(false) => {
                Err("Could not confirm that the previous Skydive process exited.".to_string())
            }
        }
    }

    pub(crate) fn prepare_start(
        &mut self,
        document_token: &str,
        generation: u64,
        workspace: &SkydiveWorkspace,
        mode: Option<SkydiveMode>,
        modes: ModelModes,
    ) -> Result<Option<Arc<PreviewStop>>, String> {
        self.check_open_request(document_token, generation)?;
        if let Some(mode) = mode {
            if !modes.permits(mode) {
                return Err("This Skydive model mode is no longer configured.".to_string());
            }
            if self
                .child
                .as_ref()
                .is_some_and(|child| child.workspace_id != workspace.id)
            {
                self.stop_child();
            }
        }
        self.pending_stop()
    }

    pub(crate) fn model_worker(&self) -> Option<(PathBuf, PathBuf)> {
        self.model_worker.clone()
    }

    pub(crate) fn supports_live(&self) -> bool {
        #[cfg(target_os = "macos")]
        return self
            .executable
            .as_deref()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .is_some_and(|contents| {
                contents
                    .join("Frameworks/LiveKitWebRTC.framework/LiveKitWebRTC")
                    .is_file()
            });
        #[cfg(not(target_os = "macos"))]
        cfg!(windows)
    }

    pub(crate) fn start(
        &mut self,
        workspace: &SkydiveWorkspace,
        mode: SkydiveMode,
        modes: ModelModes,
    ) -> Result<(), String> {
        if self.child.is_some() || self.pending_stop()?.is_some() {
            return Err("Skydive is still stopping.".to_string());
        }

        let executable = self
            .executable
            .as_ref()
            .ok_or_else(|| "The Skydive preview is unavailable.".to_string())?;
        #[cfg(target_os = "macos")]
        verify_macos_bundle(executable)?;
        let process = self
            .preview_command(executable, workspace, mode, modes)?
            .spawn()
            .map_err(|error| format!("Could not start the Skydive preview: {error}"))?;
        self.child = Some(PreviewChild::new(process, workspace.id.clone(), mode));
        Ok(())
    }

    fn preview_command(
        &self,
        executable: &Path,
        workspace: &SkydiveWorkspace,
        mode: SkydiveMode,
        modes: ModelModes,
    ) -> Result<Command, String> {
        let mut command = Command::new(executable);
        command
            .arg("--desktop-preview")
            .env_clear()
            .env("QWEN_SKYDIVE_WORKSPACE_ID", &workspace.id)
            .env("QWEN_SKYDIVE_WORKSPACE_LABEL", &workspace.label)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(all(
            any(target_os = "macos", target_os = "windows"),
            any(debug_assertions, feature = "skydive-bundle")
        ))]
        if mode != SkydiveMode::Local {
            let (node, entry) = self
                .model_worker
                .as_ref()
                .ok_or("The Skydive model worker is unavailable.")?;
            command.env("QWEN_SKYDIVE_WORKER_NODE", node);
            command.env("QWEN_SKYDIVE_WORKER_ENTRY", entry);
            if let Some(home) = std::env::var_os("QWEN_HOME") {
                command.env("QWEN_HOME", home);
            }
            if modes.picture {
                command.env("QWEN_SKYDIVE_PICTURE_ENABLED", "1");
            }
            if matches!(
                mode,
                SkydiveMode::Live | SkydiveMode::LiveRoom | SkydiveMode::LiveInk
            ) {
                command.env("QWEN_SKYDIVE_REALTIME_ENABLED", "1");
                if mode == SkydiveMode::LiveRoom {
                    command.envs(
                        room_environment(entry)
                            .ok_or("The Skydive room is no longer configured.")?,
                    );
                }
                if PACKAGED_SKYDIVE
                    || std::env::var("QWEN_DESKTOP_SKYDIVE_REALTIME_VOICE").as_deref() == Ok("1")
                {
                    command.env("QWEN_SKYDIVE_REALTIME_VOICE_ENABLED", "1");
                }
                if mode != SkydiveMode::LiveInk
                    && (PACKAGED_SKYDIVE
                        || std::env::var("QWEN_DESKTOP_SKYDIVE_REALTIME_PLAYBACK").as_deref()
                            == Ok("1"))
                {
                    command.env("QWEN_SKYDIVE_REALTIME_PLAYBACK_ENABLED", "1");
                }
                if PACKAGED_SKYDIVE
                    || std::env::var("QWEN_DESKTOP_SKYDIVE_REALTIME_DISPLAYS").as_deref() == Ok("1")
                {
                    command.env("QWEN_SKYDIVE_REALTIME_DISPLAYS_ENABLED", "1");
                }
                if mode == SkydiveMode::LiveInk {
                    command.env("QWEN_SKYDIVE_REALTIME_INK_ENABLED", "1");
                    command.env("QWEN_SKYDIVE_REALTIME_INK_LINES_ENABLED", "1");
                }
                #[cfg(debug_assertions)]
                if mode != SkydiveMode::LiveInk
                    && std::env::var("QWEN_DESKTOP_SKYDIVE_REALTIME_INK").as_deref() == Ok("1")
                {
                    command.env("QWEN_SKYDIVE_REALTIME_INK_ENABLED", "1");
                    if std::env::var("QWEN_DESKTOP_SKYDIVE_REALTIME_INK_LINES").as_deref()
                        == Ok("1")
                    {
                        command.env("QWEN_SKYDIVE_REALTIME_INK_LINES_ENABLED", "1");
                    }
                    if std::env::var("QWEN_DESKTOP_SKYDIVE_REALTIME_INK_FEEDBACK").as_deref()
                        == Ok("1")
                    {
                        command.env("QWEN_SKYDIVE_REALTIME_INK_FEEDBACK_ENABLED", "1");
                    }
                }
            }
        }
        #[cfg(target_os = "macos")]
        if let Some(home) = std::env::var_os("HOME") {
            command.env("HOME", home);
        }
        #[cfg(target_os = "windows")]
        if let Some(system_root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", system_root);
        }
        #[cfg(all(
            target_os = "windows",
            any(debug_assertions, feature = "skydive-bundle")
        ))]
        if self.model_worker.is_some() {
            if let Some(profile) = std::env::var_os("USERPROFILE") {
                command.env("USERPROFILE", profile);
            }
        }
        Ok(command)
    }

    pub(crate) fn stop(&mut self) {
        self.document_token = None;
        self.stop_child();
    }

    pub(crate) fn stop_from_shortcut(&mut self) {
        self.request_generation += 1;
        self.stop_child();
    }

    pub(crate) fn shutdown(&mut self) {
        self.stop();
        self.hotkeys = None;
        if let Some(stopping) = self.stopping.take() {
            let _ = stopping.wait();
        }
    }

    fn stop_child(&mut self) {
        if let Some(child) = self.child.take() {
            let stopping = Arc::new(PreviewStop::default());
            self.stopping = Some(Arc::clone(&stopping));
            let cleanup = Arc::clone(&child.cleanup_started);
            let mut process = child.into_stopping();
            std::thread::spawn(move || {
                let reaped = reap_with_grace(&mut process, || {
                    if cleanup.load(Ordering::Acquire) {
                        PREVIEW_STOP_GRACE
                    } else {
                        HELPER_STOP_GRACE
                    }
                })
                .is_ok();
                if let Ok(mut result) = stopping.reaped.lock() {
                    *result = Some(reaped);
                    stopping.finished.notify_all();
                }
            });
        }
    }
}

#[cfg(all(
    any(test, all(feature = "skydive-bundle", not(debug_assertions))),
    any(
        target_os = "macos",
        all(target_os = "windows", target_arch = "x86_64")
    )
))]
fn packaged_preview(host: &Path) -> Option<PathBuf> {
    let executable_dir = host.parent()?;
    #[cfg(target_os = "macos")]
    let (root, relative) = (
        executable_dir.parent()?,
        "Helpers/Skydive.app/Contents/MacOS/Skydive",
    );
    #[cfg(target_os = "windows")]
    let (root, relative) = (executable_dir, "qwen-skydive-preview.exe");
    let expected = dunce::canonicalize(root).ok()?.join(relative);
    let executable = dunce::canonicalize(&expected).ok()?;
    (executable == expected && executable.is_file()).then_some(executable)
}

#[cfg(all(
    target_os = "macos",
    any(test, all(feature = "skydive-bundle", not(debug_assertions)))
))]
fn supported_macos_version(version: &str) -> bool {
    let mut parts = version.trim().split('.');
    let major = parts.next().and_then(|part| part.parse::<u16>().ok());
    let minor = parts.next().and_then(|part| part.parse::<u16>().ok());
    major.zip(minor).is_some_and(|version| version >= (14, 2))
}

fn hotkey_executable(preview: &Path) -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        verify_macos_bundle(preview)?;
        let helper = preview
            .ancestors()
            .nth(2)
            .ok_or_else(|| "Invalid Skydive app bundle.".to_string())?
            .join("Helpers/SkydiveHotkeys");
        if verify_macos_signature(
            &helper,
            "=identifier \"com.alibaba.qwen-code.skydive.hotkeys\"",
        ) {
            return Ok(helper);
        }
    }
    #[cfg(target_os = "windows")]
    {
        let helper = preview.with_file_name("qwen-skydive-hotkeys.exe");
        if helper.is_file() {
            return Ok(helper);
        }
    }
    let _ = preview;
    Err("The Skydive hotkey helper is unavailable.".into())
}

#[cfg(target_os = "macos")]
fn verify_macos_bundle(executable: &std::path::Path) -> Result<(), String> {
    let bundle = executable
        .ancestors()
        .nth(3)
        .ok_or_else(|| "Invalid Skydive app bundle.".to_string())?;
    if verify_macos_signature(
        bundle,
        "=identifier \"com.alibaba.qwen-code.skydive.preview\"",
    ) {
        Ok(())
    } else {
        Err("The Skydive app bundle failed signature verification.".to_string())
    }
}

#[cfg(target_os = "macos")]
fn verify_macos_signature(path: &Path, requirement: &str) -> bool {
    Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict", "-R", requirement])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

impl Drop for SkydivePreview {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::sync::mpsc::TryRecvError;

    #[test]
    fn live_ink_mode_requires_the_installed_capability_and_live_route() {
        let requested: SkydiveMode = serde_json::from_str("\"live-ink\"").unwrap();
        let mut modes = ModelModes {
            live: false,
            live_ink: true,
            picture: true,
            ..ModelModes::default()
        };
        assert!(!modes.permits(requested));
        modes.live = true;
        assert_eq!(modes.permits(requested), PACKAGED_SKYDIVE);
        modes.live_ink = false;
        assert!(!modes.permits(requested));
        assert!(modes.permits(SkydiveMode::Live));
    }

    #[test]
    fn room_mode_requires_its_own_availability() {
        let room: SkydiveMode = serde_json::from_str("\"live-room\"").unwrap();
        let mut modes = ModelModes {
            live: true,
            ..ModelModes::default()
        };
        assert!(!modes.permits(room));
        assert!(modes.permits(SkydiveMode::Live));
        modes.live_room = true;
        modes.live = false;
        assert_eq!(
            modes.permits(room),
            PACKAGED_SKYDIVE || cfg!(debug_assertions)
        );
        assert!(!modes.permits(SkydiveMode::Live));
    }

    #[cfg(debug_assertions)]
    #[test]
    fn enrolled_room_and_direct_model_use_separate_native_profiles() {
        if let Some(folder) = std::env::var_os("SKYDIVE_TEST_PROFILE_DIR") {
            let folder = PathBuf::from(folder);
            let publisher = folder.join("publisher.js");
            let worker = (PathBuf::from("/bin/sh"), folder.join("worker.sh"));
            let modes = check_model_modes(Some(worker.clone()), true);
            assert!(modes.live && !modes.live_room);

            std::fs::write(&publisher, "").unwrap();
            let modes = check_model_modes(Some(worker.clone()), true);
            assert!(modes.live && modes.live_room);
            let no_framework = check_model_modes(Some(worker.clone()), false);
            assert!(!no_framework.live && !no_framework.live_room);
            let room_only = check_model_modes(Some((worker.0.clone(), "/dev/null".into())), true);
            assert!(room_only.live_room && !room_only.live);

            let mut preview = SkydivePreview::default();
            preview.model_worker = Some(worker);
            let workspace = SkydiveWorkspace {
                id: "isolated-workspace".into(),
                label: "Isolated workspace".into(),
            };
            for mode in [SkydiveMode::Live, SkydiveMode::LiveRoom] {
                let command = preview
                    .preview_command(Path::new("/usr/bin/true"), &workspace, mode, modes)
                    .unwrap();
                let has = |name| command.get_envs().any(|(key, _)| key == name);
                assert!(has("QWEN_SKYDIVE_REALTIME_ENABLED"));
                for key in [
                    "QWEN_SKYDIVE_ROOM_ENTRY",
                    "SKYDIVE_GATEWAY_URL",
                    "SKYDIVE_LIVEKIT_URL",
                    "SKYDIVE_MODEL_API_HOST",
                    "SKYDIVE_DEVICE_TOKEN",
                ] {
                    assert_eq!(has(key), mode == SkydiveMode::LiveRoom);
                }
            }
            std::fs::remove_file(publisher).unwrap();
            assert!(preview
                .preview_command(
                    Path::new("/usr/bin/true"),
                    &workspace,
                    SkydiveMode::LiveRoom,
                    modes,
                )
                .is_err());
            return;
        }

        let folder =
            std::env::temp_dir().join(format!("skydive-profile-{}", rand::random::<u64>()));
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(
            folder.join("worker.sh"),
            r#"if [ "$1" = --skydive-realtime-worker ]; then
    echo '{"kind":"routes","routes":[{}]}'
fi
"#,
        )
        .unwrap();
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "skydive::tests::enrolled_room_and_direct_model_use_separate_native_profiles",
            ])
            .env_clear()
            .env("HOME", &folder)
            .env("SKYDIVE_TEST_PROFILE_DIR", &folder)
            .env("QWEN_DESKTOP_SKYDIVE_REALTIME", "1")
            .env(
                "QWEN_DESKTOP_SKYDIVE_ROOM_ENTRY",
                folder.join("publisher.js"),
            )
            .env("SKYDIVE_GATEWAY_URL", "http://127.0.0.1:4201")
            .env("SKYDIVE_LIVEKIT_URL", "ws://127.0.0.1:4202")
            .env(
                "SKYDIVE_MODEL_API_HOST",
                "https://fixture.cn-beijing.maas.aliyuncs.com",
            )
            .env(
                "SKYDIVE_DEVICE_TOKEN",
                "synthetic-device-enrollment-00000000",
            )
            .status();
        std::fs::remove_dir_all(folder).unwrap();
        assert!(child.unwrap().success());
    }

    #[test]
    fn packaged_preview_checks_the_macos_capture_version() {
        for version in ["14.2", "14.2.1\n", "15.0", "26.1"] {
            assert!(supported_macos_version(version));
        }
        for version in ["", "13.6.9", "14.0", "14.1.9", "15"] {
            assert!(!supported_macos_version(version));
        }
    }

    #[test]
    fn packaged_preview_requires_the_helper_at_the_bundle_path() {
        let root = std::env::temp_dir().join(format!("skydive-bundle-{}", rand::random::<u64>()));
        let contents = root.join("Qwen.app/Contents");
        let host = contents.join("MacOS/Qwen");
        let helper = contents.join("Helpers/Skydive.app/Contents/MacOS/Skydive");
        std::fs::create_dir_all(helper.parent().unwrap()).unwrap();
        assert!(packaged_preview(&host).is_none());
        std::fs::write(&helper, b"fixture").unwrap();
        assert_eq!(
            packaged_preview(&host),
            Some(helper.canonicalize().unwrap())
        );
        std::fs::remove_file(&helper).unwrap();
        let outside = root.join("external-skydive");
        std::fs::write(&outside, b"outside").unwrap();
        std::os::unix::fs::symlink(outside, &helper).unwrap();
        assert!(packaged_preview(&host).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn packaged_room_requires_the_installed_publisher_and_native_binding() {
        let root = std::env::temp_dir().join(format!("skydive-room-{}", rand::random::<u64>()));
        std::fs::create_dir(&root).unwrap();
        let root = dunce::canonicalize(root).unwrap();
        let model = root.join("runtime/qwen-code/lib/cli.js");
        let room = root.join("runtime/skydive-room");
        let entry = room.join("dist/device-main.js");
        let rtc = room.join("node_modules/@livekit/rtc-node/dist/index.js");
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        };
        let binding = room.join(format!(
            "node_modules/@livekit/rtc-ffi-bindings-darwin-{arch}/rtc-node.darwin-{arch}.node"
        ));
        for resource in [&entry, &rtc] {
            std::fs::create_dir_all(resource.parent().unwrap()).unwrap();
            std::fs::write(resource, "fixture").unwrap();
        }
        assert!(packaged_room_entry(&model).is_none());
        std::fs::create_dir_all(binding.parent().unwrap()).unwrap();
        std::fs::write(&binding, "fixture").unwrap();
        assert_eq!(packaged_room_entry(&model), Some(entry.clone()));
        std::fs::remove_file(&binding).unwrap();
        let outside = root.join("external-module.node");
        std::fs::write(&outside, "fixture").unwrap();
        std::os::unix::fs::symlink(outside, &binding).unwrap();
        assert!(packaged_room_entry(&model).is_none());
        std::fs::remove_file(&binding).unwrap();
        std::fs::write(&binding, "fixture").unwrap();
        std::fs::remove_file(&entry).unwrap();
        std::os::unix::fs::symlink(&rtc, &entry).unwrap();
        assert!(packaged_room_entry(&model).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn hotkey_pipe_dispatches_only_registered_actions() {
        let actions = std::cell::RefCell::new(Vec::new());
        dispatch_hotkeys(&b"es1es2s!e?seX1e2s"[..], |event| {
            actions.borrow_mut().push(event)
        });
        assert_eq!(
            actions.into_inner(),
            [HotkeyAction::Entry, HotkeyAction::Stop]
        );
    }

    #[test]
    fn preview_lifecycle_requires_a_complete_standalone_record() {
        let observe = |input: &[u8]| {
            let ending = AtomicBool::new(false);
            let cleanup = AtomicBool::new(false);
            observe_preview_lifecycle(BufReader::with_capacity(3, input), &ending, &cleanup);
            (ending.into_inner(), cleanup.into_inner())
        };
        let mut diagnostics = vec![b'x'; 64];
        diagnostics.extend_from_slice(b"skydive-revoked\nlog: skydive-closing\n");
        assert_eq!(observe(&diagnostics), (false, false));
        assert_eq!(observe(b"skydive-revoked"), (false, false));

        diagnostics.extend_from_slice(b"skydive-closing\n");
        assert_eq!(observe(&diagnostics), (true, false));
        diagnostics.extend_from_slice(b"skydive-revoked\n");
        assert_eq!(observe(&diagnostics), (true, true));
    }

    #[test]
    fn stopping_from_the_shortcut_closes_the_preview_pipe_without_revoking_the_document() {
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                r#"
                /usr/bin/awk 'BEGIN { for (i = 0; i < 8192; i++) printf "x" }' >&2 || exit 1
                printf 'ready\n'
                if read -r line; then exit 1; fi
                printf '\nskydive-revoked\n' >&2 || exit 1
                /bin/sleep 0.5
                printf closed
                "#,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut preview = SkydivePreview::default();
        preview.child = Some(PreviewChild::new(
            child,
            "workspace".into(),
            SkydiveMode::Live,
        ));
        let (ready, output) = sync_channel(1);
        std::thread::spawn(move || {
            let mut output = BufReader::new(stdout);
            let mut line = String::new();
            let ready_line = output.read_line(&mut line).is_ok() && line == "ready\n";
            let _ = ready.send((ready_line, output));
        });
        let (ready, mut output) = output.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(ready);
        preview.document_token = Some("current-document".to_owned());
        let cleanup_started = Arc::clone(&preview.child.as_ref().unwrap().cleanup_started);
        preview.stop_from_shortcut();
        assert!(preview.child.is_none());
        assert_eq!(preview.document_token.as_deref(), Some("current-document"));
        assert!(preview.stopping.take().unwrap().wait());
        assert!(cleanup_started.load(Ordering::Acquire));
        let mut text = String::new();
        output.read_to_string(&mut text).unwrap();
        assert_eq!(text, "closed");
    }

    #[test]
    fn reaps_a_preview_that_does_not_exit_on_pipe_closure() {
        let child = Command::new("/bin/sleep")
            .arg("30")
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut preview = SkydivePreview::default();
        preview.child = Some(PreviewChild::new(
            child,
            "workspace".into(),
            SkydiveMode::Live,
        ));
        let started = Instant::now();
        preview.stop_from_shortcut();
        assert!(preview.stopping.take().unwrap().wait());
        assert!(started.elapsed() < PREVIEW_STOP_GRACE);
    }

    #[test]
    fn reuses_the_child_and_revokes_old_document_tokens() {
        let mut preview = SkydivePreview {
            executable: Some(PathBuf::from("/unused/Skydive")),
            child: Some(PreviewChild::new(
                Command::new("/bin/sh")
                    .args(["-c", "read -r line && printf '%s' \"$line\""])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap(),
                "workspace".into(),
                SkydiveMode::Live,
            )),
            document_token: None,
            hotkeys: None,
            stopping: None,
            request_generation: 0,
            position_generation: 0,
            model_worker: None,
        };
        let old_token = preview.authorize_document().unwrap().to_owned();
        let token = preview.authorize_document().unwrap().to_owned();
        let workspace = SkydiveWorkspace {
            id: "workspace".into(),
            label: "Workspace".into(),
        };
        assert!(preview.begin_open(&old_token).is_err());
        let generation = preview.begin_open(&token).unwrap();
        let other = SkydiveWorkspace {
            id: "other".into(),
            label: "Other".into(),
        };
        assert!(!preview
            .reveal_existing(&token, generation, &other, None)
            .unwrap());
        assert!(preview.child.is_some());
        assert!(preview
            .reveal_existing(&token, generation, &workspace, Some(SkydiveMode::Local))
            .is_err());
        assert!(preview
            .reveal_existing(&token, generation, &workspace, None)
            .unwrap());
        let output = preview
            .child
            .take()
            .unwrap()
            .process
            .wait_with_output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"show");
        preview.stop();
        assert!(preview.begin_open(&token).is_err());
    }

    #[test]
    fn stopped_or_superseded_requests_cannot_start_a_preview() {
        let mut preview = SkydivePreview::default();
        preview.document_token = Some("current-document".to_owned());
        let first = preview.begin_open("current-document").unwrap();
        let second = preview.begin_open("current-document").unwrap();
        let workspace = SkydiveWorkspace {
            id: "work".into(),
            label: "Work".into(),
        };
        assert!(preview
            .reveal_existing("current-document", first, &workspace, None)
            .is_err());
        preview.stop_from_shortcut();
        assert!(preview
            .reveal_existing("current-document", second, &workspace, None)
            .is_err());
    }

    #[test]
    fn workspace_handoff_waits_for_reap_and_revalidates_the_document() {
        let barrier = std::env::temp_dir().join(format!("skydive-stop-{}", rand::random::<u64>()));
        std::fs::create_dir(&barrier).unwrap();
        let release = barrier.join("release");
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                r#"if read -r line; then exit 1; fi; printf 'skydive-revoked\n' >&2; printf 'closing\n'; while [ ! -f "$1" ]; do /bin/sleep 0.02; done"#,
                "skydive-test",
            ])
            .arg(&release)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let mut preview = SkydivePreview::default();
        preview.executable = Some(PathBuf::from("/unused/Skydive"));
        preview.child = Some(PreviewChild::new(child, "old".into(), SkydiveMode::Live));
        let old_token = preview.authorize_document().unwrap().to_owned();
        let generation = preview.begin_open(&old_token).unwrap();
        let workspace = SkydiveWorkspace {
            id: "new".into(),
            label: "New workspace".into(),
        };
        assert!(!preview
            .reveal_existing(&old_token, generation, &workspace, None)
            .unwrap());
        assert!(preview.child.is_some());
        let stopping = preview
            .prepare_start(
                &old_token,
                generation,
                &workspace,
                Some(SkydiveMode::Local),
                ModelModes::default(),
            )
            .unwrap()
            .unwrap();
        let (ready, closing) = sync_channel(1);
        std::thread::spawn(move || {
            let mut line = String::new();
            let _ = ready.send(stdout.read_line(&mut line).is_ok() && line == "closing\n");
        });
        assert!(closing.recv_timeout(Duration::from_secs(2)).unwrap());
        assert!(preview.child.is_none());
        assert_eq!(
            preview.start(&workspace, SkydiveMode::Local, ModelModes::default()),
            Err("Skydive is still stopping.".to_string())
        );
        assert_eq!(*stopping.reaped.lock().unwrap(), None);

        preview.stop();
        let token = preview.authorize_document().unwrap().to_owned();
        let current = preview.begin_open(&token).unwrap();
        assert!(Arc::ptr_eq(
            &stopping,
            &preview
                .prepare_start(
                    &token,
                    current,
                    &workspace,
                    Some(SkydiveMode::Local),
                    ModelModes::default()
                )
                .unwrap()
                .unwrap(),
        ));
        std::fs::write(&release, "").unwrap();
        assert!(stopping.wait());
        std::fs::remove_dir_all(barrier).unwrap();
        assert!(preview
            .prepare_start(
                &old_token,
                generation,
                &workspace,
                Some(SkydiveMode::Local),
                ModelModes::default()
            )
            .is_err());
        assert!(preview
            .prepare_start(
                &token,
                current,
                &workspace,
                Some(SkydiveMode::Local),
                ModelModes::default()
            )
            .unwrap()
            .is_none());
    }

    #[test]
    fn position_only_reaches_the_live_child_for_the_same_document_and_workspace() {
        fn child() -> PreviewChild {
            PreviewChild::new(
                Command::new("/bin/sh")
                    .args(["-c", "read -r line && printf '%s' \"$line\""])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap(),
                "workspace".into(),
                SkydiveMode::Local,
            )
        }
        let mut preview = SkydivePreview::default();
        preview.document_token = Some("document".into());
        assert!(preview.begin_position("document").is_err());
        preview.child = Some(child());
        assert!(preview.begin_position("wrong-document").is_err());
        let workspace = SkydiveWorkspace {
            id: "workspace".into(),
            label: "Workspace".into(),
        };
        let other = SkydiveWorkspace {
            id: "other".into(),
            label: "Other".into(),
        };
        let target = preview.begin_position("document").unwrap();
        assert!(preview
            .set_position("document", target, &other, SkydivePosition::Left)
            .is_err());

        let superseded = preview.begin_position("document").unwrap();
        preview.begin_open("document").unwrap();
        assert!(preview
            .set_position("document", superseded, &workspace, SkydivePosition::Left)
            .is_err());

        let replaced = preview.begin_position("document").unwrap();
        let previous = preview.child.replace(child()).unwrap();
        stop_gracefully(&mut previous.into_stopping(), HELPER_STOP_GRACE).unwrap();
        assert!(preview
            .set_position("document", replaced, &workspace, SkydivePosition::Left)
            .is_err());

        let slower = preview.begin_position("document").unwrap();
        let current = preview.begin_position("document").unwrap();
        assert!(preview
            .set_position("document", slower, &workspace, SkydivePosition::Left)
            .is_err());
        preview
            .set_position("document", current, &workspace, SkydivePosition::Right)
            .unwrap();
        let output = preview
            .child
            .take()
            .unwrap()
            .process
            .wait_with_output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"dock-right");
    }

    #[test]
    fn wake_channel_coalesces_positions_without_discarding_show() {
        let (wake_writer, receiver) = sync_channel(1);
        let child = PreviewChild {
            process: Command::new("/bin/sleep").arg("30").spawn().unwrap(),
            workspace_id: "workspace".into(),
            mode: SkydiveMode::Local,
            wake_writer,
            controls: Arc::new(Mutex::new(PreviewControls::default())),
            ending: Arc::new(AtomicBool::new(false)),
            cleanup_started: Arc::new(AtomicBool::new(false)),
        };
        assert!(child.queue(|controls| controls.position = Some(SkydivePosition::Left)));
        assert!(child.show());
        assert!(child.queue(|controls| controls.position = Some(SkydivePosition::Center)));
        assert_eq!(receiver.try_recv(), Ok(()));
        assert_eq!(receiver.try_recv(), Err(TryRecvError::Empty));
        let pending = std::mem::take(&mut *child.controls.lock().unwrap());
        assert!(pending.show);
        assert_eq!(pending.position.unwrap().command(), b"dock-center\n");
        stop_gracefully(&mut child.into_stopping(), Duration::ZERO).unwrap();
    }

    #[test]
    fn route_worker_receives_eof_and_requires_a_successful_catalog() {
        let check = |script: &str| has_worker_route(Command::new("/bin/sh").args(["-c", script]));
        assert!(check(
            r#"! read -r body && printf '%s\n' '{"kind":"routes","routes":[{}]}'"#
        ));
        assert!(!check(r#"printf '%s\n' '{"kind":"routes","routes":[]}'"#));
        assert!(!check(
            r#"printf '%s\n' '{"kind":"routes","routes":[{}]}'; exit 1"#
        ));
    }

    #[test]
    fn reopening_a_closing_preview_returns_to_mode_selection() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "printf 'skydive-closing\n' >&2; if read -r line; then printf showed; else printf closed; fi"])
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let child = PreviewChild::new(child, "work".into(), SkydiveMode::Live);
        let deadline = Instant::now() + Duration::from_secs(2);
        while !child.ending.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        let mut preview = SkydivePreview::default();
        preview.child = Some(child);
        preview.document_token = Some("current-document".to_owned());
        let generation = preview.begin_open("current-document").unwrap();
        let workspace = SkydiveWorkspace {
            id: "work".into(),
            label: "Work".into(),
        };
        assert!(!preview
            .reveal_existing("current-document", generation, &workspace, None)
            .unwrap());
        assert!(preview.child.is_none());
        assert!(preview.stopping.take().unwrap().wait());
        let mut output = String::new();
        stdout.read_to_string(&mut output).unwrap();
        assert_eq!(output, "closed");
    }
}
