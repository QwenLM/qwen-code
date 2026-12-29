use crate::live_audio::{
    MicGate, Packet as VoicePacket, PlaybackGate, PlaybackInput, PlaybackPacket,
};
use crate::live_ink;
use crate::live_ink_feedback::Feedback;
use crate::live_line_ink;
use crate::live_response_cancel::{Decision, ResponseCancel};
use crate::video::profile_supported;
use serde_json::{json, Value};
use std::{
    io,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::{sync::mpsc, time};
use webrtc::{
    api::{
        interceptor_registry::{configure_rtcp_reports, configure_twcc_receiver_only},
        media_engine::{MediaEngine, MIME_TYPE_H264, MIME_TYPE_OPUS},
        setting_engine::SettingEngine,
        APIBuilder,
    },
    data_channel::{data_channel_state::RTCDataChannelState, RTCDataChannel},
    interceptor::registry::Registry,
    peer_connection::{
        configuration::RTCConfiguration, peer_connection_state::RTCPeerConnectionState,
        sdp::session_description::RTCSessionDescription, RTCPeerConnection,
    },
    rtcp::payload_feedbacks::{
        full_intra_request::FullIntraRequest, picture_loss_indication::PictureLossIndication,
    },
    rtp::{
        codecs::{h264::H264Payloader, opus::OpusPayloader},
        packetizer::{new_packetizer, Packetizer, Payloader},
        sequence::new_random_sequencer,
    },
    rtp_transceiver::{
        rtp_codec::{RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType},
        rtp_transceiver_direction::RTCRtpTransceiverDirection,
        RTCPFeedback, RTCRtpTransceiver, RTCRtpTransceiverInit,
    },
    sdp::description::common::Attribute,
    track::track_local::{track_local_static_rtp::TrackLocalStaticRTP, TrackLocalWriter},
};

const MAX_SDP_BYTES: usize = 128 * 1024;
const MAX_EVENT_BYTES: usize = 64 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
static NEXT_CANCEL: AtomicU64 = AtomicU64::new(1);

pub(crate) struct LivePeer {
    connection: Arc<RTCPeerConnection>,
    video: Arc<RTCRtpTransceiver>,
    audio: Arc<RTCRtpTransceiver>,
    voice: Option<Outbound>,
    playback: Option<Arc<PlaybackGate>>,
    codec: RTCRtpCodecCapability,
    incoming: mpsc::Receiver<Message>,
    ingress: Arc<AtomicUsize>,
    event_failed: Arc<AtomicBool>,
    layout: u64,
    admitted_layout: Arc<AtomicU64>,
    publishing: Option<Publishing>,
    reserve_ink: bool,
    ink: live_ink::Tracker,
    reserve_line_ink: bool,
    line_ink: live_line_ink::Tracker,
    feedback: Option<Feedback>,
    response_cancel: ResponseCancel,
    cancel_enabled: bool,
}

#[derive(Default)]
pub(crate) struct LiveUpdates {
    pub(crate) text: Option<String>,
    pub(crate) text_response_id: Option<String>,
    pub(crate) ink: Option<live_ink::Update>,
    pub(crate) ink_response_id: Option<String>,
    pub(crate) response_cancelled: bool,
}

impl LiveUpdates {
    pub(crate) fn discard_response(&mut self, target: &str) {
        if self
            .text_response_id
            .as_deref()
            .is_none_or(|id| id == target)
        {
            self.text = None;
        }
        if matches!(
            self.ink,
            Some(live_ink::Update::Preview { .. } | live_ink::Update::LinePreview(_))
        ) && self
            .ink_response_id
            .as_deref()
            .is_none_or(|id| id == target)
        {
            self.ink = None;
        }
    }
}

struct Publishing {
    channel: Arc<RTCDataChannel>,
    video: Outbound,
    keyframe: Arc<AtomicBool>,
    session_id: String,
    model: String,
    sent_video: bool,
}

struct Outbound {
    track: Arc<TrackLocalStaticRTP>,
    packetizer: Box<dyn Packetizer + Send + Sync>,
    rtp_origin: Option<(i64, u32)>,
    rate: u32,
}

impl Outbound {
    fn new(
        codec: RTCRtpCodecCapability,
        label: &str,
        payload: u8,
        payloader: impl Payloader + Send + Sync + 'static,
    ) -> Self {
        let rate = codec.clock_rate;
        Self {
            track: Arc::new(TrackLocalStaticRTP::new(
                codec,
                label.to_owned(),
                "skydive".into(),
            )),
            packetizer: Box::new(new_packetizer(
                1200,
                payload,
                0,
                Box::new(payloader),
                Box::new(new_random_sequencer()),
                rate,
            )),
            rtp_origin: None,
            rate,
        }
    }

    async fn send(
        &mut self,
        bytes: Vec<u8>,
        captured_at: i64,
        authorized: impl Fn() -> bool,
    ) -> io::Result<()> {
        if !authorized() {
            return Err(unavailable());
        }
        let packets = self
            .packetizer
            .packetize(&bytes.into(), 0)
            .map_err(io::Error::other)?;
        let first = packets.first().ok_or_else(unavailable)?;
        let (origin, timestamp) = *self
            .rtp_origin
            .get_or_insert((captured_at, first.header.timestamp));
        let offset = captured_at
            .checked_sub(origin)
            .filter(|value| *value >= 0)
            .ok_or_else(unavailable)?;
        let scaled = u128::from(offset as u64) * u128::from(self.rate);
        let rtp_time = timestamp.wrapping_add((scaled / 10_000_000) as u32);
        for mut packet in packets {
            if !authorized() {
                return Err(unavailable());
            }
            packet.header.timestamp = rtp_time;
            if rtc(self.track.write_rtp(&packet).await)? == 0 {
                return Err(unavailable());
            }
        }
        Ok(())
    }
}

struct Message {
    channel: Arc<RTCDataChannel>,
    event: Value,
    layout: u64,
}

impl LivePeer {
    pub(crate) async fn new(
        profile: &str,
        loopback: bool,
        reserve_voice: bool,
        playback: Option<PlaybackInput>,
        reserve_ink: bool,
        reserve_feedback: bool,
        reserve_line_ink: bool,
    ) -> io::Result<Self> {
        if reserve_line_ink && (reserve_ink || reserve_feedback || playback.is_some()) {
            return Err(unavailable());
        }
        let (connection, codec) = connection(profile, loopback).await?;
        let video = rtc(connection
            .add_transceiver_from_kind(
                RTPCodecType::Video,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Sendonly,
                    send_encodings: vec![],
                }),
            )
            .await)?;
        let voice =
            reserve_voice.then(|| Outbound::new(opus_codec(), "skydive-mic", 111, OpusPayloader));
        let direction =
            RTCRtpTransceiverDirection::from_send_recv(reserve_voice, playback.is_some());
        let audio = if let Some(voice) = &voice {
            // Reserve a track with no source. The Opus writer never runs without a current Mic grant.
            rtc(connection
                .add_transceiver_from_track(
                    voice.track.clone(),
                    Some(RTCRtpTransceiverInit {
                        direction,
                        send_encodings: vec![],
                    }),
                )
                .await)?
        } else {
            let audio = rtc(connection
                .add_transceiver_from_kind(
                    RTPCodecType::Audio,
                    Some(RTCRtpTransceiverInit {
                        direction: RTCRtpTransceiverDirection::Recvonly,
                        send_encodings: vec![],
                    }),
                )
                .await)?;
            audio.set_direction(direction).await;
            audio
        };
        let playback_gate = playback.as_ref().map(|input| Arc::clone(&input.gate));
        if let Some(playback) = playback {
            let expected = Arc::downgrade(&audio);
            let claimed = AtomicBool::new(false);
            connection.on_track(Box::new(move |track, _, transceiver| {
                if expected
                    .upgrade()
                    .is_some_and(|audio| Arc::ptr_eq(&audio, &transceiver))
                    && track
                        .codec()
                        .capability
                        .mime_type
                        .eq_ignore_ascii_case(MIME_TYPE_OPUS)
                    && !claimed.swap(true, Ordering::AcqRel)
                {
                    let gate = Arc::clone(&playback.gate);
                    let sender = playback.sender.clone();
                    let ssrc = track.ssrc();
                    tokio::spawn(async move {
                        while let Ok((packet, _)) = track.read_rtp().await {
                            if gate.playing()
                                && packet.header.payload_type == 111
                                && packet.header.ssrc == ssrc
                                && (1..=1_500).contains(&packet.payload.len())
                            {
                                let _ = sender.try_send(PlaybackPacket {
                                    sequence: packet.header.sequence_number,
                                    bytes: packet.payload.to_vec(),
                                    received_at: Instant::now(),
                                });
                            }
                        }
                    });
                }
                Box::pin(async {})
            }));
        }
        let (events, incoming) = mpsc::channel(32);
        let event_failed = Arc::new(AtomicBool::new(false));
        let ingress = Arc::new(AtomicUsize::new(0));
        let admitted_layout = Arc::new(AtomicU64::new(0));
        let remote_events = events.clone();
        let remote_event_failed = Arc::clone(&event_failed);
        let remote_ingress = Arc::clone(&ingress);
        let remote_layout = Arc::clone(&admitted_layout);
        connection.on_data_channel(Box::new(move |channel| {
            if matches!(channel.label(), "txt" | "oai-events") {
                watch(
                    &channel,
                    remote_events.clone(),
                    Arc::clone(&remote_event_failed),
                    Arc::clone(&remote_ingress),
                    Arc::clone(&remote_layout),
                );
            }
            Box::pin(async {})
        }));
        let channel = rtc(connection.create_data_channel("oai-events", None).await)?;
        watch(
            &channel,
            events,
            Arc::clone(&event_failed),
            Arc::clone(&ingress),
            Arc::clone(&admitted_layout),
        );
        Ok(Self {
            connection,
            video,
            audio,
            voice,
            playback: playback_gate,
            codec,
            incoming,
            ingress,
            event_failed,
            layout: 1,
            admitted_layout,
            publishing: None,
            reserve_ink,
            ink: live_ink::Tracker::default(),
            reserve_line_ink,
            line_ink: live_line_ink::Tracker::default(),
            feedback: (reserve_ink && reserve_feedback).then(Feedback::default),
            response_cancel: ResponseCancel::default(),
            cancel_enabled: false,
        })
    }

    pub(crate) async fn offer(&self) -> io::Result<String> {
        let mut gathered = self.connection.gathering_complete_promise().await;
        let offer = rtc(self.connection.create_offer(None).await)?;
        rtc(self.connection.set_local_description(offer).await)?;
        time::timeout(HANDSHAKE_TIMEOUT, gathered.recv())
            .await
            .map_err(|_| unavailable())?;
        self.connection
            .local_description()
            .await
            .filter(|sdp| valid_sdp(&sdp.sdp))
            .map(|sdp| sdp.sdp)
            .ok_or_else(unavailable)
    }

    /// The video transceiver's pre-negotiation track is an empty sender envelope.
    /// The media-producing track becomes reachable only after the confirmed session.
    pub(crate) async fn accept(&mut self, answer: String, model: &str) -> io::Result<()> {
        if self.publishing.is_some() || !valid_sdp(&answer) {
            return Err(unavailable());
        }
        let mut normalized = answer.lines().collect::<Vec<_>>().join("\r\n");
        normalized.push_str("\r\n");
        if !valid_sdp(&normalized) {
            return Err(unavailable());
        }
        let (answer, audio_direction) = voice_answer(normalized, &self.audio)?;
        if self.playback.is_some() && !audio_direction.has_recv() {
            return Err(unavailable());
        }
        if self.voice.is_some() && !audio_direction.has_send() {
            rtc(self.audio.sender().await.replace_track(None).await)?;
            self.voice = None;
        }
        rtc(self.connection.set_remote_description(answer).await)?;
        let (channel, session_id) = time::timeout(HANDSHAKE_TIMEOUT, self.configure(model))
            .await
            .map_err(|_| unavailable())??;
        self.cancel_enabled = channel.ordered()
            && channel.max_packet_lifetime().is_none()
            && channel.max_retransmits().is_none();
        if !self.cancel_enabled {
            self.feedback = None;
            if self.reserve_line_ink {
                return Err(unavailable());
            }
        }
        if self.video.current_direction() != RTCRtpTransceiverDirection::Sendonly
            || !self.connected()
            || channel.ready_state() != RTCDataChannelState::Open
        {
            return Err(unavailable());
        }
        let sender = self.video.sender().await;
        let codecs = sender.get_parameters().await.rtp_parameters.codecs;
        if codecs.len() != 1 || !compatible_h264(&self.codec, &codecs[0].capability) {
            return Err(unavailable());
        }
        if self.playback.is_some() && !self.audio.current_direction().has_recv() {
            return Err(unavailable());
        }
        if self.voice.is_some() && !self.audio.current_direction().has_send() {
            rtc(self.audio.sender().await.replace_track(None).await)?;
            self.voice = None;
        }
        let video = Outbound::new(
            self.codec.clone(),
            "skydive-screen",
            102,
            H264Payloader::default(),
        );
        rtc(sender.replace_track(Some(video.track.clone())).await)?;
        let keyframe = Arc::new(AtomicBool::new(false));
        let feedback = Arc::clone(&keyframe);
        tokio::spawn(async move {
            while let Ok((packets, _)) = sender.read_rtcp().await {
                if packets.iter().any(|packet| {
                    packet.as_any().is::<PictureLossIndication>()
                        || packet.as_any().is::<FullIntraRequest>()
                }) {
                    feedback.store(true, Ordering::Release);
                }
            }
        });
        self.publishing = Some(Publishing {
            channel,
            video,
            keyframe,
            session_id,
            model: model.to_owned(),
            sent_video: false,
        });
        Ok(())
    }

    async fn configure(&mut self, model: &str) -> io::Result<(Arc<RTCDataChannel>, String)> {
        while !self.connected() {
            if self.failed() {
                return Err(unavailable());
            }
            time::sleep(Duration::from_millis(20)).await;
        }
        let mut session = None;
        loop {
            if !self.connected() {
                return Err(unavailable());
            }
            let Message { channel, event, .. } = self.next_message().await?;
            match event["type"].as_str() {
                Some("session.created") => {
                    let id = event["session"]["id"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .ok_or_else(unavailable)?;
                    if let Some((selected, previous)) = &session {
                        if !Arc::ptr_eq(&channel, selected) || id != previous {
                            return Err(unavailable());
                        }
                        continue;
                    }
                    if channel.ready_state() != RTCDataChannelState::Open {
                        return Err(unavailable());
                    }
                    let mut config = json!({
                        "type": "session.update",
                        "session": {
                            "modalities": ["text"],
                            "turn_detection": { "type": "server_vad" },
                            "enable_search": false,
                        },
                    });
                    if self.playback.is_some() {
                        config["session"]["modalities"] = json!(["text", "audio"]);
                    }
                    if self.reserve_ink {
                        config["session"]["tools"] = json!([live_ink::tool()]);
                    }
                    if self.reserve_line_ink {
                        config["session"]["instructions"] = json!(live_line_ink::INSTRUCTIONS);
                    }
                    rtc(channel.send_text(config.to_string()).await)?;
                    session = Some((channel, id.to_owned()));
                }
                Some("session.updated") => {
                    let Some((selected, id)) = &session else {
                        return Err(unavailable());
                    };
                    if Arc::ptr_eq(&channel, selected) {
                        return if session_matches(
                            &event["session"],
                            id,
                            model,
                            self.reserve_ink,
                            self.playback.is_some(),
                            self.reserve_line_ink,
                        ) {
                            Ok((channel, id.to_owned()))
                        } else {
                            Err(unavailable())
                        };
                    }
                }
                Some("error") => return Err(unavailable()),
                _ => {}
            }
        }
    }

    pub(crate) fn can_publish(&self) -> bool {
        self.publishing.as_ref().is_some_and(|publishing| {
            publishing_open(&self.connection, &self.event_failed, &publishing.channel)
        })
    }

    pub(crate) fn publish_permit(&self) -> Option<impl Fn() -> bool + Send + Sync + 'static> {
        let channel = Arc::clone(&self.publishing.as_ref()?.channel);
        let connection = Arc::clone(&self.connection);
        let failed = Arc::clone(&self.event_failed);
        Some(move || publishing_open(&connection, &failed, &channel))
    }

    pub(crate) async fn send_video(
        &mut self,
        bytes: Vec<u8>,
        captured_at: i64,
        authorized: impl Fn() -> bool,
    ) -> io::Result<()> {
        let permit = self.publish_permit().ok_or_else(unavailable)?;
        let publishing = self.publishing.as_mut().ok_or_else(unavailable)?;
        publishing
            .video
            .send(bytes, captured_at, || permit() && authorized())
            .await?;
        publishing.sent_video = true;
        self.admitted_layout.store(self.layout, Ordering::Release);
        Ok(())
    }

    pub(crate) fn start_playback(&self) -> bool {
        self.can_publish()
            && self
                .publishing
                .as_ref()
                .is_some_and(|publishing| publishing.sent_video)
            && self
                .playback
                .as_ref()
                .is_some_and(|playback| playback.start())
    }

    pub(crate) fn voice_available(&self) -> bool {
        self.can_publish() && self.voice.is_some()
    }

    pub(crate) async fn send_audio(
        &mut self,
        voice: VoicePacket,
        gate: &MicGate,
        epoch: u64,
        authorized: impl Fn() -> bool,
    ) -> io::Result<()> {
        if self.response_cancel.is_pending() {
            return Err(unavailable());
        }
        let permit = self.publish_permit().ok_or_else(unavailable)?;
        self.voice
            .as_mut()
            .ok_or_else(unavailable)?
            .send(voice.bytes, voice.captured_at, || {
                permit() && authorized() && gate.permits(epoch)
            })
            .await
    }

    pub(crate) fn take_keyframe_request(&self) -> bool {
        self.publishing
            .as_ref()
            .is_some_and(|publishing| publishing.keyframe.swap(false, Ordering::AcqRel))
    }

    pub(crate) fn allow_ink(&mut self, enabled: bool) {
        self.ink
            .set_available(enabled && self.reserve_ink && !self.response_cancel.is_pending());
        self.line_ink
            .set_available(enabled && self.reserve_line_ink && !self.response_cancel.is_pending());
        if !enabled {
            if let Some(feedback) = &mut self.feedback {
                feedback.interrupt();
            }
        }
    }

    pub(crate) fn invalidate_display_layout(&mut self) {
        self.admitted_layout.store(0, Ordering::Release);
        self.layout += 1;
        self.allow_ink(false);
    }

    pub(crate) fn stage_ink_feedback(&mut self, call_id: String) {
        if let Some(feedback) = &mut self.feedback {
            feedback.stage(call_id, Instant::now());
        }
    }

    pub(crate) async fn flush_ink_feedback(
        &mut self,
        authorized: impl Fn() -> bool,
    ) -> io::Result<()> {
        if self.response_cancel.is_pending()
            || self.ingress.load(Ordering::Acquire) != 0
            || !self.incoming.is_empty()
        {
            return Ok(());
        }
        let Some(feedback) = &mut self.feedback else {
            return Ok(());
        };
        let event = feedback.next(Instant::now());
        if feedback.stopped() {
            return Err(unavailable());
        }
        if let Some(event) = event {
            if !authorized() || !self.can_publish() {
                return Err(unavailable());
            }
            let event = event.to_string();
            if self.ingress.load(Ordering::Acquire) != 0 || !self.incoming.is_empty() {
                if let Some(feedback) = &mut self.feedback {
                    feedback.disable();
                }
                return Ok(());
            }
            let channel = &self.publishing.as_ref().ok_or_else(unavailable)?.channel;
            rtc(channel.send_text(event).await)?;
        }
        Ok(())
    }

    pub(crate) fn interruptible_response(&self) -> Option<&str> {
        if !self.cancel_enabled
            || self
                .feedback
                .as_ref()
                .is_some_and(Feedback::continuation_in_flight)
        {
            return None;
        }
        self.response_cancel.target()
    }

    pub(crate) async fn cancel_response(
        &mut self,
        expected: &str,
        authorized: impl Fn() -> bool,
    ) -> io::Result<bool> {
        if self.interruptible_response() != Some(expected)
            || self.ingress.load(Ordering::Acquire) != 0
            || !self.incoming.is_empty()
        {
            return Ok(false);
        }
        if !authorized() || !self.can_publish() {
            return Err(unavailable());
        }
        if !self.response_cancel.begin(expected, Instant::now()) {
            return Ok(false);
        }
        if let Some(playback) = &self.playback {
            playback.revoke();
        }
        self.allow_ink(false);
        let channel = &self.publishing.as_ref().ok_or_else(unavailable)?.channel;
        let sequence = NEXT_CANCEL.fetch_add(1, Ordering::Relaxed);
        let event = json!({
            "type": "response.cancel",
            "event_id": format!("event_skydive_cancel_{}_{sequence}", std::process::id()),
        });
        if self.ingress.load(Ordering::Acquire) != 0 || !self.incoming.is_empty() {
            return Err(unavailable());
        }
        rtc(channel.send_text(event.to_string()).await)?;
        Ok(true)
    }

    pub(crate) fn read_updates(&mut self) -> io::Result<LiveUpdates> {
        if self.response_cancel.expired(Instant::now()) {
            self.event_failed.store(true, Ordering::Release);
            return Err(unavailable());
        }
        let mut latest = LiveUpdates::default();
        while let Ok(Message {
            channel,
            event,
            layout,
        }) = self.incoming.try_recv()
        {
            let Some(publishing) = self.publishing.as_ref() else {
                return Err(unavailable());
            };
            let selected = Arc::ptr_eq(&channel, &publishing.channel);
            match event["type"].as_str() {
                Some("session.created")
                    if !selected || event["session"]["id"] != publishing.session_id =>
                {
                    self.event_failed.store(true, Ordering::Release);
                    return Err(unavailable());
                }
                Some("session.updated")
                    if selected
                        && !session_matches(
                            &event["session"],
                            &publishing.session_id,
                            &publishing.model,
                            self.reserve_ink,
                            self.playback.is_some(),
                            self.reserve_line_ink,
                        ) =>
                {
                    self.event_failed.store(true, Ordering::Release);
                    return Err(unavailable());
                }
                Some("error") if selected => {
                    self.event_failed.store(true, Ordering::Release);
                    return Err(unavailable());
                }
                None if selected => {
                    self.cancel_enabled = false;
                    if self.reserve_line_ink || self.response_cancel.is_pending() {
                        self.event_failed.store(true, Ordering::Release);
                        return Err(unavailable());
                    }
                }
                _ => {}
            }
            let current_layout = if layout == self.admitted_layout.load(Ordering::Acquire) {
                layout
            } else {
                0
            };
            let response_id = event["response"]["id"].as_str();
            let preview_id = if matches!(
                event["type"].as_str(),
                Some("response.created" | "response.done")
            ) {
                response_id
            } else {
                event["response_id"].as_str()
            };
            let can_preview = self
                .response_cancel
                .allows_preview(preview_id, current_layout);
            if selected {
                match self
                    .response_cancel
                    .receive(&event, Instant::now(), current_layout)
                {
                    Decision::Pass => {}
                    Decision::Discard => continue,
                    Decision::Cancelled => {
                        latest.response_cancelled = true;
                        continue;
                    }
                    Decision::Close => {
                        self.event_failed.store(true, Ordering::Release);
                        return Err(unavailable());
                    }
                }
            }
            let allows_ink_event = match event["type"].as_str() {
                Some("response.created") => self
                    .response_cancel
                    .allows_preview(preview_id, current_layout),
                Some(kind) if kind.starts_with("response.") => can_preview,
                _ => true,
            };
            if self.reserve_line_ink {
                if selected
                    && allows_ink_event
                    && channel.ready_state() == RTCDataChannelState::Open
                {
                    match self.line_ink.receive(&event, Instant::now()) {
                        Some(live_line_ink::Update::Clear) => {
                            latest.ink = Some(live_ink::Update::Clear);
                            latest.ink_response_id = None;
                        }
                        Some(live_line_ink::Update::Preview(snapshot)) => {
                            latest.ink_response_id = Some(snapshot.response.clone());
                            latest.ink = Some(live_ink::Update::LinePreview(snapshot));
                        }
                        None => {}
                    }
                }
                continue;
            }
            if selected && self.reserve_ink && channel.ready_state() == RTCDataChannelState::Open {
                if let Some(feedback) = &mut self.feedback {
                    let pass = feedback.receive(&event, Instant::now());
                    if feedback.stopped() {
                        return Err(unavailable());
                    }
                    if !pass {
                        continue;
                    }
                }
                if allows_ink_event {
                    if let Some(ink) = self.ink.receive(&event, Instant::now()) {
                        latest.ink_response_id = response_id.map(str::to_owned);
                        latest.ink = Some(ink);
                    }
                }
            }
            if selected && can_preview && event["type"] == "response.done" {
                if let Some(text) = response_text(&event["response"], self.playback.is_some()) {
                    latest.text_response_id = response_id.map(str::to_owned);
                    latest.text = Some(text);
                }
            }
        }
        Ok(latest)
    }

    pub(crate) async fn wait_for_test_events(&self, count: usize) {
        time::timeout(Duration::from_secs(2), async {
            while self.incoming.len() < count {
                time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the local model events should arrive");
    }

    #[cfg(test)]
    fn draft_fixture_channel(&self) -> io::Result<&Arc<RTCDataChannel>> {
        self.publishing
            .as_ref()
            .filter(|publisher| publisher.sent_video && self.cancel_enabled && self.can_publish())
            .map(|publisher| &publisher.channel)
            .ok_or_else(unavailable)
    }

    #[cfg(test)]
    pub(crate) async fn next_draft_fixture_event(&mut self) -> io::Result<Value> {
        let channel = Arc::clone(self.draft_fixture_channel()?);
        let message = time::timeout(Duration::from_secs(2), self.incoming.recv())
            .await
            .map_err(|_| unavailable())?
            .ok_or_else(unavailable)?;
        if !Arc::ptr_eq(&message.channel, &channel) {
            return Err(unavailable());
        }
        self.draft_fixture_channel()?;
        Ok(message.event)
    }

    #[cfg(test)]
    pub(crate) async fn send_draft_fixture_event(&self, event: &Value) -> io::Result<()> {
        rtc(self
            .draft_fixture_channel()?
            .send_text(event.to_string())
            .await)?;
        Ok(())
    }

    pub(crate) async fn close(self) -> io::Result<()> {
        self.event_failed.store(true, Ordering::Release);
        if let Some(playback) = self.playback {
            playback.revoke();
        }
        self.connection.close().await.map_err(io::Error::other)
    }

    fn failed(&self) -> bool {
        self.event_failed.load(Ordering::Acquire)
            || matches!(
                self.connection.connection_state(),
                RTCPeerConnectionState::Disconnected
                    | RTCPeerConnectionState::Failed
                    | RTCPeerConnectionState::Closed
            )
    }

    fn connected(&self) -> bool {
        !self.failed() && self.connection.connection_state() == RTCPeerConnectionState::Connected
    }

    async fn next_message(&mut self) -> io::Result<Message> {
        loop {
            match time::timeout(Duration::from_millis(50), self.incoming.recv()).await {
                Ok(Some(message)) => return Ok(message),
                Ok(None) => return Err(unavailable()),
                Err(_) if !self.connected() => return Err(unavailable()),
                Err(_) => {}
            }
        }
    }
}

fn publishing_open(
    connection: &RTCPeerConnection,
    failed: &AtomicBool,
    channel: &RTCDataChannel,
) -> bool {
    !failed.load(Ordering::Acquire)
        && connection.connection_state() == RTCPeerConnectionState::Connected
        && channel.ready_state() == RTCDataChannelState::Open
}

pub(crate) async fn connection(
    profile: &str,
    loopback: bool,
) -> io::Result<(Arc<RTCPeerConnection>, RTCRtpCodecCapability)> {
    if !profile_supported(profile) {
        return Err(unavailable());
    }
    let codec = RTCRtpCodecCapability {
        mime_type: MIME_TYPE_H264.to_owned(),
        clock_rate: 90_000,
        sdp_fmtp_line: format!(
            "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id={profile}"
        ),
        rtcp_feedback: vec![RTCPFeedback {
            typ: "nack".to_owned(),
            parameter: "pli".to_owned(),
        }],
        ..Default::default()
    };
    let mut media = MediaEngine::default();
    rtc(media.register_codec(
        RTCRtpCodecParameters {
            capability: codec.clone(),
            payload_type: 102,
            ..Default::default()
        },
        RTPCodecType::Video,
    ))?;
    rtc(media.register_codec(
        RTCRtpCodecParameters {
            capability: opus_codec(),
            payload_type: 111,
            ..Default::default()
        },
        RTPCodecType::Audio,
    ))?;
    // Keep keyframe feedback and reports without a packet cache that could replay revoked frames.
    let reports = configure_rtcp_reports(Registry::new());
    let interceptors = rtc(configure_twcc_receiver_only(reports, &mut media))?;
    let mut settings = SettingEngine::default();
    if loopback {
        settings.set_include_loopback_candidate(true);
        settings.set_ip_filter(Box::new(|ip| ip.is_loopback()));
    }
    let api = APIBuilder::new()
        .with_media_engine(media)
        .with_setting_engine(settings)
        .with_interceptor_registry(interceptors)
        .build();
    let peer = rtc(api.new_peer_connection(RTCConfiguration::default()).await)?;
    Ok((Arc::new(peer), codec))
}

fn opus_codec() -> RTCRtpCodecCapability {
    RTCRtpCodecCapability {
        mime_type: MIME_TYPE_OPUS.to_owned(),
        clock_rate: 48_000,
        channels: 2, // The Opus SDP clock and channel count are fixed even for mono audio.
        ..Default::default()
    }
}

fn voice_answer(
    sdp: String,
    audio: &RTCRtpTransceiver,
) -> io::Result<(RTCSessionDescription, RTCRtpTransceiverDirection)> {
    let answer = rtc(RTCSessionDescription::answer(sdp))?;
    let inactive = RTCRtpTransceiverDirection::Inactive;
    let Some(mid) = audio.mid() else {
        return Ok((answer, inactive));
    };
    let mut description = rtc(answer.unmarshal())?;
    let mut matches = description
        .media_descriptions
        .iter_mut()
        .filter(|section| section.attribute("mid").flatten() == Some(mid.as_str()));
    let section = matches.next().ok_or_else(unavailable)?;
    if matches.next().is_some()
        || section.media_name.media != "audio"
        || section
            .attributes
            .iter()
            .filter(|attribute| attribute.key == "mid")
            .count()
            != 1
    {
        return Err(unavailable());
    }
    if section.media_name.port.value == 0 && !section.has_attribute("bundle-only") {
        // webrtc-rs 0.17 tries to resolve dynamic payloads on rejected m-lines too.
        // Preserve rejection and give only this inactive section an unused static format.
        section.media_name.formats = vec!["0".into()];
        section.attributes.retain(|attribute| {
            !matches!(
                attribute.key.as_str(),
                "rtpmap" | "fmtp" | "rtcp-fb" | "sendrecv" | "sendonly" | "recvonly" | "inactive"
            )
        });
        section
            .attributes
            .push(Attribute::new("inactive".into(), None));
        return Ok((
            rtc(RTCSessionDescription::answer(description.marshal()))?,
            inactive,
        ));
    }
    let mut directions = section
        .attributes
        .iter()
        .map(|attribute| RTCRtpTransceiverDirection::from(attribute.key.as_str()))
        .filter(|direction| *direction != RTCRtpTransceiverDirection::Unspecified);
    let local_direction = directions.next().unwrap_or(inactive).reverse();
    if directions.next().is_some()
        || local_direction.intersect(audio.direction()) != local_direction
    {
        return Err(unavailable());
    }
    let accepts_opus = section.media_name.port.value != 0
        && section
            .media_name
            .formats
            .iter()
            .any(|format| format == "111")
        && section.attributes.iter().any(|attribute| {
            attribute.key == "rtpmap"
                && attribute
                    .value
                    .as_deref()
                    .is_some_and(|map| map.eq_ignore_ascii_case("111 opus/48000/2"))
        });
    Ok((
        answer,
        if accepts_opus {
            local_direction
        } else {
            inactive
        },
    ))
}

fn watch(
    channel: &Arc<RTCDataChannel>,
    output: mpsc::Sender<Message>,
    event_failed: Arc<AtomicBool>,
    ingress: Arc<AtomicUsize>,
    admitted_layout: Arc<AtomicU64>,
) {
    let weak = Arc::downgrade(channel);
    channel.on_message(Box::new(move |message| {
        ingress.fetch_add(1, Ordering::AcqRel);
        let layout = admitted_layout.load(Ordering::Acquire);
        let event = if message.is_string && message.data.len() <= MAX_EVENT_BYTES {
            serde_json::from_slice(&message.data).unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        if let Some(channel) = weak.upgrade() {
            if let Err(mpsc::error::TrySendError::Full(_)) = output.try_send(Message {
                channel,
                event,
                layout,
            }) {
                event_failed.store(true, Ordering::Release);
            }
        }
        ingress.fetch_sub(1, Ordering::AcqRel);
        Box::pin(async {})
    }));
}

fn compatible_h264(local: &RTCRtpCodecCapability, remote: &RTCRtpCodecCapability) -> bool {
    fn params(fmtp: &str) -> (Option<&str>, Option<u16>) {
        let mut mode = None;
        let mut profile = None;
        for (key, value) in fmtp
            .split(';')
            .filter_map(|parameter| parameter.trim().split_once('='))
        {
            if key.trim().eq_ignore_ascii_case("packetization-mode") {
                if mode.replace(value.trim()).is_some() {
                    return (None, None);
                }
            } else if key.trim().eq_ignore_ascii_case("profile-level-id") {
                let value = value.trim();
                if !value.starts_with("42") || value.len() != 6 || profile.is_some() {
                    return (None, None);
                }
                let Ok(parsed) = u16::from_str_radix(&value[2..], 16) else {
                    return (None, None);
                };
                profile = Some(parsed);
            }
        }
        (mode, profile)
    }
    let (mode, remote_profile) = params(&remote.sdp_fmtp_line);
    let (_, local_profile) = params(&local.sdp_fmtp_line);
    let (Some(local), Some(remote_format)) = (local_profile, remote_profile) else {
        return false;
    };
    remote.mime_type.eq_ignore_ascii_case(MIME_TYPE_H264)
        && remote.clock_rate == 90_000
        && mode == Some("1")
        && remote_format & 0x4f00 == local & 0x4f00
        && remote_format & 0xff >= local & 0xff
}

fn valid_sdp(sdp: &str) -> bool {
    sdp.len() <= MAX_SDP_BYTES
        && !sdp.contains('\0')
        && sdp.lines().next() == Some("v=0")
        && ["m=audio ", "m=video ", "m=application "]
            .iter()
            .all(|part| sdp.lines().any(|line| line.starts_with(part)))
}

fn session_matches(
    session: &Value,
    id: &str,
    model: &str,
    reserve_ink: bool,
    playback: bool,
    reserve_line_ink: bool,
) -> bool {
    let tools_match = if reserve_ink {
        live_ink::matches_tools(&session["tools"])
    } else {
        session
            .get("tools")
            .is_none_or(|value| value.as_array().is_some_and(Vec::is_empty))
    };
    session["id"] == id
        && session["modalities"].as_array().is_some_and(|items| {
            if playback {
                items.len() == 2
                    && items.iter().any(|item| item == "text")
                    && items.iter().any(|item| item == "audio")
            } else {
                items == &[json!("text")]
            }
        })
        && session["turn_detection"]["type"] == "server_vad"
        && session.get("model").is_none_or(|value| value == model)
        && session
            .get("enable_search")
            .is_none_or(|value| value == false)
        && tools_match
        && (!reserve_line_ink || session["instructions"] == live_line_ink::INSTRUCTIONS)
}

fn response_text(response: &Value, playback: bool) -> Option<String> {
    if response["status"] != "completed" {
        return None;
    }
    let items = response["output"].as_array()?;
    if items.iter().any(|item| item["type"] != "message") {
        return None;
    }
    let text = items.iter().filter_map(|item| item["content"].as_array()).flatten()
        .filter_map(|part| match part["type"].as_str() {
            Some("text") => part["text"].as_str(),
            Some("audio") if playback => part["transcript"].as_str(),
            _ => None,
        })
        .flat_map(|text| text.chars().chain([' ']))
        .filter(|ch| !ch.is_control() && !matches!(ch, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}'))
        .take(500)
        .collect::<String>();
    (!text.trim().is_empty()).then(|| text.trim().to_owned())
}

fn rtc<T>(result: webrtc::error::Result<T>) -> io::Result<T> {
    result.map_err(io::Error::other)
}

fn unavailable() -> io::Error {
    io::Error::other("The live Skydive media session was unavailable")
}

#[cfg(test)]
mod negotiation_tests {
    use super::*;

    fn h264(fmtp: &str) -> RTCRtpCodecCapability {
        RTCRtpCodecCapability {
            mime_type: MIME_TYPE_H264.into(),
            clock_rate: 90_000,
            sdp_fmtp_line: fmtp.into(),
            ..Default::default()
        }
    }

    #[test]
    fn rejects_h264_name_only_matches_before_media() {
        let local = h264("packetization-mode=1;profile-level-id=42c01f");
        assert!(compatible_h264(
            &local,
            &h264("packetization-mode=1;profile-level-id=42e01f")
        ));
        for fmtp in [
            "packetization-mode=0;profile-level-id=42c01f",
            "packetization-mode=1;profile-level-id=42001f",
            "packetization-mode=1;profile-level-id=42e01e",
            "packetization-mode=1;profile-level-id=42e01f;packetization-mode=0",
            "",
        ] {
            assert!(!compatible_h264(&local, &h264(fmtp)), "{fmtp}");
        }
    }
}
