package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.model.ManagedModelHealthModels.ModelHealthSnapshot;
import com.alibaba.qwen.code.managedagent.model.ManagedModelHealthModels.ModelRouteHealth;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelHealthStore.SessionStatisticsProjection;
import com.alibaba.qwen.code.managedagent.session.ManagedModelHealthAggregator;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedModelHealthMySqlIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String EMPTY_REF = "sha256:" + "0".repeat(64);

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private JdbcTemplate jdbc;
    private ManagedModelHealthQueries queries;

    @BeforeEach
    void initialize() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        DataSource source = database.source();
        Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load().migrate();
        ManagedSchema.validate(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        queries = new ManagedModelHealthQueries(jdbc);
    }

    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void enforcesVisibilityDecodesAllDiagnosticKindsAndBoundsScanOnMysql() throws Exception {
        String tenantA = UUID.randomUUID().toString();
        String tenantB = UUID.randomUUID().toString();
        String wsAllowed = "ws-allowed-" + UUID.randomUUID();
        String wsSecond = "ws-second-" + UUID.randomUUID();
        String wsDenied = "ws-denied-" + UUID.randomUUID();
        String wsTenantB = "ws-b-" + UUID.randomUUID();
        long now = System.currentTimeMillis();

        insertWorkspace(tenantA, wsAllowed);
        insertWorkspace(tenantA, wsSecond);
        insertWorkspace(tenantA, wsDenied);
        insertWorkspace(tenantB, wsTenantB);

        grantWorkspace(tenantA, wsAllowed, "reader-a", "READER");
        grantWorkspace(tenantA, wsSecond, "reader-a", "OPERATOR");
        grantWorkspace(tenantA, wsDenied, "other-actor", "OWNER");
        grantWorkspace(tenantB, wsTenantB, "reader-a", "OWNER");

        // Visible terminal STATS_KIND session in wsAllowed
        String sStats = "sess-stats-" + UUID.randomUUID();
        insertSession(tenantA, sStats, wsAllowed, 0, "other-actor", "ACTIVE", null);
        insertProjection(tenantA, wsAllowed, sStats, ManagedModelDiagnostics.STATS_KIND,
                now - 30_000L, "model-stats", 300L, 700L, 100L);

        // Visible active MAIN_KIND attempt session (schema_version=1, envelope version=2) in wsAllowed
        String sMain = "sess-main-" + UUID.randomUUID();
        insertSession(tenantA, sMain, wsAllowed, 1, "reader-a", "ACTIVE", null);
        insertProjection(tenantA, wsAllowed, sMain, ManagedModelDiagnostics.MAIN_KIND,
                now - 20_000L, "model-main", 400L, 600L, 100L);

        // Visible HOOK_KIND attempt session (schema_version=1, envelope version=2) in wsSecond
        String sHook = "sess-hook-" + UUID.randomUUID();
        insertSession(tenantA, sHook, wsSecond, 0, "other-actor", "ARCHIVED", null);
        insertProjection(tenantA, wsSecond, sHook, ManagedModelDiagnostics.HOOK_KIND,
                now - 10_000L, "model-hook", 500L, 500L, 100L);

        // Excluded: other actor's owner_only session in wsAllowed
        String sOwnerOnly = "sess-owner-only-" + UUID.randomUUID();
        insertSession(tenantA, sOwnerOnly, wsAllowed, 1, "other-actor", "ACTIVE", null);
        insertProjection(tenantA, wsAllowed, sOwnerOnly, ManagedModelDiagnostics.STATS_KIND,
                now - 5_000L, "secret-owner-only", 200L, 800L, 100L);

        // Excluded: unauthorized workspace in tenantA
        String sDenied = "sess-denied-" + UUID.randomUUID();
        insertSession(tenantA, sDenied, wsDenied, 0, "other-actor", "ACTIVE", null);
        insertProjection(tenantA, wsDenied, sDenied, ManagedModelDiagnostics.STATS_KIND,
                now - 5_000L, "secret-denied-ws", 200L, 800L, 100L);

        // Excluded: another tenant
        String sOtherTenant = "sess-other-tenant-" + UUID.randomUUID();
        insertSession(tenantB, sOtherTenant, wsTenantB, 0, "reader-a", "ACTIVE", null);
        insertProjection(tenantB, wsTenantB, sOtherTenant, ManagedModelDiagnostics.STATS_KIND,
                now - 5_000L, "secret-other-tenant", 200L, 800L, 100L);

        // Excluded: soft-deleted session
        String sDeleted = "sess-deleted-" + UUID.randomUUID();
        insertSession(tenantA, sDeleted, wsAllowed, 0, "reader-a", "ACTIVE", now - 1_000L);
        insertProjection(tenantA, wsAllowed, sDeleted, ManagedModelDiagnostics.STATS_KIND,
                now - 5_000L, "secret-deleted", 200L, 800L, 100L);

        // Unscoped query for reader-a sees wsAllowed + wsSecond across STATS/MAIN/HOOK only
        List<SessionStatisticsProjection> allVisible =
                queries.findRecentVisibleStatistics(tenantA, "reader-a", null, 64);
        ModelHealthSnapshot allSnap = ManagedModelHealthAggregator.aggregate(allVisible, now);
        assertThat(allSnap.routes().stream().map(ModelRouteHealth::modelId).toList())
                .containsExactlyInAnyOrder("model-stats", "model-main", "model-hook");

        // Workspace-scoped query for wsAllowed returns only wsAllowed models
        List<SessionStatisticsProjection> scopedVisible =
                queries.findRecentVisibleStatistics(tenantA, "reader-a", wsAllowed, 64);
        ModelHealthSnapshot scopedSnap = ManagedModelHealthAggregator.aggregate(scopedVisible, now);
        assertThat(scopedSnap.routes().stream().map(ModelRouteHealth::modelId).toList())
                .containsExactlyInAnyOrder("model-stats", "model-main");

        // LIMIT ordering keeps most recently settled sessions
        List<SessionStatisticsProjection> topOne =
                queries.findRecentVisibleStatistics(tenantA, "reader-a", null, 1);
        assertThat(topOne).hasSize(1);
        assertThat(topOne.get(0).sessionId()).isEqualTo(sHook);
    }

    private void insertWorkspace(String tenantId, String workspaceId) {
        long now = System.currentTimeMillis();
        jdbc.update("""
                INSERT INTO ma_workspace (
                    tenant_id, workspace_id, workspace_generation, storage_id,
                    display_name, config_ref, policy_ref, state,
                    workspace_kind, is_default, gmt_create, gmt_modified
                ) VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE', 'ROOT', 0, ?, ?)
                """, tenantId, workspaceId, "storage-" + workspaceId, workspaceId, EMPTY_REF, EMPTY_REF, now, now);
    }

    private void grantWorkspace(String tenantId, String workspaceId, String actorId, String role) {
        jdbc.update("""
                INSERT INTO ma_workspace_access (
                    tenant_id, workspace_id, actor_id, role
                ) VALUES (?, ?, ?, ?)
                """, tenantId, workspaceId, actorId, role);
    }

    private void insertSession(
            String tenantId,
            String sessionId,
            String workspaceId,
            int ownerOnly,
            String ownerActor,
            String status,
            Long deletedAt) {
        long now = System.currentTimeMillis();
        jdbc.update("""
                INSERT INTO ma_session (
                    tenant_id, session_id, session_kind, agent_id, status,
                    workspace_id, workspace_generation, workspace_storage_id,
                    cwd_relative, context_config_ref, context_revision,
                    workspace_config_ref, workspace_policy_ref,
                    owner_only, owner_actor_key, creator_actor_key,
                    deleted_at, gmt_create, gmt_modified
                ) VALUES (?, ?, 'PUBLIC', 'qwen-code', ?, ?, 1, ?, '.', ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                tenantId, sessionId, status, workspaceId, "storage-" + workspaceId,
                EMPTY_REF, EMPTY_REF, EMPTY_REF,
                ownerOnly, ownerActor, ownerActor, deletedAt, now, now);
    }

    private void insertProjection(
            String tenantId,
            String workspaceId,
            String sessionId,
            String kind,
            long settledAt,
            String modelId,
            long ttftMs,
            long generationMs,
            long outputTokens) throws Exception {
        String resourceId = "res-" + UUID.randomUUID();
        String modelKey = DigestUtils.sha256Hex("key-" + modelId);
        ObjectNode envelope = JSON.createObjectNode();
        if (ManagedModelDiagnostics.STATS_KIND.equals(kind)) {
            envelope.put("version", 1);
        } else {
            envelope.put("version", 2);
            envelope.put("model", modelId);
            if (ManagedModelDiagnostics.MAIN_KIND.equals(kind)) {
                envelope.put("turnId", "turn-" + UUID.randomUUID());
            } else {
                envelope.put("operationId", "op-" + UUID.randomUUID());
                envelope.put("occurrenceId", "occ-" + UUID.randomUUID());
                envelope.putNull("originTurnId");
                envelope.put("eventName", "SessionStart");
            }
        }
        envelope.putNull("budget");
        envelope.putNull("context");
        ObjectNode stats = envelope.putObject("statistics");
        stats.put("version", 1);
        stats.put("snapshotRevision", 1);
        stats.put("observedAt", settledAt);
        stats.put("rawOutputTokensTotal", outputTokens);
        stats.putObject("coverage").putArray("gaps");
        ObjectNode activeBucket = buildBucket(ttftMs, generationMs, outputTokens);
        ObjectNode emptyBucket = buildEmptyBucket();
        stats.set("totals", activeBucket.deepCopy());
        ObjectNode sources = stats.putObject("sources");
        sources.set("main", activeBucket.deepCopy());
        sources.set("hook", emptyBucket.deepCopy());
        sources.set("compression", emptyBucket.deepCopy());
        stats.set("overflow", emptyBucket.deepCopy());
        stats.put("modelBreakdownOmitted", false);
        stats.put("samplesTruncated", false);

        ArrayNode models = stats.putArray("models");
        ObjectNode model = models.addObject();
        model.put("key", modelKey);
        model.put("name", modelId);
        model.put("nameTruncated", false);
        model.set("metrics", activeBucket.deepCopy());

        ArrayNode recent = stats.putArray("recent");
        ObjectNode sample = recent.addObject();
        sample.put("executionId", UUID.randomUUID().toString());
        sample.put("modelKey", modelKey);
        sample.put("source", "main");
        sample.put("outcome", "success");
        sample.put("at", settledAt);
        sample.put("durationMs", ttftMs + generationMs);
        sample.put("ttftMs", ttftMs);
        sample.put("generationMs", generationMs);
        sample.put("outputTokens", outputTokens);
        sample.put("backoffRetryOrdinal", 0);
        sample.putNull("statusCode");
        sample.putNull("failureKind");

        ManagedModelDiagnostics.requireBody(kind, envelope);

        byte[] bytes = JSON.writeValueAsBytes(envelope);
        String sha = DigestUtils.sha256Hex(bytes);
        jdbc.update("""
                INSERT INTO ma_resource (
                    tenant_id, workspace_id, session_id, resource_id, kind, schema_version,
                    storage_kind, state, byte_length, sha256, inline_bytes, gmt_create
                ) VALUES (?, ?, ?, ?, ?, 1, 'MYSQL_INLINE', 'REFERENCED', ?, ?, ?, ?)
                """,
                tenantId, workspaceId, sessionId, resourceId,
                kind.getBytes(StandardCharsets.UTF_8), bytes.length, sha, bytes, settledAt);
        jdbc.update("""
                INSERT INTO ma_session_record (
                    tenant_id, workspace_id, session_id, record_kind, domain, record_id,
                    revision, record_resource_id, settled_at, gmt_create
                ) VALUES (?, ?, ?, 'DOMAIN', ?, 'latest', 1, ?, ?, ?)
                """,
                tenantId, workspaceId, sessionId, ManagedModelDiagnostics.STATS_DOMAIN,
                resourceId, settledAt, settledAt);
    }

    private static ObjectNode buildBucket(long ttftMs, long generationMs, long outputTokens) {
        ObjectNode metrics = JSON.createObjectNode();
        ObjectNode reqs = metrics.putObject("requests");
        reqs.put("total", 1).put("success", 1).put("error", 0).put("cancelled", 0).put("interrupted", 0);
        ObjectNode tokens = metrics.putObject("tokens");
        tokens.put("prompt", 1000).put("cached", 250).put("candidates", outputTokens)
                .put("thoughts", 0).put("total", 1000 + outputTokens);
        ObjectNode usageKnown = metrics.putObject("usageKnown");
        usageKnown.put("prompt", 1).put("cached", 1).put("candidates", 1).put("thoughts", 1).put("total", 1);
        metrics.put("latencyMs", ttftMs + generationMs);
        ObjectNode timing = metrics.putObject("timing");
        timing.put("ttftCount", 1).put("totalTtftMs", ttftMs)
                .put("generationCount", 1).put("totalGenerationMs", generationMs)
                .put("throughputOutputTokens", outputTokens);
        ObjectNode failures = metrics.putObject("failures");
        failures.put("http", 0).put("transport", 0).put("timeout", 0).put("other", 0);
        metrics.put("backoffRetries", 0);
        return metrics;
    }

    private static ObjectNode buildEmptyBucket() {
        ObjectNode metrics = JSON.createObjectNode();
        ObjectNode reqs = metrics.putObject("requests");
        reqs.put("total", 0).put("success", 0).put("error", 0).put("cancelled", 0).put("interrupted", 0);
        ObjectNode tokens = metrics.putObject("tokens");
        tokens.put("prompt", 0).put("cached", 0).put("candidates", 0).put("thoughts", 0).put("total", 0);
        ObjectNode usageKnown = metrics.putObject("usageKnown");
        usageKnown.put("prompt", 0).put("cached", 0).put("candidates", 0).put("thoughts", 0).put("total", 0);
        metrics.put("latencyMs", 0);
        ObjectNode timing = metrics.putObject("timing");
        timing.put("ttftCount", 0).put("totalTtftMs", 0).put("generationCount", 0)
                .put("totalGenerationMs", 0).put("throughputOutputTokens", 0);
        ObjectNode failures = metrics.putObject("failures");
        failures.put("http", 0).put("transport", 0).put("timeout", 0).put("other", 0);
        metrics.put("backoffRetries", 0);
        return metrics;
    }
}
