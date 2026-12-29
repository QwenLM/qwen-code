pub(crate) const FRAME_INTERVAL: i64 = 1_000_000; // 10 fps in WGC's 100 ns units.
pub(crate) const MAX_FRAME_AGE: i64 = 5_000_000;

#[derive(Default)]
pub(crate) struct FrameClock {
    first: Option<i64>,
    last: Option<i64>,
}

impl FrameClock {
    pub(crate) fn fresh(captured: i64, now: i64) -> bool {
        captured > 0 && (captured..=captured.saturating_add(MAX_FRAME_AGE)).contains(&now)
    }

    pub(crate) fn captured_at(&self, presentation: i64) -> Option<i64> {
        self.first?.checked_add(presentation)
    }

    pub(crate) fn allows(&self, captured: i64, now: i64) -> bool {
        Self::fresh(captured, now) && captured >= self.next_capture_at()
    }

    pub(crate) fn next_capture_at(&self) -> i64 {
        self.last
            .map_or(0, |last| last.saturating_add(FRAME_INTERVAL))
    }

    pub(crate) fn accept(&mut self, captured: i64, now: i64) -> Option<i64> {
        if !self.allows(captured, now) {
            return None;
        }
        let first = *self.first.get_or_insert(captured);
        self.last = Some(captured);
        Some(captured - first)
    }
}

#[derive(Default)]
pub(crate) struct LayoutGate {
    cutoff: i64,
    needs_idr: bool,
}

impl LayoutGate {
    pub(crate) fn switch(&mut self, cutoff: i64) -> bool {
        if cutoff <= self.cutoff {
            return false;
        }
        self.cutoff = cutoff;
        self.needs_idr = true;
        true
    }

