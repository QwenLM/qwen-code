use crate::{
    canvas::fit,
    capture::{self, local_desktop, OneShot, Selection},
    geometry::Rect,
    picture_controls::{self, Scan},
    picture_model::{Drawing, Picture, Planner, Proposal, Route},
    preview::{capture_excluded, child, monitor_geometry, scale, window_rect, Window},
    screens,
    task_store::Outcome,
    task_vault::Vault,
    video::Size,
};
use std::{
    cell::{Cell, RefCell},
    io,
    os::windows::process::CommandExt,
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, Sender},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::{
    core::{w, Error, Result, PCWSTR},
    Win32::{
        Foundation::{COLORREF, E_ABORT, E_FAIL, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::{Dwm::DwmFlush, Gdi::*},
        UI::{
            Controls::{BST_CHECKED, EM_SETLIMITTEXT},
            Input::KeyboardAndMouse::EnableWindow,
            WindowsAndMessaging::*,
        },
    },
};

pub(crate) const CLASS: PCWSTR = w!("QwenSkydivePictureReview");
const SEND: usize = 1;
const CANCEL: usize = 2;
const FORGET: usize = 3;
const CONTROLS: usize = 4;
const REVIEW_FOOTER: i32 = 186;
const LOCAL_REVIEW_FOOTER: i32 = 78;
const MAX_POST_VERIFY_AGE: Duration = Duration::from_millis(250);

#[derive(Clone)]
pub(crate) struct WorkerConfig {
    node: PathBuf,
    entry: PathBuf,
    profile: PathBuf,
    pub(crate) workspace: String,
    workspace_label: String,
}

impl WorkerConfig {
    pub(crate) fn load(flag: &str) -> Option<Self> {
        fn path(name: &str) -> Option<PathBuf> {
            let path = PathBuf::from(std::env::var_os(name)?);
            path.is_absolute().then_some(path)
        }
        if std::env::var(flag).as_deref() != Ok("1") {
            return None;
        }
        let node = path("QWEN_SKYDIVE_WORKER_NODE")?;
        let entry = path("QWEN_SKYDIVE_WORKER_ENTRY")?;
        let profile = path("USERPROFILE")?;
        let workspace = std::env::var("QWEN_SKYDIVE_WORKSPACE_ID").ok()?;
        let workspace_label = std::env::var("QWEN_SKYDIVE_WORKSPACE_LABEL").ok()?;
        (node.is_file() && entry.is_file() && profile.is_dir()).then_some(Self {
            node,
            entry,
            profile,
            workspace,
            workspace_label,
        })
    }

    pub(crate) fn command(&self, worker: &str) -> Command {
        let mut command = Command::new(&self.node);
        command
            .creation_flags(0x0800_0000)
            .arg(&self.entry)
            .arg(worker)
            .current_dir(&self.profile)
            .env_clear()
            .env("QWEN_CODE_DESKTOP", "1")
            .env("USERPROFILE", &self.profile);
        for key in ["SystemRoot", "QWEN_HOME"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
    }

    pub(crate) fn room_command(&self, entry: &std::path::Path) -> Command {
        let mut command = Command::new(&self.node);
        command
            .creation_flags(0x0800_0000)
            .arg(entry)
            .env_clear()
            .env("NODE_ENV", "production");
        if let Some(root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", root);
        }
        command
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct BoundWindow {
    hwnd: usize,
    pid: u32,
    thread: u32,
    monitor: usize,
    monitor_dpi: u32,
    pub(crate) bounds: Rect,
    generation: u64,
    capture_id: u64,
}

impl BoundWindow {
    pub(crate) unsafe fn pin(
        window: Window,
        monitor: HMONITOR,
    ) -> Result<Option<(Self, Selection)>> {
        let Some(bounds) = window_rect(window) else {
            return Ok(None);
        };
        let Some((_, monitor_dpi)) = monitor_geometry(monitor) else {
            return Ok(None);
        };
        let binding = Self {
            hwnd: window.hwnd.0 as usize,
            pid: window.pid,
            thread: window.thread,
            monitor: monitor.0 as usize,
            monitor_dpi,
            bounds,
            generation: screens::generation(),
            capture_id: 0,
        };
        if !binding.is_current() {
            return Ok(None);
        }
        let (binding, selection) = Selection::for_window(binding)?;
        Ok(
            (binding.is_current() && !selection.closed.load(Ordering::Acquire))
                .then_some((binding, selection)),
        )
    }

    pub(crate) fn new_capture_instance(mut self) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        self.capture_id = NEXT.fetch_add(1, Ordering::Relaxed);
        self
    }

    pub(crate) unsafe fn confirm(
        &self,
        owner: HWND,
        selection: &Selection,
        has_model: bool,
    ) -> bool {
        if !selection.matches_window(*self)
            || !self.is_current()
            || selection.closed.load(Ordering::Acquire)
        {
            return false;
        }
        let window = self.window();
        let mut title = [0u16; 161];
        let written = GetWindowTextW(window.hwnd, &mut title).max(0) as usize;
        let title = String::from_utf16_lossy(&title[..written]);
        let target = if title.is_empty() {
            "the window under the bar"
        } else {
            &title
        };
        let scope = if has_model {
            "The picture stays on this device until you choose a model and select Send picture."
        } else {
            "The picture and control inspection stay on this device."
        };
        let message = wide(&format!("Review one picture of {target}? {scope}"));
        let accepted = MessageBoxW(
            Some(owner),
            PCWSTR(message.as_ptr()),
            w!("Inspect window"),
            MB_YESNO | MB_DEFBUTTON2,
        ) == IDYES;
        accepted && self.is_current() && !selection.closed.load(Ordering::Acquire)
    }

    pub(crate) fn window(&self) -> Window {
        Window {
            hwnd: HWND(self.hwnd as *mut _),
            pid: self.pid,
            thread: self.thread,
        }
    }

    fn monitor(&self) -> HMONITOR {
        HMONITOR(self.monitor as *mut _)
    }

    pub(crate) fn matches_geometry(&self) -> bool {
        self.generation == screens::generation() && window_rect(self.window()) == Some(self.bounds)
    }

    pub(crate) fn is_current(&self) -> bool {
        self.visible_live_bounds() == Some(self.bounds)
    }

    pub(crate) fn live_bounds(&self) -> Option<Rect> {
        let window = self.window();
        let bounds = window_rect(window)?;
        let monitor = self.monitor();
        if self.generation != screens::generation()
            || (bounds.width, bounds.height) != (self.bounds.width, self.bounds.height)
            || unsafe { MonitorFromWindow(window.hwnd, MONITOR_DEFAULTTONULL) } != monitor
        {
            return None;
        }
        let (work, dpi) = unsafe { monitor_geometry(monitor) }?;
        (dpi == self.monitor_dpi
            && work.intersection(bounds) == Some(bounds)
            && self.generation == screens::generation())
        .then_some(bounds)
    }

    pub(crate) fn visible_live_bounds(&self) -> Option<Rect> {
        if !local_desktop() {
            return None;
        }
        let bounds = self.live_bounds()?;
        unsafe { crate::preview::unobscured(self.window(), bounds).then_some(bounds) }
    }
}

pub(crate) struct Mark {
    pub(crate) binding: BoundWindow,
    pub(crate) drawing: Drawing,
    pub(crate) selected: Selection,
    pub(crate) present_by: Instant,
}

pub(crate) enum Progress {
    Pending,
    Cancelled,
    NoMatch,
    Verified {
        drawing: Drawing,
        present_by: Instant,
    },
}

pub(crate) struct Task {
    pub(crate) binding: BoundWindow,
    pub(crate) selection: Selection,
    state: Option<State>,
}

enum State {
    Capture(OneShot),
    Local(Dialog),
    Query {
        picture: Arc<Picture>,
        query: Query,
        dialog: Option<Dialog>,
    },
    Verify {
        picture: Arc<Picture>,
        drawing: Drawing,
        capture: OneShot,
        query: Query,
    },
    Saving {
        proposal: Proposal,
        verified_at: Instant,
        query: Query,
    },
    Answer(AnswerDialog),
}

impl Task {
    pub(crate) fn showing_answer(&self) -> bool {
        matches!(self.state, Some(State::Answer(_)))
    }

    fn current(&self, active: &impl Fn() -> bool) -> bool {
        !capture::cleanup_failed()
            && active()
            && !self.selection.closed.load(Ordering::Acquire)
            && self.binding.is_current()
    }

    pub(crate) fn start(binding: BoundWindow, selection: Selection) -> Result<Self> {
        if !selection.matches_window(binding)
            || !binding.is_current()
            || selection.closed.load(Ordering::Acquire)
        {
            return Err(Error::from_hresult(E_ABORT));
        }
        let capture = OneShot::start_picture(selection.item())?;
        Ok(Self {
            binding,
            selection,
            state: Some(State::Capture(capture)),
        })
    }

    pub(crate) unsafe fn poll(
        &mut self,
        instance: HINSTANCE,
        config: Option<&WorkerConfig>,
        active: impl Fn() -> bool + Clone + Send + 'static,
    ) -> Result<Progress> {
        if !self.current(&active) {
            return Err(Error::from_hresult(E_ABORT));
        }
        let Some(state) = self.state.take() else {
            return Ok(Progress::Cancelled);
        };
        self.state = Some(match state {
            State::Capture(mut capture) => {
                if let Some(picture) = read_picture(self.binding.bounds, &mut capture)? {
                    drop(capture);
                    let picture = Arc::new(picture);
                    if !self.current(&active) {
                        return Err(Error::from_hresult(E_ABORT));
                    }
                    if let Some(config) = config {
                        let closed = Arc::clone(&self.selection.closed);
                        let generation = self.binding.generation;
                        let query = Query::start(config.clone(), Arc::clone(&picture), move || {
                            active()
                                && !closed.load(Ordering::Acquire)
                                && screens::generation() == generation
                        })
                        .map_err(|_| Error::from_hresult(E_FAIL))?;
                        State::Query {
                            picture,
                            query,
                            dialog: None,
                        }
                    } else {
                        let (work, _) = monitor_geometry(self.binding.monitor())
                            .ok_or_else(|| Error::from_hresult(E_FAIL))?;
                        State::Local(Dialog::show(
                            instance,
                            work,
                            picture,
                            None,
                            self.binding.bounds,
                            || self.current(&active),
                        )?)
                    }
                } else {
                    State::Capture(capture)
                }
            }
            State::Local(mut review) => {
                if !IsWindowVisible(review.window).as_bool() {
                    return Ok(Progress::Cancelled);
                }
                review.poll_controls(&self.binding, &self.selection, &active);
                if !self.current(&active) {
                    return Err(Error::from_hresult(E_ABORT));
                }
                if review.view.action.take() == Some(CONTROLS) {
                    review.inspect_controls(&self.binding, &self.selection, active);
                }
                State::Local(review)
            }
            State::Query {
                picture,
                mut query,
                mut dialog,
            } => {
                let config = config.ok_or_else(|| Error::from_hresult(E_ABORT))?;
                if let Some(review) = &mut dialog {
                    if !IsWindowVisible(review.window).as_bool() {
                        return Ok(Progress::Cancelled);
                    }
                    review.poll_controls(&self.binding, &self.selection, &active);
                    if capture::cleanup_failed() {
                        return Err(Error::from_hresult(E_ABORT));
                    }
                    if let Some(action) = review.view.action.take() {
                        if action == CONTROLS {
                            review.inspect_controls(&self.binding, &self.selection, active.clone());
                        } else if let Some(command) =
                            review.command(action, &config.workspace_label)
                        {
                            if !IsWindowVisible(review.window).as_bool()
                                || !active()
                                || self.selection.closed.load(Ordering::Acquire)
                                || !self.binding.is_current()
                            {
                                return Err(Error::from_hresult(E_ABORT));
                            }
                            if matches!(command, CommandInput::Inspect { .. }) {
                                dialog = None;
                                if capture::cleanup_failed() {
                                    return Err(Error::from_hresult(E_ABORT));
                                }
                            }
                            query.send(command)?;
                        }
                    }
                }
                let mut proposal = None;
                match query.events.try_recv() {
                    Ok(Event::Ready {
                        routes,
                        question,
                        history_unavailable,
                    }) => {
                        let (work, _) = monitor_geometry(self.binding.monitor())
                            .ok_or_else(|| Error::from_hresult(E_FAIL))?;
                        dialog = Some(Dialog::show(
                            instance,
                            work,
                            Arc::clone(&picture),
                            Some(ModelReview {
                                routes,
                                question: question.as_deref(),
                                history_unavailable,
                            }),
                            self.binding.bounds,
                            || self.current(&active),
                        )?);
                    }
                    Ok(Event::Forgotten) => {
                        if let Some(review) = &mut dialog {
                            review.forgotten();
                        }
                    }
                    Ok(Event::Proposed(result)) => proposal = Some(result),
                    Err(_) => {}
                }
                match proposal {
                    Some(Proposal::Ink(drawing)) => {
                        if !self.binding.is_current() {
                            return Err(Error::from_hresult(E_ABORT));
                        }
                        DwmFlush()?;
                        State::Verify {
                            picture,
                            drawing,
                            capture: OneShot::start_picture(self.selection.item())?,
                            query,
                        }
                    }
                    Some(proposal) => {
                        query.send(CommandInput::Verified)?;
                        State::Saving {
                            proposal,
                            verified_at: Instant::now(),
                            query,
                        }
                    }
                    None => {
                        query.finished()?;
                        State::Query {
                            picture,
                            query,
                            dialog,
                        }
                    }
                }
            }
            State::Verify {
                picture,
                drawing,
                mut capture,
                query,
            } => {
                if let Some(current) = read_picture(self.binding.bounds, &mut capture)? {
                    if current != *picture || !self.binding.is_current() {
                        return Err(Error::from_hresult(E_ABORT));
                    }
                    let verified_at = Instant::now();
                    query.send(CommandInput::Verified)?;
                    State::Saving {
                        proposal: Proposal::Ink(drawing),
                        verified_at,
                        query,
                    }
                } else {
                    State::Verify {
                        picture,
                        drawing,
                        capture,
                        query,
                    }
                }
            }
            State::Saving {
                proposal,
                verified_at,
                mut query,
            } => {
                if matches!(proposal, Proposal::Ink(_))
                    && verified_at.elapsed() > MAX_POST_VERIFY_AGE
                {
                    return Err(Error::from_hresult(E_ABORT));
                }
                if query.finished()? {
                    if !active()
                        || self.selection.closed.load(Ordering::Acquire)
                        || !self.binding.is_current()
                    {
                        return Err(Error::from_hresult(E_ABORT));
                    }
                    match proposal {
                        Proposal::None => return Ok(Progress::NoMatch),
                        Proposal::Ink(drawing) => {
                            return Ok(Progress::Verified {
                                drawing,
                                present_by: verified_at + MAX_POST_VERIFY_AGE,
                            });
                        }
                        Proposal::Answer { answer } => {
                            let (work, dpi) = monitor_geometry(self.binding.monitor())
                                .ok_or_else(|| Error::from_hresult(E_FAIL))?;
                            State::Answer(AnswerDialog::show(instance, work, dpi, &answer, || {
                                active()
                                    && !self.selection.closed.load(Ordering::Acquire)
                                    && self.binding.is_current()
                            })?)
                        }
                    }
                } else {
                    State::Saving {
                        proposal,
                        verified_at,
                        query,
                    }
                }
            }
            State::Answer(dialog) => {
                if !IsWindowVisible(dialog.0).as_bool() {
                    return Ok(Progress::Cancelled);
                }
                State::Answer(dialog)
            }
        });
        Ok(Progress::Pending)
    }

    pub(crate) fn dialog(&self) -> Option<HWND> {
        match &self.state {
            Some(State::Local(dialog)) => Some(dialog.window),
            Some(State::Query {
                dialog: Some(dialog),
                ..
            }) => Some(dialog.window),
            Some(State::Answer(dialog)) => Some(dialog.0),
            _ => None,
        }
    }
}

fn read_picture(bounds: Rect, capture: &mut OneShot) -> Result<Option<Picture>> {
    capture.poll_rows(|size, rows| {
        if size.width != bounds.width as usize || size.height != bounds.height as usize {
            return Err(Error::new(
                E_FAIL,
                "Window pixels did not match the confirmed geometry",
            ));
        }
        Picture::sample(size.width, size.height, |y| rows.get(y))
            .ok_or_else(|| Error::new(E_FAIL, "No readable window pixels"))
    })
}

enum CommandInput {
    Inspect {
        route_index: usize,
        question: String,
        allow_ink: bool,
    },
    Forget,
    Verified,
}

enum Event {
    Ready {
        routes: Vec<Route>,
        question: Option<String>,
        history_unavailable: bool,
    },
    Forgotten,
    Proposed(Proposal),
}

struct Query {
    cancel: Arc<AtomicBool>,
    events: Receiver<Event>,
    commands: Sender<CommandInput>,
    worker: Option<JoinHandle<io::Result<()>>>,
}

impl Query {
    fn start(
        config: WorkerConfig,
        picture: Arc<Picture>,
        alive: impl Fn() -> bool + Send + 'static,
    ) -> io::Result<Self> {
        let (output, events) = mpsc::channel();
        let (commands, input) = mpsc::channel();
        let cancel = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&cancel);
        let worker = thread::Builder::new()
            .name("skydive-picture".into())
            .spawn(move || {
                let active = || alive() && !stopped.load(Ordering::Acquire) && local_desktop();
                let unavailable = || io::Error::other("Picture annotation unavailable");
                if !active() {
                    return Err(unavailable());
                }
                let vault = Vault::open(config.workspace.clone()).ok();
                let recent = vault.as_ref().map_or(Ok(None), Vault::recent);
                let history_unavailable = recent.is_err();
                let mut recent = recent.ok().flatten();
                let planner = vault.as_ref().and_then(|_| {
                    Planner::start(&mut config.command("--skydive-picture-worker")).ok()
                });
                let routes = planner
                    .as_ref()
                    .and_then(|planner| planner.routes(active).ok())
                    .unwrap_or_default();
                if !active() {
                    return Err(unavailable());
                }
                output
                    .send(Event::Ready {
                        routes: routes.clone(),
                        question: recent.as_ref().map(|record| record.question.clone()),
                        history_unavailable,
                    })
                    .map_err(io::Error::other)?;
                let (route, question, allow_ink) = loop {
                    match await_command(&input, active).ok_or_else(unavailable)? {
                        CommandInput::Forget => {
                            vault.as_ref().ok_or_else(unavailable)?.forget()?;
                            recent = None;
                            output.send(Event::Forgotten).map_err(io::Error::other)?;
                        }
                        CommandInput::Inspect {
                            route_index,
                            question,
                            allow_ink,
                        } => {
                            break (
                                routes.get(route_index).ok_or_else(unavailable)?,
                                question,
                                allow_ink,
                            );
                        }
                        CommandInput::Verified => return Err(unavailable()),
                    }
                };
                let vault = vault.ok_or_else(unavailable)?;
                let planner = planner.ok_or_else(unavailable)?;
                let task = vault.begin(&question, recent.as_ref())?;
                let proposal = planner.inspect(&picture, route, &question, allow_ink, active);
                let outcome = match proposal {
                    Ok(proposal) => {
                        let posted = output.send(Event::Proposed(proposal)).is_ok();
                        if posted
                            && matches!(await_command(&input, active), Some(CommandInput::Verified))
                        {
                            Outcome::Completed
                        } else {
                            Outcome::Interrupted
                        }
                    }
                    Err(_) if !active() => Outcome::Interrupted,
                    Err(_) => Outcome::Failed,
                };
                vault.finish(&task, outcome)?;
                (outcome == Outcome::Completed)
                    .then_some(())
                    .ok_or_else(unavailable)
            })?;
        Ok(Self {
            cancel,
            events,
            commands,
            worker: Some(worker),
        })
    }

    fn send(&self, action: CommandInput) -> Result<()> {
        self.commands
            .send(action)
            .map_err(|_| Error::from_hresult(E_FAIL))
    }

    fn finished(&mut self) -> Result<bool> {
        if self.worker.as_ref().is_some_and(JoinHandle::is_finished) {
            let worker = self.worker.take().expect("checked picture worker");
            return worker
                .join()
                .ok()
                .and_then(io::Result::ok)
                .map(|()| true)
                .ok_or_else(|| Error::from_hresult(E_FAIL));
        }
        Ok(false)
    }
}

fn await_command(
    input: &Receiver<CommandInput>,
    active: impl Fn() -> bool,
) -> Option<CommandInput> {
    while active() {
        match input.recv_timeout(Duration::from_millis(40)) {
            Ok(command) if active() => return Some(command),
            Err(RecvTimeoutError::Timeout) => {}
            _ => break,
        }
    }
    None
}

impl Drop for Query {
    fn drop(&mut self) {
        // The worker owns the vault and pipe. Cancellation never waits for disk I/O on the UI thread.
        self.cancel.store(true, Ordering::Release);
    }
}

struct View {
    picture: Arc<Picture>,
    source: Rect,
    footer: i32,
    controls: RefCell<Vec<Rect>>,
    action: Cell<Option<usize>>,
}

enum ControlCheck {
    Scan(Scan),
    Verify { capture: OneShot, frames: Vec<Rect> },
}

struct Dialog {
    window: HWND,
    question: HWND,
    restored_question: Option<String>,
    route_picker: HWND,
    allow_ink: HWND,
    send: HWND,
    forget: HWND,
    inspect: HWND,
    control_check: Option<ControlCheck>,
    routes: Vec<Route>,
    status: HWND,
    view: Box<View>,
}

struct ModelReview<'a> {
    routes: Vec<Route>,
    question: Option<&'a str>,
    history_unavailable: bool,
}

impl Dialog {
    unsafe fn show(
        instance: HINSTANCE,
        work: Rect,
        picture: Arc<Picture>,
        model: Option<ModelReview<'_>>,
        source: Rect,
        active: impl FnOnce() -> bool,
    ) -> Result<Self> {
        let model_enabled = model.is_some();
        let ModelReview {
            routes,
            question,
            history_unavailable,
        } = model.unwrap_or(ModelReview {
            routes: Vec::new(),
            question: None,
            history_unavailable: false,
        });
        let footer = if model_enabled {
            REVIEW_FOOTER
        } else {
            LOCAL_REVIEW_FOOTER
        };
        let width = work.width.min(880);
        let height = work.height.min(680);
        if width < 420 || height < 300 {
            return Err(Error::from_hresult(E_FAIL));
        }
        let window = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_LAYERED,
            CLASS,
            w!("Skydive picture review"),
            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU,
            work.x + (work.width - width) / 2,
            work.y + (work.height - height) / 2,
            width,
            height,
            None,
            None,
            Some(instance),
            None,
        )?;
        let mut dialog = Self {
            window,
            question: HWND::default(),
            restored_question: question.map(str::to_owned),
            route_picker: HWND::default(),
            allow_ink: HWND::default(),
            send: HWND::default(),
            forget: HWND::default(),
            inspect: HWND::default(),
            control_check: None,
            routes,
            status: HWND::default(),
            view: Box::new(View {
                picture,
                source,
                footer,
                controls: RefCell::new(Vec::new()),
                action: Cell::new(None),
            }),
        };
        SetLayeredWindowAttributes(window, COLORREF(0), 255, LWA_ALPHA)?;
        if !capture_excluded(window) {
            return Err(Error::from_hresult(E_FAIL));
        }
        let mut client = RECT::default();
        GetClientRect(window, &mut client)?;
        let width = client.right;
        let y = client.bottom - footer;
        dialog.status = child(
            window,
            0,
            w!("STATIC"),
            if !model_enabled {
                w!("Local review. Inspect controls to outline them on this picture.")
            } else if history_unavailable {
                w!("The saved question could not be opened. You can forget picture tasks.")
            } else if dialog.routes.is_empty() {
                w!("Local review. Sending requires a configured vision model and local task storage.")
            } else {
                w!("Review the picture and the model destination before sending.")
            },
            12,
            y,
            width - 24,
            20,
        )?;
        if model_enabled {
            child(window, 0, w!("STATIC"), w!("Model"), 12, y + 25, 64, 20)?;
            child(window, 0, w!("STATIC"), w!("Question"), 12, y + 55, 64, 20)?;
            let dropdown = WINDOW_STYLE(CBS_DROPDOWNLIST as u32 | CBS_HASSTRINGS as u32);
            dialog.route_picker = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("COMBOBOX"),
                w!("Model destination"),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_VSCROLL | dropdown,
                80,
                y + 22,
                width - 92,
                180,
                Some(window),
                None,
                Some(instance),
                None,
            )?;
            for (index, route) in dialog.routes.iter().enumerate() {
                let title = wide(&format!("{} — {}", route.model, route.endpoint));
                let inserted = SendMessageW(
                    dialog.route_picker,
                    CB_ADDSTRING,
                    None,
                    Some(LPARAM(title.as_ptr() as isize)),
                );
                if inserted.0 != index as isize {
                    return Err(Error::new(
                        E_FAIL,
                        "The destination list could not be displayed",
                    ));
                }
            }
            SendMessageW(dialog.route_picker, CB_SETCURSEL, Some(WPARAM(0)), None);
            dialog.question = CreateWindowExW(
                WS_EX_CLIENTEDGE,
                w!("EDIT"),
                w!(""),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(ES_AUTOHSCROLL as u32),
                80,
                y + 52,
                width - 92,
                25,
                Some(window),
                None,
                Some(instance),
                None,
            )?;
            SendMessageW(dialog.question, EM_SETLIMITTEXT, Some(WPARAM(1000)), None);
            if let Some(remembered) = question {
                let remembered = wide(remembered);
                SetWindowTextW(dialog.question, PCWSTR(remembered.as_ptr()))?;
            }
            dialog.allow_ink = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("BUTTON"),
                w!("Allow desktop annotations"),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(BS_AUTOCHECKBOX as u32),
                12,
                y + 82,
                width - 24,
                24,
                Some(window),
                None,
                Some(instance),
                None,
            )?;
            let font = GetStockObject(DEFAULT_GUI_FONT);
            SendMessageW(
                dialog.allow_ink,
                WM_SETFONT,
                Some(WPARAM(font.0 as usize)),
                Some(LPARAM(1)),
            );
            dialog.forget = child(
                window,
                FORGET,
                w!("BUTTON"),
                w!("Forget picture tasks"),
                12,
                y + 112,
                146,
                27,
            )?;
            if question.is_none() && !history_unavailable {
                let _ = EnableWindow(dialog.forget, false);
            }
            dialog.send = child(
                window,
                SEND,
                w!("BUTTON"),
                w!("Send picture"),
                width - 230,
                y + 148,
                114,
                27,
            )?;
            if dialog.routes.is_empty() {
                let _ = EnableWindow(dialog.send, false);
            }
        }
        dialog.inspect = child(
            window,
            CONTROLS,
            w!("BUTTON"),
            w!("Inspect controls"),
            if model_enabled { 166 } else { 12 },
            y + if model_enabled { 112 } else { 34 },
            135,
            27,
        )?;
        child(
            window,
            CANCEL,
            w!("BUTTON"),
            if model_enabled {
                w!("Cancel")
            } else {
                w!("Close")
            },
            width - 106,
            y + if model_enabled { 148 } else { 34 },
            94,
            27,
        )?;
        let view = &*dialog.view as *const View as isize;
        SetWindowLongPtrW(window, GWLP_USERDATA, view);
        if GetWindowLongPtrW(window, GWLP_USERDATA) != view {
            return Err(Error::from_win32());
        }
        if !active() {
            return Err(Error::from_hresult(E_ABORT));
        }
        let _ = ShowWindow(window, SW_SHOW);
        let _ = SetForegroundWindow(window);
        Ok(dialog)
    }

    fn command(&self, action: usize, workspace_label: &str) -> Option<CommandInput> {
        unsafe {
            if action == FORGET {
                let message = wide(&format!(
                    "Delete saved picture tasks for this workspace?\n\n{workspace_label}"
                ));
                if MessageBoxW(
                    Some(self.window),
                    PCWSTR(message.as_ptr()),
                    w!("Forget picture tasks"),
                    MB_YESNO | MB_DEFBUTTON2,
                ) != IDYES
                {
                    return None;
                }
                let _ = EnableWindow(self.send, false);
                let _ = EnableWindow(self.forget, false);
                self.view.action.set(None);
                return Some(CommandInput::Forget);
            }
            let question = self.question_text()?;
            let index = SendMessageW(self.route_picker, CB_GETCURSEL, None, None).0 as usize;
            if index >= self.routes.len() || question.trim().is_empty() {
                let _ = SetWindowTextW(
                    self.status,
                    w!("Choose a model and type a question before sending."),
                );
                return None;
            }
            let route = &self.routes[index];
            let allow_ink =
                SendMessageW(self.allow_ink, BM_GETCHECK, None, None).0 == BST_CHECKED.0 as isize;
            let annotation_scope = if allow_ink {
                "\n\nDesktop annotations are enabled for this request."
            } else {
                ""
            };
            let consent = wide(&format!(
                "Share the reviewed window picture and question with {}?\n\n{}{annotation_scope}",
                route.model, route.endpoint,
            ));
            (MessageBoxW(
                Some(self.window),
                PCWSTR(consent.as_ptr()),
                w!("Confirm picture destination"),
                MB_YESNO | MB_DEFBUTTON2,
            ) == IDYES)
                .then_some(CommandInput::Inspect {
                    route_index: index,
                    question: question.trim().to_owned(),
                    allow_ink,
                })
        }
    }

    unsafe fn inspect_controls(
        &mut self,
        binding: &BoundWindow,
        selection: &Selection,
        active: impl Fn() -> bool + Send + 'static,
    ) {
        if self.control_check.is_some() {
            return;
        }
        self.view.controls.borrow_mut().clear();
        let _ = InvalidateRect(Some(self.window), None, false);
        let closed = Arc::clone(&selection.closed);
        let binding = *binding;
        let dialog = self.window.0 as usize;
        let Some(scan) = Scan::start(
            binding.window().hwnd,
            binding.window().pid,
            binding.bounds,
            move || {
                active()
                    && !closed.load(Ordering::Acquire)
                    && unsafe { IsWindowVisible(HWND(dialog as *mut _)).as_bool() }
                    && binding.matches_geometry()
            },
        ) else {
            self.finish_controls(None);
            return;
        };
        let _ = EnableWindow(self.inspect, false);
        let _ = SetWindowTextW(self.status, w!("Checking controls locally…"));
        self.control_check = Some(ControlCheck::Scan(scan));
    }

    unsafe fn poll_controls(
        &mut self,
        binding: &BoundWindow,
        selection: &Selection,
        active: &impl Fn() -> bool,
    ) {
        let Some(check) = self.control_check.take() else {
            return;
        };
        let current = || {
            active()
                && !selection.closed.load(Ordering::Acquire)
                && IsWindowVisible(self.window).as_bool()
                && binding.is_current()
        };
        self.control_check = Some(match check {
            ControlCheck::Scan(scan) => match scan.poll() {
                picture_controls::Status::Pending => ControlCheck::Scan(scan),
                picture_controls::Status::Ready(frames) if current() => {
                    match OneShot::start_picture(selection.item()) {
                        Ok(capture) => ControlCheck::Verify { capture, frames },
                        Err(_) => return self.finish_controls(None),
                    }
                }
                _ => return self.finish_controls(None),
            },
            ControlCheck::Verify {
                mut capture,
                frames,
            } => match read_picture(self.view.source, &mut capture) {
                Ok(None) => ControlCheck::Verify { capture, frames },
                Ok(Some(picture)) if picture == *self.view.picture && current() => {
                    return self.finish_controls(Some(frames));
                }
                _ => return self.finish_controls(None),
            },
        });
    }

    unsafe fn finish_controls(&self, controls: Option<Vec<Rect>>) {
        let status = match controls.as_deref() {
            Some([]) => w!("No controls could be outlined on this picture."),
            Some(_) => w!("Visible controls are outlined on this local picture."),
            None => w!("Controls could not be verified. You can still use the picture."),
        };
        *self.view.controls.borrow_mut() = controls.unwrap_or_default();
        let _ = SetWindowTextW(self.status, status);
        let _ = EnableWindow(self.inspect, true);
        let _ = InvalidateRect(Some(self.window), None, false);
    }

    unsafe fn question_text(&self) -> Option<String> {
        let mut words = [0u16; 1001];
        let length = GetWindowTextW(self.question, &mut words).max(0) as usize;
        String::from_utf16(&words[..length]).ok()
    }

    unsafe fn forgotten(&mut self) {
        if self
            .restored_question
            .take()
            .is_some_and(|restored| self.question_text().as_deref() == Some(restored.as_str()))
        {
            let _ = SetWindowTextW(self.question, w!(""));
        }
        let _ = SetWindowTextW(
            self.status,
            w!("Saved picture tasks for this workspace were deleted."),
        );
        let _ = EnableWindow(self.send, !self.routes.is_empty());
    }
}

