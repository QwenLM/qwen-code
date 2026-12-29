use crate::{
    canvas::{self, CursorDisplay, LiveDisplayCursor, HEIGHT, MAX_DISPLAYS, WIDTH},
    capture::{d3d_device, local_desktop, qpc_as_timespan, Capture, Frame, Selection},
    geometry::Rect,
    video::Size,
};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::{
    core::{factory, w, Error, Result, BOOL, PCWSTR},
    Graphics::Capture::GraphicsCaptureItem,
    Win32::{
        Foundation::{
            COLORREF, E_ABORT, E_FAIL, E_INVALIDARG, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT,
            WPARAM,
        },
        Graphics::Gdi::*,
        System::WinRT::{
            Graphics::Capture::IGraphicsCaptureItemInterop, RoInitialize, RoUninitialize,
            RO_INIT_MULTITHREADED,
        },
        UI::WindowsAndMessaging::*,
    },
};

pub(crate) const REVIEW_CLASS: PCWSTR = w!("QwenSkydiveScreenReview");
static DISPLAY_GENERATION: AtomicU64 = AtomicU64::new(0);

pub(crate) fn invalidate() {
    DISPLAY_GENERATION.fetch_add(1, Ordering::AcqRel);
}

pub(crate) fn generation() -> u64 {
    DISPLAY_GENERATION.load(Ordering::Acquire)
}

#[derive(Clone, Eq, PartialEq)]
struct Monitor {
    handle: usize,
    device: Vec<u16>,
    bounds: Rect,
    orientation: u32,
}

impl Monitor {
    fn size(&self) -> Size {
        Size {
            width: self.bounds.width as usize,
            height: self.bounds.height as usize,
        }
    }
}

fn monitors() -> Result<Vec<Monitor>> {
    let mut monitors = Vec::new();
    unsafe {
        let output: *mut Vec<Monitor> = &mut monitors;
        let count = GetSystemMetrics(SM_CMONITORS);
        if !(1..=32).contains(&count)
            || !EnumDisplayMonitors(None, None, Some(monitor_info), LPARAM(output as isize))
                .as_bool()
            || monitors.len() != count as usize
        {
            return Err(Error::new(E_FAIL, "Display topology is unavailable"));
        }
    }
    monitors.sort_by_key(|monitor| monitor.handle);
    if monitors.iter().enumerate().any(|(index, monitor)| {
        monitors[..index].iter().any(|other| {
            monitor.handle == other.handle
                || monitor.device == other.device
                || monitor.bounds.intersection(other.bounds).is_some()
        })
    }) {
        return Err(Error::new(E_FAIL, "Display sources are ambiguous"));
    }
    Ok(monitors)
}

unsafe extern "system" fn monitor_info(
    handle: HMONITOR,
    _: HDC,
    _: *mut RECT,
    output: LPARAM,
) -> BOOL {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if handle.is_invalid() || !GetMonitorInfoW(handle, &mut info.monitorInfo).as_bool() {
        return false.into();
    }
    let rect = info.monitorInfo.rcMonitor;
    let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
    let Some(end) = info.szDevice.iter().position(|c| *c == 0) else {
        return false.into();
    };
    if end == 0 || !(1..=8192).contains(&width) || !(1..=8192).contains(&height) {
        return false.into();
    }
    let mut mode = DEVMODEW {
        dmSize: std::mem::size_of::<DEVMODEW>() as u16,
        ..Default::default()
    };
    if !EnumDisplaySettingsW(
        PCWSTR(info.szDevice.as_ptr()),
        ENUM_CURRENT_SETTINGS,
        &mut mode,
    )
    .as_bool()
        || !mode.dmFields.contains(DM_DISPLAYORIENTATION)
    {
        return false.into();
    }
    let monitors = &mut *(output.0 as *mut Vec<Monitor>);
    monitors.push(Monitor {
        handle: handle.0 as usize,
        device: info.szDevice[..end].to_vec(),
        bounds: Rect {
            x: rect.left,
            y: rect.top,
            width,
            height,
        },
        orientation: mode.Anonymous1.Anonymous2.dmDisplayOrientation.0,
    });
    true.into()
}

