use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Rect {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: i32,
    pub(crate) height: i32,
}

impl Rect {
    pub(crate) fn right(self) -> i32 {
        self.x + self.width
    }

    pub(crate) fn bottom(self) -> i32 {
        self.y + self.height
    }

    pub(crate) fn intersection(self, other: Self) -> Option<Self> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let width = self.right().min(other.right()) - x;
        let height = self.bottom().min(other.bottom()) - y;
        (width > 0 && height > 0).then_some(Self {
            x,
            y,
            width,
            height,
        })
    }

    #[cfg(any(windows, test))]
    pub(crate) fn local_overlap(self, other: Self) -> Option<Self> {
        let overlap = self.intersection(other)?;
        Some(Self {
            x: overlap.x - self.x,
            y: overlap.y - self.y,
            ..overlap
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Dock {
    Left,
    Center,
    Right,
}

impl Dock {
    pub(crate) fn control_command(command: &[u8]) -> Option<Self> {
        match command {
            b"dock-left" => Some(Self::Left),
            b"dock-center" => Some(Self::Center),
            b"dock-right" => Some(Self::Right),
            _ => None,
        }
    }
}

#[derive(Default)]
pub(crate) struct PositionInbox {
    allowed: bool,
    pending: Option<Dock>,
}

impl PositionInbox {
    pub(crate) fn allow(&mut self, allowed: bool) {
        self.allowed = allowed;
        if !allowed {
            self.pending = None;
        }
    }

    pub(crate) fn offer(&mut self, dock: Dock) {
        if self.allowed {
            self.pending = Some(dock);
        }
    }

    pub(crate) fn take(&mut self) -> Option<Dock> {
        self.pending.take()
    }
}

pub(crate) fn scale(dip: i32, dpi: u32) -> i32 {
    (dip * dpi as i32 + 48) / 96
}

pub(crate) struct PanelLayout {
    pub(crate) height: i32,
    pub(crate) status: Rect,
    count: i32,
    columns: i32,
    button_top: i32,
    button_height: i32,
    gap: i32,
}

impl PanelLayout {
    pub(crate) fn new(width: i32, max_height: i32, count: i32, dpi: u32) -> Option<Self> {
        let margin = scale(8, dpi);
        let usable = width - margin * 2;
        let button_top = scale(29, dpi);
        let button_height = scale(25, dpi).max(1);
        let bottom = scale(10, dpi);
        let gap = scale(4, dpi);
        let pitch = button_height + gap;
        let max_rows = (max_height - button_top - bottom + gap) / pitch;
        if count <= 0 || usable <= 0 || max_rows <= 0 {
            return None;
        }
        let preferred = (usable + gap) / (scale(100, dpi) + gap).max(1);
        let required = (count + max_rows - 1) / max_rows;
        let columns = preferred.max(required).min(count);
        if columns > usable {
            return None;
        }
        let rows = (count + columns - 1) / columns;
        Some(Self {
            height: button_top + rows * pitch - gap + bottom,
            status: Rect {
                x: margin,
                y: scale(5, dpi),
                width: usable,
                height: scale(18, dpi),
            },
            count,
            columns,
            button_top,
            button_height,
            gap,
        })
    }

    pub(crate) fn button(&self, index: i32) -> Rect {
        let row = index / self.columns;
        let column = index % self.columns;
        let count = (self.count - row * self.columns).min(self.columns);
        let gap = self.gap.min(self.status.width / count - 1);
        let available = self.status.width + gap;
        let x = available * column / count;
        Rect {
            x: self.status.x + x,
            y: self.button_top + row * (self.button_height + self.gap),
            width: available * (column + 1) / count - x - gap,
            height: self.button_height,
        }
    }
}

pub(crate) struct Placement {
    pub(crate) work: Rect,
    anchor: Rect,
    width: i32,
    height: i32,
    margin: i32,
}

impl Placement {
    pub(crate) fn new(
        work: Rect,
        window: Option<Rect>,
        width: i32,
        height: i32,
        margin: i32,
    ) -> Self {
        let anchor = window
            .and_then(|bounds| work.intersection(bounds))
            .unwrap_or(work);
        Self {
            work,
            anchor,
            width: width.min(work.width),
            height: height.min(work.height),
            margin,
        }
    }

    pub(crate) fn frame(&self, dock: Dock) -> Rect {
        let room = if self.width + self.margin * 2 <= self.anchor.width {
            self.anchor
        } else {
            self.work
        };
        let margin = self.margin.min((room.width - self.width) / 2);
        let x = match dock {
            Dock::Left => room.x + margin,
            Dock::Center => room.x + (room.width - self.width) / 2,
            Dock::Right => room.right() - self.width - margin,
        };
        let above = self.anchor.y - self.height - self.margin;
        let y = if above < self.work.y {
            self.anchor.y + self.margin
        } else {
            above
        };
        Rect {
            x,
            y: y.clamp(self.work.y, self.work.bottom() - self.height),
            width: self.width,
            height: self.height,
        }
    }

    pub(crate) fn clamp_drag(&self, x: i32) -> i32 {
        x.clamp(self.work.x, self.work.right() - self.width)
    }

    pub(crate) fn nearest(&self, x: i32, current: Dock) -> Dock {
        [current, Dock::Center, Dock::Left, Dock::Right]
            .into_iter()
            .min_by_key(|dock| self.frame(*dock).x.abs_diff(x))
            .unwrap_or(Dock::Center)
    }
}

pub(crate) struct HorizontalDrag {
    placement: Placement,
    origin: Rect,
    offset: i32,
    released_since: Option<Instant>,
}

impl HorizontalDrag {
    pub(crate) fn new(mut placement: Placement, origin: Rect, pointer_x: i32) -> Option<Self> {
        if origin.width > placement.work.width || origin.height > placement.work.height {
            return None;
        }
        placement.width = origin.width;
        placement.height = origin.height;
        Some(Self {
            placement,
            origin,
            offset: pointer_x - origin.x,
            released_since: None,
        })
    }

    pub(crate) fn preview(&self, pointer_x: i32) -> Rect {
        Rect {
            x: self.placement.clamp_drag(pointer_x - self.offset),
            ..self.origin
        }
    }

    pub(crate) fn snap(&self, pointer_x: i32, current: Dock) -> Dock {
        self.placement.nearest(self.preview(pointer_x).x, current)
    }

    pub(crate) fn lost_release(&mut self, button_down: bool, now: Instant) -> bool {
        if button_down {
            self.released_since = None;
            return false;
        }
        now.duration_since(*self.released_since.get_or_insert(now)) >= Duration::from_millis(150)
    }
}

pub(crate) struct TargetStability<T> {
    pub(crate) current: Option<T>,
    pending: Option<(T, Instant)>,
}

impl<T> Default for TargetStability<T> {
    fn default() -> Self {
        Self {
            current: None,
            pending: None,
        }
    }
}

impl<T: Copy + Eq> TargetStability<T> {
    pub(crate) fn observe(&mut self, target: Option<T>, now: Instant, can_move: bool) {
        let Some(target) = target.filter(|target| Some(*target) != self.current) else {
            self.pending = None;
            return;
        };
        let since = self
            .pending
            .filter(|(pending, _)| *pending == target)
            .map_or(now, |(_, since)| since);
        if can_move
            && (self.current.is_none() || now.duration_since(since) >= Duration::from_millis(150))
        {
            self.current = Some(target);
            self.pending = None;
        } else {
            self.pending = Some((target, since));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_panel_wraps_all_visible_controls_in_a_high_dpi_work_area() {
        let work = Rect {
            x: -1280,
            y: -40,
            width: 1280,
            height: 720,
        };
        let count = 15;
        let layout = PanelLayout::new(work.width, work.height, count, 192).unwrap();
        let frame = Placement::new(work, None, work.width, layout.height, layout.status.x)
            .frame(Dock::Right);
        assert_eq!(layout.height, 244);
        assert_eq!(work.intersection(frame), Some(frame));
        let inside = Rect {
            x: 0,
            y: 0,
            width: frame.width,
            height: frame.height,
        };
        let controls: Vec<_> = (0..count).map(|index| layout.button(index)).collect();
        assert_eq!(controls[0].y, controls[5].y);
        assert!(controls[6].y > controls[5].y);
        assert!(controls[12].y > controls[11].y);
        for (index, button) in controls.iter().copied().enumerate() {
            assert!(button.width >= scale(100, 192));
            assert_eq!(inside.intersection(button), Some(button));
            assert_eq!(layout.status.intersection(button), None);
            assert!(controls[..index]
                .iter()
                .all(|other| other.intersection(button).is_none()));
        }
        let wide = PanelLayout::new(960, work.height, 9, 96).unwrap();
        assert_eq!(wide.height, 64);
        assert_eq!(wide.button(0).y, wide.button(8).y);

        let live = PanelLayout::new(work.width, work.height, 11, 192).unwrap();
        assert_eq!(live.height, 186);
        assert_eq!(live.button(5).y, live.button(0).y);
        assert!(live.button(10).y > live.button(5).y);
    }

    #[test]
    fn a_control_appearing_during_drag_fits_the_original_frame() {
        let work = Rect {
            x: -1280,
            y: 0,
            width: 1280,
            height: 720,
        };
        let initial = PanelLayout::new(work.width, work.height, 12, 192).unwrap();
        let placement = Placement::new(work, None, work.width, initial.height, initial.status.x);
        let origin = placement.frame(Dock::Center);
        let drag = HorizontalDrag::new(placement, origin, work.x + 200).unwrap();
        let frame = drag.preview(work.x + 210);
        assert_eq!(
            (frame.y, frame.width, frame.height),
            (origin.y, origin.width, origin.height)
        );
        let pending = PanelLayout::new(frame.width, frame.height, 13, 192).unwrap();
        assert_eq!(pending.height, origin.height);
        assert!(pending.button(12).bottom() < frame.height);
        assert!(
            PanelLayout::new(work.width, work.height, 13, 192)
                .unwrap()
                .height
                > origin.height
        );
    }

    #[test]
    fn ink_exclusion_is_clipped_and_rebased_to_the_layer_origin() {
        let layer = Rect {
            x: -300,
            y: 70,
            width: 200,
            height: 120,
        };
        let bar = Rect {
            x: -320,
            y: 60,
            width: 115,
            height: 60,
        };
        assert_eq!(
            layer.local_overlap(bar),
            Some(Rect {
                x: 0,
                y: 0,
                width: 95,
                height: 50
            })
        );
        assert_eq!(
            layer.local_overlap(Rect {
                x: layer.right(),
                ..bar
            }),
            None
        );
        assert_eq!(
            layer.local_overlap(layer),
            Some(Rect {
                x: 0,
                y: 0,
                ..layer
            })
        );
    }

    #[test]
    fn position_control_accepts_only_the_three_exact_commands() {
        assert_eq!(Dock::control_command(b"dock-left"), Some(Dock::Left));
        assert_eq!(Dock::control_command(b"dock-center"), Some(Dock::Center));
        assert_eq!(Dock::control_command(b"dock-right"), Some(Dock::Right));
        for invalid in [
            b"show".as_slice(),
            b"dock-ce",
            b"dock-right trailing",
            b"dock-Right",
            b"dock-left\nshow",
        ] {
            assert_eq!(Dock::control_command(invalid), None);
        }
    }

    #[test]
    fn suspended_position_input_cannot_move_the_bar_when_it_reopens() {
        let mut inbox = PositionInbox::default();
        inbox.offer(Dock::Left);
        assert_eq!(inbox.take(), None);
        inbox.allow(true);
        inbox.offer(Dock::Center);
        inbox.allow(false);
        inbox.offer(Dock::Right);
        inbox.allow(true);
        assert_eq!(inbox.take(), None);
        inbox.offer(Dock::Left);
        inbox.offer(Dock::Right);
        assert_eq!(inbox.take(), Some(Dock::Right));
        assert_eq!(inbox.take(), None);
    }

    fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn translates_three_horizontal_anchors_on_a_negative_origin_screen() {
        let placement = Placement::new(
            rect(-1920, -60, 1920, 1080),
            Some(rect(-1700, 200, 1000, 600)),
            380,
            70,
            8,
        );
        assert_eq!(placement.frame(Dock::Left), rect(-1692, 122, 380, 70));
        assert_eq!(placement.frame(Dock::Center), rect(-1390, 122, 380, 70));
        assert_eq!(placement.frame(Dock::Right), rect(-1088, 122, 380, 70));
        assert_eq!(placement.clamp_drag(-2040), -1920);
        assert_eq!(placement.clamp_drag(40), -380);
        assert_eq!(placement.nearest(-1120, Dock::Center), Dock::Right);
    }

    #[test]
    fn narrow_window_uses_work_area_anchors_and_stays_on_screen() {
        let placement = Placement::new(
            rect(0, 20, 1100, 500),
            Some(rect(50, 0, 125, 300)),
            380,
            70,
            8,
        );
        assert_eq!(placement.frame(Dock::Left), rect(8, 28, 380, 70));
        assert_eq!(placement.frame(Dock::Right), rect(712, 28, 380, 70));
        assert_eq!(placement.nearest(400, Dock::Left), Dock::Center);
    }

    #[test]
    fn drag_uses_the_original_size_and_current_pointer_to_snap() {
        let placement = Placement::new(
            rect(-1800, 0, 1800, 1000),
            Some(rect(-1400, 200, 900, 500)),
            550,
            100,
            8,
        );
        let original = rect(-1150, 135, 400, 57);
        let mut drag = HorizontalDrag::new(placement, original, -1120).unwrap();
        assert_eq!(drag.preview(-1120), original);
        assert_eq!(drag.preview(40), rect(-400, 135, 400, 57));
        assert_eq!(drag.snap(-1400, Dock::Center), Dock::Left);
        assert_eq!(drag.snap(-500, Dock::Center), Dock::Right);
        let now = Instant::now();
        assert!(!drag.lost_release(false, now));
        assert!(!drag.lost_release(true, now + Duration::from_millis(100)));
        assert!(!drag.lost_release(false, now + Duration::from_millis(140)));
        assert!(drag.lost_release(false, now + Duration::from_millis(290)));
        let narrow = Placement::new(rect(0, 0, 200, 500), None, 400, 70, 8);
        assert_eq!(narrow.nearest(0, Dock::Right), Dock::Right);
    }

    #[test]
    fn leaving_candidate_resets_dwell_and_drag_holds_current_target() {
        let now = Instant::now();
        let mut tracker = TargetStability::default();
        let mut observe = |target, millis, can_move| {
            tracker.observe(target, now + Duration::from_millis(millis), can_move);
            tracker.current
        };
        assert_eq!(observe(Some(1), 0, true), Some(1));
        assert_eq!(observe(Some(2), 1, true), Some(1));
        assert_eq!(observe(None, 100, true), Some(1));
        assert_eq!(observe(Some(2), 400, true), Some(1));
        assert_eq!(observe(Some(2), 600, false), Some(1));
        assert_eq!(observe(Some(2), 601, true), Some(2));
    }
}
