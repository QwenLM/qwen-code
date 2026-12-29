use crate::picture_model::{Drawing, Label, Point, Span, StrokePoint};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

pub(crate) const INSTRUCTIONS: &str = "Preview Ink only. Output skydive-lines/1 followed by LF on the first line. Every later line must end in LF. Use only LABEL x y \"text\", ARROW x y x y, BOX x y x y, PEN id, POINT id x y pressure time, and END id. Coordinates are integers from 0 to 10000 from the upper left. Pressure is 0 to 1000; time is elapsed milliseconds starting at 0. Use at most one of each primitive. Use a valid JSON string for the label. No code fences, other text, or input commands.";

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Snapshot {
    pub(crate) response: String,
    pub(crate) drawing: Drawing,
    pub(crate) completed: bool,
    pub(crate) expires_at: Instant,
}

struct Turn {
    id: String,
    expires_at: Instant,
    item: Option<String>,
    bytes: String,
    offset: usize,
    lines: usize,
    events: HashMap<String, String>,
    drawing: Drawing,
    stroke_id: Option<String>,
    saw_text_done: bool,
}

impl Turn {
    fn new(id: &str, now: Instant) -> Self {
        Self {
            id: id.to_owned(),
            expires_at: now + Duration::from_secs(15),
            item: None,
            bytes: String::new(),
            offset: 0,
            lines: 0,
            events: HashMap::new(),
            drawing: Drawing::default(),
            stroke_id: None,
            saw_text_done: false,
        }
    }

    fn append(&mut self, delta: &str) -> Option<()> {
        if self.saw_text_done || delta.is_empty() || self.bytes.len() + delta.len() > 8192 {
            return None;
        }
        self.bytes.push_str(delta);
        while let Some(count) = self.bytes[self.offset..].find('\n') {
            let newline = self.offset + count;
            if count > 512 || self.lines >= 97 {
                return None;
            }
            let line = self.bytes[self.offset..newline].to_owned();
            if self.lines == 0 {
                (line == "skydive-lines/1").then_some(())?;
            } else {
                self.parse(&line)?;
            }
            self.lines += 1;
            self.offset = newline + 1;
        }
        (self.bytes.len() - self.offset <= 512).then_some(())
    }

    fn parse(&mut self, line: &str) -> Option<()> {
        let fields: Vec<_> = line
            .splitn(if line.starts_with("LABEL ") { 4 } else { 7 }, ' ')
            .collect();
        let integer = |index: usize, max: u16| {
            let field = fields[index];
            if field.is_empty() || !field.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            field.parse::<u16>().ok().filter(|value| *value <= max)
        };
        let point = |index| -> Option<Point> {
            Some([
                f32::from(integer(index, 10000)?) / 10000.0,
                f32::from(integer(index + 1, 10000)?) / 10000.0,
            ])
        };
        match fields.as_slice() {
            ["LABEL", _, _, text] if self.stroke_id.is_none() && self.drawing.text.is_none() => {
                let value: String = serde_json::from_str(text).ok()?;
                if !text.starts_with('"')
                    || !text.ends_with('"')
                    || value.trim().is_empty()
                    || value.len() > 256
                    || value.encode_utf16().count() > 100
                    || value.chars().any(disallowed_label_character)
                {
                    return None;
                }
                self.drawing.text = Some(Label {
                    at: point(1)?,
                    value,
                });
            }
            ["ARROW", _, _, _, _] if self.stroke_id.is_none() && self.drawing.arrow.is_none() => {
                let (from, to) = (point(1)?, point(3)?);
                (from != to).then_some(())?;
                self.drawing.arrow = Some(Span { from, to });
            }
            ["BOX", _, _, _, _] if self.stroke_id.is_none() && self.drawing.rectangle.is_none() => {
                let (from, to) = (point(1)?, point(3)?);
                (from[0] < to[0] && from[1] < to[1]).then_some(())?;
                self.drawing.rectangle = Some(Span { from, to });
            }
            ["PEN", id] if self.stroke_id.is_none() && self.drawing.stroke.is_none() => {
                (valid_id(id) && id.len() <= 32).then_some(())?;
                self.stroke_id = Some((*id).to_owned());
                self.drawing.stroke = Some(Vec::new());
            }
            ["POINT", id, _, _, _, _] if self.stroke_id.as_deref() == Some(*id) => {
                let [x, y] = point(2)?;
                let pressure = f32::from(integer(4, 1000)?) / 1000.0;
                let t = integer(5, 5000)?;
                let stroke = self.drawing.stroke.as_mut()?;
                if stroke.len() >= 64
                    || !stroke
                        .last()
                        .map_or(t == 0, |last| t >= last.t && (last.x != x || last.y != y))
                {
                    return None;
                }
                stroke.push(StrokePoint { x, y, pressure, t });
            }
            ["END", id] if self.stroke_id.as_deref() == Some(*id) => {
                (self.drawing.stroke.as_ref()?.len() >= 2).then_some(())?;
                self.stroke_id = None;
            }
            _ => return None,
        }
        Some(())
    }

