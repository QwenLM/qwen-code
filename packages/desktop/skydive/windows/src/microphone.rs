use crate::{
    capture::{local_desktop, qpc_as_timespan},
    live_audio::{fresh, MicGate, MicrophoneFrames, Packet, SAMPLE_RATE},
};
use std::{
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr,
    sync::{mpsc, Arc},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::{
    core::HSTRING,
    Security::Authorization::AppCapabilityAccess::{AppCapability, AppCapabilityAccessStatus},
    Win32::{
        Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        Media::Audio::{
            eCapture, eCommunications, IAudioCaptureClient, IAudioClient, IMMDevice,
            IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY,
            AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR,
            AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
            WAVEFORMATEX, WAVE_FORMAT_PCM,
        },
        System::{
            Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER},
            Threading::{CreateEventW, WaitForSingleObject},
            WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
        },
    },
};

pub(crate) fn default_endpoint() -> io::Result<String> {
    let _ = checked_capability()?;
    endpoint_id(&default_input(&enumerator()?)?)
}

pub(crate) struct MicRun {
    pub(crate) epoch: u64,
    pub(crate) packets: mpsc::Receiver<Packet>,
    worker: JoinHandle<()>,
}

impl MicRun {
    pub(crate) fn start(
        epoch: u64,
        endpoint: String,
        gate: Arc<MicGate>,
        alive: Arc<dyn Fn() -> bool + Send + Sync>,
        raw_pcm: bool,
    ) -> io::Result<Self> {
        let (output, packets) = mpsc::sync_channel(3);
        let worker = thread::Builder::new()
            .name("skydive-microphone".into())
            .spawn(move || {
                let active = || gate.permits(epoch) && alive() && local_desktop();
                let result = (|| {
                    let _apartment = Apartment::enter()?;
                    record(epoch, &endpoint, &gate, &active, output, raw_pcm)
                })();
                if result.is_err() && active() {
                    gate.fail(epoch);
                }
                gate.stopped(epoch);
            })?;
        Ok(Self {
            epoch,
            packets,
            worker,
        })
    }

    pub(crate) fn finished(&self) -> bool {
        self.worker.is_finished()
    }

