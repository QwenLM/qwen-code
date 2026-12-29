use crate::{
    canvas,
    capture::{local_desktop, qpc_as_timespan, CaptureExclusion, Selection},
    geometry::Rect,
    h264::{self, RawStream, Stream},
    live_audio::{
        fresh as fresh_audio, MicGate, MicStatus, PlaybackGate, PlaybackInput, PlaybackPacket,
        RoomPlaybackPacket, MAX_AGE as AUDIO_MAX_AGE, PLAYBACK_QUEUE,
    },
    live_finish::{self, LiveError, SignalRejection},
    live_ink,
    live_peer::LivePeer,
    microphone::MicRun,
    picture_model::{Drawing, Route},
    picture_window::{BoundWindow, WorkerConfig},
    room_peer, screens,
    speaker::Speaker,
    task_store::Outcome,
    task_vault::Vault,
    text_dialog,
    video::{baseline_profile, contains_idr, nal_units, FrameClock, Size, MAX_FRAME_AGE},
    worker_pipe::WorkerPipe,
};
use serde::{Deserialize, Serialize};
use std::{
    cell::Cell,
    future::Future,
    io,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender, SyncSender},
        Arc, Mutex, OnceLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tokio::time;
use windows::{
    core::{Error, PCWSTR},
    Graphics::Capture::GraphicsCaptureItem,
    Win32::{
        Foundation::{E_ABORT, E_FAIL, HWND},
        UI::WindowsAndMessaging::{MessageBoxW, IDNO, IDYES, MB_DEFBUTTON2, MB_YESNOCANCEL},
    },
};

const MODEL: &str = "qwen3.8-omni-flash-realtime";

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Reply {
    Routes { routes: Vec<Route> },
    Answer { sdp: String },
    Rejected { reason: SignalRejection },
}

#[derive(Serialize)]
struct Offer<'a> {
    kind: &'static str,
    model: &'a str,
    endpoint: &'a str,
    sdp: String,
}

pub(crate) enum Event {
    Routes {
        routes: Vec<Route>,
        note: Option<String>,
    },
    Sharing,
    SwitchingDisplay,
    PlaybackUnavailable,
    Text {
        value: String,
        response_id: Option<String>,
    },
    ResponseTarget(Option<String>),
    CancellationSettled(bool),
}

#[derive(Default)]
struct Suggestions {
    current: Mutex<Option<Suggestion>>,
    active: OnceLock<Arc<dyn Fn() -> bool + Send + Sync>>,
}

#[derive(Clone, PartialEq)]
pub(crate) struct Suggestion {
    pub(crate) drawing: Drawing,
    pub(crate) response: Option<String>,
    pub(crate) completed: bool,
    pub(crate) expires_at: Instant,
    pub(crate) window: Option<VerifiedWindowInk>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct VerifiedWindowInk {
    pub(crate) source: BoundWindow,
    pub(crate) observation: u64,
}

impl Suggestions {
    fn update(&self, update: live_ink::Update) {
        if let Ok(mut entry) = self.current.lock() {
            *entry = match update {
                live_ink::Update::Clear => None,
                live_ink::Update::Preview { drawing, .. } => Some(Suggestion {
                    drawing,
                    response: None,
                    completed: true,
                    expires_at: Instant::now() + Duration::from_secs(15),
                    window: None,
                }),
                live_ink::Update::LinePreview(snapshot) => Some(Suggestion {
                    drawing: snapshot.drawing,
                    response: Some(snapshot.response),
                    completed: snapshot.completed,
                    expires_at: snapshot.expires_at,
                    window: None,
                }),
            };
        }
    }

    fn latest(&self) -> Option<Suggestion> {
        let current = self.current.lock().ok()?.clone()?;
        (Instant::now() < current.expires_at && self.active.get()?()).then_some(current)
    }
}

pub(crate) enum Source {
    Picker {
        item: GraphicsCaptureItem,
        closed: Arc<AtomicBool>,
        size: Size,
    },
    Window {
        binding: BoundWindow,
        item: GraphicsCaptureItem,
        closed: Arc<AtomicBool>,
        size: Size,
        following: AtomicBool,
    },
    Displays(Arc<screens::Scope>),
}

impl Source {
    pub(crate) fn picker(selection: &Selection) -> io::Result<Self> {
        if selection.is_pinned() {
            return Err(unavailable());
        }
        let item = selection.item().clone();
        let size = h264::item_size(&item).map_err(io::Error::other)?;
        Ok(Self::Picker {
            item,
            closed: Arc::clone(&selection.closed),
            size,
        })
    }

    pub(crate) fn window(binding: BoundWindow, selection: &Selection) -> io::Result<Self> {
        if !selection.matches_window(binding)
            || selection.closed.load(Ordering::Acquire)
            || !binding.is_current()
        {
            return Err(unavailable());
        }
        let size = h264::item_size(selection.item()).map_err(io::Error::other)?;
        if size.width != binding.bounds.width as usize
            || size.height != binding.bounds.height as usize
        {
            return Err(unavailable());
        }
        Ok(Self::Window {
            binding,
            item: selection.item().clone(),
            closed: Arc::clone(&selection.closed),
            size,
            following: AtomicBool::new(false),
        })
    }

    fn capture_size(&self) -> Size {
        match self {
            Self::Picker { size, .. } | Self::Window { size, .. } => *size,
            Self::Displays(_) => canvas::SIZE,
        }
    }

    fn describe(&self) -> io::Result<(String, Option<String>)> {
        let (item, size, kind) = match self {
            Self::Picker { item, size, .. } => (item, size, "Windows picker selection"),
            Self::Window { item, size, .. } => (item, size, "Window under Skydive"),
            Self::Displays(scope) => return Ok((scope.describe(), None)),
        };
        let name = clean_name(
            &item
                .DisplayName()
                .map_err(io::Error::other)?
                .to_string_lossy(),
        );
        let dimensions = format!("{} × {}", size.width, size.height);
        let description = if name.is_empty() {
            format!("{kind} ({dimensions})")
        } else {
            format!("{kind}\n{name} ({dimensions})")
        };
        let window_name = matches!(self, Self::Window { .. }).then(|| {
            if name.is_empty() {
                kind.into()
            } else {
                name
            }
        });
        Ok((description, window_name))
    }

    fn is_active(&self) -> bool {
        match self {
            Self::Picker { closed, .. } => !closed.load(Ordering::Acquire),
            Self::Window {
                binding,
                closed,
                following,
                ..
            } => {
                if closed.load(Ordering::Acquire) {
                    return false;
                }
                let valid = if following.load(Ordering::Acquire) {
                    binding.live_bounds().is_some()
                } else {
                    binding.matches_geometry()
                };
                if !valid {
                    closed.store(true, Ordering::Release);
                }
                !closed.load(Ordering::Acquire)
            }
            Self::Displays(scope) => scope.generation_matches() && scope.cursor_index().is_some(),
        }
    }

    fn is_current(&self) -> bool {
        match self {
            Self::Picker { .. } => self.is_active(),
            Self::Window {
                binding, following, ..
            } => {
                self.is_active()
                    && if following.load(Ordering::Acquire) {
                        binding.visible_live_bounds().is_some()
                    } else {
                        binding.is_current()
                    }
            }
            Self::Displays(scope) => scope.is_current() && scope.cursor_index().is_some(),
        }
    }