    fn snapshot(&self, completed: bool) -> Option<Snapshot> {
        if self.drawing.arrow.is_none()
            && self.drawing.rectangle.is_none()
            && self.drawing.text.is_none()
            && self.drawing.stroke.as_ref().is_none_or(Vec::is_empty)
        {
            return None;
        }
        Some(Snapshot {
            response: self.id.clone(),
            drawing: self.drawing.clone(),
            expires_at: self.expires_at,
            completed,
        })
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum Update {
    Clear,
    Preview(Snapshot),
}

pub(crate) struct WindowPreview {
    binding: u64,
    response: String,
    deadline: Instant,
    retired: bool,
}

#[cfg(test)]
#[derive(Debug, PartialEq)]
pub(crate) enum WindowUpdate<'a> {
    Draw(&'a Drawing),
    Retire,
    Ignore,
}

impl WindowPreview {
    pub(crate) fn attach(binding: u64, response: String, deadline: Instant) -> Self {
        Self {
            binding,
            response,
            deadline,
            retired: false,
        }
    }

    #[cfg(test)]
    pub(crate) fn new(binding: u64, snapshot: &Snapshot) -> Self {
        Self::attach(binding, snapshot.response.clone(), snapshot.expires_at)
    }

    pub(crate) fn active_at(&mut self, now: Instant, allowed: bool) -> bool {
        self.retired |= !allowed || now >= self.deadline;
        !self.retired
    }

    pub(crate) fn matches(&self, binding: u64, response: &str, deadline: Instant) -> bool {
        binding == self.binding && response == self.response && deadline == self.deadline
    }

    #[cfg(target_os = "windows")]
    pub(crate) fn binding(&self) -> u64 {
        self.binding
    }

    #[cfg(target_os = "windows")]
    pub(crate) fn response(&self) -> &str {
        &self.response
    }

    #[cfg(test)]
    pub(crate) fn update<'a>(
        &mut self,
        binding: u64,
        update: &'a Update,
        now: Instant,
        allowed: bool,
    ) -> WindowUpdate<'a> {
        if !self.active_at(now, allowed) {
            return WindowUpdate::Retire;
        }
        if binding != self.binding {
            return WindowUpdate::Ignore;
        }
        match update {
            Update::Clear => {
                self.retired = true;
                WindowUpdate::Retire
            }
            Update::Preview(snapshot)
                if self.matches(binding, &snapshot.response, snapshot.expires_at) =>
            {
                WindowUpdate::Draw(&snapshot.drawing)
            }
            Update::Preview(_) => WindowUpdate::Ignore,
        }
    }
}

#[derive(Default)]
pub(crate) struct Tracker {
    available: bool,
    seen: HashSet<String>,
    turn: Option<Turn>,
}

impl Tracker {
    pub(crate) fn set_available(&mut self, enabled: bool) {
        self.available = enabled;
        if !enabled {
            self.turn = None;
        }
    }

