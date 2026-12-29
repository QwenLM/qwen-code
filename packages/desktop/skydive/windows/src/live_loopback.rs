use crate::{
    live_audio::{
        MicGate, MicrophoneFrames, Packet as VoicePacket, PlaybackDecoder, PlaybackGate,
        PlaybackInput, FRAME_SAMPLES, PLAYBACK_QUEUE, SAMPLE_RATE,
    },
    live_ink,
    live_peer::{connection, LivePeer},
    video::{baseline_profile, nal_units},
};
#[cfg(test)]
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use std::{
    sync::{mpsc as local_channel, Arc},
    time::{Duration, Instant},
};
use tokio::{sync::mpsc, time};
use webrtc::{
    api::media_engine::{MIME_TYPE_H264, MIME_TYPE_OPUS},
    data_channel::RTCDataChannel,
    peer_connection::sdp::session_description::RTCSessionDescription,
    rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication,
    rtp::{codecs::h264::H264Packet, header::Header, packet::Packet, packetizer::Depacketizer},
    rtp_transceiver::rtp_codec::RTCRtpCodecCapability,
    track::track_local::{track_local_static_rtp::TrackLocalStaticRTP, TrackLocalWriter},
};

#[cfg(test)]
mod draft;
#[cfg(test)]
mod window_ink;

const MODEL: &str = "qwen3.8-omni-flash-realtime";
// A synthetic solid blue 64x64 frame encoded by VideoToolbox. Annex B SPS, PPS and IDR.
#[cfg(test)]
const ANNEX_B: &str = concat!(
    "AAAAASdCwAurQYbwIMIoAAAAASjOPIAAAAABJbggH///giigAF/HAAECKOAAIA97vvngyFAGOAAICcc",
    "AA3fffffffUGbrrrpgyrrrrrrrqDOuuumDKuuuuuuuoM6666YMq6666665sUAY4AAgJxwADdra2tdddddddddddddddddddeA",
);

#[derive(Default)]
pub(crate) struct Fixture {
    wrong_session: bool,
    wrong_h264_mode: bool,
    provider_opens_channel: bool,
    revoke_after_result: bool,
    reserve_voice: bool,
    reserve_ink: bool,
    reserve_feedback: bool,
    reserve_line_ink: bool,
    reject_voice: bool,
    cancel_response: bool,
    playback: bool,
    wrong_playback_config: bool,
    #[cfg(test)]
    stream_draft: bool,
    #[cfg(test)]
    window_ink: bool,
    #[cfg(test)]
    switch_text_layout: bool,
}

impl Fixture {
    pub(crate) fn with_ink() -> Self {
        Self {
            reserve_ink: true,
            reserve_feedback: true,
            ..Self::default()
        }
    }

    pub(crate) fn with_voice() -> Self {
        Self {
            reserve_voice: true,
            ..Self::default()
        }
    }

    pub(crate) fn with_cancel() -> Self {
        Self {
            cancel_response: true,
            reserve_voice: true,
            ..Self::default()
        }
    }

    pub(crate) fn with_playback(reserve_voice: bool) -> Self {
        Self {
            reserve_voice,
            playback: true,
            cancel_response: reserve_voice,
            ..Self::default()
        }
    }
}

#[cfg(test)]
fn sample() -> (Vec<u8>, i64) {
    (STANDARD.decode(ANNEX_B).unwrap(), 0)
}

#[tokio::test]
async fn live_loopback_gates_h264_on_the_matching_model_confirmation() {
    let (bytes, time) = sample();
    run(
        &[(bytes.clone(), time), (bytes, 1_750_000)],
        Fixture {
            switch_text_layout: true,
            ..Fixture::default()
        },
    )
    .await;
}

#[tokio::test]
async fn live_loopback_accepts_provider_channel_and_revokes_before_the_next_frame() {
    run(
        &[sample()],
        Fixture {
            provider_opens_channel: true,
            revoke_after_result: true,
            ..Default::default()
        },
    )
    .await;
}

#[tokio::test]
async fn live_loopback_never_publishes_after_a_conflicting_model_confirmation() {
    run(
        &[sample()],
        Fixture {
            wrong_session: true,
            ..Default::default()
        },
    )
    .await;
}

#[tokio::test]
async fn live_loopback_never_publishes_with_h264_packetization_mode_zero() {
    run(
        &[sample()],
        Fixture {
            wrong_h264_mode: true,
            ..Default::default()
        },
    )
    .await;
}

#[tokio::test]
async fn live_loopback_sends_opus_only_after_mic_grant_and_does_not_reuse_the_old_grant() {
    run(&[sample()], Fixture::with_voice()).await;
}

#[tokio::test]
async fn live_loopback_keeps_video_after_the_answer_rejects_audio_without_a_codec() {
    run(
        &[sample()],
        Fixture {
            reject_voice: true,
            ..Fixture::with_voice()
        },
    )
    .await;
}

#[tokio::test]
async fn live_loopback_accepts_one_ink_suggestion_after_video() {
    run(&[sample()], Fixture::with_ink()).await;
}

