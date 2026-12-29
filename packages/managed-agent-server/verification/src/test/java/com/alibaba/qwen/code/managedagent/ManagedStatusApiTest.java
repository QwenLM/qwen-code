package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.ChannelDeliveryBatchRetryResult;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.status.TenantQuotaStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedStatusService;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-status-s1;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.child-workspace.scan-delay=1h",
        "qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id"
})
@AutoConfigureMockMvc
class ManagedStatusApiTest {
    private static final String ACTOR_HEADER = "X-Qwen-Actor-Id";
    private static final String BASE = "/api/agent/web-shell/v1/status";
    private static final List<String> FORBIDDEN_LEAK_TOKENS = List.of(
            "\"pid\"",
            "\"runtime_endpoint\"",
            "\"runtimeEndpoint\"",
            "\"binding_id\"",
            "\"bindingId\"",
            "\"boot_id\"",
            "\"bootId\"",
            "\"runtime_credential",
            "\"host_path\"",
            "\"stackTrace\"",
            "/home/secret-host-path",
            "http://10.99.88.77:19999",
            "binding-secret-id",
            "boot-secret-999",
            "java.lang.IllegalStateException");

    @Autowired
    private MockMvc mvc;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    private TenantQuotaStore quotaStore;

    @MockitoSpyBean
    private StatusQueryStore statusQueryStore;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private ManagedStatusService statusService;

    @MockitoSpyBean
    private RuntimeWarmer runtimeWarmer;

    private String tenantA;
    private String tenantB;
    private String actorOwner;
    private String actorOperator;
    private String actorReader;
    private String actorOtherTenant;
    private String wsActive;
    private String wsIdle;
    private String wsHidden;
    private String wsTenantB;
    private String sessionShared;
    private String sessionOwnerOnly;
    private String sessionTenantB;
    private String channelA;
    private String deliveryFailed;
    private String deliveryDelivered;
    private String deliveryOwnerOnly;
    private String scheduleA;
    private long now;

    @BeforeEach
    void setUp() {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        tenantA = "t-a-" + suffix;
        tenantB = "t-b-" + suffix;
        actorOwner = "owner-" + suffix;
        actorOperator = "op-" + suffix;
        actorReader = "reader-" + suffix;
        actorOtherTenant = "other-" + suffix;
        wsActive = "ws-active-" + suffix;
        wsIdle = "ws-idle-" + suffix;
        wsHidden = "ws-hidden-" + suffix;
        wsTenantB = "ws-b-" + suffix;
        sessionShared = "sess-shared-" + suffix;
        sessionOwnerOnly = "sess-private-" + suffix;
        sessionTenantB = "sess-b-" + suffix;
        channelA = "ch-a-" + suffix;
        deliveryFailed = "del-fail-" + suffix;
        deliveryDelivered = "del-ok-" + suffix;
        deliveryOwnerOnly = "del-priv-" + suffix;
        scheduleA = "sched-a-" + suffix;

        now = System.currentTimeMillis();

        insertWorkspace(tenantA, wsActive, "Active Workspace", "st-active-" + suffix, "LOCAL", now);
        insertWorkspace(tenantA, wsIdle, "Idle Workspace", "st-idle-" + suffix, "LOCAL", now - 1000);
        insertWorkspace(tenantA, wsHidden, "Ungranted Workspace", "st-hidden-" + suffix, "LOCAL", now - 2000);
        insertWorkspace(tenantB, wsTenantB, "Tenant B Workspace", "st-b-" + suffix, "LOCAL", now);

        grantAccess(tenantA, wsActive, actorOwner, "OWNER");
        grantAccess(tenantA, wsActive, actorOperator, "OPERATOR");
        grantAccess(tenantA, wsActive, actorReader, "READER");
        grantAccess(tenantA, wsIdle, actorOwner, "OWNER");
        grantAccess(tenantA, wsIdle, actorReader, "READER");
        grantAccess(tenantB, wsTenantB, actorOtherTenant, "OWNER");

        insertRuntimeBinding(tenantA, wsActive, "binding-secret-id-" + suffix, "READY",
                "http://10.99.88.77:19999/runtime", "/home/secret-host-path/ws", now);
        jdbc.update("UPDATE ma_runtime_binding SET last_health_at = ?"
                        + " WHERE tenant_id = ? AND workspace_id = ?",
                now - 250, tenantA, wsActive);
        insertRuntimeBinding(tenantA, wsIdle, "binding-idle-" + suffix, "RELEASED",
                "http://10.99.88.77:19999/idle", "/home/secret-host-path/idle", now - 60_000);

        insertSession(tenantA, wsActive, sessionShared, "Shared Session", actorOwner, false, now);
        insertSession(tenantA, wsActive, sessionOwnerOnly, "Owner Private Session", actorOwner, true, now - 500);
        insertSession(tenantB, wsTenantB, sessionTenantB, "Tenant B Secret Session", actorOtherTenant, false, now);

        insertTurn(tenantA, sessionShared, "turn-run-" + suffix, "RUNNING", now);
        insertTurn(tenantA, sessionOwnerOnly, "turn-priv-" + suffix, "RECOVERY_BLOCKED", now - 200);
        insertQueuedMessage(tenantA, sessionShared, "msg-q1-" + suffix, actorOperator, "queued", 1);
        insertPendingApproval(tenantA, sessionShared, "act-1-" + suffix, now);
        insertPendingApproval(tenantA, sessionOwnerOnly, "act-priv-" + suffix, now - 100);

        insertChannel(tenantA, wsActive, channelA, actorOwner, now);
        insertDelivery(tenantA, channelA, deliveryFailed, sessionShared, "rejected", now);
        insertDelivery(tenantA, channelA, deliveryDelivered, sessionShared, "delivered", now - 1000);
        insertDelivery(tenantA, channelA, deliveryOwnerOnly, sessionOwnerOnly, "rejected", now - 500);

        insertSchedule(tenantA, wsActive, scheduleA, sessionShared, actorOwner, now);
        insertScheduleOccurrence(tenantA, scheduleA, "occ-1-" + suffix, sessionShared, "failed", now - 100);

        insertClientFilesBinding(tenantA, sessionShared, actorOperator, now + 60_000, now);
        insertClientFilesBinding(tenantA, sessionOwnerOnly, actorOwner, now + 60_000, now);

        quotaStore.upsert(tenantA, 10, 4, 5, 1024L * 1024L);
    }

