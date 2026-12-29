use crate::capture::{
    self, has_capture_exclusion, local_desktop, CaptureExclusion, InkCaptureRegistration, OneShot,
    Selection,
};
pub(crate) use crate::geometry::scale;
use crate::geometry::{
    Dock, HorizontalDrag, PanelLayout, Placement, PositionInbox, Rect, TargetStability,
};
use crate::h264;
use crate::ink::InkRenderer;
use crate::live_audio::MicStatus;
use crate::live_finish::LiveError;
use crate::live_window;
use crate::microphone;
use crate::picture_model::{Drawing, Surface};
use crate::picture_window::{self, BoundWindow, Mark, Progress};
use crate::screens;
use std::io::{BufRead, BufReader};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use windows::{
    core::{w, Error, Interface, Result, PCWSTR},
    Graphics::Capture::{GraphicsCaptureItem, GraphicsCapturePicker, GraphicsCaptureSession},
    Media::Capture::{MediaCapture, MediaCaptureInitializationSettings, StreamingCaptureMode},
    Win32::{
        Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::{
            Dwm::{DwmFlush, DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS},
            Gdi::*,
        },
        Storage::FileSystem::{GetFileType, FILE_TYPE_PIPE},
        System::{
            Console::{GetStdHandle, STD_INPUT_HANDLE},
            LibraryLoader::GetModuleHandleW,
            RemoteDesktop::{
                WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
                NOTIFY_FOR_THIS_SESSION,
            },
            WinRT::{RoInitialize, RoUninitialize, RO_INIT_SINGLETHREADED},
        },
        UI::{
            HiDpi::{
                GetDpiForMonitor, SetProcessDpiAwarenessContext,
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, MDT_EFFECTIVE_DPI,
            },
            Input::KeyboardAndMouse::{
                EnableWindow, GetAsyncKeyState, GetCapture, ReleaseCapture, SetCapture, VK_LBUTTON,
                VK_RBUTTON,
            },
            Shell::{IInitializeWithWindow, ShellExecuteW},
            WindowsAndMessaging::*,
        },
    },
};
use windows_future::{AsyncStatus, IAsyncAction, IAsyncOperation};

const PREVIEW: PCWSTR = w!("QwenSkydivePreview");
const INK: PCWSTR = w!("QwenSkydivePreviewInk");
const INK_REVIEW: PCWSTR = w!("QwenSkydiveLiveInkReview");
const COMMAND: u32 = WM_APP + 1;
const SESSION_CHANGED: u32 = WM_APP + 2;
const DISPLAY_CHANGED: u32 = WM_APP + 3;
const DRAG_CAPTURE_LOST: u32 = WM_APP + 4;
const PICK: usize = 1;
const MIC: usize = 2;
const SETTINGS: usize = 3;
const CONTINUE: usize = 4;
const LEFT: usize = 5;
const CENTER: usize = 6;
const RIGHT: usize = 7;
const DRAW: usize = 8;
const CLEAR: usize = 9;
const CLOSE: usize = 10;
const SAMPLE: usize = 11;
const SOURCE: usize = 12;
const H264_TEST: usize = 13;
const SCREENS: usize = 14;
const PICTURE: usize = 15;
const LIVE: usize = 16;
const LIVE_MIC_ON: usize = 17;
const LIVE_MIC_OFF: usize = 18;
const LIVE_SCREENS: usize = 19;
const LIVE_INK: usize = 20;
const LIVE_PAUSE: usize = 21;
const CAPTURE_CLEANUP_FAILED: &str =
    "Close Skydive before capturing again   •   Cleanup could not be confirmed";
const LIVE_RESUME: usize = 22;
const LIVE_STOP: usize = 23;
const LIVE_MUTE_VOICE: usize = 24;
const LIVE_WINDOW: usize = 25;
const LIVE_PICTURE: usize = 26;
const CANVAS_LIMIT: usize = 32;
const PANEL_IDLE: PCWSTR = w!("Skydive Preview   •   No upload   •   Mic off");
const KEY_COLOR: COLORREF = COLORREF(0x00ff_00ff);

pub(crate) fn run() -> Result<()> {
    unsafe {
        if GetFileType(GetStdHandle(STD_INPUT_HANDLE)?) != FILE_TYPE_PIPE {
            return Ok(());
        }
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)?;
        RoInitialize(RO_INIT_SINGLETHREADED)?;
        let result = run_ui();
        RoUninitialize();
        result
    }
}

