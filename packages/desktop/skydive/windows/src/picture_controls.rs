use crate::geometry::Rect;

fn contained(frame: Rect, source: Rect) -> bool {
    frame.width > 0
        && frame.height > 0
        && frame.x >= source.x
        && frame.y >= source.y
        && frame.right() <= source.right()
        && frame.bottom() <= source.bottom()
}

pub(crate) fn preview_rect(frame: Rect, source: Rect, image: Rect) -> Option<Rect> {
    if !contained(frame, source) || source.width <= 0 || source.height <= 0 {
        return None;
    }
    let scale =
        |offset, extent, target| (i64::from(offset) * i64::from(target) / i64::from(extent)) as i32;
    let left = scale(frame.x - source.x, source.width, image.width);
    let top = scale(frame.y - source.y, source.height, image.height);
    let right = scale(frame.right() - source.x, source.width, image.width);
    let bottom = scale(frame.bottom() - source.y, source.height, image.height);
    (right > left && bottom > top).then_some(Rect {
        x: image.x + left,
        y: image.y + top,
        width: right - left,
        height: bottom - top,
    })
}

#[cfg(any(windows, test))]
fn request<T, E>(active: &impl Fn() -> bool, call: impl FnOnce() -> Result<T, E>) -> Option<T> {
    let result = active().then(call)?.ok()?;
    active().then_some(result)
}

#[cfg(windows)]
pub(crate) use native::{Scan, Status};

