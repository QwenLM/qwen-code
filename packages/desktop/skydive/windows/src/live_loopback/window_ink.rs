use super::{run, Fixture, LivePeer, RTCDataChannel};
#[cfg(not(target_os = "windows"))]
use crate::live_line_ink::{WindowPreview, WindowUpdate};
use crate::{
    live_ink,
    live_line_ink::{Snapshot, Update},
};
use serde_json::{json, Value};
use std::time::Duration;
#[cfg(not(target_os = "windows"))]
use std::time::Instant;
use tokio::{sync::mpsc, time};

fn fixture() -> Fixture {
    Fixture {
        reserve_line_ink: true,
        window_ink: true,
        ..Fixture::default()
    }
}

#[cfg(not(target_os = "windows"))]
#[tokio::test]
async fn window_ink_loopback() {
    run(&[super::sample()], fixture()).await;
}

#[cfg(target_os = "windows")]
#[test]
#[ignore = "requires an interactive Windows desktop with Graphics Capture and DirectComposition"]
fn native_window_ink_loopback() {
    use crate::preview::ink_cutout_tests::FIXTURE_INK_SIZE;
    use windows::Win32::UI::HiDpi::{
        SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };

    crate::h264::with_media_foundation(|| {
        let frames = crate::h264::synthetic_annex_b(FIXTURE_INK_SIZE)?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let previous =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        assert!(!previous.0.is_null());
        runtime.block_on(run(&frames, fixture()));
        let _ = unsafe { SetThreadDpiAwarenessContext(previous) };
        Ok(())
    })
    .unwrap();
}

pub(super) async fn verify(
    caller: &mut LivePeer,
    channel: &RTCDataChannel,
    outbound: &mut mpsc::Receiver<Value>,
    binding: u64,
    #[cfg(target_os = "windows")] target: &crate::preview::ink_cutout_tests::FixtureWindow,
) {
    #[cfg(target_os = "windows")]
    let mut overlay = target.hosted_ink();
    #[cfg(not(target_os = "windows"))]
    let mut overlay = MemoryOverlay::default();
    #[cfg(not(target_os = "windows"))]
    let identity = overlay.identity();
    assert!(!overlay.visible());

    caller.allow_ink(true);
    let start = "skydive-lines/1\nPEN p\nPOINT p 2500 2500 650 0\n";
    send(channel, created("bound")).await;
    send(channel, delta("bound", "d1", start)).await;
    let first = snapshot(caller, 2, "bound", 1).await;
    #[cfg(target_os = "windows")]
    assert!(overlay.rejects_unverified(binding, &first));
    #[cfg(not(target_os = "windows"))]
    let mut verified_frame = Some(binding);
    #[cfg(not(target_os = "windows"))]
    let mut bind = |snapshot: &Snapshot| {
        verified_frame
            .take()
            .map(|id| WindowPreview::new(id, snapshot))
    };
    #[cfg(not(target_os = "windows"))]
    let mut preview = bind(&first).unwrap();
    #[cfg(not(target_os = "windows"))]
    let mut apply = |event: &Update, peer_ready| {
        match preview.update(binding, event, Instant::now(), peer_ready) {
            WindowUpdate::Draw(drawing) => {
                assert!(overlay.present(drawing, || preview.active_at(Instant::now(), peer_ready)));
                assert_eq!(overlay.drawing(), Some(drawing));
            }
            WindowUpdate::Retire => overlay.hide(),
            WindowUpdate::Ignore => {}
        }
        assert_eq!(overlay.identity(), identity);
        overlay.visible()
    };
    macro_rules! render {
        ($event:expr) => {{
            #[cfg(target_os = "windows")]
            {
                overlay.apply(
                    binding,
                    $event,
                    caller.can_publish(),
                    caller.interruptible_response(),
                )
            }
            #[cfg(not(target_os = "windows"))]
            {
                apply($event, caller.can_publish())
            }
        }};
    }
    assert!(render!(&Update::Preview(first)));
    #[cfg(target_os = "windows")]
    let first_window = {
        assert!(overlay.is_above_target());
        let first = overlay.identity().unwrap();
        assert!(overlay.follow_translation("bound").unwrap());
        assert_eq!(overlay.identity(), Some(first));
        first
    };
    send(
        channel,
        delta(
            "bound", "d2",
            "POINT p 7000 6500 800 18\nEND p\nLABEL 5100 4100 \"Export\"\nARROW 2500 3000 5100 4100\n",
        ),
    )
    .await;
    let second = snapshot(caller, 1, "bound", 2).await;
    assert_eq!(second.drawing.text.as_ref().unwrap().value, "Export");
    assert!(second.drawing.arrow.is_some());
    let replay = Update::Preview(second);
    assert!(render!(&replay));
    #[cfg(target_os = "windows")]
    {
        assert_eq!(overlay.identity(), Some(first_window));
        let Update::Preview(updated) = &replay else {
            unreachable!()
        };
        assert_eq!(overlay.drawing(), Some(&updated.drawing));
    }

    assert_eq!(caller.interruptible_response(), Some("bound"));
    assert!(!render!(&Update::Clear));
    assert!(caller.cancel_response("bound", || true).await.unwrap());
    let cancel = time::timeout(Duration::from_secs(2), outbound.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cancel["type"], "response.cancel");
    assert!(cancel.get("response_id").is_none());
    assert!(!render!(&replay));

    send(channel, delta("bound", "late", "BOX 1100 1100 9000 9000\n")).await;
    caller.wait_for_test_events(1).await;
    let updates = caller.read_updates().unwrap();
    assert!(updates.ink.is_none() && !updates.response_cancelled);
    assert!(!render!(&replay));
    send(
        channel,
        json!({"type":"response.done","response":{"id":"bound","status":"cancelled"}}),
    )
    .await;
    caller.wait_for_test_events(1).await;
    assert!(caller.read_updates().unwrap().response_cancelled);

    caller.allow_ink(true);
    send(
        channel,
        delta("bound", "after-cancel", "BOX 1200 1200 8000 8000\n"),
    )
    .await;
    send(
        channel,
        json!({"type":"response.done","response":{"id":"bound","status":"completed"}}),
    )
    .await;
    caller.wait_for_test_events(2).await;
    assert!(caller.read_updates().unwrap().ink.is_none());
    assert!(!render!(&replay));

    send(channel, created("unbound")).await;
    send(channel, delta("unbound", "d1", start)).await;
    let unmatched = snapshot(caller, 2, "unbound", 1).await;
    #[cfg(not(target_os = "windows"))]
    assert!(bind(&unmatched).is_none());
    let replacement = Update::Preview(unmatched);
    assert!(!render!(&replacement));
    #[cfg(target_os = "windows")]
    {
        assert!(!overlay.apply(binding + 1, &replay, caller.can_publish(), Some("bound")));
        assert!(overlay.apply(
            binding + 1,
            &replacement,
            caller.can_publish(),
            caller.interruptible_response()
        ));
        assert!(overlay.apply(
            binding,
            &Update::Clear,
            caller.can_publish(),
            caller.interruptible_response()
        ));
        overlay.revoke_capture("unbound");
        assert!(!overlay.visible());
        assert!(!overlay.apply(
            binding + 1,
            &replacement,
            caller.can_publish(),
            caller.interruptible_response()
        ));
    }
}