    pub(crate) fn join(self) {
        let _ = self.worker.join();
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

struct Recorder {
    client: IAudioClient,
    capture: IAudioCaptureClient,
    event: OwnedHandle,
    before: i64,
    pcm: Vec<i16>,
}

impl Recorder {
    fn start(device: &IMMDevice, active: &impl Fn() -> bool) -> io::Result<Self> {
        unsafe {
            let client: IAudioClient = device
                .Activate(CLSCTX_INPROC_SERVER, None)
                .map_err(io::Error::other)?;
            let format = WAVEFORMATEX {
                wFormatTag: WAVE_FORMAT_PCM as u16,
                nChannels: 1,
                nSamplesPerSec: SAMPLE_RATE,
                nAvgBytesPerSec: SAMPLE_RATE * 2,
                nBlockAlign: 2,
                wBitsPerSample: 16,
                cbSize: 0,
            };
            client
                .Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                        | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
                        | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    1_000_000,
                    0,
                    &format,
                    None,
                )
                .map_err(io::Error::other)?;
            let event = CreateEventW(None, false, false, None).map_err(io::Error::other)?;
            let event = OwnedHandle::from_raw_handle(event.0);
            client
                .SetEventHandle(HANDLE(event.as_raw_handle()))
                .map_err(io::Error::other)?;
            let capture = client.GetService().map_err(io::Error::other)?;
            let before = qpc_as_timespan().map_err(io::Error::other)?;
            if !active() {
                return Err(unavailable());
            }
            client.Start().map_err(io::Error::other)?;
            Ok(Self {
                client,
                capture,
                event,
                before,
                pcm: Vec::new(),
            })
        }
    }

    fn wait(&self) -> io::Result<bool> {
        match unsafe { WaitForSingleObject(HANDLE(self.event.as_raw_handle()), 15) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err(unavailable()),
        }
    }

    fn feed(
        &mut self,
        output: &mut MicrophoneFrames,
        emit: impl FnMut(Packet),
    ) -> io::Result<bool> {
        unsafe {
            if self.capture.GetNextPacketSize().map_err(io::Error::other)? == 0 {
                return Ok(false);
            }
            let (mut data, mut frames, mut flags, mut position, mut clock) =
                (ptr::null_mut(), 0, 0, 0, 0);
            self.capture
                .GetBuffer(
                    &mut data,
                    &mut frames,
                    &mut flags,
                    Some(&mut position),
                    Some(&mut clock),
                )
                .map_err(io::Error::other)?;
            if frames == 0 {
                return Ok(false);
            }
            let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
            let bad_time = flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32 != 0;
            let discontinuity = flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32 != 0;
            let valid = frames <= SAMPLE_RATE / 5 && (silent || !data.is_null());
            self.pcm.clear();
            if valid && !bad_time {
                if silent {
                    self.pcm.resize(frames as usize, 0);
                } else {
                    let bytes = std::slice::from_raw_parts(data, frames as usize * 2);
                    self.pcm.extend(
                        bytes
                            .chunks_exact(2)
                            .map(|sample| i16::from_le_bytes([sample[0], sample[1]])),
                    );
                }
            }
            self.capture
                .ReleaseBuffer(frames)
                .map_err(io::Error::other)?;
            if !valid {
                return Err(unavailable());
            }
            let captured_at = i64::try_from(clock).map_err(io::Error::other)?;
            let now = qpc_as_timespan().map_err(io::Error::other)?;
            if bad_time || captured_at < self.before || !fresh(captured_at, now) {
                output.reset();
            } else {
                output.push(&self.pcm, captured_at, position, discontinuity, emit)?;
            }
            Ok(true)
        }
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        let _ = unsafe { self.client.Stop() };
    }
}

fn record(
    epoch: u64,
    endpoint: &str,
    gate: &MicGate,
    active: &impl Fn() -> bool,
    output: mpsc::SyncSender<Packet>,
    raw_pcm: bool,
) -> io::Result<()> {
    if !active() {
        return Ok(());
    }
    let capability = checked_capability()?;
    let enumerator = enumerator()?;
    let device = default_input(&enumerator)?;
    if endpoint_id(&device)? != endpoint {
        return Err(unavailable());
    }
    let mut frames = MicrophoneFrames::new(raw_pcm)?;
    let mut input = Recorder::start(&device, active)?;
    gate.started(epoch);
    let result = (|| {
        let mut recheck = Instant::now();
        let mut deadline = Instant::now() + Duration::from_secs(2);
        while active() {
            if Instant::now() >= deadline {
                return Err(unavailable());
            }
            if Instant::now() >= recheck {
                if !has_access(&capability)
                    || endpoint_id(&default_input(&enumerator)?)? != endpoint
                {
                    return Err(unavailable());
                }
                recheck = Instant::now() + Duration::from_millis(250);
            }
            if !input.wait()? {
                continue;
            }
            for _ in 0..8 {
                if !active() {
                    return Ok(());
                }
                if !input.feed(&mut frames, |packet| {
                    deadline = Instant::now() + Duration::from_secs(2);
                    if active() {
                        let _ = output.try_send(packet);
                    }
                })? {
                    break;
                }
            }
        }
        Ok(())
    })();
    if result.is_err() {
        gate.fail(epoch);
    }
    result
}

fn checked_capability() -> io::Result<AppCapability> {
    let capability =
        AppCapability::Create(&HSTRING::from("microphone")).map_err(io::Error::other)?;
    if !has_access(&capability) {
        return Err(unavailable());
    }
    Ok(capability)
}

fn has_access(capability: &AppCapability) -> bool {
    capability.CheckAccess().ok() == Some(AppCapabilityAccessStatus::Allowed)
}

fn enumerator() -> io::Result<IMMDeviceEnumerator> {
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER) }
        .map_err(io::Error::other)
}

fn default_input(enumerator: &IMMDeviceEnumerator) -> io::Result<IMMDevice> {
    unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eCommunications) }
        .map_err(io::Error::other)
}

fn endpoint_id(device: &IMMDevice) -> io::Result<String> {
    unsafe {
        let id = device.GetId().map_err(io::Error::other)?;
        if id.is_null() {
            return Err(unavailable());
        }
        let result = id.to_string().map_err(io::Error::other);
        CoTaskMemFree(Some(id.0.cast()));
        result
    }
}

fn unavailable() -> io::Error {
    io::Error::other("The selected microphone is unavailable")
}
