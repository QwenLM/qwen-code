use crate::{
    live_audio::{MicGate, PlaybackGate, RoomPlaybackPacket, FRAME_SAMPLES},
    video::Size,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
        Arc, OnceLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[cfg(target_os = "windows")]
use {crate::picture_model::Route, std::path::PathBuf, url::Url};

#[cfg(target_os = "windows")]
pub(crate) struct Config {
    pub(crate) entry: PathBuf,
    pub(crate) gateway: String,
    pub(crate) livekit: String,
    host: String,
    token: String,
}

#[cfg(target_os = "windows")]
impl Config {
    pub(crate) fn selected() -> bool {
        std::env::var_os("QWEN_SKYDIVE_ROOM_ENTRY").is_some()
    }

    pub(crate) fn load() -> io::Result<Self> {
        fn origin(key: &str, secure: &str, loopback: &str) -> Option<Url> {
            let url = Url::parse(&std::env::var(key).ok()?).ok()?;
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
        let entry =
            PathBuf::from(std::env::var_os("QWEN_SKYDIVE_ROOM_ENTRY").ok_or_else(unavailable)?);
        let gateway = origin("SKYDIVE_GATEWAY_URL", "https", "http").ok_or_else(unavailable)?;
        let livekit = origin("SKYDIVE_LIVEKIT_URL", "wss", "ws").ok_or_else(unavailable)?;
        let model = origin("SKYDIVE_MODEL_API_HOST", "https", "").ok_or_else(unavailable)?;
        let (workspace, region) = model
            .host_str()
            .and_then(|host| host.split_once('.'))
            .ok_or_else(unavailable)?;
        let token = std::env::var("SKYDIVE_DEVICE_TOKEN").map_err(|_| unavailable())?;
        if !entry.is_absolute()
            || !entry.is_file()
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
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(unavailable());
        }
        Ok(Self {
            entry,
            gateway: gateway.origin().ascii_serialization(),
            livekit: livekit.origin().ascii_serialization(),
            host: model.origin().ascii_serialization(),
            token,
        })
    }

    pub(crate) fn route(&self, model: &str) -> Route {
        Route {
            model: model.into(),
            endpoint: format!("{}/api/v1/webrtc/realtime?model={model}", self.host),
        }
    }

    pub(crate) fn configure(&self, command: &mut Command) {
        command
            .env("SKYDIVE_GATEWAY_URL", &self.gateway)
            .env("SKYDIVE_LIVEKIT_URL", &self.livekit)
            .env("SKYDIVE_DEVICE_TOKEN", &self.token)
            .env("SKYDIVE_MODEL_API_HOST", &self.host);
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Event {
    Ready,
    Consumed,
    Observed {
        width: usize,
        height: usize,
        layout: u32,
    },
    Text {
        text: String,
        layout: u32,
    },
    #[serde(rename = "microphoneReady")]
    MicrophoneReady,
    #[serde(rename = "microphoneActive")]
    MicrophoneActive {
        epoch: u32,
    },
    #[serde(rename = "microphoneStopped")]
    MicrophoneStopped {
        epoch: u32,
    },
    #[serde(rename = "responseTarget")]
    ResponseTarget {
        #[serde(rename = "responseId")]
        response_id: Option<String>,
    },
    #[serde(rename = "responseCancelled")]
    ResponseCancelled {
        #[serde(rename = "responseId")]
        response_id: String,
    },
    #[serde(rename = "lineInk")]
    LineInk {
        layout: u32,
        event: serde_json::Value,
    },
    #[serde(rename = "playbackReady")]
    PlaybackReady,
    #[serde(rename = "playbackEnded")]
    PlaybackEnded,
    Playback {
        seq: u64,
        #[serde(rename = "sentAt")]
        sent_at: u64,
        pcm: String,
    },
    #[serde(skip)]
    LinePreview(crate::live_line_ink::Update),
}

struct Packet {
    bytes: Vec<u8>,
    expires: Instant,
    video_layout: Option<u32>,
    microphone: Option<(Arc<MicGate>, u32)>,
}

impl Packet {
    fn write_to(
        &self,
        input: &mut impl Write,
        minimum_layout: u32,
        now: Instant,
        consumed: &SyncSender<io::Result<Event>>,
    ) -> io::Result<()> {
        let expired = now >= self.expires;
        if self
            .video_layout
            .is_some_and(|layout| layout < minimum_layout || expired)
            || self
                .microphone
                .as_ref()
                .is_some_and(|(gate, epoch)| !gate.permits(u64::from(*epoch)) || expired)
        {
            return consumed
                .try_send(Ok(Event::Consumed))
                .map_err(io::Error::other);
        }
        if expired {
            return Err(unavailable());
        }
        input.write_all(&self.bytes)
    }
}

pub(crate) struct Peer {
    child: Child,
    sender: Option<SyncSender<Packet>>,
    writer: Option<JoinHandle<()>>,
    messages: Receiver<io::Result<Event>>,
    stopped: Arc<AtomicBool>,
    sources: Arc<OnceLock<Vec<Arc<AtomicBool>>>>,
    minimum_layout: Arc<AtomicU32>,
    ready: bool,
    pending: bool,
    observed_layout: u32,
    submitted_layout: u32,
    line_ink: Option<crate::live_line_ink::Tracker>,
    ink_layout: Option<u32>,
    ink_cancel: Option<String>,
    size: Option<Size>,
    playback_gate: Option<Arc<PlaybackGate>>,
}

impl Peer {
    pub(crate) fn start(
        command: &mut Command,
        active: Arc<dyn Fn() -> bool + Send + Sync>,
        line_ink: bool,
        playback: Option<(Arc<PlaybackGate>, SyncSender<RoomPlaybackPacket>)>,
    ) -> io::Result<Self> {
        if !active() {
            return Err(unavailable());
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()?;
        let mut input = child.stdin.take().expect("room publisher stdin is piped");
        let output = child.stderr.take().expect("room publisher stderr is piped");
        let playback_gate = playback.as_ref().map(|(gate, _)| Arc::clone(gate));
        let (events, messages) = mpsc::sync_channel(8);
        let (sender, frames) = mpsc::sync_channel::<Packet>(1);
        let stopped = Arc::new(AtomicBool::new(false));
        let stopping = Arc::clone(&stopped);
        let sources = Arc::new(OnceLock::<Vec<Arc<AtomicBool>>>::new());
        let captured = Arc::clone(&sources);
        let minimum_layout = Arc::new(AtomicU32::new(1));
        let writer_layout = Arc::clone(&minimum_layout);
        let consumed = events.clone();
        let writer = thread::spawn(move || {
            while let Ok(packet) = frames.recv() {
                if stopping.load(Ordering::Acquire)
                    || !active()
                    || captured.get().is_some_and(|latches| {
                        latches.iter().any(|closed| closed.load(Ordering::Acquire))
                    })
                {
                    break;
                }
                if packet
                    .write_to(
                        &mut input,
                        writer_layout.load(Ordering::Acquire),
                        Instant::now(),
                        &consumed,
                    )
                    .is_err()
                {
                    break;
                }
            }
        });
        thread::spawn(move || {
            let mut reader = BufReader::new(output);
            let limit = if line_ink { 11 * 1024 } else { 4096 };
            let mut last_seq = 0;
            loop {
                let mut message = Vec::new();
                let parsed = (&mut reader)
                    .take((limit + 1) as u64)
                    .read_until(b'\n', &mut message)
                    .and_then(|bytes| {
                        if bytes > limit || !message.ends_with(b"\n") {
                            return Err(unavailable());
                        }
                        serde_json::from_slice(&message).map_err(io::Error::other)
                    });
                if let Ok(Event::Playback { seq, sent_at, pcm }) = parsed.as_ref() {
                    let Some((gate, sender)) = playback.as_ref() else {
                        let _ = events.try_send(Err(unavailable()));
                        break;
                    };
                    let age = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .ok()
                        .and_then(|now| (now.as_millis() as u64).checked_sub(*sent_at));
                    if let Some(age) =
                        age.filter(|age| *age <= 120 && gate.playing() && *seq > last_seq)
                    {
                        let mut bytes = [0; FRAME_SAMPLES * 2];
                        if pcm.len() != 2560
                            || STANDARD.decode_slice(pcm, &mut bytes) != Ok(bytes.len())
                        {
                            let _ = events.try_send(Err(unavailable()));
                            break;
                        }
                        let mut samples = [0; FRAME_SAMPLES * 2];
                        for (source, stereo) in
                            bytes.chunks_exact(2).zip(samples.chunks_exact_mut(2))
                        {
                            stereo.fill(i16::from_le_bytes([source[0], source[1]]));
                        }
                        last_seq = *seq;
                        if let Some(received_at) =
                            Instant::now().checked_sub(Duration::from_millis(age))
                        {
                            let _ = sender.try_send(RoomPlaybackPacket {
                                samples,
                                received_at,
                            });
                        }
                    }
                    continue;
                }
                if matches!(parsed, Ok(Event::PlaybackEnded)) {
                    if let Some((gate, _)) = &playback {
                        gate.revoke();
                    }
                }
                let failed = parsed.is_err();
                if events.try_send(parsed).is_err() || failed {
                    break;
                }
            }
            if let Some((gate, _)) = playback {
                gate.revoke();
            }
        });
        Ok(Self {
            child,
            sender: Some(sender),
            writer: Some(writer),
            messages,
            stopped,
            sources,
            minimum_layout,
            ready: false,
            pending: false,
            observed_layout: 0,
            submitted_layout: 0,
            line_ink: line_ink.then(crate::live_line_ink::Tracker::default),
            ink_layout: None,
            ink_cancel: None,
            size: None,
            playback_gate,
        })
    }

    pub(crate) fn receive(&mut self, wait: Duration) -> io::Result<Option<Event>> {
        self.receive_after_layout(wait, || Ok(None))
    }

    pub(crate) fn receive_after_layout(
        &mut self,
        wait: Duration,
        refresh_layout: impl FnOnce() -> io::Result<Option<u32>>,
    ) -> io::Result<Option<Event>> {
        let message = match self.messages.recv_timeout(wait) {
            Ok(result) => Some(result?),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => return Err(unavailable()),
        };
        if let Some(layout) = refresh_layout()? {
            self.require_layout(layout);
        }
        let Some(event) = message else {
            return Ok(None);
        };
        match &event {
            Event::Ready if !self.ready => self.ready = true,
            Event::Consumed if self.pending => self.pending = false,
            Event::Observed { width, height, layout } if (1..=self.submitted_layout).contains(layout)
                && self.size == Some(Size { width: *width, height: *height }) => {
                if *layout <= self.observed_layout { return Ok(None); }
                self.observed_layout = *layout;
                self.update_line_admission();
            }
            Event::Text { text, layout } if self.observed_layout > 0 && *layout > 0 && !text.is_empty() && text.encode_utf16().count() <= 600
                && !text.chars().any(|ch| ch.is_control() || matches!(ch, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')) => {
                if *layout != self.observed_layout || Some(*layout) != self.ink_layout { return Ok(None); }
            }
            Event::MicrophoneReady | Event::MicrophoneActive { .. } | Event::MicrophoneStopped { .. } if self.observed_layout > 0 => {}
            Event::PlaybackReady if self.observed_layout > 0 && self.playback_gate.is_some() => {}
            Event::PlaybackEnded if self.playback_gate.is_some() => {}
            Event::ResponseTarget { response_id } if self.observed_layout > 0 && response_id.as_deref().is_none_or(valid_response_id) => {}
            Event::ResponseCancelled { response_id } if self.observed_layout > 0 && valid_response_id(response_id) => {
                if self.line_ink.is_some() {
                    if self.ink_cancel.as_deref() != Some(response_id) { return Err(unavailable()); }
                    self.ink_cancel = None;
                    self.update_line_admission();
                }
            }
            Event::LineInk { layout, event } if self.observed_layout > 0 => {
                let Some(lines) = self.line_ink.as_mut() else { return Err(unavailable()); };
                if Some(*layout) != self.ink_layout || *layout != self.observed_layout || self.ink_cancel.is_some() { return Ok(None); }
                return Ok(lines.receive(event, Instant::now()).map(Event::LinePreview));
            }
            _ => return Err(unavailable()),
        }
        Ok(Some(event))
    }

    pub(crate) fn can_submit(&self) -> bool {
        self.ready && !self.pending && !self.stopped.load(Ordering::Acquire)
    }

    #[cfg(target_os = "windows")]
    pub(crate) fn playback_source(&self) -> io::Result<impl Fn() -> bool + Send + 'static> {
        use std::os::windows::io::{AsHandle, AsRawHandle};
        use windows::Win32::{
            Foundation::{HANDLE, WAIT_TIMEOUT},
            System::Threading::WaitForSingleObject,
        };

        let handle = self.child.as_handle().try_clone_to_owned()?;
        Ok(move || unsafe {
            WaitForSingleObject(HANDLE(handle.as_raw_handle()), 0) == WAIT_TIMEOUT
        })
    }

    pub(crate) fn bind_sources(&self, latches: Vec<Arc<AtomicBool>>) -> io::Result<()> {
        self.sources.set(latches).map_err(|_| unavailable())
    }

    pub(crate) fn submit(
        &mut self,
        size: Size,
        nv12: &[u8],
        layout: u32,
        capture_us: u64,
        expires: Instant,
    ) -> io::Result<()> {
        if !self.can_submit()
            || !(2..=1920).contains(&size.width)
            || !(2..=1048).contains(&size.height)
            || layout < self.minimum_layout.load(Ordering::Acquire)
            || layout < self.submitted_layout
            || capture_us == 0
            || size.width % 2 != 0
            || size.height % 2 != 0
            || nv12.len() != size.nv12_len()
            || self.size.is_some_and(|current| current != size)
        {
            return Err(unavailable());
        }
        let mut bytes = Vec::with_capacity(17 + nv12.len());
        bytes.push(0x11);
        bytes.extend((size.width as u16).to_be_bytes());
        bytes.extend((size.height as u16).to_be_bytes());
        bytes.extend(layout.to_be_bytes());
        bytes.extend(capture_us.to_be_bytes());
        bytes.extend_from_slice(nv12);
        self.sender
            .as_ref()
            .ok_or_else(unavailable)?
            .try_send(Packet {
                bytes,
                expires,
                video_layout: Some(layout),
                microphone: None,
            })
            .map_err(|_| unavailable())?;
        self.size = Some(size);
        self.pending = true;
        self.submitted_layout = layout;
        self.ink_layout = Some(layout);
        self.update_line_admission();
        Ok(())
    }

    pub(crate) fn microphone_control(&mut self, enabled: bool, epoch: u32) -> io::Result<()> {
        self.submit_audio(
            if enabled { 0x21 } else { 0x22 },
            epoch,
            0,
            &[],
            Instant::now() + Duration::from_secs(2),
            None,
        )
    }

    pub(crate) fn microphone_audio(
        &mut self,
        epoch: u32,
        capture_us: u64,
        pcm: &[u8],
        expires: Instant,
        gate: Arc<MicGate>,
    ) -> io::Result<()> {
        if pcm.len() != 1920 || capture_us == 0 {
            return Err(unavailable());
        }
        self.submit_audio(0x23, epoch, capture_us, pcm, expires, Some((gate, epoch)))
    }

    pub(crate) fn mute_playback(&mut self) -> io::Result<()> {
        self.submit_audio(
            0x32,
            1,
            0,
            &[],
            Instant::now() + Duration::from_secs(2),
            None,
        )
    }

    pub(crate) fn cancel_response(&mut self, id: &str, expires: Instant) -> io::Result<()> {
        if self.observed_layout == 0 || !self.can_submit() || !valid_response_id(id) {
            return Err(unavailable());
        }
        let mut bytes = vec![0x31, 0, id.len() as u8, 0, 0, 0, 0, 0, 1];
        bytes.extend_from_slice(&0u64.to_be_bytes());
        bytes.extend_from_slice(id.as_bytes());
        self.enqueue(Packet {
            bytes,
            expires,
            video_layout: None,
            microphone: None,
        })?;
        if self.line_ink.is_some() {
            self.ink_cancel = Some(id.to_owned());
            self.update_line_admission();
        }
        Ok(())
    }

    fn require_layout(&mut self, layout: u32) {
        self.minimum_layout.fetch_max(layout, Ordering::Release);
        self.ink_layout = None;
        self.update_line_admission();
    }

    fn update_line_admission(&mut self) {
        if let Some(lines) = &mut self.line_ink {
            lines.set_available(
                self.ink_layout == Some(self.observed_layout) && self.ink_cancel.is_none(),
            );
        }
    }

    fn submit_audio(
        &mut self,
        format: u8,
        epoch: u32,
        capture_us: u64,
        pcm: &[u8],
        expires: Instant,
        microphone: Option<(Arc<MicGate>, u32)>,
    ) -> io::Result<()> {
        if self.observed_layout == 0 || !self.can_submit() || epoch == 0 {
            return Err(unavailable());
        }
        let mut bytes = vec![format, 0, 0, 0, 0];
        bytes.extend_from_slice(&epoch.to_be_bytes());
        bytes.extend_from_slice(&capture_us.to_be_bytes());
        bytes.extend_from_slice(pcm);
        self.enqueue(Packet {
            bytes,
            expires,
            video_layout: None,
            microphone,
        })
    }

    fn enqueue(&mut self, packet: Packet) -> io::Result<()> {
        self.sender
            .as_ref()
            .ok_or_else(unavailable)?
            .try_send(packet)
            .map_err(|_| unavailable())?;
        self.pending = true;
        Ok(())
    }

    pub(crate) fn close(&mut self) -> io::Result<()> {
        if let Some(gate) = &self.playback_gate {
            gate.revoke();
        }
        self.stopped.store(true, Ordering::Release);
        drop(self.sender.take());
        let deadline = Instant::now() + Duration::from_secs(2);
        let stopped = loop {
            match self.child.try_wait() {
                Ok(Some(_)) => break Ok(()),
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                _ => {
                    let _ = self.child.kill();
                    break self.child.wait().map(drop);
                }
            }
        };
        stopped?;
        if let Some(writer) = self.writer.take() {
            writer.join().map_err(|_| unavailable())?;
        }
        Ok(())
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn unavailable() -> io::Error {
    io::Error::other("Skydive room was unavailable")
}

fn valid_response_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub(crate) fn self_test() -> io::Result<()> {
    let env = |name| std::env::var(name).map_err(|_| unavailable());
    let gateway = env("SKYDIVE_GATEWAY_URL")?;
    let livekit = env("SKYDIVE_LIVEKIT_URL")?;
    if !gateway.starts_with("http://127.0.0.1:") || !livekit.starts_with("ws://127.0.0.1:") {
        return Err(unavailable());
    }
    let mut command = Command::new(env("SKYDIVE_TEST_NODE")?);
    command
        .arg(env("SKYDIVE_TEST_ROOM_ENTRY")?)
        .env_clear()
        .env("SKYDIVE_GATEWAY_URL", gateway)
        .env("SKYDIVE_LIVEKIT_URL", livekit)
        .env("SKYDIVE_DEVICE_TOKEN", env("SKYDIVE_DEVICE_TOKEN")?);
    if let Some(root) = std::env::var_os("SystemRoot") {
        command.env("SystemRoot", root);
    }
    let line_ink = matches!(env("SKYDIVE_TEST_ROOM_LINE_INK").as_deref(), Ok("1"));
    let playback = matches!(env("SKYDIVE_TEST_ROOM_PLAYBACK").as_deref(), Ok("1"));
    if line_ink && playback {
        return Err(unavailable());
    }
    if line_ink {
        command.env("SKYDIVE_DEVICE_LINE_INK", "1");
    }
    let gate = Arc::new(PlaybackGate::default());
    let (tx, rx) = mpsc::sync_channel(4);
    if playback {
        command.env("SKYDIVE_DEVICE_PLAYBACK", "1");
    }
    let mut peer = Peer::start(
        &mut command,
        Arc::new(|| true),
        line_ink,
        playback.then_some((Arc::clone(&gate), tx)),
    )?;
    peer.bind_sources(Vec::new())?;
    let size = Size {
        width: 960,
        height: 540,
    };
    let mut pixels = vec![128; size.nv12_len()];
    let paint_luma = |pixels: &mut [u8], left, right| {
        for row in pixels[..size.width * size.height].chunks_exact_mut(size.width) {
            row[..size.width / 2].fill(left);
            row[size.width / 2..].fill(right);
        }
    };
    paint_luma(&mut pixels, 40, 200);
    let started = Instant::now();
    let deadline = started + Duration::from_secs(25);
    let mut next_frame = Instant::now();
    let mut layout = 1;
    let mut request_cancel = false;
    let mut mute_sent = false;
    while Instant::now() < deadline {
        match peer.receive(Duration::from_millis(25))? {
            Some(Event::Observed {
                layout: confirmed, ..
            }) if !line_ink && !playback && confirmed == layout => {
                if layout == 2 {
                    return peer.close();
                }
                layout = 2;
                peer.require_layout(layout);
                paint_luma(&mut pixels, 200, 40);
            }
            Some(Event::PlaybackReady) if playback => {
                if !gate.start() {
                    return Err(unavailable());
                }
            }
            Some(Event::Text { text, .. }) if playback && text == "Playback muted." => {
                if !mute_sent || !gate.revoked() || rx.try_recv().is_ok() {
                    return Err(unavailable());
                }
                return peer.close();
            }
            Some(Event::LinePreview(crate::live_line_ink::Update::Preview(preview))) => {
                if preview.response != format!("ink_{layout}")
                    || preview.drawing.stroke.as_ref().map(Vec::len) != Some(2)
                {
                    return Err(unavailable());
                }
                if layout == 1 {
                    layout = 2;
                    peer.require_layout(layout);
                } else {
                    request_cancel = true;
                }
            }
            Some(Event::ResponseCancelled { response_id })
                if line_ink && response_id == "ink_2" =>
            {
                return peer.close();
            }
            _ => {}
        }
        if playback && !mute_sent && peer.can_submit() {
            if let Ok(packet) = rx.try_recv() {
                if packet.received_at.elapsed() > Duration::from_millis(120)
                    || packet.samples.iter().any(|sample| *sample != 0x2222)
                {
                    return Err(unavailable());
                }
                gate.revoke();
                peer.mute_playback()?;
                mute_sent = true;
                continue;
            }
        }
        if request_cancel && peer.can_submit() {
            peer.cancel_response("ink_2", Instant::now() + Duration::from_secs(2))?;
            request_cancel = false;
            continue;
        }
        if peer.can_submit() && Instant::now() >= next_frame {
            let now = Instant::now();
            let capture_us = started.elapsed().as_micros() as u64 + 1;
            peer.submit(
                size,
                &pixels,
                layout,
                capture_us,
                now + Duration::from_millis(350),
            )?;
            next_frame = now + Duration::from_millis(125);
        }
    }
    Err(unavailable())
}

#[cfg(test)]
#[test]
fn room_discards_old_ink_while_frame_receipt_is_pending() {
    use crate::{canvas::Primary, live_line_ink::Update};
    use serde_json::json;

    let child = Command::new(std::env::current_exe().unwrap())
        .arg("--list")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let (events, messages) = mpsc::sync_channel(2);
    let (sender, frames) = mpsc::sync_channel(1);
    let mut peer = Peer {
        child,
        sender: Some(sender),
        writer: None,
        messages,
        stopped: Arc::new(AtomicBool::new(false)),
        sources: Arc::new(OnceLock::new()),
        minimum_layout: Arc::new(AtomicU32::new(1)),
        ready: false,
        pending: false,
        observed_layout: 0,
        submitted_layout: 0,
        line_ink: Some(Default::default()),
        ink_layout: None,
        ink_cancel: None,
        size: None,
        playback_gate: None,
    };
    let now = Instant::now();
    let wait = Duration::ZERO;
    let send = |event| events.send(Ok(event)).unwrap();
    let size = Size {
        width: 2,
        height: 2,
    };
    let submit = |peer: &mut Peer, layout| {
        peer.submit(
            size,
            &[128; 6],
            layout,
            u64::from(layout),
            now + Duration::from_secs(5),
        )
        .unwrap();
        frames.try_recv().unwrap()
    };
    let created = |layout, id| Event::LineInk {
        layout,
        event: json!({"type": "response.created", "response": {"id": id}}),
    };
    let delta = |layout, response, id, lines| Event::LineInk {
        layout,
        event: json!({
            "type": "response.text.delta", "response_id": response, "event_id": id,
            "item_id": "item", "output_index": 0, "content_index": 0, "delta": lines,
        }),
    };
    let stroke = "skydive-lines/1\nPEN p1\nPOINT p1 10 10 400 0\nPOINT p1 20 20 500 12\n";

    send(Event::Ready);
    assert!(matches!(peer.receive(wait).unwrap(), Some(Event::Ready)));
    let queued = submit(&mut peer, 1);
    send(Event::Observed {
        width: 2,
        height: 2,
        layout: 1,
    });
    assert!(matches!(
        peer.receive(wait).unwrap(),
        Some(Event::Observed { .. })
    ));
    send(created(1, "old"));
    assert!(matches!(
        peer.receive(wait).unwrap(),
        Some(Event::LinePreview(Update::Clear))
    ));
    send(delta(1, "old", "initial", stroke));
    assert!(
        matches!(peer.receive(wait).unwrap(), Some(Event::LinePreview(Update::Preview(view)))
        if view.response == "old" && view.drawing.stroke.as_ref().is_some_and(|points| points.len() == 2))
    );

    let mut primary = Primary::default();
    assert!(peer
        .receive_after_layout(wait, || Ok(primary.update(1, now).then_some(2)))
        .unwrap()
        .is_none());
    send(delta(1, "old", "before_switch", "POINT p1 30 30 500 24\n"));
    assert!(matches!(
        peer.receive_after_layout(wait, || Ok(primary.update(1, now + Duration::from_millis(149)).then_some(2)))
            .unwrap(),
        Some(Event::LinePreview(Update::Preview(view))) if view.drawing.stroke.as_ref().is_some_and(|points| points.len() == 3)
    ));
    send(delta(1, "old", "after_switch", "POINT p1 40 40 500 36\n"));
    assert!(peer
        .receive_after_layout(wait, || Ok(primary
            .update(1, now + Duration::from_millis(150))
            .then_some(2)))
        .unwrap()
        .is_none());
    assert!(!peer.can_submit());

    let minimum_layout = peer.minimum_layout.load(Ordering::Acquire);
    let mut written = Vec::new();
    queued
        .write_to(&mut written, minimum_layout, now, &events)
        .unwrap();
    assert!(written.is_empty());
    assert!(matches!(peer.receive(wait).unwrap(), Some(Event::Consumed)));
    let expired = submit(&mut peer, 2);
    expired
        .write_to(&mut written, minimum_layout, expired.expires, &events)
        .unwrap();
    assert!(written.is_empty());
    assert!(matches!(peer.receive(wait).unwrap(), Some(Event::Consumed)));
    let fresh = submit(&mut peer, 2);
    fresh
        .write_to(&mut written, minimum_layout, now, &events)
        .unwrap();
    assert_eq!(written, fresh.bytes);
    send(Event::Observed {
        width: 2,
        height: 2,
        layout: 1,
    });
    assert!(peer.receive(wait).unwrap().is_none());
    send(created(2, "premature"));
    assert!(peer.receive(wait).unwrap().is_none());
    send(Event::Observed {
        width: 2,
        height: 2,
        layout: 2,
    });
    assert!(matches!(
        peer.receive(wait).unwrap(),
        Some(Event::Observed { layout: 2, .. })
    ));
    send(Event::Text {
        text: "Stale text".into(),
        layout: 1,
    });
    assert!(peer.receive(wait).unwrap().is_none());
    send(Event::Text {
        text: "Current text".into(),
        layout: 2,
    });
    assert!(matches!(
        peer.receive(wait).unwrap(),
        Some(Event::Text { layout: 2, .. })
    ));
    send(delta(2, "premature", "late", stroke));
    assert!(peer.receive(wait).unwrap().is_none());
    send(created(2, "new"));
    assert!(matches!(
        peer.receive(wait).unwrap(),
        Some(Event::LinePreview(Update::Clear))
    ));
    send(delta(2, "new", "fresh", stroke));
    assert!(
        matches!(peer.receive(wait).unwrap(), Some(Event::LinePreview(Update::Preview(view)))
        if view.response == "new" && view.drawing.stroke.as_ref().is_some_and(|points| points.len() == 2))
    );
}

#[cfg(test)]
#[test]
fn pipe_writer_preserves_controls_and_approved_microphone_across_layouts() {
    let now = Instant::now();
    let gate = Arc::new(MicGate::default());
    gate.enable();
    let epoch = gate.wanted().unwrap() as u32;
    let microphone = Packet {
        bytes: vec![0x23],
        expires: now + Duration::from_secs(1),
        video_layout: None,
        microphone: Some((Arc::clone(&gate), epoch)),
    };
    let control = Packet {
        bytes: vec![0x31],
        expires: microphone.expires,
        video_layout: None,
        microphone: None,
    };
    let mut written = Vec::new();
    let (consumed, skipped) = mpsc::sync_channel(1);
    microphone
        .write_to(&mut written, 2, now, &consumed)
        .unwrap();
    control.write_to(&mut written, 2, now, &consumed).unwrap();
    gate.disable();
    microphone
        .write_to(&mut written, 2, now, &consumed)
        .unwrap();
    assert!(matches!(skipped.try_recv(), Ok(Ok(Event::Consumed))));
    assert!(control
        .write_to(&mut written, 2, control.expires, &consumed)
        .is_err());
    assert!(matches!(skipped.try_recv(), Err(mpsc::TryRecvError::Empty)));
    assert_eq!(written, [0x23, 0x31]);
}

#[cfg(test)]
#[test]
#[ignore = "requires a disposable LiveKit room service fixture"]
fn room_client_loopback() {
    self_test().unwrap();
}
