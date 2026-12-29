use super::{run, sample, Fixture};
use crate::{
    action_batch::{Action, ActionBatch},
    live_peer::LivePeer,
    task_store::{ActionReceipt, ActionState, Outcome, Store},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    time::{Duration, Instant},
};
use tokio::{sync::mpsc, time};
use uuid::Uuid;
use webrtc::{
    data_channel::{data_channel_state::RTCDataChannelState, RTCDataChannel},
    peer_connection::RTCPeerConnection,
};

#[cfg(target_os = "windows")]
use crate::action_fixture::Editor;

const HEADER: &str = "skydive-lines/1\n";
const RESPONSE: &str = "draft-response";
const ITEM: &str = "draft-item";
const OBSERVATION: &str = "synthetic-window-frame-1";
const INITIAL: &str = "Draft: ";
const FIRST: Uuid = Uuid::from_u128(1);
const SECOND: Uuid = Uuid::from_u128(2);
const BATCH: Uuid = Uuid::from_u128(10);
const WORKSPACE: &str = "windows-streaming-draft-fixture";

#[tokio::test]
async fn direct_draft_applies_one_segment_and_returns_durable_receipts() {
    run(
        &[sample()],
        Fixture {
            stream_draft: true,
            ..Default::default()
        },
    )
    .await;
}