unsafe fn run_ui() -> Result<()> {
    let instance = HINSTANCE(GetModuleHandleW(None)?.0);
    register(instance, PREVIEW, Some(wndproc))?;
    register(instance, INK, Some(ink_wndproc))?;
    register(instance, INK_REVIEW, Some(review_ink_proc))?;
    register(instance, screens::REVIEW_CLASS, Some(screens::review_proc))?;
    register(
        instance,
        picture_window::CLASS,
        Some(picture_window::review_proc),
    )?;
    let parent = listen_to_parent();
    let mut app = Preview::new(instance, Arc::clone(&parent))?;
    app.show();
    let mut message = MSG::default();
    loop {
        let status = GetMessageW(&mut message, None, 0, 0).0;
        if status < 0 {
            return Err(Error::from_win32());
        }
        if status == 0 || parent.closed.load(Ordering::Acquire) {
            break;
        }
        if parent.show.swap(false, Ordering::AcqRel) {
            app.show();
        }
        if let Some(position) = parent.take_position() {
            app.position_from_parent(position);
        }
        let handled = app.handle(&message);
        parent.allow_positions(app.can_position());
        if handled {
            continue;
        }
        if app
            .picture
            .as_ref()
            .and_then(picture_window::Task::dialog)
            .is_some_and(|dialog| IsDialogMessageW(dialog, &message).as_bool())
        {
            continue;
        }
        if app.running || !IsDialogMessageW(app.setup, &message).as_bool() {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
    Ok(())
}

#[derive(Default)]
struct ParentPipe {
    show: AtomicBool,
    closed: AtomicBool,
    positions: Mutex<PositionInbox>,
}

impl ParentPipe {
    fn allow_positions(&self, allowed: bool) {
        if let Ok(mut positions) = self.positions.lock() {
            positions.allow(allowed);
        }
    }

    fn take_position(&self) -> Option<Dock> {
        self.positions.lock().ok()?.take()
    }
}

fn listen_to_parent() -> Arc<ParentPipe> {
    let state = Arc::new(ParentPipe::default());
    let parent = Arc::clone(&state);
    std::thread::spawn(move || {
        let mut reader = BufReader::new(std::io::stdin().lock());
        let mut command = [0; b"dock-center".len()];
        let (mut count, mut invalid) = (0, false);
        while let Ok(buf) = reader.fill_buf() {
            if buf.is_empty() {
                break;
            }
            for byte in buf {
                if *byte == b'\n' {
                    if !invalid {
                        let line = &command[..count];
                        if line == b"show" {
                            parent.show.store(true, Ordering::Release);
                        } else if let Some(position) = Dock::control_command(line) {
                            if let Ok(mut positions) = parent.positions.lock() {
                                positions.offer(position);
                            }
                        }
                    }
                    (count, invalid) = (0, false);
                } else if count < command.len() {
                    command[count] = *byte;
                    count += 1;
                } else {
                    invalid = true;
                }
            }
            let consumed = buf.len();
            reader.consume(consumed);
        }
        parent.closed.store(true, Ordering::Release);
    });
    state
}

#[derive(Clone, Copy)]
enum LiveSourceMode {
    Picker,
    Displays,
    Window,
}

struct Preview {
    instance: HINSTANCE,
    parent: Arc<ParentPipe>,
    setup: HWND,
    setup_status: HWND,
    setup_buttons: [HWND; 4],
    panel: HWND,
    panel_status: HWND,
    panel_buttons: [HWND; 14],
    picture_button: HWND,
    draw_button: HWND,
    live_mic_button: HWND,
    live_ink_button: HWND,
    live_mute_voice_button: HWND,
    selection: Option<Selection>,
    sample: Option<OneShot>,
    h264: Option<h264::Run>,
    screens: Option<screens::Run>,
    review: Option<screens::Review>,
    picture_config: Option<picture_window::WorkerConfig>,
    picture: Option<picture_window::Task>,
    live_config: Option<picture_window::WorkerConfig>,
    live: Option<live_window::Task>,
    live_mode: Option<LiveSourceMode>,
    paused_live: Option<LiveSourceMode>,
    picture_after_live: Option<(BoundWindow, Selection)>,
    live_teardown_failed: bool,
    live_text: Option<String>,
    live_mic_status: Option<MicStatus>,
    cancel_target: Option<(usize, String)>,
    next_cancel_command: usize,
    cancelling_response: Option<String>,
    live_displays_enabled: bool,
    live_ink_enabled: bool,
    live_ink_review: Option<InkReview>,
    live_window_ink: WindowInkHost,
    voice_enabled: bool,
    playback_enabled: bool,
    microphone_endpoint: Option<String>,
    model_ink: Vec<PlacedInk>,
    picker: Option<(GraphicsCapturePicker, IAsyncOperation<GraphicsCaptureItem>)>,
    microphone: Option<(MediaCapture, IAsyncAction)>,
    mic_status: &'static str,
    running: bool,
    locked: bool,
    dock: Dock,
    drag: Option<(HorizontalDrag, u32)>,
    target: TargetStability<Target>,
    frame: Option<Rect>,
    panel_dpi: u32,
    local_ink: Option<LocalInk>,
}

impl Preview {
    unsafe fn new(instance: HINSTANCE, parent: Arc<ParentPipe>) -> Result<Self> {
        let setup = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOOLWINDOW,
            PREVIEW,
            w!("Skydive Preview"),
            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            540,
            228,
            None,
            None,
            Some(instance),
            None,
        )?;
        SetLayeredWindowAttributes(setup, COLORREF(0), 255, LWA_ALPHA)?;
        let setup_status = child(setup, 0, w!("STATIC"), w!(""), 16, 14, 480, 66)?;
        let setup_buttons = [
            child(
                setup,
                PICK,
                w!("BUTTON"),
                w!("Choose Screen…"),
                16,
                88,
                150,
                28,
            )?,
            child(
                setup,
                MIC,
                w!("BUTTON"),
                w!("Check Microphone"),
                178,
                88,
                150,
                28,
            )?,
            child(
                setup,
                SETTINGS,
                w!("BUTTON"),
                w!("Microphone Settings"),
                340,
                88,
                150,
                28,
            )?,
            child(
                setup,
                CONTINUE,
                w!("BUTTON"),
                w!("Open Local Preview"),
                16,
                128,
                172,
                30,
            )?,
        ];
        let panel = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            PREVIEW,
            w!("Skydive Preview"),
            WS_POPUP | WS_BORDER,
            0,
            0,
            0,
            0,
            None,
            None,
            Some(instance),
            None,
        )?;
        SetLayeredWindowAttributes(panel, COLORREF(0), 255, LWA_ALPHA)?;
        let panel_status = child(panel, 0, w!("STATIC"), PANEL_IDLE, 0, 0, 0, 0)?;
        let picture_config = picture_window::WorkerConfig::load("QWEN_SKYDIVE_PICTURE_ENABLED");
        let picture_button = child(
            panel,
            PICTURE,
            w!("BUTTON"),
            picture_label(picture_config.is_some()),
            0,
            0,
            0,
            0,
        )?;
        let live_config = picture_window::WorkerConfig::load("QWEN_SKYDIVE_REALTIME_ENABLED");
        let direct_live = live_config.is_some() && !crate::room_peer::Config::selected();
        let live_button = child(panel, LIVE, w!("BUTTON"), w!("Live"), 0, 0, 0, 0)?;
        let live_window = child(
            panel,
            LIVE_WINDOW,
            w!("BUTTON"),
            w!("Live window"),
            0,
            0,
            0,
            0,
        )?;
        if live_config.is_none() {
            let _ = ShowWindow(live_button, SW_HIDE);
            let _ = ShowWindow(live_window, SW_HIDE);
        }
        let live_displays_enabled = live_config.is_some()
            && std::env::var("QWEN_SKYDIVE_REALTIME_DISPLAYS_ENABLED").as_deref() == Ok("1");
        let live_screens = child(
            panel,
            LIVE_SCREENS,
            w!("BUTTON"),
            w!("Live screens"),
            0,
            0,
            0,
            0,
        )?;
        if !live_displays_enabled {
            let _ = ShowWindow(live_screens, SW_HIDE);
        }
        let live_ink_enabled = live_config.is_some()
            && std::env::var("QWEN_SKYDIVE_REALTIME_INK_ENABLED").as_deref() == Ok("1")
            && (direct_live
                || std::env::var("QWEN_SKYDIVE_REALTIME_INK_LINES_ENABLED").as_deref() == Ok("1"));
        let live_ink_button = child(panel, LIVE_INK, w!("BUTTON"), w!("Review Ink"), 0, 0, 0, 0)?;
        let _ = EnableWindow(live_ink_button, false);
        let _ = ShowWindow(live_ink_button, SW_HIDE);
        let voice_enabled = live_config.is_some()
            && std::env::var("QWEN_SKYDIVE_REALTIME_VOICE_ENABLED").as_deref() == Ok("1");
        let playback_enabled = live_config.is_some()
            && std::env::var("QWEN_SKYDIVE_REALTIME_PLAYBACK_ENABLED").as_deref() == Ok("1");
        let live_mute_voice_button = child(
            panel,
            LIVE_MUTE_VOICE,
            w!("BUTTON"),
            w!("Mute voice"),
            0,
            0,
            0,
            0,
        )?;
        let _ = ShowWindow(live_mute_voice_button, SW_HIDE);
        if !voice_enabled {
            let _ = ShowWindow(setup_buttons[1], SW_HIDE);
            let _ = ShowWindow(setup_buttons[2], SW_HIDE);
        }
        if live_config.is_some() || picture_config.is_some() {
            let _ = SetWindowTextW(setup_buttons[3], w!("Continue"));
        }
        let live_mic_button = child(panel, LIVE_MIC_ON, w!("BUTTON"), w!("Mic on"), 0, 0, 0, 0)?;
        let _ = EnableWindow(live_mic_button, false);
        if !voice_enabled {
            let _ = ShowWindow(live_mic_button, SW_HIDE);
        }
        let draw_button = child(panel, DRAW, w!("BUTTON"), w!("Ink"), 0, 0, 0, 0)?;
        let panel_buttons = [
            child(panel, LEFT, w!("BUTTON"), w!("Left"), 0, 0, 0, 0)?,
            child(panel, CENTER, w!("BUTTON"), w!("Center"), 0, 0, 0, 0)?,
            child(panel, RIGHT, w!("BUTTON"), w!("Right"), 0, 0, 0, 0)?,
            child(panel, SAMPLE, w!("BUTTON"), w!("Sample"), 0, 0, 0, 0)?,
            child(panel, SCREENS, w!("BUTTON"), w!("Screens"), 0, 0, 0, 0)?,
            child(panel, H264_TEST, w!("BUTTON"), w!("H.264 test"), 0, 0, 0, 0)?,
            draw_button,
            child(panel, CLEAR, w!("BUTTON"), w!("Clear"), 0, 0, 0, 0)?,
            child(panel, SOURCE, w!("BUTTON"), w!("Source"), 0, 0, 0, 0)?,
            child(panel, CLOSE, w!("BUTTON"), w!("Close"), 0, 0, 0, 0)?,
            picture_button,
            live_button,
            live_window,
            live_screens,
        ];
        WTSRegisterSessionNotification(setup, NOTIFY_FOR_THIS_SESSION)?;
        if SetTimer(Some(setup), 1, 33, None) == 0 {
            return Err(Error::from_win32());
        }
        let app = Self {
            instance,
            parent,
            setup,
            setup_status,
            setup_buttons,
            panel,
            panel_status,
            panel_buttons,
            picture_button,
            draw_button,
            live_mic_button,
            live_ink_button,
            live_mute_voice_button,
            selection: None,
            sample: None,
            h264: None,
            screens: None,
            review: None,
            picture_config,
            picture: None,
            live_config,
            live: None,
            live_mode: None,
            paused_live: None,
            picture_after_live: None,
            live_teardown_failed: false,
            live_text: None,
            live_mic_status: None,
            cancel_target: None,
            next_cancel_command: 256,
            cancelling_response: None,
            live_displays_enabled,
            live_ink_enabled,
            live_ink_review: None,
            live_window_ink: WindowInkHost::default(),
            voice_enabled,
            playback_enabled,
            microphone_endpoint: None,
            model_ink: Vec::new(),
            picker: None,
            microphone: None,
            mic_status: "Microphone is optional.",
            running: false,
            locked: false,
            dock: Dock::Center,
            drag: None,
            target: TargetStability::default(),
            frame: None,
            panel_dpi: 0,
            local_ink: None,
        };
        app.update_setup();
        Ok(app)
    }

    unsafe fn show(&mut self) {
        if self.locked
            || self.sample.is_some()
            || self.h264.is_some()
            || self.screens.is_some()
            || self.review.is_some()
            || self.picture_in_progress()
            || self.live.is_some()
            || !local_desktop()
        {
            return;
        }
        if self.running {
            self.refresh();
        } else if self.picker.is_none() && self.microphone.is_none() {
            let _ = ShowWindow(self.setup, SW_SHOW);
            let _ = SetForegroundWindow(self.setup);
        }
    }

    unsafe fn handle(&mut self, msg: &MSG) -> bool {
        match msg.message {
            WM_TIMER if msg.hwnd == self.setup => self.tick(),
            COMMAND => self.command(msg.wParam.0),
            SESSION_CHANGED if msg.wParam.0 == WTS_SESSION_LOCK as usize => {
                self.locked = true;
                self.suspend();
            }
            SESSION_CHANGED if msg.wParam.0 == WTS_SESSION_UNLOCK as usize => {
                self.locked = false;
            }
            DISPLAY_CHANGED
                if self.running || self.selection.is_some() || self.picker.is_some() =>
            {
                self.suspend();
            }
            WM_LBUTTONDOWN if msg.hwnd == self.panel => {
                let stale_drag = self.drag.is_some();
                if stale_drag {
                    self.cancel_drag();
                    self.refresh();
                }
                let cursor = msg.pt;
                if stale_drag && GetAncestor(WindowFromPoint(cursor), GA_ROOT) != self.panel {
                    return true;
                }
                if let (Some(frame), Some((placement, dpi))) = (self.frame, self.placement()) {
                    if let Some(drag) = HorizontalDrag::new(placement, frame, cursor.x) {
                        SetCapture(self.panel);
                        if GetCapture() == self.panel {
                            self.drag = Some((drag, dpi));
                        }
                    }
                }
            }
            WM_MOUSEMOVE if msg.hwnd == self.panel && self.drag.is_some() => {
                self.refresh();
            }
            WM_LBUTTONUP if msg.hwnd == self.panel && self.drag.is_some() => {
                if let Some((drag, _)) = &self.drag {
                    if GetCapture() == self.panel {
                        self.dock = drag.snap(msg.pt.x, self.dock);
                    }
                }
                self.cancel_drag();
                self.refresh();
            }
            DRAG_CAPTURE_LOST
                if msg.hwnd == self.panel && self.drag.is_some() && GetCapture() != self.panel =>
            {
                self.cancel_drag();
                self.refresh();
            }
            WM_KEYDOWN if msg.hwnd == self.panel && msg.wParam.0 == 27 && self.drag.is_some() => {
                self.cancel_drag();
                self.refresh();
            }
            _ => return false,
        }
        true
    }

    unsafe fn command(&mut self, id: usize) {
        if self.locked || !local_desktop() {
            self.suspend();
            return;
        }
        if let Some(live) = self
            .live
            .as_ref()
            .filter(|_| !matches!(id, LEFT | CENTER | RIGHT))
        {
            if let Some((action, target)) = &self.cancel_target {
                if *action == id && self.cancelling_response.is_none() && self.live_text.is_some() {
                    self.live_window_ink.clear(None);
                    if !live.cancel_response(target.clone()) {
                        return;
                    }
                    self.cancelling_response = Some(target.clone());
                    self.live_text = Some(String::new());
                    if self.live_ink_review.as_mut().is_some_and(|review| {
                        !review.refresh(None, live.can_review_line_ink(), |_| {
                            live.can_review_line_ink()
                        })
                    }) {
                        self.live_ink_review = None;
                    }
                    if let Some(name) = live.window_name() {
                        self.panel_status(&format!(
                            "Mic off   •   Canceling response…   •   Live window ({name})"
                        ));
                    } else {
                        self.panel_status("Canceling response…");
                    }
                    let _ = EnableWindow(self.draw_button, false);
                    let _ = EnableWindow(self.live_mic_button, false);
                    let _ = EnableWindow(self.live_ink_button, false);
                    return;
                }
            }
            match id {
                LIVE_INK if self.cancelling_response.is_none() && self.live_text.is_some() => {
                    if self.live_window_ink.active.is_some() {
                        return;
                    }
                    let suggestion = live
                        .suggestion()
                        .filter(|next| self.live_window_ink.for_review(next));
                    let line = live.can_review_line_ink();
                    if line || suggestion.is_some() {
                        self.live_ink_review = None;
                        let initial = if line { None } else { suggestion };
                        match InkReview::show(
                            self.panel,
                            Arc::clone(&live.exclusion),
                            initial,
                            |displayed| {
                                if line && displayed.is_none() {
                                    live.can_review_line_ink()
                                } else {
                                    live.suggestion().as_ref() == displayed
                                }
                            },
                        ) {
                            Ok(review) => self.live_ink_review = Some(review),
                            Err(_) => self.panel_status("Ink review unavailable."),
                        }
                    }
                }
                LIVE_MIC_ON if self.cancelling_response.is_none() => live.set_microphone(true),
                LIVE_MIC_OFF => live.set_microphone(false),
                LIVE_MUTE_VOICE => live.mute_playback(),
                LIVE_PAUSE | LIVE_PICTURE if self.live_text.is_some() && !live.is_cancelled() => {
                    if id == LIVE_PICTURE {
                        if self.picture_config.is_none() || self.cancelling_response.is_some() {
                            return;
                        }
                        let Some(target) = self.target.current else {
                            return;
                        };
                        let Some(window) = target.window else {
                            return;
                        };
                        let Ok(Some(picture)) = BoundWindow::pin(window, target.monitor) else {
                            self.panel_status("This window is unavailable for a picture.");
                            return;
                        };
                        self.picture_after_live = Some(picture);
                    }
                    self.paused_live = self.live_mode;
                    self.live_window_ink.clear(None);
                    live.cancel();
                    self.live_ink_review = None;
                    self.panel_status("Pausing Live…");
                    if let Ok(button) = GetDlgItem(Some(self.panel), LIVE_STOP as i32) {
                        let _ = EnableWindow(button, false);
                    }
                    let _ = EnableWindow(self.picture_button, false);
                }
                LIVE_STOP if !live.is_cancelled() => {
                    self.paused_live = None;
                    self.live_window_ink.clear(None);
                    live.stop();
                    self.live_ink_review = None;
                    self.panel_status("Stopping Live…");
                }
                CLOSE => {
                    self.live_window_ink.clear(None);
                    if !live.is_cancelled() {
                        live.stop();
                    }
                    PostQuitMessage(0);
                }
                _ => {}
            }
            return;
        }
        if self.cleanup_failed() && starts_capture(id) {
            self.panel_status(CAPTURE_CLEANUP_FAILED);
            return;
        }
        if (self.sample.is_some()
            || self.h264.is_some()
            || self.screens.is_some()
            || self.review.is_some()
            || self.picture_in_progress())
            && id != SOURCE
            && id != CLOSE
        {
            return;
        }
        match id {
            PICK if !self.running && self.picker.is_none() && self.microphone.is_none() => {
                let pick = || -> Result<_> {
                    if !GraphicsCaptureSession::IsSupported()? {
                        return Err(Error::from_win32());
                    }
                    let picker = GraphicsCapturePicker::new()?;
                    picker
                        .cast::<IInitializeWithWindow>()?
                        .Initialize(self.setup)?;
                    let operation = picker.PickSingleItemAsync()?;
                    Ok((picker, operation))
                };
                self.selection = None;
                self.picker = pick().ok();
                self.update_setup();
                if self.picker.is_none() {
                    let _ = SetWindowTextW(
                        self.setup_status,
                        w!("Screen picker unavailable. Retry to continue."),
                    );
                }
            }
            MIC if self.voice_enabled
                && !self.running
                && self.selection.is_some()
                && self.microphone.is_none() =>
            {
                self.microphone_endpoint = None;
                let probe = || -> Result<_> {
                    let capture = MediaCapture::new()?;
                    let settings = MediaCaptureInitializationSettings::new()?;
                    settings.SetStreamingCaptureMode(StreamingCaptureMode::Audio)?;
                    let operation = capture.InitializeWithSettingsAsync(&settings)?;
                    Ok((capture, operation))
                };
                self.microphone = probe().ok();
                self.mic_status = if self.microphone.is_some() {
                    "Waiting for microphone permission…"
                } else {
                    "Microphone unavailable. Open Settings or continue without it."
                };
                self.update_setup();
            }
            SETTINGS if self.voice_enabled && !self.running && self.selection.is_some() => {
                ShellExecuteW(
                    Some(self.setup),
                    w!("open"),
                    w!("ms-settings:privacy-microphone"),
                    PCWSTR::null(),
                    PCWSTR::null(),
                    SW_SHOWNORMAL,
                );
            }
            CONTINUE if !self.running && self.selection.is_some() && self.microphone.is_none() => {
                self.running = true;
                self.dock = Dock::Center;
                if self.cleanup_failed() {
                    self.panel_status(CAPTURE_CLEANUP_FAILED);
                } else {
                    let _ = SetWindowTextW(self.panel_status, PANEL_IDLE);
                }
                let _ = ShowWindow(self.setup, SW_HIDE);
                self.refresh();
            }
            LEFT | CENTER | RIGHT if self.running => {
                self.dock = match id {
                    LEFT => Dock::Left,
                    RIGHT => Dock::Right,
                    _ => Dock::Center,
                };
                self.refresh();
            }
            SAMPLE if self.running => self.begin_sample(),
            SCREENS if self.running => self.begin_screens(),
            PICTURE if self.running => self.begin_picture(),
            LIVE if self.running && self.paused_live.is_none() => {
                self.begin_live(LiveSourceMode::Picker);
            }
            LIVE_WINDOW if self.running && self.paused_live.is_none() => {
                self.begin_live(LiveSourceMode::Window);
            }
            LIVE_SCREENS
                if self.running && self.live_displays_enabled && self.paused_live.is_none() =>
            {
                self.begin_live(LiveSourceMode::Displays);
            }
            LIVE_RESUME if self.running => {
                if let Some(mode) = self.paused_live {
                    self.begin_live(mode);
                }
            }
            H264_TEST if self.running => self.begin_h264(),
            SOURCE if self.running => {
                self.suspend();
                self.show();
            }
            DRAW if self.running => self.begin_local_ink(),
            CLEAR => self.clear_ink(),
            CLOSE => PostQuitMessage(0),
            _ => {}
        }
    }

    unsafe fn tick(&mut self) {
        if self.locked || !local_desktop() {
            self.suspend();
            self.poll_live();
            return;
        }
        if let Some((drag, _)) = &mut self.drag {
            let primary = if GetSystemMetrics(SM_SWAPBUTTON) == 0 {
                VK_LBUTTON
            } else {
                VK_RBUTTON
            };
            if GetCapture() != self.panel
                || drag.lost_release(GetAsyncKeyState(i32::from(primary.0)) < 0, Instant::now())
            {
                self.cancel_drag();
            }
        }
        if self
            .picker
            .as_ref()
            .is_some_and(|(_, op)| op.Status().ok() != Some(AsyncStatus::Started))
        {
            if let Some((_, op)) = self.picker.take() {
                self.selection = op
                    .GetResults()
                    .ok()
                    .and_then(|item| Selection::new(item).ok());
                self.update_setup();
            }
        }
        if self
            .microphone
            .as_ref()
            .is_some_and(|(_, op)| op.Status().ok() != Some(AsyncStatus::Started))
        {
            if let Some((capture, op)) = self.microphone.take() {
                let allowed = op.GetResults().is_ok();
                let _ = capture.Close();
                self.microphone_endpoint = if allowed {
                    microphone::default_endpoint().ok()
                } else {
                    None
                };
                self.mic_status = if self.microphone_endpoint.is_some() {
                    "Microphone available. It stays off until you turn it on in Live."
                } else {
                    "Microphone unavailable. Open Settings or continue without it."
                };
                self.update_setup();
            }
        }
        if self
            .selection
            .as_ref()
            .is_some_and(|item| item.closed.load(Ordering::Acquire))
        {
            self.suspend();
            return;
        }
        if self.live.is_some() {
            self.poll_live();
            if self.live.is_some() {
                self.refresh();
            }
            return;
        }
        if let Some(sample) = &mut self.sample {
            let outcome = match sample.poll() {
                Ok(None) => return,
                result => result,
            };
            self.sample = None;
            if self
                .selection
                .as_ref()
                .is_some_and(|item| item.closed.load(Ordering::Acquire))
                || !local_desktop()
            {
                self.suspend();
                return;
            }
            let status = match outcome {
                Ok(Some((width, height))) => {
                    format!("Local frame read: {width} × {height}   •   No upload")
                }
                _ => "No readable local frame. Try Sample again.".to_owned(),
            };
            self.panel_status(&status);
        }
        if let Some(test) = &self.h264 {
            if !test.is_finished() {
                return;
            }
            let result = self.h264.take().unwrap().join();
            if self.running
                && self
                    .selection
                    .as_ref()
                    .is_some_and(|selection| !selection.closed.load(Ordering::Acquire))
            {
                let status = match result {
                    Ok(result) => format!(
                        "Local H.264 · {} × {} · {} frames · {} KiB",
                        result.size.width,
                        result.size.height,
                        result.frames,
                        result.bytes.div_ceil(1024)
                    ),
                    Err(_) => "Local H.264 test stopped. Choose a source and retry.".to_owned(),
                };
                self.panel_status(&status);
            }
        }
        if let Some(run) = &self.screens {
            if !run.is_finished() {
                return;
            }
            let result = self.screens.take().unwrap().join();
            if self.running && !self.parent.closed.load(Ordering::Acquire) && local_desktop() {
                self.review = result
                    .and_then(|snapshot| {
                        let work = self
                            .placement()
                            .map(|(placement, _)| placement.work)
                            .ok_or_else(Error::from_win32)?;
                        screens::Review::show(self.instance, work, snapshot)
                    })
                    .ok();
                if self.review.is_none() {
                    self.panel_status(
                        "No synchronized screen preview. Check the displays and retry.",
                    );
                }
            }
        }
        if let Some(review) = &self.review {
            if review.is_current() {
                return;
            }
            self.review = None;
        }
        if let Some(mut task) = self.picture.take() {
            let parent = Arc::clone(&self.parent);
            let desktop_selection = self.selection.as_ref().map(|item| Arc::clone(&item.closed));
            let active = move || {
                !parent.closed.load(Ordering::Acquire)
                    && desktop_selection
                        .as_ref()
                        .is_some_and(|closed| !closed.load(Ordering::Acquire))
            };
            match task.poll(self.instance, self.picture_config.as_ref(), active) {
                Ok(Progress::Pending) => {
                    let showing_answer = task.showing_answer();
                    self.picture = Some(task);
                    if showing_answer {
                        self.refresh();
                    }
                    return;
                }
                Ok(Progress::Verified {
                    drawing,
                    present_by,
                }) => {
                    let mark = Mark {
                        binding: task.binding,
                        drawing,
                        selected: task.selection,
                        present_by,
                    };
                    self.show_model_ink(mark);
                }
                Ok(Progress::NoMatch) => {
                    self.panel_status("The model returned no matching marker.")
                }
                Ok(Progress::Cancelled) => self.panel_status("Picture review closed."),
                Err(_) => {
                    self.panel_status("Could not verify this window picture. Inspect it again.")
                }
            }
        }
        if self.running {
            self.refresh();
        }
    }

    unsafe fn begin_live(&mut self, mode: LiveSourceMode) {
        if self.cleanup_failed() {
            return;
        }
        let Some(config) = self.live_config.clone() else {
            return;
        };
        let Some(selection) = &self.selection else {
            return;
        };
        let parent = Arc::clone(&self.parent);
        let closed = Arc::clone(&selection.closed);
        let active =
            move || !parent.closed.load(Ordering::Acquire) && !closed.load(Ordering::Acquire);
        let source = match mode {
            LiveSourceMode::Displays => match self.confirm_screens(&active, true) {
                Ok(Some(scope)) => (live_window::Source::Displays(Arc::new(scope)), None),
                Ok(None) => return,
                Err(_) => {
                    self.panel_status("Display selection expired. Choose the Live source again.");
                    return;
                }
            },
            LiveSourceMode::Window => {
                let Some(Target {
                    window: Some(window),
                    monitor,
                }) = self.target.current
                else {
                    self.panel_status("Point at a visible window before choosing Live window.");
                    return;
                };
                let pinned = picture_window::BoundWindow::pin(window, monitor)
                    .ok()
                    .flatten()
                    .and_then(|(binding, selection)| {
                        live_window::Source::window(binding, &selection)
                            .ok()
                            .map(|source| (source, Some(selection)))
                    });
                let Some(source) = pinned else {
                    self.panel_status("This window could not be bound for Live capture.");
                    return;
                };
                source
            }
            LiveSourceMode::Picker => match live_window::Source::picker(selection) {
                Ok(source) => (source, None),
                Err(_) => {
                    self.panel_status("The selected source is unavailable.");
                    return;
                }
            },
        };
        if !active() || !self.hide_for_local_capture() {
            return;
        }
        if !capture_excluded(self.panel) {
            self.panel_status("Live unavailable: capture exclusion failed.");
            self.refresh();
            return;
        }
        let Some(frame) = self.frame else {
            self.refresh();
            return;
        };
        self.live_buttons(true);
        self.panel_status("Checking configured model destinations…   •   No upload   •   Mic off");
        if place_window(self.panel, frame).is_err() || DwmFlush().is_err() {
            self.live_buttons(false);
            self.panel_status("Live could not start.");
            self.refresh();
            return;
        }
        let microphone = self
            .voice_enabled
            .then(|| self.microphone_endpoint.clone())
            .flatten();
        let ink_feedback = self.live_ink_enabled
            && std::env::var("QWEN_SKYDIVE_REALTIME_INK_FEEDBACK_ENABLED").as_deref() == Ok("1");
        self.live = live_window::Task::start(
            config,
            source,
            microphone,
            self.playback_enabled,
            self.live_ink_enabled,
            ink_feedback,
            (self.panel, active),
        )
        .ok();
        if self.live.is_some() {
            self.live_mode = Some(mode);
        } else {
            self.live_buttons(false);
            self.panel_status("Live could not start.");
        }
        self.frame = None;
        self.refresh();
    }

    unsafe fn poll_live(&mut self) {
        let Some(mut live) = self.live.take() else {
            return;
        };
        if !live.is_cancelled() && !live.exclusion.is_current() {
            self.live_window_ink.clear(None);
            live.cancel();
            self.live_ink_review = None;
        }
        let mut text_changed = false;
        if !live.is_cancelled() {
            while let Ok(event) = live.events.try_recv() {
                match event {
                    live_window::Event::Routes { routes, note } => {
                        self.parent.allow_positions(false);
                        match live.confirm(self.panel, &routes, note.as_deref()) {
                            live_window::Confirmation::Share => {
                                self.clear_ink();
                                self.panel_status(
                                    "Connecting to the confirmed model…   •   Mic off",
                                );
                            }
                            live_window::Confirmation::ForgetNote => {
                                self.panel_status("Clearing the local task note…");
                            }
                            live_window::Confirmation::Cancelled => {
                                live.cancel();
                                self.panel_status("Live cancelled   •   Mic off");
                            }
                        }
                    }
                    live_window::Event::Sharing => {
                        self.paused_live = None;
                        self.live_text = Some(String::new());
                        text_changed = true;
                    }
                    live_window::Event::SwitchingDisplay => {
                        self.live_text = Some("Switching shared display".into());
                        text_changed = true;
                    }
                    live_window::Event::PlaybackUnavailable => {
                        if self.live_text.as_ref().is_some_and(String::is_empty) {
                            self.live_text = Some("Voice output unavailable".into());
                            text_changed = true;
                        }
                    }
                    live_window::Event::Text { value, response_id }
                        if self.live_text.is_some()
                            && self.cancelling_response.as_ref().is_none_or(|pending| {
                                response_id.as_ref().is_some_and(|id| id != pending)
                            }) =>
                    {
                        self.live_text = Some(value);
                        text_changed = true;
                    }
                    live_window::Event::Text { .. } => {}
                    live_window::Event::ResponseTarget(target) => self.set_cancel_target(target),
                    live_window::Event::CancellationSettled(cancelled) => {
                        self.cancelling_response = None;
                        if self.live_text.as_ref().is_some_and(String::is_empty) {
                            self.live_text = Some(
                                if cancelled {
                                    "Response canceled"
                                } else {
                                    "Response changed"
                                }
                                .into(),
                            );
                        }
                        text_changed = true;
                    }
                }
            }
        }
        let line = self.live_text.is_some() && live.can_review_line_ink();
        let cancelling = self.cancelling_response.is_some();
        let suggestion = if cancelling { None } else { live.suggestion() };
        self.live_window_ink.refresh(
            suggestion.as_ref(),
            self.cancel_target.as_ref().map(|(_, id)| id.as_str()),
            (self.panel, self.frame),
            &live.exclusion,
            &mut self.live_ink_review,
            || {
                if cancelling || !line {
                    None
                } else {
                    live.current_ink_window()
                }
            },
        );
        let suggestion = suggestion.filter(|next| self.live_window_ink.for_review(next));
        if self.live_ink_review.as_mut().is_some_and(|review| {
            !IsWindowVisible(review.hwnd).as_bool()
                || !review.refresh(suggestion.as_ref(), line, |next| {
                    if next.is_none() {
                        live.can_review_line_ink()
                    } else {
                        !cancelling && live.suggestion().as_ref() == next
                    }
                })
        }) {
            self.live_ink_review = None;
        }
        let _ = EnableWindow(
            self.live_ink_button,
            (line || suggestion.is_some()) && !cancelling && self.live_window_ink.active.is_none(),
        );
        if let Some(result) = live.finished() {
            self.live_teardown_failed |= matches!(result, Err(LiveError::Cleanup));
            let cleanup_failed = self.cleanup_failed();
            let cleaned =
                matches!(result, Ok(live_window::Completion::SessionEnded)) && !cleanup_failed;
            let pointer_left_scope = !cleanup_failed
                && self.paused_live.is_none()
                && !live.is_cancelled()
                && !matches!(result, Ok(live_window::Completion::NoteForgotten))
                && live.pointer_left_scope();
            if pointer_left_scope {
                self.paused_live = Some(LiveSourceMode::Displays);
            }
            self.live_mode = None;
            self.live_buttons(false);
            self.live_ink_review = None;
            self.live_window_ink = WindowInkHost::default();
            self.live_text = None;
            self.live_mic_status = None;
            let status = match result {
                _ if cleanup_failed => CAPTURE_CLEANUP_FAILED,
                _ if live.exclusion.failed() => {
                    "Live stopped: capture exclusion could not be verified."
                }
                Ok(live_window::Completion::NoteForgotten) => "Local task note cleared",
                _ if pointer_left_scope => "Live paused   •   Pointer left the shared screens",
                Err(LiveError::Signaling(reason)) => reason.message(),
                _ if self.paused_live.is_some() => "Live paused   •   Mic off",
                _ if live.is_cancelled() => "Live stopped   •   Mic off",
                Err(LiveError::Session(error)) if error.kind() == std::io::ErrorKind::NotFound => {
                    "No configured Live model is available   •   Mic off"
                }
                Err(_) if live.playback_selected() => "Live stopped   •   Retry with voice off",
                Err(_) => "Live stopped because its connection or capture ended   •   Mic off",
                Ok(live_window::Completion::SessionEnded) => "Live ended   •   Mic off",
            };
            self.panel_status(status);
            self.frame = None;
            self.refresh();
            if let Some((binding, selection)) = self
                .picture_after_live
                .take()
                .filter(|_| cleaned && self.paused_live.is_some() && self.running && !self.locked)
            {
                self.review_picture(binding, selection);
            }
        } else {
            let show_mute =
                live.playback_active() && !live.is_cancelled() && self.live_text.is_some();
            let mute_visible = GetWindowLongPtrW(self.live_mute_voice_button, GWL_STYLE) as u32
                & WS_VISIBLE.0
                != 0;
            if show_mute != mute_visible {
                let _ = ShowWindow(
                    self.live_mute_voice_button,
                    if show_mute { SW_SHOWNA } else { SW_HIDE },
                );
                self.frame = None;
            }
            let _ = EnableWindow(
                self.draw_button,
                self.cancel_target.is_some()
                    && self.live_text.is_some()
                    && self.cancelling_response.is_none()
                    && !live.is_cancelled(),
            );
            if let Ok(button) = GetDlgItem(Some(self.panel), LIVE_PAUSE as i32) {
                let _ = EnableWindow(button, self.live_text.is_some() && !live.is_cancelled());
            }
            let _ = EnableWindow(
                self.picture_button,
                self.picture_config.is_some()
                    && self.live_text.is_some()
                    && !live.is_cancelled()
                    && self.cancelling_response.is_none()
                    && self
                        .target
                        .current
                        .is_some_and(|target| target.window.is_some()),
            );
            if live.is_cancelled() {
                let _ = EnableWindow(self.live_mic_button, false);
                if live.microphone_status() == MicStatus::Stopping {
                    self.panel_status(if self.paused_live.is_some() {
                        "Pausing Live…   •   Stopping mic…"
                    } else {
                        "Stopping Live…   •   Stopping mic…"
                    });
                }
            } else if self.cancelling_response.is_none() {
                if let Some(text) = &self.live_text {
                    let status = live.microphone_status();
                    if text_changed || self.live_mic_status != Some(status) {
                        self.live_mic_status = Some(status);
                        self.live_status(
                            text,
                            status,
                            live.microphone_available(),
                            live.window_name(),
                        );
                    }
                }
            }
            self.live = Some(live);
        }
    }

    unsafe fn live_status(
        &self,
        text: &str,
        status: MicStatus,
        can_use_mic: bool,
        window_name: Option<&str>,
    ) {
        let (status_label, button_label, action) = match status {
            MicStatus::Off if self.voice_enabled && !can_use_mic => {
                ("Mic unavailable", w!("Mic on"), LIVE_MIC_ON)
            }
            MicStatus::Off => ("Mic off", w!("Mic on"), LIVE_MIC_ON),
            MicStatus::Starting => ("Starting mic…", w!("Mic off"), LIVE_MIC_OFF),
            MicStatus::On => ("Mic on", w!("Mic off"), LIVE_MIC_OFF),
            MicStatus::Stopping => ("Stopping mic…", w!("Mic off"), LIVE_MIC_OFF),
            MicStatus::Unavailable => ("Mic unavailable", w!("Mic on"), LIVE_MIC_ON),
        };
        let action_set = SetWindowLongPtrW(self.live_mic_button, GWLP_ID, action as isize) != 0;
        let _ = SetWindowTextW(self.live_mic_button, button_label);
        let _ = EnableWindow(
            self.live_mic_button,
            action_set && can_use_mic && status != MicStatus::Stopping,
        );
        if let Some(name) = window_name {
            let status = format!("{status_label}   •   Live window ({name})");
            if text.is_empty() {
                self.panel_status(&status);
            } else {
                self.panel_status(&format!("{status}   •   {text}"));
            }
        } else if text.is_empty() {
            self.panel_status(&format!("Live video sharing   •   {status_label}"));
        } else {
            self.panel_status(&format!("Live   •   {status_label}   •   {text}"));
        }
    }

    unsafe fn set_cancel_target(&mut self, target: Option<String>) {
        let _ = EnableWindow(self.draw_button, false);
        if GetCapture() == self.draw_button {
            let _ = ReleaseCapture();
        }
        self.cancel_target = None;
        let Some(target) = target else {
            return;
        };
        // Posted button messages may outlive the response shown when the user clicked.
        let action = self.next_cancel_command;
        if action <= u16::MAX as usize
            && SetWindowLongPtrW(self.draw_button, GWLP_ID, action as isize) != 0
        {
            self.next_cancel_command += 1;
            self.cancel_target = Some((action, target));
        }
    }

    unsafe fn live_buttons(&mut self, live: bool) {
        self.set_cancel_target(None);
        self.cancelling_response = None;
        let _ = ShowWindow(self.live_mute_voice_button, SW_HIDE);
        let _ = SetWindowLongPtrW(self.draw_button, GWLP_ID, DRAW as isize);
        let _ = SetWindowTextW(
            self.draw_button,
            if live {
                w!("Cancel response")
            } else {
                w!("Ink")
            },
        );
        let _ = EnableWindow(self.live_ink_button, false);
        let _ = ShowWindow(
            self.live_ink_button,
            if live && self.live_ink_enabled {
                SW_SHOWNA
            } else {
                SW_HIDE
            },
        );
        let _ = EnableWindow(self.live_mic_button, false);
        let _ = SetWindowTextW(self.live_mic_button, w!("Mic on"));
        for button in &self.panel_buttons {
            let id = GetDlgCtrlID(*button) as usize;
            let visible = if matches!(id, PICTURE | LIVE_PICTURE) {
                !live || self.picture_config.is_some()
            } else if live {
                matches!(
                    id,
                    LIVE | LIVE_STOP
                        | LIVE_RESUME
                        | SCREENS
                        | LIVE_PAUSE
                        | DRAW
                        | CLOSE
                        | LEFT
                        | CENTER
                        | RIGHT
                )
            } else {
                match id {
                    LIVE | LIVE_STOP | LIVE_RESUME | LIVE_WINDOW => self.live_config.is_some(),
                    LIVE_SCREENS => self.live_displays_enabled,
                    _ => true,
                }
            };
            let _ = ShowWindow(*button, if visible { SW_SHOWNA } else { SW_HIDE });
            let control = match id {
                LIVE | LIVE_STOP | LIVE_RESUME if live => Some((LIVE_STOP, w!("Stop Live"), true)),
                LIVE | LIVE_STOP | LIVE_RESUME if self.paused_live.is_some() => {
                    Some((LIVE_RESUME, w!("Resume Live"), !self.cleanup_failed()))
                }
                LIVE | LIVE_STOP | LIVE_RESUME => Some((LIVE, w!("Live"), !self.cleanup_failed())),
                SCREENS | LIVE_PAUSE if live => Some((LIVE_PAUSE, w!("Pause Live"), false)),
                SCREENS | LIVE_PAUSE => Some((SCREENS, w!("Screens"), !self.cleanup_failed())),
                PICTURE | LIVE_PICTURE if live => Some((LIVE_PICTURE, w!("Type…"), false)),
                PICTURE | LIVE_PICTURE => Some((
                    PICTURE,
                    picture_label(self.picture_config.is_some()),
                    !self.cleanup_failed(),
                )),
                _ => None,
            };
            if let Some((action, label, enabled)) = control {
                let action_set =
                    id == action || SetWindowLongPtrW(*button, GWLP_ID, action as isize) != 0;
                let _ = SetWindowTextW(*button, label);
                let _ = EnableWindow(*button, action_set && enabled);
            } else {
                let _ = EnableWindow(
                    *button,
                    if live {
                        matches!(id, CLOSE | LEFT | CENTER | RIGHT)
                    } else {
                        !(self.cleanup_failed() && starts_capture(id))
                            && (!matches!(id, LIVE_SCREENS | LIVE_WINDOW)
                                || self.paused_live.is_none())
                    },
                );
            }
        }
    }

    unsafe fn begin_sample(&mut self) {
        let Some((item, _)) = self.local_capture_source() else {
            return;
        };
        self.sample = OneShot::start(&item).ok();
        if self.sample.is_none() {
            self.panel_status("Could not start the local sample.");
            self.refresh();
        }
    }

    unsafe fn begin_h264(&mut self) {
        let Some((item, closed)) = self.local_capture_source() else {
            return;
        };
        self.h264 = h264::Run::start(item, closed).ok();
        if self.h264.is_none() {
            self.panel_status("Could not start the local H.264 test.");
            self.refresh();
        }
    }

    unsafe fn begin_picture(&mut self) {
        let Some(target) = self.target.current else {
            return;
        };
        let Some(window) = target.window else {
            self.panel_status("Point at a visible window before choosing Picture.");
            return;
        };
        let (binding, selection) = match BoundWindow::pin(window, target.monitor) {
            Ok(Some(target)) => target,
            Ok(None) => return,
            Err(_) => {
                self.panel_status("This window could not be bound for picture capture.");
                return;
            }
        };
        self.review_picture(binding, selection);
    }

    unsafe fn review_picture(&mut self, binding: BoundWindow, selection: Selection) {
        let Some(source_closed) = self
            .selection
            .as_ref()
            .map(|source| Arc::clone(&source.closed))
        else {
            return;
        };
        if self.parent.closed.load(Ordering::Acquire)
            || source_closed.load(Ordering::Acquire)
            || !self.hide_ink_before_confirmation()
            || !binding.confirm(self.panel, &selection, self.picture_config.is_some())
            || self.parent.closed.load(Ordering::Acquire)
            || source_closed.load(Ordering::Acquire)
            || !self.hide_for_local_capture()
        {
            return;
        }
        self.picture = picture_window::Task::start(binding, selection).ok();
        if self.picture.is_none() {
            self.panel_status("Could not start the authorized window capture.");
            self.refresh();
        } else {
            self.clear_demo_ink();
            self.model_ink
                .retain(|layer| layer.mark.drawing.surface == Surface::Canvas);
        }
    }

    unsafe fn begin_screens(&mut self) {
        let Some(selection) = &self.selection else {
            return;
        };
        let parent = Arc::clone(&self.parent);
        let closed = Arc::clone(&selection.closed);
        let active =
            move || !parent.closed.load(Ordering::Acquire) && !closed.load(Ordering::Acquire);
        let scope = match self.confirm_screens(&active, false) {
            Ok(Some(scope)) => scope,
            Ok(None) => return,
            Err(_) => {
                self.panel_status("Display selection expired. Reopen Screens to retry.");
                return;
            }
        };
        if !self.hide_for_local_capture() {
            return;
        }
        self.screens = screens::Run::start(scope, active).ok();
        if self.screens.is_none() {
            self.panel_status("Could not start the local screen preview.");
            self.refresh();
        }
    }

    unsafe fn confirm_screens(
        &self,
        active: impl Fn() -> bool,
        live: bool,
    ) -> Result<Option<screens::Scope>> {
        self.parent.allow_positions(false);
        let mut cursor = POINT::default();
        GetCursorPos(&mut cursor)?;
        let main = MonitorFromPoint(cursor, MONITOR_DEFAULTTONULL);
        if !self.hide_ink_before_confirmation() {
            return Ok(None);
        }
        screens::Scope::confirm(self.panel, main, active, live)
    }

    unsafe fn hide_ink_before_confirmation(&self) -> bool {
        if self.hide_ink_windows() && DwmFlush().is_ok() {
            return true;
        }
        self.panel_status("Could not hide annotations before confirmation.");
        false
    }

    unsafe fn hide_ink_windows(&self) -> bool {
        let mut hidden = true;
        for window in self.ink_windows() {
            let _ = ShowWindow(window, SW_HIDE);
            hidden &= !IsWindowVisible(window).as_bool();
        }
        hidden
    }

    fn ink_windows(&self) -> impl Iterator<Item = HWND> + '_ {
        self.local_ink
            .iter()
            .map(|mark| mark.overlay.hwnd)
            .chain(self.model_ink.iter().map(|mark| mark.overlay.hwnd))
    }

    unsafe fn local_capture_source(&mut self) -> Option<(GraphicsCaptureItem, Arc<AtomicBool>)> {
        let Some(selection) = &self.selection else {
            return None;
        };
        if selection.closed.load(Ordering::Acquire) {
            return None;
        }
        let item = selection.item().clone();
        let scope_closed = Arc::clone(&selection.closed);
        if !self.hide_for_local_capture() {
            return None;
        }
        if scope_closed.load(Ordering::Acquire) || !local_desktop() {
            self.suspend();
            return None;
        }
        Some((item, scope_closed))
    }

    unsafe fn hide_for_local_capture(&mut self) -> bool {
        if self.cleanup_failed() {
            self.panel_status(CAPTURE_CLEANUP_FAILED);
            return false;
        }
        if let Some(answer) = self
            .picture
            .as_ref()
            .filter(|task| task.showing_answer())
            .and_then(picture_window::Task::dialog)
        {
            let _ = ShowWindow(answer, SW_HIDE);
            if IsWindowVisible(answer).as_bool() {
                self.panel_status("Sampling cancelled: picture answer could not be hidden.");
                return false;
            }
            self.picture = None;
        }
        let windows: Vec<_> = [self.setup, self.panel]
            .into_iter()
            .chain(self.ink_windows())
            .collect();
        if !windows
            .iter()
            .copied()
            .filter(|window| IsWindowVisible(*window).as_bool())
            .all(|window| capture_excluded(window))
        {
            self.panel_status("Sampling disabled: capture exclusion unavailable.");
            return false;
        }
        self.cancel_drag();
        for window in &windows {
            let _ = ShowWindow(*window, SW_HIDE);
        }
        // Affinity is a guard, not proof of pixel exclusion. Keep these
        // windows hidden until the session and readback have been disposed.
        if windows
            .iter()
            .any(|window| IsWindowVisible(*window).as_bool())
            || DwmFlush().is_err()
        {
            self.panel_status("Sampling cancelled: preview could not be hidden.");
            self.refresh();
            return false;
        }
        true
    }

    unsafe fn panel_status(&self, status: &str) {
        let label = wide(status);
        let _ = SetWindowTextW(self.panel_status, PCWSTR(label.as_ptr()));
    }

    unsafe fn update_setup(&self) {
        let guidance = if self.picker.is_some() {
            "Choose a display or window in the Windows system picker."
        } else if self.selection.is_some() {
            "Selection confirmed for this local preview."
        } else {
            "First, choose a source in the Windows system picker."
        };
        let picture_help = if self.picture_config.is_some() {
            "Use Picture to type a question without a microphone."
        } else {
            "Use Inspect picture to review a window and its controls on this device."
        };
        let label = wide(&if self.voice_enabled {
            format!("{guidance}\r\n{}\r\n{picture_help}", self.mic_status)
        } else {
            format!("{guidance}\r\n{picture_help}")
        });
        let _ = SetWindowTextW(self.setup_status, PCWSTR(label.as_ptr()));
        let available = self.picker.is_none() && self.microphone.is_none();
        let _ = EnableWindow(self.setup_buttons[0], available);
        for button in &self.setup_buttons[1..3] {
            let _ = EnableWindow(
                *button,
                self.voice_enabled && available && self.selection.is_some(),
            );
        }
        let _ = EnableWindow(self.setup_buttons[3], available && self.selection.is_some());
    }

    fn cleanup_failed(&self) -> bool {
        self.live_teardown_failed || capture::cleanup_failed()
    }

    fn picture_in_progress(&self) -> bool {
        self.picture
            .as_ref()
            .is_some_and(|task| !task.showing_answer())
    }

    unsafe fn refresh(&mut self) {
        if !self.running
            || self.locked
            || !local_desktop()
            || self.sample.is_some()
            || self.h264.is_some()
            || self.screens.is_some()
            || self.review.is_some()
            || self.picture_in_progress()
        {
            return;
        }
        if self.live.is_none() && self.cleanup_failed() {
            self.picture_after_live = None;
            self.clear_demo_ink();
            self.live_buttons(false);
            self.panel_status(CAPTURE_CLEANUP_FAILED);
        }
        self.target
            .observe(sample_target(), Instant::now(), self.drag.is_none());
        if self
            .picture_after_live
            .as_ref()
            .is_some_and(|(binding, selection)| {
                self.target.current.and_then(|target| target.window) != Some(binding.window())
                    || !binding.is_current()
                    || selection.closed.load(Ordering::Acquire)
            })
        {
            self.picture_after_live = None;
            self.panel_status("Window changed   •   Choose Picture to retry");
        }
        let placement = if let Some((drag, dpi)) = &self.drag {
            let mut cursor = POINT::default();
            if GetCursorPos(&mut cursor).is_err() {
                return;
            }
            Some((drag.preview(cursor.x), *dpi))
        } else {
            self.placement()
                .map(|(placement, dpi)| (placement.frame(self.dock), dpi))
        };
        let Some((frame, dpi)) = placement else {
            if self.live.is_none() {
                let _ = ShowWindow(self.panel, SW_HIDE);
                self.hide_ink_windows();
            }
            return;
        };
        if !self.move_panel(frame, dpi) {
            return;
        }
        if self.live.is_none() {
            self.refresh_ink();
            self.refresh_model_ink();
        }
    }

    unsafe fn can_position(&self) -> bool {
        self.running
            && !self.locked
            && self.drag.is_none()
            && self.frame.is_some()
            && self.sample.is_none()
            && self.h264.is_none()
            && self.screens.is_none()
            && self.review.is_none()
            && !self.picture_in_progress()
            && IsWindowVisible(self.panel).as_bool()
    }

    unsafe fn position_from_parent(&mut self, dock: Dock) {
        if self.can_position() && local_desktop() {
            if let Some((placement, dpi)) = self.placement() {
                if self.move_panel(placement.frame(dock), dpi) {
                    self.dock = dock;
                }
            }
        }
    }

    unsafe fn move_panel(&mut self, frame: Rect, dpi: u32) -> bool {
        if self.frame != Some(frame)
            || self.panel_dpi != dpi
            || !IsWindowVisible(self.panel).as_bool()
        {
            let overlays = self
                .local_ink
                .iter()
                .map(|mark| &mark.overlay)
                .chain(self.model_ink.iter().map(|mark| &mark.overlay));
            for overlay in overlays {
                if overlay
                    .frame
                    .is_some_and(|bounds| bounds.intersection(frame).is_some())
                {
                    overlay.hide();
                }
            }
            if let Some(layer) = &self.live_window_ink.active {
                if layer
                    .overlay
                    .frame
                    .is_some_and(|bounds| bounds.intersection(frame).is_some())
                {
                    layer.overlay.hide();
                }
            }
            let placed = layout_controls(self.panel_status, self.visible_buttons(), frame, dpi)
                && place_window(self.panel, frame).is_ok();
            if let Some(live) = &self.live {
                if !placed || !live.exclusion.is_current() {
                    self.live_window_ink.clear(None);
                    live.cancel();
                    self.panel_status(
                        "Live stopping: preview placement or exclusion could not be verified.",
                    );
                    return false;
                }
            }
            if !placed {
                return false;
            }
            self.frame = Some(frame);
            self.panel_dpi = dpi;
        }
        true
    }

    unsafe fn placement(&self) -> Option<(Placement, u32)> {
        let target = self.target.current?;
        let (work, dpi) = monitor_geometry(target.monitor)?;
        let bounds = target.window.and_then(window_rect);
        let count = self.visible_buttons().count() as i32;
        let width = scale(
            500 + if self.picture_config.is_some() || self.live.is_none() {
                110
            } else {
                0
            } + if self.live_config.is_some() { 100 } else { 0 }
                + if self.voice_enabled { 80 } else { 0 }
                + if self.live_displays_enabled { 100 } else { 0 }
                + if self.live_config.is_some() && self.live.is_none() {
                    100
                } else {
                    0
                }
                + if self.live_ink_enabled && self.live.is_some() {
                    100
                } else {
                    0
                }
                + if IsWindowVisible(self.live_mute_voice_button).as_bool() {
                    90
                } else {
                    0
                },
            dpi,
        )
        .min(work.width);
        let layout = PanelLayout::new(width, work.height, count, dpi)?;
        Some((
            Placement::new(work, bounds, width, layout.height, layout.status.x),
            dpi,
        ))
    }

    fn visible_buttons(&self) -> impl Iterator<Item = HWND> + Clone + '_ {
        self.panel_buttons
            .iter()
            .chain(self.voice_enabled.then_some(&self.live_mic_button))
            .chain((self.live_ink_enabled && self.live.is_some()).then_some(&self.live_ink_button))
            .chain(
                self.playback_enabled
                    .then_some(&self.live_mute_voice_button),
            )
            .copied()
            .filter(|button| unsafe {
                GetWindowLongPtrW(*button, GWL_STYLE) as u32 & WS_VISIBLE.0 != 0
            })
    }

    unsafe fn begin_local_ink(&mut self) {
        if self.cleanup_failed() {
            self.panel_status(CAPTURE_CLEANUP_FAILED);
            return;
        }
        let Some(window) = self.target.current.and_then(|target| target.window) else {
            self.panel_status("Point at a visible window before choosing Ink.");
            return;
        };
        let Some(original) = window_rect(window) else {
            return;
        };
        let Some(source) = self
            .selection
            .as_ref()
            .map(|selection| Arc::clone(&selection.closed))
        else {
            return;
        };
        let generation = screens::generation();
        let parent = Arc::clone(&self.parent);
        let session = || {
            local_desktop()
                && screens::generation() == generation
                && !source.load(Ordering::Acquire)
                && !parent.closed.load(Ordering::Acquire)
                && !capture::cleanup_failed()
        };
        if !session() {
            self.suspend();
            return;
        }
        if local_ink_frame(window, self.frame).is_none()
            || !capture_excluded(self.panel)
            || !self.hide_ink_before_confirmation()
        {
            self.panel_status("Ink unavailable for this window.");
            return;
        }
        self.parent.allow_positions(false);
        self.cancel_drag();
        let still_target = || session() && window_rect(window) == Some(original);
        let label = crate::text_dialog::show_ink_label(self.panel, &still_target);
        if !session() {
            self.suspend();
            return;
        }
        if let Some(text) = label.filter(|_| still_target()) {
            let drawing = Drawing::local_preview(text);
            if drawing.is_valid() {
                match InkOverlay::new(self.instance, w!("Skydive Preview Annotation"), None) {
                    Ok(mut overlay) if still_target() => {
                        overlay
                            .renderer
                            .as_mut()
                            .expect("active Ink renderer")
                            .reserve_local_label_band();
                        self.local_ink = Some(LocalInk {
                            window,
                            generation,
                            drawing,
                            overlay,
                        });
                    }
                    _ => self.panel_status("Ink could not be displayed for this window."),
                }
            } else {
                self.panel_status("Enter visible plain text for Ink.");
            }
        }
        self.refresh();
    }

    unsafe fn refresh_ink(&mut self) {
        let Some(mark) = &mut self.local_ink else {
            return;
        };
        let active = || {
            screens::generation() == mark.generation
                && local_desktop()
                && !capture::cleanup_failed()
                && !self.parent.closed.load(Ordering::Acquire)
                && self
                    .selection
                    .as_ref()
                    .is_some_and(|source| !source.closed.load(Ordering::Acquire))
        };
        if !active()
            || !mark.window.has_same_owner()
            || !has_capture_exclusion(mark.overlay.hwnd)
            || !has_capture_exclusion(self.panel)
        {
            self.clear_demo_ink();
            return;
        }
        let Some(frame) = local_ink_frame(mark.window, self.frame) else {
            mark.overlay.hide();
            return;
        };
        let (window, bar) = (mark.window, self.frame);
        if !mark
            .overlay
            .present(frame, None, self.panel, &mark.drawing, || {
                active() && local_ink_frame(window, bar) == Some(frame)
            })
        {
            self.clear_demo_ink();
        }
    }

    unsafe fn show_model_ink(&mut self, mark: Mark) {
        let surface = mark.drawing.surface;
        let existing = self.model_ink.iter().position(|layer| {
            layer.mark.drawing.surface == surface
                && (surface == Surface::Overlay
                    || layer.mark.binding.window() == mark.binding.window())
        });
        if surface == Surface::Canvas
            && existing.is_none()
            && self
                .model_ink
                .iter()
                .filter(|layer| layer.mark.drawing.surface == Surface::Canvas)
                .count()
                >= CANVAS_LIMIT
        {
            self.panel_status("Clear an existing canvas before adding another.");
            return;
        }
        let Ok(layer) = PlacedInk::new(self.instance, mark) else {
            self.panel_status("Picture Ink unavailable on this graphics device.");
            return;
        };
        if let Some(index) = existing {
            self.model_ink[index] = layer;
        } else {
            self.model_ink.push(layer);
        }
        self.panel_status("Picture annotation ready.");
    }

    unsafe fn refresh_model_ink(&mut self) {
        let bar_visible = IsWindowVisible(self.panel).as_bool();
        let bar = if bar_visible {
            let mut rect = RECT::default();
            let Some(bounds) = GetWindowRect(self.panel, &mut rect)
                .ok()
                .and_then(|()| as_rect(rect))
            else {
                self.hide_ink_windows();
                return;
            };
            Some(bounds)
        } else {
            None
        };
        let panel = if bar_visible {
            self.panel
        } else {
            HWND_TOPMOST
        };
        let mut initial_rejected = false;
        self.model_ink.retain_mut(|layer| {
            let keep = layer.refresh(bar, panel, picture_ink_bounds);
            initial_rejected |= !keep && layer.overlay.frame.is_none();
            keep
        });
        if initial_rejected {
            self.panel_status("Could not present this annotation. Choose Picture to retry.");
        }
    }

    unsafe fn cancel_drag(&mut self) {
        self.drag = None;
        if GetCapture() == self.panel {
            let _ = ReleaseCapture();
        }
    }

    unsafe fn clear_ink(&mut self) {
        self.model_ink.clear();
        self.clear_demo_ink();
    }

    unsafe fn clear_demo_ink(&mut self) {
        self.local_ink = None;
    }

    unsafe fn suspend(&mut self) {
        self.sample = None;
        self.review = None;
        self.picture = None;
        self.live_window_ink = WindowInkHost::default();
        if let Some(live) = &self.live {
            live.cancel();
        }
        self.live_mode = None;
        self.paused_live = None;
        self.picture_after_live = None;
        self.live_text = None;
        self.live_mic_status = None;
        self.live_ink_review = None;
        self.live_buttons(false);
        if let Some(run) = &self.screens {
            run.cancel();
        }
        if let Some(test) = &self.h264 {
            test.cancel();
        }
        self.cancel_drag();
        self.clear_ink();
        let _ = ShowWindow(self.panel, SW_HIDE);
        let _ = ShowWindow(self.setup, SW_HIDE);
        self.running = false;
        self.selection = None;
        self.target = TargetStability::default();
        self.frame = None;
        self.mic_status = "Microphone is optional.";
        self.microphone_endpoint = None;
        if let Some((_, operation)) = self.picker.take() {
            let _ = operation.Cancel();
        }
        if let Some((capture, operation)) = self.microphone.take() {
            let _ = operation.Cancel();
            let _ = capture.Close();
        }
        self.update_setup();
    }
}

