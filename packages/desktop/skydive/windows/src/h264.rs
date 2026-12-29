use crate::capture::{local_desktop, qpc_as_timespan, Capture, Frame};
use crate::video::{
    baseline_profile, bgra_to_nv12, contains_idr, nal_units, FrameClock, LayoutGate, Size,
    FRAME_INTERVAL,
};
use crate::{canvas, screens};
use std::{
    mem::ManuallyDrop,
    ptr::{self, null_mut},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::{
    core::{Error, Interface, Result, GUID},
    Graphics::Capture::GraphicsCaptureItem,
    Win32::{
        Foundation::{E_ABORT, E_FAIL, E_INVALIDARG},
        Media::MediaFoundation::*,
        System::{
            Com::CoTaskMemFree,
            Variant::VARIANT,
            WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
        },
    },
};

const RUN_TIME: Duration = Duration::from_secs(4);
const MAX_ENCODED_SAMPLE: u32 = 8 * 1024 * 1024;

pub(crate) struct Run {
    cancel: Arc<AtomicBool>,
    thread: JoinHandle<Result<Summary>>,
}

impl Run {
    pub(crate) fn start(item: GraphicsCaptureItem, closed: Arc<AtomicBool>) -> Result<Self> {
        let cancel = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&cancel);
        let thread = thread::Builder::new()
            .name("skydive-h264".into())
            .spawn(move || {
                with_media_foundation(|| {
                    run_capture(&item, || {
                        !stop.load(Ordering::Acquire)
                            && !closed.load(Ordering::Acquire)
                            && local_desktop()
                    })
                })
            })
            .map_err(|_| Error::new(E_FAIL, "Could not start the local encoder worker"))?;
        Ok(Self { cancel, thread })
    }

    pub(crate) fn is_finished(&self) -> bool {
        self.thread.is_finished()
    }

    pub(crate) fn cancel(&self) {
        self.cancel.store(true, Ordering::Release);
    }

    pub(crate) fn join(self) -> Result<Summary> {
        self.thread
            .join()
            .unwrap_or_else(|_| Err(Error::new(E_FAIL, "The local encoder stopped")))
    }
}

pub(crate) struct Summary {
    pub(crate) size: Size,
    pub(crate) frames: u32,
    pub(crate) bytes: u64,
    idr: bool,
}

fn run_capture(item: &GraphicsCaptureItem, authorized: impl Fn() -> bool) -> Result<Summary> {
    if !authorized() {
        return Err(Error::from_hresult(E_ABORT));
    }
    let mut stream = Stream::new(RawStream::prepare_window(item, None, &authorized)?)?;
    let expires = Instant::now() + RUN_TIME;
    while Instant::now() < expires {
        stream.poll(&authorized, &mut |_, _| Ok(()))?;
        thread::sleep(Duration::from_millis(10));
    }
    let Stream {
        mut raw, encoder, ..
    } = stream;
    // Close the capture before flushing already accepted encoder input.
    raw.stop()?;
    drop(raw);
    if !authorized() {
        return Err(Error::from_hresult(E_ABORT));
    }
    encoder.finish(&mut |_, _| Ok(()))
}

enum Source {
    Single {
        pending: Option<Frame>,
        capture: Capture,
    },
    Displays(Box<screens::Stream>),
}

pub(crate) struct Stream {
    raw: RawStream,
    encoder: Encoder,
    layout: LayoutGate,
}

pub(crate) struct RawStream {
    source: Source,
    pub(crate) size: Size,
    clock: FrameClock,
    nv12: Vec<u8>,
}

impl Stream {
    pub(crate) fn begin(&mut self, active: &impl Fn() -> bool) -> Result<()> {
        self.raw.begin(active)
    }

    pub(crate) fn stop(&mut self) -> Result<()> {
        self.raw.stop()
    }

    pub(crate) fn new(raw: RawStream) -> Result<Self> {
        let encoder = Encoder::new(raw.size)?;
        Ok(Self {
            raw,
            encoder,
            layout: LayoutGate::default(),
        })
    }

    pub(crate) fn is_open(&self) -> bool {
        self.raw.is_open()
    }