    fn begin_window_tracking(&self) -> windows::core::Result<()> {
        if let Self::Window { following, .. } = self {
            if !self.is_current() {
                return Err(Error::from_hresult(E_ABORT));
            }
            following.store(true, Ordering::Release);
        }
        Ok(())
    }

    fn prepare(&self, active: &impl Fn() -> bool) -> windows::core::Result<RawStream> {
        self.begin_window_tracking()?;
        match self {
            Self::Picker { item, size, .. } | Self::Window { item, size, .. } => {
                RawStream::prepare_window(item, Some(*size), active)
            }
            Self::Displays(scope) => RawStream::prepare_displays(Arc::clone(scope), active),
        }
    }
}

enum Approval {
    Share {
        index: usize,
        playback: bool,
        microphone: bool,
        note: String,
    },
    ForgetNote,
}

pub(crate) enum Confirmation {
    Share,
    ForgetNote,
    Cancelled,
}

pub(crate) enum Completion {
    SessionEnded,
    NoteForgotten,
}

pub(crate) struct Task {
    pub(crate) events: Receiver<Event>,
    pub(crate) exclusion: Arc<CaptureExclusion>,
    approved: Sender<Approval>,
    generation: u64,
    response_request: Arc<Mutex<Option<String>>>,
    cancelled: Arc<AtomicBool>,
    stopped_by_user: Arc<AtomicBool>,
    mic_gate: Arc<MicGate>,
    voice_ready: Arc<AtomicBool>,
    voice_requested: bool,
    playback_enabled: bool,
    playback_selected: bool,
    playback_gate: Arc<PlaybackGate>,
    ink_requested: bool,
    line_ink_requested: bool,
    ink_feedback_requested: bool,
    suggestions: Arc<Suggestions>,
    worker: Option<JoinHandle<Result<Completion, LiveError>>>,
    // Keep the Closed subscription on the UI apartment for the task's lifetime.
    _window_selection: Option<Selection>,
    window_source: Option<BoundWindow>,
    display_scope: Option<Arc<screens::Scope>>,
    source: String,
    window_name: Option<String>,
    room_destinations: Option<String>,
}

impl Task {
    pub(crate) fn start(
        config: WorkerConfig,
        (source, window_selection): (Source, Option<Selection>),
        microphone: Option<String>,
        playback_enabled: bool,
        ink_requested: bool,
        ink_feedback_requested: bool,
        (panel, alive): (HWND, impl Fn() -> bool + Send + Sync + 'static),
    ) -> io::Result<Self> {
        if let Source::Window {
            binding, closed, ..
        } = &source
        {
            if !window_selection.as_ref().is_some_and(|selection| {
                selection.matches_window(*binding) && Arc::ptr_eq(closed, &selection.closed)
            }) {
                return Err(unavailable());
            }
        }
        let (chosen, window_name) = source.describe()?;
        let room = room_peer::Config::selected()
            .then(room_peer::Config::load)
            .transpose()?;
        let room_destinations = room.as_ref().map(|room| format!(
            "\nSkydive gateway: {}\nLiveKit SFU: {}\nThe Skydive worker forwards video to the approved model.",
            room.gateway, room.livekit
        ));
        let line_ink_requested = ink_requested
            && std::env::var("QWEN_SKYDIVE_REALTIME_INK_LINES_ENABLED").as_deref() == Ok("1");
        let ink_requested = ink_requested && room.is_none() && !line_ink_requested;
        let playback_enabled = playback_enabled && !line_ink_requested;
        let ink_feedback_requested = ink_feedback_requested && ink_requested;
        let Some(encoded_size) = source.capture_size().encoder_size() else {
            return Err(unavailable());
        };
        let window_source = match &source {
            Source::Window { binding, .. } => Some(*binding),
            _ => None,
        };
        let source = Arc::new(source);
        let display_scope = match source.as_ref() {
            Source::Displays(scope) => Some(Arc::clone(scope)),
            _ => None,
        };
        let active_source = Arc::clone(&source);
        let generation = screens::generation();
        let (report, events) = mpsc::sync_channel(16);
        let (approved, choice) = mpsc::channel::<Approval>();
        let response_request = Arc::new(Mutex::new(None));
        let interruption = Arc::clone(&response_request);
        let cancelled = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&cancelled);
        let stopped_by_user = Arc::new(AtomicBool::new(false));
        let explicit_stop = Arc::clone(&stopped_by_user);
        let mic_gate = Arc::new(MicGate::default());
        let gate = Arc::clone(&mic_gate);
        let voice_requested = microphone.is_some();
        let playback_gate = Arc::new(PlaybackGate::default());
        let output_gate = Arc::clone(&playback_gate);
        let suggestions = Arc::new(Suggestions::default());
        let updates = Arc::clone(&suggestions);
        let voice_ready = Arc::new(AtomicBool::new(false));
        let notify_voice_ready = Arc::clone(&voice_ready);
        let exclusion = Arc::new(CaptureExclusion::new(panel));
        let send_exclusion = Arc::clone(&exclusion);
        let worker = thread::Builder::new().name("skydive-live".into()).spawn(
            move || -> Result<Completion, LiveError> {
                let cancelled = Arc::clone(&stop);
                let active = move || {
                    !cancelled.load(Ordering::Acquire)
                        && generation == screens::generation()
                        && alive()
                        && local_desktop()
                        && active_source.is_active()
                        && send_exclusion.is_current()
                };
                let (signal, routes) = if let Some(room) = &room {
                    (None, vec![room.route(MODEL)])
                } else {
                    let signal =
                        WorkerPipe::start(&mut config.command("--skydive-realtime-worker"))?;
                    let Reply::Routes { routes } =
                        signal.receive(Duration::from_secs(5), &active)?
                    else {
                        return Err(unavailable().into());
                    };
                    (Some(signal), routes)
                };
                let routes: Vec<_> = routes.into_iter().filter(safe_route).take(16).collect();
                if routes.is_empty() {
                    return Err(io::Error::new(
                        io::ErrorKind::NotFound,
                        "No configured Live model is available",
                    )
                    .into());
                }
                let vault = Vault::open(config.workspace.clone())?;
                let note = vault.live_note()?;
                if !active() {
                    return Err(unavailable().into());
                }
                report
                    .try_send(Event::Routes {
                        routes: routes.clone(),
                        note,
                    })
                    .map_err(io::Error::other)?;
                let approved = loop {
                    if !active() {
                        return Err(unavailable().into());
                    }
                    match choice.recv_timeout(Duration::from_millis(30)) {
                        Ok(approved) => break approved,
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(mpsc::RecvTimeoutError::Disconnected) => {
                            return Err(unavailable().into())
                        }
                    }
                };
                if !active() || !source.is_current() {
                    return Err(unavailable().into());
                }
                let Approval::Share {
                    index,
                    playback,
                    microphone: mic,
                    note,
                } = approved
                else {
                    vault.forget_live_note()?;
                    return Ok(Completion::NoteForgotten);
                };
                let route = routes.get(index).cloned().ok_or_else(unavailable)?;
                let playback_approved = playback && playback_enabled;
                let microphone_approved = mic && voice_requested;
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()?;
                let active: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(active);
                if !active() {
                    return Err(unavailable().into());
                }
                let task = vault.begin_live(&note)?;
                drop(note);
                let published_any = Cell::new(false);
                let mut media_shutdown = Ok(());
                let result = match (room, signal) {
                    _ if !active() => Err(unavailable()),
                    (Some(room), None) => {
                        let endpoint = microphone.filter(|_| microphone_approved);
                        let mut command = config.room_command(&room.entry);
                        room.configure(&mut command);
                        if endpoint.is_some() {
                            command.env("SKYDIVE_DEVICE_MICROPHONE", "1");
                        }
                        if line_ink_requested {
                            command.env("SKYDIVE_DEVICE_LINE_INK", "1");
                        }
                        let (playback_input, playback) = if playback_approved {
                            command.env("SKYDIVE_DEVICE_PLAYBACK", "1");
                            let (tx, rx) = mpsc::sync_channel(PLAYBACK_QUEUE);
                            (
                                Some((Arc::clone(&output_gate), tx)),
                                Some(RoomOutput {
                                    gate: Arc::clone(&output_gate),
                                    packets: Some(rx),
                                    speaker: None,
                                    mute_sent: false,
                                }),
                            )
                        } else {
                            (None, None)
                        };
                        let mut voice = RoomVoice {
                            endpoint,
                            gate,
                            ready: notify_voice_ready,
                            phase: RoomMicrophone::Unavailable,
                            capture: None,
                            output: playback,
                        };
                        match room_peer::Peer::start(
                            &mut command,
                            Arc::clone(&active),
                            line_ink_requested,
                            playback_input,
                        ) {
                            Ok(peer) => publish_room(
                                &source,
                                peer,
                                &active,
                                (&report, &interruption),
                                &published_any,
                                &mut media_shutdown,
                                &mut voice,
                                line_ink_requested.then_some(updates.as_ref()),
                            ),
                            Err(error) => Err(error),
                        }
                    }
                    (None, Some(signal)) => h264::with_media_foundation(|| {
                        let fixtures = h264::synthetic_annex_b(encoded_size)?;
                        let profile = baseline_profile(&fixtures[0].0)
                            .ok_or_else(|| Error::from_hresult(E_FAIL))?;
                        drop(fixtures);
                        Ok(runtime.block_on(async {
                            let (playback_input, playback_packets) = if playback_approved {
                                let (sender, receiver) = mpsc::sync_channel(PLAYBACK_QUEUE);
                                (
                                    Some(PlaybackInput {
                                        gate: Arc::clone(&output_gate),
                                        sender,
                                    }),
                                    Some(receiver),
                                )
                            } else {
                                (None, None)
                            };
                            let mut peer = LivePeer::new(
                                &profile,
                                false,
                                voice_requested,
                                playback_input,
                                ink_requested,
                                ink_feedback_requested,
                                line_ink_requested,
                            )
                            .await?;
                            let mut voice = Voice {
                                endpoint: microphone,
                                gate,
                                ready: notify_voice_ready,
                                capture: None,
                                playback_gate: output_gate,
                                playback_packets,
                                speaker: None,
                            };
                            let result = async {
                                let offer = while_active(active.as_ref(), peer.offer()).await?;
                                if !source.is_current() {
                                    return Err(unavailable());
                                }
                                let signal_active = Arc::clone(&active);
                                let server = tokio::task::spawn_blocking(move || {
                                    signal.exchange(
                                        &Offer {
                                            kind: "offer",
                                            model: &route.model,
                                            endpoint: &route.endpoint,
                                            sdp: offer,
                                        },
                                        Duration::from_secs(13),
                                        || signal_active(),
                                    )
                                });
                                let response = while_active(active.as_ref(), async {
                                    server.await.map_err(io::Error::other)?
                                })
                                .await?;
                                let sdp = match response {
                                    Reply::Answer { sdp } => sdp,
                                    Reply::Rejected { reason } => {
                                        return Err(io::Error::other(reason))
                                    }
                                    Reply::Routes { .. } => return Err(unavailable()),
                                };
                                while_active(active.as_ref(), peer.accept(sdp, MODEL)).await?;
                                if !peer.voice_available() {
                                    voice.endpoint = None;
                                }
                                publish(
                                    &source,
                                    &profile,
                                    &mut peer,
                                    &active,
                                    (&report, &updates, &interruption),
                                    (&published_any, &mut media_shutdown),
                                    &mut voice,
                                )
                                .await
                            }
                            .await;
                            updates.update(live_ink::Update::Clear);
                            voice.revoke();
                            let peer_closed = time::timeout(Duration::from_secs(1), peer.close())
                                .await
                                .map_err(io::Error::other)
                                .and_then(|closed| closed);
                            if let Some(capture) = voice.capture.take() {
                                capture.join();
                            }
                            let speaker_closed = voice.speaker.take().map_or(Ok(()), Speaker::join);
                            media_shutdown = std::mem::replace(&mut media_shutdown, Ok(()))
                                .and(peer_closed)
                                .and(speaker_closed);
                            result
                        }))
                    })
                    .map_err(io::Error::other)
                    .and_then(|session| session),
                    _ => Err(unavailable()),
                };
                let outcome = if explicit_stop.load(Ordering::Acquire) && published_any.get() {
                    Outcome::Completed
                } else if published_any.get() || !active() {
                    Outcome::Interrupted
                } else {
                    Outcome::Failed
                };
                live_finish::complete(
                    result,
                    media_shutdown,
                    vault.finish_live(&task, outcome),
                    stop.load(Ordering::Acquire),
                )
                .map(|()| Completion::SessionEnded)
            },
        )?;
        Ok(Self {
            events,
            exclusion,
            approved,
            generation,
            response_request,
            cancelled,
            stopped_by_user,
            mic_gate,
            voice_ready,
            voice_requested,
            playback_enabled,
            playback_selected: false,
            playback_gate,
            ink_requested,
            line_ink_requested,
            ink_feedback_requested,
            suggestions,
            worker: Some(worker),
            _window_selection: window_selection,
            window_source,
            display_scope,
            source: chosen,
            window_name,
            room_destinations,
        })
    }