pub(super) async fn reject_alternate(peer: &mut LivePeer, server: &RTCPeerConnection) {
    let alternate = server.create_data_channel("txt", None).await.unwrap();
    time::timeout(Duration::from_secs(2), async {
        while alternate.ready_state() != RTCDataChannelState::Open {
            time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    alternate
        .send_text(profile("skydive.fixture.draft.ready").to_string())
        .await
        .unwrap();
    peer.wait_for_test_events(1).await;
    assert!(peer.next_draft_fixture_event().await.is_err());
    alternate.close().await.unwrap();
}

pub(super) async fn verify(
    peer: &mut LivePeer,
    model: &RTCDataChannel,
    outbound: &mut mpsc::Receiver<Value>,
) {
    let expected = format!("{INITIAL}会议纪要");
    let editor = Editor::new(INITIAL).unwrap();
    let directory = StoreDirectory::new();
    let store = directory.open();
    let task = store.begin_live(BATCH.to_string()).unwrap();
    let mut batch = ActionBatch::new(&store, task.clone());
    let mut stream = Segments::default();
    let permit = peer.publish_permit().unwrap();

    let open = profile("skydive.fixture.draft.open");
    peer.send_draft_fixture_event(&open).await.unwrap();
    assert_eq!(received(outbound).await, open);
    for event in [
        profile("skydive.fixture.draft.ready"),
        json!({"type":"response.created","response":{"id":RESPONSE}}),
    ] {
        assert!(stream
            .receive(&deliver(peer, model, event).await)
            .unwrap()
            .is_none());
    }
    let first_line = r#"TYPE e12 "会议纪要""#;
    let prefix = format!("{HEADER}TYPE e12 \"会议");
    let tail = delta(2, "纪要\"\n");
    for event in [delta(1, &prefix), tail.clone(), tail] {
        assert!(stream
            .receive(&deliver(peer, model, event).await)
            .unwrap()
            .is_none());
    }
    assert!(editor.matches(INITIAL));
    assert!(store.action_receipts(&task).unwrap().is_empty());

    let first = commit(FIRST, 1, first_line);
    let mut mismatched = first.clone();
    mismatched["observation_ref"] = json!("other-frame");
    let mut mismatch = stream.clone();
    assert!(mismatch
        .receive(&deliver(peer, model, mismatched).await)
        .is_err());
    assert!(mismatch.receive(&first).unwrap().is_none());
    let mut wrong_bytes = first.clone();
    wrong_bytes["line"] = json!(r#"TYPE e12 "其他内容""#);
    assert!(stream
        .clone()
        .receive(&deliver(peer, model, wrong_bytes).await)
        .is_err());
    let action = stream
        .receive(&deliver(peer, model, first.clone()).await)
        .unwrap()
        .unwrap();
    assert!(batch.enqueue(action).unwrap());
    let observed = batch
        .dispatch(
            || permit() && stream.current() && editor.matches(INITIAL),
            |text| editor.append(INITIAL, text),
        )
        .unwrap()
        .unwrap();
    assert_eq!(observed.state, ActionState::Observed);
    assert!(editor.matches(&expected));
    assert!(stream
        .receive(&deliver(peer, model, first).await)
        .unwrap()
        .is_none());

    let second_line = r#"TYPE e12 " 第二段""#;
    assert!(stream
        .receive(&deliver(peer, model, delta(3, &format!("{second_line}\n"))).await)
        .unwrap()
        .is_none());
    let second = stream
        .receive(&deliver(peer, model, commit(SECOND, 2, second_line)).await)
        .unwrap()
        .unwrap();
    assert!(batch.enqueue(second).unwrap());
    let cutoff = batch.control().revoke();
    stream.closed = true;
    assert_eq!(cutoff, 2);
    let nack = json!({
        "type":"input.nack", "sessionEpoch":1, "taskRevision":task.revision, "batchId":BATCH.to_string(),
        "oldControlEpoch":1, "newControlEpoch":2, "cutoffSeq":cutoff, "reason":"user_input",
    });
    peer.send_draft_fixture_event(&nack).await.unwrap();
    assert_eq!(received(outbound).await, nack);
    let skipped = batch
        .dispatch(
            || editor.matches(&expected),
            |_| panic!("Revoked segment reached the editor"),
        )
        .unwrap()
        .unwrap();
    assert_eq!(skipped.state, ActionState::Skipped);

    let late = r#"TYPE e12 "第三段""#;
    for event in [
        delta(4, &format!("{late}\n")),
        commit(Uuid::from_u128(3), 3, late),
        json!({"type":"response.done", "response":{"id":RESPONSE,"status":"cancelled"}}),
    ] {
        assert!(stream
            .receive(&deliver(peer, model, event).await)
            .unwrap()
            .is_none());
    }
    assert!(editor.matches(&expected));
    batch.finish(Outcome::Interrupted).unwrap();
    drop(batch);
    drop(store);
    let durable = directory.open().action_receipts(&task).unwrap();
    assert_eq!(durable, [observed, skipped]);
    let receipts = json!({
        "type":"action.receipts", "sessionEpoch":1, "taskRevision":task.revision, "batchId":BATCH.to_string(),
        "controlEpoch":1, "receiptVersion":1, "receipts":durable.iter().map(receipt).collect::<Vec<_>>(),
    });
    peer.send_draft_fixture_event(&receipts).await.unwrap();
    assert_eq!(received(outbound).await, receipts);
    assert!(outbound.try_recv().is_err());
}

#[derive(Clone, Default)]
struct Segments {
    confirmed: bool,
    deadline: Option<Instant>,
    closed: bool,
    header_read: bool,
    buffered: String,
    received_bytes: usize,
    deltas: HashMap<Uuid, String>,
    committed: HashMap<Uuid, (i64, String)>,
}

impl Segments {
    fn current(&self) -> bool {
        !self.closed
            && self
                .deadline
                .is_some_and(|deadline| Instant::now() < deadline)
    }

    fn receive(&mut self, event: &Value) -> Result<Option<Action>, &'static str> {
        if self.closed {
            return Ok(None);
        }
        let result = self.handle(event);
        if result.is_err() {
            self.closed = true;
        }
        result
    }

    fn handle(&mut self, event: &Value) -> Result<Option<Action>, &'static str> {
        match event["type"].as_str() {
            Some("skydive.fixture.draft.ready")
                if !self.confirmed && *event == profile("skydive.fixture.draft.ready") =>
            {
                self.confirmed = true;
            }
            Some("response.created")
                if self.confirmed
                    && self.deadline.is_none()
                    && event["response"]["id"] == RESPONSE =>
            {
                self.deadline = Some(Instant::now() + Duration::from_secs(15));
            }
            Some("response.text.delta" | "skydive.fixture.segment.committed")
                if self.current()
                    && event["response_id"] == RESPONSE
                    && event["item_id"] == ITEM =>
            {
                if event["type"] == "response.text.delta" {
                    self.append(event)?;
                } else {
                    return self.seal(event);
                }
            }
            Some(
                "response.done"
                | "input_audio_buffer.speech_started"
                | "input_audio_buffer.committed",
            ) => {
                self.closed = true;
            }
            _ => return Err("unexpected draft event"),
        }
        Ok(None)
    }

    fn append(&mut self, event: &Value) -> Result<(), &'static str> {
        let id = parse_id(&event["event_id"])?;
        let text = event["delta"]
            .as_str()
            .filter(|text| !text.is_empty())
            .ok_or("empty delta")?;
        if event["output_index"].as_u64() != Some(0) || event["content_index"].as_u64() != Some(0) {
            return Err("wrong text item");
        }
        if let Some(prior) = self.deltas.get(&id) {
            return if prior == text {
                Ok(())
            } else {
                Err("conflicting delta")
            };
        }
        if self.deltas.len() >= 512 || self.received_bytes + text.len() > 8_192 {
            return Err("draft budget exceeded");
        }
        self.deltas.insert(id, text.into());
        self.received_bytes += text.len();
        self.buffered.push_str(text);
        if self.buffered.split('\n').any(|line| line.len() > 512) {
            return Err("line budget exceeded");
        }
        if !self.header_read && self.buffered.contains('\n') {
            let rest = self
                .buffered
                .strip_prefix(HEADER)
                .ok_or("draft header mismatch")?;
            self.buffered = rest.into();
            self.header_read = true;
        }
        Ok(())
    }

    fn seal(&mut self, event: &Value) -> Result<Option<Action>, &'static str> {
        if event["observation_ref"] != OBSERVATION {
            return Err("observation mismatch");
        }
        let id = parse_id(&event["command_id"])?;
        let sequence = event["sequence"]
            .as_i64()
            .filter(|n| (1..=96).contains(n))
            .ok_or("invalid sequence")?;
        let line = event["line"].as_str().ok_or("missing committed line")?;
        if let Some((prior_seq, prior_line)) = self.committed.get(&id) {
            return if *prior_seq == sequence && prior_line == line {
                Ok(None)
            } else {
                Err("conflicting commit")
            };
        }
        if !self.header_read
            || sequence != self.committed.len() as i64 + 1
            || self.buffered.split_once('\n').map(|(head, _)| head) != Some(line)
        {
            return Err("commit must match the next complete line");
        }
        let text = line.strip_prefix("TYPE e12 ").ok_or("unexpected command")?;
        let text = serde_json::from_str::<String>(text).map_err(|_| "invalid draft text")?;
        self.buffered.drain(..=line.len());
        self.committed.insert(id, (sequence, line.into()));
        Ok(Some(Action { id, sequence, text }))
    }
}

