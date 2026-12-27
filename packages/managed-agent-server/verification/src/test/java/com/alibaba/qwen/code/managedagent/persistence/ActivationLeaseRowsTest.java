package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.PublicationJournalFixture;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ActivationLease;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ActivationRenewal;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Verifies structured activation metadata projection on {@code ma_session_journal_tx}, the
 * record_bytes-free renewal and restore paths, single-query restore lookup, and fail-closed
 * fallback for legacy/unprojected or corrupted rows.
 */
class ActivationLeaseRowsTest {
    private static final String TENANT = "lease-tenant";
    private static final String WORKSPACE = "workspace";
    private static final String SESSION = "lease-session";
    private static final String WORKER = "writer";
    private static final String TOKEN = "b".repeat(32);
    private static final long INITIAL_EXPIRES = 4_102_444_800_000L;
    private static final ObjectMapper JSON = new ObjectMapper();

    private StoreLockTrace trace;
    private ManagedSchemaJdbcTemplate jdbc;
    private JdbcManagedSessionStore store;

    @BeforeEach
    void setUp() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:activation-lease-rows-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        ManagedSchema.initialize(source);
        trace = new StoreLockTrace(source);
        jdbc = new ManagedSchemaJdbcTemplate(trace);
        JdbcManagedSessionStore raw = VerificationFixtures.managedSessionStore(jdbc,
                new JdbcManagedExtensionRecordStore(jdbc), null, null, null, null, null, ignored -> {},
                WriterCredentialPolicy.unbound());
        store = AgentLockContractTest.transactional(raw, trace);
        store.acquireWriter(TENANT, SESSION, TOKEN, new AcquireWriterRequest(WORKSPACE, WORKER, 60_000L));
        store.commit(TENANT, SESSION, TOKEN, JournalLockContractTest.genesis());
        trace.clear();
    }

    @Test
    void committedActivationProjectsMetadataAndSkipsRecordBytesOnRenewalAndRestore() {
        long rev = 1;
        long seq = 0;
        String digest = commitDigest(rev);

        // Non-activation commit leaves the structured activation columns NULL.
        rev = commit(rev, seq, 0, "commitMessage", "cmd-msg", digest,
                eventLine(seq + 1, "message.committed", JSON.createObjectNode()), 1);
        seq += 1;
        digest = commitDigest(rev);
        var plainRow = jdbc.queryForMap("SELECT activation_id, activation_event_epoch, activation_worker_id,"
                + " activation_initial_renewal_seq, activation_initial_expires_at FROM ma_session_journal_tx"
                + " WHERE tenant_id = ? AND session_id = ? AND journal_revision = ?", TENANT, SESSION, rev);
        assertThat(plainRow.values()).containsOnlyNulls();

        // installActivation commits structured metadata alongside record_bytes.
        rev = commit(rev, seq, 2, "installActivation", "cmd-install", digest,
                activationEventLine(seq + 1, "act-1", 2, 1, INITIAL_EXPIRES, WORKER), 1);
        seq += 1;
        digest = commitDigest(rev);
        assertProjectedMetadata(rev, "act-1", 2L, WORKER, 1L, INITIAL_EXPIRES);

        // Unrenewed restore: 1 indexed query, zero record_bytes reads, activationLease == null.
        trace.clear();
        var beforeRenew = store.restore(TENANT, WORKSPACE, SESSION, TOKEN);
        assertThat(beforeRenew.activationLease()).isNull();
        assertNoRecordBytesReadAndBoundedJournalSelects(1);

        // Renew activation in-place via renewWriter: zero record_bytes reads.
        trace.clear();
        var grant = store.renewWriter(TENANT, SESSION, TOKEN,
                new RenewWriterRequest(WORKSPACE, WORKER, 1, 60_000L,
                        new ActivationRenewal("act-1", 2, 2, 60_000L)));
        assertThat(grant.activationLease()).isEqualTo(
                new ActivationLease("act-1", 2, 2, grant.activationLease().expiresAt()));
        assertNoRecordBytesReadAndBoundedJournalSelects(1);

        // Renewed restore: 1 indexed query, zero record_bytes reads, returns renewed lease.
        trace.clear();
        var afterRenew = store.restore(TENANT, WORKSPACE, SESSION, TOKEN);
        assertThat(afterRenew.activationLease()).isEqualTo(grant.activationLease());
        assertNoRecordBytesReadAndBoundedJournalSelects(1);

        // A later renewActivation transaction also projects structured metadata and resets in-place renewal.
        long refreshedExpires = grant.activationLease().expiresAt() + 10_000L;
        rev = commit(rev, seq, 2, "renewActivation", "cmd-renew-tx", digest,
                activationEventLine(seq + 1, "act-1", 2, 3, refreshedExpires, WORKER), 1);
        assertProjectedMetadata(rev, "act-1", 2L, WORKER, 3L, refreshedExpires);

        trace.clear();
        var afterRenewTx = store.restore(TENANT, WORKSPACE, SESSION, TOKEN);
        assertThat(afterRenewTx.activationLease()).isNull();
        assertNoRecordBytesReadAndBoundedJournalSelects(1);

        trace.clear();
        var fourthGrant = store.renewWriter(TENANT, SESSION, TOKEN,
                new RenewWriterRequest(WORKSPACE, WORKER, 1, 60_000L,
                        new ActivationRenewal("act-1", 2, 4, 60_000L)));
        assertThat(fourthGrant.activationLease().renewalSeq()).isEqualTo(4L);
        assertNoRecordBytesReadAndBoundedJournalSelects(1);
    }

    @Test
    void evictedProjectedActivationStillRenewsAndRestoresWithoutAnObjectStore() {
        long rev = commit(1, 0, 2, "installActivation", "cmd-evict", commitDigest(1),
                activationEventLine(1, "act-evict", 2, 1, INITIAL_EXPIRES, WORKER), 1);
        // Simulate journal pack eviction deleting SQL record_bytes while objects == null.
        assertThat(jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND journal_revision = ?",
                TENANT, SESSION, rev)).isEqualTo(1);

        trace.clear();
        var grant = store.renewWriter(TENANT, SESSION, TOKEN,
                new RenewWriterRequest(WORKSPACE, WORKER, 1, 60_000L,
                        new ActivationRenewal("act-evict", 2, 2, 60_000L)));
        assertThat(grant.activationLease().activationId()).isEqualTo("act-evict");
        assertThat(grant.activationLease().renewalSeq()).isEqualTo(2L);
        assertNoRecordBytesReadAndBoundedJournalSelects(1);

        trace.clear();
        var restored = store.restore(TENANT, WORKSPACE, SESSION, TOKEN);
        assertThat(restored.activationLease()).isEqualTo(grant.activationLease());
        assertNoRecordBytesReadAndBoundedJournalSelects(1);
    }

    @Test
    void realInstallPayloadWithoutRenewalSeqProjectsZeroAndRenewsAfterEviction() {
        var payload = JSON.createObjectNode()
                .put("phase", "active")
                .put("activationId", "act-real")
                .put("epoch", 2L)
                .put("expiresAt", INITIAL_EXPIRES)
                .put("workerId", WORKER);
        long rev = commit(1, 0, 2, "installActivation", "cmd-real-install", commitDigest(1),
                eventLine(1, "activation.changed", payload), 1);
        assertProjectedMetadata(rev, "act-real", 2L, WORKER, 0L, INITIAL_EXPIRES);

        trace.clear();
        var firstGrant = store.renewWriter(TENANT, SESSION, TOKEN,
                new RenewWriterRequest(WORKSPACE, WORKER, 1, 60_000L,
                        new ActivationRenewal("act-real", 2, 1, 60_000L)));
        assertThat(firstGrant.activationLease().renewalSeq()).isEqualTo(1L);
        assertNoRecordBytesReadAndBoundedJournalSelects(1);

        trace.clear();
        var restored = store.restore(TENANT, WORKSPACE, SESSION, TOKEN);
        assertThat(restored.activationLease()).isEqualTo(firstGrant.activationLease());
        assertNoRecordBytesReadAndBoundedJournalSelects(1);

        // Journal pack eviction removes record_bytes while objects == null.
        assertThat(jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND journal_revision = ?",
                TENANT, SESSION, rev)).isEqualTo(1);
        trace.clear();
        var secondGrant = store.renewWriter(TENANT, SESSION, TOKEN,
                new RenewWriterRequest(WORKSPACE, WORKER, 1, 60_000L,
                        new ActivationRenewal("act-real", 2, 2, 60_000L)));
        assertThat(secondGrant.activationLease().renewalSeq()).isEqualTo(2L);
        assertNoRecordBytesReadAndBoundedJournalSelects(1);
    }

    @Test
    void legacyUnprojectedRowFallsBackToRecordBytesAndFailsClosedWhenEvictedWithoutObjectStore() {
        byte[] bytes = activationLine("act-legacy", 3, 1, INITIAL_EXPIRES, WORKER).getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence,"
                + " last_sequence, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch,"
                + " record_encoding, record_bytes, byte_length, record_digest, gmt_create) VALUES (?, ?, ?, 2,"
                + " ?, 'tx-legacy', 'installActivation', 'cmd-legacy', REPEAT('0', 64), 1, 1, 1, 1, ?,"
                + " REPEAT('0', 64), 3, 'identity', ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                TENANT, WORKSPACE, SESSION, ManagedIdentityRefs.commandRef("installActivation", "cmd-legacy"),
                WORKER, bytes, bytes.length, JournalStoreRows.sha256(bytes));
        var rows = new JournalStoreRows(jdbc, null);
        var head = new JournalStoreRows.HeadRow(TENANT, WORKSPACE, SESSION, "ACTIVE", false, 1, WORKER, null, null,
                2, 1, "digest", 3, null, 0, 0, "READY", null, "act-legacy", "active", 3L, INITIAL_EXPIRES, 2L,
                null, null, "MANAGED_SESSION", "OPEN", null, null);

        var row = rows.activationLeaseRow(head);
        assertThat(row.revision()).isEqualTo(2L);
        assertThat(row.workerId()).isEqualTo(WORKER);
        assertThat(row.lease()).isEqualTo(new ActivationLease("act-legacy", 3L, 1L, INITIAL_EXPIRES));

        jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND journal_revision = 2", TENANT, SESSION);
        assertThatThrownBy(() -> rows.activationLeaseRow(head))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_journal_corrupt"));
    }

    @Test
    void constraintAndReaderRejectPartialOrInconsistentStructuredMetadata() {
        byte[] bytes = activationLine("act-bad", 2, 1, INITIAL_EXPIRES, WORKER).getBytes(StandardCharsets.UTF_8);
        String digest = JournalStoreRows.sha256(bytes);

        // Partial structured metadata (activation_worker_id NULL) is rejected by CHECK constraint.
        assertThatThrownBy(() -> jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id,"
                + " session_id, journal_revision, command_ref, transaction_id, operation, command_id,"
                + " content_digest, first_sequence, last_sequence, event_count, writer_generation, writer_id,"
                + " writer_token_hash, activation_epoch, record_encoding, record_bytes, byte_length,"
                + " record_digest, activation_id, activation_event_epoch, activation_worker_id,"
                + " activation_initial_renewal_seq, activation_initial_expires_at, gmt_create)"
                + " VALUES (?, ?, ?, 2, ?, 'tx-partial', 'installActivation', 'cmd-partial', REPEAT('0', 64),"
                + " 1, 1, 1, 1, ?, REPEAT('0', 64), 2, 'identity', ?, ?, ?, 'act-bad', 2, NULL, 1, ?, 0)",
                TENANT, WORKSPACE, SESSION, ManagedIdentityRefs.commandRef("installActivation", "cmd-partial"),
                WORKER, bytes, bytes.length, digest, INITIAL_EXPIRES))
                .isInstanceOf(DataIntegrityViolationException.class);

        // Initial renewal sequence beyond the safe-counter bound is rejected by CHECK constraint.
        assertThatThrownBy(() -> jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id,"
                + " session_id, journal_revision, command_ref, transaction_id, operation, command_id,"
                + " content_digest, first_sequence, last_sequence, event_count, writer_generation, writer_id,"
                + " writer_token_hash, activation_epoch, record_encoding, record_bytes, byte_length,"
                + " record_digest, activation_id, activation_event_epoch, activation_worker_id,"
                + " activation_initial_renewal_seq, activation_initial_expires_at, gmt_create)"
                + " VALUES (?, ?, ?, 2, ?, 'tx-over-seq', 'installActivation', 'cmd-over-seq', REPEAT('0', 64),"
                + " 1, 1, 1, 1, ?, REPEAT('0', 64), 2, 'identity', ?, ?, ?, 'act-bad', 2, ?, 9007199254740992, ?, 0)",
                TENANT, WORKSPACE, SESSION, ManagedIdentityRefs.commandRef("installActivation", "cmd-over-seq"),
                WORKER, bytes, bytes.length, digest, WORKER, INITIAL_EXPIRES))
                .isInstanceOf(DataIntegrityViolationException.class);

        // Head mismatch on projected row fails closed with managed_session_journal_corrupt.
        long rev = commit(1, 0, 2, "installActivation", "cmd-mismatch", commitDigest(1),
                activationEventLine(1, "act-good", 2, 1, INITIAL_EXPIRES, WORKER), 1);
        var rows = new JournalStoreRows(jdbc, null);
        var mismatchedHead = new JournalStoreRows.HeadRow(TENANT, WORKSPACE, SESSION, "ACTIVE", false, 1, WORKER,
                null, null, rev, 1, "digest", 2, null, 0, 0, "READY", null, "act-other", "active", 2L,
                INITIAL_EXPIRES, rev, null, null, "MANAGED_SESSION", "OPEN", null, null);
        assertThatThrownBy(() -> rows.activationLeaseRow(mismatchedHead))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_journal_corrupt"));

        // Corrupt saved renewal_seq <= initial_renewal_seq fails closed.
        jdbc.update("UPDATE ma_session_journal_tx SET activation_lease_until = ?, activation_renewal_seq = 1"
                + " WHERE tenant_id = ? AND session_id = ? AND journal_revision = ?",
                INITIAL_EXPIRES, TENANT, SESSION, rev);
        var matchingHead = new JournalStoreRows.HeadRow(TENANT, WORKSPACE, SESSION, "ACTIVE", false, 1, WORKER,
                null, null, rev, 1, "digest", 2, null, 0, 0, "READY", null, "act-good", "active", 2L,
                INITIAL_EXPIRES, rev, null, null, "MANAGED_SESSION", "OPEN", null, null);
        assertThatThrownBy(() -> rows.activationLeaseRow(matchingHead))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_journal_corrupt"));

        // Even if the SQL CHECK constraint is absent/disabled, Java fails closed on partial structured columns.
        jdbc.execute("ALTER TABLE ma_session_journal_tx DROP CONSTRAINT ck_ma_activation_record_metadata");
        jdbc.update("UPDATE ma_session_journal_tx SET activation_lease_until = NULL, activation_renewal_seq = NULL,"
                + " activation_worker_id = NULL WHERE tenant_id = ? AND session_id = ? AND journal_revision = ?",
                TENANT, SESSION, rev);
        assertThatThrownBy(() -> rows.activationLeaseRow(matchingHead))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_journal_corrupt"));
    }

    @Test
    void extractCommitMetadataSkipsNonStandardPayloadsCleanly() throws Exception {
        var valid = List.of(JSON.readTree(activationLine("act-1", 2, 1, INITIAL_EXPIRES, WORKER)));
        assertThat(ActivationLeaseRows.extractCommitMetadata("commitMessage", valid)).isNull();
        assertThat(ActivationLeaseRows.extractCommitMetadata("installActivation", List.of())).isNull();
        assertThat(ActivationLeaseRows.extractCommitMetadata("installActivation", valid))
                .isEqualTo(new ActivationLeaseRows.CommitMetadata("act-1", 2L, WORKER, 1L, INITIAL_EXPIRES));
        assertThat(ActivationLeaseRows.extractCommitMetadata("renewActivation", valid))
                .isEqualTo(new ActivationLeaseRows.CommitMetadata("act-1", 2L, WORKER, 1L, INITIAL_EXPIRES));

        // The shipped client omits renewalSeq on installActivation and readers treat it as 0.
        assertThat(ActivationLeaseRows.extractCommitMetadata("installActivation",
                List.of(JSON.readTree(activationLine("act-1", 2, 0, INITIAL_EXPIRES, WORKER)))))
                .isEqualTo(new ActivationLeaseRows.CommitMetadata("act-1", 2L, WORKER, 0L, INITIAL_EXPIRES));
        String omittedRenewal = "{\"managedSession\":{\"kind\":\"activation.changed\",\"payload\":{\"phase\":\"active\","
                + "\"activationId\":\"act-1\",\"epoch\":2,\"expiresAt\":" + INITIAL_EXPIRES
                + ",\"workerId\":\"" + WORKER + "\"}}}\n";
        assertThat(ActivationLeaseRows.extractCommitMetadata("installActivation",
                List.of(JSON.readTree(omittedRenewal))))
                .isEqualTo(new ActivationLeaseRows.CommitMetadata("act-1", 2L, WORKER, 0L, INITIAL_EXPIRES));

        // Released phase, overlong id (>128), non-integral epoch/expiresAt, or negative renewalSeq return null.
        for (String line : List.of(
                "{\"managedSession\":{\"kind\":\"activation.changed\",\"payload\":{\"phase\":\"released\","
                        + "\"activationId\":\"a\",\"epoch\":2,\"renewalSeq\":1,\"expiresAt\":100,\"workerId\":\"w\"}}}",
                activationLine("x".repeat(129), 2, 1, INITIAL_EXPIRES, WORKER),
                activationLine("act-1", 2, 1, INITIAL_EXPIRES, "w".repeat(129)),
                "{\"managedSession\":{\"kind\":\"activation.changed\",\"payload\":{\"phase\":\"active\","
                        + "\"activationId\":\"a\",\"epoch\":2.5,\"renewalSeq\":1,\"expiresAt\":100,\"workerId\":\"w\"}}}",
                "{\"managedSession\":{\"kind\":\"activation.changed\",\"payload\":{\"phase\":\"active\","
                        + "\"activationId\":\"a\",\"epoch\":2,\"renewalSeq\":1,\"expiresAt\":\"1e100000000\",\"workerId\":\"w\"}}}",
                activationLine("act-1", 2, -1, INITIAL_EXPIRES, WORKER),
                activationLine("act-1", 0, 1, INITIAL_EXPIRES, WORKER))) {
            assertThat(ActivationLeaseRows.extractCommitMetadata("installActivation", List.of(JSON.readTree(line))))
                    .as(line).isNull();
        }
    }

    private long commit(long expectedRev, long expectedSeq, long activationEpoch, String operation,
            String commandId, String previousCommitDigest, String records, int eventCount) {
        String payload = records + PublicationJournalFixture.COMMIT_MARKER;
        byte[] bytes = payload.getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(bytes);
        String commitDigest = DigestUtils.sha256Hex(
                (previousCommitDigest == null ? "" : previousCommitDigest) + ":" + commandId + ":" + digest);
        var receipt = store.commit(TENANT, SESSION, TOKEN, new CommitTransactionRequest(
                WORKSPACE, WORKER, 1, expectedRev, expectedSeq, "tx-" + commandId, operation, commandId,
                digest, expectedSeq + 1, expectedSeq + eventCount, eventCount, digest,
                previousCommitDigest, commitDigest, activationEpoch, null, eventCount + 1,
                Base64.getEncoder().encodeToString(bytes), digest, List.of()));
        return receipt.journalRevision();
    }

    private static String eventLine(long sequence, String kind, JsonNode payload) {
        var sessionKey = JSON.createObjectNode()
                .put("tenantId", TENANT)
                .put("workspaceId", WORKSPACE)
                .put("sessionId", SESSION);
        return PublicationJournalFixture.event(sequence, kind, payload, sessionKey, 1);
    }

    private static String activationEventLine(long sequence, String activationId, long epoch, long renewalSeq,
            long expiresAt, String workerId) {
        var payload = JSON.createObjectNode()
                .put("phase", "active")
                .put("activationId", activationId)
                .put("epoch", epoch)
                .put("renewalSeq", renewalSeq)
                .put("expiresAt", expiresAt)
                .put("workerId", workerId);
        return eventLine(sequence, "activation.changed", payload);
    }

    private String commitDigest(long revision) {
        return jdbc.queryForObject("SELECT commit_digest FROM ma_session_journal_tx"
                + " WHERE tenant_id = ? AND session_id = ? AND journal_revision = ?",
                String.class, TENANT, SESSION, revision);
    }

    private void assertProjectedMetadata(long revision, String activationId, long epoch,
            String workerId, long renewalSeq, long expiresAt) {
        var row = jdbc.queryForMap("SELECT activation_id, activation_event_epoch, activation_worker_id,"
                + " activation_initial_renewal_seq, activation_initial_expires_at FROM ma_session_journal_tx"
                + " WHERE tenant_id = ? AND session_id = ? AND journal_revision = ?", TENANT, SESSION, revision);
        assertThat(row.get("activation_id")).isEqualTo(activationId);
        assertThat(((Number) row.get("activation_event_epoch")).longValue()).isEqualTo(epoch);
        assertThat(row.get("activation_worker_id")).isEqualTo(workerId);
        assertThat(((Number) row.get("activation_initial_renewal_seq")).longValue()).isEqualTo(renewalSeq);
        assertThat(((Number) row.get("activation_initial_expires_at")).longValue()).isEqualTo(expiresAt);
    }

    private void assertNoRecordBytesReadAndBoundedJournalSelects(int maxJournalSelects) {
        List<String> journalSelects = trace.events().stream()
                .filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql)
                .filter(sql -> sql != null && sql.contains("from ma_session_journal_tx"))
                .toList();
        assertThat(journalSelects).hasSize(maxJournalSelects);
        assertThat(journalSelects).noneMatch(sql -> sql.contains("record_bytes"));
    }

    private static String activationLine(String activationId, long epoch, long renewalSeq,
            long expiresAt, String workerId) {
        return "{\"managedSession\":{\"kind\":\"activation.changed\",\"payload\":{\"phase\":\"active\","
                + "\"activationId\":\"" + activationId + "\",\"epoch\":" + epoch
                + ",\"renewalSeq\":" + renewalSeq + ",\"expiresAt\":" + expiresAt
                + ",\"workerId\":\"" + workerId + "\"}}}\n";
    }
}