pub(crate) struct Scope {
    topology: Vec<Monitor>,
    approved: Vec<Monitor>,
    generation: u64,
    cursor: LiveDisplayCursor,
}

impl Scope {
    pub(crate) unsafe fn confirm(
        owner: HWND,
        main: HMONITOR,
        active: impl Fn() -> bool,
        live: bool,
    ) -> Result<Option<Self>> {
        let generation = DISPLAY_GENERATION.load(Ordering::Acquire);
        let topology = monitors()?;
        let Some(primary) = topology
            .iter()
            .find(|source| source.handle == main.0 as usize)
        else {
            return Err(Error::new(E_FAIL, "The pointer display is unavailable"));
        };
        let mut scope = Self {
            topology: topology.clone(),
            approved: Vec::new(),
            generation,
            cursor: LiveDisplayCursor::default(),
        };
        let others = topology
            .iter()
            .filter(|monitor| monitor.handle != primary.handle);
        for monitor in std::iter::once(primary).chain(others) {
            if !active() || !scope.is_current() {
                return Err(Error::from_hresult(E_ABORT));
            }
            let purpose = if live {
                "The next dialog shows the model destination and asks for confirmation before Live sends video."
            } else {
                "The still image is shown on this device. No model receives it."
            };
            let text = format!(
                "Approve the full contents of {}?\n\n{purpose}",
                describe(monitor)
            );
            let text: Vec<u16> = text.encode_utf16().chain([0]).collect();
            let choice = MessageBoxW(
                Some(owner),
                PCWSTR(text.as_ptr()),
                if live {
                    w!("Select Live screens")
                } else {
                    w!("Inspect screens")
                },
                MB_YESNOCANCEL | MB_DEFBUTTON2 | MB_ICONQUESTION,
            );
            match choice {
                IDYES => scope.approved.push(monitor.clone()),
                IDNO if monitor != primary => {}
                _ => return Ok(None),
            }
            if scope.approved.len() == MAX_DISPLAYS {
                break;
            }
        }
        if !active() || !scope.is_current() {
            return Err(Error::from_hresult(E_ABORT));
        }
        Ok(Some(scope))
    }

    pub(crate) fn describe(&self) -> String {
        self.approved
            .iter()
            .map(describe)
            .collect::<Vec<_>>()
            .join("\n")
    }

    pub(crate) fn cursor_index(&self) -> Option<usize> {
        self.cursor.index(|| {
            let mut cursor = POINT::default();
            if unsafe { GetCursorPos(&mut cursor) }.is_err() || !self.generation_matches() {
                return CursorDisplay::Unknown;
            }
            let handle = unsafe { MonitorFromPoint(cursor, MONITOR_DEFAULTTONULL) }.0 as usize;
            if let Some(index) = self
                .approved
                .iter()
                .position(|approved| approved.handle == handle)
            {
                CursorDisplay::Shared(index)
            } else if self.topology.iter().any(|monitor| monitor.handle == handle)
                && self.is_current()
            {
                CursorDisplay::Unshared
            } else {
                CursorDisplay::Unknown
            }
        })
    }

    pub(crate) fn pointer_left_scope(&self) -> bool {
        self.cursor.left_scope() && self.generation_matches()
    }

    pub(crate) fn is_current(&self) -> bool {
        self.is_authorized()
            && monitors().is_ok_and(|current| current == self.topology)
            && self.is_authorized()
    }

    pub(crate) fn is_authorized(&self) -> bool {
        self.generation_matches() && local_desktop()
    }

    pub(crate) fn generation_matches(&self) -> bool {
        self.generation == DISPLAY_GENERATION.load(Ordering::Acquire)
    }
}