    pub(crate) fn closed_latches(&self) -> Vec<Arc<AtomicBool>> {
        self.raw.closed_latches()
    }

    pub(crate) fn refresh_layout(&mut self, active: &impl Fn() -> bool) -> Result<i64> {
        self.raw.refresh_layout(active)
    }

    pub(crate) fn poll(
        &mut self,
        active: &impl Fn() -> bool,
        output: &mut impl FnMut(&[u8], Option<i64>) -> Result<()>,
    ) -> Result<()> {
        let Some((_, presentation)) = self.raw.poll(active)? else {
            return Ok(());
        };
        if self.layout.switch(self.raw.layout_cutoff()) {
            self.request_keyframe()?;
        }
        let clock = &self.raw.clock;
        let layout = &mut self.layout;
        self.encoder
            .submit(self.raw.pixels(), presentation, &mut |bytes, time| {
                let captured_at = time.and_then(|pts| clock.captured_at(pts));
                if !layout.admits(captured_at, bytes) {
                    return Ok(());
                }
                output(bytes, captured_at)
            })
    }

    pub(crate) fn request_keyframe(&self) -> Result<()> {
        self.encoder.request_keyframe()
    }

    pub(crate) fn complete_idr(&self, sample: &mut Vec<u8>) -> Result<()> {
        complete_idr(sample, &self.encoder.sequence_header().unwrap_or_default())
    }
}

impl RawStream {
    pub(crate) fn stop(&mut self) -> Result<()> {
        match &mut self.source {
            Source::Single { pending, capture } => {
                *pending = None;
                capture.close()
            }
            Source::Displays(stream) => stream.stop(),
        }
    }

    pub(crate) fn prepare_window(
        item: &GraphicsCaptureItem,
        live_size: Option<Size>,
        active: &impl Fn() -> bool,
    ) -> Result<Self> {
        if !active() {
            return Err(Error::from_hresult(E_ABORT));
        }
        let capture = match live_size {
            Some(size) if item_size(item)? == size => Capture::prepare_without_cursor(item)?,
            Some(_) => return Err(Error::from_hresult(E_ABORT)),
            None => Capture::start(item)?,
        };
        if live_size.is_some_and(|size| size != capture.size) {
            return Err(Error::from_hresult(E_ABORT));
        }
        let size = capture
            .size
            .encoder_size()
            .ok_or_else(|| Error::from_hresult(E_INVALIDARG))?;
        Ok(Self::new(
            Source::Single {
                pending: None,
                capture,
            },
            size,
        ))
    }

    pub(crate) fn begin(&mut self, active: &impl Fn() -> bool) -> Result<()> {
        if !active() {
            return Err(Error::from_hresult(E_ABORT));
        }
        match &mut self.source {
            Source::Single { capture, .. } => capture.begin(),
            Source::Displays(stream) => stream.begin(active),
        }
    }

    pub(crate) fn prepare_displays(
        scope: Arc<screens::Scope>,
        active: &impl Fn() -> bool,
    ) -> Result<Self> {
        let size = Self::display_size()?;
        let source = screens::Stream::prepare(scope, true, active)?;
        Ok(Self::new(Source::Displays(Box::new(source)), size))
    }

    fn display_size() -> Result<Size> {
        canvas::SIZE
            .encoder_size()
            .ok_or_else(|| Error::from_hresult(E_INVALIDARG))
    }

    fn new(source: Source, size: Size) -> Self {
        Self {
            source,
            size,
            clock: FrameClock::default(),
            nv12: vec![0; size.nv12_len()],
        }
    }

    pub(crate) fn is_open(&self) -> bool {
        match &self.source {
            Source::Single { .. } => true,
            Source::Displays(stream) => stream.is_open(),
        }
    }

    pub(crate) fn closed_latches(&self) -> Vec<Arc<AtomicBool>> {
        match &self.source {
            Source::Single { .. } => Vec::new(),
            Source::Displays(stream) => stream.closed_latches(),
        }
    }

    pub(crate) fn refresh_layout(&mut self, active: &impl Fn() -> bool) -> Result<i64> {
        if let Source::Displays(stream) = &mut self.source {
            stream.refresh_layout(active)?;
        }
        Ok(self.layout_cutoff())
    }