async fn snapshot(caller: &mut LivePeer, count: usize, response: &str, points: usize) -> Snapshot {
    caller.wait_for_test_events(count).await;
    let Some(live_ink::Update::LinePreview(snapshot)) = caller.read_updates().unwrap().ink else {
        panic!("no provisional drawing on the selected DataChannel");
    };
    assert_eq!(snapshot.response, response);
    assert_eq!(snapshot.drawing.stroke.as_ref().unwrap().len(), points);
    assert!(!snapshot.completed);
    snapshot
}

async fn send(channel: &RTCDataChannel, event: Value) {
    channel.send_text(event.to_string()).await.unwrap();
}

fn created(id: &str) -> Value {
    json!({"type":"response.created","response":{"id":id}})
}

fn delta(id: &str, seq: &str, text: &str) -> Value {
    json!({"type":"response.text.delta","response_id":id,"item_id":"ink-item",
        "event_id":seq,"output_index":0,"content_index":0,"delta":text})
}

#[cfg(not(target_os = "windows"))]
use crate::picture_model::Drawing;

#[cfg(not(target_os = "windows"))]
#[derive(Default)]
struct MemoryOverlay(Option<Drawing>);

#[cfg(not(target_os = "windows"))]
impl MemoryOverlay {
    fn present(&mut self, drawing: &Drawing, mut active: impl FnMut() -> bool) -> bool {
        if !active() {
            self.hide();
            return false;
        }
        self.0 = Some(drawing.clone());
        true
    }

    fn hide(&mut self) {
        self.0 = None;
    }

    fn visible(&self) -> bool {
        self.0.is_some()
    }

    fn drawing(&self) -> Option<&Drawing> {
        self.0.as_ref()
    }

    fn identity(&self) -> usize {
        self as *const Self as usize
    }
}
