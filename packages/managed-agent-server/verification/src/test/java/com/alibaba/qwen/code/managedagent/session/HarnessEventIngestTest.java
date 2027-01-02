package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestEventsRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestReceipt;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessMutationUnknownFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class HarnessEventIngestTest {
    private static final String TENANT = "ingest-tenant";
    private static final String WRITER = "11111111-1111-4111-8111-111111111111";
    private static final String OWNER = HarnessEventIngest.OWNER_PREFIX + WRITER;
    private static final String SUCCESSOR = "22222222-2222-4222-8222-222222222222";
    private static final String EPOCH = "epoch_1";
    private final AtomicLong committed = new AtomicLong();
    private final ManagedAgentProperties properties = new ManagedAgentProperties();
    private ManagedAgentStore store;
    private JdbcTemplate jdbc;
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final ManagedSessionStore sessions = mock(ManagedSessionStore.class);
    private HarnessEventIngest ingest;
    private String sessionId;
    private TurnRecord turn;

    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:event-ingest-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setUp() {
        DataSource source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties,
                new SdkHarnessRules());
        sessionId = store.insertSessionCommand(TENANT, "CREATE_SESSION", "create", "digest",
                "qwen-code", null, null, List.of(), null).sessionId();
        String turnId = store.insertTurnCommand(TENANT, "SUBMIT_TURN", "submit", "digest", sessionId,
                List.of(Map.of("type", "text", "text", "hello")), "sha256:" + "c".repeat(64), "actor")
                .turnId();
        assertThat(store.claimTurn(TENANT, sessionId, turnId, "dispatcher", Duration.ofMinutes(1)))
                .isPresent();
        long before = store.databaseNow();
        assertThat(store.recordAdmissionHandOff(TENANT, sessionId, turnId, "dispatcher", EPOCH, 0,
                OWNER, Duration.ofSeconds(60))).isTrue();
        turn = store.findTurn(TENANT, sessionId, turnId).orElseThrow();
        assertThat(turn.status()).isEqualTo("RUNNING");
        assertThat(turn.dispatchOwner()).isEqualTo(OWNER);
        assertLeasedFor60s(turn, before);
        when(sessions.authenticateEventIngest(anyString(), anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyBoolean())).thenAnswer(ignored -> committed.get());
        ingest = new HarnessEventIngest(store, sessions, new HarnessEventProjector(), harness, properties);
    }

    @Test
    void recordsTheTurnAcrossRequestsAndSettlesItOnTheTerminalEvent() {
        IngestReceipt first = ingest(0, 3, null, text(1, "Hel"), foreign(2), text(3, "lo"));
        assertThat(first.cursor()).isEqualTo(3);
        assertThat(first.leaseRenewAfterMillis()).isEqualTo(20_000);
        assertThat(first.terminal()).isFalse();
        verifyNoInteractions(harness);
        assertThat(store.isHarnessSettledPrompt(TENANT, sessionId, turn.promptId())).isFalse();

        assertThat(ingest(3, 4, null, complete(4)).terminal()).isTrue();
        verify(harness).observeTerminal(TENANT, sessionId, WRITER, turn.promptId());
        assertThat(store.isHarnessSettledPrompt(TENANT, sessionId, turn.promptId())).isTrue();
        assertThat(store.isHarnessSettledPrompt("other-tenant", sessionId, turn.promptId())).isFalse();

        TurnRecord settled = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(settled.status()).isEqualTo("COMPLETED");
        assertThat(settled.dispatchOwner()).isNull();
        assertThat(settled.harnessLastEventId()).isEqualTo(4);
        assertThat(deltaTexts()).containsExactly("Hel", "lo");
        assertThat(sourceKeys()).allMatch(key -> key.startsWith(WRITER + ":" + EPOCH + ":"));
    }

    @Test
    void readsTheTurnOnceForEachPushThatIsNotTerminal() {
        ManagedAgentStore counted = spy(store);
        ingest = new HarnessEventIngest(counted, sessions, new HarnessEventProjector(), harness, properties);

        assertThat(ingest(0, 3, null, text(1, "a"), text(2, "b"), foreign(3)).cursor()).isEqualTo(3);
        assertThat(ingest(3, 3, null).cursor()).isEqualTo(3);

        verify(counted, times(2)).findLeasedTurn(TENANT, sessionId, turn.turnId());
        verify(counted, never()).findTurn(anyString(), anyString(), anyString());
        verify(counted, never()).databaseNow();
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().harnessLastEventId())
                .isEqualTo(3);
        assertThat(deltaTexts()).containsExactly("a", "b");
    }

    @Test
    void recordsAPushOfTextInOneWriteThatAlsoRenewsTheLease() {
        ManagedAgentStore counted = spy(store);
        ingest = new HarnessEventIngest(counted, sessions, new HarnessEventProjector(), harness, properties);

        elapse(50_000);
        long before = store.databaseNow();
        assertThat(ingest(0, 3, null, text(1, "a"), text(2, "b"), text(3, "c")).cursor()).isEqualTo(3);

        verify(counted, times(1)).recordHarnessEvents(anyString(), anyString(), anyString(), anyString(),
                anyString(), anyList());
        verify(counted, never()).renewTurn(anyString(), anyString(), anyString(), anyString(), any(Duration.class));
        assertLeasedFor60s(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow(), before);
        assertThat(deltaTexts()).containsExactly("a", "b", "c");
    }

    @Test
    void recordsTextToolAndTerminalEventsInOneWrite() {
        ManagedAgentStore counted = spy(store);
        ingest = new HarnessEventIngest(counted, sessions, new HarnessEventProjector(), harness, properties);

        Map<String, Object> toolCall = envelope(2, "session_update", turn.promptId(), Map.of("update", Map.of(
                "sessionUpdate", "tool_call",
                "toolCallId", "call-1",
                "name", "read_file",
                "status", "in_progress")));
        IngestReceipt receipt = ingest(0, 4, null, text(1, "before"), toolCall, text(3, "after"), complete(4));

        assertThat(receipt.terminal()).isTrue();
        assertThat(receipt.cursor()).isEqualTo(4);
        verify(counted, times(1)).recordHarnessEvents(anyString(), anyString(), anyString(), anyString(),
                anyString(), anyList());
        verify(harness).observeTerminal(TENANT, sessionId, WRITER, turn.promptId());
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().status()).isEqualTo("COMPLETED");
        assertThat(deltaTexts()).containsExactly("before", "after");
        List<String> partIds = jdbc.queryForList("SELECT content_part_id FROM ma_public_event WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND event_type = 'item.output_text.delta'"
                        + " ORDER BY sequence_id",
                String.class, TENANT, sessionId, turn.turnId());
        assertThat(partIds).hasSize(2);
        assertThat(partIds.get(0)).isNotEqualTo(partIds.get(1));
    }

    @Test
    void recordsTrailingFilteredEnvelopeInTheSameWrite() {
        ManagedAgentStore counted = spy(store);
        ingest = new HarnessEventIngest(counted, sessions, new HarnessEventProjector(), harness, properties);

        assertThat(ingest(0, 3, null, text(1, "a"), text(2, "b"), foreign(3)).cursor()).isEqualTo(3);

        verify(counted, times(1)).recordHarnessEvents(anyString(), anyString(), anyString(), anyString(),
                anyString(), anyList());
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().harnessLastEventId()).isEqualTo(3);
        assertThat(deltaTexts()).containsExactly("a", "b");
    }

    @Test
    void cursorOnlyPushSkipsEventStreamUpdate() {
        Map<String, Object> streamBefore = jdbc.queryForMap(
                "SELECT last_sequence, gmt_modified FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''", TENANT, sessionId);
        jdbc.update("UPDATE ma_event_stream SET gmt_modified = 1 WHERE tenant_id = ? AND session_id = ?"
                + " AND stream_kind = 'SESSION' AND stream_id = ''", TENANT, sessionId);

        assertThat(ingest(0, 1, null, foreign(1)).cursor()).isEqualTo(1);

        Map<String, Object> streamAfter = jdbc.queryForMap(
                "SELECT last_sequence, gmt_modified FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''", TENANT, sessionId);
        assertThat(streamAfter.get("last_sequence")).isEqualTo(streamBefore.get("last_sequence"));
        assertThat(((Number) streamAfter.get("gmt_modified")).longValue()).isEqualTo(1L);
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().harnessLastEventId()).isEqualTo(1);
    }

    @Test
    void renewsTheLeaseOnAPushThatOnlyRetracts() {
        jdbc.update("UPDATE ma_session SET harness_boot_id = ? WHERE session_id = ?", WRITER, sessionId);
        ingest(0, 2, null, text(1, "a"), text(2, "b"));

        elapse(50_000);
        long before = store.databaseNow();
        assertThat(ingest(2, 3, null, envelope(3, "message_retracted", turn.promptId(),
                Map.of("fromSequence", 1))).cursor()).isEqualTo(3);

        assertLeasedFor60s(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow(), before);
        assertThat(deltaTexts()).containsExactly("", "");
    }

    @Test
    void leavesTheLeaseOfAStreamingDispatcherToItsRenewalTimer() {
        jdbc.update("UPDATE ma_turn SET dispatch_owner = 'dispatcher' WHERE turn_id = ?", turn.turnId());
        Long leaseUntil = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().dispatchLeaseUntil();

        store.recordHarnessEvents(TENANT, sessionId, turn.turnId(), "dispatcher", EPOCH,
                List.of(new HarnessEvent(1, WRITER + ":" + EPOCH + ":1", null)));

        TurnRecord recorded = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(recorded.harnessLastEventId()).isEqualTo(1);
        assertThat(recorded.dispatchLeaseUntil()).isEqualTo(leaseUntil);
    }

    @Test
    void aTurnJavaFailedItselfIsNotProvedSettledByTheHarness() {
        ingest(0, 1, null, text(1, "a"));
        store.failTurn(TENANT, sessionId, turn.turnId(), OWNER, "hosted_harness_unavailable_after_admission",
                "The Hosted Harness was unavailable after admission.");

        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().status()).isEqualTo("FAILED");
        assertThat(store.isHarnessSettledPrompt(TENANT, sessionId, turn.promptId())).isFalse();
    }

    @Test
    void acknowledgesAResentBatchWithoutRecordingItAgain() {
        ingest(0, 2, null, text(1, "a"), text(2, "b"));
        IngestReceipt resent = ingest(0, 2, null, text(1, "a"), text(2, "b"));

        assertThat(resent.cursor()).isEqualTo(2);
        assertThat(deltaTexts()).containsExactly("a", "b");
    }

    @Test
    void refusesABatchThatSkipsAheadOfTheCursorAndReportsIt() {
        ingest(0, 1, null, text(1, "a"));

        assertThatThrownBy(() -> ingest(2, 3, null, text(3, "c")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode())
                            .isEqualTo(ManagedSessionStoreModels.ERROR_INGEST_CURSOR_MISMATCH);
                    assertThat(error.getDetails()).containsEntry("cursor", 1L);
                });
        assertThat(deltaTexts()).containsExactly("a");
    }

    @Test
    void movesTheCursorPastFilteredEnvelopesAndRenewsOnAHeartbeat() {
        ingest(0, 2, null, foreign(1), foreign(2));
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow()
                .harnessLastEventId()).isEqualTo(2);

        elapse(50_000);
        long before = store.databaseNow();
        ingest(2, 2, null);
        assertLeasedFor60s(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow(), before);
    }

    @Test
    void refusesATurnTheHarnessDoesNotHold() {
        jdbc.update("UPDATE ma_turn SET dispatch_owner = 'dispatcher' WHERE turn_id = ?",
                turn.turnId());
        refused(() -> ingest(0, 1, null, text(1, "a")),
                ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER);

        jdbc.update("UPDATE ma_turn SET dispatch_owner = ? WHERE turn_id = ?", OWNER, turn.turnId());
        elapse(61_000);
        refused(() -> ingest(0, 1, null, text(1, "a")),
                ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER);
        refused(() -> ingest(0, 0, ManagedSessionStoreModels.INGEST_END_RECOVERY_BLOCKED),
                ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER);
        assertThat(deltaTexts()).isEmpty();
    }

    @Test
    void leavesAHeldTurnToTheHarnessUntilItsLeaseLapses() {
        assertThat(store.findDispatchable(10)).isEmpty();
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "other", Duration.ofMinutes(1))).isEmpty();

        elapse(61_000);
        assertThat(store.findDispatchable(10)).hasSize(1);
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "other", Duration.ofMinutes(1))).isPresent();
        refused(() -> ingest(0, 1, null, text(1, "a")), ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER);
    }

    @Test
    void takesACancelledTurnBackFromTheHarnessAtOnce() {
        ingest(0, 1, null, text(1, "a"));
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING', retry_after = " + ManagedSchemaTime.SQL_NOW
                + " + 60000 WHERE turn_id = ?", turn.turnId());

        assertThat(store.findDispatchable(10)).hasSize(1);
        TurnRecord claimed = store.claimTurn(TENANT, sessionId, turn.turnId(), "canceller",
                Duration.ofMinutes(1)).orElseThrow();
        assertThat(claimed.dispatchOwner()).isEqualTo("canceller");
        assertThat(claimed.harnessLastEventId()).isEqualTo(1);
        assertThat(store.findDispatchable(10)).isEmpty();
        refused(() -> ingest(1, 2, null, text(2, "b")), ManagedSessionStoreModels.ERROR_INGEST_NOT_OWNER);
        assertThat(deltaTexts()).containsExactly("a");
    }

    @Test
    void leavesACancelledTurnWithItsPullHolderAndPacesItsCancelDelivery() {
        jdbc.update("UPDATE ma_session SET harness_instance_id = 'harness-b', harness_owner_boot_id = ?,"
                + " harness_placement_epoch = 1, harness_placement_state = 'ACTIVE', is_harness_pull_held = 1"
                + " WHERE session_id = ?", WRITER, sessionId);
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turn.turnId());

        assertThat(store.findDispatchable(10)).isEmpty();
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "canceller", Duration.ofMinutes(1))).isEmpty();
        assertThat(store.findPullHeldCancels(10)).extracting(target -> target.turnId())
                .containsExactly(turn.turnId());
        assertThat(store.paceHeldCancel(TENANT, sessionId, turn.turnId(), Duration.ofSeconds(5))).isTrue();
        assertThat(store.paceHeldCancel(TENANT, sessionId, turn.turnId(), Duration.ofSeconds(5))).isFalse();
        assertThat(store.findPullHeldCancels(10)).isEmpty();
        // The cancel's terminal still arrives through the holder's pusher.
        assertThat(ingest(0, 1, null, text(1, "a")).cursor()).isEqualTo(1);

        elapse(5_000);
        assertThat(store.findPullHeldCancels(10)).hasSize(1);
        assertThat(store.paceHeldCancel(TENANT, sessionId, turn.turnId(), Duration.ofSeconds(5))).isTrue();

        // A released placement is no longer pull-held, so the take-back lane applies again.
        jdbc.update("UPDATE ma_session SET harness_placement_state = 'RELEASED' WHERE session_id = ?", sessionId);
        elapse(5_000);
        assertThat(store.findPullHeldCancels(10)).isEmpty();
        assertThat(store.findDispatchable(10)).hasSize(1);
    }

    @Test
    void sweepsNoCancelOfAPullHolderWhoseLeaseLapsedAndRecoversItThroughDispatch() {
        jdbc.update("UPDATE ma_session SET harness_instance_id = 'harness-b', harness_owner_boot_id = ?,"
                + " harness_placement_epoch = 1, harness_placement_state = 'ACTIVE', is_harness_pull_held = 1"
                + " WHERE session_id = ?", WRITER, sessionId);
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turn.turnId());

        elapse(61_000);
        assertThat(store.findPullHeldCancels(10)).isEmpty();
        assertThat(store.findDispatchable(10)).hasSize(1);
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "canceller", Duration.ofMinutes(1)))
                .isPresent();
    }

    @Test
    void handsAStreamSiteTurnToItsHolderOnlyFromTheLiveLeaseAtTheRecordedEpoch() {
        elapse(61_000);
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "dispatcher-2", Duration.ofMinutes(1)))
                .isPresent();

        assertThat(store.recordStreamHandOff(TENANT, sessionId, turn.turnId(), "other", EPOCH, OWNER,
                Duration.ofSeconds(60))).isFalse();
        assertThat(store.recordStreamHandOff(TENANT, sessionId, turn.turnId(), "dispatcher-2", "epoch_0", OWNER,
                Duration.ofSeconds(60))).isFalse();
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turn.turnId());
        long before = store.databaseNow();
        assertThat(store.recordStreamHandOff(TENANT, sessionId, turn.turnId(), "dispatcher-2", EPOCH, OWNER,
                Duration.ofSeconds(60))).isTrue();
        TurnRecord handed = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(handed.dispatchOwner()).isEqualTo(OWNER);
        assertLeasedFor60s(handed, before);
        assertThat(ingest(0, 1, null, text(1, "a")).cursor()).isEqualTo(1);

        elapse(61_000);
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "dispatcher-3", Duration.ofMinutes(1)))
                .isPresent();
        elapse(61_000);
        assertThat(store.recordStreamHandOff(TENANT, sessionId, turn.turnId(), "dispatcher-3", EPOCH, OWNER,
                Duration.ofSeconds(60))).isFalse();
    }

    @Test
    void keepsATurnCancelledBeforeItsAdmissionWithTheDispatcher() {
        String otherSession = store.insertSessionCommand(TENANT, "CREATE_SESSION", "create-other", "digest",
                "qwen-code", null, null, List.of(), null).sessionId();
        String turnId = store.insertTurnCommand(TENANT, "SUBMIT_TURN", "submit-other", "digest", otherSession,
                List.of(Map.of("type", "text", "text", "again")), "sha256:" + "d".repeat(64), "actor")
                .turnId();
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turnId);
        assertThat(store.claimTurn(TENANT, otherSession, turnId, "dispatcher", Duration.ofMinutes(1)))
                .isPresent();

        assertThat(store.recordAdmissionHandOff(TENANT, otherSession, turnId, "dispatcher", EPOCH, 0,
                OWNER, Duration.ofSeconds(60))).isFalse();
        TurnRecord admitted = store.findTurn(TENANT, otherSession, turnId).orElseThrow();
        assertThat(admitted.status()).isEqualTo("CANCELLING");
        assertThat(admitted.harnessEventEpoch()).isEqualTo(EPOCH);
        assertThat(admitted.dispatchOwner()).isEqualTo("dispatcher");
    }

    @Test
    void asksTheHarnessToRetryBeforeTheAdmissionAtItsEpochIsRecorded() {
        refused(() -> ingest(new IngestEventsRequest("ws", WRITER, 1, "epoch_2", turn.turnId(),
                        turn.promptId(), 0, 1, List.of(text(1, "a")), null)),
                ManagedSessionStoreModels.ERROR_INGEST_NOT_READY);
    }

    @Test
    void adoptsTheAdmissionWhoseLateReplyWasRefused() {
        strand();
        assertThat(store.findDispatchable(10)).extracting(DispatchTarget::turnId).contains(turn.turnId());

        long before = store.databaseNow();
        assertThat(ingest(3, 4, null, text(4, "a")).cursor()).isEqualTo(4);

        TurnRecord adopted = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(adopted.status()).isEqualTo("RUNNING");
        assertThat(adopted.harnessEventEpoch()).isEqualTo(EPOCH);
        assertThat(adopted.harnessLastEventId()).isEqualTo(4);
        assertThat(adopted.dispatchOwner()).isEqualTo(OWNER);
        assertLeasedFor60s(adopted, before);
        assertThat(adopted.consecutiveFailures()).isZero();
        assertThat(store.requireSession(TENANT, sessionId).harnessEventEpoch()).isEqualTo(EPOCH);
        assertThat(store.findDispatchable(10)).extracting(DispatchTarget::turnId).doesNotContain(turn.turnId());
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "dispatcher-2", Duration.ofMinutes(1)))
                .isEmpty();

        assertThat(ingest(4, 5, null, complete(5)).terminal()).isTrue();
        TurnRecord settled = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(settled.status()).isEqualTo("COMPLETED");
        assertThat(settled.dispatchOwner()).isNull();
        assertThat(deltaTexts()).containsExactly("a");
        assertThat(eventCount("turn.started")).isEqualTo(1);
        assertThat(eventCount("turn.completed")).isEqualTo(1);
    }

    @Test
    void refusesWithoutWritingAPushThatCannotStandInForTheLostReply() {
        Map<String, Runnable> changes = new LinkedHashMap<>();
        changes.put("a cancelling Turn", () -> jdbc.update(
                "UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turn.turnId()));
        changes.put("an unsubmitted Turn", () -> jdbc.update(
                "UPDATE ma_turn SET is_submission_attempted = FALSE WHERE turn_id = ?", turn.turnId()));
        for (String code : List.of(AgentStateStore.WORKFLOW_RECOVERY_BLOCKED,
                AgentStateStore.RUNTIME_RECOVERY_BLOCKED, AgentStateStore.HARNESS_RECOVERY_BLOCKED)) {
            changes.put(code, () -> jdbc.update("UPDATE ma_turn SET error_code = ? WHERE turn_id = ?", code,
                    turn.turnId()));
        }
        changes.put("a Session bound to another boot", () -> jdbc.update(
                "UPDATE ma_session SET harness_boot_id = 'other-boot' WHERE session_id = ?", sessionId));
        changes.put("a live dispatcher lease", () -> jdbc.update("UPDATE ma_turn SET dispatch_owner = 'dispatcher-2',"
                + " dispatch_lease_until = " + ManagedSchemaTime.SQL_NOW + " + 60000 WHERE turn_id = ?",
                turn.turnId()));
        changes.forEach((name, change) -> {
            strand();
            change.run();
            refusedWithoutWrite(name, () -> ingest(3, 4, null, text(4, "a")));
        });

        strand();
        committed.set(4);
        refusedWithoutWrite("a park marker",
                () -> ingest(3, 4, ManagedSessionStoreModels.INGEST_END_PARKED, text(4, "a")));
        refusedWithoutWrite("a recovery block marker",
                () -> ingest(3, 4, ManagedSessionStoreModels.INGEST_END_RECOVERY_BLOCKED, text(4, "a")));
    }

    @Test
    void anAdoptionAndAClaimRacingForTheTurnHaveOneWinner() throws Exception {
        for (int round = 0; round < 10; round++) {
            strand();
            boolean[] won = race(() -> adopts(() -> ingest(3, 3, null)), () -> store.claimTurn(TENANT, sessionId,
                    turn.turnId(), "dispatcher-2", Duration.ofMinutes(1)).isPresent());
            assertThat(won[0]).isNotEqualTo(won[1]);
            assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().dispatchOwner())
                    .isEqualTo(won[0] ? OWNER : "dispatcher-2");
        }
    }

    @Test
    void adoptsATurnWhoseDispatcherGaveUpOnTheUnansweredSubmission() {
        acceptTurn();
        HarnessConnector harness = holder();
        when(harness.submit(eq(TENANT), eq(sessionId), anyString(), any(), anyString(), eq(turn.turnId()),
                any(BooleanSupplier.class)))
                .thenThrow(unanswered());
        HarnessCoordinator coordinator = coordinator(harness);
        try {
            coordinator.dispatch(TENANT, sessionId, turn.turnId());
            TurnRecord abandoned = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
            assertThat(abandoned.status()).isEqualTo("ACCEPTED");
            assertThat(abandoned.submissionAttempted()).isTrue();
            assertThat(abandoned.harnessEventEpoch()).isNull();
            assertThat(abandoned.dispatchOwner()).isNull();

            assertThat(ingest(3, 4, null, text(4, "a")).cursor()).isEqualTo(4);
            elapse(2_000);
            coordinator.recoverExpiredTurns();
            assertThat(ingest(4, 5, null, complete(5)).terminal()).isTrue();
        } finally {
            coordinator.close();
        }
        verify(harness, times(1)).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString(),
                any(BooleanSupplier.class));
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().status()).isEqualTo("COMPLETED");
        assertThat(eventCount("turn.started")).isEqualTo(1);
    }

    @Test
    void aRedispatchThatClaimsFirstHandsTheTurnOffOnTheReplayedReply() {
        acceptTurn();
        HarnessConnector harness = holder();
        when(harness.submit(eq(TENANT), eq(sessionId), anyString(), any(), anyString(), eq(turn.turnId()),
                any(BooleanSupplier.class)))
                .thenThrow(unanswered())
                .thenAnswer(replay -> {
                    refused(() -> ingest(3, 3, null), ManagedSessionStoreModels.ERROR_INGEST_NOT_READY);
                    return new Admission(3, EPOCH);
                });
        HarnessCoordinator coordinator = coordinator(harness);
        try {
            coordinator.dispatch(TENANT, sessionId, turn.turnId());
            elapse(2_000);
            coordinator.dispatch(TENANT, sessionId, turn.turnId());
        } finally {
            coordinator.close();
        }
        TurnRecord handed = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(handed.status()).isEqualTo("RUNNING");
        assertThat(handed.dispatchOwner()).isEqualTo(OWNER);
        assertThat(ingest(3, 4, null, complete(4)).terminal()).isTrue();
        verify(harness, times(2)).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString(),
                any(BooleanSupplier.class));
        assertThat(eventCount("turn.started")).isEqualTo(1);
    }

    @Test
    void refusesAnEndMarkerBeforeTheJournalIsDrained() {
        committed.set(5);
        assertThatThrownBy(() -> ingest(0, 1, ManagedSessionStoreModels.INGEST_END_PARKED, text(1, "a")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo(ManagedSessionStoreModels.ERROR_INGEST_END_REFUSED);
                    assertThat(error.getDetails()).containsEntry("reason", "journal_behind")
                            .containsEntry("committedSequence", 5L);
                });
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().dispatchOwner())
                .isEqualTo(OWNER);
    }

    @Test
    void refusesRecoveryBlockedEndMarkerOnCancellingTurnWithTurnStateReason() {
        committed.set(1);
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turn.turnId());
        assertThatThrownBy(() -> ingest(0, 1, ManagedSessionStoreModels.INGEST_END_RECOVERY_BLOCKED, text(1, "a")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo(ManagedSessionStoreModels.ERROR_INGEST_END_REFUSED);
                    assertThat(error.getDetails()).containsEntry("reason", "turn_state_unsupported")
                            .containsEntry("turnStatus", "CANCELLING");
                });
    }

    @Test
    void handsTheTurnOverWhenItsActionWasAnsweredBeforeThePark() {
        committed.set(1);
        ingest(0, 1, ManagedSessionStoreModels.INGEST_END_PARKED, text(1, "a"));

        assertHandedOver();
    }

    @Test
    void handsTheTurnOverBetweenTwoStepsAndKeepsItsText() {
        committed.set(1);
        ingest(0, 1, ManagedSessionStoreModels.INGEST_END_HANDED_OVER, text(1, "a"));

        assertHandedOver();
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), OWNER, Duration.ofMinutes(1))).isPresent();
        var events = store.findEvents(TENANT, sessionId, 0, 100);
        store.retractContinuationOutput(TENANT, sessionId, turn.turnId(), OWNER, WRITER, EPOCH, 0);
        assertThat(store.findEvents(TENANT, sessionId, 0, 100)).isEqualTo(events);
    }

    // #22430: the first reply was saved at 5, and the Harness was lost during the second one.
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void aTakeoverKeepsTheTextOfSavedReplies(boolean ephemeral) {
        if (ephemeral) {
            ingest(0, 8, null, ephemeralText(0, 1, "msg-0", "0a"), ephemeralText(0, 2, "msg-0", "0b"),
                    toolCall(8), ephemeralText(8, 3, "msg-1", "1a"));
        } else {
            ingest(0, 9, null, text(1, "0a"), text(2, "0b"), toolCall(8), text(9, "1a"));
        }
        assertThat(deltaTexts()).containsExactly("0a", "0b", "1a");

        store.retractContinuationOutput(TENANT, sessionId, turn.turnId(), OWNER, WRITER, EPOCH, 6);

        assertThat(deltaTexts()).containsExactly("0a", "0b", "");
        store.materializeNextBatch(TENANT, sessionId, 100);
        assertThat(store.findMessagePage(TENANT, sessionId, null, 100, false).items().stream()
                .filter(item -> "assistant".equals(item.role())).flatMap(item -> item.content().stream())
                .map(part -> part.text())).containsExactly("0a0b");
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void aZeroMatchContinuationTakeoverSkipsStreamReconciledAndPreservesDeltaTexts(boolean ephemeral) {
        if (ephemeral) {
            ingest(0, 8, null, ephemeralText(0, 1, "msg-0", "0a"), ephemeralText(0, 2, "msg-0", "0b"),
                    toolCall(8), ephemeralText(8, 3, "msg-1", "1a"));
        } else {
            ingest(0, 9, null, text(1, "0a"), text(2, "0b"), toolCall(8), text(9, "1a"));
        }
        assertThat(deltaTexts()).containsExactly("0a", "0b", "1a");

        store.retractContinuationOutput(TENANT, sessionId, turn.turnId(), OWNER, WRITER, EPOCH, 13);

        assertThat(eventCount("stream.reconciled")).isZero();
        assertThat(deltaTexts()).containsExactly("0a", "0b", "1a");
    }

    @Test
    void handsACancellingTurnOverToo() {
        committed.set(1);
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turn.turnId());
        ingest(0, 1, ManagedSessionStoreModels.INGEST_END_HANDED_OVER, text(1, "a"));

        TurnRecord released = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(released.status()).isEqualTo("CANCELLING");
        assertThat(released.dispatchOwner()).isNull();
    }

    @Test
    void refusesAHandOverBeforeTheJournalIsDrained() {
        committed.set(5);
        assertThatThrownBy(() -> ingest(0, 1, ManagedSessionStoreModels.INGEST_END_HANDED_OVER, text(1, "a")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getDetails()).containsEntry("reason", "journal_behind"));
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().dispatchOwner())
                .isEqualTo(OWNER);
    }

    @Test
    void refusesParkEndMarkerOnCancellingTurnWithTurnStateReason() {
        committed.set(1);
        jdbc.update("UPDATE ma_turn SET status = 'CANCELLING' WHERE turn_id = ?", turn.turnId());
        assertThatThrownBy(() -> ingest(0, 1, ManagedSessionStoreModels.INGEST_END_PARKED, text(1, "a")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode()).isEqualTo(ManagedSessionStoreModels.ERROR_INGEST_END_REFUSED);
                    assertThat(error.getDetails()).containsEntry("reason", "turn_state_unsupported")
                            .containsEntry("turnStatus", "CANCELLING");
                });
    }

    @Test
    void marksARecoveryBlockAndReleasesTheTurn() {
        committed.set(1);
        ingest(0, 1, ManagedSessionStoreModels.INGEST_END_RECOVERY_BLOCKED, text(1, "a"));

        TurnRecord blocked = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(blocked.errorCode()).isEqualTo("hosted_harness_recovery_blocked");
        assertThat(blocked.dispatchOwner()).isNull();
    }

    @Test
    void rejectsEnvelopesOutsideTheBatchRange() {
        assertThatThrownBy(() -> ingest(0, 1, null, text(2, "a")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        assertThatThrownBy(() -> ingest(0, 2, null, text(2, "a"), text(1, "b")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
    }

    @Test
    void recordsPureEphemeralDeltaBatchesIdempotentlyAndReportsDeltaCursor() {
        String msg = "msg-ephemeral-1";
        elapse(50_000);
        long before = store.databaseNow();

        IngestReceipt first = ingest(0, 0, null,
                ephemeralText(0, 1, msg, "Hel"),
                ephemeralText(0, 2, msg, "lo"));
        assertThat(first.cursor()).isZero();
        assertThat(first.deltaCursor()).isEqualTo(2);
        assertThat(first.terminal()).isFalse();

        TurnRecord afterFirst = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(afterFirst.harnessLastEventId()).isZero();
        assertThat(afterFirst.harnessLastDeltaId()).isEqualTo(2);
        assertLeasedFor60s(afterFirst, before);
        assertThat(deltaTexts()).containsExactly("Hel", "lo");

        IngestReceipt duplicate = ingest(0, 0, null,
                ephemeralText(0, 1, msg, "Hel"),
                ephemeralText(0, 2, msg, "lo"));
        assertThat(duplicate.cursor()).isZero();
        assertThat(duplicate.deltaCursor()).isEqualTo(2);
        assertThat(deltaTexts()).containsExactly("Hel", "lo");

        IngestReceipt partialOverlap = ingest(0, 0, null,
                ephemeralText(0, 2, msg, "lo"),
                ephemeralText(0, 3, msg, "!"));
        assertThat(partialOverlap.deltaCursor()).isEqualTo(3);
        assertThat(deltaTexts()).containsExactly("Hel", "lo", "!");

        assertThatThrownBy(() -> ingest(1, 2, null, text(2, "skip")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode())
                            .isEqualTo(ManagedSessionStoreModels.ERROR_INGEST_CURSOR_MISMATCH);
                    assertThat(error.getDetails())
                            .containsEntry("cursor", 0L)
                            .containsEntry("deltaCursor", 3L);
                });
    }

    @Test
    void interleavesEphemeralDeltasAcrossToolRoundsAndRetractsOnlyTargetMessage() {
        jdbc.update("UPDATE ma_session SET harness_boot_id = ? WHERE session_id = ?", WRITER, sessionId);
        String msgRound0 = "msg-round-0";
        String msgRound1 = "msg-round-1";
        String msgRound1Replay = "msg-round-1-replay";
        Map<String, Object> toolCall = envelope(1, "session_update", turn.promptId(), Map.of("update", Map.of(
                "sessionUpdate", "tool_call",
                "toolCallId", "call-ephemeral-1",
                "name", "read_file",
                "status", "in_progress")));

        IngestReceipt mid = ingest(0, 1, null,
                ephemeralText(0, 1, msgRound0, "round-0 "),
                ephemeralText(0, 2, msgRound0, "kept"),
                toolCall,
                ephemeralText(1, 3, msgRound1, "round-1 "),
                ephemeralText(1, 4, msgRound1, "orphan"));
        assertThat(mid.cursor()).isEqualTo(1);
        assertThat(mid.deltaCursor()).isEqualTo(4);

        List<String> eventOrder = jdbc.queryForList("SELECT event_type FROM ma_public_event WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ?"
                        + " AND event_type IN ('item.output_text.delta', 'item.tool_call.updated')"
                        + " ORDER BY sequence_id",
                String.class, TENANT, sessionId, turn.turnId());
        assertThat(eventOrder).containsExactly(
                "item.output_text.delta",
                "item.output_text.delta",
                "item.tool_call.updated",
                "item.output_text.delta",
                "item.output_text.delta");

        Map<String, Object> retractRound1 = envelope(2, "message_retracted",
                turn.promptId(), Map.of("fromSequence", 1, "messageId", msgRound1));

        IngestReceipt settled = ingest(1, 3, null,
                retractRound1,
                ephemeralText(2, 5, msgRound1Replay, "recovered"),
                complete(3));
        assertThat(settled.terminal()).isTrue();
        assertThat(settled.cursor()).isEqualTo(3);
        assertThat(settled.deltaCursor()).isEqualTo(5);
        assertThat(deltaTexts()).containsExactly("round-0 ", "kept", "", "", "recovered");
    }

    @Test
    void retractsCrossProcessEphemeralDeltasAndZeroDeltaTakeoverCleanly() {
        acceptTurn();
        String originalBoot = "22222222-2222-4222-8222-222222222222";
        String originalEpoch = "epoch_0";
        String orphanMsg = "msg-crashed-1";
        String zeroDeltaMsg = "msg-crashed-empty";
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), OWNER, Duration.ofMinutes(1)))
                .isPresent();
        assertThat(store.bindHarness(TENANT, sessionId, turn.turnId(), OWNER, originalBoot))
                .isTrue();
        store.markSubmissionAttempted(TENANT, sessionId, turn.turnId(), OWNER);
        store.recordAdmission(TENANT, sessionId, turn.turnId(), OWNER, originalEpoch, 0);
        var crashedProjection = new HarnessEventProjector().project(
                new HarnessConnector.SourceEvent(1L, 5L, orphanMsg, "session_update",
                        Map.of("update", Map.of(
                                "sessionUpdate", "agent_message_chunk",
                                "content", Map.of("type", "text", "text", "stale partial"))),
                        turn.promptId(), Map.of()),
                turn.turnId());
        store.recordHarnessEvents(TENANT, sessionId, turn.turnId(), OWNER, originalEpoch, List.of(
                new HarnessEvent(0, 5, originalBoot + ":" + originalEpoch + ":d:" + orphanMsg + ":5:0",
                        crashedProjection)));
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow()
                .harnessLastDeltaId()).isEqualTo(5L);

        assertThat(store.bindRecoveredHarness(TENANT, sessionId, turn.turnId(), OWNER,
                originalBoot, WRITER)).isTrue();
        store.recordRecoveryAdmission(TENANT, sessionId, turn.turnId(), OWNER,
                originalEpoch, originalEpoch, EPOCH, 0);
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow()
                .harnessLastDeltaId()).isZero();

        Map<String, Object> boundedRetract = envelope(2, "message_retracted",
                turn.promptId(), Map.of(
                        "fromSequence", 1,
                        "throughSequence", 1,
                        "sourceBootId", originalBoot,
                        "sourceEventEpoch", originalEpoch,
                        "messageId", orphanMsg));

        Map<String, Object> zeroDeltaRetract = envelope(3, "message_retracted",
                turn.promptId(), Map.of(
                        "fromSequence", 1,
                        "throughSequence", 2,
                        "sourceBootId", originalBoot,
                        "sourceEventEpoch", originalEpoch,
                        "messageId", zeroDeltaMsg));

        IngestReceipt receipt = ingest(0, 3, null,
                foreign(1),
                boundedRetract,
                zeroDeltaRetract,
                ephemeralText(3, 1, "msg-takeover-clean", "fresh answer"));
        assertThat(receipt.cursor()).isEqualTo(3);
        assertThat(receipt.deltaCursor()).isEqualTo(1);
        assertThat(deltaTexts()).containsExactly("", "fresh answer");
    }

    @Test
    void reconcilesCrashTailAndStopHookAssistantTextWithoutDuplicatingLiveDeltas() {
        String exactMsg = "msg-reconcile-exact";
        String tailMsg = "msg-reconcile-tail";
        String stopHookMsg = "msg-reconcile-stophook";
        String divergentMsg = "msg-reconcile-divergent";

        ingest(0, 0, null,
                ephemeralText(0, 1, exactMsg, "Hello "),
                ephemeralText(0, 2, exactMsg, "world"),
                ephemeralText(0, 3, tailMsg, "Partial "),
                ephemeralText(0, 4, divergentMsg, "Wrong prefix"));
        assertThat(deltaTexts()).containsExactly("Hello ", "world", "Partial ", "Wrong prefix");

        ingest(0, 5, null,
                journalCommitWithReconcile(1, exactMsg, "Hello world"),
                journalCommitWithReconcile(2, tailMsg, "Partial answer completed"),
                journalCommitWithReconcile(3, stopHookMsg, "Stop hook reply"),
                journalCommitWithReconcile(4, divergentMsg, "Clean final"),
                complete(5));

        assertThat(deltaTexts()).containsExactly(
                "Hello ",
                "world",
                "Partial ",
                "",
                "answer completed",
                "Stop hook reply",
                "Clean final");
    }

    @Test
    void rejectsMalformedEphemeralDeltaEnvelopes() {
        assertThatThrownBy(() -> ingest(0, 0, null, ephemeralText(0, 0, "msg-1", "bad")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        assertThatThrownBy(() -> ingest(0, 0, null,
                ephemeralText(0, 2, "msg-1", "a"),
                ephemeralText(0, 1, "msg-1", "b")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        assertThatThrownBy(() -> ingest(0, 1, null,
                ephemeralText(1, 1, "msg-1", "ahead-of-previous"),
                text(1, "durable")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        assertThatThrownBy(() -> ingest(0, 0, null, ephemeralText(0, 1, "   ", "blank-msg")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        Map<String, Object> durableWithMessageId = new LinkedHashMap<>(text(1, "illegal"));
        durableWithMessageId.put("messageId", "msg-1");
        assertThatThrownBy(() -> ingest(0, 1, null, durableWithMessageId))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        assertThatThrownBy(() -> ingest(0, 0, null, ephemeralText(0, 1, "msg:3", "colon-id")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        ingest(0, 0, null,
                ephemeralText(0, 1, "M", "keep-1"),
                ephemeralText(0, 2, "M", "keep-2"),
                ephemeralText(0, 3, "M", "keep-3"));
        Map<String, Object> colonRetract = envelope(1, "message_retracted",
                turn.promptId(), Map.of("fromSequence", 1, "messageId", "M:3"));
        assertThatThrownBy(() -> ingest(0, 1, null, colonRetract))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        ingest(0, 1, null, journalCommitWithReconcile(1, "M:3", "forged-reconcile"));
        assertThat(deltaTexts()).containsExactly("keep-1", "keep-2", "keep-3");
    }

    @Test
    void rejectsNonPositiveEventBatchLimits() {
        ManagedAgentProperties zeroEvents = new ManagedAgentProperties();
        zeroEvents.getEvents().setBatchMaxEvents(0);
        assertThatThrownBy(() -> new HarnessEventIngest(store, sessions,
                new HarnessEventProjector(), harness, zeroEvents))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("batch limits");

        ManagedAgentProperties zeroBytes = new ManagedAgentProperties();
        zeroBytes.getEvents().setBatchMaxBytes(0);
        assertThatThrownBy(() -> new HarnessEventIngest(store, sessions,
                new HarnessEventProjector(), harness, zeroBytes))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("batch limits");
    }

    @Test
    void flushesPendingDeltasBeforeRetractingAndRejectsMissingFromSequence() {
        jdbc.update("UPDATE ma_session SET harness_boot_id = ? WHERE session_id = ?", WRITER, sessionId);
        ingest(0, 4, null,
                text(1, "orphaned "),
                text(2, "prefix"),
                envelope(3, "message_retracted", turn.promptId(),
                        Map.of("turnId", turn.turnId(), "messageId", "message-1", "fromSequence", 1)),
                text(4, "recovered"));
        assertThat(deltaTexts()).containsExactly("", "", "recovered");

        assertThatThrownBy(() -> ingest(4, 5, null,
                envelope(5, "message_retracted", turn.promptId(),
                        Map.of("turnId", turn.turnId(), "messageId", "message-1"))))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("fromSequence");
    }

    @Test
    void aHolderThatRefusesEveryPushSpendsTheRetryBudgetOfARunningTurn() {
        jdbc.update("UPDATE ma_session SET harness_boot_id = ? WHERE session_id = ?", WRITER, sessionId);
        jdbc.update("UPDATE ma_turn SET is_submission_attempted = TRUE WHERE turn_id = ?", turn.turnId());
        HarnessConnector harness = refusingHolder(409, "hosted_event_epoch_mismatch");

        sweep(harness, 15, 61_000);

        TurnRecord failed = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(failed.status()).isEqualTo("FAILED");
        assertThat(failed.errorCode()).isEqualTo("hosted_harness_unavailable_after_admission");
        verifyPushes(harness, 11);
    }

    @Test
    void aHolderThatRefusesEveryPushKeepsABlockedTurnWithoutItsLease() {
        block();
        HarnessConnector harness = refusingHolder(404, "hosted_session_not_found");

        // More refusals than end an ordinary Turn.
        sweep(harness, 15, 61_000);

        TurnRecord waiting = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(waiting.status()).isEqualTo("RUNNING");
        assertThat(waiting.errorCode()).isEqualTo(AgentStateStore.HARNESS_RECOVERY_BLOCKED);
        assertThat(waiting.dispatchOwner()).isNull();
        assertThat(waiting.consecutiveFailures()).isEqualTo(waiting.budgetExemptFailures());
        verifyPushes(harness, 15);
    }

    @Test
    void aBlockedTurnWithoutAHarnessAsksForOneAndNeverFails() {
        block();
        HarnessConnector harness = holder();
        when(harness.recoverManagedRuntime(TENANT, sessionId, false)).thenThrow(new HarnessClaimWait(0));

        // Longer than the run of waits that ends an ordinary Turn.
        sweep(harness, 60, 61_000);

        verify(harness, times(60)).recoverManagedRuntime(TENANT, sessionId, false);
        TurnRecord waiting = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(waiting.status()).isEqualTo("RUNNING");
        assertThat(waiting.errorCode()).isEqualTo(AgentStateStore.HARNESS_RECOVERY_BLOCKED);
        assertThat(waiting.consecutiveFailures()).isEqualTo(waiting.budgetExemptFailures());
        verify(harness, never()).pushEvents(anyString(), anyString(), anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyLong());
    }

    @Test
    void aBlockedTurnIsLoadedByTheHarnessThatReplacesItsOwn() {
        block();
        HarnessConnector harness = holder();
        when(harness.pullHolderBoot(TENANT, sessionId)).thenReturn(SUCCESSOR);
        when(harness.recoverManagedRuntime(TENANT, sessionId, false))
                .thenReturn(new Attachment(SUCCESSOR, null, 0L, "epoch_2"));

        sweep(harness, 1, 15_000);

        TurnRecord taken = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(taken.dispatchOwner()).isEqualTo(HarnessEventIngest.OWNER_PREFIX + SUCCESSOR);
        assertThat(taken.harnessEventEpoch()).isEqualTo("epoch_2");
        assertThat(taken.errorCode()).isNull();
        assertThat(taken.errorMessage()).isNull();

        // The successor is blocked as well, and is asked again after the same wait.
        ingest(new IngestEventsRequest("ws", SUCCESSOR, 2, "epoch_2", turn.turnId(), turn.promptId(), 0, 0,
                List.of(), ManagedSessionStoreModels.INGEST_END_RECOVERY_BLOCKED));
        sweep(harness, 1, 15_000);

        verify(harness, times(2)).recoverManagedRuntime(TENANT, sessionId, false);
        verify(harness, times(2)).pushEvents(eq(TENANT), eq(sessionId), eq(SUCCESSOR), eq(turn.turnId()),
                eq(turn.promptId()), eq("epoch_2"), eq(0L), anyLong());
        committed.set(1);
        assertThat(ingest(new IngestEventsRequest("ws", SUCCESSOR, 2, "epoch_2", turn.turnId(), turn.promptId(), 0,
                1, List.of(complete(1)), null)).terminal()).isTrue();
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow().status()).isEqualTo("COMPLETED");
    }

    @Test
    void aBlockedTurnThatItsOwnHarnessContinuesLosesTheOldBlock() {
        block();
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.isContinuationReady()).thenReturn(true);
        when(recovery.getCheckpointId()).thenReturn("checkpoint");
        when(recovery.getActivationId()).thenReturn("activation");
        HarnessConnector harness = holder();
        when(harness.pullHolderBoot(TENANT, sessionId)).thenReturn(WRITER);
        // The same boot claims the Session again, so neither the epoch nor the cursor moves.
        when(harness.recoverManagedRuntime(TENANT, sessionId, false)).thenThrow(new HarnessClaimWait(0))
                .thenReturn(new Attachment(WRITER, recovery, 0L, EPOCH));
        when(harness.continueManagedRuntime(TENANT, sessionId, turn.promptId(), "checkpoint", "activation"))
                .thenReturn(new Admission(0, EPOCH));

        sweep(harness, 2, 61_000);

        TurnRecord continued = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(continued.dispatchOwner()).isEqualTo(OWNER);
        assertThat(continued.errorCode()).isNull();
        assertThat(continued.errorMessage()).isNull();
        assertThat(continued.consecutiveFailures()).isZero();
        assertThat(continued.budgetExemptFailures()).isZero();
    }

    private void block() {
        jdbc.update("UPDATE ma_session SET harness_boot_id = ? WHERE session_id = ?", WRITER, sessionId);
        jdbc.update("UPDATE ma_turn SET is_submission_attempted = TRUE WHERE turn_id = ?", turn.turnId());
        ingest(0, 0, ManagedSessionStoreModels.INGEST_END_RECOVERY_BLOCKED);
    }

    private HarnessConnector refusingHolder(int status, String code) {
        HarnessConnector harness = holder();
        when(harness.pullHolderBoot(TENANT, sessionId)).thenReturn(WRITER);
        doThrow(new HarnessHttpFailure("refused", null, status, "", Map.of("code", code))).when(harness)
                .pushEvents(anyString(), anyString(), anyString(), anyString(), anyString(), anyString(),
                        anyLong(), anyLong());
        return harness;
    }

    private void sweep(HarnessConnector harness, int sweeps, long millisApart) {
        HarnessCoordinator coordinator = coordinator(harness);
        try {
            for (int i = 0; i < sweeps; i++) {
                elapse(millisApart);
                coordinator.recoverExpiredTurns();
            }
        } finally {
            coordinator.close();
        }
    }

    private void verifyPushes(HarnessConnector harness, int count) {
        verify(harness, times(count)).pushEvents(eq(TENANT), eq(sessionId), eq(WRITER), eq(turn.turnId()),
                eq(turn.promptId()), eq(EPOCH), eq(0L), anyLong());
    }

    private void acceptTurn() {
        sessionId = store.insertSessionCommand(TENANT, "CREATE_SESSION", UUID.randomUUID().toString(), "digest",
                "qwen-code", null, null, List.of(), null).sessionId();
        String turnId = store.insertTurnCommand(TENANT, "SUBMIT_TURN", UUID.randomUUID().toString(), "digest",
                sessionId, List.of(Map.of("type", "text", "text", "again")), "sha256:" + "d".repeat(64), "actor")
                .turnId();
        turn = store.findTurn(TENANT, sessionId, turnId).orElseThrow();
    }

    // What a dispatcher leaves when the exchange that carried the Turn's 202 expired: bound and submitted, with
    // no epoch, no owner and a retry due.
    private void strand() {
        acceptTurn();
        assertThat(store.claimTurn(TENANT, sessionId, turn.turnId(), "dispatcher", Duration.ofMinutes(1)))
                .isPresent();
        assertThat(store.bindHarness(TENANT, sessionId, turn.turnId(), "dispatcher", WRITER)).isTrue();
        store.markSubmissionAttempted(TENANT, sessionId, turn.turnId(), "dispatcher");
        store.scheduleTurnRetry(TENANT, sessionId, turn.turnId(), "dispatcher", 0, false);
        turn = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
    }

    private HarnessConnector holder() {
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.createOrLoad(TENANT, sessionId, false)).thenReturn(new Attachment(WRITER));
        when(harness.recoverManagedRuntime(TENANT, sessionId, false)).thenReturn(new Attachment(WRITER));
        return harness;
    }

    private HarnessCoordinator coordinator(HarnessConnector harness) {
        return new HarnessCoordinator(store, harness, mock(RuntimeWarmer.class),
                CoordinatorTestSupport.directExecutor(), Clock.systemUTC(), properties);
    }

    private static HarnessMutationUnknownFailure unanswered() {
        return new HarnessMutationUnknownFailure("The holder answered no reply; its outcome is unknown", null,
                "POST /session/:id/prompt");
    }

    private void refusedWithoutWrite(String push, Runnable call) {
        TurnRecord before = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThatThrownBy(call::run).as(push).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(ManagedSessionStoreModels.ERROR_INGEST_NOT_READY));
        assertThat(store.findTurn(TENANT, sessionId, turn.turnId())).as(push).contains(before);
    }

    private static boolean adopts(Runnable push) {
        try {
            push.run();
            return true;
        } catch (ManagedAgentException refused) {
            if (!ManagedSessionStoreModels.ERROR_INGEST_NOT_READY.equals(refused.getCode())) {
                throw refused;
            }
            return false;
        }
    }

    private static boolean[] race(Callable<Boolean> first, Callable<Boolean> second) throws Exception {
        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            CyclicBarrier start = new CyclicBarrier(2);
            Future<Boolean> one = pool.submit(() -> {
                start.await();
                return first.call();
            });
            Future<Boolean> two = pool.submit(() -> {
                start.await();
                return second.call();
            });
            return new boolean[] {one.get(30, TimeUnit.SECONDS), two.get(30, TimeUnit.SECONDS)};
        } finally {
            pool.shutdownNow();
        }
    }

    private void assertHandedOver() {
        TurnRecord released = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
        assertThat(released.status()).isEqualTo("RUNNING");
        assertThat(released.errorCode()).isNull();
        assertThat(released.dispatchOwner()).isNull();
        assertThat(eventCount("stream.reconciled")).isEqualTo(1);
        assertThat(store.findDispatchable(10)).anyMatch(target -> target.turnId().equals(turn.turnId()));
    }

    private int eventCount(String type) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ? AND event_type = ?", Integer.class, TENANT, sessionId, turn.turnId(), type);
    }

    // Ages the Turn lease and retry deadlines as if that much database time had passed.
    private void elapse(long millis) {
        jdbc.update("UPDATE ma_turn SET dispatch_lease_until = dispatch_lease_until - ?,"
                + " retry_after = retry_after - ? WHERE tenant_id = ?", millis, millis, TENANT);
    }

    private void assertLeasedFor60s(TurnRecord record, long before) {
        assertThat(record.dispatchLeaseUntil()).isBetween(before + 60_000, store.databaseNow() + 60_000);
    }

    @SafeVarargs
    private IngestReceipt ingest(long after, long through, String end, Map<String, Object>... events) {
        return ingest(new IngestEventsRequest("ws", WRITER, 1, EPOCH, turn.turnId(), turn.promptId(),
                after, through, List.of(events), end));
    }

    private IngestReceipt ingest(IngestEventsRequest request) {
        return ingest.ingest(TENANT, sessionId, "t".repeat(32), request);
    }

    private Map<String, Object> toolCall(long id) {
        return envelope(id, "session_update", turn.promptId(), Map.of("update", Map.of(
                "sessionUpdate", "tool_call", "toolCallId", "call-" + id, "name", "read_file",
                "status", "completed")));
    }

    private Map<String, Object> text(long id, String text) {
        return envelope(id, "session_update", turn.promptId(), Map.of("update", Map.of(
                "sessionUpdate", "agent_message_chunk",
                "content", Map.of("type", "text", "text", text))));
    }

    private Map<String, Object> ephemeralText(long anchorId, long deltaSeq, String messageId, String text) {
        Map<String, Object> env = new LinkedHashMap<>(envelope(anchorId, "session_update", turn.promptId(),
                Map.of("update", Map.of(
                        "sessionUpdate", "agent_message_chunk",
                        "content", Map.of("type", "text", "text", text)))));
        env.put("deltaSeq", deltaSeq);
        env.put("messageId", messageId);
        return env;
    }

    private Map<String, Object> journalCommitWithReconcile(long id, String messageId, String text) {
        Map<String, Object> env = new LinkedHashMap<>(envelope(id, "managed_journal_event", turn.promptId(), Map.of(
                "sessionId", sessionId,
                "record", Map.of(
                        "uuid", messageId,
                        "type", "assistant",
                        "message", Map.of("role", "model", "parts", List.of(Map.of("text", text)))))));
        env.put("_meta", Map.of(
                "reconcileAssistantText", Map.of("messageId", messageId, "text", text)));
        return env;
    }

    private Map<String, Object> foreign(long id) {
        return envelope(id, "session_update", UUID.randomUUID().toString(), Map.of("update", Map.of(
                "sessionUpdate", "agent_message_chunk",
                "content", Map.of("type", "text", "text", "other"))));
    }

    private Map<String, Object> complete(long id) {
        return envelope(id, "turn_complete", turn.promptId(), Map.of("stopReason", "end_turn"));
    }

    private static Map<String, Object> envelope(long id, String type, String promptId, Object data) {
        return Map.of("v", 1, "id", id, "type", type, "promptId", promptId, "data", data);
    }

    private List<String> deltaTexts() {
        List<String> texts = new ArrayList<>();
        for (String json : jdbc.queryForList("SELECT data_json FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND turn_id = ? AND event_type = 'item.output_text.delta'"
                + " ORDER BY sequence_id", String.class, TENANT, sessionId, turn.turnId())) {
            try {
                texts.add(new ObjectMapper().readTree(json).path("text").asText());
            } catch (java.io.IOException error) {
                throw new IllegalStateException(error);
            }
        }
        return texts;
    }

    private List<String> sourceKeys() {
        return jdbc.queryForList("SELECT source_key FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND turn_id = ? AND source_key IS NOT NULL", String.class,
                TENANT, sessionId, turn.turnId());
    }

    private static void refused(Runnable call, String code) {
        assertThatThrownBy(call::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