    fn layout_cutoff(&self) -> i64 {
        match &self.source {
            Source::Single { .. } => 0,
            Source::Displays(stream) => stream.not_before(),
        }
    }

    pub(crate) fn pixels(&self) -> &[u8] {
        &self.nv12
    }

    pub(crate) fn poll(&mut self, active: &impl Fn() -> bool) -> Result<Option<(i64, i64)>> {
        if !active() {
            return Err(Error::from_hresult(E_ABORT));
        }
        let size = self.size;
        let capture_time = match &mut self.source {
            Source::Single { pending, capture } => {
                let mut captured_at = None;
                if let Some(frame) = pending {
                    if let Some(converted) = capture.read(|rows| {
                        bgra_to_nv12(capture.size, size, &mut self.nv12, |y| rows.get(y))
                    })? {
                        if !converted {
                            return Err(Error::new(E_FAIL, "Invalid source pixels"));
                        }
                        captured_at = Some(frame.time);
                        *pending = None;
                    }
                } else if let Some(frame) = capture.latest()? {
                    if self.clock.allows(frame.time, qpc_as_timespan()?) {
                        capture.copy(&frame);
                        *pending = Some(frame);
                    }
                }
                captured_at
            }
            Source::Displays(stream) => {
                let captured_at = stream.poll(active, self.clock.next_capture_at())?;
                let now = qpc_as_timespan()?;
                let captured_at = captured_at.filter(|stamp| self.clock.allows(*stamp, now));
                if captured_at.is_some() && !composite_nv12(stream.pixels(), size, &mut self.nv12) {
                    return Err(Error::new(E_FAIL, "Invalid composite pixels"));
                }
                captured_at
            }
        };
        let Some(captured_at) = capture_time else {
            return Ok(None);
        };
        if !active() || !self.is_open() {
            return Err(Error::from_hresult(E_ABORT));
        }
        Ok(self
            .clock
            .accept(captured_at, qpc_as_timespan()?)
            .map(|pts| (captured_at, pts)))
    }
}

fn composite_nv12(pixels: &[u8], size: Size, output: &mut [u8]) -> bool {
    let stride = canvas::WIDTH * 4;
    bgra_to_nv12(canvas::SIZE, size, output, |y| {
        pixels.get(y * stride..(y + 1) * stride)
    })
}

pub(crate) fn item_size(item: &GraphicsCaptureItem) -> Result<Size> {
    let size = item.Size()?;
    Ok(Size {
        width: usize::try_from(size.Width).map_err(|_| Error::from_hresult(E_INVALIDARG))?,
        height: usize::try_from(size.Height).map_err(|_| Error::from_hresult(E_INVALIDARG))?,
    })
}

struct Encoder {
    mft: IMFTransform,
    input: MFT_INPUT_STREAM_INFO,
    output: MFT_OUTPUT_STREAM_INFO,
    summary: Summary,
}

