package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelHealthQueries;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelHealthStore.SessionStatisticsProjection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:model-health-it;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
@AutoConfigureMockMvc
class ManagedModelHealthIntegrationTest {
    private static final String TENANT_HEADER = TenantContextFilter.HEADER;
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final byte[] EMPTY_REF = "{}".getBytes(StandardCharsets.UTF_8);

    @Autowired
    private MockMvc mvc;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Test
    void enforcesTenantWorkspaceOwnerOnlyVisibilityAndAggregatesAcrossVisibleSessions() throws Exception {
        String tenantA = UUID.randomUUID().toString();
        String tenantB = UUID.randomUUID().toString();
        String wsAllowed = "ws-allowed-" + UUID.randomUUID();
        String wsDenied = "ws-denied-" + UUID.randomUUID();
        String wsOtherTenant = "ws-other-" + UUID.randomUUID();
        long now = System.currentTimeMillis();

        insertWorkspace(tenantA, wsAllowed);
        insertWorkspace(tenantA, wsDenied);
        insertWorkspace(tenantB, wsOtherTenant);
        grantWorkspace(tenantA, wsAllowed, "reader-a", "READER");
        grantWorkspace(tenantA, wsDenied, "other-actor", "OWNER");
        grantWorkspace(tenantB, wsOtherTenant, "reader-a", "OWNER");

        // 1) Visible session in wsAllowed (shared, owner_only = 0) -> qwen3-coder-plus healthy
        String sVisible1 = "sess-vis-1-" + UUID.randomUUID();
        insertSession(tenantA, sVisible1, wsAllowed, 0, "other-actor", "ACTIVE", null);
        insertStatsProjection(tenantA, wsAllowed, sVisible1, now - 30_000L,
                "qwen3-coder-plus", "success", now - 30_000L, 1_000L, 300L, 700L, 100L, null, null);

        // 2) Visible owner_only session owned by reader-a -> qwen3-coder-plus second sample
        String sOwnerSelf = "sess-self-" + UUID.randomUUID();
        insertSession(tenantA, sOwnerSelf, wsAllowed, 1, "reader-a", "ACTIVE", null);
        insertStatsProjection(tenantA, wsAllowed, sOwnerSelf, now - 15_000L,
                "qwen3-coder-plus", "success", now - 15_000L, 1_000L, 500L, 500L, 100L, null, null);

        // 3) Hidden owner_only session owned by another actor in the SAME allowed workspace -> MUST NOT leak
        String sOwnerOther = "sess-other-owner-" + UUID.randomUUID();
        insertSession(tenantA, sOwnerOther, wsAllowed, 1, "other-actor", "ACTIVE", null);
        insertStatsProjection(tenantA, wsAllowed, sOwnerOther, now - 10_000L,
                "secret-owner-only-model", "error", now - 10_000L, 200L, null, null, null, 401, "http");

        // 4) Session in unauthorized workspace wsDenied -> MUST NOT leak
        String sDeniedWs = "sess-denied-ws-" + UUID.randomUUID();
        insertSession(tenantA, sDeniedWs, wsDenied, 0, "other-actor", "ACTIVE", null);
        insertStatsProjection(tenantA, wsDenied, sDeniedWs, now - 10_000L,
                "secret-denied-ws-model", "error", now - 10_000L, 200L, null, null, null, 500, "http");

        // 5) Session in another tenant -> MUST NOT leak
        String sOtherTenant = "sess-other-tenant-" + UUID.randomUUID();
        insertSession(tenantB, sOtherTenant, wsOtherTenant, 0, "reader-a", "ACTIVE", null);
        insertStatsProjection(tenantB, wsOtherTenant, sOtherTenant, now - 10_000L,
                "secret-other-tenant-model", "success", now - 10_000L, 500L, 100L, 400L, 80L, null, null);

        // 6) Deleted session -> MUST NOT appear
        String sDeleted = "sess-deleted-" + UUID.randomUUID();
        insertSession(tenantA, sDeleted, wsAllowed, 0, "reader-a", "DELETED", now - 5_000L);
        insertStatsProjection(tenantA, wsAllowed, sDeleted, now - 8_000L,
                "secret-deleted-model", "success", now - 8_000L, 500L, 100L, 400L, 80L, null, null);

        // 7) Corrupt resource digest in visible session -> MUST be skipped without failing the request
        String sCorrupt = "sess-corrupt-" + UUID.randomUUID();
        insertSession(tenantA, sCorrupt, wsAllowed, 0, "reader-a", "ACTIVE", null);
        insertCorruptProjection(tenantA, wsAllowed, sCorrupt, now - 5_000L);

        AuthenticatedTenantActor readerA = actor(tenantA, "reader-a");

        // GET /v1/agents/model-health
        MvcResult publicRes = mvc.perform(get("/v1/agents/model-health")
                        .header(TENANT_HEADER, tenantA)
                        .principal(readerA))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store, private"))
                .andReturn();
        JsonNode publicBody = JSON.readTree(publicRes.getResponse().getContentAsString());

        // POST /api/agent/web-shell/v1/model-health/query
        MvcResult webRes = mvc.perform(post("/api/agent/web-shell/v1/model-health/query")
                        .header(TENANT_HEADER, tenantA)
                        .principal(readerA)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"" + wsAllowed + "\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store, private"))
                .andReturn();
        JsonNode webBody = JSON.readTree(webRes.getResponse().getContentAsString());

