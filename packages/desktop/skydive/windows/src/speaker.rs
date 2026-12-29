use crate::live_audio::{
    PlaybackDecoder, PlaybackGate, PlaybackPacket, RoomPlaybackPacket, MAX_PLAYBACK_FRAMES,
    SAMPLE_RATE,
};
use std::{
    io, ptr,
    sync::{
        mpsc::{Receiver, RecvTimeoutError},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::Win32::{
    Media::Audio::{
        eCommunications, eRender, IAudioClient, IAudioRenderClient, IMMDeviceEnumerator,
        MMDeviceEnumerator, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
        AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, WAVEFORMATEX, WAVE_FORMAT_PCM,
    },
    System::{
        Com::{CoCreateInstance, CLSCTX_INPROC_SERVER},
        WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
    },
};

pub(crate) struct Speaker(JoinHandle<io::Result<()>>);

enum Packets {
    Opus(Receiver<PlaybackPacket>),
    Pcm(Receiver<RoomPlaybackPacket>),
}

impl Speaker {
    pub(crate) fn start(
        packets: Receiver<PlaybackPacket>,
        gate: Arc<PlaybackGate>,
        alive: impl Fn() -> bool + Send + 'static,
        unavailable: impl FnOnce() + Send + 'static,
    ) -> io::Result<Self> {
        Self::spawn(Packets::Opus(packets), gate, alive, unavailable)
    }

    pub(crate) fn start_pcm(
        packets: Receiver<RoomPlaybackPacket>,
        gate: Arc<PlaybackGate>,
        alive: impl Fn() -> bool + Send + 'static,
        unavailable: impl FnOnce() + Send + 'static,
    ) -> io::Result<Self> {
        Self::spawn(Packets::Pcm(packets), gate, alive, unavailable)
    }

    fn spawn(
        packets: Packets,
        gate: Arc<PlaybackGate>,
        alive: impl Fn() -> bool + Send + 'static,
        unavailable: impl FnOnce() + Send + 'static,
    ) -> io::Result<Self> {
        let worker = thread::Builder::new()
            .name("skydive-speaker".into())
            .spawn(move || {
                let active = || gate.playing() && alive();
                let result = play(packets, &active, || {
                    if active() {
                        gate.revoke();
                        unavailable();
                    }
                });
                gate.revoke();
                result
            })?;
        Ok(Self(worker))
    }

    pub(crate) fn join(self) -> io::Result<()> {
        self.0
            .join()
            .map_err(|_| io::Error::other("Voice output stopped unexpectedly"))?
    }
}

struct Apartment;

impl Apartment {
    fn enter() -> io::Result<Self> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(io::Error::other)?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

struct Output {
    client: IAudioClient,
    render: IAudioRenderClient,
    capacity: u32,
    started: bool,
}

impl Output {
    fn open() -> io::Result<Self> {
        unsafe {
            let devices: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)
                    .map_err(io::Error::other)?;
            let device = devices
                .GetDefaultAudioEndpoint(eRender, eCommunications)
                .map_err(io::Error::other)?;
            let client: IAudioClient = device
                .Activate(CLSCTX_INPROC_SERVER, None)
                .map_err(io::Error::other)?;
            let format = WAVEFORMATEX {
                wFormatTag: WAVE_FORMAT_PCM as u16,
                nChannels: 2,
                nSamplesPerSec: SAMPLE_RATE,
                nAvgBytesPerSec: SAMPLE_RATE * 4,
                nBlockAlign: 4,
                wBitsPerSample: 16,
                cbSize: 0,
            };
            client
                .Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                    1_200_000,
                    0,
                    &format,
                    None,
                )
                .map_err(io::Error::other)?;
            let capacity = client
                .GetBufferSize()
                .map_err(io::Error::other)?
                .min(MAX_PLAYBACK_FRAMES as u32);
            let render = client.GetService().map_err(io::Error::other)?;
            Ok(Self {
                client,
                render,
                capacity,
                started: false,
            })
        }
    }

    fn write(&mut self, samples: &[i16], active: &impl Fn() -> bool) -> io::Result<bool> {
        let frames = (samples.len() / 2) as u32;
        if frames == 0 || !active() {
            return Ok(false);
        }
        unsafe {
            let padding = self.client.GetCurrentPadding().map_err(io::Error::other)?;
            if frames > self.capacity.saturating_sub(padding) || !active() {
                return Ok(false);
            }
            let bytes = self.render.GetBuffer(frames).map_err(io::Error::other)?;
            ptr::copy_nonoverlapping(samples.as_ptr().cast::<u8>(), bytes, frames as usize * 4);
            let count = if active() { frames } else { 0 };
            self.render
                .ReleaseBuffer(count, 0)
                .map_err(io::Error::other)?;
            if count == 0 || !active() {
                return Ok(false);
            }
            if !self.started {
                self.client.Start().map_err(io::Error::other)?;
                self.started = true;
            }
            Ok(true)
        }
    }

    fn stop(self) -> io::Result<()> {
        unsafe {
            if self.started {
                self.client.Stop().map_err(io::Error::other)?;
            }
            self.client.Reset().map_err(io::Error::other)
        }
    }
}

fn play(
    packets: Packets,
    active: &impl Fn() -> bool,
    unavailable: impl FnOnce(),
) -> io::Result<()> {
    if !active() {
        return Ok(());
    }
    let setup = || -> io::Result<_> {
        Ok((
            Apartment::enter()?,
            matches!(packets, Packets::Opus(_))
                .then(PlaybackDecoder::new)
                .transpose()?,
            Output::open()?,
        ))
    };
    let Ok((_apartment, mut decoder, mut output)) = setup() else {
        unavailable();
        return Ok(());
    };
    let result = (|| -> io::Result<()> {
        while active() {
            let interval = Duration::from_millis(8);
            let result = match &packets {
                Packets::Opus(packets) => packets.recv_timeout(interval).map(|packet| {
                    if let Some(samples) = decoder
                        .as_mut()
                        .and_then(|decoder| decoder.decode(packet, Instant::now()))
                    {
                        output.write(samples, active).map(|_| ())
                    } else {
                        Ok(())
                    }
                }),
                Packets::Pcm(packets) => packets.recv_timeout(interval).map(|packet| {
                    if packet.received_at.elapsed() <= Duration::from_millis(120) {
                        output.write(&packet.samples, active).map(|_| ())
                    } else {
                        Ok(())
                    }
                }),
            };
            match result {
                Ok(result) => {
                    result?;
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        Ok(())
    })();
    if result.is_err() {
        unavailable();
    }
    output.stop()
}

pub(crate) fn self_test() -> windows::core::Result<()> {
    let result = (|| {
        let _apartment = Apartment::enter()?;
        let mut output = Output::open()?;
        let written = output.write(&[0; 1_920], &|| true);
        let stopped = output.stop();
        if !written? {
            return Err(io::Error::other("No silent audio was submitted"));
        }
        stopped
    })();
    result.map_err(|_| windows::core::Error::from_hresult(windows::Win32::Foundation::E_FAIL))
}
