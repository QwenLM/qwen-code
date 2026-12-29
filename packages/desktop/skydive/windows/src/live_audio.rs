use opus::{Application, Bitrate, Channels, Decoder, Encoder, Signal};
use std::{
    io,
    sync::{
        atomic::{AtomicU64, AtomicU8, Ordering},
        mpsc::SyncSender,
        Arc,
    },
    time::{Duration, Instant},
};

pub(crate) const SAMPLE_RATE: u32 = 48_000;
pub(crate) const FRAME_SAMPLES: usize = 960;
const TIME_UNITS: u64 = 10_000_000;
pub(crate) const MAX_AGE: i64 = 1_000_000; // 100 ms in QPC 100 ns units.
const MAX_OPUS_BYTES: usize = 1_150;
const FAILED: u64 = 1 << 63;

const PLAYING: u8 = 1;
const REVOKED: u8 = 2;
pub(crate) const PLAYBACK_QUEUE: usize = 4;
pub(crate) const MAX_PLAYBACK_FRAMES: usize = SAMPLE_RATE as usize * 120 / 1_000;

#[derive(Default)]
pub(crate) struct PlaybackGate(AtomicU8);

impl PlaybackGate {
    pub(crate) fn start(&self) -> bool {
        self.0
            .compare_exchange(0, PLAYING, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    pub(crate) fn playing(&self) -> bool {
        self.0.load(Ordering::Acquire) == PLAYING
    }

    pub(crate) fn revoke(&self) {
        self.0.store(REVOKED, Ordering::Release);
    }

    pub(crate) fn revoked(&self) -> bool {
        self.0.load(Ordering::Acquire) == REVOKED
    }
}

pub(crate) struct RoomPlaybackPacket {
    pub(crate) samples: [i16; FRAME_SAMPLES * 2],
    pub(crate) received_at: Instant,
}

pub(crate) struct PlaybackInput {
    pub(crate) gate: Arc<PlaybackGate>,
    pub(crate) sender: SyncSender<PlaybackPacket>,
}

pub(crate) struct PlaybackPacket {
    pub(crate) sequence: u16,
    pub(crate) bytes: Vec<u8>,
    pub(crate) received_at: Instant,
}

pub(crate) struct PlaybackDecoder {
    decoder: Decoder,
    last_sequence: Option<u16>,
    samples: Vec<i16>,
}

impl PlaybackDecoder {
    pub(crate) fn new() -> io::Result<Self> {
        Ok(Self {
            decoder: Decoder::new(SAMPLE_RATE, Channels::Stereo).map_err(io::Error::other)?,
            last_sequence: None,
            samples: vec![0; MAX_PLAYBACK_FRAMES * 2],
        })
    }

    pub(crate) fn decode(&mut self, packet: PlaybackPacket, now: Instant) -> Option<&[i16]> {
        if now.saturating_duration_since(packet.received_at) > Duration::from_millis(120)
            || self.last_sequence.is_some_and(|previous| {
                !matches!(packet.sequence.wrapping_sub(previous), 1..=0x7fff)
            })
        {
            return None;
        }
        let frames = self
            .decoder
            .decode(&packet.bytes, &mut self.samples, false)
            .ok()?;
        self.last_sequence = Some(packet.sequence);
        Some(&self.samples[..frames * 2])
    }
}

#[derive(Default)]
pub(crate) struct MicGate {
    epoch: AtomicU64,
    recording: AtomicU64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum MicStatus {
    Off,
    Starting,
    On,
    Stopping,
    Unavailable,
}

impl MicGate {
    pub(crate) fn enable(&self) {
        let _ = self
            .epoch
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |epoch| {
                (epoch % 2 == 0 && self.recording.load(Ordering::Acquire) == 0)
                    .then_some(epoch.wrapping_add(1) & !FAILED)
            });
    }

    pub(crate) fn wanted(&self) -> Option<u64> {
        let epoch = self.epoch.load(Ordering::Acquire);
        (epoch % 2 == 1).then_some(epoch)
    }

    pub(crate) fn permits(&self, epoch: u64) -> bool {
        self.wanted() == Some(epoch)
    }

    pub(crate) fn disable(&self) {
        if let Some(epoch) = self.wanted() {
            let _ = self.epoch.compare_exchange(
                epoch,
                epoch.wrapping_add(1),
                Ordering::AcqRel,
                Ordering::Acquire,
            );
        }
    }

    pub(crate) fn fail(&self, epoch: u64) {
        let _ = self.epoch.compare_exchange(
            epoch,
            epoch.wrapping_add(1) | FAILED,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
    }

    pub(crate) fn started(&self, epoch: u64) {
        self.recording.store(epoch, Ordering::Release);
    }

    pub(crate) fn stopped(&self, epoch: u64) {
        let _ = self
            .recording
            .compare_exchange(epoch, 0, Ordering::AcqRel, Ordering::Acquire);
    }

    pub(crate) fn status(&self) -> MicStatus {
        let epoch = self.epoch.load(Ordering::Acquire);
        let recording = self.recording.load(Ordering::Acquire);
        match epoch {
            _ if epoch % 2 == 1 && recording == epoch => MicStatus::On,
            _ if epoch % 2 == 1 => MicStatus::Starting,
            _ if recording != 0 => MicStatus::Stopping,
            _ if epoch & FAILED != 0 => MicStatus::Unavailable,
            _ => MicStatus::Off,
        }
    }
}

pub(crate) struct Packet {
    pub(crate) bytes: Vec<u8>,
    pub(crate) captured_at: i64,
}

pub(crate) fn fresh(captured_at: i64, now: i64) -> bool {
    captured_at > 0 && (0..=MAX_AGE).contains(&now.saturating_sub(captured_at))
}

pub(crate) struct MicrophoneFrames {
    encoder: Option<Encoder>,
    pcm: [i16; FRAME_SAMPLES],
    filled: usize,
    captured_at: i64,
    next_position: Option<u64>,
}

impl MicrophoneFrames {
    pub(crate) fn new(raw_pcm: bool) -> io::Result<Self> {
        let encoder = if raw_pcm {
            None
        } else {
            let mut encoder = Encoder::new(SAMPLE_RATE, Channels::Mono, Application::Voip)
                .map_err(io::Error::other)?;
            encoder
                .set_bitrate(Bitrate::Bits(24_000))
                .map_err(io::Error::other)?;
            encoder
                .set_signal(Signal::Voice)
                .map_err(io::Error::other)?;
            Some(encoder)
        };
        Ok(Self {
            encoder,
            pcm: [0; FRAME_SAMPLES],
            filled: 0,
            captured_at: 0,
            next_position: None,
        })
    }

    pub(crate) fn reset(&mut self) {
        self.filled = 0;
        self.next_position = None;
    }

    pub(crate) fn push(
        &mut self,
        pcm: &[i16],
        captured_at: i64,
        position: u64,
        discontinuity: bool,
        mut emit: impl FnMut(Packet),
    ) -> io::Result<()> {
        if captured_at <= 0 {
            self.reset();
            return Ok(());
        }
        if discontinuity || self.next_position.is_some_and(|next| next != position) {
            self.reset();
        }
        self.next_position = position.checked_add(pcm.len() as u64);
        let mut read = 0;
        while read < pcm.len() {
            if self.filled == 0 {
                let offset = read as u64 * TIME_UNITS / u64::from(SAMPLE_RATE);
                self.captured_at = captured_at.saturating_add(offset as i64);
            }
            let count = (FRAME_SAMPLES - self.filled).min(pcm.len() - read);
            self.pcm[self.filled..self.filled + count].copy_from_slice(&pcm[read..read + count]);
            self.filled += count;
            read += count;
            if self.filled == FRAME_SAMPLES {
                let bytes = match &mut self.encoder {
                    Some(encoder) => encoder
                        .encode_vec(&self.pcm, MAX_OPUS_BYTES)
                        .map_err(io::Error::other)?,
                    None => self
                        .pcm
                        .iter()
                        .flat_map(|sample| sample.to_le_bytes())
                        .collect(),
                };
                emit(Packet {
                    bytes,
                    captured_at: self.captured_at,
                });
                self.filled = 0;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emits_room_pcm_as_little_endian_mono_in_twenty_millisecond_frames() {
        let mut frames = MicrophoneFrames::new(true).unwrap();
        let samples = [0x1234i16; FRAME_SAMPLES];
        let mut packets = Vec::new();
        frames
            .push(&samples[..480], 1, 0, false, |packet| packets.push(packet))
            .unwrap();
        assert!(packets.is_empty());
        frames
            .push(&samples[480..], 100_001, 480, false, |packet| {
                packets.push(packet)
            })
            .unwrap();
        assert_eq!(packets.len(), 1);
        assert_eq!(packets[0].captured_at, 1);
        assert_eq!(packets[0].bytes, [0x34, 0x12].repeat(FRAME_SAMPLES));
    }
    use opus::Decoder;

    #[test]
    fn drops_future_and_stale_microphone_packets() {
        assert!(!fresh(2_000_000, 1_999_999));
        assert!(fresh(2_000_000, 3_000_000));
        assert!(!fresh(2_000_000, 3_000_001));
    }

    #[test]
    fn playback_drops_stale_and_reordered_packets_and_accepts_sequence_wrap() {
        let now = Instant::now();
        let mut encoder = Encoder::new(SAMPLE_RATE, Channels::Mono, Application::Voip).unwrap();
        let bytes = encoder
            .encode_vec(&[9_000; FRAME_SAMPLES], MAX_OPUS_BYTES)
            .unwrap();
        let packet = |sequence, received_at| PlaybackPacket {
            sequence,
            bytes: bytes.clone(),
            received_at,
        };
        let mut decoder = PlaybackDecoder::new().unwrap();
        assert_eq!(
            decoder.decode(packet(u16::MAX, now), now).unwrap().len(),
            FRAME_SAMPLES * 2
        );
        assert!(decoder.decode(packet(u16::MAX, now), now).is_none());
        assert!(decoder.decode(packet(u16::MAX - 1, now), now).is_none());
        assert!(decoder
            .decode(packet(1, now - Duration::from_millis(121)), now)
            .is_none());
        assert!(decoder.decode(packet(0, now), now).is_some());
        assert!(decoder.decode(packet(1, now), now).is_some());
    }

    #[test]
    fn cannot_reuse_an_audio_generation_after_mute_and_resume() {
        let gate = MicGate::default();
        assert_eq!(gate.status(), MicStatus::Off);
        gate.enable();
        let first = gate.wanted().unwrap();
        gate.enable();
        assert!(gate.permits(first));
        assert_eq!(gate.status(), MicStatus::Starting);
        gate.started(first);
        assert_eq!(gate.status(), MicStatus::On);
        gate.disable();
        gate.disable();
        gate.enable();
        assert_eq!(gate.status(), MicStatus::Stopping);
        assert!(!gate.permits(first));
        gate.stopped(first);
        assert_eq!(gate.status(), MicStatus::Off);
        gate.enable();
        let next = gate.wanted().unwrap();
        gate.fail(first);
        assert!(gate.permits(next));
        gate.fail(next);
        assert_eq!(gate.status(), MicStatus::Unavailable);
        gate.enable();
        gate.disable();
        assert_eq!(gate.status(), MicStatus::Off);
    }

    #[test]
    fn encodes_contiguous_mono_frames_and_discards_partial_frames_on_a_discontinuity() {
        let mut frames = MicrophoneFrames::new(false).unwrap();
        let mut packets = Vec::new();
        let part = [9_000; FRAME_SAMPLES / 2];
        frames
            .push(&part, 900_000, 0, false, |packet| packets.push(packet))
            .unwrap();
        assert!(packets.is_empty());
        frames
            .push(&part, 1_200_000, 480, true, |packet| packets.push(packet))
            .unwrap();
        assert!(packets.is_empty());
        frames
            .push(&part, 1_300_000, 960, false, |packet| packets.push(packet))
            .unwrap();
        assert_eq!(packets.len(), 1);
        assert_eq!(packets[0].captured_at, 1_200_000);
        let mut output = [0; FRAME_SAMPLES];
        let mut decoder = Decoder::new(SAMPLE_RATE, Channels::Mono).unwrap();
        assert_eq!(
            decoder
                .decode(&packets[0].bytes, &mut output, false)
                .unwrap(),
            FRAME_SAMPLES
        );
        assert!(output.iter().any(|sample| *sample != 0));
    }
}