fn parse_id(value: &Value) -> Result<Uuid, &'static str> {
    value
        .as_str()
        .and_then(|text| Uuid::parse_str(text).ok())
        .ok_or("invalid event ID")
}

fn profile(kind: &str) -> Value {
    json!({
        "type":kind,"protocol":HEADER.trim_end(),"response_id":RESPONSE,
        "item_id":ITEM,"observation_ref":OBSERVATION,
    })
}

fn delta(id: u128, text: &str) -> Value {
    json!({
        "type":"response.text.delta","response_id":RESPONSE,"item_id":ITEM,
        "event_id":Uuid::from_u128(id).to_string(),"output_index":0,"content_index":0,"delta":text,
    })
}

fn commit(id: Uuid, sequence: i64, line: &str) -> Value {
    json!({
        "type":"skydive.fixture.segment.committed","response_id":RESPONSE,"item_id":ITEM,
        "observation_ref":OBSERVATION,"line":line,"command_id":id.to_string(),"sequence":sequence,
    })
}

fn receipt(value: &ActionReceipt) -> Value {
    let disposition = match value.state {
        ActionState::Observed => "observed",
        ActionState::Skipped => "skipped",
        other => panic!("Unexpected receipt state {other:?}"),
    };
    json!({"commandId":value.id.to_string(),"seq":value.sequence,"disposition":disposition})
}

async fn deliver(peer: &mut LivePeer, model: &RTCDataChannel, event: Value) -> Value {
    model.send_text(event.to_string()).await.unwrap();
    let received = peer.next_draft_fixture_event().await.unwrap();
    assert_eq!(received, event);
    received
}

async fn received(outbound: &mut mpsc::Receiver<Value>) -> Value {
    time::timeout(Duration::from_secs(2), outbound.recv())
        .await
        .unwrap()
        .unwrap()
}

struct StoreDirectory(PathBuf);

impl StoreDirectory {
    fn new() -> Self {
        #[cfg(target_os = "windows")]
        let path = crate::task_vault::action_fixture_directory().unwrap();
        #[cfg(not(target_os = "windows"))]
        let path = {
            let nonce = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap();
            let path = std::env::temp_dir().join(format!(
                "skydive-live-draft-{}-{}",
                std::process::id(),
                nonce.as_nanos()
            ));
            fs::create_dir(&path).unwrap();
            path
        };
        Self(path)
    }

    fn open(&self) -> Store {
        Store::open(&self.0.join("draft.sqlite3"), WORKSPACE.into()).unwrap()
    }
}

impl Drop for StoreDirectory {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            assert!(
                std::thread::panicking(),
                "Could not remove the draft fixture store: {error}"
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
struct Editor(std::cell::RefCell<String>);

#[cfg(not(target_os = "windows"))]
impl Editor {
    fn new(prefix: &str) -> Result<Self, std::convert::Infallible> {
        Ok(Self(std::cell::RefCell::new(prefix.into())))
    }

    fn matches(&self, expected: &str) -> bool {
        *self.0.borrow() == expected
    }

    fn append(&self, before: &str, text: &str) -> bool {
        self.0.borrow_mut().push_str(text);
        self.matches(&format!("{before}{text}"))
    }
}