impl Drop for Dialog {
    fn drop(&mut self) {
        unsafe {
            SetWindowLongPtrW(self.window, GWLP_USERDATA, 0);
            let _ = ShowWindow(self.window, SW_HIDE);
            let _ = DestroyWindow(self.window);
        }
    }
}

struct AnswerDialog(HWND);

impl AnswerDialog {
    unsafe fn show(
        instance: HINSTANCE,
        work: Rect,
        dpi: u32,
        answer: &str,
        active: impl Fn() -> bool,
    ) -> Result<Self> {
        let width = work.width.min(scale(520, dpi));
        let height = work.height.min(scale(260, dpi));
        let dialog = Self(CreateWindowExW(
            WS_EX_APPWINDOW | WS_EX_LAYERED,
            CLASS,
            w!("Skydive answer · Reviewed picture"),
            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU,
            work.x + (work.width - width) / 2,
            work.y + (work.height - height) / 2,
            width,
            height,
            None,
            None,
            Some(instance),
            None,
        )?);
        let window = dialog.0;
        SetLayeredWindowAttributes(window, COLORREF(0), 255, LWA_ALPHA)?;
        if !capture_excluded(window) {
            return Err(Error::from_hresult(E_FAIL));
        }
        let mut client = RECT::default();
        GetClientRect(window, &mut client)?;
        let margin = scale(12, dpi);
        let button_width = scale(84, dpi);
        let button_height = scale(27, dpi);
        let button_top = client.bottom - margin - button_height;
        let answer = wide(&answer.replace('\n', "\r\n"));
        let text = CreateWindowExW(
            WS_EX_CLIENTEDGE,
            w!("EDIT"),
            PCWSTR(answer.as_ptr()),
            WS_CHILD
                | WS_VISIBLE
                | WS_TABSTOP
                | WS_VSCROLL
                | WINDOW_STYLE((ES_MULTILINE | ES_READONLY | ES_AUTOVSCROLL) as u32),
            margin,
            margin,
            client.right - 2 * margin,
            button_top - 2 * margin,
            Some(window),
            None,
            Some(instance),
            None,
        )?;
        let font = GetStockObject(DEFAULT_GUI_FONT);
        SendMessageW(
            text,
            WM_SETFONT,
            Some(WPARAM(font.0 as usize)),
            Some(LPARAM(1)),
        );
        child(
            window,
            CANCEL,
            w!("BUTTON"),
            w!("Close"),
            client.right - margin - button_width,
            button_top,
            button_width,
            button_height,
        )?;
        if !active() {
            return Err(Error::from_hresult(E_ABORT));
        }
        let _ = ShowWindow(window, SW_SHOWNA);
        Ok(dialog)
    }
}

