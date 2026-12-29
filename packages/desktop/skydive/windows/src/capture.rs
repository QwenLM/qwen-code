use crate::{live_finish::record_capture_close, picture_window::BoundWindow, video::Size};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use windows::{
    core::{factory, Error, Interface, Result},
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::{
            Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
            GraphicsCaptureSession,
        },
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Foundation::{E_ABORT, E_FAIL, E_INVALIDARG, E_POINTER, HANDLE, HWND},
        Graphics::{
            Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0},
            Direct3D11::*,
            Dxgi::{
                Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC},
                IDXGIDevice, DXGI_ERROR_WAS_STILL_DRAWING,
            },
        },
        System::{
            Performance::{QueryPerformanceCounter, QueryPerformanceFrequency},
            StationsAndDesktops::{
                CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
                DESKTOP_READOBJECTS, UOI_NAME,
            },
            WinRT::{
                Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
                Graphics::Capture::IGraphicsCaptureItemInterop,
            },
        },
        UI::WindowsAndMessaging::{
            GetWindowDisplayAffinity, IsWindowVisible, ShowWindow, SW_HIDE, WDA_EXCLUDEFROMCAPTURE,
        },
    },
};

// A preview process owns all its WGC sources, including those on worker threads.
static CAPTURE_CLOSE_FAILED: AtomicBool = AtomicBool::new(false);

pub(crate) fn cleanup_failed() -> bool {
    CAPTURE_CLOSE_FAILED.load(Ordering::Acquire)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LiveInkSurface {
    Hidden,
    Registered(usize),
    Revoked,
}

pub(crate) struct CaptureExclusion {
    panel: usize,
    ink: Mutex<LiveInkSurface>,
}

impl CaptureExclusion {
    pub(crate) fn new(panel: HWND) -> Self {
        Self {
            panel: panel.0 as usize,
            ink: Mutex::new(LiveInkSurface::Hidden),
        }
    }

    pub(crate) fn is_current(&self) -> bool {
        let Ok(mut ink) = self.ink.lock() else {
            return false;
        };
        let valid = match *ink {
            LiveInkSurface::Hidden => true,
            LiveInkSurface::Registered(hwnd) => has_capture_exclusion(HWND(hwnd as *mut _)),
            LiveInkSurface::Revoked => return false,
        } && has_capture_exclusion(HWND(self.panel as *mut _));
        if !valid {
            *ink = LiveInkSurface::Revoked;
        }
        valid
    }

    pub(crate) fn register_ink(self: &Arc<Self>, hwnd: HWND) -> Option<InkCaptureRegistration> {
        let mut ink = self.ink.lock().ok()?;
        if *ink != LiveInkSurface::Hidden
            || unsafe { IsWindowVisible(hwnd) }.as_bool()
            || !has_capture_exclusion(hwnd)
        {
            return None;
        }
        *ink = LiveInkSurface::Registered(hwnd.0 as usize);
        Some(InkCaptureRegistration {
            gate: Arc::clone(self),
            hwnd,
        })
    }

    fn unregister_hidden_ink(&self, hwnd: HWND) {
        let Ok(mut ink) = self.ink.lock() else {
            return;
        };
        if *ink == LiveInkSurface::Registered(hwnd.0 as usize) {
            *ink = if !unsafe { IsWindowVisible(hwnd) }.as_bool() && has_capture_exclusion(hwnd) {
                LiveInkSurface::Hidden
            } else {
                LiveInkSurface::Revoked
            };
        }
    }

    pub(crate) fn failed(&self) -> bool {
        self.ink
            .lock()
            .map_or(true, |ink| *ink == LiveInkSurface::Revoked)
    }
}

pub(crate) struct InkCaptureRegistration {
    gate: Arc<CaptureExclusion>,
    hwnd: HWND,
}

impl InkCaptureRegistration {
    pub(crate) fn is_current(&self) -> bool {
        self.gate.is_current()
    }
}

impl Drop for InkCaptureRegistration {
    fn drop(&mut self) {
        let _ = unsafe { ShowWindow(self.hwnd, SW_HIDE) };
        self.gate.unregister_hidden_ink(self.hwnd);
    }
}

pub(crate) fn has_capture_exclusion(hwnd: HWND) -> bool {
    let mut affinity = 0;
    unsafe { GetWindowDisplayAffinity(hwnd, &mut affinity) }.is_ok()
        && affinity == WDA_EXCLUDEFROMCAPTURE.0
}

pub(crate) struct Selection {
    item: GraphicsCaptureItem,
    binding: Option<BoundWindow>,
    pub(crate) closed: Arc<AtomicBool>,
    event: i64,
}

impl Selection {
    pub(crate) fn new(item: GraphicsCaptureItem) -> Result<Self> {
        Self::from_item(item, None)
    }

    pub(crate) unsafe fn for_window(binding: BoundWindow) -> Result<(BoundWindow, Self)> {
        let factory = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        let item = factory.CreateForWindow(binding.window().hwnd)?;
        let binding = binding.new_capture_instance();
        Ok((binding, Self::from_item(item, Some(binding))?))
    }

    fn from_item(item: GraphicsCaptureItem, binding: Option<BoundWindow>) -> Result<Self> {
        let closed = Arc::new(AtomicBool::new(false));
        let signal = Arc::clone(&closed);
        let event = item.Closed(&TypedEventHandler::new(move |_, _| {
            signal.store(true, Ordering::Release);
            Ok(())
        }))?;
        Ok(Self {
            item,
            binding,
            closed,
            event,
        })
    }

    pub(crate) fn item(&self) -> &GraphicsCaptureItem {
        &self.item
    }

    pub(crate) fn matches_window(&self, binding: BoundWindow) -> bool {
        self.binding == Some(binding)
    }

    pub(crate) fn is_pinned(&self) -> bool {
        self.binding.is_some()
    }
}

impl Drop for Selection {
    fn drop(&mut self) {
        let _ = self.item.RemoveClosed(self.event);
    }
}

pub(crate) struct OneShot {
    queued: Option<Frame>,
    capture: Capture,
    expires: Instant,
}

pub(crate) struct Capture {
    session: Option<GraphicsCaptureSession>,
    pool: Direct3D11CaptureFramePool,
    pool_closed: bool,
    context: ID3D11DeviceContext,
    readback: ID3D11Texture2D,
    pub(crate) size: Size,
    not_before: i64,
}

pub(crate) struct Frame {
    native: Direct3D11CaptureFrame,
    texture: ID3D11Texture2D,
    pub(crate) time: i64,
}

pub(crate) struct Rows<'a> {
    capture: &'a Capture,
    base: *const u8,
    stride: usize,
}