        for (JsonNode body : List.of(publicBody, webBody)) {
            assertThat(body.path("v").asInt()).isEqualTo(1);
            assertThat(body.path("routes")).hasSize(1);
            JsonNode route = body.path("routes").get(0);
            assertThat(route.path("modelId").asText()).isEqualTo("qwen3-coder-plus");
            assertThat(route.path("authType").asText()).isEqualTo("managed");
            assertThat(route.path("source").asText()).isEqualTo("local");
            assertThat(route.path("status").asText()).isEqualTo("healthy");
            assertThat(route.path("requests").asInt()).isEqualTo(2);
            assertThat(route.path("activeSessions").asInt()).isEqualTo(2);
            assertThat(route.path("ttftP50Ms").asLong()).isEqualTo(400L);
            assertThat(route.path("outputTokensPerSec").asDouble()).isEqualTo(100.0);
        }

        // Requesting unauthorized workspaceId MUST return 404 workspace_not_found, never fall back
        mvc.perform(get("/v1/agents/model-health")
                        .header(TENANT_HEADER, tenantA)
                        .principal(readerA)
                        .param("workspace_id", wsDenied))
                .andExpect(status().isNotFound());
        mvc.perform(post("/api/agent/web-shell/v1/model-health/query")
                        .header(TENANT_HEADER, tenantA)
                        .principal(readerA)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"" + wsDenied + "\"}"))
                .andExpect(status().isNotFound());

        // Anonymous request without actor MUST return 401
        mvc.perform(get("/v1/agents/model-health").header(TENANT_HEADER, tenantA))
                .andExpect(status().isUnauthorized());
        mvc.perform(post("/api/agent/web-shell/v1/model-health/query")
                        .header(TENANT_HEADER, tenantA)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void enforcesMaxSessionScanLimitOrderedByMostRecentSettledAt() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String ws = "ws-limit-" + UUID.randomUUID();
        long now = System.currentTimeMillis();
        insertWorkspace(tenant, ws);
        grantWorkspace(tenant, ws, "owner-1", "OWNER");

        // 1 older session (65th by settled_at) with a distinct model that must be excluded by LIMIT 64
        String oldestSession = "sess-oldest-" + UUID.randomUUID();
        insertSession(tenant, oldestSession, ws, 0, "owner-1", "ACTIVE", null);
        insertStatsProjection(tenant, ws, oldestSession, now - 120_000L,
                "model-outside-top-64", "success", now - 120_000L, 1_000L, 200L, 800L, 100L, null, null);

        // 64 newer sessions
        for (int i = 0; i < 64; i++) {
            String sid = String.format("sess-top-%02d-%s", i, UUID.randomUUID());
            long ts = now - 60_000L + (i * 500L);
            insertSession(tenant, sid, ws, 0, "owner-1", "ACTIVE", null);
            insertStatsProjection(tenant, ws, sid, ts,
                    "model-inside-top-64", "success", ts, 1_000L, 200L, 800L, 100L, null, null);
        }

        MvcResult res = mvc.perform(get("/v1/agents/model-health")
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, "owner-1")))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode body = JSON.readTree(res.getResponse().getContentAsString());
        assertThat(body.path("routes")).hasSize(1);
        assertThat(body.path("routes").get(0).path("modelId").asText()).isEqualTo("model-inside-top-64");
        assertThat(body.path("routes").get(0).path("requests").asInt()).isEqualTo(64);
    }

    @Test
    void excludesStatisticsOfRemovedWorkspacesFromVisibleHealthQueries() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String wsKept = "ws-kept-" + UUID.randomUUID();
        String wsRemoved = "ws-removed-" + UUID.randomUUID();
        long now = System.currentTimeMillis();
        insertWorkspace(tenant, wsKept);
        insertWorkspace(tenant, wsRemoved);
        grantWorkspace(tenant, wsKept, "reader-a", "READER");
        grantWorkspace(tenant, wsRemoved, "reader-a", "OWNER");

        String keptSession = "sess-kept-" + UUID.randomUUID();
        insertSession(tenant, keptSession, wsKept, 0, "reader-a", "ACTIVE", null);
        insertStatsProjection(tenant, wsKept, keptSession, now - 20_000L,
                "kept-model", "success", now - 20_000L, 1_000L, 300L, 700L, 100L, null, null);

        String removedSession = "sess-removed-" + UUID.randomUUID();
        insertSession(tenant, removedSession, wsRemoved, 0, "reader-a", "ACTIVE", null);
        insertStatsProjection(tenant, wsRemoved, removedSession, now - 10_000L,
                "removed-model", "success", now - 10_000L, 1_000L, 200L, 800L, 100L, null, null);

        var queries = new ManagedModelHealthQueries(jdbc);
        assertThat(queries.findRecentVisibleStatistics(tenant, "reader-a", null, 64))
                .extracting(SessionStatisticsProjection::sessionId)
                .containsExactlyInAnyOrder(keptSession, removedSession);
        assertThat(queries.findRecentVisibleStatistics(tenant, "reader-a", wsRemoved, 64))
                .extracting(SessionStatisticsProjection::sessionId)
                .containsExactly(removedSession);
        assertThat(queries.findRecentVisibleStatistics(tenant, "reader-a", null, 1))
                .extracting(SessionStatisticsProjection::sessionId)
                .containsExactly(removedSession);

        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED' WHERE tenant_id = ? AND workspace_id = ?",
                tenant, wsRemoved);

        assertThat(queries.findRecentVisibleStatistics(tenant, "reader-a", null, 64))
                .extracting(SessionStatisticsProjection::sessionId)
                .containsExactly(keptSession);
        assertThat(queries.findRecentVisibleStatistics(tenant, "reader-a", null, 1))
                .extracting(SessionStatisticsProjection::sessionId)
                .containsExactly(keptSession);
        assertThat(queries.findRecentVisibleStatistics(tenant, "reader-a", wsRemoved, 64)).isEmpty();
        assertThat(queries.findRecentVisibleStatistics(tenant, "reader-a", wsKept, 1))
                .extracting(SessionStatisticsProjection::sessionId)
                .containsExactly(keptSession);

        MvcResult res = mvc.perform(get("/v1/agents/model-health")
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, "reader-a")))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode routes = JSON.readTree(res.getResponse().getContentAsString()).path("routes");
        assertThat(routes).hasSize(1);
        assertThat(routes.get(0).path("modelId").asText()).isEqualTo("kept-model");
    }

    @Test
    void decodesMainAndHookAttemptProjectionsPersistedWithSchemaVersionOne() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String ws = "ws-attempts-" + UUID.randomUUID();
        long now = System.currentTimeMillis();
        insertWorkspace(tenant, ws);
        grantWorkspace(tenant, ws, "owner-1", "OWNER");

        String mainSess = "sess-main-attempt-" + UUID.randomUUID();
        insertSession(tenant, mainSess, ws, 0, "owner-1", "ACTIVE", null);
        insertAttemptStatsProjection(tenant, ws, mainSess, ManagedModelDiagnostics.MAIN_KIND,
                now - 20_000L, "model-main-attempt", "success", now - 20_000L, 1_000L, 320L, 680L, 90L);

        String hookSess = "sess-hook-attempt-" + UUID.randomUUID();
        insertSession(tenant, hookSess, ws, 0, "owner-1", "ACTIVE", null);
        insertAttemptStatsProjection(tenant, ws, hookSess, ManagedModelDiagnostics.HOOK_KIND,
                now - 10_000L, "model-hook-attempt", "success", now - 10_000L, 1_000L, 280L, 720L, 85L);

        MvcResult res = mvc.perform(get("/v1/agents/model-health")
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, "owner-1")))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode routes = JSON.readTree(res.getResponse().getContentAsString()).path("routes");
        assertThat(routes).hasSize(2);
        assertThat(List.of(routes.get(0).path("modelId").asText(), routes.get(1).path("modelId").asText()))
                .containsExactlyInAnyOrder("model-main-attempt", "model-hook-attempt");
    }

    @Test
    void tenantWideModelHealthExcludesPrivateExternalWorkspacesOwnedByAnotherActor() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String privateWs = "ws-priv-ext-" + UUID.randomUUID();
        String sharedWs = "ws-shared-" + UUID.randomUUID();
        long now = System.currentTimeMillis();
        insertWorkspace(tenant, privateWs);
        insertWorkspace(tenant, sharedWs);
        insertExternalStorage(tenant, "storage-" + privateWs, privateWs, "alice");
        grantWorkspace(tenant, privateWs, "alice", "OWNER");
        // Out-of-band OWNER grant for bob must not unlock alice's private external statistics.
        grantWorkspace(tenant, privateWs, "bob", "OWNER");
        grantWorkspace(tenant, sharedWs, "bob", "READER");

        String alicePrivateSession = "sess-alice-private-" + UUID.randomUUID();
        insertSession(tenant, alicePrivateSession, privateWs, 0, "alice", "ACTIVE", null);
        insertStatsProjection(tenant, privateWs, alicePrivateSession, now - 20_000L,
                "alice-private-model", "success", now - 20_000L, 1_000L, 300L, 700L, 120L, null, null);

        String bobSharedSession = "sess-bob-shared-" + UUID.randomUUID();
        insertSession(tenant, bobSharedSession, sharedWs, 0, "bob", "ACTIVE", null);
        insertStatsProjection(tenant, sharedWs, bobSharedSession, now - 10_000L,
                "shared-model", "success", now - 10_000L, 1_000L, 500L, 500L, 100L, null, null);

        MvcResult bobPublic = mvc.perform(get("/v1/agents/model-health")
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, "bob")))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode bobRoutes = JSON.readTree(bobPublic.getResponse().getContentAsString()).path("routes");
        assertThat(bobRoutes).hasSize(1);
        assertThat(bobRoutes.get(0).path("modelId").asText()).isEqualTo("shared-model");

        MvcResult bobWeb = mvc.perform(post("/api/agent/web-shell/v1/model-health/query")
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, "bob"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode bobWebRoutes = JSON.readTree(bobWeb.getResponse().getContentAsString()).path("routes");
        assertThat(bobWebRoutes).hasSize(1);
        assertThat(bobWebRoutes.get(0).path("modelId").asText()).isEqualTo("shared-model");

        // Workspace-scoped access to another actor's private external workspace still folds to 404.
        mvc.perform(get("/v1/agents/model-health")
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, "bob"))
                        .param("workspace_id", privateWs))
                .andExpect(status().isNotFound());

        // The owner still sees her private external workspace statistics tenant-wide.
        MvcResult alicePublic = mvc.perform(get("/v1/agents/model-health")
                        .header(TENANT_HEADER, tenant)
                        .principal(actor(tenant, "alice")))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode aliceRoutes = JSON.readTree(alicePublic.getResponse().getContentAsString()).path("routes");
        assertThat(aliceRoutes).hasSize(1);
        assertThat(aliceRoutes.get(0).path("modelId").asText()).isEqualTo("alice-private-model");
    }

    private void insertExternalStorage(String tenantId, String storageId, String tenantWorkspaceId,
            String privateOwnerActorId) {
        long now = System.currentTimeMillis();
        String registration = "{\"identity\":{\"providerId\":\"worker-gateway\",\"physicalKey\":\"pk-"
                + storageId + "\",\"registrationRevision\":1},\"alias\":{\"tenantWorkspaceId\":\""
                + tenantWorkspaceId + "\",\"aliasPath\":\"/personal/" + tenantWorkspaceId
                + "\",\"mountRoot\":\"/personal/" + tenantWorkspaceId
                + "\",\"isolationClass\":\"session\",\"privateOwnerActorId\":\""
                + privateOwnerActorId + "\",\"ownerSelfRecovery\":true}}";
        jdbc.update("""
                INSERT INTO ma_storage (
                    tenant_id, storage_id, physical_id, registration_state, storage_kind,
                    registration_revision, registration_json, mount_revision, gmt_create, gmt_modified
                ) VALUES (?, ?, ?, 'REGISTERED', 'EXTERNAL', 1, ?, 1, ?, ?)
                """,
                tenantId, storageId, storageId.getBytes(StandardCharsets.UTF_8), registration, now, now);
    }

    private void insertAttemptStatsProjection(
            String tenantId,
            String workspaceId,
            String sessionId,
            String kind,
            long settledAt,
            String modelId,
            String outcome,
            long sampleAt,
            long durationMs,
            Long ttftMs,
            Long generationMs,
            Long outputTokens) throws Exception {
        String resourceId = "res-" + UUID.randomUUID();
        String modelKey = DigestUtils.sha256Hex("key-" + modelId);
        ObjectNode envelope = JSON.createObjectNode();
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
        envelope.putNull("budget");
        envelope.putNull("context");
        ObjectNode stats = envelope.putObject("statistics");
        stats.put("version", 1);
        stats.put("snapshotRevision", 1);
        stats.put("observedAt", settledAt);
        stats.put("rawOutputTokensTotal", outputTokens == null ? 0 : outputTokens);
        stats.putObject("coverage").putArray("gaps");
        ObjectNode activeBucket = buildBucket(outcome, durationMs, ttftMs, generationMs, outputTokens, null);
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
        sample.put("outcome", outcome);
        sample.put("at", sampleAt);
        sample.put("durationMs", durationMs);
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
                tenantId,
                workspaceId,
                sessionId,
                resourceId,
                kind.getBytes(StandardCharsets.UTF_8),
                bytes.length,
                sha,
                bytes,
                settledAt);
        jdbc.update("""
                INSERT INTO ma_session_record (
                    tenant_id, workspace_id, session_id, record_kind, domain, record_id,
                    revision, record_resource_id, settled_at, gmt_create
                ) VALUES (?, ?, ?, 'DOMAIN', ?, 'latest', 1, ?, ?, ?)
                """,
                tenantId,
                workspaceId,
                sessionId,
                ManagedModelDiagnostics.STATS_DOMAIN,
                resourceId,
                settledAt,
                settledAt);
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

    private void insertStatsProjection(
            String tenantId,
            String workspaceId,
            String sessionId,
            long settledAt,
            String modelId,
            String outcome,
            long sampleAt,
            long durationMs,
            Long ttftMs,
            Long generationMs,
            Long outputTokens,
            Integer statusCode,
            String failureKind) throws Exception {
        String resourceId = "res-" + UUID.randomUUID();
        String modelKey = DigestUtils.sha256Hex("key-" + modelId);
        ObjectNode envelope = JSON.createObjectNode();
        envelope.put("version", 1);
        envelope.putNull("budget");
        envelope.putNull("context");
        ObjectNode stats = envelope.putObject("statistics");
        stats.put("version", 1);
        stats.put("snapshotRevision", 1);
        stats.put("observedAt", settledAt);
        stats.put("rawOutputTokensTotal", outputTokens == null ? 0 : outputTokens);
        stats.putObject("coverage").putArray("gaps");
        ObjectNode activeBucket = buildBucket(outcome, durationMs, ttftMs, generationMs, outputTokens, failureKind);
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
        sample.put("outcome", outcome);
        sample.put("at", sampleAt);
        sample.put("durationMs", durationMs);
        if (ttftMs != null) {
            sample.put("ttftMs", ttftMs);
        } else {
            sample.putNull("ttftMs");
        }
        if (generationMs != null) {
            sample.put("generationMs", generationMs);
        } else {
            sample.putNull("generationMs");
        }
        if (outputTokens != null) {
            sample.put("outputTokens", outputTokens);
        } else {
            sample.putNull("outputTokens");
        }
        sample.put("backoffRetryOrdinal", 0);
        if (statusCode != null) {
            sample.put("statusCode", statusCode);
        } else {
            sample.putNull("statusCode");
        }
        if (failureKind != null) {
            sample.put("failureKind", failureKind);
        } else {
            sample.putNull("failureKind");
        }

        ManagedModelDiagnostics.requireBody(ManagedModelDiagnostics.STATS_KIND, envelope);

        byte[] bytes = JSON.writeValueAsBytes(envelope);
        String sha = DigestUtils.sha256Hex(bytes);
        jdbc.update("""
                INSERT INTO ma_resource (
                    tenant_id, workspace_id, session_id, resource_id, kind, schema_version,
                    storage_kind, state, byte_length, sha256, inline_bytes, gmt_create
                ) VALUES (?, ?, ?, ?, ?, 1, 'MYSQL_INLINE', 'REFERENCED', ?, ?, ?, ?)
                """,
                tenantId,
                workspaceId,
                sessionId,
                resourceId,
                ManagedModelDiagnostics.STATS_KIND.getBytes(StandardCharsets.UTF_8),
                bytes.length,
                sha,
                bytes,
                settledAt);
        jdbc.update("""
                INSERT INTO ma_session_record (
                    tenant_id, workspace_id, session_id, record_kind, domain, record_id,
                    revision, record_resource_id, settled_at, gmt_create
                ) VALUES (?, ?, ?, 'DOMAIN', ?, 'latest', 1, ?, ?, ?)
                """,
                tenantId,
                workspaceId,
                sessionId,
                ManagedModelDiagnostics.STATS_DOMAIN,
                resourceId,
                settledAt,
                settledAt);
    }

    private void insertCorruptProjection(String tenantId, String workspaceId, String sessionId, long settledAt) {
        String resourceId = "res-corrupt-" + UUID.randomUUID();
        byte[] bytes = "{\"broken\":true}".getBytes(StandardCharsets.UTF_8);
        jdbc.update("""
                INSERT INTO ma_resource (
                    tenant_id, workspace_id, session_id, resource_id, kind, schema_version,
                    storage_kind, state, byte_length, sha256, inline_bytes, gmt_create
                ) VALUES (?, ?, ?, ?, ?, 1, 'MYSQL_INLINE', 'REFERENCED', ?, ?, ?, ?)
                """,
                tenantId,
                workspaceId,
                sessionId,
                resourceId,
                ManagedModelDiagnostics.STATS_KIND.getBytes(StandardCharsets.UTF_8),
                bytes.length,
                "0".repeat(64),
                bytes,
                settledAt);
        jdbc.update("""
                INSERT INTO ma_session_record (
                    tenant_id, workspace_id, session_id, record_kind, domain, record_id,
                    revision, record_resource_id, settled_at, gmt_create
                ) VALUES (?, ?, ?, 'DOMAIN', ?, 'latest', 1, ?, ?, ?)
                """,
                tenantId,
                workspaceId,
                sessionId,
                ManagedModelDiagnostics.STATS_DOMAIN,
                resourceId,
                settledAt,
                settledAt);
    }

    private static ObjectNode buildBucket(
            String outcome,
            long durationMs,
            Long ttftMs,
            Long generationMs,
            Long outputTokens,
            String failureKind) {
        ObjectNode metrics = JSON.createObjectNode();
        ObjectNode reqs = metrics.putObject("requests");
        reqs.put("total", 1);
        reqs.put("success", "success".equals(outcome) ? 1 : 0);
        reqs.put("error", "error".equals(outcome) ? 1 : 0);
        reqs.put("cancelled", 0);
        reqs.put("interrupted", "interrupted".equals(outcome) ? 1 : 0);
        long out = outputTokens == null ? 0 : outputTokens;
        ObjectNode tokens = metrics.putObject("tokens");
        tokens.put("prompt", 1000);
        tokens.put("cached", 250);
        tokens.put("candidates", out);
        tokens.put("thoughts", 0);
        tokens.put("total", 1000 + out);
        ObjectNode usageKnown = metrics.putObject("usageKnown");
        usageKnown.put("prompt", 1);
        usageKnown.put("cached", 1);
        usageKnown.put("candidates", 1);
        usageKnown.put("thoughts", 1);
        usageKnown.put("total", 1);
        metrics.put("latencyMs", durationMs);
        ObjectNode timing = metrics.putObject("timing");
        timing.put("ttftCount", ttftMs == null ? 0 : 1);
        timing.put("totalTtftMs", ttftMs == null ? 0 : ttftMs);
        timing.put("generationCount", generationMs == null ? 0 : 1);
        timing.put("totalGenerationMs", generationMs == null ? 0 : generationMs);
        timing.put("throughputOutputTokens", out);
        ObjectNode failures = metrics.putObject("failures");
        failures.put("http", "http".equals(failureKind) ? 1 : 0);
        failures.put("transport", "transport".equals(failureKind) ? 1 : 0);
        failures.put("timeout", "timeout".equals(failureKind) ? 1 : 0);
        failures.put("other", "other".equals(failureKind) ? 1 : 0);
        metrics.put("backoffRetries", 0);
        return metrics;
    }

    private static ObjectNode buildEmptyBucket() {
        ObjectNode metrics = JSON.createObjectNode();
        ObjectNode reqs = metrics.putObject("requests");
        reqs.put("total", 0);
        reqs.put("success", 0);
        reqs.put("error", 0);
        reqs.put("cancelled", 0);
        reqs.put("interrupted", 0);
        ObjectNode tokens = metrics.putObject("tokens");
        tokens.put("prompt", 0);
        tokens.put("cached", 0);
        tokens.put("candidates", 0);
        tokens.put("thoughts", 0);
        tokens.put("total", 0);
        ObjectNode usageKnown = metrics.putObject("usageKnown");
        usageKnown.put("prompt", 0);
        usageKnown.put("cached", 0);
        usageKnown.put("candidates", 0);
        usageKnown.put("thoughts", 0);
        usageKnown.put("total", 0);
        metrics.put("latencyMs", 0);
        ObjectNode timing = metrics.putObject("timing");
        timing.put("ttftCount", 0);
        timing.put("totalTtftMs", 0);
        timing.put("generationCount", 0);
        timing.put("totalGenerationMs", 0);
        timing.put("throughputOutputTokens", 0);
        ObjectNode failures = metrics.putObject("failures");
        failures.put("http", 0);
        failures.put("transport", 0);
        failures.put("timeout", 0);
        failures.put("other", 0);
        metrics.put("backoffRetries", 0);
        return metrics;
    }

    private static AuthenticatedTenantActor actor(String tenantId, String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String getName() {
                return actorId;
            }

            @Override
            public String tenantId() {
                return tenantId;
            }

            @Override
            public String actorId() {
                return actorId;
            }
        };
    }
}
