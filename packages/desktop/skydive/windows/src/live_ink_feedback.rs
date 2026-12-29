use serde_json::{json, Value};
use std::{
    collections::HashSet,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const ACK_TIMEOUT: Duration = Duration::from_secs(3);
const START_TIMEOUT: Duration = Duration::from_secs(4);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(15);
const RESULT: &str = r#"{"status":"preview_only","desktop_rendered":false}"#;
static NEXT_RECEIPT: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
struct Receipt {
    id: String,
    call: String,
    deadline: Instant,
}

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Queued(Receipt),
    AwaitingAck(Receipt),
    Ready(Receipt),
    Starting {
        receipt: Receipt,
        deadline: Instant,
    },
    Following {
        receipt: Receipt,
        id: String,
        deadline: Instant,
    },
    Disabled,
    Stop,
}

#[derive(Default)]
pub(crate) struct Feedback {
    phase: Phase,
    seen_responses: HashSet<String>,
    sent_calls: HashSet<String>,
    speaking: bool,
}

impl Feedback {
    pub(crate) fn continuation_in_flight(&self) -> bool {
        matches!(
            self.phase,
            Phase::Starting { .. } | Phase::Following { .. } | Phase::Stop
        )
    }

    pub(crate) fn disable(&mut self) {
        self.phase = Phase::Disabled;
    }

