use crate::{geometry::Rect, video::Size};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

pub(crate) const WIDTH: usize = 1600;
pub(crate) const HEIGHT: usize = 900;
pub(crate) const SIZE: Size = Size {
    width: WIDTH,
    height: HEIGHT,
};
pub(crate) const MAX_DISPLAYS: usize = 4;
const MAX_SKEW: i64 = 1_000_000;
const MAX_AGE: i64 = 5_000_000;

pub(crate) fn fit(source: Size, area: Rect) -> Rect {
    let width = area
        .width
        .min(area.height * source.width as i32 / source.height as i32);
    let height = area
        .height
        .min(area.width * source.height as i32 / source.width as i32);
    Rect {
        x: area.x + (area.width - width) / 2,
        y: area.y + (area.height - height) / 2,
        width,
        height,
    }
}

pub(crate) fn layout(sources: &[Size], primary: usize) -> Option<Vec<Rect>> {
    let count = sources.len();
    if !(1..=MAX_DISPLAYS).contains(&count)
        || primary >= count
        || sources
            .iter()
            .any(|size| !(1..=8192).contains(&size.width) || !(1..=8192).contains(&size.height))
    {
        return None;
    }
    let sidebar = if count > 1 { 368 } else { 0 };
    let main = Rect {
        x: 8,
        y: 8,
        width: WIDTH as i32 - sidebar - 16,
        height: HEIGHT as i32 - 16,
    };
    let row = (HEIGHT as i32 - 8) / (count as i32 - 1).max(1);
    let tiles: Vec<_> = sources
        .iter()
        .enumerate()
        .map(|(index, size)| {
            if index == primary {
                fit(*size, main)
            } else {
                let slot = index - usize::from(index > primary);
                fit(
                    *size,
                    Rect {
                        x: WIDTH as i32 - sidebar,
                        y: 8 + slot as i32 * row,
                        width: sidebar - 8,
                        height: row - 8,
                    },
                )
            }
        })
        .collect();
    tiles
        .iter()
        .all(|tile| tile.width >= 2 && tile.height >= 2)
        .then_some(tiles)
}

pub(crate) fn frame_time(
    stamps: impl IntoIterator<Item = Option<i64>>,
    not_before: i64,
    now: i64,
) -> Option<i64> {
    let (mut min, mut max) = (i64::MAX, 0);
    for stamp in stamps {
        let stamp = stamp.filter(|stamp| *stamp > 0 && *stamp >= not_before && *stamp <= now)?;
        min = min.min(stamp);
        max = max.max(stamp);
    }
    (max > 0 && max - min <= MAX_SKEW && now - min <= MAX_AGE).then_some(min)
}

pub(crate) enum CursorDisplay {
    Shared(usize),
    Unshared,
    Unknown,
}

#[derive(Default)]
pub(crate) struct LiveDisplayCursor {
    left_scope: AtomicBool,
}

impl LiveDisplayCursor {
    pub(crate) fn index(&self, locate: impl FnOnce() -> CursorDisplay) -> Option<usize> {
        if self.left_scope() {
            return None;
        }
        match locate() {
            CursorDisplay::Shared(index) => (!self.left_scope()).then_some(index),
            CursorDisplay::Unshared => {
                self.left_scope.store(true, Ordering::Release);
                None
            }
            CursorDisplay::Unknown => None,
        }
    }

    pub(crate) fn left_scope(&self) -> bool {
        self.left_scope.load(Ordering::Acquire)
    }
}

#[derive(Default)]
pub(crate) struct Primary {
    current: usize,
    candidate: Option<(usize, Instant)>,
}

impl Primary {
    pub(crate) fn update(&mut self, index: usize, now: Instant) -> bool {
        if index == self.current {
            self.candidate = None;
        } else if let Some((_, since)) = self.candidate.filter(|(candidate, _)| *candidate == index)
        {
            if now.duration_since(since) >= Duration::from_millis(150) {
                self.current = index;
                self.candidate = None;
                return true;
            }
        } else {
            self.candidate = Some((index, now));
        }
        false
    }
}