#[tokio::test]
async fn live_loopback_previews_line_ink_before_the_terminal_event_and_cancels_it() {
    run(
        &[sample()],
        Fixture {
            reserve_line_ink: true,
            ..Fixture::default()
        },
    )
    .await;
}

#[tokio::test]
async fn live_loopback_cancels_the_current_response_and_discards_late_text() {
    run(&[sample()], Fixture::with_cancel()).await;
}

#[tokio::test]
async fn live_loopback_gates_receive_only_model_voice_and_does_not_reopen_after_mute() {
    run(&[sample()], Fixture::with_playback(false)).await;
}

#[tokio::test]
async fn live_loopback_gates_duplex_model_voice_and_revokes_playback_on_cancel() {
    run(&[sample()], Fixture::with_playback(true)).await;
}

#[tokio::test]
async fn live_loopback_rejects_refused_model_audio_direction_and_wrong_modalities() {
    run(
        &[sample()],
        Fixture {
            reject_voice: true,
            ..Fixture::with_playback(false)
        },
    )
    .await;
    run(
        &[sample()],
        Fixture {
            wrong_playback_config: true,
            ..Fixture::with_playback(false)
        },
    )
    .await;
}

pub(crate) async fn run(samples: &[(Vec<u8>, i64)], fixture: Fixture) {
    let profile = baseline_profile(&samples[0].0).expect("H.264 SPS in the first sample");
    let playback_gate = Arc::new(PlaybackGate::default());
    let (sender, playback_packets) = local_channel::sync_channel(PLAYBACK_QUEUE);
    let mut caller = LivePeer::new(
        &profile,
        true,
        fixture.reserve_voice,
        fixture.playback.then_some(PlaybackInput {
            gate: Arc::clone(&playback_gate),
            sender,
        }),
        fixture.reserve_ink,
        fixture.reserve_feedback,
        fixture.reserve_line_ink,
    )
    .await
    .unwrap();
    let (server, _) = connection(&profile, true).await.unwrap();
    let model_voice = Arc::new(TrackLocalStaticRTP::new(
        RTCRtpCodecCapability {
            mime_type: MIME_TYPE_OPUS.into(),
            clock_rate: SAMPLE_RATE,
            channels: 2,
            ..Default::default()
        },
        "synthetic-opus".into(),
        "loopback-model".into(),
    ));
    if fixture.playback {
        server.add_track(model_voice.clone()).await.unwrap();
    }
    let (packets, mut observed) = mpsc::channel::<(String, Packet)>(128);
    let (audio, mut heard) = mpsc::channel(8);
    server.on_track(Box::new(move |track, _, _| {
        let packets = packets.clone();
        let audio = audio.clone();
        Box::pin(async move {
            tokio::spawn(async move {
                let mime = track.codec().capability.mime_type;
                while let Ok((packet, _)) = track.read_rtp().await {
                    let open = if mime.eq_ignore_ascii_case(MIME_TYPE_OPUS) {
                        audio.send(packet).await.is_ok()
                    } else {
                        packets.send((mime.clone(), packet)).await.is_ok()
                    };
                    if !open {
                        break;
                    }
                }
            });
        })
    }));

    let (requested, mut requests) = mpsc::channel(1);
    let (control, mut outbound) = mpsc::channel(8);
    let reserve_ink = fixture.reserve_ink;
    let reserve_line_ink = fixture.reserve_line_ink;
    let playback = fixture.playback;
    if !fixture.provider_opens_channel {
        let requested = requested.clone();
        let control = control.clone();
        server.on_data_channel(Box::new(move |channel| {
            bind_model(
                &channel,
                requested.clone(),
                control.clone(),
                reserve_ink,
                playback,
                reserve_line_ink,
            );
            Box::pin(async {})
        }));
    }

    let offer = caller.offer().await.unwrap();
    assert!(offer.contains("a=sendonly"));
    let expected_audio = match (fixture.reserve_voice, playback) {
        (true, true) => "a=sendrecv",
        (true, false) => "a=sendonly",
        (false, true) => "a=recvonly",
        (false, false) => "a=inactive",
    };
    assert!(offer
        .lines()
        .skip_while(|line| !line.starts_with("m=audio "))
        .skip(1)
        .take_while(|line| !line.starts_with("m="))
        .any(|line| line == expected_audio));
    assert!(!caller.start_playback());
    assert!(offer.contains("H264/90000"));
    assert!(offer.lines().any(|line| line == "a=rtcp-fb:102 nack pli"));
    assert!(!offer.lines().any(|line| line == "a=rtcp-fb:102 nack"));
    assert!(offer.contains(&format!("profile-level-id={profile}")));
    let mic = MicGate::default();
    mic.enable();
    let attempt = voice_packet(10_000_000);
    assert!(caller
        .send_audio(attempt, &mic, mic.wanted().unwrap(), || true)
        .await
        .is_err());
    mic.disable();
    assert!(caller
        .send_video(samples[0].0.clone(), samples[0].1, || true)
        .await
        .is_err());
    server
        .set_remote_description(RTCSessionDescription::offer(offer).unwrap())
        .await
        .unwrap();
    if fixture.provider_opens_channel {
        let channel = server.create_data_channel("txt", None).await.unwrap();
        bind_model(
            &channel,
            requested,
            control,
            reserve_ink,
            playback,
            reserve_line_ink,
        );
    }
    let mut gathered = server.gathering_complete_promise().await;
    let answer = server.create_answer(None).await.unwrap();
    server.set_local_description(answer).await.unwrap();
    time::timeout(Duration::from_secs(3), gathered.recv())
        .await
        .unwrap();
    // The same worker accepts LF as well as CRLF.
    let mut answer = server
        .local_description()
        .await
        .unwrap()
        .sdp
        .replace("\r\n", "\n");
    if fixture.wrong_h264_mode {
        assert!(answer.contains("packetization-mode=1"));
        answer = answer.replace("packetization-mode=1", "packetization-mode=0");
    }
    if fixture.reject_voice {
        answer = rejected_audio(&answer);
    }
    let connecting = tokio::spawn(async move {
        let result = caller.accept(answer, MODEL).await;
        (caller, result)
    });
    if playback && fixture.reject_voice {
        let (caller, result) = connecting.await.unwrap();
        assert!(result.is_err());
        assert!(!caller.start_playback());
        caller.close().await.unwrap();
        server.close().await.unwrap();
        return;
    }

    let channel = time::timeout(Duration::from_secs(6), requests.recv())
        .await
        .unwrap()
        .unwrap();
    if playback {
        send_model_voice(&model_voice, 1).await;
    }
    assert!(time::timeout(Duration::from_millis(160), observed.recv())
        .await
        .is_err());
    assert!(playback_packets.try_recv().is_err());
    let id = if fixture.wrong_session {
        "wrong-session"
    } else {
        "loopback-session"
    };
    assert!(time::timeout(Duration::from_millis(100), heard.recv())
        .await
        .is_err());
    let mut confirmed =
        confirmed_session(id, reserve_ink, playback && !fixture.wrong_playback_config);
    if reserve_line_ink {
        confirmed["session"]["instructions"] = json!(crate::live_line_ink::INSTRUCTIONS);
    }
    channel.send_text(confirmed.to_string()).await.unwrap();
    let (mut caller, result) = connecting.await.unwrap();

    if fixture.wrong_session || fixture.wrong_h264_mode || fixture.wrong_playback_config {
        assert!(result.is_err());
        assert!(!caller.start_playback());
        assert!(caller
            .send_video(samples[0].0.clone(), samples[0].1, || true)
            .await
            .is_err());
    } else {
        result.unwrap();
        assert!(caller.can_publish());
        assert!(!caller.start_playback());
        #[cfg(test)]
        if fixture.stream_draft {
            assert!(caller
                .send_draft_fixture_event(&json!({"type":"skydive.fixture.draft.open"}))
                .await
                .is_err());
        }
        if reserve_ink {
            emit_ink(&channel, "early").await;
            caller.wait_for_test_events(3).await;
            assert!(caller.read_updates().unwrap().ink.is_none());
        }
        assert_eq!(
            caller.voice_available(),
            fixture.reserve_voice && !fixture.reject_voice
        );
        assert!(caller
            .send_video(samples[0].0.clone(), samples[0].1, || false)
            .await
            .is_err());
        #[cfg(all(test, target_os = "windows"))]
        let ink_target = fixture
            .window_ink
            .then(|| crate::preview::ink_cutout_tests::FixtureWindow::new().unwrap());
        for (sample, stamp) in samples {
            caller
                .send_video(sample.clone(), *stamp, || true)
                .await
                .unwrap();
            time::sleep(Duration::from_millis(40)).await;
        }
        let mut depacketizer = H264Packet::default();
        let mut markers = Vec::new();
        let mut received = Vec::new();
        #[cfg(test)]
        let mut frame_offset = 0;
        let meaningful = |payload: &[u8]| {
            nal_units(payload)
                .filter(|nalu| matches!(nalu[0] & 31, 1 | 5 | 7 | 8))
                .map(<[u8]>::to_vec)
                .collect::<Vec<_>>()
        };
        let ssrc = loop {
            let (mime, packet) = time::timeout(Duration::from_secs(2), observed.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(mime, MIME_TYPE_H264);
            received.extend(depacketizer.depacketize(&packet.payload).unwrap());
            if packet.header.marker {
                #[cfg(test)]
                if fixture.window_ink {
                    let slices = |payload: &[u8]| {
                        nal_units(payload)
                            .filter(|nalu| matches!(nalu[0] & 31, 1 | 5))
                            .map(<[u8]>::to_vec)
                            .collect::<Vec<_>>()
                    };
                    let picture = slices(&received[frame_offset..]);
                    assert!(!picture.is_empty());
                    assert_eq!(picture, slices(&samples[markers.len()].0));
                    frame_offset = received.len();
                }
                markers.push(packet.header.timestamp);
                if markers.len() == samples.len() {
                    break packet.header.ssrc;
                }
            }
        };
        for (marker, (_, pts)) in markers.iter().zip(samples) {
            let ticks = ((*pts - samples[0].1) * 9 / 1000) as u32;
            assert_eq!(marker.wrapping_sub(markers[0]), ticks);
        }
        let expected: Vec<_> = samples
            .iter()
            .flat_map(|(sample, _)| meaningful(sample))
            .collect();
        assert_eq!(meaningful(&received), expected);
        #[cfg(test)]
        if fixture.stream_draft {
            draft::reject_alternate(&mut caller, &server).await;
            draft::verify(&mut caller, &channel, &mut outbound).await;
        }
        #[cfg(test)]
        if fixture.window_ink {
            let binding = u64::from(*markers.last().unwrap()) + 1;
            window_ink::verify(
                &mut caller,
                &channel,
                &mut outbound,
                binding,
                #[cfg(target_os = "windows")]
                ink_target.as_ref().unwrap(),
            )
            .await;
        }
        if playback {
            assert!(caller.start_playback());
            assert!(!caller.start_playback());
            send_model_voice(&model_voice, 2).await;
            let mut packet = None;
            time::timeout(Duration::from_secs(2), async {
                while packet.is_none() {
                    packet = playback_packets.try_recv().ok();
                    if packet.is_none() {
                        time::sleep(Duration::from_millis(5)).await;
                    }
                }
            })
            .await
            .unwrap();
            let packet = packet.unwrap();
            assert_eq!(packet.sequence, 2);
            let mut decoder = PlaybackDecoder::new().unwrap();
            let pcm = decoder.decode(packet, Instant::now()).unwrap();
            assert_eq!(pcm.len(), FRAME_SAMPLES * 2);
            assert!(pcm.iter().any(|value| *value != 0));
            assert!(time::timeout(Duration::from_millis(100), heard.recv())
                .await
                .is_err());
            if !fixture.cancel_response {
                playback_gate.revoke();
            }
        }
        if fixture.cancel_response {
            let created = json!({"type":"response.created","response":{"id":"old"}});
            channel.send_text(created.to_string()).await.unwrap();
            caller.wait_for_test_events(1).await;
            caller.read_updates().unwrap();
            assert_eq!(caller.interruptible_response(), Some("old"));
            assert!(!caller.cancel_response("stale", || true).await.unwrap());
            assert!(caller.cancel_response("old", || true).await.unwrap());
            assert!(!caller.cancel_response("old", || true).await.unwrap());
            assert!(!playback_gate.playing());
            let sent = time::timeout(Duration::from_secs(2), outbound.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(sent["type"], "response.cancel");
            assert!(sent.get("response_id").is_none());
            let mic = MicGate::default();
            mic.enable();
            assert!(caller
                .send_audio(voice_packet(5_000_000), &mic, mic.wanted().unwrap(), || {
                    true
                })
                .await
                .is_err());
            caller
                .send_video(
                    samples[0].0.clone(),
                    samples.last().unwrap().1 + 1_000_000,
                    || true,
                )
                .await
                .unwrap();
            loop {
                let (_, packet) = time::timeout(Duration::from_secs(2), observed.recv())
                    .await
                    .unwrap()
                    .unwrap();
                if packet.header.marker {
                    break;
                }
            }
            for status in ["cancelled", "completed"] {
                let terminal = json!({
                    "type":"response.done",
                    "response":{"id":"old","status":status,"output":[{"type":"message","content":[{"type":"text","text":"Old"}]}]},
                });
                channel.send_text(terminal.to_string()).await.unwrap();
            }
            caller.wait_for_test_events(2).await;
            let result = caller.read_updates().unwrap();
            assert!(result.response_cancelled);
            assert_eq!(result.text, None);
            assert!(caller.can_publish());
            let created = json!({"type":"response.created","response":{"id":"new"}});
            channel.send_text(created.to_string()).await.unwrap();
            caller.wait_for_test_events(1).await;
            caller.read_updates().unwrap();
            assert_eq!(caller.interruptible_response(), Some("new"));
            assert!(!caller.cancel_response("old", || true).await.unwrap());
        }
        if playback {
            assert!(!caller.start_playback());
            send_model_voice(&model_voice, 3).await;
            channel
                .send_text(json!({"type":"response.created","response":{"id":"new"}}).to_string())
                .await
                .unwrap();
            channel.send_text(json!({"type":"response.done","response":{
                "id":"new","status":"completed","output":[{"type":"message","content":[{"type":"audio","transcript":"Local fixture."}]}],
            }}).to_string()).await.unwrap();
            caller.wait_for_test_events(2).await;
            assert_eq!(
                caller.read_updates().unwrap().text.as_deref(),
                Some("Local fixture.")
            );
            time::sleep(Duration::from_millis(100)).await;
            assert!(playback_packets.try_recv().is_err());
        }
        let review_lines = reserve_line_ink;
        #[cfg(test)]
        let review_lines = review_lines && !fixture.window_ink;
        if review_lines {
            caller.allow_ink(true);
            fn created(id: &str) -> Value {
                json!({"type":"response.created","response":{"id":id}})
            }
            fn delta(id: &str, seq: &str, text: &str) -> Value {
                json!({"type":"response.text.delta","response_id":id,"item_id":"ink-item",
                    "event_id":seq,"output_index":0,"content_index":0,"delta":text})
            }
            let start = "skydive-lines/1\nPEN p\nPOINT p 100 150 650 0\n";
            let tail = "POINT p 200 250 700 16\nEND p\n";
            #[cfg(test)]
            {
                caller.invalidate_display_layout();
                channel
                    .send_text(created("pending-ink").to_string())
                    .await
                    .unwrap();
                channel
                    .send_text(delta("pending-ink", "early", start).to_string())
                    .await
                    .unwrap();
                caller.wait_for_test_events(2).await;
                admit_layout_frame(&mut caller, samples, 1, &mut observed).await;
                caller.allow_ink(true);
                assert!(caller.read_updates().unwrap().ink.is_none());
                channel
                    .send_text(created("pending-ink").to_string())
                    .await
                    .unwrap();
                channel
                    .send_text(delta("pending-ink", "retry", start).to_string())
                    .await
                    .unwrap();
                channel.send_text(json!({"type":"response.done","response":{"id":"pending-ink","status":"cancelled"}}).to_string()).await.unwrap();
                caller.wait_for_test_events(3).await;
                assert!(caller.read_updates().unwrap().ink.is_none());
            }
            channel
                .send_text(created("lines").to_string())
                .await
                .unwrap();
            channel
                .send_text(delta("lines", "d1", start).to_string())
                .await
                .unwrap();
            caller.wait_for_test_events(2).await;
            let Some(live_ink::Update::LinePreview(first)) = caller.read_updates().unwrap().ink
            else {
                panic!("Expected a provisional stroke before response completion");
            };
            assert_eq!(first.drawing.stroke.unwrap().len(), 1);
            assert!(!first.completed);
            #[cfg(test)]
            {
                let mut crossed = delta("pending-ink", "crossed", tail);
                crossed["response"] = json!({"id":"lines"});
                channel.send_text(crossed.to_string()).await.unwrap();
                caller.wait_for_test_events(1).await;
                assert!(caller.read_updates().unwrap().ink.is_none());
            }
            channel
                .send_text(delta("lines", "d2", tail).to_string())
                .await
                .unwrap();
            caller.wait_for_test_events(1).await;
            let Some(live_ink::Update::LinePreview(partial)) = caller.read_updates().unwrap().ink
            else {
                panic!("Expected the two-point provisional stroke before either terminal");
            };
            assert_eq!(partial.drawing.stroke.unwrap().len(), 2);
            assert!(!partial.completed);
            let text = format!("{start}{tail}");
            channel
                .send_text(
                    json!({"type":"response.text.done","response_id":"lines","item_id":"ink-item",
                "output_index":0,"content_index":0,"text":text})
                    .to_string(),
                )
                .await
                .unwrap();
            channel
                .send_text(
                    json!({"type":"response.done","response":{"id":"lines","status":"completed",
                "output":[{"id":"ink-item","type":"message","role":"assistant",
                    "content":[{"type":"text","text":text}]}]}})
                    .to_string(),
                )
                .await
                .unwrap();
            caller.wait_for_test_events(2).await;
            let updates = caller.read_updates().unwrap();
            let Some(live_ink::Update::LinePreview(final_preview)) = updates.ink else {
                panic!("Expected a complete stroke after matching response completion");
            };
            assert!(final_preview.completed);
            assert_eq!(final_preview.drawing.stroke.unwrap().len(), 2);
            assert!(updates.text.is_none());
            channel
                .send_text(created("cancel-lines").to_string())
                .await
                .unwrap();
            channel
                .send_text(delta("cancel-lines", "d1", start).to_string())
                .await
                .unwrap();
            caller.wait_for_test_events(2).await;
            assert!(matches!(
                caller.read_updates().unwrap().ink,
                Some(live_ink::Update::LinePreview(_))
            ));
            channel.send_text(json!({"type":"response.done","response":{"id":"cancel-lines","status":"cancelled"}})
                .to_string()).await.unwrap();
            caller.wait_for_test_events(1).await;
            assert_eq!(
                caller.read_updates().unwrap().ink,
                Some(live_ink::Update::Clear)
            );
        }
        if reserve_ink {
            #[cfg(test)]
            {
                caller.invalidate_display_layout();
                emit_ink(&channel, "pending-tool").await;
                caller.wait_for_test_events(3).await;
                admit_layout_frame(&mut caller, samples, 1, &mut observed).await;
                caller.allow_ink(true);
                assert!(caller.read_updates().unwrap().ink.is_none());
                assert!(outbound.try_recv().is_err());
            }
            caller.allow_ink(true);
            emit_ink(&channel, "superseded").await;
            channel
                .send_text(json!({"type":"input_audio_buffer.committed"}).to_string())
                .await
                .unwrap();
            caller.wait_for_test_events(4).await;
            assert_eq!(
                caller.read_updates().unwrap().ink,
                Some(live_ink::Update::Clear)
            );
            emit_ink(&channel, "suggestion").await;
            caller.wait_for_test_events(3).await;
            let Some(live_ink::Update::Preview { drawing, call_id }) =
                caller.read_updates().unwrap().ink
            else {
                panic!("the matching terminal event should create one local suggestion");
            };
            assert_eq!(drawing.text.unwrap().value, "Synthetic card");
            assert_eq!(drawing.arrow.unwrap().to, [0.3, 0.7]);
            assert_eq!(call_id, "call_1");
            caller.stage_ink_feedback(call_id);
            caller.flush_ink_feedback(|| true).await.unwrap();
            let receipt = time::timeout(Duration::from_secs(2), outbound.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(receipt["type"], "conversation.item.create");
            assert_eq!(receipt["item"]["call_id"], "call_1");
            assert_eq!(
                receipt["item"]["output"],
                r#"{"status":"preview_only","desktop_rendered":false}"#
            );
            let ack = json!({"type":"conversation.item.created","item":{
                "id":receipt["item"]["id"],"type":"function_call_output","call_id":"call_1",
            }});
            for _ in 0..2 {
                channel.send_text(ack.to_string()).await.unwrap();
            }
            caller.wait_for_test_events(2).await;
            caller.flush_ink_feedback(|| true).await.unwrap();
            assert!(outbound.try_recv().is_err());
            caller.read_updates().unwrap();
            caller.flush_ink_feedback(|| true).await.unwrap();
            let resume = time::timeout(Duration::from_secs(2), outbound.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(resume["type"], "response.create");
            channel
                .send_text(
                    json!({"type":"response.created","response":{"id":"follow_up"}}).to_string(),
                )
                .await
                .unwrap();
            channel.send_text(json!({"type":"response.done","response":{
                "id":"follow_up","status":"completed","output":[{"type":"message","content":[{"type":"text","text":"Review the local suggestion."}]}],
            }}).to_string()).await.unwrap();
            caller.wait_for_test_events(2).await;
            let updates = caller.read_updates().unwrap();
            assert!(updates.ink.is_none());
            assert_eq!(
                updates.text.as_deref(),
                Some("Review the local suggestion.")
            );
            emit_ink(&channel, "suggestion").await;
            caller.wait_for_test_events(3).await;
            assert!(caller.read_updates().unwrap().ink.is_none());
        }
        server
            .write_rtcp(&[Box::new(PictureLossIndication {
                sender_ssrc: 1,
                media_ssrc: ssrc,
            })])
            .await
            .unwrap();
        time::timeout(Duration::from_secs(2), async {
            while !caller.take_keyframe_request() {
                time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        if fixture.reserve_voice && !fixture.reject_voice {
            verify_voice(&mut caller, &mut heard, &mic).await;
        } else {
            mic.enable();
            assert!(caller
                .send_audio(
                    voice_packet(10_000_000),
                    &mic,
                    mic.wanted().unwrap(),
                    || true
                )
                .await
                .is_err());
        }
        #[cfg(test)]
        if fixture.switch_text_layout {
            let begin =
                |id: &str| json!({"type":"response.created","response":{"id":id}}).to_string();
            let complete = |id: &str, text: &str| {
                json!({"type":"response.done","response":{
                "id":id,"status":"completed","output":[{"type":"message","content":[{"type":"text","text":text}]}],
            }}).to_string()
            };
            channel.send_text(begin("old-layout")).await.unwrap();
            caller.wait_for_test_events(1).await;
            assert!(caller.read_updates().unwrap().text.is_none());
            assert_eq!(caller.interruptible_response(), Some("old-layout"));

            for (index, pending) in [false, true].into_iter().enumerate() {
                caller.invalidate_display_layout();
                if pending {
                    channel.send_text(begin("pending-layout")).await.unwrap();
                    caller.wait_for_test_events(1).await;
                }
                admit_layout_frame(&mut caller, samples, index as i64 + 1, &mut observed).await;
                let id = if pending {
                    "pending-layout"
                } else {
                    "old-layout"
                };
                channel
                    .send_text(complete(id, "Stale layout"))
                    .await
                    .unwrap();
                caller
                    .wait_for_test_events(if pending { 2 } else { 1 })
                    .await;
                assert!(caller.read_updates().unwrap().text.is_none());
            }
            channel
                .send_text(complete("no-start", "Unpaired"))
                .await
                .unwrap();
            caller.wait_for_test_events(1).await;
            assert!(caller.read_updates().unwrap().text.is_none());
            channel.send_text(begin("missing-nested")).await.unwrap();
            channel.send_text(json!({"type":"response.done","response_id":"missing-nested","response":{
                "status":"completed","output":[{"type":"message","content":[{"type":"text","text":"Mismatched ID field"}]}],
            }}).to_string()).await.unwrap();
            caller.wait_for_test_events(2).await;
            assert!(caller.read_updates().unwrap().text.is_none());
        }
        channel
            .send_text(json!({"type":"response.created","response":{"id":"ready"}}).to_string())
            .await
            .unwrap();
        let text = json!({
            "type":"response.done",
            "response":{"id":"ready","status":"completed","output":[{"type":"message","content":[{"type":"text","text":"Ready"}]}]},
        });
        channel.send_text(text.to_string()).await.unwrap();
        if fixture.revoke_after_result {
            channel
                .send_text(confirmed_session("wrong-session", reserve_ink, playback).to_string())
                .await
                .unwrap();
            caller.wait_for_test_events(3).await;
            assert!(caller.read_updates().is_err());
            assert!(!caller.can_publish());
            assert!(caller
                .send_video(samples[0].0.clone(), samples[0].1, || true)
                .await
                .is_err());
        } else if reserve_line_ink {
            caller.wait_for_test_events(2).await;
            assert!(caller.read_updates().unwrap().text.is_none());
        } else {
            let reply = time::timeout(Duration::from_secs(2), async {
                loop {
                    let mut updates = caller.read_updates().unwrap();
                    if fixture.cancel_response {
                        updates.discard_response("old");
                    }
                    if let Some(text) = updates.text {
                        break text;
                    }
                    time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(reply, "Ready");
            if caller.voice_available() {
                let permit = caller.publish_permit().unwrap();
                assert!(permit());
                mic.enable();
                let epoch = mic.wanted().unwrap();
                channel.close().await.unwrap();
                time::timeout(Duration::from_secs(2), async {
                    while permit() {
                        time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();
                assert!(caller
                    .send_audio(voice_packet(14_000_000), &mic, epoch, || true)
                    .await
                    .is_err());
            }
        }
    }

    assert!(time::timeout(Duration::from_millis(160), observed.recv())
        .await
        .is_err());
    assert!(time::timeout(Duration::from_millis(100), heard.recv())
        .await
        .is_err());
    let permit = caller.publish_permit();
    caller.close().await.unwrap();
    assert!(permit.is_none_or(|permit| !permit()));
    server.close().await.unwrap();
}

#[cfg(test)]
async fn admit_layout_frame(
    caller: &mut LivePeer,
    samples: &[(Vec<u8>, i64)],
    index: i64,
    observed: &mut mpsc::Receiver<(String, Packet)>,
) {
    caller
        .send_video(
            samples[0].0.clone(),
            samples.last().unwrap().1 + index * 1_000_000,
            || true,
        )
        .await
        .unwrap();
    loop {
        let (mime, packet) = time::timeout(Duration::from_secs(2), observed.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(mime, MIME_TYPE_H264);
        if packet.header.marker {
            break;
        }
    }
}

async fn emit_ink(channel: &RTCDataChannel, response: &str) {
    let args = r#"{"from":[0.2,0.5],"to":[0.3,0.7],"label":"Synthetic card"}"#;
    for event in [
        json!({"type":"response.created","response":{"id":response}}),
        json!({"type":"response.function_call_arguments.done","response_id":response,
            "item_id":"item_1","call_id":"call_1","output_index":0,"name":"propose_action","arguments":args}),
        json!({"type":"response.done","response":{"id":response,"status":"completed","output":[
            {"type":"function_call","id":"item_1","call_id":"call_1","name":"propose_action",
             "status":"completed","arguments":args}
        ]}}),
    ] {
        channel.send_text(event.to_string()).await.unwrap();
    }
}

fn voice_packet(stamp: i64) -> VoicePacket {
    let mut opus = MicrophoneFrames::new(false).unwrap();
    let mut encoded = None;
    let pcm = std::array::from_fn::<_, FRAME_SAMPLES, _>(|sample| {
        // A synthetic pulse train exercises the voice codec without speech input.
        if sample % 53 < 25 {
            4_000
        } else {
            -4_000
        }
    });
    opus.push(&pcm, stamp, 0, false, |packet| encoded = Some(packet))
        .unwrap();
    encoded.unwrap()
}

async fn send_model_voice(track: &TrackLocalStaticRTP, sequence: u16) {
    let header = Header {
        version: 2,
        payload_type: 111,
        sequence_number: sequence,
        timestamp: u32::from(sequence) * FRAME_SAMPLES as u32,
        ..Default::default()
    };
    track
        .write_rtp(&Packet {
            header,
            payload: voice_packet(5_000_000).bytes.into(),
        })
        .await
        .unwrap();
}

async fn verify_voice(caller: &mut LivePeer, heard: &mut mpsc::Receiver<Packet>, mic: &MicGate) {
    let stamp = 10_000_000;
    assert!(caller
        .send_audio(voice_packet(stamp), mic, 1, || true)
        .await
        .is_err());
    assert!(time::timeout(Duration::from_millis(100), heard.recv())
        .await
        .is_err());
    mic.enable();
    let epoch = mic.wanted().unwrap();
    assert!(caller
        .send_audio(voice_packet(stamp), mic, epoch, || false)
        .await
        .is_err());
    caller
        .send_audio(voice_packet(stamp), mic, epoch, || true)
        .await
        .unwrap();
    let first = time::timeout(Duration::from_secs(2), heard.recv())
        .await
        .unwrap()
        .unwrap();
    let mut decoder = opus::Decoder::new(SAMPLE_RATE, opus::Channels::Mono).unwrap();
    let mut pcm = [0; FRAME_SAMPLES];
    assert_eq!(
        decoder.decode(&first.payload, &mut pcm, false).unwrap(),
        FRAME_SAMPLES
    );
    assert!(pcm.iter().any(|sample| *sample != 0));
    mic.disable();
    assert!(caller
        .send_audio(voice_packet(stamp + 200_000), mic, epoch, || true)
        .await
        .is_err());
    assert!(time::timeout(Duration::from_millis(100), heard.recv())
        .await
        .is_err());
    mic.enable();
    let resumed_stamp = stamp + 2_000_000;
    let next = mic.wanted().unwrap();
    assert!(caller
        .send_audio(voice_packet(resumed_stamp), mic, epoch, || true)
        .await
        .is_err());
    caller
        .send_audio(voice_packet(resumed_stamp), mic, next, || true)
        .await
        .unwrap();
    let resumed = time::timeout(Duration::from_secs(2), heard.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(resumed.header.ssrc, first.header.ssrc);
    assert_eq!(
        resumed
            .header
            .sequence_number
            .wrapping_sub(first.header.sequence_number),
        1
    );
    assert_eq!(
        resumed
            .header
            .timestamp
            .wrapping_sub(first.header.timestamp),
        9600
    );
    mic.disable();
}

fn rejected_audio(answer: &str) -> String {
    let mut lines = Vec::new();
    let mut audio = false;
    for line in answer.lines() {
        if let Some(section) = line.strip_prefix("m=") {
            audio = section.starts_with("audio ");
            if audio {
                let mut fields = line.split_ascii_whitespace().collect::<Vec<_>>();
                fields[1] = "0";
                lines.push(fields.join(" "));
                continue;
            }
        }
        if audio {
            if ["a=rtpmap:", "a=fmtp:", "a=rtcp-fb:"]
                .iter()
                .any(|prefix| line.starts_with(prefix))
            {
                continue;
            }
            if line == "a=recvonly" {
                lines.push("a=inactive".to_owned());
                continue;
            }
        }
        lines.push(line.to_owned());
    }
    assert!(lines.iter().any(|line| line.starts_with("m=audio 0 ")));
    lines.join("\n") + "\n"
}

fn bind_model(
    channel: &Arc<RTCDataChannel>,
    requested: mpsc::Sender<Arc<RTCDataChannel>>,
    control: mpsc::Sender<Value>,
    reserve_ink: bool,
    playback: bool,
    reserve_line_ink: bool,
) {
    let pending = Arc::downgrade(channel);
    channel.on_message(Box::new(move |message| {
        let pending = pending.clone();
        let requested = requested.clone();
        let control = control.clone();
        Box::pin(async move {
            let event: Value = serde_json::from_slice(&message.data).unwrap();
            if event["type"] != "session.update" {
                control.send(event).await.unwrap();
                return;
            }
            assert_eq!(
                event["session"]["modalities"],
                if playback {
                    json!(["text", "audio"])
                } else {
                    json!(["text"])
                }
            );
            assert_eq!(event["session"]["enable_search"], false);
            assert_eq!(event["session"]["turn_detection"]["type"], "server_vad");
            if reserve_line_ink {
                assert_eq!(
                    event["session"]["instructions"],
                    crate::live_line_ink::INSTRUCTIONS
                );
            }
            if reserve_ink {
                assert!(live_ink::matches_tools(&event["session"]["tools"]));
            } else {
                assert!(event["session"].get("tools").is_none());
            }
            requested.send(pending.upgrade().unwrap()).await.unwrap();
        })
    }));
    let pending = Arc::downgrade(channel);
    channel.on_open(Box::new(move || {
        Box::pin(async move {
            pending
                .upgrade()
                .unwrap()
                .send_text(
                    json!({
                        "type": "session.created", "session": {"id": "loopback-session"},
                    })
                    .to_string(),
                )
                .await
                .unwrap();
        })
    }));
}

fn confirmed_session(id: &str, reserve_ink: bool, playback: bool) -> Value {
    json!({
        "type": "session.updated",
        "session": {
            "id": id, "model": MODEL,
            "modalities": if playback { vec!["audio", "text"] } else { vec!["text"] },
            "turn_detection": { "type": "server_vad" },
            "enable_search": false,
            "tools": if reserve_ink { vec![live_ink::tool()] } else { vec![] },
        },
    })
}