    pub(crate) fn window_name(&self) -> Option<&str> {
        self.window_name.as_deref()
    }

    pub(crate) fn pointer_left_scope(&self) -> bool {
        self.display_scope
            .as_ref()
            .is_some_and(|scope| scope.pointer_left_scope())
    }

    fn consent_current(&self) -> bool {
        !self.is_cancelled()
            && self.generation == screens::generation()
            && local_desktop()
            && self.exclusion.is_current()
            && self
                .worker
                .as_ref()
                .is_some_and(|worker| !worker.is_finished())
    }

    pub(crate) unsafe fn confirm(
        &mut self,
        owner: HWND,
        routes: &[Route],
        note: Option<&str>,
    ) -> Confirmation {
        for (index, route) in routes.iter().enumerate() {
            if !self.consent_current() {
                break;
            }
            let voice = if self.voice_requested && self.room_destinations.is_some() {
                "You can separately allow the microphone. It starts off."
            } else if self.voice_requested {
                "The Windows default communications audio input, which can be a virtual device, stays off until you select Mic on in this session."
            } else {
                "The microphone stays off in this session."
            };
            let ink = if self.line_ink_requested {
                "\nReview Ink displays incoming drawing commands in a separate, text-only preview. It cannot click or type."
            } else if self.ink_requested {
                "\nReview Ink can display model suggestions in a separate blank canvas."
            } else {
                ""
            };
            let feedback = if self.ink_feedback_requested {
                "\nLive can return a preview-only receipt and request one follow-up per accepted preview suggestion."
            } else {
                ""
            };
            let text = format!(
                "Use these sources and destination for Live video?\n\n{}\n\nModel: {}\n{}\n{}\n{voice}{ink}{feedback}\nYes continues to the sharing confirmation. No skips this destination.",
                self.source, route.model, route.endpoint, self.room_destinations.as_deref().unwrap_or_default(),
            );
            let text: Vec<_> = text.encode_utf16().chain([0]).collect();
            match MessageBoxW(
                Some(owner),
                PCWSTR(text.as_ptr()),
                windows::core::w!("Start Skydive Live"),
                MB_YESNOCANCEL | MB_DEFBUTTON2,
            ) {
                IDYES => {
                    if !self.consent_current() {
                        break;
                    }
                    let playback = if self.playback_enabled {
                        match MessageBoxW(
                            Some(owner),
                            windows::core::w!("Play model voice for this connection on the default communications output?\n\nThe microphone stays off until you enable it separately."),
                            windows::core::w!("Skydive voice playback"),
                            MB_YESNOCANCEL | MB_DEFBUTTON2,
                        ) {
                            IDYES => true,
                            IDNO => false,
                            _ => return Confirmation::Cancelled,
                        }
                    } else {
                        false
                    };
                    if !self.consent_current() {
                        break;
                    }
                    let microphone = if self.voice_requested && self.room_destinations.is_some() {
                        match MessageBoxW(
                            Some(owner),
                            windows::core::w!("Allow the default communications microphone for this session?\n\nAudio goes through the Skydive room and worker to the selected model after you press Mic on."),
                            windows::core::w!("Skydive microphone"),
                            MB_YESNOCANCEL | MB_DEFBUTTON2,
                        ) {
                            IDYES => true,
                            IDNO => false,
                            _ => return Confirmation::Cancelled,
                        }
                    } else {
                        false
                    };
                    let choice = text_dialog::show_note(owner, note, &|| self.consent_current());
                    if !self.consent_current() {
                        break;
                    }
                    match choice {
                        text_dialog::Choice::Submit(note) => {
                            if windows::Win32::Graphics::Dwm::DwmFlush().is_ok()
                                && self.consent_current()
                                && self
                                    .approved
                                    .send(Approval::Share {
                                        index,
                                        playback,
                                        microphone,
                                        note,
                                    })
                                    .is_ok()
                            {
                                self.playback_selected = playback;
                                return Confirmation::Share;
                            }
                        }
                        text_dialog::Choice::Forget => {
                            let forget = MessageBoxW(
                                Some(owner),
                                windows::core::w!(
                                    "Clear the saved Live note for this workspace on this device?"
                                ),
                                windows::core::w!("Forget the local task note"),
                                MB_YESNOCANCEL | MB_DEFBUTTON2,
                            );
                            if forget == IDYES
                                && self.consent_current()
                                && self.approved.send(Approval::ForgetNote).is_ok()
                            {
                                return Confirmation::ForgetNote;
                            }
                        }
                        _ => {}
                    }
                    break;
                }
                IDNO => {}
                _ => break,
            }
        }
        Confirmation::Cancelled
    }

    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.mic_gate.disable();
        self.mute_playback();
        self.suggestions.update(live_ink::Update::Clear);
    }