impl Drop for Preview {
    fn drop(&mut self) {
        unsafe {
            let mut live = self.live.take();
            if let Some(session) = &live {
                session.cancel();
            }
            self.suspend();
            eprintln!("\nskydive-revoked");
            if let Some(session) = &mut live {
                session.wait_for_teardown(Duration::from_secs(5));
            }
            if let Some(test) = self.h264.take() {
                let _ = test.join();
            }
            if let Some(run) = self.screens.take() {
                let _ = run.join();
            }
            let _ = KillTimer(Some(self.setup), 1);
            let _ = WTSUnRegisterSessionNotification(self.setup);
            let _ = DestroyWindow(self.panel);
            let _ = DestroyWindow(self.setup);
        }
    }
}

fn starts_capture(id: usize) -> bool {
    matches!(
        id,
        SAMPLE | SCREENS | PICTURE | H264_TEST | LIVE | LIVE_SCREENS | LIVE_WINDOW | LIVE_RESUME
    )
}

fn picture_label(has_model: bool) -> PCWSTR {
    if has_model {
        w!("Picture")
    } else {
        w!("Inspect picture")
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Window {
    pub(crate) hwnd: HWND,
    pub(crate) pid: u32,
    pub(crate) thread: u32,
}

impl Window {
    unsafe fn has_same_owner(self) -> bool {
        let mut pid = 0;
        GetWindowThreadProcessId(self.hwnd, Some(&mut pid)) == self.thread && pid == self.pid
    }
}

#[derive(Default)]
struct WindowInkHost {
    active: Option<WindowInkOverlay>,
    consumed: Vec<(u64, String)>,
}

struct WindowInkOverlay {
    source: BoundWindow,
    view: crate::live_line_ink::WindowPreview,
    drawing: Drawing,
    completed: bool,
    overlay: InkOverlay,
}

impl WindowInkHost {
    fn clear(&mut self, binding: Option<u64>) {
        if self
            .active
            .as_ref()
            .is_some_and(|active| binding.is_none_or(|id| id == active.view.binding()))
        {
            self.active = None;
        }
    }

    fn for_review(&self, suggestion: &live_window::Suggestion) -> bool {
        suggestion.window.is_none()
            && !self
                .consumed
                .iter()
                .any(|(_, response)| suggestion.response.as_ref() == Some(response))
    }

    unsafe fn refresh(
        &mut self,
        suggestion: Option<&live_window::Suggestion>,
        current_response: Option<&str>,
        (panel, bar): (HWND, Option<Rect>),
        exclusion: &Arc<CaptureExclusion>,
        review: &mut Option<InkReview>,
        current_target: impl Fn() -> Option<(BoundWindow, Rect)>,
    ) {
        if self.active.is_none()
            && !suggestion.is_some_and(|suggestion| suggestion.window.is_some())
        {
            return;
        }
        let now = Instant::now();
        let scope = current_target().map(|(source, _)| source);
        if self
            .active
            .as_mut()
            .is_some_and(|active| !active.view.active_at(now, scope == Some(active.source)))
        {
            self.clear(None);
        }
        if let Some((suggestion, proof, response)) =
            suggestion.and_then(|next| Some((next, next.window?, next.response.as_deref()?)))
        {
            if let Some(active) = self.active.as_mut().filter(|active| {
                active.source == proof.source
                    && active
                        .view
                        .matches(proof.observation, response, suggestion.expires_at)
            }) {
                active.drawing.clone_from(&suggestion.drawing);
                active.completed = suggestion.completed;
            } else if scope == Some(proof.source)
                && current_response == Some(response)
                && now < suggestion.expires_at
                && self.consumed.len() < 512
                && !self
                    .consumed
                    .iter()
                    .any(|(id, used)| *id == proof.observation || used == response)
            {
                self.clear(None);
                *review = None;
                self.consumed.push((proof.observation, response.to_owned()));
                if let Ok(instance) = GetModuleHandleW(None) {
                    if let Ok(overlay) = InkOverlay::new(
                        HINSTANCE(instance.0),
                        w!("Skydive Live Ink"),
                        Some(exclusion),
                    ) {
                        self.active = Some(WindowInkOverlay {
                            source: proof.source,
                            view: crate::live_line_ink::WindowPreview::attach(
                                proof.observation,
                                response.to_owned(),
                                suggestion.expires_at,
                            ),
                            drawing: suggestion.drawing.clone(),
                            completed: suggestion.completed,
                            overlay,
                        });
                    }
                }
            }
        }
        if let Some(active) = self.active.as_mut() {
            let source = active.source;
            let current_bounds = || {
                let (binding, bounds) = current_target()?;
                (binding == source).then_some(bounds)
            };
            let response_current = current_response.map_or(active.completed, |response| {
                active.view.response() == response
            });
            let Some(bounds) = current_bounds()
                .filter(|_| response_current && active.view.active_at(Instant::now(), true))
            else {
                self.clear(None);
                return;
            };

            let mut moved = false;
            let displayed = active
                .overlay
                .present(bounds, bar, panel, &active.drawing, || {
                    let latest = current_bounds();
                    moved |= latest.is_some_and(|frame| frame != bounds);
                    active.view.active_at(Instant::now(), latest.is_some())
                        && latest == Some(bounds)
                });
            let latest = current_bounds();
            if !active.view.active_at(Instant::now(), latest.is_some()) {
                self.clear(None);
            } else if latest != Some(bounds) {
                active.overlay.hide();
            } else if !displayed && !moved {
                self.clear(None);
            }
        }
    }
}

struct InkReview {
    hwnd: HWND,
    capture: Option<InkCaptureRegistration>,
    suggestion: Option<live_window::Suggestion>,
    renderer: InkRenderer,
}

impl InkReview {
    unsafe fn show(
        owner: HWND,
        exclusion: Arc<CaptureExclusion>,
        suggestion: Option<live_window::Suggestion>,
        still_current: impl Fn(Option<&live_window::Suggestion>) -> bool,
    ) -> Result<Self> {
        let monitor = MonitorFromWindow(owner, MONITOR_DEFAULTTONULL);
        let (work, dpi) = monitor_geometry(monitor)
            .ok_or_else(|| Error::from_hresult(windows::Win32::Foundation::E_FAIL))?;
        let width = scale(350, dpi).min(work.width);
        let height = scale(225, dpi).min(work.height);
        let hwnd = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_LAYERED,
            INK_REVIEW,
            w!("Live Ink suggestion · observation unverified"),
            WS_POPUP | WS_CAPTION | WS_SYSMENU,
            work.x + (work.width - width) / 2,
            work.y + (work.height - height) / 2,
            width,
            height,
            // An owned popup would always sit above the bar, including Stop Live.
            None,
            None,
            Some(HINSTANCE(GetModuleHandleW(None)?.0)),
            None,
        )?;
        let renderer = (|| {
            SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA)?;
            if !capture_excluded(hwnd) {
                return Err(Error::from_hresult(windows::Win32::Foundation::E_FAIL));
            }
            let renderer = InkRenderer::new(hwnd)?;
            let capture = exclusion
                .register_ink(hwnd)
                .ok_or_else(|| Error::from_hresult(windows::Win32::Foundation::E_ABORT))?;
            Ok((renderer, capture))
        })();
        let mut review = match renderer {
            Ok((renderer, capture)) => Self {
                hwnd,
                capture: Some(capture),
                suggestion,
                renderer,
            },
            Err(error) => {
                let _ = DestroyWindow(hwnd);
                return Err(error);
            }
        };
        let capture = review.capture.as_ref().unwrap();
        Self::render(
            hwnd,
            &mut review.renderer,
            review.suggestion.as_ref(),
            |displayed| capture.is_current() && still_current(displayed),
        )?;
        DwmFlush()?;
        if !capture.is_current() || !still_current(review.suggestion.as_ref()) {
            return Err(Error::from_hresult(windows::Win32::Foundation::E_ABORT));
        }
        SetWindowPos(
            hwnd,
            Some(owner),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        )?;
        Ok(review)
    }

    unsafe fn render(
        hwnd: HWND,
        renderer: &mut InkRenderer,
        suggestion: Option<&live_window::Suggestion>,
        still_current: impl FnOnce(Option<&live_window::Suggestion>) -> bool,
    ) -> Result<()> {
        let mut rect = RECT::default();
        GetClientRect(hwnd, &mut rect)?;
        let empty = Drawing::default();
        let drawing = suggestion.map_or(&empty, |next| &next.drawing);
        renderer.draw_model(rect.right as u32, rect.bottom as u32, drawing, || {
            still_current(suggestion)
        })?;
        SetWindowTextW(
            hwnd,
            match suggestion {
                None => w!("Waiting for Ink · observation unverified"),
                Some(next) if next.response.is_none() => {
                    w!("Live Ink suggestion · observation unverified")
                }
                Some(next) if next.completed => w!("Complete preview · observation unverified"),
                Some(_) => w!("Drawing preview · observation unverified"),
            },
        )
    }

    unsafe fn refresh(
        &mut self,
        next: Option<&live_window::Suggestion>,
        line: bool,
        still_current: impl Fn(Option<&live_window::Suggestion>) -> bool,
    ) -> bool {
        let capture = self.capture.as_ref().unwrap();
        let still_current = |suggestion: Option<&live_window::Suggestion>| {
            capture.is_current() && still_current(suggestion)
        };
        if self.suggestion.as_ref() == next {
            return still_current(next);
        }
        if !line || next.is_some_and(|suggestion| suggestion.response.is_none()) {
            return false;
        }
        let shown = match Self::render(self.hwnd, &mut self.renderer, next, &still_current) {
            Ok(()) => next,
            Err(error)
                if error.code() == windows::Win32::Foundation::E_ABORT
                    && next.is_some()
                    && still_current(None) =>
            {
                if Self::render(self.hwnd, &mut self.renderer, None, &still_current).is_err() {
                    return false;
                }
                None
            }
            Err(_) => return false,
        };
        if shown.is_none() && DwmFlush().is_err() {
            return false;
        }
        self.suggestion = shown.cloned();
        true
    }
}

