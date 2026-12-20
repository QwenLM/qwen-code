package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.RowMapper;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Each activation renewal reads the Session's current activation row, three
 * times a minute for every resident Session. Renewals update that row in
 * place, so it is as old as the activation; the read must not walk back over
 * the transactions committed since.
 */
class ActivationLeaseLookupMySqlIT {
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final long EXPIRES_AT = 4_102_444_800_000L;

    @Test
    void tenfoldActivationHistoryKeepsTheLeaseLookupBoundedByItsIndex() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new CapturingJdbc(database.source());
            var rows = new JournalStoreRows(jdbc, null);
            // An earlier activation and its history, then the current one:
            // installed, renewed once by a later transaction, then history.
            var journal = new ArrayList<Object[]>();
            journal.add(transaction(1, 1, "installActivation", activation("earlier", 1, 1)));
            for (int revision = 2; revision <= 100; revision++) {
                journal.add(transaction(revision, 1, "commit", "{\"other\":true}"));
            }
            journal.add(transaction(101, 2, "installActivation", activation("current", 2, 1)));
            journal.add(transaction(102, 2, "commit", "{\"other\":true}"));
            journal.add(transaction(103, 2, "renewActivation", activation("current", 2, 2)));
            insert(jdbc, journal);
            int committed = 103;
            for (int size : new int[] {1000, 10000}) {
                var history = new ArrayList<Object[]>();
                for (int revision = committed + 1; revision <= 103 + size; revision++) {
                    history.add(transaction(revision, 2, "commit", "{\"other\":true}"));
                }
                insert(jdbc, history);
                committed = 103 + size;
                jdbc.execute("ANALYZE TABLE ma_session_journal_tx");

                var lease = rows.activationLeaseRow(head(committed));
                assertThat(lease.revision()).isEqualTo(103);
                assertThat(lease.workerId()).isEqualTo("worker");
                assertThat(lease.lease().activationId()).isEqualTo("current");
                assertThat(lease.lease().renewalSeq()).isEqualTo(2);

                var plan = ExecutedQueryPlan.explain(jdbc, jdbc.lookup.sql(), jdbc.lookup.arguments());
                assertThat(plan.tableScan()).as(plan.text()).isFalse();
                assertThat(plan.usesIndex("idx_ma_session_journal_tx_activation")).as(plan.text()).isTrue();
                assertThat(plan.rowCounts()).as(plan.text()).isNotEmpty();
                for (double count : plan.rowCounts()) {
                    assertThat(count).as(plan.text()).isLessThanOrEqualTo(5);
                }
            }
        }
    }

    @Test
    void projectedMetadataSkipsRecordBytesAndRestoreStaysBoundedByIndex() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new CapturingJdbc(database.source());
            var rows = new JournalStoreRows(jdbc, null);
            byte[] evictedBytes = (activation("projected", 2, 1) + "\n").getBytes(StandardCharsets.UTF_8);
            jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                            + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence,"
                            + " last_sequence, event_count, writer_generation, writer_id, writer_token_hash,"
                            + " activation_epoch, record_encoding, record_bytes, byte_length, record_digest,"
                            + " activation_id, activation_event_epoch, activation_worker_id,"
                            + " activation_initial_renewal_seq, activation_initial_expires_at, gmt_create)"
                            + " VALUES ('tenant', 'workspace', 'session', 1, ?, 'tx-1', 'installActivation',"
                            + " 'cmd-1', REPEAT('0', 64), 1, 1, 1, 1, 'worker', REPEAT('0', 64), 2, 'identity',"
                            + " NULL, ?, ?, 'projected', 2, 'worker', 1, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                    ManagedIdentityRefs.commandRef("installActivation", "cmd-1"), evictedBytes.length,
                    JournalStoreRows.sha256(evictedBytes), EXPIRES_AT);
            var history = new ArrayList<Object[]>();
            for (int revision = 2; revision <= 10_001; revision++) {
                history.add(transaction(revision, 2, "commit", "{\"other\":true}"));
            }
            insert(jdbc, history);
            jdbc.execute("ANALYZE TABLE ma_session_journal_tx");

            var unrenewedHead = head(10_001, "projected", EXPIRES_AT);
            jdbc.journalQueries.clear();
            var leaseRow = rows.activationLeaseRow(unrenewedHead);
            assertThat(leaseRow.revision()).isEqualTo(1L);
            assertThat(leaseRow.workerId()).isEqualTo("worker");
            assertThat(leaseRow.lease().renewalSeq()).isEqualTo(1L);
            assertThat(jdbc.journalQueries).hasSize(1);
            assertThat(jdbc.journalQueries.getFirst().sql()).doesNotContain("record_bytes");
            assertBoundedPlan(jdbc, jdbc.journalQueries.getFirst());

            jdbc.journalQueries.clear();
            var restoredBeforeRenew = rows.restoreHead(unrenewedHead);
            assertThat(restoredBeforeRenew.activationLease()).isNull();
            assertThat(jdbc.journalQueries).hasSize(1);
            assertThat(jdbc.journalQueries.getFirst().sql()).doesNotContain("record_bytes");
            assertBoundedPlan(jdbc, jdbc.journalQueries.getFirst());

            long renewedUntil = EXPIRES_AT + 60_000L;
            jdbc.update("UPDATE ma_session_journal_tx SET activation_lease_until = ?, activation_renewal_seq = 2"
                    + " WHERE tenant_id = 'tenant' AND session_id = 'session' AND journal_revision = 1",
                    renewedUntil);
            var renewedHead = head(10_001, "projected", renewedUntil);
            jdbc.journalQueries.clear();
            var restoredAfterRenew = rows.restoreHead(renewedHead);
            assertThat(restoredAfterRenew.activationLease()).isNotNull();
            assertThat(restoredAfterRenew.activationLease().renewalSeq()).isEqualTo(2L);
            assertThat(restoredAfterRenew.activationLease().expiresAt()).isEqualTo(renewedUntil);
            assertThat(jdbc.journalQueries).hasSize(1);
            assertThat(jdbc.journalQueries.getFirst().sql()).doesNotContain("record_bytes");
            assertBoundedPlan(jdbc, jdbc.journalQueries.getFirst());

            // Real MySQL enforces ck_ma_activation_record_metadata against partial columns.
            assertThatThrownBy(() -> jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id,"
                            + " session_id, journal_revision, command_ref, transaction_id, operation, command_id,"
                            + " content_digest, first_sequence, last_sequence, event_count, writer_generation,"
                            + " writer_id, writer_token_hash, activation_epoch, record_encoding, record_bytes,"
                            + " byte_length, record_digest, activation_id, activation_event_epoch,"
                            + " activation_worker_id, activation_initial_renewal_seq,"
                            + " activation_initial_expires_at, gmt_create)"
                            + " VALUES ('tenant', 'workspace', 'session', 10002, ?, 'tx-bad', 'installActivation',"
                            + " 'cmd-bad', REPEAT('0', 64), 1, 1, 1, 1, 'worker', REPEAT('0', 64), 2, 'identity',"
                            + " NULL, ?, ?, 'partial', 2, NULL, 1, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                    ManagedIdentityRefs.commandRef("installActivation", "cmd-bad"), evictedBytes.length,
                    JournalStoreRows.sha256(evictedBytes), EXPIRES_AT))
                    .isInstanceOf(DataAccessException.class)
                    .hasMessageContaining("ck_ma_activation_record_metadata");
        }
    }

    @Test
    void zeroInitialRenewalSeqProjectsFromRealInstallPayloadAndSkipsRecordBytes() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new CapturingJdbc(database.source());
            var rows = new JournalStoreRows(jdbc, null);
            // The shipped client omits renewalSeq on installActivation: initial sequence is 0 and
            // record_bytes may be evicted without an object store.
            jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                            + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence,"
                            + " last_sequence, event_count, writer_generation, writer_id, writer_token_hash,"
                            + " activation_epoch, record_encoding, record_bytes, byte_length, record_digest,"
                            + " activation_id, activation_event_epoch, activation_worker_id,"
                            + " activation_initial_renewal_seq, activation_initial_expires_at, gmt_create)"
                            + " VALUES ('tenant', 'workspace', 'session', 1, ?, 'tx-real', 'installActivation',"
                            + " 'cmd-real', REPEAT('0', 64), 1, 1, 1, 1, 'worker', REPEAT('0', 64), 2, 'identity',"
                            + " NULL, 0, ?, 'real', 2, 'worker', 0, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                    ManagedIdentityRefs.commandRef("installActivation", "cmd-real"),
                    JournalStoreRows.sha256(new byte[0]), EXPIRES_AT);
            jdbc.execute("ANALYZE TABLE ma_session_journal_tx");

            var unrenewedHead = head(1, "real", EXPIRES_AT);
            jdbc.journalQueries.clear();
            var leaseRow = rows.activationLeaseRow(unrenewedHead);
            assertThat(leaseRow.revision()).isEqualTo(1L);
            assertThat(leaseRow.lease().renewalSeq()).isZero();
            assertThat(jdbc.journalQueries).hasSize(1);
            assertThat(jdbc.journalQueries.getFirst().sql()).doesNotContain("record_bytes");

            long renewedUntil = EXPIRES_AT + 60_000L;
            jdbc.update("UPDATE ma_session_journal_tx SET activation_lease_until = ?, activation_renewal_seq = 1"
                    + " WHERE tenant_id = 'tenant' AND session_id = 'session' AND journal_revision = 1",
                    renewedUntil);
            var renewedHead = head(1, "real", renewedUntil);
            jdbc.journalQueries.clear();
            var restored = rows.restoreHead(renewedHead);
            assertThat(restored.activationLease()).isNotNull();
            assertThat(restored.activationLease().renewalSeq()).isEqualTo(1L);
            assertThat(restored.activationLease().expiresAt()).isEqualTo(renewedUntil);
            assertThat(jdbc.journalQueries).hasSize(1);
            assertThat(jdbc.journalQueries.getFirst().sql()).doesNotContain("record_bytes");
        }
    }

    private static void assertBoundedPlan(CapturingJdbc jdbc, Query query) {
        var plan = ExecutedQueryPlan.explain(jdbc, query.sql(), query.arguments());
        assertThat(plan.tableScan()).as(plan.text()).isFalse();
        assertThat(plan.usesIndex("idx_ma_session_journal_tx_activation")).as(plan.text()).isTrue();
        assertThat(plan.rowCounts()).as(plan.text()).isNotEmpty();
        for (double count : plan.rowCounts()) {
            assertThat(count).as(plan.text()).isLessThanOrEqualTo(5);
        }
    }

    private static JournalStoreRows.HeadRow head(long journalRevision) {
        return head(journalRevision, "current", EXPIRES_AT);
    }

    private static JournalStoreRows.HeadRow head(long journalRevision, String activationId, long expiresAt) {
        return new JournalStoreRows.HeadRow(TENANT, "workspace", SESSION, "ACTIVE", false, 1, "worker", null, null,
                journalRevision, journalRevision, "digest", 2, null, 0, 0, "READY", null, activationId, "active", 2L,
                expiresAt, journalRevision, null, null, "MANAGED_SESSION", "OPEN", null, null);
    }

    private static String activation(String activationId, long epoch, long renewalSeq) {
        return "{\"managedSession\":{\"kind\":\"activation.changed\",\"payload\":{\"phase\":\"active\","
                + "\"activationId\":\"" + activationId + "\",\"epoch\":" + epoch + ",\"renewalSeq\":" + renewalSeq
                + ",\"expiresAt\":" + EXPIRES_AT + ",\"workerId\":\"worker\"}}}";
    }

    private static Object[] transaction(long revision, long epoch, String operation, String firstLine) {
        byte[] bytes = (firstLine + "\n").getBytes(StandardCharsets.UTF_8);
        return new Object[] {revision, ManagedIdentityRefs.commandRef(operation, "command-" + revision),
                "transaction-" + revision, operation, "command-" + revision, epoch, bytes, bytes.length,
                JournalStoreRows.sha256(bytes)};
    }

    private static void insert(CapturingJdbc jdbc, List<Object[]> rows) {
        jdbc.batchUpdate("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence,"
                + " last_sequence, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch,"
                + " record_encoding, record_bytes, byte_length, record_digest, gmt_create) VALUES ('tenant',"
                + " 'workspace', 'session', ?, ?, ?, ?, ?, REPEAT('0', 64), 1, 1, 1, 1, 'worker', REPEAT('0', 64),"
                + " ?, 'identity', ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")", rows);
    }

    private record Query(String sql, Object[] arguments) {}

    private static final class CapturingJdbc extends ManagedSchemaJdbcTemplate {
        private Query lookup;
        private final List<Query> journalQueries = new ArrayList<>();

        private CapturingJdbc(DataSource source) {
            super(source);
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
            if (sql.contains("FROM ma_session_journal_tx")) {
                var captured = new Query(sql, args.clone());
                journalQueries.add(captured);
                if (sql.contains("ORDER BY journal_revision DESC LIMIT 1")) {
                    lookup = captured;
                }
            }
            return super.query(sql, mapper, args);
        }

        @Override
        public List<Map<String, Object>> queryForList(String sql, Object... args) {
            if (sql.contains("FROM ma_session_journal_tx")) {
                journalQueries.add(new Query(sql, args.clone()));
            }
            return super.queryForList(sql, args);
        }
    }
}