    pub(crate) fn suggestion(&self) -> Option<Suggestion> {
        if self.is_cancelled() {
            return None;
        }
        self.suggestions.latest()
    }

    pub(crate) fn can_review_line_ink(&self) -> bool {
        self.line_ink_requested
            && !self.is_cancelled()
            && self.suggestions.active.get().is_some_and(|active| active())
    }

    pub(crate) fn current_ink_window(&self) -> Option<(BoundWindow, Rect)> {
        let binding = self.window_source?;
        if !self.can_review_line_ink() {
            return None;
        }
        Some((binding, binding.visible_live_bounds()?))
    }

    pub(crate) fn microphone_available(&self) -> bool {
        self.voice_ready.load(Ordering::Acquire) && !self.is_cancelled()
    }

    pub(crate) fn set_microphone(&self, enabled: bool) {
        if !enabled {
            self.mic_gate.disable();
        } else if self.microphone_available() {
            self.mic_gate.enable();
        }
    }

    pub(crate) fn microphone_status(&self) -> MicStatus {
        self.mic_gate.status()
    }

    pub(crate) fn playback_active(&self) -> bool {
        self.playback_gate.playing()
    }

    pub(crate) fn playback_selected(&self) -> bool {
        self.playback_selected
    }

    pub(crate) fn mute_playback(&self) {
        self.playback_gate.revoke();
    }

    pub(crate) fn stop(&self) {
        self.stopped_by_user.store(true, Ordering::Release);
        self.cancel();
    }

