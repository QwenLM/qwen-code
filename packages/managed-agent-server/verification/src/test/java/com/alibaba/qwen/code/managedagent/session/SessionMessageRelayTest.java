package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.CallerThreadPool;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionMessageRelayStore;
import com.alibaba.qwen.code.managedagent.repository.SessionMessageRelayStore.Lineage;
import com.alibaba.qwen.code.managedagent.repository.SessionMessageRelayStore.MessageRow;
import com.alibaba.qwen.code.managedagent.repository.SessionMessageRelayStore.PendingMessage;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.mockito.Mockito;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.repository.SessionMessageRelayStore.MAX_ATTEMPTS;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** The message relay's state machine against recorded harness calls. */
class SessionMessageRelayTest {
    private static final String TENANT = "tenant-messages";
    private static final String PARENT = UUID.randomUUID().toString();
    private static final String CHILD = UUID.randomUUID().toString();
    private static final String MESSAGE = "msg_1";
    private static final byte[] CONTENT = "also check the tests"
            .getBytes(StandardCharsets.UTF_8);

    private JdbcSessionMessageRelayStore store;
    private JdbcChildResultRelayStore records;
    private RecordingHarness harness;
    private SessionMessageRelay relay;
    private AtomicReference<MessageRow> row;
    private AtomicReference<PendingMessage> pending;
    private final ObjectMapper mapper = new ObjectMapper();

    /** One recorded message operation: the Session it went to, and its body. */
    private record Call(String sessionId, Map<String, Object> body) {
        String kind() {
            return (String) body.get("kind");
        }
    }

    private static final class RecordingHarness implements HarnessConnector {
        final List<Call> calls = new CopyOnWriteArrayList<>();
        volatile String refuseKind;
        volatile String refuseCode;
        volatile String refuseSecondKind;
        /** The settled body a verb comes back with (the execute reply). */
        volatile Object reply;
        volatile boolean available = true;

        @Override
        public boolean isAvailable() {
            return available;
        }

        @Override
        public Attachment createOrLoad(String tenantId, String sessionId,
                boolean loadExisting) {
            return new Attachment("boot");
        }

        @Override
        public HarnessConnector.Admission submit(String tenantId,
                String sessionId, String promptId,
                List<Map<String, Object>> input, String payloadDigest) {
            throw new UnsupportedOperationException();
        }

        @Override
        public SourceStream stream(String tenantId, String sessionId,
                long lastEventId, String eventEpoch) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void cancel(String tenantId, String sessionId) {
        }

        @Override
        public void rename(String tenantId, String sessionId, String title) {
        }

        @Override
        public String closeSession(String tenantId, String sessionId) {
            return "boot";
        }

        @Override
        public Map<String, Object> runMessageOperation(String tenantId,
                String sessionId, Map<String, Object> body) {
            if (refuseKind != null && refuseKind.equals(body.get("kind"))
                    || refuseSecondKind != null
                            && refuseSecondKind.equals(body.get("kind"))) {
                throw refusal(refuseCode);
            }
            calls.add(new Call(sessionId, Map.copyOf(body)));
            return reply == null ? Map.of() : Map.of("reply", reply);
        }

        static HarnessHttpFailure refusal(String code) {
            String body = "{\"code\":\"" + code + "\"}";
            return new HarnessHttpFailure("runMessageOperation failed with HTTP 409: " + body, null, 409,
                    body, Map.of("code", code));
        }
    }

    private void relayOn(ThreadPoolExecutor pool) {
        relayOn(pool, 10_000);
    }

    private void relayOn(ThreadPoolExecutor pool, long renewMillis) {
        stopRenewals();
        relay = new SessionMessageRelay(store, records, harness, mapper, pool,
                () -> 1_000L, renewMillis);
    }

    @AfterEach
    void stopRenewals() {
        if (relay != null) {
            relay.stopRenewals();
        }
    }

    @BeforeEach
    void setUp() {
        store = mock(JdbcSessionMessageRelayStore.class);
        records = mock(JdbcChildResultRelayStore.class);
        harness = new RecordingHarness();
        relayOn(new CallerThreadPool());
        row = new AtomicReference<>(new MessageRow(TENANT, PARENT, MESSAGE,
                null, "relaying", "owner", 31_000L, 0, 0, null));
        pending = new AtomicReference<>(new PendingMessage(TENANT, PARENT,
                PARENT, MESSAGE, "session_message", "planned", "resource-message"));
        when(store.findPendingMessages(anyString(),
                Mockito.anyInt())).thenAnswer(ignored -> List.of(pending.get()));
        when(store.claim(anyString(), anyString(), anyString(), anyString(),
                anyLong(), anyLong())).thenAnswer(ignored -> row.get());
        Mockito.doAnswer(args -> {
            MessageRow before = row.get();
            row.set(new MessageRow(before.tenantId(),
                            before.senderSessionId(), before.messageId(),
                            args.getArgument(3), args.getArgument(2),
                            before.claimedBy(), before.claimedUntil(),
                            before.attempts(), args.getArgument(4),
                            before.lastError()));
            return null;
        }).when(store).advance(any(MessageRow.class), anyString(),
                        anyString(), any(), anyLong(), anyLong(), anyLong());
        Mockito.doAnswer(args -> {
            MessageRow before = row.get();
            row.set(new MessageRow(before.tenantId(),
                            before.senderSessionId(), before.messageId(),
                            before.targetSessionId(), args.getArgument(2),
                            null, 0, before.attempts(), before.nextRetryAt(),
                            args.getArgument(3)));
            return null;
        }).when(store).classify(any(MessageRow.class), anyString(),
                        anyString(), any(), anyLong());
        Mockito.doAnswer(args -> {
            MessageRow before = row.get();
            row.set(new MessageRow(before.tenantId(),
                            before.senderSessionId(), before.messageId(),
                            before.targetSessionId(), before.state(),
                            before.claimedBy(), before.claimedUntil(),
                            before.attempts() + 1, args.getArgument(2),
                            args.getArgument(3)));
            return null;
        }).when(store).defer(any(MessageRow.class), anyString(),
                        anyLong(), any(), anyLong(), anyLong());
        when(store.currentRecord(anyString(), anyString(), anyString(), anyString()))
                .thenAnswer(ignored -> new JdbcSessionMessageRelayStore
                        .CurrentRecord(pending.get().deliveryState(),
                                "resource-message"));
        when(records.sessionStatus(TENANT, PARENT)).thenReturn("ACTIVE");
        when(records.sessionStatus(TENANT, CHILD)).thenReturn("ACTIVE");
        when(records.readResourceBytes(TENANT, PARENT, "resource-content"))
                .thenReturn(CONTENT);
        body("to_child", PARENT, null);
        childRun("running", CHILD);
        task("RUNNING", "epoch-1");
    }