impl Rows<'_> {
    pub(crate) fn get(&self, y: usize) -> Option<&[u8]> {
        if y >= self.capture.size.height {
            return None;
        }
        let width = self.capture.size.width * 4;
        let offset = y * self.stride;
        Some(unsafe { std::slice::from_raw_parts(self.base.add(offset), width) })
    }
}

impl Drop for Rows<'_> {
    fn drop(&mut self) {
        unsafe { self.capture.context.Unmap(&self.capture.readback, 0) };
    }
}

impl Drop for Frame {
    fn drop(&mut self) {
        let _ = self.native.Close();
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

impl OneShot {
    pub(crate) fn start(item: &GraphicsCaptureItem) -> Result<Self> {
        Ok(Self::with_capture(Capture::start(item)?))
    }

    pub(crate) fn start_picture(item: &GraphicsCaptureItem) -> Result<Self> {
        Capture::start_without_cursor(item).map(Self::with_capture)
    }

    fn with_capture(capture: Capture) -> Self {
        Self {
            queued: None,
            capture,
            expires: Instant::now() + Duration::from_millis(1500),
        }
    }

    pub(crate) fn poll(&mut self) -> Result<Option<(i32, i32)>> {
        self.poll_rows(|size, rows| {
            if (0..size.height).any(|y| rows.get(y).unwrap().iter().any(|byte| *byte != 0)) {
                Ok((size.width as i32, size.height as i32))
            } else {
                Err(Error::new(E_FAIL, "Capture returned empty pixel data"))
            }
        })
    }

    pub(crate) fn poll_rows<T>(
        &mut self,
        read: impl FnOnce(Size, &Rows<'_>) -> Result<T>,
    ) -> Result<Option<T>> {
        if Instant::now() >= self.expires {
            return Err(Error::new(
                E_FAIL,
                "No readable frame arrived within 1.5 seconds",
            ));
        }
        if self.queued.is_some() {
            let result = self
                .capture
                .read(|rows| read(self.capture.size, rows))?
                .transpose();
            if !matches!(&result, Ok(None)) {
                self.queued = None;
                self.capture.close()?;
            }
            return result;
        }
        if let Some(frame) = self.capture.latest()? {
            self.capture.copy(&frame);
            self.queued = Some(frame);
            self.capture.stop()?;
        }
        Ok(None)
    }
}

impl Capture {
    pub(crate) fn start(item: &GraphicsCaptureItem) -> Result<Self> {
        let (device, context) = d3d_device()?;
        let mut capture = Self::prepare(item, &device, &context)?;
        capture.begin()?;
        Ok(capture)
    }

    pub(crate) fn start_without_cursor(item: &GraphicsCaptureItem) -> Result<Self> {
        let mut capture = Self::prepare_without_cursor(item)?;
        capture.begin()?;
        Ok(capture)
    }

    pub(crate) fn prepare_without_cursor(item: &GraphicsCaptureItem) -> Result<Self> {
        let (device, context) = d3d_device()?;
        let capture = Self::prepare(item, &device, &context)?;
        capture.disable_cursor()?;
        Ok(capture)
    }

    pub(crate) fn disable_cursor(&self) -> Result<()> {
        self.session
            .as_ref()
            .ok_or_else(|| Error::from_hresult(E_FAIL))?
            .SetIsCursorCaptureEnabled(false)
    }

    pub(crate) fn prepare(
        item: &GraphicsCaptureItem,
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
    ) -> Result<Self> {
        if cleanup_failed() {
            return Err(Error::from_hresult(E_ABORT));
        }
        let input = item.Size()?;
        if !(1..=8192).contains(&input.Width)
            || !(1..=8192).contains(&input.Height)
            || input.Width * input.Height > 32 * 1024 * 1024
        {
            return Err(Error::new(
                E_INVALIDARG,
                "Capture source size is out of range",
            ));
        }
        let mut readback = None;
        let desc = D3D11_TEXTURE2D_DESC {
            Width: input.Width as u32,
            Height: input.Height as u32,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            ..Default::default()
        };
        unsafe { device.CreateTexture2D(&desc, None, Some(&mut readback))? };
        let readback = readback.ok_or_else(|| Error::from_hresult(E_FAIL))?;
        let dxgi: IDXGIDevice = device.cast()?;
        let direct3d: IDirect3DDevice =
            unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? }.cast()?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &direct3d,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            2,
            input,
        )?;
        let session = match pool.CreateCaptureSession(item) {
            Ok(session) => session,
            Err(error) => {
                let _ = record_capture_close(&CAPTURE_CLOSE_FAILED, pool.Close());
                return Err(error);
            }
        };
        Ok(Self {
            session: Some(session),
            pool,
            pool_closed: false,
            context: context.clone(),
            readback,
            size: Size {
                width: input.Width as usize,
                height: input.Height as usize,
            },
            not_before: 0,
        })
    }

    pub(crate) fn begin(&mut self) -> Result<()> {
        if cleanup_failed() {
            return Err(Error::from_hresult(E_ABORT));
        }
        self.not_before = qpc_as_timespan()?;
        // Retain the Windows capture indicator throughout the session.
        self.session
            .as_ref()
            .ok_or_else(|| Error::from_hresult(E_FAIL))?
            .StartCapture()
    }

    fn stop(&mut self) -> Result<()> {
        if let Some(session) = &self.session {
            record_capture_close(&CAPTURE_CLOSE_FAILED, session.Close())?;
            self.session = None;
        }
        Ok(())
    }

    pub(crate) fn close(&mut self) -> Result<()> {
        let stopped = self.stop();
        if self.pool_closed {
            return stopped;
        }
        let released = record_capture_close(&CAPTURE_CLOSE_FAILED, self.pool.Close());
        self.pool_closed = released.is_ok();
        stopped.and(released)
    }

    pub(crate) fn latest(&self) -> Result<Option<Frame>> {
        let mut latest = None;
        for _ in 0..2 {
            let native = match self.pool.TryGetNextFrame() {
                Ok(frame) => frame,
                // The WinRT wrapper reports a successful null frame as an empty error.
                Err(error)
                    if error.code() == Error::empty().code() || error.code() == E_POINTER =>
                {
                    break
                }
                Err(error) => return Err(error),
            };
            let time = native.SystemRelativeTime()?.Duration;
            if time < self.not_before {
                native.Close()?;
                continue;
            }
            let size = native.ContentSize()?;
            if size.Width as usize != self.size.width || size.Height as usize != self.size.height {
                native.Close()?;
                return Err(Error::new(E_FAIL, "Capture source size changed"));
            }
            let access: IDirect3DDxgiInterfaceAccess = native.Surface()?.cast()?;
            let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            unsafe { texture.GetDesc(&mut desc) };
            if desc.Width as usize != self.size.width
                || desc.Height as usize != self.size.height
                || desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
                || desc.SampleDesc.Count != 1
                || desc.MipLevels != 1
                || desc.ArraySize != 1
            {
                native.Close()?;
                return Err(Error::new(
                    E_FAIL,
                    "Unexpected capture texture shape or format",
                ));
            }
            let frame = Frame {
                native,
                texture,
                time,
            };
            if latest
                .as_ref()
                .is_none_or(|last: &Frame| frame.time > last.time)
            {
                latest = Some(frame);
            }
        }
        Ok(latest)
    }

    pub(crate) fn copy(&self, frame: &Frame) {
        unsafe {
            self.context.CopyResource(&self.readback, &frame.texture);
            self.context.Flush();
        }
    }

    pub(crate) fn read<T>(&self, consume: impl FnOnce(&Rows<'_>) -> T) -> Result<Option<T>> {
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        let map = unsafe {
            self.context.Map(
                &self.readback,
                0,
                D3D11_MAP_READ,
                D3D11_MAP_FLAG_DO_NOT_WAIT.0 as u32,
                Some(&mut mapped),
            )
        };
        if let Err(error) = map {
            return if error.code() == DXGI_ERROR_WAS_STILL_DRAWING {
                Ok(None)
            } else {
                Err(error)
            };
        }
        let stride = mapped.RowPitch as usize;
        let rows = Rows {
            capture: self,
            base: mapped.pData.cast(),
            stride,
        };
        if rows.base.is_null()
            || stride < self.size.width * 4
            || stride
                .checked_mul(self.size.height)
                .is_none_or(|length| length > isize::MAX as usize)
        {
            return Err(Error::new(E_FAIL, "Invalid mapped capture buffer"));
        }
        Ok(Some(consume(&rows)))
    }
}

pub(crate) fn qpc_as_timespan() -> Result<i64> {
    let (mut ticks, mut frequency) = (0i64, 0i64);
    unsafe {
        QueryPerformanceFrequency(&mut frequency)?;
        QueryPerformanceCounter(&mut ticks)?;
    }
    if frequency <= 0 || ticks < 0 {
        return Err(Error::from_hresult(E_FAIL));
    }
    i64::try_from(i128::from(ticks) * 10_000_000 / i128::from(frequency))
        .map_err(|_| Error::from_hresult(E_FAIL))
}

pub(crate) fn local_desktop() -> bool {
    unsafe {
        let Ok(desktop) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
        else {
            return false;
        };
        let mut name = [0u16; 32];
        let mut needed = 0;
        let read = GetUserObjectInformationW(
            HANDLE(desktop.0),
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            std::mem::size_of_val(&name) as u32,
            Some(&mut needed),
        );
        let _ = CloseDesktop(desktop);
        read.is_ok()
            && name[..8]
                .iter()
                .copied()
                .eq("Default".encode_utf16().chain([0]))
    }
}

pub(crate) fn d3d_device() -> Result<(ID3D11Device, ID3D11DeviceContext)> {
    let (mut device, mut context) = (None, None);
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            Default::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            Some(&[D3D_FEATURE_LEVEL_11_0]),
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
    }
    device
        .zip(context)
        .ok_or_else(|| Error::from_hresult(E_FAIL))
}