    pub(crate) fn cancel_response(&self, target: String) -> bool {
        if self.is_cancelled() {
            return false;
        }
        let Ok(mut request) = self.response_request.lock() else {
            return false;
        };
        if request.is_some() {
            return false;
        }
        self.mic_gate.disable();
        self.mute_playback();
        self.suggestions.update(live_ink::Update::Clear);
        *request = Some(target);
        true
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub(crate) fn wait_for_teardown(&mut self, budget: Duration) {
        self.cancel();
        let deadline = Instant::now() + budget;
        while Instant::now() < deadline && self.finished().is_none() {
            thread::sleep(Duration::from_millis(10));
        }
    }

    pub(crate) fn finished(&mut self) -> Option<Result<Completion, LiveError>> {
        if !self.worker.as_ref()?.is_finished() {
            return None;
        }
        Some(
            self.worker
                .take()?
                .join()
                .map_err(|_| LiveError::Cleanup)
                .and_then(|result| result),
        )
    }
}

impl Drop for Task {
    fn drop(&mut self) {
        self.cancel();
    }
}

fn publish_room(
    source: &Source,
    mut peer: room_peer::Peer,
    active: &Arc<dyn Fn() -> bool + Send + Sync>,
    events: (&SyncSender<Event>, &Mutex<Option<String>>),
    published: &Cell<bool>,
    media_shutdown: &mut io::Result<()>,
    voice: &mut RoomVoice,
    line: Option<&Suggestions>,
) -> io::Result<()> {
    let result = (|| {
        let deadline = Instant::now() + Duration::from_secs(23);
        loop {
            if !active() || Instant::now() >= deadline {
                return Err(unavailable());
            }
            if let Some(room_peer::Event::Ready) = peer.receive(Duration::from_millis(30))? {
                break;
            }
        }
        if !active() || !source.is_current() {
            return Err(unavailable());
        }
        h264::with_capture_apartment(|| {
            let mut stream = source.prepare(&|| active())?;
            let result = stream
                .begin(&|| active())
                .map_err(io::Error::other)
                .and_then(|()| {
                    publish_room_frames(
                        &mut stream,
                        &mut peer,
                        active,
                        events,
                        published,
                        voice,
                        line,
                    )
                });
            voice.ready.store(false, Ordering::Release);
            voice.gate.disable();
            *media_shutdown = stream.stop().map_err(io::Error::other);
            result.map_err(|_| Error::from_hresult(E_FAIL))
        })
        .map_err(io::Error::other)
    })();
    if let Some(line) = line {
        line.update(live_ink::Update::Clear);
    }
    let closed = peer.close();
    if let Some(capture) = voice.capture.take() {
        capture.join();
    }
    *media_shutdown = std::mem::replace(media_shutdown, Ok(())).and(closed);
    if let Some(output) = &mut voice.output {
        output.gate.revoke();
        if let Some(speaker) = output.speaker.take() {
            *media_shutdown = std::mem::replace(media_shutdown, Ok(())).and(speaker.join());
        }
    }
    result
}

fn publish_room_frames(
    stream: &mut RawStream,
    peer: &mut room_peer::Peer,
    active: &Arc<dyn Fn() -> bool + Send + Sync>,
    (report, interruption): (&SyncSender<Event>, &Mutex<Option<String>>),
    published: &Cell<bool>,
    voice: &mut RoomVoice,
    line: Option<&Suggestions>,
) -> io::Result<()> {
    let sources = stream.closed_latches();
    peer.bind_sources(sources.clone())?;
    let active = Arc::clone(active);
    let authorized: Arc<dyn Fn() -> bool + Send + Sync> =
        Arc::new(move || active() && sources.iter().all(|closed| !closed.load(Ordering::Acquire)));
    if let Some(line) = line {
        line.active
            .set(Arc::clone(&authorized))
            .map_err(|_| unavailable())?;
    }
    let mut next = Instant::now();
    let mut deadline = next + Duration::from_secs(5);
    let mut layout_cutoff = 0;
    let mut layout = 1u32;
    let mut target = None;
    let mut cancelling: Option<(String, Instant, bool)> = None;
    while authorized() && stream.is_open() {
        let mut changed_layout = false;
        let event = peer.receive_after_layout(Duration::from_millis(12), || {
            let cutoff = stream
                .refresh_layout(&|| authorized())
                .map_err(io::Error::other)?;
            if cutoff == layout_cutoff {
                return Ok(None);
            }
            layout_cutoff = cutoff;
            layout = layout.checked_add(1).ok_or_else(unavailable)?;
            changed_layout = true;
            Ok(Some(layout))
        })?;
        if changed_layout {
            if published.get() {
                report
                    .try_send(Event::SwitchingDisplay)
                    .map_err(io::Error::other)?;
            }
            if let Some(line) = line {
                line.update(live_ink::Update::Clear);
            }
        }
        match event {
            Some(room_peer::Event::Observed {
                layout: confirmed, ..
            }) if authorized() => {
                if confirmed == layout {
                    published.set(true);
                    report.try_send(Event::Sharing).map_err(io::Error::other)?;
                }
            }
            Some(room_peer::Event::Text {
                text,
                layout: text_layout,
            }) if authorized() && cancelling.is_none() && text_layout == layout => {
                report
                    .try_send(Event::Text {
                        value: text,
                        response_id: None,
                    })
                    .map_err(io::Error::other)?;
            }
            Some(room_peer::Event::Text { .. }) => {}
            Some(room_peer::Event::ResponseTarget { response_id }) if cancelling.is_none() => {
                target = response_id;
                report
                    .try_send(Event::ResponseTarget(target.clone()))
                    .map_err(io::Error::other)?;
            }
            Some(room_peer::Event::ResponseCancelled { response_id }) => {
                if !cancelling.as_ref().is_some_and(|(id, deadline, sent)| {
                    *sent && id == &response_id && Instant::now() < *deadline
                }) {
                    return Err(unavailable());
                }
                cancelling = None;
                voice.ready.store(
                    matches!(voice.phase, RoomMicrophone::Off),
                    Ordering::Release,
                );
                report
                    .try_send(Event::CancellationSettled(true))
                    .map_err(io::Error::other)?;
            }
            Some(room_peer::Event::PlaybackReady) => {
                let output = voice.output.as_mut().ok_or_else(unavailable)?;
                let packets = output.packets.take().ok_or_else(unavailable)?;
                if authorized() && output.gate.start() {
                    let events = report.clone();
                    let active = Arc::clone(&authorized);
                    let publisher = peer.playback_source()?;
                    output.speaker = Speaker::start_pcm(
                        packets,
                        Arc::clone(&output.gate),
                        move || publisher() && active(),
                        move || {
                            let _ = events.try_send(Event::PlaybackUnavailable);
                        },
                    )
                    .ok();
                    if output.speaker.is_none() {
                        output.gate.revoke();
                        let _ = report.try_send(Event::PlaybackUnavailable);
                    }
                }
            }
            Some(room_peer::Event::PlaybackEnded) => {
                let output = voice.output.as_mut().ok_or_else(unavailable)?;
                output.mute_sent = true;
            }
            Some(room_peer::Event::LinePreview(update)) => {
                let line = line.ok_or_else(unavailable)?;
                let request = interruption.lock().map_err(|_| unavailable())?;
                if request.is_none() && cancelling.is_none() && authorized() {
                    let update = match update {
                        crate::live_line_ink::Update::Clear => live_ink::Update::Clear,
                        crate::live_line_ink::Update::Preview(snapshot) => {
                            live_ink::Update::LinePreview(snapshot)
                        }
                    };
                    line.update(update);
                }
            }
            Some(event) => voice.receive(event, &authorized)?,
            None => {}
        }
        if !authorized() || !stream.is_open() {
            break;
        }
        if let Some(id) = interruption.lock().map_err(|_| unavailable())?.take() {
            if let Some(line) = line {
                line.update(live_ink::Update::Clear);
            }
            if cancelling.is_none() && target.as_ref() == Some(&id) {
                target = None;
                voice.ready.store(false, Ordering::Release);
                report
                    .try_send(Event::ResponseTarget(None))
                    .map_err(io::Error::other)?;
                cancelling = Some((id, Instant::now() + Duration::from_secs(3), false));
            } else if cancelling.is_none() {
                report
                    .try_send(Event::CancellationSettled(false))
                    .map_err(io::Error::other)?;
            }
        }
        if cancelling.is_some() {
            voice.gate.disable();
        }
        voice.control(peer)?;
        if let Some(output) = &mut voice.output {
            if !output.mute_sent && output.gate.revoked() && peer.can_submit() {
                peer.mute_playback()?;
                output.mute_sent = true;
            }
        }
        if let Some((id, deadline, sent)) = cancelling.as_mut() {
            if Instant::now() >= *deadline {
                return Err(unavailable());
            }
            if !*sent
                && peer.can_submit()
                && matches!(
                    voice.phase,
                    RoomMicrophone::Off | RoomMicrophone::Unavailable
                )
            {
                peer.cancel_response(id, *deadline)?;
                *sent = true;
            }
        }
        if Instant::now() >= deadline {
            return Err(unavailable());
        }
        if !peer.can_submit() {
            continue;
        }
        if Instant::now() < next {
            voice.audio(peer)?;
            continue;
        }
        let Some((stamp, _)) = stream.poll(&|| authorized()).map_err(io::Error::other)? else {
            voice.audio(peer)?;
            continue;
        };
        let counter = qpc_as_timespan().map_err(io::Error::other)?;
        if !authorized() || !stream.is_open() {
            break;
        }
        if !FrameClock::fresh(stamp, counter) || stamp < layout_cutoff {
            continue;
        }
        let remaining = (MAX_FRAME_AGE - (counter - stamp)) as u64;
        let now = Instant::now();
        peer.submit(
            stream.size,
            stream.pixels(),
            layout,
            (stamp / 10) as u64,
            now + Duration::from_nanos(remaining * 100),
        )?;
        next = now + Duration::from_millis(125);
        if published.get() {
            deadline = now + Duration::from_secs(5);
        }
    }
    Ok(())
}

enum RoomMicrophone {
    Unavailable,
    Off,
    Starting(u32, Instant),
    Active(u32),
    Stopping(u32, Instant, bool),
}

struct RoomVoice {
    endpoint: Option<String>,
    gate: Arc<MicGate>,
    ready: Arc<AtomicBool>,
    phase: RoomMicrophone,
    capture: Option<MicRun>,
    output: Option<RoomOutput>,
}

struct RoomOutput {
    gate: Arc<PlaybackGate>,
    packets: Option<Receiver<RoomPlaybackPacket>>,
    speaker: Option<Speaker>,
    mute_sent: bool,
}

impl RoomVoice {
    fn receive(
        &mut self,
        event: room_peer::Event,
        active: &Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> io::Result<()> {
        use room_peer::Event;
        match (event, &self.phase) {
            (Event::MicrophoneReady, RoomMicrophone::Unavailable) if self.endpoint.is_some() => {
                self.phase = RoomMicrophone::Off;
                self.ready.store(true, Ordering::Release);
            }
            (Event::MicrophoneActive { epoch }, RoomMicrophone::Starting(expected, _))
                if epoch == *expected =>
            {
                self.phase = RoomMicrophone::Active(epoch);
                if self.gate.permits(u64::from(epoch)) && active() {
                    let endpoint = self.endpoint.clone().ok_or_else(unavailable)?;
                    self.capture = MicRun::start(
                        u64::from(epoch),
                        endpoint,
                        Arc::clone(&self.gate),
                        Arc::clone(active),
                        true,
                    )
                    .ok();
                    if self.capture.is_none() {
                        self.gate.fail(u64::from(epoch));
                    }
                }
            }
            (Event::MicrophoneActive { epoch }, RoomMicrophone::Stopping(expected, _, _))
                if epoch == *expected => {}
            (Event::MicrophoneStopped { epoch }, RoomMicrophone::Stopping(expected, _, true))
                if epoch == *expected =>
            {
                self.phase = RoomMicrophone::Off;
            }
            (
                Event::MicrophoneReady
                | Event::MicrophoneActive { .. }
                | Event::MicrophoneStopped { .. },
                _,
            ) => return Err(unavailable()),
            _ => {}
        }
        Ok(())
    }

    fn control(&mut self, peer: &mut room_peer::Peer) -> io::Result<()> {
        if self.capture.as_ref().is_some_and(MicRun::finished) {
            if let Some(capture) = self.capture.take() {
                self.gate.fail(capture.epoch);
                capture.join();
            }
        }
        let now = Instant::now();
        match self.phase {
            RoomMicrophone::Starting(epoch, _) | RoomMicrophone::Active(epoch)
                if !self.gate.permits(u64::from(epoch)) =>
            {
                self.phase = RoomMicrophone::Stopping(epoch, now + Duration::from_secs(3), false);
            }
            _ => {}
        }
        match self.phase {
            RoomMicrophone::Starting(_, deadline) | RoomMicrophone::Stopping(_, deadline, _)
                if now >= deadline =>
            {
                return Err(unavailable())
            }
            _ => {}
        }
        if !peer.can_submit() {
            return Ok(());
        }
        match self.phase {
            RoomMicrophone::Off if self.capture.is_none() => {
                if let Some(epoch) = self.gate.wanted() {
                    let epoch = u32::try_from(epoch).map_err(io::Error::other)?;
                    peer.microphone_control(true, epoch)?;
                    self.phase = RoomMicrophone::Starting(epoch, now + Duration::from_secs(3));
                }
            }
            RoomMicrophone::Stopping(epoch, deadline, false) => {
                peer.microphone_control(false, epoch)?;
                self.phase = RoomMicrophone::Stopping(epoch, deadline, true);
            }
            _ => {}
        }
        Ok(())
    }

    fn audio(&self, peer: &mut room_peer::Peer) -> io::Result<()> {
        let (RoomMicrophone::Active(epoch), Some(capture)) = (&self.phase, &self.capture) else {
            return Ok(());
        };
        if !self.gate.permits(u64::from(*epoch)) || !peer.can_submit() {
            return Ok(());
        }
        let counter = qpc_as_timespan().map_err(io::Error::other)?;
        if let Some(packet) = capture
            .packets
            .try_iter()
            .take(3)
            .find(|packet| fresh_audio(packet.captured_at, counter))
        {
            let remaining = (AUDIO_MAX_AGE - (counter - packet.captured_at)) as u64;
            peer.microphone_audio(
                *epoch,
                (packet.captured_at / 10) as u64,
                &packet.bytes,
                Instant::now() + Duration::from_nanos(remaining * 100),
                Arc::clone(&self.gate),
            )?;
        }
        Ok(())
    }
}

async fn publish(
    source: &Source,
    profile: &str,
    peer: &mut LivePeer,
    active: &Arc<dyn Fn() -> bool + Send + Sync>,
    (report, suggestions, interruption): (&SyncSender<Event>, &Suggestions, &Mutex<Option<String>>),
    (published_any, media_shutdown): (&Cell<bool>, &mut io::Result<()>),
    voice: &mut Voice,
) -> io::Result<()> {
    let permit = peer.publish_permit().ok_or_else(unavailable)?;
    let prepare = || active() && permit();
    if !prepare() {
        return Err(unavailable());
    }
    peer.read_updates()?;
    let mut stream = Stream::new(source.prepare(&prepare).map_err(io::Error::other)?)
        .map_err(io::Error::other)?;
    let closed = stream.closed_latches();
    let live = Arc::clone(active);
    let active: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || {
        live() && permit() && closed.iter().all(|source| !source.load(Ordering::Acquire))
    });
    let _ = suggestions.active.set(Arc::clone(&active));
    let result = match stream.begin(&|| active()) {
        Ok(()) => {
            publish_frames(
                &mut stream,
                profile,
                peer,
                &active,
                (report, suggestions, interruption),
                published_any,
                voice,
            )
            .await
        }
        Err(error) => Err(io::Error::other(error)),
    };
    voice.revoke();
    *media_shutdown = stream.stop().map_err(io::Error::other);
    result
}

async fn publish_frames(
    stream: &mut Stream,
    profile: &str,
    peer: &mut LivePeer,
    active: &Arc<dyn Fn() -> bool + Send + Sync>,
    (report, suggestions, interruption): (&SyncSender<Event>, &Suggestions, &Mutex<Option<String>>),
    published_any: &Cell<bool>,
    voice: &mut Voice,
) -> io::Result<()> {
    let authorized = || active();
    let mut started = false;
    let mut switching = false;
    let mut layout_cutoff = 0;
    let mut frame_deadline = Instant::now() + Duration::from_secs(3);
    let mut next_keyframe = Instant::now();
    let mut last = 0;
    let mut last_target = None;
    while authorized() && stream.is_open() && peer.can_publish() {
        let mut updates = peer.read_updates()?;
        voice.pump(peer, active).await?;
        if Instant::now() >= frame_deadline {
            return Err(unavailable());
        }
        if Instant::now() >= next_keyframe && peer.take_keyframe_request() {
            stream.request_keyframe().map_err(io::Error::other)?;
            next_keyframe = Instant::now() + Duration::from_millis(500);
        }
        let cutoff = stream
            .refresh_layout(&authorized)
            .map_err(io::Error::other)?;
        let changed_layout = layout_cutoff != cutoff;
        if changed_layout {
            layout_cutoff = cutoff;
            peer.invalidate_display_layout();
            updates.text = None;
            updates.text_response_id = None;
            suggestions.update(live_ink::Update::Clear);
            if started {
                switching = true;
                report
                    .try_send(Event::SwitchingDisplay)
                    .map_err(io::Error::other)?;
            }
        }
        let mut packet = None;
        stream
            .poll(&authorized, &mut |bytes, captured_at| {
                if packet.is_some() {
                    return Err(Error::from_hresult(E_ABORT));
                }
                let stamp = captured_at.ok_or_else(|| Error::from_hresult(E_ABORT))?;
                packet = Some((bytes.to_vec(), stamp));
                Ok(())
            })
            .map_err(io::Error::other)?;
        let mut latest = peer.read_updates()?;
        let expected = interruption.lock().map_err(|_| unavailable())?.take();
        if let Some(expected) = expected {
            suggestions.update(live_ink::Update::Clear);
            let sent = time::timeout(
                Duration::from_millis(100),
                while_active(&authorized, peer.cancel_response(&expected, &authorized)),
            )
            .await
            .map_err(|_| unavailable())??;
            if sent {
                updates.ink = None;
                latest.ink = None;
                updates.text = None;
                latest.text = None;
            } else {
                updates.discard_response(&expected);
                latest.discard_response(&expected);
                report
                    .try_send(Event::CancellationSettled(false))
                    .map_err(io::Error::other)?;
            }
        }
        if updates.response_cancelled || latest.response_cancelled {
            report
                .try_send(Event::CancellationSettled(true))
                .map_err(io::Error::other)?;
        }
        let text = latest
            .text
            .map(|value| (value, latest.text_response_id))
            .or_else(|| updates.text.map(|value| (value, updates.text_response_id)));
        if let Some((value, response_id)) = text {
            let _ = report.try_send(Event::Text { value, response_id });
        }
        if let Some(ink) = latest
            .ink
            .or((!changed_layout).then_some(updates.ink).flatten())
        {
            let request = interruption.lock().map_err(|_| unavailable())?;
            if request.is_none() {
                let call = match &ink {
                    live_ink::Update::Preview { call_id, .. } => Some(call_id.clone()),
                    live_ink::Update::Clear | live_ink::Update::LinePreview(_) => None,
                };
                suggestions.update(ink);
                if let Some(call_id) = call {
                    peer.stage_ink_feedback(call_id);
                }
            }
        }
        let no_interruption = || interruption.lock().is_ok_and(|request| request.is_none());
        if no_interruption() {
            let feedback_authorized = || authorized() && no_interruption();
            time::timeout(
                Duration::from_millis(100),
                while_active(&authorized, peer.flush_ink_feedback(&feedback_authorized)),
            )
            .await
            .map_err(|_| unavailable())??;
        }
        let target = peer.interruptible_response();
        if target != last_target.as_deref() {
            last_target = target.map(str::to_owned);
            report
                .try_send(Event::ResponseTarget(last_target.clone()))
                .map_err(io::Error::other)?;
        }
        if let Some((mut bytes, captured_at)) = packet {
            let may_send = || {
                authorized()
                    && qpc_as_timespan().is_ok_and(|now| FrameClock::fresh(captured_at, now))
            };
            if !may_send() || captured_at <= last {
                return Err(unavailable());
            }
            if contains_idr(&bytes) {
                stream.complete_idr(&mut bytes).map_err(io::Error::other)?;
                if baseline_profile(&bytes).as_deref() != Some(profile) {
                    return Err(unavailable());
                }
            } else if !started {
                time::sleep(Duration::from_millis(8)).await;
                continue;
            }
            if !nal_units(&bytes).any(|unit| matches!(unit[0] & 31, 1 | 5)) || !authorized() {
                return Err(unavailable());
            }
            time::timeout(
                Duration::from_millis(200),
                while_active(&may_send, peer.send_video(bytes, captured_at, &may_send)),
            )
            .await
            .map_err(|_| unavailable())??;
            peer.allow_ink(true);
            last = captured_at;
            frame_deadline = Instant::now() + Duration::from_secs(5);
            if !started {
                started = true;
                published_any.set(true);
                voice
                    .ready
                    .store(voice.endpoint.is_some(), Ordering::Release);
                report.try_send(Event::Sharing).map_err(io::Error::other)?;
                voice.start_playback(peer, Arc::clone(active), report);
            } else if switching {
                switching = false;
                report.try_send(Event::Sharing).map_err(io::Error::other)?;
            }
        }
        time::sleep(Duration::from_millis(8)).await;
    }
    Err(unavailable())
}

struct Voice {
    endpoint: Option<String>,
    gate: Arc<MicGate>,
    ready: Arc<AtomicBool>,
    capture: Option<MicRun>,
    playback_gate: Arc<PlaybackGate>,
    playback_packets: Option<Receiver<PlaybackPacket>>,
    speaker: Option<Speaker>,
}

impl Voice {
    fn revoke(&self) {
        self.ready.store(false, Ordering::Release);
        self.gate.disable();
        self.playback_gate.revoke();
    }