    /** The child Session's first Turn: its task, admitted once it has an
     * epoch. */
    private void task(String status, String epoch) {
        task(status, epoch != null, epoch);
    }

    private void task(String status, boolean submissionAttempted,
            String epoch) {
        when(records.firstTurn(TENANT, CHILD)).thenReturn(
                new JdbcChildResultRelayStore.TurnLine("turn-1", status, null,
                        null, submissionAttempted, epoch));
    }

    private void body(String route, String sender, String target) {
        when(records.readResourceBytes(TENANT, sender, "resource-content")).thenReturn(CONTENT);
        when(records.readResource(TENANT, sender, "resource-message")).thenReturn(
                "{\"direction\":\"outbound\",\"messageId\":\"" + MESSAGE
                        + "\",\"route\":\"" + route
                        + "\",\"childRunId\":\"run-1\",\"senderSessionId\":\""
                        + sender + "\",\"targetSessionId\":"
                        + (target == null ? "null" : "\"" + target + "\"")
                        + ",\"contentRef\":{\"resourceId\":"
                        + "\"resource-content\"},\"contentDigest\":\"d1\"}");
    }

    private void childRun(String state, String childSessionId) {
        childRun(state, childSessionId, false);
    }

    private void childRun(String state, String childSessionId,
            boolean stopRequested) {
        when(records.childRunBody(TENANT, PARENT, "run-1")).thenReturn(json(
                "{\"childSessionId\":" + (childSessionId == null ? "null"
                        : "\"" + childSessionId + "\"")
                        + ",\"stopRequested\":" + stopRequested
                        + ",\"run\":{\"state\":\"" + state + "\"}}"));
    }