    @Test
    void summaryEnforcesTenantIsolationOwnerOnlyPrivacyZeroLeakageAndZeroIdleProbe() throws Exception {
        clearInvocations(runtimeWarmer);
        MvcResult readerResult = mvc.perform(post(BASE + "/summary")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorReader)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andReturn();

        String rawJson = readerResult.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertNoPhysicalLeak(rawJson);
        assertThat(rawJson).doesNotContain(wsHidden);
        assertThat(rawJson).doesNotContain(wsTenantB);
        assertThat(rawJson).doesNotContain(sessionOwnerOnly);
        assertThat(rawJson).doesNotContain(sessionTenantB);

        JsonNode root = objectMapper.readTree(rawJson);
        assertThat(root.path("controlPlane").path("status").asText()).isEqualTo("degraded");
        assertThat(root.path("quota").path("activeSessions").path("limit").asInt()).isEqualTo(10);
        assertThat(root.path("quota").path("workspaces").path("limit").asInt()).isEqualTo(5);
        assertThat(root.path("quota").path("concurrentTurns").path("used").asInt()).isEqualTo(1);
        assertThat(root.path("sessions").path("total").asInt()).isEqualTo(1);
        assertThat(root.path("sessions").path("runningTurns").asInt()).isEqualTo(1);
        assertThat(root.path("attention").path("pendingApprovals").asInt()).isEqualTo(1);
        assertThat(root.path("attention").path("queuedMessages").asInt()).isEqualTo(1);
        assertThat(root.path("attention").path("failedDeliveries").asInt()).isEqualTo(1);
        assertThat(root.path("attention").path("failedSchedules").asInt()).isEqualTo(1);

        Map<String, JsonNode> wsById = new java.util.HashMap<>();
        for (JsonNode ws : root.path("workspaces")) {
            wsById.put(ws.path("workspaceId").asText(), ws);
        }
        assertThat(wsById.keySet()).containsExactlyInAnyOrder(wsActive, wsIdle);
        assertThat(wsById.get(wsActive).path("runtimeState").asText()).isEqualTo("READY");
        assertThat(wsById.get(wsActive).path("role").asText()).isEqualTo("READER");
        assertThat(wsById.get(wsActive).path("storageState").asText()).isEqualTo("FENCE_ONLY");
        assertThat(wsById.get(wsActive).path("lastHealthAt").asLong()).isEqualTo(now - 250);
        assertThat(wsById.get(wsActive).path("queuedMessages").asInt()).isEqualTo(1);
        assertThat(wsById.get(wsIdle).path("runtimeState").asText()).isEqualTo("IDLE");
        assertThat(wsById.get(wsIdle).has("lastHealthAt")).isFalse();

        // Owner sees their own owner_only session and its pending approval/recovery block.
        MvcResult ownerResult = mvc.perform(post(BASE + "/summary")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOwner)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode ownerRoot = objectMapper.readTree(
                ownerResult.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(ownerRoot.path("sessions").path("total").asInt()).isEqualTo(2);
        assertThat(ownerRoot.path("attention").path("pendingApprovals").asInt()).isEqualTo(2);
        assertThat(ownerRoot.path("attention").path("recoveryBlocked").asInt()).isEqualTo(1);
        assertThat(ownerRoot.path("attention").path("failedDeliveries").asInt()).isEqualTo(2);

        // Read-only status endpoints must never probe or wake IDLE runtimes.
        verifyNoInteractions(runtimeWarmer);
        Map<String, Object> idleRow = jdbc.queryForMap(
                "SELECT binding_state, last_health_at, last_reconciled_at"
                        + " FROM ma_runtime_binding WHERE tenant_id = ? AND workspace_id = ?",
                tenantA, wsIdle);
        assertThat(idleRow.get("binding_state")).isEqualTo("RELEASED");
        assertThat(idleRow.get("last_health_at")).isNull();
        assertThat(idleRow.get("last_reconciled_at")).isNull();
    }

    @Test
    void readerCannotCancelOrQueueOwnWorkspaceSessionThroughRealRoutes() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String readerSession = "sess-reader-own-" + suffix;
        String readerTurn = "turn-reader-own-" + suffix;
        insertSession(tenantA, wsActive, readerSession, "Reader Own Session",
                actorReader, false, now);
        jdbc.update("UPDATE ma_session SET context_config_ref = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                ("sha256:" + org.apache.commons.codec.digest.DigestUtils.sha256Hex(
                        "cfg\u0000pol".getBytes(StandardCharsets.UTF_8)))
                        .getBytes(StandardCharsets.UTF_8),
                tenantA, readerSession);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind,"
                        + " stream_id, last_sequence, replay_floor_sequence, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, ?)",
                tenantA, readerSession, now);
        insertTurn(tenantA, readerSession, readerTurn, "RUNNING", now);

        mvc.perform(post("/api/agent/web-shell/v1/turns/cancel")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorReader)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"idempotencyKey\":\"idem-reader-cancel\","
                                + "\"sessionId\":\"" + readerSession + "\","
                                + "\"turnId\":\"" + readerTurn + "\"}"))
                .andExpect(status().isForbidden());

        mvc.perform(post("/api/agent/web-shell/v1/user-messages/command")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorReader)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + readerSession + "\","
                                + "\"idempotencyKey\":\"idem-reader-queue\","
                                + "\"command\":{\"action\":\"resume\"}}"))
                .andExpect(status().isForbidden());
    }

    @Test
    void summaryReturnsZeroVisibleUsageWithoutLeakingHiddenWorkspaceActivity() throws Exception {
        MvcResult noGrants = mvc.perform(post(BASE + "/summary")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, "actor-no-grants")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andReturn();
        String raw = noGrants.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertNoPhysicalLeak(raw);
        assertThat(raw).doesNotContain(wsActive);
        assertThat(raw).doesNotContain(wsHidden);
        JsonNode root = objectMapper.readTree(raw);
        assertThat(root.path("workspaces")).isEmpty();
        assertThat(root.path("sessions").path("total").asInt()).isZero();
        assertThat(root.path("quota").path("activeSessions").path("used").asInt()).isZero();
        assertThat(root.path("quota").path("concurrentTurns").path("used").asInt()).isZero();
        assertThat(root.path("quota").path("workspaces").path("used").asInt()).isZero();
        assertThat(root.path("quota").path("storageBytes").path("used").asInt()).isZero();
    }

    @Test
    void partialDeliveryIsPendingAndNeitherFailedNorRetryable() throws Exception {
        String partialId = "del-partial-" + UUID.randomUUID().toString().substring(0, 8);
        insertDelivery(tenantA, channelA, partialId, sessionShared, "partial", now);

        MvcResult summaryRes = mvc.perform(post(BASE + "/summary")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorReader)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode summary = objectMapper.readTree(
                summaryRes.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(summary.path("attention").path("failedDeliveries").asInt()).isEqualTo(1);
        JsonNode channelNode = summary.path("channels").get(0);
        assertThat(channelNode.path("pendingDeliveries").asInt()).isEqualTo(1);
        assertThat(channelNode.path("failedDeliveries").asInt()).isEqualTo(1);

        MvcResult incidentsRes = mvc.perform(post(BASE + "/incidents/query")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"kind\":\"failed_delivery\",\"limit\":20}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode incidents = objectMapper.readTree(
                incidentsRes.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(incidents.path("items")).hasSize(1);
        assertThat(incidents.path("items").get(0).path("deliveryId").asText())
                .isEqualTo(deliveryFailed);

        MvcResult retryRes = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(retryBody(channelA, partialId, "idem-partial-1")))
                .andExpect(status().isConflict())
                .andReturn();
        assertThat(objectMapper.readTree(
                        retryRes.getResponse().getContentAsString(StandardCharsets.UTF_8))
                .path("error").path("code").asText()).isEqualTo("delivery_not_retryable");
    }

    @Test
    void unauthorizedAndCrossTenantWorkspacesFailClosedWith404() throws Exception {
        for (String targetWorkspace : List.of(wsHidden, wsTenantB, "ws-does-not-exist")) {
            mvc.perform(post(BASE + "/summary")
                            .header(TenantContextFilter.HEADER, tenantA)
                            .header(ACTOR_HEADER, actorReader)
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"workspaceId\":\"" + targetWorkspace + "\"}"))
                    .andExpect(status().isNotFound())
                    .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"));
        }

        // Missing actor identity fails closed with 401 actor_required.
        mvc.perform(post(BASE + "/summary")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void sessionsAndIncidentsQueryRespectOwnerOnlyRbacAndZeroLeakage() throws Exception {
        MvcResult readerSessions = mvc.perform(post(BASE + "/sessions/query")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorReader)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"state\":\"all\",\"limit\":10}"))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andReturn();
        String readerSessionsJson = readerSessions.getResponse()
                .getContentAsString(StandardCharsets.UTF_8);
        assertNoPhysicalLeak(readerSessionsJson);
        assertThat(readerSessionsJson).contains(sessionShared);
        assertThat(readerSessionsJson).doesNotContain(sessionOwnerOnly);
        assertThat(readerSessionsJson).doesNotContain(sessionTenantB);

        MvcResult readerIncidents = mvc.perform(post(BASE + "/incidents/query")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorReader)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"kind\":\"all\",\"limit\":20}"))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andReturn();
        String readerIncidentsJson = readerIncidents.getResponse()
                .getContentAsString(StandardCharsets.UTF_8);
        assertNoPhysicalLeak(readerIncidentsJson);
        assertThat(readerIncidentsJson).doesNotContain(sessionOwnerOnly);
        assertThat(readerIncidentsJson).doesNotContain(deliveryOwnerOnly);
        JsonNode readerIncidentsRoot = objectMapper.readTree(readerIncidentsJson);
        for (JsonNode item : readerIncidentsRoot.path("items")) {
            if ("failed_delivery".equals(item.path("kind").asText())) {
                assertThat(item.path("retryable").asBoolean()).isFalse();
            }
        }

        MvcResult opIncidents = mvc.perform(post(BASE + "/incidents/query")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"kind\":\"failed_delivery\",\"limit\":20}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode opIncidentsRoot = objectMapper.readTree(
                opIncidents.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(opIncidentsRoot.path("items")).hasSize(1);
        assertThat(opIncidentsRoot.path("items").get(0).path("deliveryId").asText())
                .isEqualTo(deliveryFailed);
        assertThat(opIncidentsRoot.path("items").get(0).path("retryable").asBoolean()).isTrue();
    }

    @Test
    void channelDeliveryRetryEnforcesRbacOwnerOnlyAndIdempotency() throws Exception {
        assertRetryPlans();
        // READER is forbidden from retrying deliveries.
        mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorReader)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(retryBody(channelA, deliveryFailed, "idem-reader-1")))
                .andExpect(status().isForbidden())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"));
        assertRejectedRetry("idem-reader-1");

        // Cross-tenant caller receives 404 fail-closed.
        mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantB)
                        .header(ACTOR_HEADER, actorOtherTenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(retryBody(channelA, deliveryFailed, "idem-cross-1")))
                .andExpect(status().isNotFound());
        assertRejectedRetry("idem-cross-1");

        // OPERATOR cannot retry a delivery belonging to another actor's owner_only session.
        mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(retryBody(channelA, deliveryOwnerOnly, "idem-owner-only-1")))
                .andExpect(status().isNotFound());
        assertRejectedRetry("idem-owner-only-1");

        // Delivered record is not retryable -> 409.
        MvcResult delivered = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(retryBody(channelA, deliveryDelivered, "idem-delivered-1")))
                .andExpect(status().isConflict())
                .andReturn();
        assertThat(objectMapper.readTree(delivered.getResponse().getContentAsByteArray())
                .path("error").path("code").asText()).isEqualTo("delivery_not_retryable");
        assertRejectedRetry("idem-delivered-1");

        // OPERATOR retry succeeds first time and replays identically on same idempotencyKey.
        MvcResult first = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(retryBody(channelA, deliveryFailed, "idem-op-1")))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andReturn();
        String firstJson = first.getResponse().getContentAsString(StandardCharsets.UTF_8);
        assertNoPhysicalLeak(firstJson);
        JsonNode firstNode = objectMapper.readTree(firstJson);
        assertThat(firstNode.path("replayed").asBoolean()).isFalse();
        assertThat(firstNode.path("state").asText()).isEqualTo("planned");
        String resentId = firstNode.path("resentDeliveryId").asText();
        assertThat(resentId).isNotBlank();
        assertRetryPlans(resentId);

        MvcResult replay = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(retryBody(channelA, deliveryFailed, "idem-op-1")))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode replayNode = objectMapper.readTree(
                replay.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(replayNode.path("replayed").asBoolean()).isTrue();
        assertThat(replayNode.path("resentDeliveryId").asText()).isEqualTo(resentId);
        assertRetryPlans(resentId);

        // Same idempotencyKey with a different deliveryId fails with 409 idempotency_conflict.
        MvcResult conflict = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(retryBody(channelA, deliveryDelivered, "idem-op-1")))
                .andExpect(status().isConflict())
                .andReturn();
        assertThat(objectMapper.readTree(conflict.getResponse().getContentAsByteArray())
                .path("error").path("code").asText()).isEqualTo("idempotency_conflict");
        assertRetryPlans(resentId);
    }

    private void assertRejectedRetry(String key) {
        for (String tenant : List.of(tenantA, tenantB)) {
            assertThat(statusQueryStore.findDeliveryRetryReceipt(tenant, channelA, key)).isEmpty();
        }
        assertRetryPlans();
    }

    private void assertRetryPlans(String... expectedIds) {
        verify(statusQueryStore, times(expectedIds.length))
                .enqueuePlannedDeliveryRetry(anyString(), any(), anyString(), anyLong());
        List<String> plannedIds = jdbc.query(
                "SELECT tenant_id, channel_id, source_session_id, delivery_id, delivery_kind, segment_id"
                        + " FROM ma_delivery"
                        + " WHERE tenant_id IN (?, ?) AND transport_state = 'planned'",
                (rs, row) -> {
                    assertThat(rs.getString("tenant_id")).isEqualTo(tenantA);
                    assertThat(rs.getString("channel_id")).isEqualTo(channelA);
                    assertThat(rs.getString("source_session_id")).isEqualTo(sessionShared);
                    assertThat(rs.getString("delivery_kind")).isEqualTo("CHANNEL");
                    assertThat(rs.getString("segment_id")).isEqualTo("seg-" + deliveryFailed);
                    return rs.getString("delivery_id");
                }, tenantA, tenantB);
        assertThat(plannedIds).containsExactly(expectedIds);
    }

    @Test
    void quotaStatesAndCursorPaginationWorkDeterministically() throws Exception {
        // Owner sees 2 readable workspaces: used=2 -> limit=2 => exhausted.
        // activeSessions used=2 -> limit=2 => exhausted; concurrentTurns used=2
        // (RUNNING + visible RECOVERY_BLOCKED) -> limit=10 => ok.
        quotaStore.upsert(tenantA, 2, 10, 2, 100L);
        MvcResult exhaustedRes = mvc.perform(post(BASE + "/summary")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOwner)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode exhaustedRoot = objectMapper.readTree(
                exhaustedRes.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(exhaustedRoot.path("quota").path("activeSessions").path("state").asText())
                .isEqualTo("exhausted");
        assertThat(exhaustedRoot.path("quota").path("concurrentTurns").path("used").asInt()).isEqualTo(2);
        assertThat(exhaustedRoot.path("quota").path("concurrentTurns").path("state").asText())
                .isEqualTo("ok");
        assertThat(exhaustedRoot.path("quota").path("workspaces").path("state").asText())
                .isEqualTo("exhausted");

        // Owner sees 2 sessions; paginate with limit=1 and verify stable cursor continuation.
        MvcResult page1 = mvc.perform(post(BASE + "/sessions/query")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOwner)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"state\":\"all\",\"limit\":1}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode p1 = objectMapper.readTree(
                page1.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(p1.path("items")).hasSize(1);
        assertThat(p1.path("hasMore").asBoolean()).isTrue();
        String cursor = p1.path("nextCursor").asText();
        assertThat(cursor).isNotBlank();

        MvcResult page2 = mvc.perform(post(BASE + "/sessions/query")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOwner)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"state\":\"all\",\"limit\":1,\"cursor\":\"" + cursor + "\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode p2 = objectMapper.readTree(
                page2.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(p2.path("items")).hasSize(1);
        assertThat(p2.path("hasMore").asBoolean()).isFalse();
        assertThat(p2.path("items").get(0).path("sessionId").asText())
                .isNotEqualTo(p1.path("items").get(0).path("sessionId").asText());
    }

    @Test
    void crossSurfaceWireFieldsAndChannelWideRetryWorkEndToEnd() throws Exception {
        // Summary includes caller tenantId/actorId and session rows expose workspace role & queuePaused.
        MvcResult summaryRes = mvc.perform(post(BASE + "/summary")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode summary = objectMapper.readTree(
                summaryRes.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(summary.path("tenantId").asText()).isEqualTo(tenantA);
        assertThat(summary.path("actorId").asText()).isEqualTo(actorOperator);

        // Sessions query accepts Web Shell `filter` alias and projects workspace role & queuePaused.
        MvcResult sessionsRes = mvc.perform(post(BASE + "/sessions/query")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"filter\":\"all\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode sessions = objectMapper.readTree(
                sessionsRes.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(sessions.path("items").isArray()).isTrue();
        assertThat(sessions.path("items").size()).isGreaterThan(0);
        assertThat(sessions.path("items").get(0).path("role").asText()).isEqualTo("OPERATOR");
        assertThat(sessions.path("items").get(0).has("queuePaused")).isTrue();

        // Channel-wide retry (omitting deliveryId) discovers retryable deliveries for the channel.
        MvcResult retryRes = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"idempotencyKey\":\"idem-channel-wide-1\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode retryJson = objectMapper.readTree(
                retryRes.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(retryJson.path("acceptedCount").asInt()).isEqualTo(1);
        assertThat(retryJson.path("replayed").asBoolean()).isFalse();
    }

    @Test
    void sessionsQueryReturnsActiveTurnRetryCountAndFiltersRetryTurns() throws Exception {
        jdbc.update("UPDATE ma_turn SET retry_count = 2 WHERE tenant_id = ? AND session_id = ?"
                + " AND status = 'RUNNING'", tenantA, sessionShared);

        MvcResult retryFilter = mvc.perform(post(BASE + "/sessions/query")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"filter\":\"retry\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode items = objectMapper.readTree(
                retryFilter.getResponse().getContentAsString(StandardCharsets.UTF_8)).path("items");
        assertThat(items.size()).isEqualTo(1);
        assertThat(items.get(0).path("sessionId").asText()).isEqualTo(sessionShared);
        assertThat(items.get(0).path("retryCount").asInt()).isEqualTo(2);

        MvcResult allFilter = mvc.perform(post(BASE + "/sessions/query")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"filter\":\"all\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode allItems = objectMapper.readTree(
                allFilter.getResponse().getContentAsString(StandardCharsets.UTF_8)).path("items");
        assertThat(allItems.get(0).path("retryCount").asInt()).isEqualTo(2);
    }

    @Test
    void autoDiscoveredBatchRetryReplaysFirstTargetSetWithoutNewFailures() throws Exception {
        MvcResult first = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"idempotencyKey\":\"idem-auto-batch-1\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode firstNode = objectMapper.readTree(
                first.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(firstNode.path("acceptedCount").asInt()).isEqualTo(1);
        assertThat(firstNode.path("skippedCount").asInt()).isEqualTo(0);
        assertThat(firstNode.path("replayed").asBoolean()).isFalse();
        String firstResentId = firstNode.path("resentDeliveryId").asText();

        String laterFailed = "del-later-" + UUID.randomUUID().toString().substring(0, 8);
        insertDelivery(tenantA, channelA, laterFailed, sessionShared, "rejected", now + 100);

        MvcResult replay = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"idempotencyKey\":\"idem-auto-batch-1\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode replayNode = objectMapper.readTree(
                replay.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(replayNode.path("acceptedCount").asInt()).isEqualTo(1);
        assertThat(replayNode.path("skippedCount").asInt()).isEqualTo(0);
        assertThat(replayNode.path("replayed").asBoolean()).isTrue();
        assertThat(replayNode.path("resentDeliveryId").asText()).isEqualTo(firstResentId);
        Integer plannedForChannel = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_delivery WHERE tenant_id = ? AND source_scope_id = ?"
                        + " AND transport_state = 'planned'",
                Integer.class, tenantA, channelA);
        assertThat(plannedForChannel).isEqualTo(1);
    }

    @Test
    void batchRetryReceiptBindsInitiatorAndRechecksTargetVisibility() throws Exception {
        String key = "idem-owner-bound-" + UUID.randomUUID().toString().substring(0, 8);
        MvcResult ownerFirst = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOwner)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode ownerNode = objectMapper.readTree(
                ownerFirst.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(ownerNode.path("acceptedCount").asInt()).isEqualTo(2);

        MvcResult operatorReplay = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isConflict())
                .andReturn();
        String operatorRaw = operatorReplay.getResponse()
                .getContentAsString(StandardCharsets.UTF_8);
        assertThat(objectMapper.readTree(operatorRaw).path("error").path("code").asText())
                .isEqualTo("idempotency_conflict");
        assertThat(operatorRaw).doesNotContain(deliveryOwnerOnly);
        assertThat(operatorRaw).doesNotContain(sessionOwnerOnly);

        jdbc.update("UPDATE ma_session SET owner_actor_key = ?"
                + " WHERE tenant_id = ? AND session_id = ?",
                "another-actor", tenantA, sessionOwnerOnly);
        MvcResult ownerAfterRevoke = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOwner)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isNotFound())
                .andReturn();
        String ownerRaw = ownerAfterRevoke.getResponse()
                .getContentAsString(StandardCharsets.UTF_8);
        assertThat(objectMapper.readTree(ownerRaw).path("error").path("code").asText())
                .isEqualTo("delivery_not_found");
        assertThat(ownerRaw).doesNotContain(deliveryOwnerOnly);
        assertThat(ownerRaw).doesNotContain(sessionOwnerOnly);
    }

    @Test
    void explicitBatchRetryRejectsInvalidTargetsBeforeReservingOrRetrying() throws Exception {
        String key = "idem-explicit-invalid-" + UUID.randomUUID().toString().substring(0, 8);
        String missingId = "del-missing-" + UUID.randomUUID().toString().substring(0, 8);
        mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryIds\":[\"" + deliveryFailed + "\",\""
                                + missingId + "\"],\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isNotFound());
        assertThat(statusQueryStore.findDeliveryRetryReceipt(tenantA, channelA, key)).isEmpty();
        String plannedSql = "SELECT COUNT(*) FROM ma_delivery WHERE tenant_id = ?"
                + " AND source_scope_id = ? AND transport_state = 'planned'";
        assertThat(jdbc.queryForObject(plannedSql, Integer.class, tenantA, channelA)).isZero();

        String hiddenKey = "idem-explicit-hidden-" + UUID.randomUUID().toString().substring(0, 8);
        mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryIds\":[\"" + deliveryFailed + "\",\""
                                + deliveryOwnerOnly + "\"],\"idempotencyKey\":\""
                                + hiddenKey + "\"}"))
                .andExpect(status().isNotFound());
        assertThat(statusQueryStore.findDeliveryRetryReceipt(tenantA, channelA, hiddenKey)).isEmpty();
        assertThat(jdbc.queryForObject(plannedSql, Integer.class, tenantA, channelA)).isZero();

        MvcResult corrected = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryIds\":[\"" + deliveryFailed
                                + "\"],\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode correctedNode = objectMapper.readTree(
                corrected.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(correctedNode.path("acceptedCount").asInt()).isEqualTo(1);
    }

    @Test
    void autoBatchRetryPersistsFirstTargetsBeforeEnqueueAndResumesAfterFailure() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String key = "idem-auto-resume-" + suffix;
        String blockedId = "zz-blocked-" + suffix;
        insertDelivery(tenantA, channelA, blockedId, sessionShared, "rejected", now - 500);
        statusQueryStore.tryReserveDeliveryRetryReceipt(
                tenantA,
                actorOperator,
                channelA,
                ManagedSchemaKeys.key("status-delivery-batch-item", key, blockedId),
                "sha256:" + "f".repeat(64),
                null,
                now);

        mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isConflict());
        Integer plannedAfterFailure = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_delivery WHERE tenant_id = ? AND source_scope_id = ?"
                        + " AND transport_state = 'planned'",
                Integer.class, tenantA, channelA);
        assertThat(plannedAfterFailure).isEqualTo(1);

        statusQueryStore.deletePendingDeliveryRetryReceipt(
                tenantA, channelA,
                ManagedSchemaKeys.key("status-delivery-batch-item", key, blockedId));
        String laterId = "aa-later-" + suffix;
        insertDelivery(tenantA, channelA, laterId, sessionShared, "rejected", now + 20);
        // Later failure is newer than every persisted target, so an unpinned
        // auto re-query would include it; the persisted plan must exclude it.

        MvcResult resumed = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode resumedNode = objectMapper.readTree(
                resumed.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(resumedNode.path("acceptedCount").asInt()).isEqualTo(2);
        assertThat(resumedNode.path("skippedCount").asInt()).isEqualTo(0);
        assertThat(resumedNode.path("replayed").asBoolean()).isFalse();
        Integer plannedAfterResume = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_delivery WHERE tenant_id = ? AND source_scope_id = ?"
                        + " AND transport_state = 'planned'",
                Integer.class, tenantA, channelA);
        assertThat(plannedAfterResume).isEqualTo(2);
        String laterState = jdbc.queryForObject(
                "SELECT transport_state FROM ma_delivery WHERE tenant_id = ? AND delivery_id = ?",
                String.class, tenantA, laterId);
        assertThat(laterState).isEqualTo("rejected");
    }

    @Test
    void singleRetryAfterReceiptCompletionFailureRecoversWithSameKeyAndOnePlannedDelivery()
            throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String key = "idem-receipt-fail-" + suffix;
        doThrow(new RuntimeException("receipt update failed"))
                .doCallRealMethod()
                .when(statusQueryStore).completeDeliveryRetryReceipt(
                        eq(tenantA), eq(channelA), eq(key), anyString(), anyLong());

        mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryId\":\"" + deliveryFailed
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isInternalServerError());
        assertThat(statusQueryStore.findDeliveryRetryReceipt(tenantA, channelA, key))
                .isPresent()
                .get()
                .extracting(StatusQueryStore.DeliveryRetryReceipt::state)
                .isEqualTo("PENDING");

        MvcResult recovered = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryId\":\"" + deliveryFailed
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode body = objectMapper.readTree(
                recovered.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(body.path("resentDeliveryId").asText()).isNotBlank();
        Integer planned = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_delivery WHERE tenant_id = ? AND source_scope_id = ?"
                        + " AND transport_state = 'planned'",
                Integer.class, tenantA, channelA);
        assertThat(planned).isEqualTo(1);
        assertThat(statusQueryStore.findDeliveryRetryReceipt(tenantA, channelA, key))
                .get()
                .extracting(StatusQueryStore.DeliveryRetryReceipt::state)
                .isEqualTo("COMPLETED");
    }

    @Test
    void pendingSingleRetryTakesOverAndReusesExistingPlannedDelivery() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String key = "idem-single-takeover-" + suffix;
        String resentDeliveryId = "retry-" + ManagedSchemaKeys.key(
                "resent", tenantA, channelA, deliveryFailed, key).substring(0, 24);
        StatusQueryStore.ChannelDeliveryRow original = statusQueryStore
                .findChannelDelivery(tenantA, channelA, deliveryFailed).orElseThrow();
        statusQueryStore.enqueuePlannedDeliveryRetry(
                tenantA, original, resentDeliveryId, now);
        assertThat(statusQueryStore.tryReserveDeliveryRetryReceipt(
                tenantA, actorOperator, channelA, key,
                ManagedSchemaKeys.key("status-delivery-retry", tenantA, channelA, deliveryFailed),
                null, now)).isTrue();

        MvcResult resumed = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryId\":\"" + deliveryFailed
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode body = objectMapper.readTree(
                resumed.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(body.path("resentDeliveryId").asText()).isEqualTo(resentDeliveryId);
        Integer planned = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_delivery WHERE tenant_id = ? AND source_scope_id = ?"
                        + " AND transport_state = 'planned'",
                Integer.class, tenantA, channelA);
        assertThat(planned).isEqualTo(1);
    }

    @Test
    void pendingSingleRetryWithoutDeliveryResumesAfterRestart() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String key = "idem-single-reserved-" + suffix;
        assertThat(statusQueryStore.tryReserveDeliveryRetryReceipt(
                tenantA, actorOperator, channelA, key,
                ManagedSchemaKeys.key("status-delivery-retry", tenantA, channelA, deliveryFailed),
                null, now)).isTrue();

        MvcResult resumed = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryId\":\"" + deliveryFailed
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode body = objectMapper.readTree(
                resumed.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(body.path("resentDeliveryId").asText()).isNotBlank();
        Integer planned = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_delivery WHERE tenant_id = ? AND source_scope_id = ?"
                        + " AND transport_state = 'planned'",
                Integer.class, tenantA, channelA);
        assertThat(planned).isEqualTo(1);
    }

    @Test
    void pendingBatchPlanResumesAfterRestartAndSubItemPendingReceiptIsTakenOver()
            throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String key = "idem-batch-restart-" + suffix;
        String batchDigest = ManagedSchemaKeys.key(
                "status-channel-batch-retry", tenantA, channelA, "auto");
        String planJson = "{\"result\":null,\"targetDeliveryIds\":[\""
                + deliveryFailed + "\"]}";
        assertThat(statusQueryStore.tryReserveDeliveryRetryReceipt(
                tenantA, actorOperator, channelA, key, batchDigest, planJson, now))
                .isTrue();
        String subKey = ManagedSchemaKeys.key(
                "status-delivery-batch-item", key, deliveryFailed);
        assertThat(statusQueryStore.tryReserveDeliveryRetryReceipt(
                tenantA, actorOperator, channelA, subKey,
                ManagedSchemaKeys.key("status-delivery-retry", tenantA, channelA, deliveryFailed),
                null, now)).isTrue();

        MvcResult resumed = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode body = objectMapper.readTree(
                resumed.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(body.path("acceptedCount").asInt()).isEqualTo(1);
        assertThat(body.path("skippedCount").asInt()).isZero();
        assertThat(body.path("replayed").asBoolean()).isFalse();
        Integer planned = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_delivery WHERE tenant_id = ? AND source_scope_id = ?"
                        + " AND transport_state = 'planned'",
                Integer.class, tenantA, channelA);
        assertThat(planned).isEqualTo(1);
    }

    @Test
    void legacyPendingBatchReceiptWithoutPlanIsReplannedInsteadOfStuck() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String key = "idem-batch-legacy-" + suffix;
        String batchDigest = ManagedSchemaKeys.key(
                "status-channel-batch-retry", tenantA, channelA, "auto");
        assertThat(statusQueryStore.tryReserveDeliveryRetryReceipt(
                tenantA, actorOperator, channelA, key, batchDigest, null, now)).isTrue();

        MvcResult resumed = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"idempotencyKey\":\"" + key + "\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode body = objectMapper.readTree(
                resumed.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(body.path("acceptedCount").asInt()).isEqualTo(1);
        assertThat(body.path("replayed").asBoolean()).isFalse();
    }

    @Test
    void concurrentLegacyRecoveryKeepsFirstSavedPlanAndExcludesLaterFailure()
            throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String key = "idem-batch-race-" + suffix;
        String lateId = "aa-race-late-" + suffix;
        String batchDigest = ManagedSchemaKeys.key(
                "status-channel-batch-retry", tenantA, channelA, "auto");
        assertThat(statusQueryStore.tryReserveDeliveryRetryReceipt(
                tenantA, actorOperator, channelA, key, batchDigest, null, now)).isTrue();

        CountDownLatch racerAtTargets = new CountDownLatch(1);
        CountDownLatch releaseRacer = new CountDownLatch(1);
        doAnswer(invocation -> {
            if ("legacy-racer".equals(Thread.currentThread().getName())) {
                racerAtTargets.countDown();
                assertThat(releaseRacer.await(10, TimeUnit.SECONDS)).isTrue();
            }
            return invocation.callRealMethod();
        }).when(statusQueryStore).listRetryableDeliveryIds(
                eq(tenantA), eq(actorOperator), eq(channelA), anyInt());

        ExecutorService pool = Executors.newSingleThreadExecutor(
                runnable -> new Thread(runnable, "legacy-racer"));
        Future<ChannelDeliveryBatchRetryResult> racerResult;
        try {
            racerResult = pool.submit(() -> statusService.retryChannelDeliveries(
                    new TenantContext(tenantA, actorOperator), channelA, null, key));
            assertThat(racerAtTargets.await(10, TimeUnit.SECONDS)).isTrue();

            MvcResult first = mvc.perform(post(BASE + "/channel-deliveries/retry")
                            .header(TenantContextFilter.HEADER, tenantA)
                            .header(ACTOR_HEADER, actorOperator)
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"channelId\":\"" + channelA
                                    + "\",\"idempotencyKey\":\"" + key + "\"}"))
                    .andExpect(status().isOk())
                    .andReturn();
            JsonNode firstBody = objectMapper.readTree(
                    first.getResponse().getContentAsString(StandardCharsets.UTF_8));
            assertThat(firstBody.path("acceptedCount").asInt()).isEqualTo(1);

            insertDelivery(tenantA, channelA, lateId, sessionShared, "rejected", now + 20);
            releaseRacer.countDown();
            ChannelDeliveryBatchRetryResult racer = racerResult.get(10, TimeUnit.SECONDS);
            assertThat(racer.acceptedCount()).isEqualTo(1);
        } finally {
            releaseRacer.countDown();
            pool.shutdownNow();
        }

        String lateState = jdbc.queryForObject(
                "SELECT transport_state FROM ma_delivery WHERE tenant_id = ? AND delivery_id = ?",
                String.class, tenantA, lateId);
        assertThat(lateState).isEqualTo("rejected");
        Integer planned = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_delivery WHERE tenant_id = ? AND source_scope_id = ?"
                        + " AND transport_state = 'planned'",
                Integer.class, tenantA, channelA);
        assertThat(planned).isEqualTo(1);
        StatusQueryStore.DeliveryRetryReceipt receipt = statusQueryStore
                .findDeliveryRetryReceipt(tenantA, channelA, key).orElseThrow();
        assertThat(receipt.resultJson()).contains(deliveryFailed).doesNotContain(lateId);
    }

    @Test
    void batchChannelDeliveryRetrySkipsNonRetryableDeliveriesAndPreservesChannelId() throws Exception {
        // Batch retry with a max-length idempotency key still derives safe per-item keys.
        String longKey = "k".repeat(128);
        MvcResult longKeyRes = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryIds\":[\"" + deliveryFailed + "\",\"" + deliveryDelivered
                                + "\"],\"idempotencyKey\":\"" + longKey + "\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode longKeyJson = objectMapper.readTree(
                longKeyRes.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(longKeyJson.path("channelId").asText()).isEqualTo(channelA);
        assertThat(longKeyJson.path("acceptedCount").asInt()).isEqualTo(1);
        assertThat(longKeyJson.path("skippedCount").asInt()).isEqualTo(1);

        // Mixed batch: 1 retryable failed delivery + 1 already delivered -> acceptedCount=1, skippedCount=1.
        MvcResult mixedRes = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryIds\":[\"" + deliveryFailed + "\",\"" + deliveryDelivered
                                + "\"],\"idempotencyKey\":\"idem-batch-mixed-1\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode mixed = objectMapper.readTree(
                mixedRes.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(mixed.path("channelId").asText()).isEqualTo(channelA);
        assertThat(mixed.path("acceptedCount").asInt()).isEqualTo(1);
        assertThat(mixed.path("skippedCount").asInt()).isEqualTo(1);
        assertThat(mixed.path("replayed").asBoolean()).isFalse();

        // All-skipped explicit batch (deduplicated) -> acceptedCount=0, skippedCount=1, channelId preserved.
        MvcResult allSkippedRes = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryIds\":[\"" + deliveryDelivered + "\",\"" + deliveryDelivered
                                + "\"],\"idempotencyKey\":\"idem-batch-skip-all-1\"}"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode allSkipped = objectMapper.readTree(
                allSkippedRes.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertThat(allSkipped.path("channelId").asText()).isEqualTo(channelA);
        assertThat(allSkipped.path("acceptedCount").asInt()).isEqualTo(0);
        assertThat(allSkipped.path("skippedCount").asInt()).isEqualTo(1);
        assertThat(allSkipped.path("replayed").asBoolean()).isFalse();

        // Empty or blank-only explicit deliveryIds returns 400 rather than falling back to channel-wide retry.
        MvcResult emptyRes = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryIds\":[\"  \"],\"idempotencyKey\":\"idem-batch-empty-1\"}"))
                .andExpect(status().isBadRequest())
                .andReturn();
        assertThat(objectMapper.readTree(emptyRes.getResponse().getContentAsString(StandardCharsets.UTF_8))
                .path("error").path("code").asText()).isEqualTo("invalid_request");

        // Oversized batch (>50 IDs) is rejected with 400.
        StringBuilder oversized = new StringBuilder("[");
        for (int i = 0; i < 51; i++) {
            if (i > 0) {
                oversized.append(',');
            }
            oversized.append("\"del-").append(i).append('"');
        }
        oversized.append(']');
        MvcResult oversizedRes = mvc.perform(post(BASE + "/channel-deliveries/retry")
                        .header(TenantContextFilter.HEADER, tenantA)
                        .header(ACTOR_HEADER, actorOperator)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"channelId\":\"" + channelA
                                + "\",\"deliveryIds\":" + oversized
                                + ",\"idempotencyKey\":\"idem-batch-oversized-1\"}"))
                .andExpect(status().isBadRequest())
                .andReturn();
        assertThat(objectMapper.readTree(oversizedRes.getResponse().getContentAsString(StandardCharsets.UTF_8))
                .path("error").path("code").asText()).isEqualTo("invalid_request");
    }

    private static String retryBody(String channelId, String deliveryId, String idempotencyKey) {
        return "{\"channelId\":\"" + channelId
                + "\",\"deliveryId\":\"" + deliveryId
                + "\",\"idempotencyKey\":\"" + idempotencyKey + "\"}";
    }

    private static void assertNoPhysicalLeak(String json) {
        for (String token : FORBIDDEN_LEAK_TOKENS) {
            assertThat(json)
                    .as("Response JSON must not leak physical token %s", token)
                    .doesNotContain(token);
        }
    }

    private void insertWorkspace(
            String tenantId,
            String workspaceId,
            String displayName,
            String storageId,
            String storageKind,
            long now) {
        jdbc.update(
                "INSERT INTO ma_storage (tenant_id, storage_id, registration_state,"
                        + " storage_kind, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'FENCE_ONLY', ?, ?, ?)",
                tenantId, storageId, storageKind, now, now);
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state,"
                        + " workspace_kind, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE', 'ROOT', ?, ?)",
                tenantId, workspaceId, storageId, displayName,
                "cfg".getBytes(StandardCharsets.UTF_8),
                "pol".getBytes(StandardCharsets.UTF_8),
                now, now);
    }

    private void grantAccess(String tenantId, String workspaceId, String actorId, String role) {
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, ?)",
                tenantId, workspaceId, actorId, role);
    }

    private void insertRuntimeBinding(
            String tenantId,
            String workspaceId,
            String bindingId,
            String state,
            String endpoint,
            String canonicalCwd,
            long lastActiveAt) {
        byte[] ref = (tenantId + ":" + workspaceId + ":" + bindingId)
                .getBytes(StandardCharsets.UTF_8);
        jdbc.update(
                "INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id,"
                        + " workspace_id, workspace_generation, canonical_cwd, capability_digest,"
                        + " isolation_class, provisioner_kind, runtime_generation, binding_state,"
                        + " runtime_endpoint, attestation_generation, is_drain_requested,"
                        + " operation_generation, record_version, last_active_at)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'workspace', 'local-process', 1, ?,"
                        + " ?, 1, 0, 1, 1, ?)",
                bindingId, ref, ref, tenantId, workspaceId,
                "1".getBytes(StandardCharsets.UTF_8),
                canonicalCwd,
                "cap".getBytes(StandardCharsets.UTF_8),
                state, endpoint, lastActiveAt);
    }

    private void insertSession(
            String tenantId,
            String workspaceId,
            String sessionId,
            String title,
            String ownerActorKey,
            boolean ownerOnly,
            long now) {
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status,"
                        + " harness_boot_id, gmt_create, gmt_modified, workspace_id,"
                        + " workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, creator_actor_key, owner_actor_key,"
                        + " owner_only, session_kind)"
                        + " VALUES (?, ?, 'qwen-code', ?, 'ACTIVE', 'boot-secret-999', ?, ?, ?,"
                        + " 1, 'st-1', '.', ?, 1, ?, ?, ?, ?, ?, 'PUBLIC')",
                tenantId, sessionId, title, now, now, workspaceId,
                "ctx".getBytes(StandardCharsets.UTF_8),
                "cfg".getBytes(StandardCharsets.UTF_8),
                "pol".getBytes(StandardCharsets.UTF_8),
                ownerActorKey, ownerActorKey, ownerOnly ? 1 : 0);
    }

    private void insertTurn(
            String tenantId,
            String sessionId,
            String turnId,
            String status,
            long now) {
        jdbc.update(
                "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, error_message, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, '[]', ?, ?, 'java.lang.IllegalStateException: raw',"
                        + " ?, ?)",
                tenantId, sessionId, turnId, "prompt-" + turnId,
                "sha256:" + "a".repeat(64), status, now, now);
    }

    private void insertQueuedMessage(
            String tenantId,
            String sessionId,
            String messageId,
            String actorId,
            String state,
            long seq) {
        jdbc.update(
                "INSERT INTO ma_user_message (tenant_id, session_id, message_id,"
                        + " sequence_number, revision, actor_id, input_json, state)"
                        + " VALUES (?, ?, ?, ?, 1, ?, '[]', ?)",
                tenantId, sessionId, messageId, seq, actorId, state);
    }

    private void insertPendingApproval(
            String tenantId,
            String sessionId,
            String actionId,
            long now) {
        jdbc.update(
                "INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id,"
                        + " revision, gmt_create, record_kind, state, action_id, action_version,"
                        + " options_json)"
                        + " VALUES (?, ?, 'action', ?, 1, ?, 'ACTION', 'requested', ?, 1, '[]')",
                tenantId, sessionId, actionId, now, actionId);
    }

    private void insertChannel(
            String tenantId,
            String workspaceId,
            String channelId,
            String actorId,
            long now) {
        jdbc.update(
                "INSERT INTO ma_channel_instance (tenant_id, channel_id, platform, account_id,"
                        + " account_generation, state, actor_id, workspace_id, cwd_relative,"
                        + " policy_json, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'dingtalk', 'acct-1', 1, 'connected', ?, ?, '.', '{}',"
                        + " ?, ?)",
                tenantId, channelId, actorId, workspaceId, now, now);
    }

    private void insertDelivery(
            String tenantId,
            String channelId,
            String deliveryId,
            String sourceSessionId,
            String transportState,
            long now) {
        jdbc.update(
                "INSERT INTO ma_delivery (delivery_kind, tenant_id, channel_id, delivery_id,"
                        + " source_session_id, source_scope_id, segment_id, segment_ordinal,"
                        + " segment_count, payload_json, transport_state, reception_state,"
                        + " consumption_state, last_error, gmt_create, gmt_modified)"
                        + " VALUES ('CHANNEL', ?, ?, ?, ?, ?, ?, 0, 1, '{\"text\":\"hi\"}', ?,"
                        + " 'pending', 'pending', 'java.lang.IllegalStateException: leaked', ?, ?)",
                tenantId, channelId, deliveryId, sourceSessionId, channelId,
                "seg-" + deliveryId, transportState, now, now);
    }

    private void insertSchedule(
            String tenantId,
            String workspaceId,
            String scheduleId,
            String sessionId,
            String actorId,
            long now) {
        jdbc.update(
                "INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id,"
                        + " actor_id, record_revision, definition_revision, definition_digest,"
                        + " goal, cron, timezone, session_mode, overlap, catch_up, is_enabled,"
                        + " state, armed_at, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, 1, 1, ?, 'check', '0 * * * *', 'UTC', 'reuse',"
                        + " 'skip', 'none', 1, 'active', ?, ?, ?)",
                tenantId, scheduleId, sessionId, workspaceId, actorId,
                "b".repeat(64), now, now, now);
    }

    private void insertScheduleOccurrence(
            String tenantId,
            String scheduleId,
            String occurrenceKey,
            String sessionId,
            String outcome,
            long now) {
        jdbc.update(
                "INSERT INTO ma_schedule_occurrence (tenant_id, schedule_id, occurrence_key,"
                        + " run_id, session_id, trigger_kind, outcome, definition_revision, fence,"
                        + " last_error, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, 'scheduled', ?, 1, 1,"
                        + " 'java.lang.IllegalStateException: stack', ?, ?)",
                tenantId, scheduleId, occurrenceKey, "run-" + occurrenceKey,
                sessionId, outcome, now, now);
    }

    private void insertClientFilesBinding(
            String tenantId,
            String sessionId,
            String actorId,
            long expiresAt,
            long now) {
        jdbc.update(
                "INSERT INTO ma_client_files_binding (tenant_id, session_id, actor_id,"
                        + " generation, state, server_id, token_hash, expires_at,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 1, 'active', 'client-fs', ?, ?, ?, ?)",
                tenantId, sessionId, actorId, "c".repeat(64), expiresAt, now, now);
    }
}