impl Encoder {
    fn new(size: Size) -> Result<Self> {
        let destination = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: MFVideoFormat_H264,
        };
        let source = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: MFVideoFormat_NV12,
        };
        let mut devices = null_mut();
        let mut count = 0;
        unsafe {
            MFTEnumEx(
                MFT_CATEGORY_VIDEO_ENCODER,
                MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
                Some(&source),
                Some(&destination),
                &mut devices,
                &mut count,
            )?;
        }
        if devices.is_null() {
            return Err(Error::new(
                E_FAIL,
                "No synchronous H.264 encoder is available",
            ));
        }
        let devices = unsafe {
            let entries = std::slice::from_raw_parts_mut(devices, count as usize);
            let list = entries
                .iter_mut()
                .filter_map(Option::take)
                .collect::<Vec<_>>();
            CoTaskMemFree(Some(devices.cast()));
            list
        };
        for device in devices {
            let configured = unsafe { device.ActivateObject::<IMFTransform>() }
                .and_then(|mft| Self::configure(mft, size));
            if configured.is_ok() {
                return configured;
            }
            let _ = unsafe { device.ShutdownObject() };
        }
        Err(Error::new(
            E_FAIL,
            "No synchronous H.264 encoder accepted the preview video format",
        ))
    }

    fn configure(mft: IMFTransform, size: Size) -> Result<Self> {
        let output_type = video_type(MFVideoFormat_H264, size)?;
        let input_type = video_type(MFVideoFormat_NV12, size)?;
        let (input, output) = unsafe {
            output_type.SetUINT32(&MF_MT_AVG_BITRATE, 1_500_000)?;
            output_type.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base.0 as u32)?;
            let _ = mft
                .GetAttributes()
                .and_then(|attributes| attributes.SetUINT32(&MF_LOW_LATENCY, 1));
            mft.SetOutputType(0, &output_type, 0)?;
            mft.SetInputType(0, &input_type, 0)?;
            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
            let mut input = MFT_INPUT_STREAM_INFO::default();
            mft.GetInputStreamInfo(0, &mut input)?;
            (input, mft.GetOutputStreamInfo(0)?)
        };
        Ok(Self {
            mft,
            input,
            output,
            summary: Summary {
                size,
                frames: 0,
                bytes: 0,
                idr: false,
            },
        })
    }

    fn sequence_header(&self) -> Result<Vec<u8>> {
        unsafe {
            let format = self.mft.GetOutputCurrentType(0)?;
            let length = format.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER)?;
            if !(1..=65_536).contains(&length) {
                return Err(Error::new(E_FAIL, "Invalid H.264 sequence header size"));
            }
            let mut header = vec![0; length as usize];
            format.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut header, None)?;
            Ok(header)
        }
    }

    fn request_keyframe(&self) -> Result<()> {
        let codec: ICodecAPI = self.mft.cast()?;
        unsafe { codec.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &VARIANT::from(1u32)) }
    }

    fn submit(
        &mut self,
        nv12: &[u8],
        time: i64,
        output: &mut impl FnMut(&[u8], Option<i64>) -> Result<()>,
    ) -> Result<()> {
        let len = nv12.len() as u32;
        unsafe {
            let buffer = MFCreateAlignedMemoryBuffer(
                len.max(self.input.cbSize),
                self.input.cbAlignment.saturating_sub(1),
            )?;
            let mut writable = null_mut();
            buffer.Lock(&mut writable, None, None)?;
            if writable.is_null() {
                buffer.Unlock()?;
                return Err(Error::from_hresult(E_FAIL));
            }
            ptr::copy_nonoverlapping(nv12.as_ptr(), writable, nv12.len());
            buffer.Unlock()?;
            buffer.SetCurrentLength(len)?;
            let sample = MFCreateSample()?;
            sample.AddBuffer(&buffer)?;
            sample.SetSampleTime(time)?;
            sample.SetSampleDuration(FRAME_INTERVAL)?;
            self.mft.ProcessInput(0, &sample, 0)?;
        }
        self.collect(output)
    }

    fn collect(
        &mut self,
        consume: &mut impl FnMut(&[u8], Option<i64>) -> Result<()>,
    ) -> Result<()> {
        for _ in 0..32 {
            let sample = if self.output.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 == 0 {
                if self.output.cbSize > MAX_ENCODED_SAMPLE {
                    return Err(Error::new(
                        E_FAIL,
                        "H.264 output buffer exceeds the preview limit",
                    ));
                }
                let size = self.output.cbSize.max(65_536);
                let buffer = unsafe {
                    MFCreateAlignedMemoryBuffer(size, self.output.cbAlignment.saturating_sub(1))?
                };
                let sample = unsafe { MFCreateSample()? };
                unsafe { sample.AddBuffer(&buffer)? };
                Some(sample)
            } else {
                None
            };
            let mut output = [MFT_OUTPUT_DATA_BUFFER {
                pSample: ManuallyDrop::new(sample),
                ..Default::default()
            }];
            let result = unsafe { self.mft.ProcessOutput(0, &mut output, &mut 0) };
            let [output] = output;
            let sample = ManuallyDrop::into_inner(output.pSample);
            drop(ManuallyDrop::into_inner(output.pEvents));
            match result {
                Err(error) if error.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(()),
                Err(error) => return Err(error),
                Ok(()) => {}
            }
            if let Some(sample) = sample {
                self.account(&sample, consume)?;
            }
        }
        Err(Error::new(E_FAIL, "H.264 output did not drain"))
    }

    fn account(
        &mut self,
        sample: &IMFSample,
        consume: &mut impl FnMut(&[u8], Option<i64>) -> Result<()>,
    ) -> Result<()> {
        let buffer = unsafe { sample.ConvertToContiguousBuffer()? };
        let mut data = null_mut();
        let mut length = 0;
        unsafe {
            buffer.Lock(&mut data, None, Some(&mut length))?;
            if data.is_null() || length > MAX_ENCODED_SAMPLE {
                buffer.Unlock()?;
                return Err(Error::new(E_FAIL, "Invalid encoded buffer"));
            }
            let bytes = std::slice::from_raw_parts(data, length as usize);
            self.summary.idr |= contains_idr(bytes);
            self.summary.frames += u32::from(length > 0);
            self.summary.bytes += u64::from(length);
            let consumed = if bytes.is_empty() {
                Ok(())
            } else {
                consume(bytes, sample.GetSampleTime().ok())
            };
            buffer.Unlock()?;
            consumed
        }
    }

    fn finish(
        mut self,
        output: &mut impl FnMut(&[u8], Option<i64>) -> Result<()>,
    ) -> Result<Summary> {
        unsafe {
            self.mft
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0)?;
            self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0)?;
        }
        self.collect(output)?;
        if self.summary.frames == 0 || !self.summary.idr {
            return Err(Error::new(E_FAIL, "No H.264 IDR sample arrived"));
        }
        Ok(self.summary)
    }
}