    pub(crate) fn receive(&mut self, event: &Value, now: Instant) -> Option<Update> {
        let kind = event["type"].as_str()?;
        let response = &event["response"];
        if kind == "response.created" {
            let Some(id) = identifier(&response["id"]).filter(|_| self.seen.len() < 512) else {
                self.set_available(false);
                return Some(Update::Clear);
            };
            if self.seen.contains(id) {
                return (self.available && self.turn.as_ref().is_none_or(|turn| turn.id != id))
                    .then(|| self.clear());
            }
            self.seen.insert(id.to_owned());
            let busy = self.turn.as_ref().is_some_and(|turn| now < turn.expires_at);
            self.turn = (self.available && !busy).then(|| Turn::new(id, now));
            return self.available.then_some(Update::Clear);
        }
        if !self.available {
            return None;
        }
        if matches!(
            kind,
            "input_audio_buffer.speech_started"
                | "input_audio_buffer.speech_stopped"
                | "input_audio_buffer.committed"
        ) || (kind == "conversation.item.created"
            && event["item"]["type"] == "message"
            && event["item"]["role"] == "user")
        {
            return Some(self.clear());
        }

        let turn = self.turn.as_mut()?;
        if now >= turn.expires_at {
            return Some(self.clear());
        }
        let id = match kind {
            "response.text.delta" | "response.text.done" => identifier(&event["response_id"]),
            "response.done" => identifier(&response["id"]),
            _ => return None,
        };
        if id != Some(turn.id.as_str()) {
            return (!id.is_some_and(|id| self.seen.contains(id))).then(|| self.clear());
        }
        match kind {
            "response.text.delta" | "response.text.done" => {
                let Some(item) = identifier(&event["item_id"]) else {
                    return Some(self.clear());
                };
                if turn
                    .item
                    .as_deref()
                    .is_some_and(|previous| previous != item)
                    || event["output_index"].as_f64() != Some(0.0)
                    || event["content_index"].as_f64() != Some(0.0)
                {
                    return Some(self.clear());
                }
                turn.item = Some(item.to_owned());
                if kind == "response.text.done" {
                    if turn.lines == 0
                        || turn.offset != turn.bytes.len()
                        || turn.stroke_id.is_some()
                        || event["text"].as_str() != Some(&turn.bytes)
                    {
                        return Some(self.clear());
                    }
                    turn.saw_text_done = true;
                    return None;
                }
                let (Some(event_id), Some(delta)) =
                    (identifier(&event["event_id"]), event["delta"].as_str())
                else {
                    return Some(self.clear());
                };
                if let Some(prior) = turn.events.get(event_id) {
                    return (prior != delta).then(|| self.clear());
                }
                let before = turn.drawing.clone();
                if turn.events.len() >= 512 || turn.append(delta).is_none() {
                    return Some(self.clear());
                }
                turn.events.insert(event_id.to_owned(), delta.to_owned());
                (before != turn.drawing)
                    .then(|| turn.snapshot(false).map(Update::Preview))
                    .flatten()
            }
            _ => {
                let turn = self.turn.take()?;
                let snapshot = (|| {
                    let items = response["output"]
                        .as_array()
                        .filter(|items| items.len() == 1)?;
                    let item = &items[0];
                    let parts = item["content"]
                        .as_array()
                        .filter(|parts| parts.len() == 1)?;
                    if !turn.saw_text_done
                        || response["status"] != "completed"
                        || identifier(&item["id"]) != turn.item.as_deref()
                        || item["type"] != "message"
                        || item["role"] != "assistant"
                        || parts[0]["type"] != "text"
                        || parts[0]["text"].as_str() != Some(&turn.bytes)
                    {
                        return None;
                    }
                    turn.snapshot(true)
                })();
                Some(snapshot.map_or(Update::Clear, Update::Preview))
            }
        }
    }

    fn clear(&mut self) -> Update {
        self.turn = None;
        Update::Clear
    }
}