#[cfg(windows)]
mod native {
    use super::*;
    use crate::capture::local_desktop;
    use std::{
        sync::{
            atomic::{AtomicBool, Ordering},
            mpsc::{self, Receiver, TryRecvError},
            Arc,
        },
        thread,
        time::{Duration, Instant},
    };
    use windows::{
        core::{Interface, Result},
        Win32::{
            Foundation::{HWND, RECT},
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_MULTITHREADED,
            },
            UI::{
                Accessibility::*,
                WindowsAndMessaging::{GetWindowRect, GetWindowThreadProcessId, IsChild},
            },
        },
    };

    const BUDGET: Duration = Duration::from_millis(450);
    const CALL_TIMEOUT_MS: u32 = 100;
    const MAX_NODES: usize = 64;
    const MAX_BOXES: usize = 24;
    const MAX_DEPTH: usize = 5;
    static BUSY: AtomicBool = AtomicBool::new(false);

    pub(crate) enum Status {
        Pending,
        Unavailable,
        Ready(Vec<Rect>),
    }

    pub(crate) struct Scan {
        deadline: Instant,
        result: Receiver<Option<Vec<Rect>>>,
        cancelled: Arc<AtomicBool>,
    }

    impl Scan {
        pub(crate) fn start(
            hwnd: HWND,
            pid: u32,
            source: Rect,
            alive: impl Fn() -> bool + Send + 'static,
        ) -> Option<Self> {
            let hwnd = hwnd.0 as isize;
            if BUSY.swap(true, Ordering::AcqRel) {
                return None;
            }
            let (send, result) = mpsc::channel();
            let deadline = Instant::now() + BUDGET;
            let busy = Busy;
            let cancelled = Arc::new(AtomicBool::new(false));
            let stop = Arc::clone(&cancelled);
            thread::Builder::new()
                .name("skydive-window-controls".into())
                .spawn(move || {
                    let _busy = busy;
                    let hwnd = HWND(hwnd as *mut _);
                    if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() } {
                        let active = || {
                            Instant::now() < deadline
                                && !stop.load(Ordering::Acquire)
                                && local_desktop()
                                && alive()
                        };
                        let controls = unsafe { read(hwnd, pid, source, active) };
                        unsafe { CoUninitialize() };
                        let _ = send.send(controls);
                    }
                })
                .ok()?;
            Some(Self {
                deadline,
                result,
                cancelled,
            })
        }

        pub(crate) fn poll(&self) -> Status {
            if Instant::now() >= self.deadline {
                return Status::Unavailable;
            }
            match self.result.try_recv() {
                Ok(Some(frames)) => Status::Ready(frames),
                Err(TryRecvError::Empty) => Status::Pending,
                _ => Status::Unavailable,
            }
        }
    }

    impl Drop for Scan {
        fn drop(&mut self) {
            self.cancelled.store(true, Ordering::Release);
        }
    }

    struct Busy;

    impl Drop for Busy {
        fn drop(&mut self) {
            BUSY.store(false, Ordering::Release);
        }
    }

    unsafe fn read(
        hwnd: HWND,
        pid: u32,
        source: Rect,
        active: impl Fn() -> bool,
    ) -> Option<Vec<Rect>> {
        let mut owner = 0;
        let thread = GetWindowThreadProcessId(hwnd, Some(&mut owner));
        if !active() || thread == 0 || owner != pid || pid == std::process::id() {
            return None;
        }
        let client: IUIAutomation = request(&active, || {
            CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
        })?;
        let timeouts: IUIAutomation2 = request(&active, || client.cast())?;
        request(&active, || timeouts.SetConnectionTimeout(CALL_TIMEOUT_MS))?;
        request(&active, || timeouts.SetTransactionTimeout(CALL_TIMEOUT_MS))?;
        let root = request(&active, || client.ElementFromHandle(hwnd))?;
        if request(&active, || root.CurrentNativeWindowHandle())? != hwnd
            || request(&active, || root.CurrentProcessId())? as u32 != pid
            || request(&active, || root.CurrentIsOffscreen())?.as_bool()
            || request(&active, || root.CurrentIsPassword())?.as_bool()
        {
            return None;
        }
        let root_frame = rect(request(&active, || root.CurrentBoundingRectangle())?)?;
        let mut whole_window = RECT::default();
        GetWindowRect(hwnd, &mut whole_window).ok()?;
        if root_frame != source && root_frame != rect(whole_window)? {
            return None;
        }
        let tree = request(&active, || client.ControlViewWalker())?;
        let mut stack = Vec::new();
        if let Some(child) = request(&active, || element(tree.GetFirstChildElement(&root)))? {
            stack.push((child, 1));
        }
        let mut remaining = MAX_NODES;
        let mut boxes = Vec::new();
        while let Some((node, depth)) = stack.pop() {
            if !active() {
                return None;
            }
            if remaining == 0 || boxes.len() >= MAX_BOXES {
                break;
            }
            remaining -= 1;
            if let Some(sibling) = request(&active, || element(tree.GetNextSiblingElement(&node)))?
            {
                stack.push((sibling, depth));
            }
            let control_window = request(&active, || node.CurrentNativeWindowHandle())?;
            if !control_window.is_invalid() && control_window != hwnd {
                let mut control_pid = 0;
                GetWindowThreadProcessId(control_window, Some(&mut control_pid));
                if control_pid != pid || !IsChild(hwnd, control_window).as_bool() {
                    continue;
                }
            }
            if request(&active, || node.CurrentProcessId())? as u32 != pid
                || request(&active, || node.CurrentIsOffscreen())?.as_bool()
                || request(&active, || node.CurrentIsPassword())?.as_bool()
            {
                continue;
            }
            let kind = request(&active, || node.CurrentControlType())?;
            let skipped = [
                UIA_EditControlTypeId,
                UIA_ComboBoxControlTypeId,
                UIA_WindowControlTypeId,
            ];
            if skipped.contains(&kind) {
                continue;
            }
            let outlined = [
                UIA_ButtonControlTypeId,
                UIA_CheckBoxControlTypeId,
                UIA_RadioButtonControlTypeId,
                UIA_HyperlinkControlTypeId,
                UIA_MenuItemControlTypeId,
                UIA_SliderControlTypeId,
                UIA_TabItemControlTypeId,
            ];
            if outlined.contains(&kind) {
                if let Some(frame) = rect(request(&active, || node.CurrentBoundingRectangle())?) {
                    if contained(frame, source) && !boxes.contains(&frame) {
                        boxes.push(frame);
                    }
                }
            }
            if depth < MAX_DEPTH {
                if let Some(child) = request(&active, || element(tree.GetFirstChildElement(&node)))?
                {
                    stack.push((child, depth + 1));
                }
            }
        }
        (active() && GetWindowThreadProcessId(hwnd, Some(&mut owner)) == thread && owner == pid)
            .then_some(boxes)
    }

    fn rect(value: RECT) -> Option<Rect> {
        Some(Rect {
            x: value.left,
            y: value.top,
            width: value.right.checked_sub(value.left)?,
            height: value.bottom.checked_sub(value.top)?,
        })
    }

    fn element(result: Result<IUIAutomationElement>) -> Result<Option<IUIAutomationElement>> {
        match result {
            Ok(element) => Ok(Some(element)),
            // UIA returns S_OK and NULL for a missing neighbor. windows-rs
            // represents the null interface as an empty error with that code.
            Err(error) if error.code().is_ok() => Ok(None),
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revoked_scope_discards_in_flight_reply_and_stops_new_calls() {
        use std::cell::Cell;

        let allowed = Cell::new(true);
        let calls = Cell::new(0);
        let active = || allowed.get();
        let reply = request(&active, || {
            calls.set(calls.get() + 1);
            Ok::<_, ()>(42)
        });
        assert_eq!(reply, Some(42));
        let reply = request(&active, || {
            calls.set(calls.get() + 1);
            allowed.set(false);
            Ok::<_, ()>(42)
        });
        assert_eq!(reply, None);
        assert_eq!(
            request(&active, || {
                calls.set(calls.get() + 1);
                Ok::<_, ()>(42)
            }),
            None
        );
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn projects_only_visible_controls_within_the_confirmed_picture() {
        let source = Rect {
            x: -1920,
            y: -200,
            width: 1000,
            height: 800,
        };
        let image = Rect {
            x: 10,
            y: 20,
            width: 500,
            height: 400,
        };
        let inside = Rect {
            x: -1820,
            y: 40,
            width: 120,
            height: 60,
        };
        let clipped = Rect { x: -1940, ..inside };
        let tiny = Rect {
            x: -1820,
            width: 1,
            ..inside
        };
        assert_eq!(
            preview_rect(inside, source, image),
            Some(Rect {
                x: 60,
                y: 140,
                width: 60,
                height: 30
            })
        );
        assert_eq!(preview_rect(clipped, source, image), None);
        assert_eq!(preview_rect(tiny, source, image), None);
    }
}