    fn start_playback(
        &mut self,
        peer: &LivePeer,
        active: Arc<dyn Fn() -> bool + Send + Sync>,
        report: &SyncSender<Event>,
    ) {
        if let Some(packets) = self.playback_packets.take() {
            if active() && peer.start_playback() {
                let events = report.clone();
                self.speaker = Speaker::start(
                    packets,
                    Arc::clone(&self.playback_gate),
                    move || active(),
                    move || {
                        let _ = events.try_send(Event::PlaybackUnavailable);
                    },
                )
                .ok();
                if self.speaker.is_none() {
                    self.playback_gate.revoke();
                    let _ = report.try_send(Event::PlaybackUnavailable);
                }
            }
        }
    }

    async fn pump(
        &mut self,
        peer: &mut LivePeer,
        active: &Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> io::Result<()> {
        if let Some(capture) = self.capture.take() {
            if capture.finished() {
                let epoch = capture.epoch;
                capture.join();
                self.gate.stopped(epoch);
                self.gate.fail(epoch);
            } else {
                self.capture = Some(capture);
            }
        }
        let Some(epoch) = self.gate.wanted() else {
            return Ok(());
        };
        if self.capture.is_none() {
            let Some(endpoint) = &self.endpoint else {
                self.gate.fail(epoch);
                return Ok(());
            };
            self.capture = MicRun::start(
                epoch,
                endpoint.clone(),
                Arc::clone(&self.gate),
                Arc::clone(active),
                false,
            )
            .ok();
            if self.capture.is_none() {
                self.gate.fail(epoch);
            }
        }
        let Some(capture) = &self.capture else {
            return Ok(());
        };
        if capture.epoch != epoch {
            return Ok(());
        }
        let authorized = || active() && self.gate.permits(epoch);
        for _ in 0..3 {
            if !authorized() {
                break;
            }
            let Ok(packet) = capture.packets.try_recv() else {
                break;
            };
            let now = qpc_as_timespan().map_err(io::Error::other)?;
            if !fresh_audio(packet.captured_at, now) {
                continue;
            }
            match time::timeout(
                Duration::from_millis(40),
                while_active(
                    &authorized,
                    peer.send_audio(packet, &self.gate, epoch, &authorized),
                ),
            )
            .await
            {
                Ok(Ok(())) => {}
                _ => {
                    self.gate.fail(epoch);
                    break;
                }
            }
        }
        Ok(())
    }
}

async fn while_active<T>(
    active: &(impl Fn() -> bool + ?Sized),
    operation: impl Future<Output = io::Result<T>>,
) -> io::Result<T> {
    if !active() {
        return Err(unavailable());
    }
    tokio::select! {
        biased;
        _ = async {
            while active() {
                time::sleep(Duration::from_millis(20)).await;
            }
        } => Err(unavailable()),
        result = operation => result,
    }
}

fn safe_route(route: &Route) -> bool {
    route.model == MODEL
        && route.endpoint.starts_with("https://")
        && route.endpoint.is_ascii()
        && route.endpoint.len() <= 2048
        && !route
            .endpoint
            .bytes()
            .any(|byte| byte.is_ascii_control() || byte == b' ')
}

fn clean_name(name: &str) -> String {
    name.chars().filter(|ch| {
        !ch.is_control() && !matches!(ch, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
    }).take(100).collect()
}

#[cfg(test)]
mod window_source_tests {
    use super::*;
    use crate::preview::{monitor_geometry, Window};
    use windows::{
        core::{w, Interface},
        Win32::{
            Foundation::{HINSTANCE, POINT},
            Graphics::{
                Dwm::DwmFlush,
                Gdi::{MonitorFromPoint, MONITOR_DEFAULTTOPRIMARY},
            },
            System::LibraryLoader::GetModuleHandleW,
            UI::{
                HiDpi::{
                    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT,
                    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
                },
                WindowsAndMessaging::{
                    CreateWindowExW, DestroyWindow, GetWindowThreadProcessId, SetWindowPos,
                    SWP_NOACTIVATE, SWP_NOZORDER, WS_EX_NOACTIVATE, WS_EX_TOPMOST, WS_POPUP,
                    WS_VISIBLE,
                },
            },
        },
    };

    struct TestWindow(HWND);

    impl Drop for TestWindow {
        fn drop(&mut self) {
            unsafe {
                let _ = DestroyWindow(self.0);
            }
        }
    }

    struct TestDpi(DPI_AWARENESS_CONTEXT);

    impl Drop for TestDpi {
        fn drop(&mut self) {
            unsafe {
                SetThreadDpiAwarenessContext(self.0);
            }
        }
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop with Windows Graphics Capture"]
    fn live_window_pins_exact_capture_item() {
        h264::with_capture_apartment(|| unsafe {
            let previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            assert!(!previous.0.is_null());
            let _dpi = TestDpi(previous);
            let monitor = MonitorFromPoint(POINT::default(), MONITOR_DEFAULTTOPRIMARY);
            let (work, _) = monitor_geometry(monitor).unwrap();
            let instance = HINSTANCE(GetModuleHandleW(None)?.0);
            let create = |offset| {
                CreateWindowExW(
                    WS_EX_NOACTIVATE | WS_EX_TOPMOST,
                    w!("STATIC"),
                    w!("Skydive window source test"),
                    WS_POPUP | WS_VISIBLE,
                    work.x + offset,
                    work.y + offset,
                    240,
                    160,
                    None,
                    None,
                    Some(instance),
                    None,
                )
                .map(TestWindow)
            };
            let first = create(24)?;
            let other = create(50)?;
            let mut pid = 0;
            let thread = GetWindowThreadProcessId(first.0, Some(&mut pid));
            let window = Window {
                hwnd: first.0,
                pid,
                thread,
            };
            assert_eq!(pid, std::process::id());
            assert!(BoundWindow::pin(Window { pid: 0, ..window }, monitor)?.is_none());
            let pin = || {
                let (binding, selection) = BoundWindow::pin(window, monitor)?.unwrap();
                let source = Source::window(binding, &selection).unwrap();
                Ok::<_, Error>((source, selection))
            };
            let (source, selection) = pin()?;
            let Source::Window {
                binding,
                item,
                size,
                ..
            } = &source
            else {
                unreachable!()
            };
            assert!(binding.window() == window);
            assert_eq!(item.as_raw(), selection.item().as_raw());
            assert_eq!(
                *size,
                Size {
                    width: 240,
                    height: 160
                }
            );

            let place = |window, x, width| {
                SetWindowPos(
                    window,
                    None,
                    x,
                    work.y + 24,
                    width,
                    160,
                    SWP_NOACTIVATE | SWP_NOZORDER,
                )
            };
            place(other.0, work.x + 310, 240)?;
            DwmFlush()?;
            let other_window = Window {
                hwnd: other.0,
                ..window
            };
            let (other_binding, other_selection) =
                BoundWindow::pin(other_window, monitor)?.unwrap();
            assert_eq!(h264::item_size(other_selection.item())?, *size);
            assert!(Source::window(other_binding, &other_selection).is_ok());
            assert!(Source::window(*binding, &other_selection).is_err());
            assert!(Source::window(other_binding, &selection).is_err());
            let (new_binding, new_selection) = Selection::for_window(*binding)?;
            assert!(Source::window(new_binding, &new_selection).is_ok());
            assert!(Source::picker(&new_selection).is_err());
            assert!(Source::window(*binding, &new_selection).is_err());
            assert!(Source::window(new_binding, &selection).is_err());
            let unbound = Selection::new(selection.item().clone())?;
            assert!(Source::picker(&unbound).is_ok());
            assert!(Source::window(*binding, &unbound).is_err());
            for denied in [other_selection, new_selection, unbound] {
                assert!(
                    matches!(crate::picture_window::Task::start(*binding, denied),
                              Err(error) if error.code() == E_ABORT)
                );
            }
            place(other.0, work.x + 60, 240)?;
            DwmFlush()?;
            assert!(source.is_current());
            place(first.0, work.x + 40, 240)?;
            DwmFlush()?;
            assert!(!source.is_active());
            place(first.0, work.x + 24, 240)?;
            DwmFlush()?;
            assert!(!source.is_active());

            let (tracking, tracked_selection) = pin()?;
            tracking.begin_window_tracking()?;
            place(first.0, work.x + 40, 240)?;
            DwmFlush()?;
            let Source::Window {
                binding,
                item,
                closed,
                ..
            } = &tracking
            else {
                unreachable!()
            };
            let translated = binding.live_bounds().expect("same-work-area translation");
            assert_eq!(translated.x, work.x + 40);
            assert!(tracking.is_active() && tracking.is_current());
            assert!(!binding.is_current(), "Picture still requires exact bounds");
            assert_eq!(item.as_raw(), tracked_selection.item().as_raw());
            assert!(tracked_selection.matches_window(*binding));
            assert!(!closed.load(Ordering::Acquire));
            place(first.0, work.x + 40, 260)?;
            DwmFlush()?;
            assert!(!tracking.is_active());
            place(first.0, work.x + 24, 240)?;
            DwmFlush()?;
            assert!(!tracking.is_active());

            let (leaving, _leaving_selection) = pin()?;
            leaving.begin_window_tracking()?;
            place(first.0, work.right() - 120, 240)?;
            DwmFlush()?;
            assert!(!leaving.is_active());
            place(first.0, work.x + 24, 240)?;
            DwmFlush()?;
            assert!(!leaving.is_active());

            let (closing, _close_selection) = pin()?;
            closing.begin_window_tracking()?;
            drop(first);
            assert!(!closing.is_active());
            let _replacement = create(24)?;
            assert!(!closing.is_active());
            Ok(())
        })
        .unwrap();
    }
}

fn unavailable() -> io::Error {
    io::Error::other("Skydive Live was unavailable")
}