impl Drop for InkReview {
    fn drop(&mut self) {
        drop(self.capture.take());
        unsafe {
            let _ = DestroyWindow(self.hwnd);
        }
    }
}

unsafe extern "system" fn review_ink_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_CLOSE {
        let _ = ShowWindow(hwnd, SW_HIDE);
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

struct PlacedInk {
    mark: Mark,
    overlay: InkOverlay,
}

struct LocalInk {
    window: Window,
    generation: u64,
    drawing: Drawing,
    overlay: InkOverlay,
}

unsafe fn local_ink_frame(window: Window, bar: Option<Rect>) -> Option<Rect> {
    let bounds = window_rect(window)?;
    let center = POINT {
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
    };
    let monitor = MonitorFromPoint(center, MONITOR_DEFAULTTONULL);
    let (work, dpi) = monitor_geometry(monitor)?;
    let width = scale(200, dpi);
    let height = scale(96, dpi).min(bounds.height);
    let frame = Rect {
        x: center.x - width / 2,
        y: center.y - height / 2,
        width,
        height,
    };
    (height >= scale(56, dpi)
        && frame.intersection(bounds)?.intersection(work)? == frame
        && bar.is_none_or(|bar| bar.intersection(frame).is_none())
        && unobscured(window, frame))
    .then_some(frame)
}

impl PlacedInk {
    unsafe fn new(instance: HINSTANCE, mark: Mark) -> Result<Self> {
        if !mark.selected.matches_window(mark.binding) {
            return Err(Error::from_hresult(windows::Win32::Foundation::E_ABORT));
        }
        let overlay = InkOverlay::new(instance, w!("Skydive Picture Annotation"), None)?;
        Ok(Self { mark, overlay })
    }

    unsafe fn refresh(
        &mut self,
        bar: Option<Rect>,
        panel: HWND,
        mut resolve_bounds: impl FnMut(Window) -> Option<Rect>,
    ) -> bool {
        let mark = &self.mark;
        let window = mark.binding.window();
        let first = self.overlay.frame.is_none();
        let owned = || !mark.selected.closed.load(Ordering::Acquire) && window.has_same_owner();
        let mut current_bounds = || {
            let bounds = resolve_bounds(window)?;
            let valid = owned()
                && (!first
                    || (bounds == mark.binding.bounds
                        && mark.binding.is_current()
                        && Instant::now() < mark.present_by));
            valid.then_some(bounds)
        };
        if !owned() {
            self.overlay.hide();
            return false;
        }
        let Some(bounds) = current_bounds() else {
            self.overlay.hide();
            return !first && owned();
        };
        let mut changed = false;
        let displayed = self.overlay.present(bounds, bar, panel, &mark.drawing, || {
            let valid = current_bounds() == Some(bounds);
            changed |= !valid;
            valid
        });
        displayed || (changed && !first && owned())
    }
}

fn picture_ink_bounds(window: Window) -> Option<Rect> {
    if !local_desktop() {
        return None;
    }
    let bounds = window_rect(window)?;
    unsafe {
        let monitor = MonitorFromWindow(window.hwnd, MONITOR_DEFAULTTONULL);
        let (work, _) = monitor_geometry(monitor)?;
        (work.intersection(bounds) == Some(bounds) && unobscured(window, bounds)).then_some(bounds)
    }
}

struct InkOverlay {
    hwnd: HWND,
    capture: Option<InkCaptureRegistration>,
    renderer: Option<InkRenderer>,
    frame: Option<Rect>,
    cutout: Option<(Rect, Rect)>,
    drawing: Option<Drawing>,
}

impl InkOverlay {
    unsafe fn new(
        instance: HINSTANCE,
        title: PCWSTR,
        exclusion: Option<&Arc<CaptureExclusion>>,
    ) -> Result<Self> {
        let hwnd = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            INK,
            title,
            WS_POPUP,
            0,
            0,
            0,
            0,
            None,
            None,
            Some(instance),
            None,
        )?;
        let renderer = (|| {
            SetLayeredWindowAttributes(hwnd, KEY_COLOR, 0, LWA_COLORKEY)?;
            if !capture_excluded(hwnd) {
                return Err(Error::from_win32());
            }
            let renderer = InkRenderer::new(hwnd)?;
            let capture = exclusion
                .map(|gate| {
                    gate.register_ink(hwnd)
                        .ok_or_else(|| Error::from_hresult(windows::Win32::Foundation::E_ABORT))
                })
                .transpose()?;
            Ok((renderer, capture))
        })();
        match renderer {
            Ok((renderer, capture)) => Ok(Self {
                hwnd,
                capture,
                renderer: Some(renderer),
                frame: None,
                cutout: None,
                drawing: None,
            }),
            Err(error) => {
                let _ = DestroyWindow(hwnd);
                Err(error)
            }
        }
    }

    unsafe fn hide(&self) {
        let _ = ShowWindow(self.hwnd, SW_HIDE);
    }

    unsafe fn present(
        &mut self,
        bounds: Rect,
        bar: Option<Rect>,
        panel: HWND,
        drawing: &Drawing,
        mut active: impl FnMut() -> bool,
    ) -> bool {
        let capture = self.capture.as_ref();
        if capture.is_some_and(|guard| !guard.is_current()) {
            self.hide();
            return false;
        }
        let mut can_draw = || capture.is_none_or(|guard| guard.is_current()) && active();
        let cutout = bar.and_then(|bar| bounds.local_overlap(bar));
        if cutout.is_some_and(|clip| clip.width == bounds.width && clip.height == bounds.height) {
            self.hide();
            return true;
        }

        let frame_changed = self.frame != Some(bounds);
        let region = cutout.map(|hole| (bounds, hole));
        let cutout_changed = self.cutout != region;
        if frame_changed || cutout_changed {
            self.hide();
        }
        if cutout_changed {
            if !set_ink_cutout(self.hwnd, bounds, cutout) {
                return false;
            }
            self.cutout = region;
        }
        let size_changed = self
            .frame
            .is_none_or(|frame| (frame.width, frame.height) != (bounds.width, bounds.height));
        if size_changed || self.drawing.as_ref() != Some(drawing) {
            if self
                .renderer
                .as_mut()
                .expect("active Ink renderer")
                .draw_model(
                    bounds.width as u32,
                    bounds.height as u32,
                    drawing,
                    &mut can_draw,
                )
                .is_err()
            {
                self.hide();
                return false;
            }
            self.drawing = Some(drawing.clone());
        }
        if !can_draw() {
            // The composition may have been committed at a size we never displayed.
            self.drawing = None;
            self.hide();
            return false;
        }
        if !IsWindowVisible(self.hwnd).as_bool() {
            if SetWindowPos(
                self.hwnd,
                Some(panel),
                bounds.x,
                bounds.y,
                bounds.width,
                bounds.height,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            )
            .is_err()
            {
                self.hide();
                return false;
            }
        }
        self.frame = Some(bounds);
        true
    }
}