fn identifier(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| valid_id(id))
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn disallowed_label_character(character: char) -> bool {
    character.is_control()
        || matches!(character as u32,
            0x00ad | 0x0600..=0x0605 | 0x061c | 0x06dd | 0x070f | 0x0890..=0x0891 | 0x08e2 |
            0x180e | 0x200b..=0x200f | 0x2028..=0x202e | 0x2060..=0x2064 | 0x2066..=0x206f |
            0xfeff | 0xfff9..=0xfffb | 0x110bd | 0x110cd | 0x13430..=0x1343f |
            0x1bca0..=0x1bca3 | 0x1d173..=0x1d17a | 0xe0001 | 0xe0020..=0xe007f)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_preview_requires_its_binding() {
        let now = Instant::now();
        let snapshot = Snapshot {
            response: "current".into(),
            drawing: Drawing {
                stroke: Some(vec![StrokePoint {
                    x: 0.25,
                    y: 0.25,
                    pressure: 0.4,
                    t: 0,
                }]),
                ..Drawing::default()
            },
            completed: false,
            expires_at: now + Duration::from_secs(1),
        };
        let current = Update::Preview(snapshot.clone());
        let stale = Update::Preview(Snapshot {
            response: "older".into(),
            ..snapshot.clone()
        });
        let changed_deadline = Update::Preview(Snapshot {
            expires_at: snapshot.expires_at + Duration::from_secs(1),
            ..snapshot.clone()
        });

        let mut view = WindowPreview::new(2, &snapshot);
        assert_eq!(
            view.update(1, &Update::Clear, now, true),
            WindowUpdate::Ignore
        );
        assert_eq!(view.update(2, &stale, now, true), WindowUpdate::Ignore);
        assert_eq!(
            view.update(2, &changed_deadline, now, true),
            WindowUpdate::Ignore
        );
        assert_eq!(
            view.update(2, &current, now, true),
            WindowUpdate::Draw(&snapshot.drawing)
        );
        assert_eq!(
            view.update(2, &Update::Clear, now, true),
            WindowUpdate::Retire
        );
        assert_eq!(view.update(2, &current, now, true), WindowUpdate::Retire);

        let mut view = WindowPreview::new(3, &snapshot);
        assert_eq!(
            view.update(2, &Update::Clear, now, false),
            WindowUpdate::Retire
        );
        assert_eq!(view.update(3, &current, now, true), WindowUpdate::Retire);

        let mut view = WindowPreview::new(4, &snapshot);
        assert_eq!(
            view.update(3, &current, snapshot.expires_at, true),
            WindowUpdate::Retire
        );
    }
    use serde_json::json;

    #[test]
    fn rejects_conflicting_fragments_invalid_lines_and_expired_previews() {
        let now = Instant::now();
        let start = || {
            let mut tracker = Tracker::default();
            tracker.set_available(true);
            assert_eq!(
                tracker.receive(
                    &json!({"type":"response.created","response":{"id":"r1"}}),
                    now
                ),
                Some(Update::Clear)
            );
            tracker
        };
        let delta = |text: &str, id: &str, item: &str| {
            json!({
                "type":"response.text.delta","response_id":"r1","item_id":item,
                "event_id":id,"output_index":0,"content_index":0,"delta":text,
            })
        };
        let mut tracker = start();
        assert_eq!(
            tracker.receive(&delta("skydive-lines/", "d1", "item"), now),
            None
        );
        let valid = delta(
            "1\nLABEL 1000 2000 \"保存按钮\"\nPEN s1\nPOINT s1 2000 3000 400 0\n",
            "d2",
            "item",
        );
        let Some(Update::Preview(snapshot)) = tracker.receive(&valid, now) else {
            panic!("missing provisional drawing");
        };
        assert_eq!(snapshot.drawing.text.unwrap().value, "保存按钮");
        assert!(!snapshot.completed);
        assert_eq!(tracker.receive(&valid, now), None);
        assert_eq!(
            tracker.receive(&delta("bad", "d2", "item"), now),
            Some(Update::Clear)
        );

        for invalid in [
            "TYPE e12 \"text\"\n",
            "POINT p 10 20 400 3\n",
            "BOX 100 100 99 101\n",
            "LABEL 10 10 \"a\\nTYPE e1\"\n",
            "ARROW 0 1 10001 1\n",
        ] {
            assert_eq!(
                start().receive(
                    &delta(&format!("skydive-lines/1\n{invalid}"), "d1", "item"),
                    now
                ),
                Some(Update::Clear)
            );
        }
        let mut conflict = start();
        assert_eq!(
            conflict.receive(&delta("skydive-lines/1\n", "d1", "item"), now),
            None
        );
        assert_eq!(
            conflict.receive(&delta("BOX 0 0 10 10\n", "d2", "another"), now),
            Some(Update::Clear)
        );
        assert_eq!(
            start().receive(&valid, now + Duration::from_secs(15)),
            Some(Update::Clear)
        );
        let mut before_media = Tracker::default();
        let created = json!({"type":"response.created","response":{"id":"r1"}});
        assert_eq!(before_media.receive(&created, now), None);
        before_media.set_available(true);
        assert_eq!(before_media.receive(&created, now), Some(Update::Clear));
        assert_eq!(before_media.receive(&valid, now), None);
    }
}
