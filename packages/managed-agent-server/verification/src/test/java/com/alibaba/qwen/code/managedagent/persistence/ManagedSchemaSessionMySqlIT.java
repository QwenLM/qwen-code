package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@Execution(ExecutionMode.SAME_THREAD)
public class ManagedSchemaSessionMySqlIT extends ManagedSchemaSessionStoreTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }

    @Test
    void tenfoldHistoryKeepsMessageBodyReadsBounded() {
        var session =
                jdbc.queryForMap(
                        "SELECT tenant_id, session_id FROM ma_session WHERE session_kind ="
                            + " 'PUBLIC'");
        String tenant = (String) session.get("tenant_id");
        String id = (String) session.get("session_id");
        tx.executeWithoutResult(
                status -> {
                    store.appendPublicEventIfAbsent(
                            tenant,
                            id,
                            "turn",
                            "item.output_text.delta",
                            Map.of("itemId", "item", "text", "x".repeat(70_000)),
                            false,
                            UUID.randomUUID().toString());
                    store.materializeNextBatch(tenant, id, 100);
                });
        String resource =
                jdbc.queryForObject(
                        "SELECT body_resource_ref FROM ma_message WHERE tenant_id = ? AND"
                            + " session_id = ?",
                        String.class,
                        tenant,
                        id);
        seedHistory(tenant, id, 0, 1000);
        String body =
                "SELECT inline_bytes, byte_length, sha256 FROM ma_resource WHERE tenant_id = ?"
                        + " AND session_id = ? AND resource_id = ?"
                        + " AND state = 'REFERENCED' AND deletion_operation_ref IS NULL";
        var reads = scanned(body, tenant, id, bodyResourceId(resource));
        seedHistory(tenant, id, 1000, 10_000);
        assertThat(scanned(body, tenant, id, bodyResourceId(resource)).scannedRows()).isEqualTo(reads.scannedRows());
        assertThat(tx.execute(status -> store.findMessagePage(tenant, id, null, 10, false)).items()).hasSize(1);
        var recent = tx.execute(status -> store.findMessagePage(tenant, id, null, 1, true));
        assertThat(recent.items()).hasSize(1);
        assertThat(recent.items().getFirst().itemId()).isEqualTo("item");
        assertThat(recent.hasMore()).isFalse();
        assertThat(recent.nextCursor()).isNull();
    }

    @Test
    void retirementDeletionWaitsForEventStreamLockAndRetiredMaterializationSkips() throws Exception {
        var session =
                jdbc.queryForMap(
                        "SELECT tenant_id, session_id FROM ma_session WHERE session_kind = 'PUBLIC'");
        String tenant = (String) session.get("tenant_id");
        String id = (String) session.get("session_id");
        tx.executeWithoutResult(status -> {
            store.appendPublicEventIfAbsent(tenant, id, "turn", "item.output_text.delta",
                    Map.of("itemId", "item-retire", "text", "before-retire"), false,
                    UUID.randomUUID().toString());
            store.materializeNextBatch(tenant, id, 100);
            store.appendPublicEventIfAbsent(tenant, id, "turn", "item.output_text.delta",
                    Map.of("itemId", "item-late", "text", "after-retire"), false,
                    UUID.randomUUID().toString());
            jdbc.update("UPDATE ma_session SET status = 'DELETED', retired_at = " + ManagedSchemaTime.SQL_NOW
                    + " WHERE tenant_id = ? AND session_id = ?", tenant, id);
        });
        try (Connection blocker = database.source().getConnection();
                var executor = Executors.newSingleThreadExecutor()) {
            blocker.setAutoCommit(false);
            try (var lockStream = blocker.prepareStatement(
                    "SELECT covered_sequence FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                            + " AND stream_kind = 'SESSION' AND stream_id = '' FOR UPDATE")) {
                lockStream.setString(1, tenant);
                lockStream.setString(2, id);
                lockStream.executeQuery();
            }
            var deletion = executor.submit(() -> tx.execute(
                    status -> ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, tenant, id, 16)));
            assertThatThrownBy(() -> deletion.get(500, TimeUnit.MILLISECONDS))
                    .as("deleteOwnerBatch waits for an in-flight materialization holding ma_event_stream")
                    .isInstanceOf(TimeoutException.class);
            blocker.rollback();
            assertThat(deletion.get(10, TimeUnit.SECONDS)).isTrue();
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_message WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, id)).isZero();
        var late = tx.execute(status -> store.materializeNextBatch(tenant, id, 100));
        assertThat(late.advanced()).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_message WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, id)).isZero();
    }

    private static String bodyResourceId(String resourceRef) {
        return ManagedIdentityRef.decode(resourceRef.getBytes(StandardCharsets.US_ASCII)).get(2);
    }

    private ExecutedQueryPlan.Plan scanned(String sql, Object... arguments) {
        var plan = ExecutedQueryPlan.explain(jdbc, sql, arguments);
        assertThat(plan.tableScan()).as(plan.text()).isFalse();
        assertThat(plan.scannedRows()).as(plan.text()).isBetween(0L, 10L);
        assertThat(plan.preExecutionPageReads()).as(plan.text()).isBetween(0L, 10L);
        assertThat(plan.scannedRows() > 0 || plan.preExecutionPageReads() > 0)
                .as("Actual row or optimization-stage page reads: %s", plan.text()).isTrue();
        return plan;
    }

    private void seedHistory(String tenant, String session, int first, int last) {
        List<Object[]> operations = new ArrayList<>();
        List<Object[]> resources = new ArrayList<>();
        byte[] bytes = "history".getBytes(StandardCharsets.UTF_8);
        String digest = WorkspaceEvidenceResources.digest(bytes);
        for (int i = first; i < last; i++) {
            String identity = "history-" + i;
            operations.add(
                    new Object[] {
                        ManagedIdentityRefs.operationRef("RENAME", tenant, "SESSION", session, session, identity),
                        "SESSION",
                        session,
                        identity,
                        tenant,
                        session,
                        session,
                        "digest",
                        "{}",
                        1,
                        1
                    });
            resources.add(
                    new Object[] {
                        tenant,
                        session,
                        identity,
                        bytes.length,
                        digest,
                        bytes,
                        identity
                    });
        }
        jdbc.batchUpdate(
                "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id,"
                    + " operation_id, operation_kind, tenant_id, session_id, target_kind,"
                    + " target_id, request_digest, request_json, state, phase, delivery_state,"
                    + " gmt_create, gmt_modified) VALUES (?, ?, ?, ?, 'RENAME', ?, ?, 'SESSION', ?,"
                    + " ?, ?, 'COMPLETED', 'COMPLETED', 'COMPLETED', ?, ?)",
                operations);
        jdbc.batchUpdate(
                "INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, publish_command_id, state, gmt_create) VALUES (?, ?, ?, 'managed-context', 1, ?, ?, 'MYSQL_INLINE', ?, ?, 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ")",
                resources);
    }

    @Test
    void projectionResourceCollectorUsesCoveringIndexAndMysqlOnlyReclaimsLargeBodies() {
        var session = jdbc.queryForMap(
                "SELECT tenant_id, session_id FROM ma_session WHERE session_kind = 'PUBLIC'");
        String tenantId = (String) session.get("tenant_id");
        String sessionId = (String) session.get("session_id");
        seedHistory(tenantId, sessionId, 0, 50);
        tx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(tenantId, sessionId,
                "turn-gc", "item.output_text.delta",
                Map.of("itemId", "big-item", "text", "a".repeat(70_000)), false, "ev-gc-1"));
        tx.execute(status -> store.materializeNextBatch(tenantId, sessionId, 100));
        String oldRef = jdbc.queryForObject(
                "SELECT body_resource_ref FROM ma_message WHERE tenant_id = ? AND session_id = ? AND item_id = 'big-item'",
                String.class, tenantId, sessionId);
        tx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(tenantId, sessionId,
                "turn-gc", "item.output_text.delta",
                Map.of("itemId", "big-item", "text", "b"), false, "ev-gc-2"));
        tx.execute(status -> store.materializeNextBatch(tenantId, sessionId, 100));
        jdbc.execute("ANALYZE TABLE ma_resource");

        List<Map<String, Object>> plan = jdbc.queryForList(
                "EXPLAIN SELECT resource_id, tenant_id, session_id FROM ma_resource"
                        + " WHERE retention_until <= " + ManagedSchemaTime.SQL_NOW
                        + " ORDER BY retention_until, tenant_id, session_id, resource_id LIMIT 32");
        assertThat(plan).singleElement().satisfies(row -> {
            assertThat(row.get("key")).isEqualTo("idx_ma_resource_projection_gc");
            assertThat(String.valueOf(row.get("extra"))).contains("Using index");
        });

        String oldId = ManagedIdentityRef.decode(oldRef.getBytes(StandardCharsets.US_ASCII)).get(2);
        var collector = SessionResourceCollectionCollector.mysqlOnly(jdbc,
                new DataSourceTransactionManager(java.util.Objects.requireNonNull(jdbc.getDataSource())),
                new ManagedAgentProperties());
        assertThat(collector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject(
                "SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                String.class, tenantId, sessionId, oldId)).isEqualTo("COLLECTED");
        assertThat(jdbc.queryForObject(
                "SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                byte[].class, tenantId, sessionId, oldId)).isNull();
    }
}