    private JsonNode json(String text) {
        try {
            return mapper.readTree(text);
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }

    private List<String> kinds() {
        return harness.calls.stream().map(Call::kind).toList();
    }

    @Test
    void handsAMessageToItsAttachedChildAndNamesTheReceipt() {
        relay.scan();
        assertThat(kinds()).containsExactly("handover", "receive",
                "accepted");
        assertThat(harness.calls.get(0).sessionId()).isEqualTo(PARENT);
        assertThat(harness.calls.get(0).body().get("targetSessionId"))
                .isEqualTo(CHILD);
        Call receive = harness.calls.get(1);
        assertThat(receive.sessionId()).isEqualTo(CHILD);
        assertThat(receive.body()).containsEntry("route", "to_child")
                .containsEntry("childRunId", "run-1")
                .containsEntry("senderSessionId", PARENT)
                .containsEntry("contentDigest", "d1")
                .containsEntry("contentBase64",
                        Base64.getEncoder().encodeToString(CONTENT));
        assertThat(harness.calls.get(2).body().get("inputId"))
                .isEqualTo("msg_1:message");
        assertThat(row.get().state()).isEqualTo("delivered");
        assertThat(row.get().targetSessionId()).isEqualTo(CHILD);
    }

    @Test
    void anInstanceWithoutAHarnessLeavesTheLedgerAlone() {
        harness.available = false;
        relay.scan();
        assertThat(harness.calls).isEmpty();
        verify(store, never()).findPendingMessages(anyString(),
                Mockito.anyInt());
        verify(store, never()).claim(anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyLong());
    }

    @Test
    void holdsAMessageUntilItsChildAttaches() {
        childRun("running", null);
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        verify(store).scheduleRetry(any(MessageRow.class), anyString(),
                anyLong(), anyLong(), anyLong());
    }

    // The run attaches with its Runtime binding, before the coordinator
    // submits the task: a message received then would run without it.
    @Test
    void holdsAMessageUntilItsChildsTaskIsAdmitted() {
        when(records.firstTurn(TENANT, CHILD)).thenReturn(null);
        relay.scan();
        task("ACCEPTED", null);
        relay.scan();
        task("CANCELLING", null);
        relay.scan();
        // A submission attempted is not an admission: its reply may still
        // be on the way, and the receipt would beat the task to the Session.
        task("ACCEPTED", true, null);
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        verify(store, Mockito.times(4)).scheduleRetry(any(MessageRow.class),
                anyString(), anyLong(), anyLong(), anyLong());
        task("RUNNING", "epoch-1");
        relay.scan();
        assertThat(kinds()).containsExactly("handover", "receive",
                "accepted");
    }

    @Test
    void cancelsAMessageWhoseChildsTaskEndedUnadmitted() {
        task("FAILED", true, null);
        relay.scan();
        assertThat(kinds()).containsExactly("cancelled");
        assertThat(row.get().state()).isEqualTo("done");
        assertThat(row.get().lastError())
                .isEqualTo("child task ended before its admission");
    }

    @Test
    void cancelsAMessageWhoseChildsTaskWasCancelledUnadmitted() {
        task("CANCELLED", null);
        relay.scan();
        assertThat(kinds()).containsExactly("cancelled");
        assertThat(row.get().state()).isEqualTo("done");
    }

    // The hold keys on the admission, not on the task still running: an
    // admitted task that already ended takes the message as its next turn.
    @Test
    void handsAMessageToAChildWhoseAdmittedTaskEnded() {
        task("FAILED", "epoch-1");
        relay.scan();
        assertThat(kinds()).containsExactly("handover", "receive",
                "accepted");
    }

    @Test
    void cancelsAMessageWhoseRunEndedBeforeTheHandover() {
        childRun("settled", CHILD);
        relay.scan();
        assertThat(kinds()).containsExactly("cancelled");
        assertThat(row.get().state()).isEqualTo("done");
    }

    @Test
    void cancelsAMessageWhoseTargetIsNoLongerActive() {
        when(records.sessionStatus(TENANT, CHILD)).thenReturn("CLOSED");
        relay.scan();
        assertThat(kinds()).containsExactly("cancelled");
        assertThat(row.get().state()).isEqualTo("done");
    }

    /** An older message of the sender, still owing its handover. */
    private void olderOwed(String sender, String route, String childRunId) {
        when(store.olderOwedMessages(TENANT, sender, MESSAGE))
                .thenReturn(List.of("resource-older"));
        when(records.readResource(TENANT, sender, "resource-older"))
                .thenReturn("{\"direction\":\"outbound\",\"route\":\""
                        + route + "\",\"childRunId\":\"" + childRunId
                        + "\"}");
    }

    // One run's messages pass in send order: a younger one handed over
    // while an older one's receive is retried would run first.
    @Test
    void holdsAMessageBehindAnOlderOneToTheSameRun() {
        olderOwed(PARENT, "to_child", "run-1");
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        verify(store).scheduleRetry(any(MessageRow.class), anyString(),
                Mockito.eq(5_000L), anyLong(), anyLong());
        when(store.olderOwedMessages(TENANT, PARENT, MESSAGE))
                .thenReturn(List.of());
        relay.scan();
        assertThat(kinds()).containsExactly("handover", "receive",
                "accepted");
    }

    // An older body that cannot be read (not yet, or not JSON) cannot prove
    // its run: the younger message holds as behind one to its own run, and
    // the fault in the other message's read costs it no attempt.
    @Test
    void holdsBehindAnOlderMessageWhoseBodyCannotBeRead() {
        when(store.olderOwedMessages(TENANT, PARENT, MESSAGE))
                .thenReturn(List.of("resource-older"));
        for (String unreadable : new String[] {null, "not json {"}) {
            when(records.readResource(TENANT, PARENT, "resource-older"))
                    .thenReturn(unreadable);
            relay.scan();
        }
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        verify(store, Mockito.times(2)).scheduleRetry(any(MessageRow.class),
                anyString(), Mockito.eq(5_000L), anyLong(), anyLong());
        verify(store, never()).defer(any(MessageRow.class), anyString(),
                anyLong(), any(), anyLong(), anyLong());
    }

    // The store reads per sender, across runs: the match can sit behind
    // older messages to other runs.
    @Test
    void holdsBehindAnyOfSeveralOlderMessages() {
        when(store.olderOwedMessages(TENANT, PARENT, MESSAGE))
                .thenReturn(List.of("resource-other-run", "resource-older"));
        when(records.readResource(TENANT, PARENT, "resource-other-run"))
                .thenReturn("{\"direction\":\"outbound\","
                        + "\"route\":\"to_child\",\"childRunId\":\"run-2\"}");
        when(records.readResource(TENANT, PARENT, "resource-older"))
                .thenReturn("{\"direction\":\"outbound\","
                        + "\"route\":\"to_child\",\"childRunId\":\"run-1\"}");
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
    }

    @Test
    void neverHoldsAMessageBehindOneToAnotherRun() {
        olderOwed(PARENT, "to_child", "run-2");
        relay.scan();
        assertThat(kinds()).containsExactly("handover", "receive",
                "accepted");
    }

    @Test
    void holdsAChildMessageBehindAnOlderOneToItsParent() {
        row.set(new MessageRow(TENANT, CHILD, MESSAGE, null, "relaying",
                "owner", 31_000L, 0, 0, null));
        pending.set(new PendingMessage(TENANT, CHILD, PARENT, MESSAGE,
                "session_message", "planned", "resource-message"));
        body("to_parent", CHILD, null);
        when(store.lineage(TENANT, CHILD))
                .thenReturn(new Lineage(PARENT, "run-1"));
        olderOwed(CHILD, "to_parent", "run-1");
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
    }

    // The order never holds what the run's end already decided.
    @Test
    void cancelsAMessageToAnEndedRunEvenBehindAnOlderOne() {
        olderOwed(PARENT, "to_child", "run-1");
        childRun("settled", CHILD);
        relay.scan();
        assertThat(kinds()).containsExactly("cancelled");
    }

    @Test
    void routesAChildMessageToItsRecordedParent() {
        row.set(new MessageRow(TENANT, CHILD, MESSAGE, null, "relaying",
                "owner", 31_000L, 0, 0, null));
        pending.set(new PendingMessage(TENANT, CHILD, PARENT, MESSAGE, "session_message", "planned",
                "resource-message"));
        body("to_parent", CHILD, null);
        when(store.lineage(TENANT, CHILD))
                .thenReturn(new Lineage(PARENT, "run-1"));
        relay.scan();
        assertThat(kinds()).containsExactly("handover", "receive",
                "accepted");
        assertThat(harness.calls.get(0).sessionId()).isEqualTo(CHILD);
        assertThat(harness.calls.get(1).sessionId()).isEqualTo(PARENT);
        assertThat(harness.calls.get(1).body().get("route"))
                .isEqualTo("to_parent");
    }

    /** The child still owes message work, which its stop is settling. */
    private void childOwesMessageWork(int pendingInputs) {
        when(records.hasSessionMessages(TENANT, CHILD)).thenReturn(true);
        when(records.journalTurns(TENANT, CHILD)).thenReturn(
                new JdbcChildResultRelayStore.JournalTurns(pendingInputs,
                        java.util.Set.of("msg_in:message"), 0L, null));
    }

    // H4f: while a stopped run's child still owes message work, none of its
    // own outbox steps may attach (and so load) it: they wait, and the
    // entry classifies once the stop closes the child.
    @Test
    void leavesAStoppedChildsOwnMessageToItsClose() {
        row.set(new MessageRow(TENANT, CHILD, MESSAGE, null, "relaying",
                "owner", 31_000L, 0, 0, null));
        pending.set(new PendingMessage(TENANT, CHILD, PARENT, MESSAGE, "session_message", "planned",
                "resource-message"));
        body("to_parent", CHILD, null);
        when(store.lineage(TENANT, CHILD))
                .thenReturn(new Lineage(PARENT, "run-1"));
        childRun("running", CHILD, true);
        childOwesMessageWork(1);
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        when(records.sessionStatus(TENANT, CHILD)).thenReturn("CLOSING");
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().state()).isEqualTo("orphaned");
    }

