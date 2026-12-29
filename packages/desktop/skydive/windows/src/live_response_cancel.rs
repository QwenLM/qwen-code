use serde_json::Value;
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

pub(crate) const CONFIRMATION_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Decision {
    Pass,
    Discard,
    Cancelled,
    Close,
}

#[derive(Default)]
pub(crate) struct ResponseCancel {
    seen: HashSet<String>,
    retired: HashSet<String>,
    current: Option<String>,
    current_layout: u64,
    ambiguous: bool,
    input_overlapped: bool,
    pending: Option<(String, Instant)>,
}

impl ResponseCancel {
    pub(crate) fn target(&self) -> Option<&str> {
        if self.ambiguous || self.input_overlapped || self.pending.is_some() {
            return None;
        }
        self.current.as_deref()
    }

    pub(crate) fn is_pending(&self) -> bool {
        self.pending.is_some()
    }

    pub(crate) fn begin(&mut self, id: &str, now: Instant) -> bool {
        if self.target() != Some(id) {
            return false;
        }
        self.pending = self
            .current
            .take()
            .map(|id| (id, now + CONFIRMATION_TIMEOUT));
        self.current_layout = 0;
        true
    }

    pub(crate) fn expired(&self, now: Instant) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|(_, deadline)| now >= *deadline)
    }

    pub(crate) fn allows_preview(&self, id: Option<&str>, layout: u64) -> bool {
        layout > 0
            && layout == self.current_layout
            && id.is_some()
            && id == self.current.as_deref()
            && !self.input_overlapped
            && !self.is_pending()
    }

    pub(crate) fn receive(&mut self, event: &Value, now: Instant, layout: u64) -> Decision {
        let kind = event["type"].as_str();
        let id = event["response"]["id"].as_str();
        let status = event["response"]["status"].as_str();
        let event_response = event["response_id"].as_str();
        let retired_id = id.is_some_and(|id| self.retired.contains(id));
        if retired_id || event_response.is_some_and(|id| self.retired.contains(id)) {
            if kind == Some("response.created") && retired_id {
                if self.pending.is_some() {
                    return Decision::Close;
                }
                self.ambiguous = true;
            }
            return Decision::Discard;
        }
        let user_input = matches!(
            kind,
            Some("input_audio_buffer.speech_started" | "input_audio_buffer.committed")
        ) || (kind == Some("conversation.item.created")
            && event["item"]["type"] == "message"
            && event["item"]["role"] == "user");
        if let Some((pending, _)) = &self.pending {
            if self.expired(now) || user_input || event_response.is_some_and(|id| id != pending) {
                return Decision::Close;
            }
            return match kind {
                Some("response.created") if id != Some(pending) => Decision::Close,
                Some("response.done") => {
                    if id != Some(pending) || !matches!(status, Some("cancelled" | "canceled")) {
                        return Decision::Close;
                    }
                    self.retired.insert(pending.clone());
                    self.pending = None;
                    Decision::Cancelled
                }
                _ => Decision::Discard,
            };
        }
        if user_input && self.current.is_some() {
            self.input_overlapped = true;
        }
        if kind == Some("response.created") {
            if event["response"].get("status").is_some() && status != Some("in_progress") {
                self.ambiguous = true;
                return Decision::Pass;
            }
            let Some(id) = id.filter(|id| (1..=128).contains(&id.len()) && self.seen.len() < 512)
            else {
                self.ambiguous = true;
                return Decision::Pass;
            };
            if !self.seen.insert(id.to_owned()) {
                if self.current.as_deref() != Some(id) {
                    self.ambiguous = true;
                }
                return Decision::Pass;
            }
            if self.current.is_some() {
                self.ambiguous = true;
            }
            self.current = Some(id.to_owned());
            self.current_layout = layout;
            self.input_overlapped = false;
        } else if kind == Some("response.done") {
            if id.is_none()
                || !matches!(
                    status,
                    Some("completed" | "failed" | "incomplete" | "cancelled" | "canceled")
                )
            {
                self.ambiguous = true;
            }
            if id == self.current.as_deref() {
                self.current = None;
                self.current_layout = 0;
            }
            if id.is_none() && !self.retired.is_empty() {
                return Decision::Discard;
            }
        }
        Decision::Pass
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn created(id: &str) -> Value {
        json!({"type":"response.created","response":{"id":id}})
    }

    #[test]
    fn refuses_a_stale_or_overlapping_target() {
        let now = Instant::now();
        let mut state = ResponseCancel::default();
        state.receive(&created("old"), now, 1);
        state.receive(&json!({"type":"input_audio_buffer.committed"}), now, 1);
        assert!(!state.begin("old", now));
        state.receive(&created("new"), now, 1);
        assert!(state.target().is_none());
    }

    #[test]
    fn only_matching_cancellation_allows_a_new_response() {
        let now = Instant::now();
        let init = || {
            let mut state = ResponseCancel::default();
            state.receive(&created("old"), now, 1);
            assert!(state.begin("old", now));
            state
        };
        let terminal = |id: &str, status: &str| json!({"type":"response.done","response":{"id":id,"status":status}});
        for event in [
            created("different"),
            terminal("old", "completed"),
            terminal("different", "cancelled"),
            json!({"type":"input_audio_buffer.speech_started"}),
        ] {
            assert_eq!(init().receive(&event, now, 1), Decision::Close);
        }
        assert!(init().expired(now + CONFIRMATION_TIMEOUT));
        let mut state = init();
        assert_eq!(
            state.receive(&terminal("old", "cancelled"), now, 1),
            Decision::Cancelled
        );
        assert_eq!(
            state.receive(&terminal("old", "completed"), now, 1),
            Decision::Discard
        );
        assert_eq!(
            state.receive(
                &json!({"type":"response.function_call_arguments.done","response_id":"old"}),
                now,
                1,
            ),
            Decision::Discard,
        );
        state.receive(&created("next"), now, 1);
        assert_eq!(state.target(), Some("next"));
        let mut pending = init();
        pending.receive(&terminal("old", "cancelled"), now, 1);
        pending.receive(&created("next"), now, 1);
        assert!(pending.begin("next", now));
        assert_eq!(pending.receive(&created("old"), now, 1), Decision::Close);
        assert_eq!(state.receive(&created("old"), now, 1), Decision::Discard);
        assert!(state.target().is_none());
    }
}
