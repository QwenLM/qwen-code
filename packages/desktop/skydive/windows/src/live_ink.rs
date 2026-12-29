use crate::picture_model::{Drawing, Label, Point, Span};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

const TOOL: &str = "propose_action";

pub(crate) fn tool() -> Value {
    let point = json!({
        "type": "array", "minItems": 2, "maxItems": 2,
        "items": { "type": "number", "minimum": 0, "exclusiveMaximum": 1 },
    });
    json!({
        "type": "function",
        "function": {
            "name": TOOL,
            "description": "Suggest an arrow and short label for the local review canvas when asked. Use the video frame's top-left origin and normalized coordinates. This only creates a suggestion.",
            "parameters": {
                "type": "object", "additionalProperties": false,
                "properties": {
                    "from": point,
                    "to": point,
                    "label": { "type": "string", "minLength": 1, "maxLength": 100 },
                },
                "required": ["from", "to", "label"],
            },
        },
    })
}

pub(crate) fn matches_tools(value: &Value) -> bool {
    let Some([echoed]) = value.as_array().map(Vec::as_slice) else {
        return false;
    };
    echoed["type"] == "function"
        && echoed["function"]["name"] == TOOL
        && echoed["function"]["parameters"] == tool()["function"]["parameters"]
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Arguments {
    from: Point,
    to: Point,
    label: String,
}

fn drawing(raw: &str) -> Option<Drawing> {
    let args: Arguments = serde_json::from_str(raw).ok()?;
    let drawing = Drawing {
        arrow: Some(Span {
            from: args.from,
            to: args.to,
        }),
        text: Some(Label {
            at: args.to,
            value: args.label,
        }),
        ..Default::default()
    };
    drawing.is_valid().then_some(drawing)
}

#[derive(Default)]
pub(crate) struct Tracker {
    seen: HashSet<String>,
    response: Option<Response>,
    available: bool,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Update {
    Clear,
    Preview { drawing: Drawing, call_id: String },
    LinePreview(crate::live_line_ink::Snapshot),
}

struct Response {
    id: String,
    started: Instant,
    call: Option<Call>,
    invalid: bool,
}

#[derive(PartialEq, Eq)]
struct Call {
    item: String,
    id: String,
    index: usize,
    raw: String,
}

impl Call {
    fn read(value: &Value, item_key: &str, index: usize) -> Option<Self> {
        if value["name"] != TOOL || index >= 16 {
            return None;
        }
        let raw = value["arguments"]
            .as_str()
            .filter(|raw| raw.len() <= 1024)?;
        Some(Self {
            item: identifier(&value[item_key])?.to_owned(),
            id: identifier(&value["call_id"])?.to_owned(),
            index,
            raw: raw.to_owned(),
        })
    }
}

impl Tracker {
    pub(crate) fn set_available(&mut self, available: bool) {
        self.available = available;
        if !available {
            self.response = None;
        }
    }

    pub(crate) fn receive(&mut self, event: &Value, now: Instant) -> Option<Update> {
        let terminal = &event["response"];
        match event["type"].as_str()? {
            "response.created" => {
                let id = identifier(&terminal["id"])?;
                if self.seen.len() >= 512 {
                    self.set_available(false);
                    return Some(Update::Clear);
                }
                if !self.seen.insert(id.to_owned()) {
                    return None;
                }
                let busy = self.response.as_ref().is_some_and(|current| {
                    now.duration_since(current.started) <= Duration::from_secs(15)
                });
                self.response = (self.available && !busy).then(|| Response {
                    id: id.to_owned(),
                    started: now,
                    call: None,
                    invalid: false,
                });
                Some(Update::Clear)
            }
            "input_audio_buffer.speech_started"
            | "input_audio_buffer.speech_stopped"
            | "input_audio_buffer.committed" => {
                self.response = None;
                Some(Update::Clear)
            }
            "conversation.item.created"
                if event["item"]["type"] == "message" && event["item"]["role"] == "user" =>
            {
                self.response = None;
                Some(Update::Clear)
            }
            "response.function_call_arguments.done" => {
                let current = self.response.as_mut()?;
                if event["response_id"] != current.id {
                    return None;
                }
                let call = event["output_index"]
                    .as_u64()
                    .and_then(|index| usize::try_from(index).ok())
                    .and_then(|index| Call::read(event, "item_id", index));
                if call.is_none() || (current.call.is_some() && current.call != call) {
                    current.invalid = true;
                } else {
                    current.call = call;
                }
                None
            }
            "response.done" => {
                if terminal["id"] != self.response.as_ref()?.id {
                    return None;
                }
                let current = self.response.take()?;
                if current.invalid
                    || now.duration_since(current.started) > Duration::from_secs(15)
                    || terminal["status"] != "completed"
                {
                    return None;
                }
                let call = current.call?;
                let output = terminal["output"].as_array()?;
                let item = output.get(call.index)?;
                if item["status"] != "completed"
                    || Call::read(item, "id", call.index)? != call
                    || !output.iter().enumerate().all(|(index, item)| {
                        item["type"]
                            == if index == call.index {
                                "function_call"
                            } else {
                                "message"
                            }
                    })
                {
                    return None;
                }
                drawing(&call.raw).map(|drawing| Update::Preview {
                    drawing,
                    call_id: call.id,
                })
            }
            _ => None,
        }
    }
}

fn identifier(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| {
        (1..=128).contains(&id.len())
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accepts_bounded_arrow_and_plain_text_with_unique_keys() {
        let raw = r#"{"from":[0.1,0.2],"to":[0.3,0.4],"label":"Export"}"#;
        assert_eq!(drawing(raw).unwrap().text.unwrap().value, "Export");
        for invalid in [
            r#"{"from":[0,0],"to":[0.5,0.5],"label":"a","label":"b"}"#,
            r#"{"from":[0,0],"to":[0.5,0.5],"label":"a","frameId":"f1"}"#,
            r#"{"from":[false,0],"to":[0.5,0.5],"label":"a"}"#,
            r#"{"from":[0,0],"to":[1,0.5],"label":"a"}"#,
            r#"{"from":[0,0],"to":[0,0],"label":"a"}"#,
            r#"{"from":[0,0],"to":[0.5,0.5],"label":"\u202e"}"#,
        ] {
            assert!(drawing(invalid).is_none(), "{invalid}");
        }
        assert!(matches_tools(&json!([tool()])));
        assert!(!matches_tools(&json!([tool(), tool()])));
    }
}