fn video_type(subtype: GUID, size: Size) -> Result<IMFMediaType> {
    unsafe {
        let media_type = MFCreateMediaType()?;
        media_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        media_type.SetGUID(&MF_MT_SUBTYPE, &subtype)?;
        media_type.SetUINT64(
            &MF_MT_FRAME_SIZE,
            ((size.width as u64) << 32) | size.height as u64,
        )?;
        media_type.SetUINT64(&MF_MT_FRAME_RATE, (10 << 32) | 1)?;
        media_type.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1 << 32) | 1)?;
        media_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        media_type.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT601.0 as u32)?;
        media_type.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32)?;
        if subtype == MFVideoFormat_NV12 {
            media_type.SetUINT32(&MF_MT_DEFAULT_STRIDE, size.width as u32)?;
        }
        Ok(media_type)
    }
}

pub(crate) fn with_media_foundation<T>(work: impl FnOnce() -> Result<T>) -> Result<T> {
    with_capture_apartment(|| unsafe {
        MFStartup(MF_VERSION, MFSTARTUP_FULL)?;
        let result = work();
        let _ = MFShutdown();
        result
    })
}

pub(crate) fn with_capture_apartment<T>(work: impl FnOnce() -> Result<T>) -> Result<T> {
    unsafe {
        RoInitialize(RO_INIT_MULTITHREADED)?;
        let result = work();
        RoUninitialize();
        result
    }
}

pub(crate) fn self_test() -> Result<()> {
    with_media_foundation(|| {
        synthetic(
            Size {
                width: 320,
                height: 240,
            },
            |_, _| Ok(()),
        )
        .map(drop)
    })
}

pub(crate) fn synthetic_annex_b(size: Size) -> Result<Vec<(Vec<u8>, i64)>> {
    let mut frames = Vec::new();
    let header = synthetic(size, |bytes, time| {
        let offset = frames.len() as i64 * FRAME_INTERVAL;
        if time != Some(offset) {
            return Err(Error::new(E_FAIL, "Unexpected synthetic encoder timestamp"));
        }
        frames.push((bytes.to_vec(), offset));
        Ok(())
    })?;
    let (first, _) = frames
        .first_mut()
        .ok_or_else(|| Error::from_hresult(E_FAIL))?;
    complete_idr(first, header.as_deref().unwrap_or_default())?;
    if !contains_idr(first) || baseline_profile(first).is_none() {
        return Err(Error::new(
            E_FAIL,
            "The first H.264 sample must carry a baseline IDR",
        ));
    }
    Ok(frames)
}