impl Drop for AnswerDialog {
    fn drop(&mut self) {
        unsafe {
            let _ = ShowWindow(self.0, SW_HIDE);
            let _ = DestroyWindow(self.0);
        }
    }
}

pub(crate) unsafe extern "system" fn review_proc(
    window: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let view = GetWindowLongPtrW(window, GWLP_USERDATA) as *const View;
    if msg == WM_CLOSE || (msg == WM_COMMAND && wparam.0 == CANCEL) {
        let _ = ShowWindow(window, SW_HIDE);
        return LRESULT(0);
    }
    if msg == WM_COMMAND && matches!(wparam.0, SEND | FORGET | CONTROLS) {
        if let Some(view) = view.as_ref() {
            view.action.set(Some(wparam.0));
        }
        return LRESULT(0);
    }
    if msg == WM_PAINT {
        let mut paint = PAINTSTRUCT::default();
        let dc = BeginPaint(window, &mut paint);
        if let Some(view) = view.as_ref() {
            let mut client = RECT::default();
            if GetClientRect(window, &mut client).is_ok() {
                let width = i32::from(view.picture.width);
                let height = i32::from(view.picture.height);
                let available = Rect {
                    x: 12,
                    y: 6,
                    width: client.right - 24,
                    height: client.bottom - view.footer - 12,
                };
                let target = fit(
                    Size {
                        width: width as usize,
                        height: height as usize,
                    },
                    available,
                );
                let bitmap = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: width,
                        biHeight: -height,
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                StretchDIBits(
                    dc,
                    target.x,
                    target.y,
                    target.width,
                    target.height,
                    0,
                    0,
                    width,
                    height,
                    Some(view.picture.bytes.as_ptr().cast()),
                    &bitmap,
                    DIB_RGB_COLORS,
                    SRCCOPY,
                );
                let frames = view.controls.borrow();
                if !frames.is_empty() {
                    let brush = CreateSolidBrush(COLORREF(0x00ff_7b13));
                    if !brush.is_invalid() {
                        for frame in frames.iter() {
                            if let Some(outline) =
                                picture_controls::preview_rect(*frame, view.source, target)
                            {
                                let rect = RECT {
                                    left: outline.x,
                                    top: outline.y,
                                    right: outline.right(),
                                    bottom: outline.bottom(),
                                };
                                let _ = FrameRect(dc, &rect, brush);
                            }
                        }
                        let _ = DeleteObject(brush.into());
                    }
                }
            }
        }
        let _ = EndPaint(window, &paint);
        return LRESULT(0);
    }
    DefWindowProcW(window, msg, wparam, lparam)
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::{
        System::LibraryLoader::GetModuleHandleW, UI::Input::KeyboardAndMouse::IsWindowEnabled,
    };

    #[test]
    #[ignore = "requires a Windows desktop with DWM composition"]
    fn picture_review_initializes_capture_affinity_before_showing() {
        unsafe {
            let instance = HINSTANCE(GetModuleHandleW(None).unwrap().0);
            assert_ne!(
                RegisterClassW(&WNDCLASSW {
                    lpfnWndProc: Some(review_proc),
                    hInstance: instance,
                    lpszClassName: CLASS,
                    ..Default::default()
                }),
                0,
            );
            let work = Rect {
                x: 0,
                y: 0,
                width: 800,
                height: 600,
            };
            let picture = Arc::new(Picture {
                width: 48,
                height: 48,
                bytes: vec![0; 48 * 48 * 4],
            });
            let mut review = Dialog::show(
                instance,
                work,
                Arc::clone(&picture),
                Some(ModelReview {
                    routes: vec![],
                    question: Some("saved question"),
                    history_unavailable: false,
                }),
                work,
                || true,
            )
            .unwrap();
            assert!(IsWindowEnabled(review.inspect).as_bool());
            assert!(!IsWindowEnabled(review.send).as_bool());
            let mut affinity = 0;
            GetWindowDisplayAffinity(review.window, &mut affinity).unwrap();
            assert_eq!(affinity, WDA_EXCLUDEFROMCAPTURE.0);
            SetWindowTextW(review.question, w!("unsent draft")).unwrap();
            review.forgotten();
            assert_eq!(review.question_text().as_deref(), Some("unsent draft"));
            drop(review);

            let local =
                Dialog::show(instance, work, Arc::clone(&picture), None, work, || true).unwrap();
            assert!(IsWindowEnabled(local.inspect).as_bool());
            assert!(GetDlgItem(Some(local.window), SEND as i32).is_err());
            assert!(GetDlgItem(Some(local.window), FORGET as i32).is_err());
            assert!(local.question.0.is_null() && local.route_picker.0.is_null());
            assert!(local.allow_ink.0.is_null());
            GetWindowDisplayAffinity(local.window, &mut affinity).unwrap();
            assert_eq!(affinity, WDA_EXCLUDEFROMCAPTURE.0);
            SendMessageW(local.window, WM_COMMAND, Some(WPARAM(CONTROLS)), None);
            assert_eq!(local.view.action.take(), Some(CONTROLS));
            SendMessageW(local.window, WM_COMMAND, Some(WPARAM(CANCEL)), None);
            assert!(!IsWindowVisible(local.window).as_bool());
            drop(local);
            assert!(Dialog::show(instance, work, picture, None, work, || false).is_err());

            let answer =
                AnswerDialog::show(instance, work, 96, "测试答案\n<sample>", || true).unwrap();
            assert!(IsWindowVisible(answer.0).as_bool());
            assert_ne!(GetForegroundWindow(), answer.0);
            GetWindowDisplayAffinity(answer.0, &mut affinity).unwrap();
            assert_eq!(affinity, WDA_EXCLUDEFROMCAPTURE.0);
            let edit = FindWindowExW(Some(answer.0), None, w!("EDIT"), PCWSTR::null()).unwrap();
            assert_ne!(GetWindowLongPtrW(edit, GWL_STYLE) & ES_READONLY as isize, 0);
            let mut text = [0; 64];
            let length = GetWindowTextW(edit, &mut text) as usize;
            assert_eq!(
                String::from_utf16_lossy(&text[..length]),
                "测试答案\r\n<sample>"
            );
            let handle = answer.0;
            drop(answer);
            assert!(!IsWindow(Some(handle)).as_bool());
        }
    }
}