fn describe(monitor: &Monitor) -> String {
    format!(
        "{} ({} × {}, desktop origin {}, {})",
        String::from_utf16_lossy(&monitor.device),
        monitor.bounds.width,
        monitor.bounds.height,
        monitor.bounds.x,
        monitor.bounds.y,
    )
}

pub(crate) struct Run {
    stop: Arc<AtomicBool>,
    worker: JoinHandle<Result<Snapshot>>,
}

impl Run {
    pub(crate) fn start(scope: Scope, active: impl Fn() -> bool + Send + 'static) -> Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let cancel = Arc::clone(&stop);
        let worker = thread::Builder::new()
            .name("skydive-screens".into())
            .spawn(move || {
                unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
                let result = capture_screens(scope, || active() && !cancel.load(Ordering::Acquire));
                unsafe { RoUninitialize() };
                result
            })
            .map_err(|_| Error::new(E_FAIL, "Could not start local display capture"))?;
        Ok(Self { stop, worker })
    }

    pub(crate) fn is_finished(&self) -> bool {
        self.worker.is_finished()
    }

    pub(crate) fn cancel(&self) {
        self.stop.store(true, Ordering::Release);
    }

    pub(crate) fn join(self) -> Result<Snapshot> {
        self.worker
            .join()
            .unwrap_or_else(|_| Err(Error::from_hresult(E_FAIL)))
    }
}

pub(crate) struct Snapshot {
    scope: Arc<Scope>,
    pixels: Vec<u8>,
}

struct Source {
    pending: Option<Frame>,
    capture: Capture,
    selection: Selection,
    tile: Rect,
    stamp: Option<i64>,
}

impl Source {
    fn poll(&mut self, pixels: &mut [u8], not_before: i64) -> Result<()> {
        if self
            .pending
            .as_ref()
            .is_some_and(|frame| frame.time < not_before)
        {
            self.pending = None;
        }
        if let Some(frame) = &self.pending {
            if let Some(painted) = self.capture.read(|rows| {
                canvas::paint_tile(pixels, self.tile, self.capture.size, |y| rows.get(y))
            })? {
                self.stamp = painted.then_some(frame.time);
                self.pending = None;
            }
        } else if let Some(frame) = self.capture.latest()?.filter(|frame| {
            frame.time >= not_before && self.stamp.is_none_or(|stamp| frame.time > stamp)
        }) {
            self.capture.copy(&frame);
            self.pending = Some(frame);
        }
        Ok(())
    }
}

pub(crate) struct Stream {
    scope: Arc<Scope>,
    sources: Vec<Source>,
    pixels: Vec<u8>,
    primary: Option<canvas::Primary>,
    not_before: i64,
    next_topology_check: Instant,
}

impl Stream {
    pub(crate) fn start(scope: Arc<Scope>, live: bool, active: &impl Fn() -> bool) -> Result<Self> {
        let mut stream = Self::prepare(scope, live, active)?;
        stream.begin(active)?;
        Ok(stream)
    }

    pub(crate) fn prepare(
        scope: Arc<Scope>,
        live: bool,
        active: &impl Fn() -> bool,
    ) -> Result<Self> {
        let sizes: Vec<_> = scope.approved.iter().map(Monitor::size).collect();
        let tiles = canvas::layout(&sizes, 0).ok_or_else(|| Error::from_hresult(E_INVALIDARG))?;
        if sizes.iter().map(|s| s.width * s.height).sum::<usize>() > 32 * 1024 * 1024 {
            return Err(Error::new(
                E_INVALIDARG,
                "Selected screens exceed the local pixel budget",
            ));
        }
        if !active() || !scope.is_current() {
            return Err(Error::from_hresult(E_ABORT));
        }

        let (device, context) = d3d_device()?;
        let factory = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        let mut sources = Vec::new();
        for ((monitor, size), tile) in scope.approved.iter().zip(sizes).zip(tiles) {
            if !active() || !scope.is_current() {
                return Err(Error::from_hresult(E_ABORT));
            }
            let selection = Selection::new(unsafe {
                factory.CreateForMonitor(HMONITOR(monitor.handle as *mut _))?
            })?;
            let capture = Capture::prepare(selection.item(), &device, &context)?;
            if capture.size != size {
                return Err(Error::new(
                    E_FAIL,
                    "The capture dimensions do not match the selected display",
                ));
            }
            if live {
                capture.disable_cursor()?;
            }
            sources.push(Source {
                pending: None,
                capture,
                selection,
                tile,
                stamp: None,
            });
        }
        Ok(Self {
            scope,
            sources,
            pixels: vec![0; WIDTH * HEIGHT * 4],
            primary: live.then(canvas::Primary::default),
            not_before: 0,
            next_topology_check: Instant::now(),
        })
    }