pub(crate) fn synthetic_composite() -> Result<Vec<(Vec<u8>, i64)>> {
    let sizes = [
        Size {
            width: 16,
            height: 9,
        },
        Size {
            width: 9,
            height: 16,
        },
    ];
    let colors = [[0, 0, 240, 255], [240, 0, 0, 255]];
    let size = canvas::SIZE
        .encoder_size()
        .ok_or_else(|| Error::from_hresult(E_FAIL))?;
    let mut encoder = Encoder::new(size)?;
    let mut pixels = vec![0; canvas::SIZE.width * canvas::SIZE.height * 4];
    let mut nv12 = vec![0; size.nv12_len()];
    let mut frames = Vec::new();
    let mut remember = |bytes: &[u8], time: Option<i64>| {
        let offset = frames.len() as i64 * FRAME_INTERVAL;
        if time != Some(offset) {
            return Err(Error::new(E_FAIL, "Unexpected composite encoder timestamp"));
        }
        frames.push((bytes.to_vec(), offset));
        Ok(())
    };
    for primary in 0..2 {
        pixels.fill(0);
        let tiles = canvas::layout(&sizes, primary).ok_or_else(|| Error::from_hresult(E_FAIL))?;
        for ((tile, source), color) in tiles.into_iter().zip(sizes).zip(colors) {
            let row = color.repeat(source.width);
            if !canvas::paint_tile(&mut pixels, tile, source, |_| Some(&row)) {
                return Err(Error::new(E_FAIL, "Invalid synthetic display tile"));
            }
        }
        if !composite_nv12(&pixels, size, &mut nv12) {
            return Err(Error::new(E_FAIL, "Invalid synthetic composite"));
        }
        if primary > 0 {
            encoder.request_keyframe()?;
        }
        for frame in 0..4 {
            encoder.submit(
                &nv12,
                (primary as i64 * 4 + frame) * FRAME_INTERVAL,
                &mut remember,
            )?;
        }
    }
    let header = encoder.sequence_header().unwrap_or_default();
    let summary = encoder.finish(&mut remember)?;
    if summary.frames != 8 || ![0, 4].iter().all(|&index| contains_idr(&frames[index].0)) {
        return Err(Error::new(
            E_FAIL,
            "Both synthetic layouts must start with an IDR",
        ));
    }
    for (sample, _) in &mut frames {
        if contains_idr(sample) {
            complete_idr(sample, &header)?;
        }
    }
    Ok(frames)
}

fn synthetic(
    size: Size,
    mut consume: impl FnMut(&[u8], Option<i64>) -> Result<()>,
) -> Result<Option<Vec<u8>>> {
    let mut encoder = Encoder::new(size)?;
    let mut nv12 = vec![128; size.nv12_len()];
    for frame in 0..8 {
        nv12[..size.width * size.height].fill(24 + 16 * frame as u8);
        encoder.submit(&nv12, frame * FRAME_INTERVAL, &mut consume)?;
    }
    let header = encoder.sequence_header().ok();
    let result = encoder.finish(&mut consume)?;
    if result.frames != 8 {
        return Err(Error::new(E_FAIL, "Expected eight synthetic H.264 frames"));
    }
    Ok(header)
}

fn complete_idr(sample: &mut Vec<u8>, header: &[u8]) -> Result<()> {
    let kind = |nalu: &[u8]| nalu[0] & 31;
    let sps = nal_units(sample).find(|nalu| kind(nalu) == 7);
    let pps = nal_units(sample).find(|nalu| kind(nalu) == 8);
    if sps.is_some() && pps.is_some() {
        return Ok(());
    }
    let mut complete = Vec::new();
    for (existing, tag) in [(sps, 7), (pps, 8)] {
        let parameter = existing
            .or_else(|| nal_units(header).find(|nalu| kind(nalu) == tag))
            .ok_or_else(|| Error::new(E_FAIL, "The H.264 IDR is missing a parameter set"))?;
        complete.extend([0, 0, 0, 1]);
        complete.extend_from_slice(parameter);
    }
    for unit in nal_units(sample).filter(|unit| !matches!(kind(unit), 7 | 8)) {
        complete.extend([0, 0, 0, 1]);
        complete.extend_from_slice(unit);
    }
    *sample = complete;
    Ok(())
}