    pub(crate) fn admits(&mut self, captured_at: Option<i64>, bytes: &[u8]) -> bool {
        if self.cutoff == 0 {
            return true;
        }
        if captured_at.is_none_or(|stamp| stamp < self.cutoff)
            || (self.needs_idr && !contains_idr(bytes))
        {
            return false;
        }
        self.needs_idr = false;
        true
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Size {
    pub(crate) width: usize,
    pub(crate) height: usize,
}

impl Size {
    pub(crate) fn encoder_size(self) -> Option<Self> {
        if !(2..=8192).contains(&self.width) || !(2..=8192).contains(&self.height) {
            return None;
        }
        let width = self.width.min(960).min(self.width * 540 / self.height) & !1;
        let height = (width * self.height / self.width) & !1;
        (width >= 2 && height >= 2).then_some(Self { width, height })
    }

    pub(crate) fn nv12_len(self) -> usize {
        self.width * self.height * 3 / 2
    }
}

pub(crate) fn bgra_to_nv12<'a>(
    input: Size,
    output: Size,
    nv12: &mut [u8],
    row: impl Fn(usize) -> Option<&'a [u8]>,
) -> bool {
    if input.encoder_size() != Some(output) || nv12.len() != output.nv12_len() {
        return false;
    }
    let (luma, chroma) = nv12.split_at_mut(output.width * output.height);
    for y in (0..output.height).step_by(2) {
        let rows = [
            row(y * input.height / output.height),
            row((y + 1) * input.height / output.height),
        ];
        let [Some(first), Some(second)] = rows else {
            return false;
        };
        if first.len() < input.width * 4 || second.len() < input.width * 4 {
            return false;
        }
        for x in (0..output.width).step_by(2) {
            let (mut sum_r, mut sum_g, mut sum_b) = (0, 0, 0);
            for (dy, row) in [first, second].into_iter().enumerate() {
                for dx in 0..2 {
                    let column = (x + dx) * input.width / output.width * 4;
                    let pixel = &row[column..column + 4];
                    let alpha = i32::from(pixel[3]);
                    let (b, g, r) = (
                        i32::from(pixel[0]) * alpha / 255,
                        i32::from(pixel[1]) * alpha / 255,
                        i32::from(pixel[2]) * alpha / 255,
                    );
                    luma[(y + dy) * output.width + x + dx] =
                        (16 + ((66 * r + 129 * g + 25 * b + 128) >> 8)) as u8;
                    sum_r += r;
                    sum_g += g;
                    sum_b += b;
                }
            }
            let uv = (y / 2) * output.width + x;
            chroma[uv] = (128 + ((-38 * sum_r - 74 * sum_g + 112 * sum_b + 512) >> 10)) as u8;
            chroma[uv + 1] = (128 + ((112 * sum_r - 94 * sum_g - 18 * sum_b + 512) >> 10)) as u8;
        }
    }
    true
}

pub(crate) fn contains_idr(annex_b: &[u8]) -> bool {
    nal_units(annex_b).any(|nalu| nalu[0] & 31 == 5)
}

pub(crate) fn nal_units(mut annex_b: &[u8]) -> impl Iterator<Item = &[u8]> {
    fn start(bytes: &[u8]) -> Option<usize> {
        bytes.windows(3).position(|window| window == [0, 0, 1])
    }
    std::iter::from_fn(move || loop {
        annex_b = &annex_b[start(annex_b)? + 3..];
        let Some(next) = start(annex_b) else {
            let final_nal = std::mem::take(&mut annex_b);
            return (!final_nal.is_empty()).then_some(final_nal);
        };
        // A four-byte start code leaves one zero before the three-byte delimiter.
        let nalu = &annex_b[..next];
        let end = nalu
            .iter()
            .rposition(|byte| *byte != 0)
            .map_or(0, |index| index + 1);
        if end != 0 {
            annex_b = &annex_b[next..];
            return Some(&nalu[..end]);
        }
    })
}

pub(crate) fn baseline_profile(annex_b: &[u8]) -> Option<String> {
    let sps = nal_units(annex_b).find(|unit| unit[0] & 31 == 7)?;
    let [66, constraints, level] = *sps.get(1..4)? else {
        return None;
    };
    matches!(constraints & 0x4f, 0x00 | 0x40)
        .then(|| format!("42{constraints:02x}{level:02x}"))
        .filter(|profile| profile_supported(profile))
}

pub(crate) fn profile_supported(profile: &str) -> bool {
    if profile.len() != 6 || !profile.starts_with("42") {
        return false;
    }
    u16::from_str_radix(&profile[2..], 16).is_ok_and(|value| {
        matches!((value >> 8) & 0x4f, 0x00 | 0x40)
            && matches!(value & 0xff, 10 | 11 | 12 | 13 | 20 | 21 | 22 | 30 | 31)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_layout_switch_drops_old_encoded_frames_and_waits_for_a_new_idr() {
        let mut gate = LayoutGate::default();
        let idr = [0, 0, 1, 0x65, 0xff];
        let pframe = [0, 0, 1, 0x61, 0xff];
        assert!(gate.admits(Some(100), &idr));
        assert!(gate.switch(110));
        assert!(!gate.admits(Some(109), &idr));
        assert!(!gate.admits(Some(110), &pframe));
        assert!(!gate.admits(None, &idr));
        assert!(gate.admits(Some(111), &idr));
        assert!(!gate.switch(110));
        assert!(gate.admits(Some(112), &pframe));
        assert!(gate.switch(120));
        assert!(!gate.admits(Some(119), &idr));
        assert!(!gate.admits(Some(120), &pframe));
    }

    #[test]
    fn bounds_encoder_size_and_preserves_orientation() {
        assert_eq!(
            Size {
                width: 3840,
                height: 2160
            }
            .encoder_size(),
            Some(Size {
                width: 960,
                height: 540
            })
        );
        assert_eq!(
            Size {
                width: 1080,
                height: 1920
            }
            .encoder_size(),
            Some(Size {
                width: 302,
                height: 536
            })
        );
        assert!(Size {
            width: 9000,
            height: 9000
        }
        .encoder_size()
        .is_none());
    }

    #[test]
    fn converts_bgra_with_padding_and_rejects_truncated_rows() {
        let size = Size {
            width: 2,
            height: 2,
        };
        let source = [
            0, 0, 255, 255, 0, 0, 255, 255, 77, 99, 0, 0, 255, 255, 0, 0, 255, 255, 20, 30,
        ];
        let mut output = [0; 6];
        assert!(bgra_to_nv12(size, size, &mut output, |y| source.get(y * 10..y * 10 + 8)));
        assert_eq!(output, [82, 82, 82, 82, 90, 240]);
        assert!(!bgra_to_nv12(size, size, &mut output, |y| source[..17]
            .get(y * 10..y * 10 + 8)));
        assert_eq!(output, [82, 82, 82, 82, 90, 240]);
        assert_eq!(FRAME_INTERVAL * 10, 10_000_000);
    }

    #[test]
    fn masks_pixels_outside_the_composited_alpha() {
        let size = Size {
            width: 2,
            height: 2,
        };
        let row = [255, 255, 255, 0, 0, 0, 0, 255];
        let mut frame = [0; 6];
        assert!(bgra_to_nv12(size, size, &mut frame, |_| Some(&row)));
        assert_eq!(frame, [16, 16, 16, 16, 128, 128]);
    }

    #[test]
    fn reads_the_actual_h264_profile_and_rejects_high_and_out_of_budget_levels() {
        let mut sps = [0, 0, 0, 1, 0x67, 66, 0xc0, 0x1f, 0xaa, 0, 0, 1, 0x68, 0xf0];
        assert_eq!(baseline_profile(&sps).as_deref(), Some("42c01f"));
        assert_eq!(nal_units(&sps).count(), 2);
        sps[7] = 0x2a;
        assert!(baseline_profile(&sps).is_none());
        sps[5] = 100;
        assert!(baseline_profile(&sps).is_none());
    }

    #[test]
    fn recognizes_annex_b_idr_with_either_prefix_size() {
        assert!(contains_idr(&[0, 0, 0, 1, 0x65, 0xff]));
        assert!(contains_idr(&[0, 0, 1, 0x65]));
        assert!(!contains_idr(&[0, 0, 1, 0x41, 0x65]));
        assert!(!contains_idr(&[0, 0, 1]));
    }

    #[test]
    fn preserves_capture_gaps_after_readback_and_rejects_stale_or_out_of_order_frames() {
        let mut clock = FrameClock::default();
        assert_eq!(clock.captured_at(0), None);
        assert!(!clock.allows(100, 99));
        assert!(clock.allows(100, 200));
        assert_eq!(clock.accept(100, 5_000_101), None);
        assert_eq!(clock.accept(1_000_100, 1_000_200), Some(0));
        assert_eq!(clock.accept(1_500_100, 1_600_100), None);
        assert_eq!(clock.accept(950_100, 1_200_000), None);
        assert_eq!(clock.accept(3_000_100, 3_001_200), Some(2 * FRAME_INTERVAL));
    }
}