unsafe fn set_ink_cutout(hwnd: HWND, bounds: Rect, cutout: Option<Rect>) -> bool {
    let Some(cutout) = cutout else {
        return SetWindowRgn(hwnd, None, false) != 0;
    };
    let region = CreateRectRgn(0, 0, bounds.width, bounds.height);
    if region.is_invalid() {
        return false;
    }
    let hole = CreateRectRgn(cutout.x, cutout.y, cutout.right(), cutout.bottom());
    if !hole.is_invalid() {
        let combined = CombineRgn(Some(region), Some(region), Some(hole), RGN_DIFF);
        let _ = DeleteObject(HGDIOBJ(hole.0));
        if combined != RGN_ERROR
            && combined != NULLREGION
            && SetWindowRgn(hwnd, Some(region), false) != 0
        {
            return true;
        }
    }
    let _ = DeleteObject(HGDIOBJ(region.0));
    false
}

#[cfg(test)]
pub(crate) mod ink_cutout_tests {
    use super::*;
    use crate::live_line_ink::{Snapshot, Tracker, Update, WindowPreview, WindowUpdate};
    use crate::{picture_window::BoundWindow, video::Size};
    use serde_json::json;
    use windows::Win32::UI::HiDpi::SetThreadDpiAwarenessContext;