    pub(crate) fn begin(&mut self, active: &impl Fn() -> bool) -> Result<()> {
        if !self.scope.is_current() {
            return Err(Error::from_hresult(E_ABORT));
        }
        for index in 0..self.sources.len() {
            if !active() || !self.is_open() {
                return Err(Error::from_hresult(E_ABORT));
            }
            self.sources[index].capture.begin()?;
        }
        Ok(())
    }

    pub(crate) fn is_open(&self) -> bool {
        self.scope.is_authorized()
            && (self.primary.is_none() || self.scope.cursor_index().is_some())
            && self
                .sources
                .iter()
                .all(|source| !source.selection.closed.load(Ordering::Acquire))
    }

    pub(crate) fn closed_latches(&self) -> Vec<Arc<AtomicBool>> {
        self.sources
            .iter()
            .map(|source| Arc::clone(&source.selection.closed))
            .collect()
    }

    pub(crate) fn refresh_layout(&mut self, active: &impl Fn() -> bool) -> Result<()> {
        if !active() || !self.is_open() {
            return Err(Error::from_hresult(E_ABORT));
        }
        let now = Instant::now();
        if now >= self.next_topology_check {
            if !self.scope.is_current() {
                return Err(Error::from_hresult(E_ABORT));
            }
            self.next_topology_check = now + Duration::from_millis(100);
        }
        if let Some(primary) = &mut self.primary {
            let index = self
                .scope
                .cursor_index()
                .ok_or_else(|| Error::from_hresult(E_ABORT))?;
            if primary.update(index, now) {
                self.not_before = qpc_as_timespan()?.saturating_add(1);
                self.pixels.fill(0);
                let sizes: Vec<_> = self.scope.approved.iter().map(Monitor::size).collect();
                let tiles = canvas::layout(&sizes, index)
                    .ok_or_else(|| Error::from_hresult(E_INVALIDARG))?;
                for (source, tile) in self.sources.iter_mut().zip(tiles) {
                    source.pending = None;
                    source.stamp = None;
                    source.tile = tile;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn poll(
        &mut self,
        active: &impl Fn() -> bool,
        next_capture_at: i64,
    ) -> Result<Option<i64>> {
        if !active() || !self.is_open() {
            return Err(Error::from_hresult(E_ABORT));
        }
        let not_before = self.not_before.max(next_capture_at);
        for source in &mut self.sources {
            source.poll(&mut self.pixels, not_before)?;
        }
        if !active() || !self.is_open() {
            return Err(Error::from_hresult(E_ABORT));
        }
        Ok(canvas::frame_time(
            self.sources.iter().map(|source| source.stamp),
            not_before,
            qpc_as_timespan()?,
        ))
    }

    pub(crate) fn pixels(&self) -> &[u8] {
        &self.pixels
    }

    pub(crate) fn not_before(&self) -> i64 {
        self.not_before
    }

    pub(crate) fn stop(&mut self) -> Result<()> {
        let mut result = Ok(());
        for source in &mut self.sources {
            source.pending = None;
            result = source.capture.close().and(result);
        }
        result
    }
}

fn capture_screens(scope: Scope, active: impl Fn() -> bool) -> Result<Snapshot> {
    let scope = Arc::new(scope);
    let mut stream = Stream::start(Arc::clone(&scope), false, &active)?;
    let expires = Instant::now() + Duration::from_secs(3);
    while Instant::now() < expires {
        stream.refresh_layout(&active)?;
        if stream.poll(&active, 0)?.is_some() {
            stream.stop()?;
            if stream.is_open() && active() && scope.is_current() {
                return Ok(Snapshot {
                    scope,
                    pixels: stream.pixels,
                });
            }
            return Err(Error::from_hresult(E_ABORT));
        }
        thread::sleep(Duration::from_millis(10));
    }
    Err(Error::new(
        E_FAIL,
        "No matching frame set arrived within three seconds",
    ))
}

pub(crate) struct Review {
    window: HWND,
    snapshot: Box<Snapshot>,
}

impl Review {
    pub(crate) unsafe fn show(instance: HINSTANCE, work: Rect, snapshot: Snapshot) -> Result<Self> {
        if !snapshot.scope.is_current() {
            return Err(Error::from_hresult(E_ABORT));
        }
        let width = work.width.min(1040);
        let height = work.height.min(width * 9 / 16 + 36);
        let window = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_LAYERED,
            REVIEW_CLASS,
            w!("Skydive screen preview · Local only"),
            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU,
            work.x + (work.width - width) / 2,
            work.y + (work.height - height) / 2,
            width,
            height,
            None,
            None,
            Some(instance),
            None,
        )?;
        let mut review = Self {
            window,
            snapshot: Box::new(snapshot),
        };
        SetLayeredWindowAttributes(window, COLORREF(0), 255, LWA_ALPHA)?;
        if !crate::preview::capture_excluded(window) || !review.snapshot.scope.is_current() {
            return Err(Error::from_hresult(E_ABORT));
        }
        let snapshot = &mut *review.snapshot as *mut Snapshot as isize;
        SetWindowLongPtrW(window, GWLP_USERDATA, snapshot);
        if GetWindowLongPtrW(window, GWLP_USERDATA) != snapshot {
            return Err(Error::from_win32());
        }
        let _ = ShowWindow(window, SW_SHOW);
        Ok(review)
    }

    pub(crate) fn is_current(&self) -> bool {
        (unsafe { IsWindowVisible(self.window).as_bool() }) && self.snapshot.scope.is_authorized()
    }
}

impl Drop for Review {
    fn drop(&mut self) {
        unsafe {
            SetWindowLongPtrW(self.window, GWLP_USERDATA, 0);
            let _ = DestroyWindow(self.window);
        }
    }
}

pub(crate) unsafe extern "system" fn review_proc(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_CLOSE || (message == WM_KEYDOWN && wparam.0 == 27) {
        let _ = ShowWindow(window, SW_HIDE);
        return LRESULT(0);
    }
    if message == WM_PAINT {
        let mut paint = PAINTSTRUCT::default();
        let dc = BeginPaint(window, &mut paint);
        let mut client = RECT::default();
        let snapshot = GetWindowLongPtrW(window, GWLP_USERDATA) as *const Snapshot;
        if let Some(snapshot) = snapshot.as_ref() {
            if snapshot.scope.is_authorized() && GetClientRect(window, &mut client).is_ok() {
                let dest = canvas::fit(
                    Size {
                        width: WIDTH,
                        height: HEIGHT,
                    },
                    Rect {
                        x: 0,
                        y: 0,
                        width: client.right,
                        height: client.bottom,
                    },
                );
                let bitmap = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: WIDTH as i32,
                        biHeight: -(HEIGHT as i32),
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                StretchDIBits(
                    dc,
                    dest.x,
                    dest.y,
                    dest.width,
                    dest.height,
                    0,
                    0,
                    WIDTH as i32,
                    HEIGHT as i32,
                    Some(snapshot.pixels.as_ptr().cast()),
                    &bitmap,
                    DIB_RGB_COLORS,
                    SRCCOPY,
                );
            }
        }
        let _ = EndPaint(window, &paint);
        return LRESULT(0);
    }
    DefWindowProcW(window, message, wparam, lparam)
}
