package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

public class WakeRecoveryStoreTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    protected ManagedSchemaJdbcTemplate jdbc;
    protected JdbcWakeRecoveryStore store;
    private long revision;
    private long sequence;

    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:wake-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setup() {
        var source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = new JdbcWakeRecoveryStore(jdbc);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create,"
                + " gmt_modified) VALUES ('tenant', 'session', 'qwen-code', 'ACTIVE', 1, 1)");
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id,"
                        + " session_id, harness_session_id, head_kind, state, journal_revision,"
                        + " committed_sequence, compacted_through_revision, writer_generation, activation_epoch,"
                        + " writer_lease_until, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 'workspace', 'session', 'session', 'MANAGED_SESSION',"
                        + " 'ACTIVE', 0, 0, 0, 1, 0, 1, 1, 1)");
    }

    @Test
    void discoversEverySourceWithoutMqAndOnlyMatchingSettlementConsumesIt() {
        for (String source : List.of("monitor", "channel", "child_agent", "workflow", "automation", "session_message", "loop", "pr_event", "session_delegation")) {
            append("input.accepted", "turn-" + source, source);
        }
        // Cross the journal page boundary; neither an attempt nor a different Turn settles this input.
        append("input.accepted", "foreground", "user");
        append("turn.settled", "foreground", null);
        append("model.attempt", "turn-monitor", null);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                + " wake_covered_sequence, gmt_modified) VALUES ('tenant', 'session', 'SESSION', '', 999, 1)");
        assertThat(store.hasPendingInput(candidate())).contains(true);
        for (String source : List.of("monitor", "channel", "child_agent", "workflow", "automation", "loop", "pr_event", "session_delegation")) {
            append("turn.settled", "turn-" + source, null);
            assertThat(store.hasPendingInput(candidate())).contains(true);
        }
        append("turn.settled", "turn-session_message", null);
        var settled = candidate();
        assertThat(store.hasPendingInput(settled)).contains(false);
        assertThat(store.recordPending(settled, false)).isTrue();
        assertThat(store.findPending("workspace", 8)).isEmpty();

        // A legacy writer advances the journal without maintaining the hint: the stamp exposes it.
        append("input.accepted", "later", "monitor");
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    @Test
    void claimSurvivesWorkerRestartAndNeverConsumesPendingInput() {
        append("input.accepted", "turn", "monitor");
        var pending = candidate();
        assertThat(store.claim(pending)).isTrue();
        var restarted = new JdbcWakeRecoveryStore(jdbc);
        assertThat(restarted.claim(pending)).isFalse();
        assertThat(restarted.findPending("workspace", 8)).isEmpty();
        assertThat(restarted.hasPendingInput(pending)).contains(true);
        assertThat(restarted.recordPending(pending, true)).isTrue();
        jdbc.update("UPDATE ma_session_head SET wake_retry_at = 0");
        assertThat(restarted.findPending("workspace", 8)).containsExactly(pending);
        assertThat(restarted.claim(candidate())).isTrue();
    }

    @Test
    void concurrentScannersClaimOneRecoveryAttempt() throws Exception {
        append("input.accepted", "turn", "monitor");
        var pending = candidate();
        var ready = new CountDownLatch(2);
        var start = new CountDownLatch(1);
        var workers = Executors.newFixedThreadPool(2);
        try {
            java.util.concurrent.Callable<Boolean> claim = () -> {
                ready.countDown();
                if (!start.await(5, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("claim did not start");
                }
                return new JdbcWakeRecoveryStore(jdbc).claim(pending);
            };
            var first = workers.submit(claim);
            var second = workers.submit(claim);
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            start.countDown();
            assertThat(List.of(first.get(10, TimeUnit.SECONDS), second.get(10, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder(true, false);
        } finally {
            start.countDown();
            workers.shutdownNow();
        }
    }

    @Test
    void concurrentAdmissionCannotBeClearedByAnOlderScan() {
        var empty = candidate();
        append("input.accepted", "new", "monitor");
        assertThat(store.claim(empty)).isFalse();
        assertThat(store.recordPending(empty, false)).isFalse();
        var fresh = candidate();
        assertThat(store.hasPendingInput(fresh)).contains(true);
        assertThat(store.claim(fresh)).isTrue();
    }

    @Test
    void publicCloseAfterClaimFencesUnboundWriterTakeover() {
        append("input.accepted", "turn", "monitor");
        var pending = candidate();
        assertThat(store.claim(pending)).isTrue();
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        for (String status : List.of("CLOSING", "CLOSED")) {
            jdbc.update("UPDATE ma_session SET status = ?", status);
            assertThat(store.hasPendingInput(pending)).contains(true);
            assertThat(store.recordPending(pending, true)).isFalse();
            assertThat(jdbc.queryForObject("SELECT is_wake_pending FROM ma_session_head", Integer.class)).isZero();
            assertThatThrownBy(() -> transactions.execute(ignored -> sessions.acquireWriter(
                    "tenant", "session", "wake-recovery-writer-token-0123456789",
                    new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "replacement", 30_000L))))
                    .hasMessageContaining("closing or closed");
            assertThat(jdbc.queryForObject("SELECT writer_generation FROM ma_session_head", Long.class)).isEqualTo(1L);
        }
    }

    @Test
    void liveWritersAndLifecycleAndWrongScopesNeverBecomeCandidates() {
        assertThat(store.findPending("another-workspace", 8)).isEmpty();
        for (String status : List.of("CLOSING", "CLOSED")) {
            jdbc.update("UPDATE ma_session SET status = ?", status);
            assertThat(store.findPending("workspace", 8)).isEmpty();
        }
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE', retired_at = 1");
        assertThat(store.findPending("workspace", 8)).isEmpty();
        jdbc.update("UPDATE ma_session SET retired_at = NULL");
        for (String state : List.of("DELETING", "DELETED")) {
            jdbc.update("UPDATE ma_session_head SET state = ?", state);
            assertThat(store.findPending("workspace", 8)).isEmpty();
        }
        jdbc.update("UPDATE ma_session_head SET state = 'ACTIVE', writer_lease_until = ?", Long.MAX_VALUE);
        assertThat(store.findPending("workspace", 8)).isEmpty();
        jdbc.update("UPDATE ma_session_head SET state = 'SEALED'");
        var sealed = candidate();
        assertThat(store.claim(sealed)).isTrue();
        jdbc.update("UPDATE ma_session_head SET wake_retry_at = 0");
        jdbc.update("UPDATE ma_session SET retired_at = 1");
        assertThat(store.claim(sealed)).isFalse();
        jdbc.update("UPDATE ma_session SET retired_at = NULL, session_kind = 'CONTROL'");
        assertThat(store.claim(sealed)).isFalse();
        assertThat(store.findPending("workspace", 8)).isEmpty();
        jdbc.update("UPDATE ma_session SET session_kind = 'PUBLIC'");
        jdbc.update("UPDATE ma_session_head SET wake_retry_at = 0, state = 'ACTIVE'");
        assertThat(store.claim(sealed)).isFalse();
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1");
        jdbc.update("UPDATE ma_session SET status = 'CLOSING'");
        assertThat(store.claim(sealed)).isFalse();
    }

    @Test
    void aWriterWhoseBootLapsedStopsHoldingItsSessionFromRecovery() {
        jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch, gmt_create,"
                + " gmt_modified) VALUES ('boot-a', 'pod-a', ?, 1, 1, 1)", Long.MAX_VALUE);
        jdbc.update("UPDATE ma_session_head SET writer_id = 'boot-a', writer_boot_epoch = 1, writer_lease_until = ?",
                Long.MAX_VALUE);
        assertThat(store.findPending("workspace", 8)).isEmpty();
        jdbc.update("UPDATE ma_harness_boot SET lease_until = 1");
        assertThat(store.findPending("workspace", 8)).hasSize(1);
    }

    @Test
    void tenantAndWorkspaceChangesCannotHideOrConsumeAnotherScope() {
        var before = candidate();
        jdbc.update("UPDATE ma_session_head SET workspace_id = 'other'");
        assertThat(store.recordPending(before, false)).isFalse();
        assertThat(store.claim(before)).isFalse();
        assertThat(store.findPending("workspace", 8)).isEmpty();
        jdbc.update("UPDATE ma_session_head SET workspace_id = 'workspace', tenant_id = 'Tenant'");
        assertThat(store.findPending("workspace", 8)).isEmpty();
    }

    @Test
    void missingOrCorruptOrCompactedProofIsNeverTreatedAsConsumption() {
        append("input.accepted", "turn", "monitor");
        var pending = candidate();
        jdbc.update("UPDATE ma_session_journal_tx SET record_digest = ?", "b".repeat(64));
        assertThatThrownBy(() -> store.hasPendingInput(pending)).hasMessageContaining("cannot prove");
        jdbc.update("DELETE FROM ma_session_journal_tx");
        assertThatThrownBy(() -> store.hasPendingInput(pending)).hasMessageContaining("cannot prove");
        jdbc.update("UPDATE ma_session_head SET compacted_through_revision = 1");
        var compacted = new JdbcWakeRecoveryStore.Candidate("tenant", "workspace", "session",
                pending.journalRevision(), pending.committedSequence(), 1, null, null, false);
        assertThatThrownBy(() -> store.hasPendingInput(compacted)).hasMessageContaining("cannot prove");
        assertThat(store.findPending("workspace", 8)).isEmpty();
        assertThat(store.claim(pending)).isFalse();
        assertThat(store.recordPending(pending, false)).isFalse();
    }

    @Test
    void aWakeLinksTheSessionsLatestTracedTurn() {
        var wake = new JdbcWakeRecoveryStore.Candidate("tenant", "workspace", "session", 0, 0, 0, null, null, false);
        assertThat(store.latestTurnTraceContext(wake)).isNull();
        String older = "00-" + "1".repeat(32) + "-" + "a".repeat(16) + "-01";
        String latest = "00-" + "2".repeat(32) + "-" + "b".repeat(16) + "-01";
        insertTurn("session", "older", older, "vendor=older");
        insertTurn("session", "latest", latest, "vendor=latest");
        insertTurn("session", "untraced", null, null);
        insertTurn("other", "other", "00-" + "3".repeat(32) + "-" + "c".repeat(16) + "-01", null);
        var linked = store.latestTurnTraceContext(wake);
        assertThat(linked.traceparent()).isEqualTo(latest);
        assertThat(linked.tracestate()).isEqualTo("vendor=latest");
    }

    private void insertTurn(String session, String turn, String traceparent, String tracestate) {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                        + " status, gmt_create, gmt_modified, traceparent, tracestate)"
                        + " VALUES ('tenant', ?, ?, ?, '[]', 'digest', 'COMPLETED', 1, 1, ?, ?)",
                session, turn, session + "-" + turn, traceparent, tracestate);
    }

    @Test
    void aFutureSettlementOutsideTheHeadCannotConsumeTheInput() {
        append("input.accepted", "turn", "monitor");
        append("turn.settled", "turn", null);
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 1");
        assertThat(store.hasPendingInput(candidate())).contains(true);
        jdbc.update("UPDATE ma_session_journal_tx SET workspace_id = 'other' WHERE journal_revision = 1");
        assertThatThrownBy(() -> new JdbcWakeRecoveryStore(jdbc).hasPendingInput(candidate())).hasMessageContaining("cannot prove");
    }

    @Test
    void hintOnlyMarksSupportedInputAdmissions() {
        for (String source : List.of("monitor", "channel", "child_agent", "workflow", "automation", "session_message", "loop", "pr_event", "session_delegation")) {
            assertThat(JdbcWakeRecoveryStore.isWakeInput(event("input.accepted", "turn", source))).isTrue();
        }
        assertThat(JdbcWakeRecoveryStore.isWakeInput(event("input.accepted", "turn", "user"))).isFalse();
        assertThat(JdbcWakeRecoveryStore.isWakeInput(event("turn.settled", "turn", null))).isFalse();
    }

    @Test
    void hintedWorkPrecedesLazyBackfillEvenWhenItsKeySortsLast() {
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        for (int index = 0; index < 12; index++) {
            String id = "idle-" + index;
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                    + " VALUES ('tenant', ?, 'qwen-code', 1, 1)", id);
            jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id,"
                            + " harness_session_id, workspace_id, head_kind, state, journal_revision,"
                            + " committed_sequence, compacted_through_revision, writer_generation,"
                            + " activation_epoch, gmt_create, gmt_modified)"
                            + " SELECT tenant_id, ?, ?, workspace_id, head_kind, state,"
                            + " journal_revision, committed_sequence, compacted_through_revision, 1, 0, 1, 1"
                            + " FROM ma_session_head WHERE session_id = ?",
                    id, id, "session");
        }
        assertThat(store.findPending("workspace", 1)).extracting(JdbcWakeRecoveryStore.Candidate::sessionId)
                .containsExactly("session");
        assertThat(store.findPending("workspace", 8)).hasSize(8);
    }

    @Test
    void harnessDrainRowsCannotDisplaceManagedSessionCandidates() {
        var expected = candidate();
        jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id,"
                        + " harness_session_id, workspace_id, head_kind, phase, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 'harness', 'harness', 'workspace', 'HARNESS', 'OPEN', 1, 1)");
        assertThat(store.findPending("workspace", 1)).containsExactly(expected);
    }

    @Test
    void aHeadWhoseSequenceOutrunsTheProvenPrefixIsRefused() {
        append("input.accepted", "turn", "monitor");
        append("turn.settled", "turn", null);
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 2");
        assertThatThrownBy(() -> store.hasPendingInput(candidate())).hasMessageContaining("cannot prove");
    }

    @Test
    void batchedEventsPreservePendingInputsAndTheirMatchingSettlement() {
        appendBatch(event("input.accepted", "turn", "monitor"), event("model.attempt", "turn", null));
        assertThat(store.hasPendingInput(candidate())).contains(true);
        appendBatch(event("input.accepted", "other", "channel"), event("turn.settled", "turn", null),
                event("turn.settled", "other", null));
        assertThat(store.hasPendingInput(candidate())).contains(false);
    }

    @Test
    void longPendingProofYieldsAndResumesWithoutLosingAnEarlierInput() {
        append("input.accepted", "turn", "monitor");
        for (int index = 0; index < 64; index++) {
            append("model.attempt", "turn", null);
        }
        var pending = candidate();
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        for (int pass = 0; pass < 2; pass++) {
            assertThat(store.hasPendingInput(pending)).isEmpty();
            assertThat(reads.contentRevisions).hasSize(pass + 1);
            assertThat(reads.revisions).hasSize(2 * (pass + 1));
            assertThat(jdbc.queryForObject("SELECT wake_head_revision FROM ma_session_head", Long.class)).isNull();
            assertThat(store.findPending("workspace", 8)).containsExactly(pending);
        }
        assertThat(store.hasPendingInput(pending)).contains(true);
        assertThat(reads.contentRevisions).containsExactly(0L, 32L, 64L);
        assertThat(reads.revisions).hasSize(5);
        assertThat(store.hasPendingInput(pending)).contains(true);
        assertThat(reads.contentRevisions).containsExactly(0L, 32L, 64L);
        assertThat(reads.revisions).hasSize(5);
    }

    @Test
    void resumedProofKeepsBothTurnSetsUntilTheCompleteSequenceIsVerified() {
        append("input.accepted", "pending", "monitor");
        append("turn.settled", "settled", null);
        for (int index = 0; index < 30; index++) {
            append("model.attempt", "pending", null);
        }
        append("input.accepted", "settled", "channel");
        for (int index = 0; index < 31; index++) {
            append("model.attempt", "pending", null);
        }
        append("turn.settled", "pending", null);
        var settled = candidate();
        assertThat(store.hasPendingInput(settled)).isEmpty();
        assertThat(store.hasPendingInput(settled)).isEmpty();
        assertThat(store.hasPendingInput(settled)).contains(false);
        assertThat(store.recordPending(settled, false)).isTrue();
        assertThat(store.findPending("workspace", 8)).isEmpty();
    }

    @Test
    void restartOrSecondReplicaResumesPartialProofAndNewHeadDiscardsIt() {
        append("input.accepted", "pending", "monitor");
        for (int index = 0; index < 32; index++) {
            append("model.attempt", "pending", null);
        }
        var before = candidate();
        assertThat(store.hasPendingInput(before)).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_wake_recovery_proof", Long.class)).isEqualTo(1L);

        // A second replica (or restarted process) resumes from revision 32 instead of restarting at 0,
        // completes the proof, and clears the checkpoint row.
        var resumedReads = new CountingJdbcTemplate(jdbc.getDataSource());
        var replicaB = new JdbcWakeRecoveryStore(resumedReads);
        assertThat(replicaB.hasPendingInput(before)).contains(true);
        assertThat(resumedReads.revisions).containsExactly(32L);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_wake_recovery_proof", Long.class)).isZero();

        // Advance the head while a fresh partial checkpoint exists: the stale checkpoint must be
        // discarded and restarted from revision 0 without certifying consumption.
        var fresh = new JdbcWakeRecoveryStore(jdbc);
        assertThat(fresh.hasPendingInput(before)).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_wake_recovery_proof", Long.class)).isEqualTo(1L);
        append("turn.settled", "pending", null);
        var after = candidate();
        var afterReads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(afterReads);
        assertThat(store.recordPending(before, false)).isFalse();
        assertThat(store.hasPendingInput(after)).isEmpty();
        assertThat(afterReads.revisions.getFirst()).isZero();
        assertThat(store.hasPendingInput(after)).contains(false);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_wake_recovery_proof", Long.class)).isZero();
    }

    @Test
    void secondReplicaReusesDeferredLoopCheckpointWithoutRereadingJournal() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        for (int index = 0; index < 40; index++) {
            append("turn.settled", "settled-" + index, null);
        }
        var target = candidate();
        assertThat(store.hasPendingInput(target)).isEmpty();
        assertThat(store.hasPendingInput(target)).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_wake_recovery_proof", Long.class)).isEqualTo(1L);

        // Before notBefore, a second replica reuses the persisted deferred proof with zero journal reads.
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        var replicaB = new JdbcWakeRecoveryStore(reads);
        replicaB.setNowMillis(() -> 1_000_000L);
        assertThat(replicaB.hasPendingInput(target)).isEmpty();
        assertThat(reads.revisions).isEmpty();

        // Once due, the deferred checkpoint expires and the replica proves from revision 0.
        replicaB.setNowMillis(() -> 3_000_000L);
        assertThat(replicaB.hasPendingInput(target)).isEmpty();
        assertThat(reads.revisions.getFirst()).isZero();
        assertThat(replicaB.hasPendingInput(target)).contains(true);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_wake_recovery_proof", Long.class)).isZero();
    }

    @Test
    void corruptCheckpointRowIsDiscardedAndRestartsCleanly() {
        append("input.accepted", "pending", "monitor");
        for (int index = 0; index < 32; index++) {
            append("model.attempt", "pending", null);
        }
        var target = candidate();
        assertThat(store.hasPendingInput(target)).isEmpty();
        jdbc.update("UPDATE ma_wake_recovery_proof SET proof_json = 'not-json'");
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        var replicaB = new JdbcWakeRecoveryStore(reads);
        assertThat(replicaB.hasPendingInput(target)).isEmpty();
        assertThat(reads.revisions.getFirst()).isZero();
        assertThat(replicaB.hasPendingInput(target)).contains(true);
    }

    @Test
    void corruptionAfterAYieldDiscardsItsContinuation() {
        append("input.accepted", "pending", "monitor");
        for (int index = 0; index < 32; index++) {
            append("model.attempt", "pending", null);
        }
        var pending = candidate();
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        assertThat(store.hasPendingInput(pending)).isEmpty();
        jdbc.update("UPDATE ma_session_journal_tx SET record_digest = ? WHERE journal_revision = 33", "c".repeat(64));
        assertThatThrownBy(() -> store.hasPendingInput(pending)).hasMessageContaining("cannot prove");
        jdbc.update("UPDATE ma_session_journal_tx SET record_digest = ? WHERE journal_revision = 1", "c".repeat(64));
        assertThatThrownBy(() -> store.hasPendingInput(pending)).hasMessageContaining("cannot prove");
        assertThat(reads.revisions.getLast()).isZero();
    }

    @Test
    void backlogBeyondCacheCapacityKeepsProgressAndReclaimsIneligibleHolders() {
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        // This large fixture needs one connection, not thousands of short-lived connections.
        transactions.executeWithoutResult(ignored -> {
            append("input.accepted", "pending", "monitor");
            for (int index = 0; index < 32; index++) {
                append("model.attempt", "pending", null);
            }
            for (int index = 0; index < 128; index++) {
                copySession("backlog-" + index);
            }
            var candidates = store.findPending("workspace", 200);
            assertThat(candidates).hasSize(129);
            var completed = new HashSet<JdbcWakeRecoveryStore.Candidate>();
            for (int pass = 0; pass < 4 && completed.size() < candidates.size(); pass++) {
                for (var row : candidates) {
                    if (!completed.contains(row) && store.hasPendingInput(row).equals(java.util.Optional.of(true))) {
                        completed.add(row);
                    }
                }
            }
            assertThat(completed).containsExactlyInAnyOrderElementsOf(candidates);

            store = new JdbcWakeRecoveryStore(jdbc);
            for (var row : candidates.subList(0, 128)) {
                assertThat(store.hasPendingInput(row)).isEmpty();
            }
            var waiting = candidates.getLast();
            jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE session_id <> ?", waiting.sessionId());
            assertThat(store.hasPendingInput(waiting)).isEmpty();
            assertThat(store.hasPendingInput(waiting)).contains(true);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE is_wake_scan_pending = TRUE",
                    Long.class)).isEqualTo(129L);
        });
    }

    private void copySession(String session) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                + " VALUES ('tenant', ?, 'qwen-code', 'ACTIVE', 1, 1)", session);
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id,"
                        + " session_id, harness_session_id, head_kind, state, journal_revision, committed_sequence,"
                        + " compacted_through_revision, writer_generation, activation_epoch,"
                        + " writer_lease_until, gmt_create, gmt_modified) SELECT tenant_id, workspace_id,"
                        + " ?, ?, head_kind, state, journal_revision, committed_sequence, compacted_through_revision,"
                        + " writer_generation, activation_epoch, writer_lease_until, gmt_create, gmt_modified"
                        + " FROM ma_session_head WHERE session_id = ?",
                session, session, "session");
        for (var row : jdbc.queryForList("SELECT * FROM ma_session_journal_tx WHERE session_id = ?", "session")) {
            byte[] bytes = new String((byte[]) row.get("record_bytes"), StandardCharsets.UTF_8)
                    .replace("\"sessionId\":\"session\"", "\"sessionId\":\"" + session + "\"")
                    .getBytes(StandardCharsets.UTF_8);
            jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                            + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence,"
                            + " last_sequence, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch,"
                            + " record_encoding, record_bytes, byte_length, record_digest, gmt_create)"
                            + " VALUES ('tenant', 'workspace', ?, ?, ?, ?, 'fixture', ?, ?, ?, ?, ?, 1, 'writer', ?,"
                            + " 0, 'identity', ?, ?, ?, 1)",
                    session, row.get("journal_revision"), row.get("command_ref"), row.get("transaction_id"),
                    row.get("command_id"), row.get("content_digest"), row.get("first_sequence"),
                    row.get("last_sequence"), row.get("event_count"), "b".repeat(64), bytes, bytes.length,
                    DigestUtils.sha256Hex(bytes));
        }
    }

    private static final class CountingJdbcTemplate extends ManagedSchemaJdbcTemplate {
        private final List<Long> revisions = new ArrayList<>();
        private final List<Long> contentRevisions = new ArrayList<>();
        private final List<Long> contentUpperBounds = new ArrayList<>();
        private final List<Long> contentRows = new ArrayList<>();
        private final List<Integer> contentLimits = new ArrayList<>();
        private Runnable beforeContentQuery;

        private CountingJdbcTemplate(DataSource source) {
            super(source);
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> mapper, Object... arguments) {
            if (sql.contains("FROM ma_session_journal_tx")) {
                revisions.add((Long) arguments[2]);
                if (sql.contains("record_bytes")) {
                    contentRevisions.add((Long) arguments[2]);
                    contentUpperBounds.add((Long) arguments[3]);
                    contentLimits.add((Integer) arguments[4]);
                    if (beforeContentQuery != null) {
                        Runnable action = beforeContentQuery;
                        beforeContentQuery = null;
                        action.run();
                    }
                    return super.query(sql, (result, row) -> {
                        T mapped = mapper.mapRow(result, row);
                        contentRows.add(result.getLong("journal_revision"));
                        return mapped;
                    }, arguments);
                }
            }
            return super.query(sql, mapper, arguments);
        }
    }

    private JdbcWakeRecoveryStore.Candidate candidate() {
        return store.findPending("workspace", 8).getFirst();
    }

    private ObjectNode event(String kind, String turn, String source) {
        ObjectNode event = JSON.createObjectNode().put("v", 1).put("sequence", sequence + 1).put("kind", kind);
        event.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace")
                .put("sessionId", "session");
        var payload = event.putObject("payload").put("turnId", turn).put("inputId", turn);
        if (source != null) {
            payload.put("source", source);
        }
        return event;
    }

    @Test
    void futureOnlyLoopWakeupIsDeferredNotParked() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        // The only unsettled wake input is a not-yet-due wakeup: the proof
        // certifies nothing (empty keeps the durable hint) rather than clearing
        // it, so recovery must not attach yet but must not drop the wakeup.
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        // Once the fire time passes, the same journal attaches the Harness.
        store.setNowMillis(() -> 3_000_000L);
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    @Test
    void dueLoopWakeupStillAttaches() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode due = event("input.accepted", "loop-due", "loop");
        ((ObjectNode) due.get("payload")).put("notBefore", 500_000L);
        appendBatch(due);
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    @Test
    void immediateLoopWakeupWithoutNotBeforeStillAttaches() {
        store.setNowMillis(() -> 1_000_000L);
        append("input.accepted", "loop-now", "loop");
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    @Test
    void nonLoopPendingInputIsUnaffectedByTheLoopExemption() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        ObjectNode monitor = event("input.accepted", "monitor-turn", "monitor");
        appendBatch(future, monitor);
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    @Test
    void sentinelLoopWakeupReplaysWithNotBeforeParity() {
        // A fire-time sentinel wakeup (the autonomous/loop.md sentinel prompt the
        // Harness expands) is a loop input carrying notBefore; the Java replay
        // proof must treat it exactly like the Harness's deferral, not attach early.
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode sentinel = event("input.accepted", "loop:wakeup-sentinel", "loop");
        ((ObjectNode) sentinel.get("payload")).put("notBefore", 5_000_000L);
        appendBatch(sentinel);
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        store.setNowMillis(() -> 6_000_000L);
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    @Test
    void aDeferredOnlyJournalKeepsTheRecoveryHintUntilTheWakeupIsDue() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        // Production arms the hint in the same commit as the wake input
        // (JournalCommit writes is_wake_pending beside the revision). With the
        // hint set, only the hinted pass can return the row — the unhinted
        // fallback filters is_wake_pending = FALSE — so the assertions below
        // exercise the path a real armed Session is discovered through.
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        var deferred = candidate();
        var answer = store.hasPendingInput(deferred);
        assertThat(answer).isEmpty();
        // WakeRecovery.scan records only a present answer; an empty proof keeps
        // the durable hint. Clearing it here (the old false answer) would make
        // findPending drop the Session and the armed wakeup would never fire.
        answer.ifPresent(pending -> store.recordPending(deferred, pending));
        assertThat(store.findPending("workspace", 8)).isNotEmpty();
        // Once due, the same journal is discovered and recorded pending.
        store.setNowMillis(() -> 3_000_000L);
        var due = candidate();
        assertThat(store.hasPendingInput(due)).contains(true);
        assertThat(store.recordPending(due, true)).isTrue();
        assertThat(store.findPending("workspace", 8)).isNotEmpty();
    }

    @Test
    void aPagedProofDoesNotForgetADeferredLoopWakeup() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        // Push the journal well past the 32-revision per-call proof bound so
        // the deferred input and the head land in different proof pages.
        for (int i = 0; i < 200; i++) {
            append("turn.settled", "settled-" + i, null);
        }
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        store.setNowMillis(() -> 1_000_000L);
        // The first scan pages past the deferred input in one batch and certifies nothing.
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        assertThat(reads.contentRevisions).containsExactly(0L);
        assertThat(reads.revisions).hasSize(2);
        // The next scan resumes at the page boundary instead of restarting:
        // a deferred proof refuses the answer, not the progress. Throwing the
        // partial proof away would restart every scan at revision 0 and stop
        // in the same window forever.
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        assertThat(reads.contentRevisions).containsExactly(0L, 32L);
        assertThat(reads.revisions).hasSize(4);
        // Drain to the head; the deferred-only journal keeps the hint (empty).
        var answer = store.hasPendingInput(candidate());
        for (int i = 0; i < 5 && answer.isEmpty(); i++) {
            answer = store.hasPendingInput(candidate());
        }
        assertThat(answer).isEmpty();
        int readsAtHead = reads.revisions.size();
        assertThat(reads.contentRevisions).containsExactly(0L, 32L, 64L, 96L, 128L, 160L, 192L);
        assertThat(readsAtHead).isEqualTo(14);
        // The head-reached deferred proof is cached: the next scan re-reads
        // nothing and still keeps the hint.
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        assertThat(reads.revisions).hasSize(readsAtHead);
        // Once due, the cached deferred proof expires and a fresh proof span
        // counts the input; it attaches at that span's head. A proof that kept
        // skipping the input as deferred would never answer true.
        store.setNowMillis(() -> 3_000_000L);
        var due = store.hasPendingInput(candidate());
        for (int i = 0; i < 9 && due.isEmpty(); i++) {
            due = store.hasPendingInput(candidate());
        }
        assertThat(due).contains(true);
    }

    @Test
    void aWakeInputPastTheProofWindowIsReachedByResumedDeferredProofs() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        for (int i = 0; i < 40; i++) {
            append("turn.settled", "settled-" + i, null);
        }
        // A crashed turn's monitor input lands at the head, past the 32-page
        // window the first call can read.
        append("input.accepted", "monitor-turn", "monitor");
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        // The resumed proof reaches the monitor input and attaches. A proof
        // that restarted at zero every scan would never read past revision 32
        // and would strand the crashed turn for the whole deferral window.
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    @Test
    void aSettledDeferredWakeupReleasesTheHintBeforeItsFireTime() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        // The wakeup is cancelled (its turn settles) while still unfired: the
        // deferred latch must clear so the hint can be retired instead of
        // staying armed until the fire time.
        append("turn.settled", "loop-future", null);
        var settled = candidate();
        assertThat(store.hasPendingInput(settled)).contains(false);
        assertThat(store.recordPending(settled, false)).isTrue();
        assertThat(store.findPending("workspace", 8)).isEmpty();
    }

    @Test
    void aCompleteDeferredProofIsMemoizedAcrossScans() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        ObjectNode monitor = event("input.accepted", "monitor-turn", "monitor");
        appendBatch(future, monitor);
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        store.setNowMillis(() -> 1_000_000L);
        var pending = candidate();
        // The due monitor input makes the proof complete even though a deferred
        // wakeup sits beside it: recovery attaches now.
        assertThat(store.hasPendingInput(pending)).contains(true);
        int readsAfterFirst = reads.revisions.size();
        // The complete proof is memoized, so the next scan answers true without
        // re-reading the journal. An early return before the put would skip the
        // cache and re-prove from revision zero on every scan.
        assertThat(store.hasPendingInput(pending)).contains(true);
        assertThat(reads.revisions).hasSize(readsAfterFirst);
    }

    @Test
    void batchedProofSplitsLargeTransactionsWithinByteBudget() {
        String largePadding = "x".repeat(5 * 1024 * 1024);
        ObjectNode first = event("input.accepted", "large-turn", "monitor");
        ((ObjectNode) first.get("payload")).put("padding", largePadding);
        appendBatch(first);
        ObjectNode second = event("model.attempt", "large-turn", null);
        ((ObjectNode) second.get("payload")).put("padding", largePadding);
        appendBatch(second);
        append("model.attempt", "large-turn", null);
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        assertThat(store.hasPendingInput(candidate())).contains(true);
        // Rev 1 (5 MiB) + rev 2 (5 MiB) exceed MAX_TRANSACTION_BYTES (8 MiB), so rev 1 is fetched alone,
        // then rev 2 (5 MiB) + rev 3 (small) fit together in one 2-row batch.
        assertThat(reads.contentRevisions).containsExactly(0L, 1L);
        assertThat(reads.contentLimits).containsExactly(1, 2);
    }

    @Test
    void retirementGapRefusesStaleProofWithoutFetchingUnbudgetedLaterRows() {
        for (int index = 0; index < 32; index++) {
            append("model.attempt", "turn-" + index, null);
        }
        jdbc.update("UPDATE ma_session_head SET journal_revision = 132 WHERE session_id = 'session'");
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        reads.beforeContentQuery = () -> {
            jdbc.update("DELETE FROM ma_session_journal_tx WHERE tenant_id = 'tenant'"
                    + " AND session_id = 'session' AND journal_revision <= 100");
            for (long revision = 101; revision <= 132; revision++) {
                byte[] bytes = revision <= 102
                        ? "x".repeat(5 * 1024 * 1024).getBytes(StandardCharsets.UTF_8)
                        : new byte[] {'x'};
                jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id,"
                                + " journal_revision, command_ref, transaction_id, operation, command_id,"
                                + " content_digest, first_sequence, last_sequence, event_count, writer_generation,"
                                + " writer_id, writer_token_hash, activation_epoch, record_encoding, record_bytes,"
                                + " byte_length, record_digest, gmt_create) VALUES ('tenant', 'workspace', 'session',"
                                + " ?, ?, ?, 'fixture', ?, ?, 0, 0, 0, 1, 'writer', ?, 0, 'identity', ?, ?, ?, 1)",
                        revision, ManagedIdentityRefs.commandRef("fixture", "gap-" + revision),
                        "tx-gap-" + revision, "command-gap-" + revision, "a".repeat(64), "b".repeat(64),
                        bytes, bytes.length, DigestUtils.sha256Hex(bytes));
            }
        };

        assertThatThrownBy(() -> store.hasPendingInput(candidate()))
                .isInstanceOf(IllegalStateException.class);
        assertThat(reads.contentUpperBounds).containsExactly(32L);
        assertThat(reads.contentRows).isEmpty();
    }

    private void append(String kind, String turn, String source) {
        appendBatch(event(kind, turn, source));
    }

    private void appendBatch(ObjectNode... events) {
        long firstSequence = sequence + 1;
        StringBuilder records = new StringBuilder();
        for (var event : events) {
            event.put("sequence", ++sequence);
            ObjectNode record = JSON.createObjectNode().put("subtype", "managed_session_event_v1");
            record.set("managedSession", event);
            records.append(record).append('\n');
        }
        byte[] bytes = records.toString().getBytes(StandardCharsets.UTF_8);
        revision++;
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                        + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence,"
                        + " last_sequence, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch,"
                        + " record_encoding, record_bytes, byte_length, record_digest, gmt_create)"
                        + " VALUES ('tenant', 'workspace', 'session', ?, ?, ?, 'fixture', ?, ?, ?, ?, ?, 1, 'writer', ?,"
                        + " 0, 'identity', ?, ?, ?, 1)",
                revision, ManagedIdentityRefs.commandRef("fixture", "command-" + revision), "tx-" + revision, "command-" + revision,
                "a".repeat(64), firstSequence, sequence, events.length, "b".repeat(64), bytes, bytes.length, DigestUtils.sha256Hex(bytes));
        jdbc.update("UPDATE ma_session_head SET journal_revision = ?, committed_sequence = ?", revision, sequence);
    }
}