    pub(crate) const FIXTURE_INK_SIZE: Size = Size {
        width: 320,
        height: 240,
    };

    struct TargetWindow(HWND);

    impl Drop for TargetWindow {
        fn drop(&mut self) {
            unsafe {
                let _ = DestroyWindow(self.0);
            }
        }
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop with DirectComposition"]
    fn native_line_ink_review_reuses_canvas_after_clear() {
        unsafe {
            let instance = HINSTANCE(GetModuleHandleW(None).unwrap().0);
            register(instance, INK_REVIEW, Some(review_ink_proc)).unwrap();
            let monitor = MonitorFromPoint(POINT::default(), MONITOR_DEFAULTTOPRIMARY);
            let (work, _) = monitor_geometry(monitor).unwrap();
            let bar = TargetWindow(
                CreateWindowExW(
                    WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_LAYERED,
                    w!("BUTTON"),
                    w!("Live controls fixture"),
                    WS_POPUP | WS_VISIBLE,
                    work.x + 30,
                    work.y + 30,
                    200,
                    45,
                    None,
                    None,
                    Some(instance),
                    None,
                )
                .unwrap(),
            );
            SetLayeredWindowAttributes(bar.0, COLORREF(0), 255, LWA_ALPHA).unwrap();
            assert!(capture_excluded(bar.0));
            let exclusion = Arc::new(CaptureExclusion::new(bar.0));
            let mut review =
                InkReview::show(bar.0, Arc::clone(&exclusion), None, |next| next.is_none())
                    .unwrap();
            let hwnd = review.hwnd;
            assert_eq!(GetWindow(hwnd, GW_HWNDPREV).unwrap(), bar.0);
            let title = |hwnd| {
                let mut text = [0; 128];
                let length = GetWindowTextW(hwnd, &mut text).max(0) as usize;
                String::from_utf16(&text[..length]).unwrap()
            };
            assert!(title(hwnd).starts_with("Waiting for Ink"));
            let mut snapshot = live_window::Suggestion {
                drawing: Drawing {
                    text: Some(crate::picture_model::Label {
                        at: [0.4, 0.5],
                        value: "First".into(),
                    }),
                    ..Default::default()
                },
                response: Some("one".into()),
                completed: false,
                expires_at: Instant::now() + Duration::from_secs(5),
                window: None,
            };
            assert!(review.refresh(Some(&snapshot), true, |next| next == Some(&snapshot)));
            assert!(title(hwnd).starts_with("Drawing preview"));
            assert!(review.refresh(None, true, |next| next.is_none()));
            assert!(IsWindowVisible(hwnd).as_bool() && review.suggestion.is_none());
            assert!(title(hwnd).starts_with("Waiting for Ink"));
            snapshot.response = Some("two".into());
            snapshot.drawing.text.as_mut().unwrap().value = "Second".into();
            assert!(review.refresh(Some(&snapshot), true, |next| next == Some(&snapshot)));
            assert_eq!(review.hwnd, hwnd);
            assert!(has_capture_exclusion(hwnd));
            snapshot.response = Some("three".into());
            assert!(review.refresh(Some(&snapshot), true, |next| next.is_none()));
            assert!(review.suggestion.is_none() && title(hwnd).starts_with("Waiting for Ink"));
            assert!(review.refresh(Some(&snapshot), true, |next| next == Some(&snapshot)));
            assert_eq!(review.hwnd, hwnd);
            assert!(!review.refresh(None, false, |_| false));
            drop(review);
            assert!(
                exclusion.is_current(),
                "a normal close must retire only the canvas"
            );

            let mut review =
                InkReview::show(bar.0, Arc::clone(&exclusion), None, |next| next.is_none())
                    .unwrap();
            SetWindowDisplayAffinity(review.hwnd, WDA_NONE).unwrap();
            assert!(!review.refresh(None, true, |next| next.is_none()));
            assert!(
                exclusion.failed(),
                "an unchanged review must revoke the media gate"
            );
            assert!(capture_excluded(review.hwnd));
            assert!(
                !exclusion.is_current(),
                "restoring affinity must not reopen the share"
            );
            drop(review);
            assert!(!exclusion.is_current());

            let closing = Arc::new(CaptureExclusion::new(bar.0));
            let review =
                InkReview::show(bar.0, Arc::clone(&closing), None, |next| next.is_none()).unwrap();
            SetWindowDisplayAffinity(review.hwnd, WDA_NONE).unwrap();
            drop(review);
            assert!(
                closing.failed(),
                "closing a review with lost affinity must revoke the share"
            );

            let fixed_bar = CaptureExclusion::new(bar.0);
            assert!(fixed_bar.is_current());
            SetWindowDisplayAffinity(bar.0, WDA_NONE).unwrap();
            assert!(!fixed_bar.is_current());
            assert!(capture_excluded(bar.0));
            assert!(!fixed_bar.is_current());
        }
    }

    pub(crate) struct FixtureWindow {
        instance: HINSTANCE,
        scope: BoundWindow,
        selection: Selection,
        target: TargetWindow,
        _bar: TargetWindow,
        exclusion: Arc<CaptureExclusion>,
    }

    impl FixtureWindow {
        pub(crate) fn new() -> Result<Self> {
            Self::with_target_class(w!("BUTTON"))
        }

        fn with_target_class(class: PCWSTR) -> Result<Self> {
            unsafe {
                let instance = HINSTANCE(GetModuleHandleW(None)?.0);
                static REGISTERED: std::sync::OnceLock<()> = std::sync::OnceLock::new();
                REGISTERED.get_or_init(|| register(instance, INK, Some(ink_wndproc)).unwrap());
                let monitor = MonitorFromPoint(POINT::default(), MONITOR_DEFAULTTOPRIMARY);
                let (work, _) = monitor_geometry(monitor).unwrap();
                let target = TargetWindow(CreateWindowExW(
                    WS_EX_TOPMOST | WS_EX_NOACTIVATE,
                    class,
                    w!("Skydive Live Ink target"),
                    WS_POPUP | WS_VISIBLE,
                    work.x + 30,
                    work.y + 30,
                    FIXTURE_INK_SIZE.width as i32,
                    FIXTURE_INK_SIZE.height as i32,
                    None,
                    None,
                    Some(instance),
                    None,
                )?);
                let mut pid = 0;
                let thread = GetWindowThreadProcessId(target.0, Some(&mut pid));
                assert_eq!(pid, std::process::id());
                let (scope, selection) = BoundWindow::pin(
                    Window {
                        hwnd: target.0,
                        pid,
                        thread,
                    },
                    monitor,
                )?
                .expect("owned target must support a WGC binding");
                let size = selection.item().Size()?;
                let bounds = scope.bounds;
                let expected = (
                    FIXTURE_INK_SIZE.width as i32,
                    FIXTURE_INK_SIZE.height as i32,
                );
                assert_eq!((bounds.width, bounds.height), expected);
                assert_eq!((size.Width, size.Height), expected);
                let bar = TargetWindow(CreateWindowExW(
                    WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_NOACTIVATE,
                    w!("STATIC"),
                    w!("Skydive Live controls fixture"),
                    WS_POPUP,
                    work.x,
                    work.y,
                    64,
                    32,
                    None,
                    None,
                    Some(instance),
                    None,
                )?);
                SetLayeredWindowAttributes(bar.0, COLORREF(0), 255, LWA_ALPHA)?;
                SetWindowPos(
                    bar.0,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
                )?;
                assert!(capture_excluded(bar.0));
                let exclusion = Arc::new(CaptureExclusion::new(bar.0));

                Ok(Self {
                    instance,
                    scope,
                    selection,
                    target,
                    _bar: bar,
                    exclusion,
                })
            }
        }