pub(crate) fn paint_tile<'a>(
    output: &mut [u8],
    tile: Rect,
    source: Size,
    row: impl Fn(usize) -> Option<&'a [u8]>,
) -> bool {
    if output.len() != WIDTH * HEIGHT * 4
        || tile.x < 0
        || tile.y < 0
        || tile.width < 2
        || tile.height < 2
        || tile.right() > WIDTH as i32
        || tile.bottom() > HEIGHT as i32
    {
        return false;
    }
    let width = tile.width as usize;
    let height = tile.height as usize;
    let mut visible = false;
    for y in 0..height {
        let Some(pixels) = row(y * source.height / height) else {
            return false;
        };
        if pixels.len() < source.width * 4 {
            return false;
        }
        let start = ((tile.y as usize + y) * WIDTH + tile.x as usize) * 4;
        for (x, pixel) in output[start..start + width * 4]
            .chunks_exact_mut(4)
            .enumerate()
        {
            let offset = (x * source.width / width) * 4;
            pixel.copy_from_slice(&pixels[offset..offset + 4]);
            visible |= pixel[3] != 0 && pixel[..3] != [0, 0, 0];
        }
    }
    visible
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaving_shared_displays_retires_the_live_cursor() {
        let cursor = LiveDisplayCursor::default();
        assert_eq!(cursor.index(|| CursorDisplay::Shared(1)), Some(1));
        assert_eq!(cursor.index(|| CursorDisplay::Unknown), None);
        assert!(!cursor.left_scope());
        assert_eq!(cursor.index(|| CursorDisplay::Shared(0)), Some(0));

        let in_flight = cursor.index(|| {
            assert_eq!(cursor.index(|| CursorDisplay::Unshared), None);
            CursorDisplay::Shared(0)
        });
        assert_eq!(in_flight, None);
        assert!(cursor.left_scope());
        assert_eq!(
            cursor.index(|| panic!("retired cursor queried again")),
            None
        );

        let new_session = LiveDisplayCursor::default();
        assert_eq!(new_session.index(|| CursorDisplay::Shared(0)), Some(0));
    }

    #[test]
    fn composes_distinct_landscape_and_portrait_sources() {
        let sources = [
            Size {
                width: 4,
                height: 2,
            },
            Size {
                width: 2,
                height: 4,
            },
        ];
        let tiles = layout(&sources, 0).unwrap();
        assert!(tiles[0].width > tiles[1].width);
        assert!(tiles[1].height > tiles[1].width);
        assert!(tiles[0].intersection(tiles[1]).is_none());
        let mut canvas = vec![0; SIZE.width * SIZE.height * 4];
        let row = [0, 0, 255, 255].repeat(4);
        assert!(paint_tile(&mut canvas, tiles[0], sources[0], |_| Some(
            &row
        )));
        let row = [255, 0, 0, 255].repeat(2);
        assert!(paint_tile(&mut canvas, tiles[1], sources[1], |_| Some(
            &row
        )));
        for (tile, color) in tiles.iter().zip([[0, 0, 255, 255], [255, 0, 0, 255]]) {
            let position = (tile.y as usize * WIDTH + tile.x as usize) * 4;
            assert_eq!(canvas[position..position + 4], color);
        }
        assert_eq!(canvas[..4], [0, 0, 0, 0]);
        let blank = [0, 0, 0, 255].repeat(2);
        assert!(!paint_tile(&mut canvas, tiles[1], sources[1], |_| Some(
            &blank
        )));
        assert!(!paint_tile(&mut canvas, tiles[1], sources[1], |_| Some(
            &blank[..7]
        )));
    }

    #[test]
    fn requires_all_sources_with_bounded_skew_and_age() {
        let now = 10_000_000;
        let oldest = now - MAX_AGE;
        let stamps = [Some(oldest), Some(oldest + MAX_SKEW)];
        assert_eq!(frame_time(stamps, oldest, now), Some(oldest));
        assert_eq!(frame_time(stamps, oldest + 1, now), None);
        assert_eq!(
            frame_time([Some(now), Some(now - MAX_SKEW - 1)], 0, now),
            None
        );
        assert_eq!(frame_time([Some(now - MAX_AGE - 1)], 0, now), None);
        assert_eq!(frame_time([Some(now), Some(now + 1)], 0, now), None);
        assert_eq!(frame_time([Some(now), None], 0, now), None);
    }

    #[test]
    fn switches_main_tile_after_dwell_and_preserves_source_indexes() {
        let now = Instant::now();
        let mut primary = Primary::default();
        assert!(!primary.update(1, now));
        assert!(!primary.update(0, now + Duration::from_millis(100)));
        let next = now + Duration::from_millis(150);
        assert!(!primary.update(1, next));
        assert!(!primary.update(1, next + Duration::from_millis(149)));
        assert!(primary.update(1, next + Duration::from_millis(150)));
        let sources = [
            Size {
                width: 1920,
                height: 1080,
            },
            Size {
                width: 1080,
                height: 1920,
            },
        ];
        let tiles = layout(&sources, 0).unwrap();
        let swapped = layout(&sources, primary.current).unwrap();
        assert!(tiles[0].x < tiles[1].x);
        assert!(swapped[1].x < swapped[0].x);
        assert_eq!(layout(&sources, 2), None);
    }
}