    // A stop that met a natural end owes no message work: the child relay
    // then waits on this very entry to settle the run, so the entry must go
    // on, never wait for a close that waits for it.
    @Test
    void handsOverAStoppedChildsMessageOnceNoMessageWorkIsOwed() {
        row.set(new MessageRow(TENANT, CHILD, MESSAGE, null, "relaying",
                "owner", 31_000L, 0, 0, null));
        pending.set(new PendingMessage(TENANT, CHILD, PARENT, MESSAGE, "session_message", "planned",
                "resource-message"));
        body("to_parent", CHILD, null);
        when(store.lineage(TENANT, CHILD))
                .thenReturn(new Lineage(PARENT, "run-1"));
        childRun("completed", CHILD, true);
        childOwesMessageWork(0);
        relay.scan();
        assertThat(kinds()).containsExactly("handover", "receive",
                "accepted");
    }

    // The consume reconciliation would reload a stopped run's child and
    // start the message its stop is settling: it waits for the close.
    @Test
    void neverReloadsAStoppedRunsChildToConsume() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepted",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        when(store.deliveryState(TENANT, CHILD, "session_message", MESSAGE))
                .thenReturn("accepted");
        childRun("running", CHILD, true);
        childOwesMessageWork(1);
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        when(records.sessionStatus(TENANT, CHILD)).thenReturn("CLOSED");
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().state()).isEqualTo("done");
    }

    @Test
    void holdsAChildMessageThatItsParentCannotTakeYet() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepting",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        harness.refuseKind = "receive";
        harness.refuseCode = "session_message_not_ready";
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        verify(store).scheduleRetry(any(MessageRow.class), anyString(),
                anyLong(), anyLong(), anyLong());
    }

    @Test
    void rejectsAMessageItsTargetRefusesForGood() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepting",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        harness.refuseKind = "receive";
        harness.refuseCode = "session_message_conflict";
        relay.scan();
        assertThat(kinds()).containsExactly("rejected");
        assertThat(row.get().state()).isEqualTo("done");
    }

    @Test
    void replaysACommittedReceiptWithoutAnotherInput() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepting",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        when(store.deliveryState(TENANT, CHILD, "session_message", MESSAGE))
                .thenReturn("accepted");
        relay.scan();
        assertThat(kinds()).containsExactly("accepted");
        assertThat(row.get().state()).isEqualTo("delivered");
    }

    // The target reconciles its receipt on each look (a consumption lost
    // after its turn, a Session a replaced Harness dropped), and the
    // sender's last step follows the receipt.
    @Test
    void advancesTheSenderOnlyOnceTheTargetConsumed() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepted",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        when(store.deliveryState(TENANT, CHILD, "session_message", MESSAGE))
                .thenReturn("accepted");
        relay.scan();
        assertThat(kinds()).containsExactly("consume");
        assertThat(harness.calls.getFirst().sessionId()).isEqualTo(CHILD);
        verify(store).scheduleRetry(any(MessageRow.class), anyString(),
                anyLong(), anyLong(), anyLong());
        when(store.deliveryState(TENANT, CHILD, "session_message", MESSAGE))
                .thenReturn("consumed");
        relay.scan();
        assertThat(kinds()).containsExactly("consume", "consumed");
        assertThat(row.get().state()).isEqualTo("done");
    }

    @Test
    void waitsForAMessageNotReadYetWithoutSpendingAnAttempt() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepted",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        when(store.deliveryState(TENANT, CHILD, "session_message", MESSAGE))
                .thenReturn("accepted");
        harness.refuseKind = "consume";
        harness.refuseCode = "session_message_not_ready";
        relay.scan();
        assertThat(row.get().attempts()).isZero();
        assertThat(row.get().state()).isEqualTo("relaying");
    }

    // A child the Harness suspended or Action-parked is reloaded by every
    // step that reaches it: a closing or cold-open-busy answer is a wait on
    // the receipt, the reconciliation and the sender's own step alike.
    @ParameterizedTest
    @CsvSource({
        "accepting,to_child,receive,hosted_session_closing",
        "accepting,to_child,receive,hosted_session_open_busy",
        "accepted,to_child,consume,hosted_session_closing",
        "accepted,to_child,consume,hosted_session_open_busy",
        "planned,to_parent,handover,hosted_session_closing",
        "planned,to_parent,handover,hosted_session_open_busy",
    })
    void waitsOnAReloadedSessionWithoutSpendingAnAttempt(String state,
            String route, String kind, String code) {
        if ("to_parent".equals(route)) {
            row.set(new MessageRow(TENANT, CHILD, MESSAGE, null, "relaying",
                    "owner", 31_000L, 0, 0, null));
            pending.set(new PendingMessage(TENANT, CHILD, PARENT, MESSAGE,
                    "session_message", state, "resource-message"));
            body(route, CHILD, null);
            when(store.lineage(TENANT, CHILD))
                    .thenReturn(new Lineage(PARENT, "run-1"));
        } else {
            pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE,
                    "session_message", state, "resource-message"));
            body(route, PARENT, CHILD);
            when(store.deliveryState(TENANT, CHILD, "session_message",
                    MESSAGE)).thenReturn("accepted".equals(state) ? state
                            : null);
        }
        harness.refuseKind = kind;
        harness.refuseCode = code;
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        verify(store).scheduleRetry(any(MessageRow.class), anyString(),
                anyLong(), anyLong(), anyLong());
        verify(store, never()).defer(any(MessageRow.class), anyString(),
                anyLong(), any(), anyLong(), anyLong());
    }

    @Test
    void finishesAMessageWhoseReadingTurnEndedIncomplete() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepted",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        when(store.deliveryState(TENANT, CHILD, "session_message", MESSAGE))
                .thenReturn("accepted");
        harness.refuseKind = "consume";
        harness.refuseCode = "session_message_record";
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().state()).isEqualTo("done");
    }

    // A target's store fault answers 503: retried, never a rejection.
    @Test
    void retriesATargetStoreFaultInsteadOfRejecting() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepting",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        harness.refuseKind = "receive";
        harness.refuseCode = "session_message_failed";
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isEqualTo(1);
        assertThat(row.get().state()).isEqualTo("relaying");
    }

    // A handed-over entry whose body names no target cannot be delivered
    // anywhere: retried, never rejected over a session named "null".
    @Test
    void neverDeliversAHandedOverMessageWithoutItsTarget() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepting",
                "resource-message"));
        body("to_child", PARENT, null);
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isEqualTo(1);
    }

    @Test
    void cancelsAMessageToAChildBeingStopped() {
        childRun("running", CHILD, true);
        relay.scan();
        assertThat(kinds()).containsExactly("cancelled");
        assertThat(row.get().state()).isEqualTo("done");
    }

    // A run stopped after the handover takes no receipt: it would wake a
    // child going away.
    @Test
    void rejectsAHandedOverMessageWhoseRunIsBeingStopped() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepting",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        childRun("running", CHILD, true);
        relay.scan();
        assertThat(kinds()).containsExactly("rejected");
        assertThat(row.get().state()).isEqualTo("done");
    }

    // The receipt landed before the sender closed: delivered, not orphaned.
    @Test
    void finishesAReceivedMessageWhoseSenderClosedBeforeItsAcceptance() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepting",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        when(store.deliveryState(TENANT, CHILD, "session_message", MESSAGE))
                .thenReturn("accepted");
        when(records.sessionStatus(TENANT, PARENT)).thenReturn("CLOSED");
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().state()).isEqualTo("done");
    }

    @Test
    void neverWidensAnUnconsumedMessageOfAClosedTarget() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepted",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        when(store.deliveryState(TENANT, CHILD, "session_message", MESSAGE))
                .thenReturn("accepted");
        when(records.sessionStatus(TENANT, CHILD)).thenReturn("CLOSED");
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().state()).isEqualTo("done");
    }

    @Test
    void orphansTheMessageOfASenderThatIsClosing() {
        when(records.sessionStatus(TENANT, PARENT)).thenReturn("CLOSING");
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().state()).isEqualTo("orphaned");
    }

    // H4b closes a child right after its settlement: a message it already
    // handed over is delivered, never orphaned, and the parent's receipt
    // stays the consumption truth.
    @Test
    void finishesADeliveredMessageWhoseSenderClosed() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepted",
                "resource-message"));
        when(records.sessionStatus(TENANT, PARENT)).thenReturn("CLOSED");
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().state()).isEqualTo("done");
    }

    /** One outbound command as the member's funnel commits it. */
    private void commandBody(String kind, Object target) {
        String targetJson = target == null ? "null"
                : "\"" + target + "\"";
        when(records.readResource(TENANT, PARENT, "resource-message")).thenReturn(
                "{\"direction\":\"outbound\",\"route\":\"to_parent\","
                        + "\"childRunId\":\"run-1\",\"kind\":\"" + kind
                        + "\",\"commandId\":\"" + MESSAGE
                        + "\",\"argsRef\":{\"resourceId\":\"resource-args\"},"
                        + "\"argsDigest\":\"a1\",\"targetSessionId\":"
                        + targetJson + "}");
    }

    private PendingMessage commandPending(String state) {
        return new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_command",
                state, "resource-message");
    }

    // H4e-b3: a command does handover → execute → answered, never consume:
    // the parked tool call reads its own reply from the journal.
    @Test
    void carriesACommandFromHandoverThroughExecuteToItsReply() {
        pending.set(commandPending("planned"));
        commandBody("board_write", null);
        when(store.lineage(TENANT, PARENT))
                .thenReturn(new Lineage(CHILD, "run-1"));
        when(records.readResourceBytes(TENANT, PARENT, "resource-args"))
                .thenReturn(CONTENT);
        harness.reply = Map.of("outcome", "answered", "text", "done");
        relay.scan();
        assertThat(kinds()).containsExactly("handover", "execute",
                "answered");
        assertThat(harness.calls.get(0).sessionId()).isEqualTo(PARENT);
        assertThat(harness.calls.get(0).body()).containsEntry("commandId",
                MESSAGE);
        Call execute = harness.calls.get(1);
        assertThat(execute.sessionId()).isEqualTo(CHILD);
        assertThat(execute.body()).containsEntry("commandKind", "board_write")
                .containsEntry("route", "to_parent")
                .containsEntry("childRunId", "run-1")
                .containsEntry("senderSessionId", PARENT)
                .containsEntry("argsDigest", "a1")
                .containsEntry("argsBase64",
                        Base64.getEncoder().encodeToString(CONTENT));
        assertThat(harness.calls.get(2).sessionId()).isEqualTo(PARENT);
        assertThat(harness.calls.get(2).body().get("reply"))
                .isEqualTo(Map.of("outcome", "answered", "text", "done"));
        assertThat(row.get().state()).isEqualTo("done");
        assertThat(row.get().attempts()).isZero();
    }

    // The leader's own session_command_refused is terminal: rejected,
    // never re-executed.
    @Test
    void rejectsACommandItsLeaderRefusesForGood() {
        pending.set(commandPending("accepting"));
        commandBody("board_write", CHILD);
        when(records.readResourceBytes(TENANT, PARENT, "resource-args"))
                .thenReturn(CONTENT);
        harness.refuseKind = "execute";
        harness.refuseCode = "session_command_refused";
        relay.scan();
        assertThat(kinds()).containsExactly("rejected");
        assertThat(row.get().state()).isEqualTo("done");
    }

    // A blocked or closing lead is a wait, not a failure: retried without
    // spending an attempt.
    @Test
    void defersABlockedLeaderWithoutSpendingAnAttempt() {
        pending.set(commandPending("accepting"));
        commandBody("board_read", CHILD);
        when(records.readResourceBytes(TENANT, PARENT, "resource-args"))
                .thenReturn(CONTENT);
        harness.refuseKind = "execute";
        harness.refuseCode = "hosted_turn_recovery_required";
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        assertThat(row.get().state()).isEqualTo("relaying");
    }

    @Test
    void defersAClosingLeaderWithoutSpendingAnAttempt() {
        pending.set(commandPending("accepting"));
        commandBody("board_read", CHILD);
        when(records.readResourceBytes(TENANT, PARENT, "resource-args"))
                .thenReturn(CONTENT);
        harness.refuseKind = "execute";
        harness.refuseCode = "hosted_session_closing";
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
    }

    // A lead out of cold-open admission slots is the same wait family as
    // a closing one: the slot frees on its own, so no attempt is spent.
    @Test
    void defersAnOpenBusyLeaderWithoutSpendingAnAttempt() {
        pending.set(commandPending("accepting"));
        commandBody("board_read", CHILD);
        when(records.readResourceBytes(TENANT, PARENT, "resource-args"))
                .thenReturn(CONTENT);
        harness.refuseKind = "execute";
        harness.refuseCode = "hosted_session_open_busy";
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
    }

    // A wedged teardown is a real fault, not a wait: it spends the attempt
    // budget, so a lead that never finishes its teardown ends the relay
    // row through the give-up chain instead of waiting forever.
    @Test
    void aWedgedTeardownSpendsTheAttemptBudget() {
        pending.set(commandPending("accepting"));
        commandBody("board_read", CHILD);
        when(records.readResourceBytes(TENANT, PARENT, "resource-args"))
                .thenReturn(CONTENT);
        harness.refuseKind = "execute";
        harness.refuseCode = "hosted_session_teardown_blocked";
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isEqualTo(1);
        assertThat(row.get().state()).isEqualTo("relaying");
    }

    // The sender's run has not attached yet: the control plane's attach
    // commit may trail this execute — a wait, never a rejection.
    @Test
    void defersACommandWhoseSenderHasNotAttachedYet() {
        pending.set(commandPending("accepting"));
        commandBody("board_read", CHILD);
        when(records.readResourceBytes(TENANT, PARENT, "resource-args"))
                .thenReturn(CONTENT);
        harness.refuseKind = "execute";
        harness.refuseCode = "session_command_blocked";
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        assertThat(row.get().state()).isEqualTo("relaying");
    }

    // One sender's commands pass strictly in order: an older unclassified
    // one keeps a newer one waiting.
    @Test
    void holdsAYoungerCommandBehindAnUnclassifiedOlderOne() {
        pending.set(commandPending("planned"));
        commandBody("board_write", null);
        when(store.olderOpenCommand(TENANT, PARENT, MESSAGE))
                .thenReturn(true);
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().attempts()).isZero();
        verify(store).scheduleRetry(any(MessageRow.class), anyString(),
                anyLong(), anyLong(), anyLong());
    }

    // Decision 2: the member's own timeout may settle the outbound before
    // the relay ever classifies its row. A terminal record is classified
    // on sight — never re-executed — whatever the ledger row holds.
    @Test
    void classifiesAnAlreadyUnknownCommandWithoutExecutingItAgain() {
        pending.set(commandPending("unknown"));
        commandBody("board_write", CHILD);
        when(records.readResourceBytes(TENANT, PARENT, "resource-args"))
                .thenReturn(CONTENT);
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().state()).isEqualTo("unknown");
        assertThat(row.get().lastError())
                .isEqualTo("command is already unknown");
    }

    @ParameterizedTest
    @CsvSource({"accepted,CLOSED", "consumed,CLOSED", "cancelled,CLOSED", "rejected,CLOSED", "consumed,ACTIVE"})
    void classifiesASettledCommandWithoutRetrying(String state, String senderStatus) {
        pending.set(commandPending(state));
        row.set(new MessageRow(TENANT, PARENT, MESSAGE, null, "relaying",
                "owner", 31_000L, MAX_ATTEMPTS, 0, null));
        when(records.sessionStatus(TENANT, PARENT)).thenReturn(senderStatus);
        relay.scan();
        assertThat(harness.calls).isEmpty();
        verify(store, never()).defer(any(), anyString(), anyLong(), any(), anyLong(), anyLong());
        assertThat(row.get().state()).isEqualTo("done");
        assertThat(row.get().lastError())
                .isEqualTo("command is already " + state);
    }

    @Test
    void classifiesACommandCancelledAfterDiscovery() {
        pending.set(commandPending("planned"));
        commandBody("board_write", null);
        when(store.currentRecord(TENANT, PARENT, "session_command", MESSAGE))
                .thenReturn(new JdbcSessionMessageRelayStore.CurrentRecord("cancelled", "resource-message"));

        relay.scan();

        assertThat(row.get().state()).isEqualTo("done");
        assertThat(row.get().lastError()).isEqualTo("command is already cancelled");
        assertThat(harness.calls).isEmpty();
        verify(store, never()).defer(any(), anyString(), anyLong(), any(), anyLong(), anyLong());
    }

    @Test
    void cancelsACommandWhoseParentClosedBeforeTheHandover() {
        pending.set(commandPending("planned"));
        commandBody("board_write", null);
        when(store.lineage(TENANT, PARENT))
                .thenReturn(new Lineage(CHILD, "run-1"));
        when(records.sessionStatus(TENANT, CHILD)).thenReturn("CLOSED");
        relay.scan();
        assertThat(kinds()).containsExactly("cancelled");
        assertThat(row.get().state()).isEqualTo("done");
    }

    // A give-up answers a handed-over command from the leader's own
    // receipt — the reply, never a paraphrase.
    @Test
    void givesUpAHandedOverCommandFromItsReceipt() {
        pending.set(commandPending("accepting"));
        commandBody("board_write", CHILD);
        harness.refuseKind = "execute";
        harness.refuseCode = "session_command_failed";
        row.set(new MessageRow(TENANT, PARENT, MESSAGE, CHILD, "relaying",
                "owner", 31_000L, 63, 0, null));
        when(store.currentRecord(anyString(), anyString(), anyString(),
                anyString()))
                .thenAnswer(invocation -> PARENT
                        .equals(invocation.getArgument(1))
                                ? new JdbcSessionMessageRelayStore.CurrentRecord(
                                        "accepting", "resource-message")
                                : new JdbcSessionMessageRelayStore.CurrentRecord(
                                        "consumed", "resource-receipt"));
        when(records.readResource(TENANT, CHILD, "resource-receipt")).thenReturn(
                "{\"direction\":\"inbound\",\"replyRef\":{\"resourceId\":"
                        + "\"resource-reply\"}}");
        when(records.readResource(TENANT, CHILD, "resource-reply")).thenReturn(
                "{\"outcome\":\"answered\",\"text\":\"says\"}");
        relay.scan();
        assertThat(kinds()).containsExactly("answered");
        assertThat(harness.calls.getFirst().body().get("reply"))
                .isEqualTo(Map.of("outcome", "answered", "text", "says"));
        assertThat(row.get().state()).isEqualTo("unknown");
    }

    @Test
    void givesUpAHandedOverCommandWithoutItsReceiptAsUnknown() {
        pending.set(commandPending("accepting"));
        commandBody("board_write", CHILD);
        harness.refuseKind = "execute";
        harness.refuseCode = "session_command_failed";
        row.set(new MessageRow(TENANT, PARENT, MESSAGE, CHILD, "relaying",
                "owner", 31_000L, 63, 0, null));
        when(store.currentRecord(anyString(), anyString(), anyString(),
                anyString()))
                .thenAnswer(invocation -> PARENT
                        .equals(invocation.getArgument(1))
                                ? new JdbcSessionMessageRelayStore.CurrentRecord(
                                        "accepting", "resource-message")
                                : null);
        relay.scan();
        assertThat(kinds()).containsExactly("unknown");
        assertThat(row.get().state()).isEqualTo("unknown");
    }

    // A give-up answers a never-handed command as cancelled on its sender.
    @Test
    void givesUpAPlannedCommandAsCancelledOnItsSender() {
        pending.set(commandPending("planned"));
        commandBody("board_write", null);
        when(store.lineage(TENANT, PARENT))
                .thenReturn(new Lineage(CHILD, "run-1"));
        harness.refuseKind = "handover";
        harness.refuseCode = "session_command_failed";
        when(store.currentRecord(anyString(), anyString(), anyString(),
                anyString()))
                .thenAnswer(invocation -> new JdbcSessionMessageRelayStore
                        .CurrentRecord("planned", "resource-message"));
        row.set(new MessageRow(TENANT, PARENT, MESSAGE, null, "relaying",
                "owner", 31_000L, 63, 0, null));
        relay.scan();
        assertThat(kinds()).containsExactly("cancelled");
        assertThat(row.get().state()).isEqualTo("unknown");
    }

    // A give-up ends the entry on its sender first, so nothing reads it as
    // owing a handover any more: never handed over → cancelled.
    @Test
    void givesUpAnUnprovableDeliveryAsUnknown() {
        harness.refuseKind = "handover";
        harness.refuseCode = "session_message_failed";
        row.set(new MessageRow(TENANT, PARENT, MESSAGE, null, "relaying",
                "owner", 31_000L, 63, 0, null));
        relay.scan();
        assertThat(kinds()).containsExactly("cancelled");
        assertThat(row.get().state()).isEqualTo("unknown");
        verify(store, never()).defer(any(MessageRow.class), anyString(),
                anyLong(), any(), anyLong(), anyLong());
    }

    @Test
    void givesUpAHandedOverMessageAsUnknownOnItsSender() {
        pending.set(new PendingMessage(TENANT, PARENT, PARENT, MESSAGE, "session_message", "accepting",
                "resource-message"));
        body("to_child", PARENT, CHILD);
        harness.refuseKind = "receive";
        harness.refuseCode = "session_message_failed";
        row.set(new MessageRow(TENANT, PARENT, MESSAGE, CHILD, "relaying",
                "owner", 31_000L, 63, 0, null));
        relay.scan();
        assertThat(kinds()).containsExactly("unknown");
        assertThat(row.get().state()).isEqualTo("unknown");
    }

    // A give-up whose sender step faltered owes it: retried, not classified.
    // The give-up decides from the entry as committed after the failed
    // step: a handover that landed before its delivery failed is never
    // cancelled from the planned state the claim saw.
    @Test
    void givesUpFromTheEntryAsTheFailedStepLeftIt() {
        body("to_child", PARENT, CHILD);
        when(store.currentRecord(anyString(), anyString(), anyString(), anyString()))
                .thenAnswer(ignored -> new JdbcSessionMessageRelayStore
                        .CurrentRecord(kinds().contains("handover")
                                ? "accepting" : "planned",
                                "resource-message"));
        harness.refuseKind = "receive";
        harness.refuseCode = "session_message_failed";
        row.set(new MessageRow(TENANT, PARENT, MESSAGE, null, "relaying",
                "owner", 31_000L, 63, 0, null));
        relay.scan();
        assertThat(kinds()).containsExactly("handover", "unknown");
        assertThat(row.get().state()).isEqualTo("unknown");
    }

    @Test
    void owesAGiveUpWhoseSenderStepFaltered() {
        harness.refuseKind = "handover";
        harness.refuseCode = "session_message_failed";
        row.set(new MessageRow(TENANT, PARENT, MESSAGE, null, "relaying",
                "owner", 31_000L, 63, 0, null));
        harness.refuseSecondKind = "cancelled";
        relay.scan();
        assertThat(harness.calls).isEmpty();
        assertThat(row.get().state()).isEqualTo("relaying");
        assertThat(row.get().attempts()).isEqualTo(64);
    }

    // Past the bound a younger message no longer waits for this one, so
    // once the fault clears it retries only its give-up, never its step:
    // a late delivery would land behind the younger one.
    @Test
    void retriesOnlyTheGiveUpPastTheAttemptBound() {
        row.set(new MessageRow(TENANT, PARENT, MESSAGE, null, "relaying",
                "owner", 31_000L, 64, 0, "sender step faltered"));
        relay.scan();
        assertThat(kinds()).containsExactly("cancelled");
        assertThat(row.get().state()).isEqualTo("unknown");
    }

    // A Session tree whose step hangs must not hold the others. Both ends of
    // one parent-child edge are one tree, so its messages keep page order.
    @Test
    @Timeout(30)
    void aBlockedSessionTreeDoesNotStopTheOthers() throws Exception {
        var pool = (ThreadPoolExecutor) Executors.newFixedThreadPool(2);
        var release = new CountDownLatch(1);
        var steps = new CopyOnWriteArrayList<String>();
        relayOn(pool);
        when(store.findPendingMessages(anyString(), Mockito.anyInt())).thenReturn(List.of(
                message("slow", "slow", "msg_1"), message("slow-child", "slow", "msg_2"),
                message("other", "other", "msg_3")));
        when(store.claim(anyString(), anyString(), anyString(), anyString(),
                anyLong(), anyLong())).thenAnswer(args -> {
                    if ("slow".equals(args.getArgument(1))) {
                        release.await();
                    }
                    steps.add(args.getArgument(2));
                    return null;
                });
        try {
            await().until(() -> {
                relay.scan();
                return steps.size() >= 3;
            });
            assertThat(steps).containsOnly("msg_3");
            release.countDown();
            await().until(() -> steps.contains("msg_2"));
            assertThat(steps.stream().filter(step -> !"msg_3".equals(step)))
                    .startsWith("msg_1", "msg_2");
        } finally {
            release.countDown();
            pool.shutdownNow();
        }
    }

    // Trees still waiting for a thread mean the pool is full: another page
    // would only pile up behind them.
    @Test
    @Timeout(30)
    void aFullPoolTakesNoNewPage() {
        var pool = (ThreadPoolExecutor) Executors.newFixedThreadPool(1);
        var release = new CountDownLatch(1);
        relayOn(pool);
        when(store.findPendingMessages(anyString(), Mockito.anyInt())).thenReturn(List.of(
                message("first", "first", "msg_1"), message("second", "second", "msg_2")));
        when(store.claim(anyString(), anyString(), anyString(), anyString(),
                anyLong(), anyLong())).thenAnswer(ignored -> {
                    release.await();
                    return null;
                });
        try {
            relay.scan();
            assertThat(pool.getQueue()).hasSize(1);
            relay.scan();
            verify(store).findPendingMessages(anyString(), Mockito.anyInt());
            release.countDown();
            await().until(() -> pool.getCompletedTaskCount() == 2);
            relay.scan();
            verify(store, Mockito.times(2)).findPendingMessages(anyString(), Mockito.anyInt());
        } finally {
            release.countDown();
            pool.shutdownNow();
        }
    }

    // A step longer than the claim must not let another instance start it
    // again: the claim is renewed while the step runs, and no longer.
    @Test
    @Timeout(30)
    void aRunningStepRenewsItsClaim() {
        var pool = (ThreadPoolExecutor) Executors.newFixedThreadPool(1);
        var release = new CountDownLatch(1);
        var renewals = new AtomicInteger();
        relayOn(pool, 10);
        MessageRow claimed = row.get();
        when(store.renew(Mockito.same(claimed), anyString(), Mockito.eq(30_000L))).thenAnswer(ignored -> {
            // A failed renewal is retried on the next tick.
            if (renewals.incrementAndGet() == 1) {
                throw new IllegalStateException("database unavailable");
            }
            return true;
        });
        when(store.currentRecord(anyString(), anyString(), anyString(), anyString())).thenAnswer(ignored -> {
            release.await();
            return null;
        });
        try {
            relay.scan();
            await().until(() -> renewals.get() >= 3);
            release.countDown();
            await().until(() -> pool.getCompletedTaskCount() == 1);
            var last = new AtomicInteger(-1);
            await().during(Duration.ofMillis(200)).until(
                    () -> last.getAndSet(renewals.get()) == renewals.get());
        } finally {
            release.countDown();
            pool.shutdownNow();
        }
    }

    private static PendingMessage message(String sender, String root, String id) {
        return new PendingMessage(TENANT, sender, root, id, "session_message", "planned", "resource-message");
    }

    @Test
    void scanRunsOnItsOwnScheduler() throws Exception {
        var scheduled = SessionMessageRelay.class.getMethod("scan")
                .getAnnotation(
                        org.springframework.scheduling.annotation.Scheduled.class);
        assertThat(scheduled.scheduler()).isEqualTo("messageRelayScheduler");
    }
}