        fn current(&self) -> bool {
            self.selection.matches_window(self.scope)
                && !self.selection.closed.load(Ordering::Acquire)
                && self.scope.is_current()
        }

        pub(crate) fn overlay(&self) -> Result<FixtureOverlay<'_>> {
            live_window::Source::window(self.scope, &self.selection)
                .map_err(|_| Error::from_hresult(windows::Win32::Foundation::E_ABORT))?;
            Ok(FixtureOverlay {
                target: self,
                layer: unsafe {
                    InkOverlay::new(self.instance, w!("Skydive Live Ink"), Some(&self.exclusion))?
                },
            })
        }

        pub(crate) fn hosted_ink(&self) -> FixtureInkHost<'_> {
            FixtureInkHost {
                target: self,
                host: WindowInkHost::default(),
            }
        }
    }

    mod ink_capture_test;

    pub(crate) struct FixtureInkHost<'a> {
        target: &'a FixtureWindow,
        host: WindowInkHost,
    }

    impl FixtureInkHost<'_> {
        fn suggestion(
            snapshot: &Snapshot,
            window: Option<live_window::VerifiedWindowInk>,
        ) -> live_window::Suggestion {
            live_window::Suggestion {
                drawing: snapshot.drawing.clone(),
                response: Some(snapshot.response.clone()),
                completed: snapshot.completed,
                expires_at: snapshot.expires_at,
                window,
            }
        }

        fn refresh(
            &mut self,
            suggestion: Option<&live_window::Suggestion>,
            response: Option<&str>,
            ready: bool,
        ) {
            unsafe {
                self.host.refresh(
                    suggestion,
                    response,
                    (self.target._bar.0, None),
                    &self.target.exclusion,
                    &mut None,
                    || {
                        if !ready || self.target.selection.closed.load(Ordering::Acquire) {
                            return None;
                        }
                        let scope = self.target.scope;
                        Some((scope, scope.visible_live_bounds()?))
                    },
                );
            }
        }

        pub(crate) fn rejects_unverified(&mut self, binding: u64, snapshot: &Snapshot) -> bool {
            let suggestion = Self::suggestion(snapshot, None);
            self.refresh(Some(&suggestion), Some(&snapshot.response), true);
            if self.visible() {
                return false;
            }
            let Ok((wrong_pin, _)) = (unsafe { Selection::for_window(self.target.scope) }) else {
                return false;
            };
            let suggestion = Self::suggestion(
                snapshot,
                Some(live_window::VerifiedWindowInk {
                    source: wrong_pin,
                    observation: binding,
                }),
            );
            self.refresh(Some(&suggestion), Some(&snapshot.response), true);
            if self.visible() {
                return false;
            }
            let suggestion = Self::suggestion(
                snapshot,
                Some(live_window::VerifiedWindowInk {
                    source: self.target.scope,
                    observation: binding,
                }),
            );
            self.refresh(Some(&suggestion), Some("wrong-response"), true);
            !self.visible()
        }

        pub(crate) fn apply(
            &mut self,
            binding: u64,
            event: &Update,
            ready: bool,
            current_response: Option<&str>,
        ) -> bool {
            match event {
                Update::Clear => self.host.clear(Some(binding)),
                Update::Preview(snapshot) => {
                    let suggestion = Self::suggestion(
                        snapshot,
                        Some(live_window::VerifiedWindowInk {
                            source: self.target.scope,
                            observation: binding,
                        }),
                    );
                    self.refresh(Some(&suggestion), current_response, ready);
                }
            }
            self.visible()
        }

        pub(crate) fn revoke_capture(&mut self, response: &str) {
            self.target.selection.closed.store(true, Ordering::Release);
            self.refresh(None, Some(response), true);
        }

        pub(crate) fn follow_translation(&mut self, response: &str) -> Result<bool> {
            let bounds = self.target.scope.bounds;
            let next = Rect {
                x: bounds.x - 18,
                y: bounds.y - 12,
                ..bounds
            };
            unsafe {
                SetWindowPos(
                    self.target.target.0,
                    None,
                    next.x,
                    next.y,
                    0,
                    0,
                    SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSIZE,
                )?;
                DwmFlush()?;
                self.refresh(None, Some(response), true);
                let Some(active) = self.host.active.as_ref() else {
                    return Ok(false);
                };
                let mut actual = RECT::default();
                GetWindowRect(active.overlay.hwnd, &mut actual)?;
                Ok(self.visible()
                    && as_rect(actual) == Some(next)
                    && window_rect(self.target.scope.window()) == Some(next))
            }
        }

        pub(crate) fn visible(&self) -> bool {
            self.host
                .active
                .as_ref()
                .is_some_and(|active| unsafe { IsWindowVisible(active.overlay.hwnd).as_bool() })
        }

        pub(crate) fn identity(&self) -> Option<usize> {
            self.host
                .active
                .as_ref()
                .map(|active| active.overlay.hwnd.0 as usize)
        }

        pub(crate) fn drawing(&self) -> Option<&Drawing> {
            self.host.active.as_ref()?.overlay.drawing.as_ref()
        }

        pub(crate) fn is_above_target(&self) -> bool {
            let Some(active) = &self.host.active else {
                return false;
            };
            let mut hwnd = active.overlay.hwnd;
            while let Ok(next) = unsafe { GetWindow(hwnd, GW_HWNDNEXT) } {
                if next == self.target.target.0 {
                    return true;
                }
                hwnd = next;
            }
            false
        }
    }

    pub(crate) struct FixtureOverlay<'a> {
        target: &'a FixtureWindow,
        layer: InkOverlay,
    }

    impl FixtureOverlay<'_> {
        pub(crate) fn present(
            &mut self,
            drawing: &Drawing,
            mut active: impl FnMut() -> bool,
        ) -> bool {
            unsafe {
                self.layer.present(
                    self.target.scope.bounds,
                    None,
                    HWND_TOPMOST,
                    drawing,
                    || active() && self.target.current(),
                )
            }
        }

        pub(crate) fn visible(&self) -> bool {
            unsafe { IsWindowVisible(self.layer.hwnd).as_bool() }
        }
    }

    #[test]
    #[ignore = "requires a Windows desktop for native child HWNDs"]
    fn native_toolbar_controls_wrap_without_overlap() -> Result<()> {
        unsafe {
            let instance = HINSTANCE(GetModuleHandleW(None)?.0);
            let frame = Rect {
                x: 64,
                y: 64,
                width: 1280,
                height: 186,
            };
            let bar = TargetWindow(CreateWindowExW(
                WS_EX_NOACTIVATE,
                w!("STATIC"),
                w!(""),
                WS_POPUP,
                frame.x,
                frame.y,
                frame.width,
                frame.height,
                None,
                None,
                Some(instance),
                None,
            )?);
            let status = child(bar.0, 0, w!("STATIC"), w!(""), 0, 0, 0, 0)?;
            let mut buttons = Vec::new();
            for (index, text) in [
                w!("Left"),
                w!("Center"),
                w!("Right"),
                w!("Pause Live"),
                w!("Cancel response"),
                w!("Close"),
                w!("Type…"),
                w!("Stop Live"),
                w!("Mic off"),
                w!("Review Ink"),
                w!("Mute voice"),
            ]
            .into_iter()
            .enumerate()
            {
                buttons.push(child(bar.0, index + 1, w!("BUTTON"), text, 0, 0, 0, 0)?);
            }
            assert!(layout_controls(status, buttons.iter().copied(), frame, 192));
            let mut bounds = Vec::<Rect>::new();
            for button in buttons {
                let mut rect = RECT::default();
                GetWindowRect(button, &mut rect)?;
                let rect = as_rect(rect).unwrap();
                assert!(rect.width >= scale(100, 192));
                assert_eq!(frame.intersection(rect), Some(rect));
                assert!(bounds
                    .iter()
                    .all(|other| other.intersection(rect).is_none()));
                bounds.push(rect);
            }
            assert_eq!(bounds[5].y, bounds[0].y);
            assert!(bounds[7].y > bounds[0].y);
            Ok(())
        }
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop with Graphics Capture and DirectComposition"]
    fn native_live_ink_overlay() {
        h264::with_capture_apartment(|| unsafe {
            let previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            assert!(!previous.0.is_null());
            let result = test_bound_overlay();
            let _ = SetThreadDpiAwarenessContext(previous);
            result
        })
        .unwrap();
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop with Graphics Capture and DirectComposition"]
    fn native_picture_ink_rechecks_target_before_presentation() {
        h264::with_capture_apartment(|| unsafe {
            let previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            assert!(!previous.0.is_null());
            let result = test_picture_ink_presentation();
            let _ = SetThreadDpiAwarenessContext(previous);
            result
        })
        .unwrap();
    }

    unsafe fn test_picture_ink_presentation() -> Result<()> {
        let fixture = FixtureWindow::new()?;
        let bounds = fixture.scope.bounds;
        let moved = Rect {
            x: bounds.x + 10,
            ..bounds
        };
        let drawing = Drawing {
            arrow: Some(crate::picture_model::Span {
                from: [0.2, 0.2],
                to: [0.5, 0.5],
            }),
            ..Drawing::default()
        };
        let create = || {
            let (binding, selected) = Selection::for_window(fixture.scope)?;
            PlacedInk::new(
                fixture.instance,
                Mark {
                    binding,
                    drawing: drawing.clone(),
                    selected,
                    present_by: Instant::now() + Duration::from_secs(5),
                },
            )
        };
        let place = |bounds: Rect| {
            SetWindowPos(
                fixture.target.0,
                None,
                bounds.x,
                bounds.y,
                bounds.width,
                bounds.height,
                SWP_NOACTIVATE | SWP_NOZORDER,
            )?;
            DwmFlush()
        };

        for cutover in [2, 3] {
            let mut layer = create()?;
            let mut resolved = 0;
            assert!(!layer.refresh(None, HWND_TOPMOST, |window| {
                resolved += 1;
                if resolved == cutover {
                    place(moved).unwrap();
                }
                picture_ink_bounds(window)
            }));
            assert_eq!(resolved, cutover);
            assert_eq!(layer.overlay.drawing.is_some(), cutover == 3);
            assert!(
                layer.overlay.frame.is_none() && !IsWindowVisible(layer.overlay.hwnd).as_bool()
            );
            place(bounds)?;
        }

        let mut expired = create()?;
        let deadline = Instant::now() + Duration::from_millis(200);
        expired.mark.present_by = deadline;
        let mut resolved = 0;
        assert!(!expired.refresh(None, HWND_TOPMOST, |window| {
            resolved += 1;
            if resolved == 2 {
                std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
            }
            picture_ink_bounds(window)
        }));
        assert_eq!(resolved, 2);
        assert!(!IsWindowVisible(expired.overlay.hwnd).as_bool());

        let mut layer = create()?;
        assert!(layer.refresh(None, HWND_TOPMOST, picture_ink_bounds));
        assert_eq!(layer.overlay.frame, Some(bounds));
        let hwnd = layer.overlay.hwnd;
        let bar = Rect {
            width: 30,
            height: 30,
            ..bounds
        };
        let mut resolved = 0;
        assert!(layer.refresh(Some(bar), HWND_TOPMOST, |window| {
            resolved += 1;
            if resolved == 2 {
                place(moved).unwrap();
            }
            picture_ink_bounds(window)
        }));
        assert_eq!(resolved, 2);
        assert!(!IsWindowVisible(hwnd).as_bool());
        assert!(layer.refresh(None, HWND_TOPMOST, picture_ink_bounds));
        assert_eq!(layer.overlay.hwnd, hwnd);
        assert_eq!(layer.overlay.frame, Some(moved));
        assert!(IsWindowVisible(hwnd).as_bool());
        let region = CreateRectRgn(0, 0, 0, 0);
        assert!(!region.is_invalid());
        assert_eq!(GetWindowRgn(hwnd, region), RGN_ERROR);
        let _ = DeleteObject(HGDIOBJ(region.0));

        let clipped_bar = Rect { x: moved.x, ..bar };
        assert!(layer.refresh(Some(clipped_bar), HWND_TOPMOST, picture_ink_bounds));
        place(Rect {
            width: moved.width + 20,
            ..moved
        })?;
        let mut resolved = 0;
        assert!(layer.refresh(Some(clipped_bar), HWND_TOPMOST, |window| {
            resolved += 1;
            if resolved == 3 {
                place(moved).unwrap();
            }
            picture_ink_bounds(window)
        }));
        assert_eq!(resolved, 3);
        assert!(!IsWindowVisible(hwnd).as_bool());
        let mut resolved = 0;
        assert!(layer.refresh(Some(clipped_bar), HWND_TOPMOST, |window| {
            resolved += 1;
            picture_ink_bounds(window)
        }));
        assert_eq!(
            resolved, 3,
            "must commit the restored surface again before showing"
        );
        assert_eq!(layer.overlay.frame, Some(moved));
        let region = CreateRectRgn(0, 0, 0, 0);
        assert!(!region.is_invalid());
        let mut clip_bounds = RECT::default();
        let has_region = GetWindowRgn(hwnd, region) != RGN_ERROR;
        let has_bounds = GetRgnBox(region, &mut clip_bounds) != RGN_ERROR;
        let _ = DeleteObject(HGDIOBJ(region.0));
        assert!(has_region && has_bounds);
        assert_eq!(clip_bounds.right, moved.width);

        layer.mark.selected.closed.store(true, Ordering::Release);
        assert!(!layer.refresh(None, HWND_TOPMOST, picture_ink_bounds));
        assert!(!IsWindowVisible(hwnd).as_bool());
        Ok(())
    }

    unsafe fn test_bound_overlay() -> Result<()> {
        let fixture = FixtureWindow::new()?;
        let instance = fixture.instance;
        let bounds = fixture.scope.bounds;

        let now = Instant::now();
        let mut tracker = Tracker::default();
        tracker.set_available(true);
        tracker.receive(
            &json!({"type":"response.created", "response":{"id":"ink"}}),
            now,
        );
        let mut receive = |id, delta| {
            tracker
                .receive(
                    &json!({
                        "type":"response.text.delta", "response_id":"ink", "item_id":"item",
                        "output_index":0, "content_index":0, "event_id":id, "delta":delta
                    }),
                    now,
                )
                .unwrap()
        };
        let first = receive(
            "first",
            "skydive-lines/1\nPEN p1\nPOINT p1 2500 2500 400 0\n",
        );
        let second = receive("second", "POINT p1 7500 6500 800 20\nEND p1\nLABEL 5000 4000 \"Export\"\nARROW 2800 3000 5000 4000\n");
        let Update::Preview(first_snapshot) = &first else {
            panic!("missing first point")
        };
        let Update::Preview(second_snapshot) = &second else {
            panic!("missing second point")
        };
        assert!(!first_snapshot.completed && !second_snapshot.completed);

        let allowed = || fixture.current();
        let show = |overlay: &mut InkOverlay,
                    preview: &mut WindowPreview,
                    binding,
                    update: &Update,
                    bar| {
            match preview.update(binding, update, Instant::now(), allowed()) {
                WindowUpdate::Draw(drawing) => {
                    let rendered = overlay.present(bounds, bar, HWND_TOPMOST, drawing, || {
                        preview.active_at(Instant::now(), allowed())
                    });
                    assert!(rendered || !preview.active_at(Instant::now(), allowed()));
                    if IsWindowVisible(overlay.hwnd).as_bool() {
                        assert_eq!(overlay.drawing.as_ref(), Some(drawing));
                    }
                }
                WindowUpdate::Retire => overlay.hide(),
                WindowUpdate::Ignore => {}
            }
            IsWindowVisible(overlay.hwnd).as_bool()
        };

        let foreground = GetForegroundWindow();
        let mut overlay =
            InkOverlay::new(instance, w!("Skydive Live Ink"), Some(&fixture.exclusion))?;
        assert!(!IsWindowVisible(overlay.hwnd).as_bool());
        assert!(
            fixture.overlay().is_err(),
            "each share owns a single Ink surface"
        );
        assert!(
            !overlay.present(bounds, None, HWND_TOPMOST, &first_snapshot.drawing, || {
                false
            })
        );
        assert!(overlay.drawing.is_none() && !IsWindowVisible(overlay.hwnd).as_bool());
        let mut preview = WindowPreview::new(2, first_snapshot);
        assert!(show(&mut overlay, &mut preview, 2, &first, None));
        let hwnd = overlay.hwnd;
        let styles = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let passive = (WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE).0;
        assert_eq!(styles & passive, passive);
        let mut affinity = 0;
        GetWindowDisplayAffinity(hwnd, &mut affinity)?;
        assert_eq!(affinity, WDA_EXCLUDEFROMCAPTURE.0);
        assert_eq!(GetForegroundWindow(), foreground);
        assert!(show(&mut overlay, &mut preview, 2, &second, None));
        assert_eq!(overlay.hwnd, hwnd);
        let label = second_snapshot
            .drawing
            .text
            .as_ref()
            .expect("fixture label");
        let hit = POINT {
            x: bounds.x + (label.at[0] * bounds.width as f32) as i32 + 20,
            y: bounds.y + (label.at[1] * bounds.height as f32) as i32 + 14,
        };
        verify_overlay_hit(instance, hwnd, fixture.target.0, hit)?;
        let bar = Rect {
            x: bounds.x + 30,
            y: bounds.y,
            width: 100,
            height: 40,
        };
        assert!(show(&mut overlay, &mut preview, 2, &second, Some(bar)));
        let region = CreateRectRgn(0, 0, 0, 0);
        let cutout = GetWindowRgn(hwnd, region) != RGN_ERROR
            && !PtInRegion(region, 31, 1).as_bool()
            && PtInRegion(region, 29, 1).as_bool();
        let _ = DeleteObject(HGDIOBJ(region.0));
        assert!(cutout);
        assert!(!show(&mut overlay, &mut preview, 2, &second, Some(bounds)));
        assert!(show(&mut overlay, &mut preview, 2, &second, None));
        assert!(show(&mut overlay, &mut preview, 1, &Update::Clear, None));
        assert!(!show(&mut overlay, &mut preview, 2, &Update::Clear, None));
        assert!(!show(&mut overlay, &mut preview, 2, &second, None));
        drop(overlay);
        assert!(fixture.exclusion.is_current());

        let mut overlay = InkOverlay::new(
            instance,
            w!("Skydive Live Ink move"),
            Some(&fixture.exclusion),
        )?;
        let mut moved = WindowPreview::new(3, second_snapshot);
        assert!(show(&mut overlay, &mut moved, 3, &second, None));
        let place = |x| {
            SetWindowPos(
                fixture.target.0,
                None,
                x,
                bounds.y,
                bounds.width,
                bounds.height,
                SWP_NOACTIVATE | SWP_NOZORDER,
            )
        };
        place(bounds.x + 10)?;
        DwmFlush()?;
        assert!(!allowed());
        assert!(!show(&mut overlay, &mut moved, 2, &Update::Clear, None));
        place(bounds.x)?;
        DwmFlush()?;
        assert!(allowed());
        assert!(!show(&mut overlay, &mut moved, 3, &second, None));
        drop(overlay);

        let mut overlay = InkOverlay::new(
            instance,
            w!("Skydive Live Ink expiry"),
            Some(&fixture.exclusion),
        )?;
        let idle = Snapshot {
            expires_at: Instant::now() + Duration::from_secs(1),
            ..first_snapshot.clone()
        };
        let mut preview = WindowPreview::new(4, &idle);
        let idle_update = Update::Preview(idle.clone());
        assert!(show(&mut overlay, &mut preview, 4, &idle_update, None));
        let timeout = idle
            .expires_at
            .saturating_duration_since(Instant::now())
            .as_millis() as u32
            + 1;
        assert_ne!(SetTimer(Some(overlay.hwnd), 1, timeout, None), 0);
        let limit = Instant::now() + Duration::from_secs(3);
        let mut msg = MSG::default();
        while IsWindowVisible(overlay.hwnd).as_bool() && Instant::now() < limit {
            while PeekMessageW(&mut msg, Some(overlay.hwnd), 0, 0, PM_REMOVE).as_bool() {
                if msg.message == WM_TIMER && msg.wParam.0 == 1 {
                    if !preview.active_at(Instant::now(), allowed()) {
                        let _ = KillTimer(Some(overlay.hwnd), 1);
                        overlay.hide();
                    }
                } else {
                    DispatchMessageW(&msg);
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!IsWindowVisible(overlay.hwnd).as_bool());
        assert!(!show(&mut overlay, &mut preview, 4, &idle_update, None));
        drop(overlay);

        let mut overlay = fixture.overlay()?;
        assert!(overlay.present(&second_snapshot.drawing, || true));
        SetWindowDisplayAffinity(overlay.layer.hwnd, WDA_NONE)?;
        assert!(!overlay.present(&second_snapshot.drawing, || true));
        assert!(!overlay.visible() && fixture.exclusion.failed());
        assert!(capture_excluded(overlay.layer.hwnd));
        assert!(!overlay.present(&second_snapshot.drawing, || true));
        drop(overlay);
        assert!(fixture.overlay().is_err());
        Ok(())
    }

    unsafe fn verify_overlay_hit(
        instance: HINSTANCE,
        overlay: HWND,
        target: HWND,
        point: POINT,
    ) -> Result<()> {
        DwmFlush()?;
        assert_eq!(GetWindow(overlay, GW_HWNDNEXT)?, target);
        assert_eq!(
            WindowFromPoint(point),
            target,
            "annotated window should receive the hit"
        );
        let control = TargetWindow(CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_NOACTIVATE,
            w!("BUTTON"),
            w!("Skydive Ink hit-test control"),
            WS_POPUP | WS_VISIBLE,
            point.x - 20,
            point.y - 20,
            40,
            40,
            None,
            None,
            Some(instance),
            None,
        )?);
        DwmFlush()?;
        assert_eq!(
            WindowFromPoint(point),
            control.0,
            "interactive control must receive the hit"
        );
        drop(control);
        DwmFlush()?;
        assert_eq!(
            WindowFromPoint(point),
            target,
            "restored overlay must remain click-through"
        );
        Ok(())
    }

    #[test]
    fn hidden_window_region_excludes_the_bar_and_can_be_cleared() {
        unsafe {
            let bounds = Rect {
                x: 0,
                y: 0,
                width: 200,
                height: 120,
            };
            let hwnd = CreateWindowExW(
                WS_EX_NOACTIVATE,
                w!("STATIC"),
                w!("Skydive cutout test"),
                WS_POPUP,
                0,
                0,
                bounds.width,
                bounds.height,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let region = CreateRectRgn(0, 0, 0, 0);
            let cutout = Rect {
                x: 25,
                y: 10,
                width: 100,
                height: 30,
            };
            let applied = set_ink_cutout(hwnd, bounds, Some(cutout));
            let read = GetWindowRgn(hwnd, region) != RGN_ERROR;
            let inside_hole = PtInRegion(region, 26, 11).as_bool();
            let outside_hole = PtInRegion(region, 124, 40).as_bool();
            let cleared =
                set_ink_cutout(hwnd, bounds, None) && GetWindowRgn(hwnd, region) == RGN_ERROR;
            let _ = DeleteObject(HGDIOBJ(region.0));
            let _ = DestroyWindow(hwnd);
            assert!(applied && read && !inside_hole && outside_hole && cleared);
        }
    }
}

impl Drop for InkOverlay {
    fn drop(&mut self) {
        drop(self.capture.take());
        self.renderer.take();
        unsafe {
            let _ = DestroyWindow(self.hwnd);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Target {
    monitor: HMONITOR,
    window: Option<Window>,
}

unsafe fn window_at(point: POINT) -> Option<Window> {
    let hwnd = GetAncestor(WindowFromPoint(point), GA_ROOT);
    let mut pid = 0;
    let thread = GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if hwnd.0.is_null() || pid == 0 || pid == std::process::id() {
        return None;
    }
    let window = Window { hwnd, pid, thread };
    window_rect(window).map(|_| window)
}

unsafe fn sample_target() -> Option<Target> {
    let mut point = POINT::default();
    GetCursorPos(&mut point).ok()?;
    let root = GetAncestor(WindowFromPoint(point), GA_ROOT);
    let mut pid = 0;
    GetWindowThreadProcessId(root, Some(&mut pid));
    if pid == std::process::id() {
        return None;
    }
    let monitor = MonitorFromPoint(point, MONITOR_DEFAULTTONULL);
    (!monitor.0.is_null()).then(|| Target {
        monitor,
        window: window_at(point),
    })
}

pub(crate) fn window_rect(window: Window) -> Option<Rect> {
    unsafe {
        let hwnd = window.hwnd;
        if !window.has_same_owner() || !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool()
        {
            return None;
        }
        let mut cloaked = 0u32;
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4).ok()?;
        if cloaked != 0 {
            return None;
        }
        let mut rect = RECT::default();
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
        .is_err()
        {
            GetWindowRect(hwnd, &mut rect).ok()?;
        }
        as_rect(rect)
    }
}

pub(crate) unsafe fn unobscured(window: Window, frame: Rect) -> bool {
    let own_pid = std::process::id();
    let mut hwnd = window.hwnd;
    while let Ok(above) = GetWindow(hwnd, GW_HWNDPREV) {
        let mut pid = 0;
        let thread = GetWindowThreadProcessId(above, Some(&mut pid));
        if pid != 0
            && pid != own_pid
            && window_rect(Window {
                hwnd: above,
                pid,
                thread,
            })
            .is_some_and(|bounds| bounds.intersection(frame).is_some())
        {
            return false;
        }
        hwnd = above;
    }
    true
}

pub(crate) unsafe fn monitor_geometry(monitor: HMONITOR) -> Option<(Rect, u32)> {
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !GetMonitorInfoW(monitor, &mut info).as_bool() {
        return None;
    }
    let (mut dpi, mut y_dpi) = (96, 96);
    GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi, &mut y_dpi).ok()?;
    Some((as_rect(info.rcWork)?, dpi))
}

fn as_rect(rect: RECT) -> Option<Rect> {
    let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
    (width > 0 && height > 0).then_some(Rect {
        x: rect.left,
        y: rect.top,
        width,
        height,
    })
}

pub(crate) unsafe fn capture_excluded(hwnd: HWND) -> bool {
    SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE).is_ok() && has_capture_exclusion(hwnd)
}

unsafe fn place_window(hwnd: HWND, frame: Rect) -> Result<()> {
    SetWindowPos(
        hwnd,
        Some(HWND_TOPMOST),
        frame.x,
        frame.y,
        frame.width,
        frame.height,
        SWP_NOACTIVATE | SWP_SHOWWINDOW,
    )
}

unsafe fn layout_controls(
    status: HWND,
    buttons: impl Iterator<Item = HWND> + Clone,
    frame: Rect,
    dpi: u32,
) -> bool {
    let count = buttons.clone().count() as i32;
    let Some(layout) = PanelLayout::new(frame.width, frame.height, count, dpi) else {
        return false;
    };
    let place = |window, rect: Rect| {
        MoveWindow(window, rect.x, rect.y, rect.width, rect.height, true).is_ok()
    };
    place(status, layout.status)
        && buttons
            .enumerate()
            .all(|(i, button)| place(button, layout.button(i as i32)))
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

unsafe fn register(instance: HINSTANCE, name: PCWSTR, proc: WNDPROC) -> Result<()> {
    let class = WNDCLASSW {
        hInstance: instance,
        lpszClassName: name,
        lpfnWndProc: proc,
        hCursor: LoadCursorW(None, IDC_ARROW)?,
        hbrBackground: HBRUSH((COLOR_WINDOW.0 + 1) as usize as *mut _),
        ..Default::default()
    };
    if RegisterClassW(&class) == 0 {
        Err(Error::from_win32())
    } else {
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) unsafe fn child(
    parent: HWND,
    id: usize,
    class: PCWSTR,
    title: PCWSTR,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) -> Result<HWND> {
    let tab = if id == 0 { WINDOW_STYLE(0) } else { WS_TABSTOP };
    let hwnd = CreateWindowExW(
        WINDOW_EX_STYLE(0),
        class,
        title,
        WS_CHILD | WS_VISIBLE | tab,
        x,
        y,
        w,
        h,
        Some(parent),
        Some(HMENU(id as *mut _)),
        None,
        None,
    )?;
    let font = GetStockObject(DEFAULT_GUI_FONT);
    SendMessageW(
        hwnd,
        WM_SETFONT,
        Some(WPARAM(font.0 as usize)),
        Some(LPARAM(1)),
    );
    Ok(hwnd)
}

unsafe extern "system" fn wndproc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_CLOSE => {
            screens::invalidate();
            PostQuitMessage(0);
            LRESULT(0)
        }
        WM_COMMAND if wparam.0 >> 16 == 0 => {
            let _ = PostMessageW(Some(hwnd), COMMAND, wparam, LPARAM(0));
            LRESULT(0)
        }
        WM_WTSSESSION_CHANGE => {
            screens::invalidate();
            let _ = PostMessageW(Some(hwnd), SESSION_CHANGED, wparam, LPARAM(0));
            LRESULT(0)
        }
        WM_CAPTURECHANGED => {
            let _ = PostMessageW(Some(hwnd), DRAG_CAPTURE_LOST, WPARAM(0), LPARAM(0));
            LRESULT(0)
        }
        WM_DISPLAYCHANGE => {
            screens::invalidate();
            let _ = PostMessageW(Some(hwnd), DISPLAY_CHANGED, WPARAM(0), LPARAM(0));
            LRESULT(0)
        }
        WM_DEVICECHANGE if wparam.0 == DBT_DEVNODES_CHANGED as usize => {
            screens::invalidate();
            let _ = PostMessageW(Some(hwnd), DISPLAY_CHANGED, WPARAM(0), LPARAM(0));
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe extern "system" fn ink_wndproc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_ERASEBKGND {
        return LRESULT(1);
    }
    if message != WM_PAINT {
        return DefWindowProcW(hwnd, message, wparam, lparam);
    }
    let mut paint = PAINTSTRUCT::default();
    let dc = BeginPaint(hwnd, &mut paint);
    let mut rect = RECT::default();
    if GetClientRect(hwnd, &mut rect).is_ok() {
        let key = CreateSolidBrush(KEY_COLOR);
        FillRect(dc, &rect, key);
        let _ = DeleteObject(key.into());
    }
    let _ = EndPaint(hwnd, &paint);
    LRESULT(0)
}
