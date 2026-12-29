use super::*;
use crate::{
    capture::qpc_as_timespan,
    h264::{self, RawStream},
    picture_model::{Label, Span, StrokePoint},
};
use windows::Win32::{
    Foundation::E_FAIL,
    Graphics::Gdi::{
        BeginPaint, EndPaint, FillRect, GetStockObject, InvalidateRect, UpdateWindow, BLACK_BRUSH,
        PAINTSTRUCT, WHITE_BRUSH,
    },
    UI::HiDpi::{
        SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT,
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    },
};

const TARGET: PCWSTR = w!("QwenSkydiveCapturePixels");

struct DpiContext(DPI_AWARENESS_CONTEXT);

impl Drop for DpiContext {
    fn drop(&mut self) {
        unsafe { SetThreadDpiAwarenessContext(self.0) };
    }
}

#[test]
#[ignore = "requires an interactive Windows desktop with WGC and DirectComposition"]
fn live_window_captures_clean_pixels_under_native_ink() -> Result<()> {
    h264::with_capture_apartment(|| unsafe {
        let previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        assert!(!previous.0.is_null());
        let _dpi = DpiContext(previous);
        register(
            HINSTANCE(GetModuleHandleW(None)?.0),
            TARGET,
            Some(pattern_window),
        )?;
        let fixture = FixtureWindow::with_target_class(TARGET)?;
        let target = fixture.target.0;
        let active = || {
            !fixture.selection.closed.load(Ordering::Acquire)
                && fixture.selection.matches_window(fixture.scope)
                && fixture.scope.visible_live_bounds().is_some()
                && fixture.exclusion.is_current()
        };
        let mut raw =
            RawStream::prepare_window(fixture.selection.item(), Some(FIXTURE_INK_SIZE), &active)?;
        raw.begin(&active)?;
        assert_eq!(raw.size, FIXTURE_INK_SIZE);
        await_clean_frame(&mut raw, &active, target, false)?;

        let mut overlay = fixture.hosted_ink();
        let response = "capture-pixels";
        let snapshot = Snapshot {
            response: response.into(),
            completed: true,
            expires_at: Instant::now() + Duration::from_secs(20),
            drawing: Drawing {
                text: Some(Label {
                    at: [0.32, 0.26],
                    value: "Capture Ink".into(),
                }),
                arrow: Some(Span {
                    from: [0.27, 0.68],
                    to: [0.66, 0.42],
                }),
                rectangle: Some(Span {
                    from: [0.25, 0.22],
                    to: [0.75, 0.73],
                }),
                stroke: Some(vec![
                    StrokePoint {
                        x: 0.32,
                        y: 0.56,
                        pressure: 0.2,
                        t: 0,
                    },
                    StrokePoint {
                        x: 0.64,
                        y: 0.54,
                        pressure: 0.9,
                        t: 16,
                    },
                ]),
                ..Drawing::default()
            },
        };
        assert!(overlay.apply(1, &Update::Preview(snapshot), true, Some(response)));
        assert!(overlay.is_above_target());
        let identity = overlay.identity().expect("visible Ink HWND");

        await_clean_frame(&mut raw, &active, target, true)?;
        assert_eq!(overlay.identity(), Some(identity));
        assert!(overlay.visible());

        assert!(overlay.follow_translation(response)?);
        await_clean_frame(&mut raw, &active, target, false)?;
        assert_eq!(overlay.identity(), Some(identity));
        assert!(overlay.is_above_target() && overlay.visible());
        assert!(!overlay.apply(1, &Update::Clear, true, Some(response)));
        raw.stop()
    })
}

unsafe extern "system" fn pattern_window(
    hwnd: HWND,
    message: u32,
    w: WPARAM,
    l: LPARAM,
) -> LRESULT {
    if message != WM_PAINT {
        return DefWindowProcW(hwnd, message, w, l);
    }
    let mut paint = PAINTSTRUCT::default();
    let dc = BeginPaint(hwnd, &mut paint);
    let mut area = RECT::default();
    if GetClientRect(hwnd, &mut area).is_ok() {
        let middle = area.right / 2;
        let pattern = GetWindowLongPtrW(hwnd, GWLP_USERDATA);
        let flipped = pattern & 1 != 0;
        for (left, right, white) in [(0, middle, flipped), (middle, area.right, !flipped)] {
            let half = RECT {
                left,
                right,
                ..area
            };
            let brush = GetStockObject(if white { WHITE_BRUSH } else { BLACK_BRUSH });
            FillRect(dc, &half, HBRUSH(brush.0));
        }
        if pattern & 2 != 0 {
            let stamp = RECT {
                right: 4,
                bottom: 4,
                ..RECT::default()
            };
            let brush = GetStockObject(if flipped { BLACK_BRUSH } else { WHITE_BRUSH });
            FillRect(dc, &stamp, HBRUSH(brush.0));
        }
    }
    let _ = EndPaint(hwnd, &paint);
    LRESULT(0)
}

unsafe fn paint(hwnd: HWND, flipped: bool) -> Result<()> {
    let stamp = (GetWindowLongPtrW(hwnd, GWLP_USERDATA) ^ 2) & 2;
    SetWindowLongPtrW(hwnd, GWLP_USERDATA, stamp | isize::from(flipped));
    if !InvalidateRect(Some(hwnd), None, false).as_bool() || !UpdateWindow(hwnd).as_bool() {
        return Err(Error::new(E_FAIL, "Could not repaint the capture fixture"));
    }
    DwmFlush()
}

unsafe fn await_clean_frame(
    raw: &mut RawStream,
    active: &impl Fn() -> bool,
    target: HWND,
    flipped: bool,
) -> Result<()> {
    let not_before = qpc_as_timespan()?;
    let mut next_paint = Instant::now();
    let deadline = next_paint + Duration::from_secs(3);
    let Size { width, height } = raw.size;
    let expected = |x| if (x < width / 2) == flipped { 235 } else { 16 };
    while Instant::now() < deadline {
        if Instant::now() >= next_paint {
            paint(target, flipped)?;
            // The changing corner forces a frame even if the first repaint was throttled.
            next_paint = Instant::now() + Duration::from_millis(125);
        }
        if raw
            .poll(active)?
            .is_some_and(|(captured, _)| captured >= not_before)
        {
            let (luma, chroma) = raw.pixels().split_at(width * height);
            let row = height / 2 * width;
            if luma[row + width / 8].abs_diff(expected(width / 8)) <= 3
                && luma[row + 7 * width / 8].abs_diff(expected(7 * width / 8)) <= 3
            {
                // Leave the window edge and the black/white boundary out of the comparison.
                for y in (8..height - 8).step_by(2) {
                    for x in (8..width - 8)
                        .step_by(2)
                        .filter(|x| x.abs_diff(width / 2) >= 4)
                    {
                        let uv = y / 2 * width + x;
                        for dy in 0..2 {
                            for dx in 0..2 {
                                assert!(
                                    luma[(y + dy) * width + x + dx].abs_diff(expected(x)) <= 3
                                        && chroma[uv + dx].abs_diff(128) <= 3,
                                    "unexpected captured pixel at ({x}, {y})"
                                );
                            }
                        }
                    }
                }
                return Ok(());
            }
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    Err(Error::new(
        E_FAIL,
        "No fresh frame with the fixture's current pattern",
    ))
}