    pub(crate) fn stage(&mut self, call: String, now: Instant) {
        if self.sent_calls.len() >= 512 {
            self.disable();
            return;
        }
        if self.speaking
            || !matches!(self.phase, Phase::Idle)
            || !self.sent_calls.insert(call.clone())
        {
            return;
        }
        let epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_nanos());
        let sequence = NEXT_RECEIPT.fetch_add(1, Ordering::Relaxed);
        self.phase = Phase::Queued(Receipt {
            id: format!("item_skydive_{}_{epoch}_{sequence}", std::process::id()),
            call,
            deadline: now + ACK_TIMEOUT,
        });
    }

    pub(crate) fn interrupt(&mut self) {
        self.phase = match self.phase {
            Phase::Queued(_) | Phase::AwaitingAck(_) | Phase::Ready(_) => Phase::Disabled,
            Phase::Starting { .. } | Phase::Following { .. } => Phase::Stop,
            _ => return,
        };
    }

    pub(crate) fn stopped(&self) -> bool {
        matches!(self.phase, Phase::Stop)
    }

    fn expire(&mut self, now: Instant) {
        match &self.phase {
            Phase::Queued(receipt) | Phase::AwaitingAck(receipt) | Phase::Ready(receipt)
                if now >= receipt.deadline =>
            {
                self.disable();
            }
            Phase::Starting { deadline, .. } | Phase::Following { deadline, .. }
                if now >= *deadline =>
            {
                self.phase = Phase::Stop;
            }
            _ => {}
        }
    }

    /// Returns false when the event belongs to the follow-up and must not enter the Ink tracker.
    pub(crate) fn receive(&mut self, event: &Value, now: Instant) -> bool {
        self.expire(now);
        let kind = event["type"].as_str();
        let user_item = kind == Some("conversation.item.created")
            && event["item"]["type"] == "message"
            && event["item"]["role"] == "user";
        if matches!(
            kind,
            Some(
                "input_audio_buffer.speech_started"
                    | "input_audio_buffer.committed"
                    | "input_audio_buffer.speech_stopped"
            )
        ) || user_item
        {
            match kind {
                Some("input_audio_buffer.speech_started") => self.speaking = true,
                Some("input_audio_buffer.speech_stopped") => self.speaking = false,
                _ => {}
            }
            self.interrupt();
            return true;
        }

        let response = &event["response"];
        let id = response["id"]
            .as_str()
            .filter(|id| (1..=128).contains(&id.len()));
        if kind == Some("response.created") {
            let Some(id) = id else {
                self.interrupt();
                return false;
            };
            if self.seen_responses.contains(id) {
                return false;
            }
            if self.seen_responses.len() >= 512 {
                self.interrupt();
                if !self.stopped() {
                    self.disable();
                }
                return false;
            }
            self.seen_responses.insert(id.to_owned());
            match &self.phase {
                Phase::Starting { receipt, .. } => {
                    self.phase = Phase::Following {
                        receipt: receipt.clone(),
                        id: id.to_owned(),
                        deadline: now + RESPONSE_TIMEOUT,
                    };
                    return false;
                }
                Phase::Following { .. } => {
                    self.interrupt();
                    return false;
                }
                Phase::Queued(_) | Phase::AwaitingAck(_) | Phase::Ready(_) => self.disable(),
                _ => {}
            }
            return true;
        }

        match &self.phase {
            Phase::AwaitingAck(receipt)
            | Phase::Ready(receipt)
            | Phase::Starting { receipt, .. }
            | Phase::Following { receipt, .. }
                if kind == Some("conversation.item.created") =>
            {
                let item = &event["item"];
                if item["id"] == receipt.id {
                    if item["type"] == "function_call_output"
                        && item["call_id"] == receipt.call
                        && item
                            .get("status")
                            .is_none_or(|status| status == "completed")
                        && item.get("output").is_none_or(|output| output == RESULT)
                    {
                        if matches!(self.phase, Phase::AwaitingAck(_)) {
                            self.phase = Phase::Ready(receipt.clone());
                        }
                    } else {
                        self.interrupt();
                    }
                }
                false
            }
            Phase::Starting { .. } => false,
            Phase::Following { id, .. } => {
                if kind == Some("response.done") && response["id"] == *id {
                    let complete = response["status"] == "completed"
                        && response["output"].as_array().is_some_and(|items| {
                            items.iter().all(|item| item["type"] == "message")
                        });
                    if complete {
                        self.phase = Phase::Idle;
                    } else {
                        self.phase = Phase::Stop;
                    }
                    complete
                } else {
                    false
                }
            }
            Phase::Stop => false,
            _ => true,
        }
    }

    pub(crate) fn next(&mut self, now: Instant) -> Option<Value> {
        self.expire(now);
        let phase = std::mem::take(&mut self.phase);
        match phase {
            Phase::Queued(receipt) => {
                let event = json!({
                    "type": "conversation.item.create",
                    "event_id": format!("event_{}", receipt.id),
                    "item": {
                        "id": receipt.id,
                        "type": "function_call_output",
                        "call_id": receipt.call,
                        "output": RESULT,
                    },
                });
                self.phase = Phase::AwaitingAck(receipt);
                Some(event)
            }
            Phase::Ready(receipt) => {
                let event = json!({
                    "type": "response.create",
                    "event_id": format!("event_{}_follow_up", receipt.id),
                });
                self.phase = Phase::Starting {
                    receipt,
                    deadline: now + START_TIMEOUT,
                };
                Some(event)
            }
            phase => {
                self.phase = phase;
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn created(id: &str) -> Value {
        json!({"type":"response.created","response":{"id":id}})
    }

    fn ack(receipt: &Value, call: &str) -> Value {
        json!({"type":"conversation.item.created","item":{
            "id":receipt["item"]["id"], "type":"function_call_output", "call_id":call
        }})
    }

    #[test]
    fn waits_for_exact_ack_and_retires_call_ids() {
        let now = Instant::now();
        let mut state = Feedback::default();
        state.receive(&created("original"), now);
        state.stage("call_1".into(), now);
        let receipt = state.next(now).unwrap();
        assert_eq!(receipt["type"], "conversation.item.create");
        assert_eq!(receipt["item"]["output"], RESULT);
        assert!(state.next(now).is_none());
        let unrelated = json!({"type":"conversation.item.created","item":{
            "id":"unrelated", "type":"function_call_output", "call_id":"call_1"
        }});
        assert!(!state.receive(&unrelated, now));
        assert!(state.next(now).is_none());

        let exact = ack(&receipt, "call_1");
        assert!(!state.receive(&exact, now));
        assert_eq!(state.next(now).unwrap()["type"], "response.create");
        assert!(!state.receive(&exact, now));
        assert!(state.next(now).is_none());
        assert!(!state.receive(&created("original"), now));
        assert!(!state.receive(&created("continuation"), now));
        assert!(state.receive(
            &json!({"type":"response.done","response":{
                "id":"continuation","status":"completed","output":[{"type":"message"}],
            }}),
            now
        ));
        state.stage("call_1".into(), now);
        assert!(state.next(now).is_none());
        state.stage("call_2".into(), now);
        assert_eq!(state.next(now).unwrap()["item"]["call_id"], "call_2");
    }

    #[test]
    fn never_continues_after_mismatch_timeout_or_competing_turn() {
        let now = Instant::now();
        for interrupted in [
            json!({"type":"input_audio_buffer.speech_started"}),
            created("competing"),
            json!({"type":"input_audio_buffer.committed"}),
            json!({"type":"conversation.item.created","item":{"type":"message","role":"user"}}),
        ] {
            let mut state = Feedback::default();
            state.stage("call_1".into(), now);
            let receipt = state.next(now).unwrap();
            state.receive(&ack(&receipt, "call_1"), now);
            state.receive(&interrupted, now);
            assert!(state.next(now).is_none());
            assert!(!state.stopped());
        }

        let mut state = Feedback::default();
        state.stage("call_1".into(), now);
        let receipt = state.next(now).unwrap();
        state.receive(&ack(&receipt, "wrong_call"), now);
        state.receive(&ack(&receipt, "call_1"), now);
        assert!(state.next(now).is_none());

        let mut state = Feedback::default();
        state.stage("call_1".into(), now);
        let receipt = state.next(now).unwrap();
        state.receive(&ack(&receipt, "call_1"), now);
        state.receive(&ack(&receipt, "wrong_call"), now);
        assert!(state.next(now).is_none());

        let mut state = Feedback::default();
        state.stage("call_1".into(), now);
        let receipt = state.next(now).unwrap();
        state.receive(&ack(&receipt, "call_1"), now + ACK_TIMEOUT);
        assert!(state.next(now + ACK_TIMEOUT).is_none());

        let mut state = Feedback::default();
        state.receive(&json!({"type":"input_audio_buffer.speech_started"}), now);
        state.stage("while_speaking".into(), now);
        assert!(state.next(now).is_none());
        state.receive(&json!({"type":"input_audio_buffer.speech_stopped"}), now);
        state.stage("after_speaking".into(), now);
        assert_eq!(
            state.next(now).unwrap()["item"]["call_id"],
            "after_speaking"
        );
    }

    #[test]
    fn closes_an_in_flight_follow_up_on_speech_or_another_tool() {
        let now = Instant::now();
        let mut state = Feedback::default();
        state.stage("call_1".into(), now);
        let receipt = state.next(now).unwrap();
        state.receive(&ack(&receipt, "call_1"), now);
        assert_eq!(state.next(now).unwrap()["type"], "response.create");
        assert!(!state.receive(&created("continuation"), now));
        let ending = json!({"type":"response.done","response":{
            "id":"continuation","status":"completed","output":[{"type":"function_call"}],
        }});
        let mut overlaps = state;
        assert!(!overlaps.receive(&ending, now));
        assert!(overlaps.stopped());

        let mut state = Feedback::default();
        state.stage("call_1".into(), now);
        let receipt = state.next(now).unwrap();
        state.receive(&ack(&receipt, "call_1"), now);
        assert_eq!(state.next(now).unwrap()["type"], "response.create");
        state.receive(&json!({"type":"input_audio_buffer.speech_started"}), now);
        assert!(state.next(now).is_none());
        assert!(state.stopped());

        let mut state = Feedback::default();
        state.stage("call_1".into(), now);
        let receipt = state.next(now).unwrap();
        state.receive(&ack(&receipt, "call_1"), now);
        assert_eq!(state.next(now).unwrap()["type"], "response.create");
        state.receive(&ack(&receipt, "wrong_call"), now);
        assert!(state.stopped());
    }
}
