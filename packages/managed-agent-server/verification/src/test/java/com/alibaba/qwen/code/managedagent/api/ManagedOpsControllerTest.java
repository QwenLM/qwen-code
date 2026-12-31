package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessDrainResult;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantThrottleResult;
import com.alibaba.qwen.code.managedagent.persistence.ManagedOpsAuditStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedOpsQueryStore;
import com.alibaba.qwen.code.managedagent.session.ManagedOpsService;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest
@AutoConfigureMockMvc
@TestPropertySource(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-ops-s4;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.runtime-broker.enabled=false",
        "qwen.managed-agent.dispatch.enabled=false",
        "qwen.managed-agent.events.enabled=false",
        "server.address=127.0.0.1",
        "qwen.managed-agent.runtime-broker.token=ops-secret-token"
})
class ManagedOpsControllerTest {
    private static final String BASE = "/internal/managed-ops/v1";
    private static final String TOKEN = "ops-secret-token";
    private static final String SHA64 = "a".repeat(64);
    private static final String DIGEST71 = "sha256:" + "b".repeat(64);

    @Autowired
    private MockMvc mvc;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    @Qualifier("managedAgentObjectMapper")
    private ObjectMapper json;

    @Autowired
    private MeterRegistry meterRegistry;

    @Autowired
    private ManagedOpsQueryStore queryStore;

    @Autowired
    private ManagedOpsAuditStore auditStore;

    @Autowired
    private ManagedAgentProperties properties;

    @BeforeEach
    void resetTables() {
        ManagedSchema.initialize(jdbc.getDataSource());
        for (String table : List.of(
                "ma_ops_audit_log",
                "ma_ops_harness_drain",
                "ma_ops_tenant_throttle",
                "ma_harness_request",
                "ma_harness_contract",
                "ma_harness_boot",
                "ma_hosted_cleanup_retry",
                "ma_storage_owner",
                "ma_tool_execution",
                "ma_runtime_binding",
                "ma_acp_connection",
                "ma_output_capture",
                "ma_operation",
                "ma_schedule_occurrence",
                "ma_schedule",
                "ma_delivery",
                "ma_session_head",
                "ma_turn",
                "ma_session")) {
            jdbc.update("DELETE FROM " + table);
        }
    }

    @Test
    void allEndpointsRejectNonLoopbackMissingTokenAndWrongTokenWith403() throws Exception {
        List<MockHttpServletRequestBuilder> requests = List.of(
                get(BASE + "/cluster/summary"),
                get(BASE + "/harness/fleet"),
                post(BASE + "/harness/h-1:drain")
                        .contentType("application/json")
                        .content("{\"draining\":true,\"reason\":\"maint\",\"idempotencyKey\":\"k1\"}"),
                get(BASE + "/recovery/inbox"),
                get(BASE + "/tenants/top"),
                post(BASE + "/tenants/tenant-a/throttle")
                        .contentType("application/json")
                        .content("{\"maxActiveTurns\":5,\"reason\":\"noisy\",\"idempotencyKey\":\"k2\"}"),
                get(BASE + "/runtime/work?provisionRequestId=rb-1:1"),
                get(BASE + "/queues/summary"));

        for (MockHttpServletRequestBuilder template : requests) {
            // Missing token on loopback -> 403
            mvc.perform(loopback(cloneLike(template)))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.error.code").value("operator_credential_required"));

            // Wrong token on loopback -> 403
            mvc.perform(loopback(cloneLike(template))
                            .header("Authorization", "Bearer wrong-token"))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.error.code").value("operator_credential_required"));

            // Valid token on non-loopback -> 403
            mvc.perform(remote(cloneLike(template))
                            .header("Authorization", "Bearer " + TOKEN))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.error.code").value("operator_credential_required"));
        }
    }

    @Test
    void allEndpointsCarryHardenedNoStoreHeaders() throws Exception {
        long expiresAt = System.currentTimeMillis() + 300_000L;
        insertRuntimeBinding("rb-1", "tenant-a", "ws-a", "external-workspace", "READY", false, 1L);
        jdbc.update("UPDATE ma_runtime_binding SET provision_request_id = 'rb-1:1'");
        List<MockHttpServletRequestBuilder> requests = List.of(
                operatorGet(BASE + "/cluster/summary"),
                operatorGet(BASE + "/harness/fleet"),
                operatorPost(BASE + "/harness/h-header:drain")
                        .content("{\"draining\":true,\"reason\":\"check\",\"idempotencyKey\":\"hdr-drain\"}"),
                operatorGet(BASE + "/recovery/inbox"),
                operatorGet(BASE + "/tenants/top?sortBy=turns&limit=10"),
                operatorPost(BASE + "/tenants/tenant-a/throttle")
                        .content("{\"maxActiveTurns\":2,\"expiresAt\":" + expiresAt
                                + ",\"reason\":\"check\",\"idempotencyKey\":\"hdr-throttle\"}"),
                operatorGet(BASE + "/runtime/work?provisionRequestId=rb-1:1"),
                operatorGet(BASE + "/queues/summary"));

        for (MockHttpServletRequestBuilder request : requests) {
            mvc.perform(request)
                    .andExpect(status().isOk())
                    .andExpect(header().string("Cache-Control", "no-store"))
                    .andExpect(header().string("Content-Security-Policy",
                            "default-src 'none'; frame-ancestors 'none'"))
                    .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                    .andExpect(header().string("Referrer-Policy", "no-referrer"))
                    .andExpect(header().string("X-Frame-Options", "DENY"))
                    .andExpect(header().string("Pragma", "no-cache"));
        }
    }

    @Test
    void clusterSummaryIncludesStoreCountsReplicaRuntimeAndMicrometerSnapshot() throws Exception {
        long now = System.currentTimeMillis();
        insertSession("tenant-a", "sess-1", "h-1", "boot-1", "ACTIVE");
        insertTurn("tenant-a", "sess-1", "turn-1", "RUNNING", 2, now);
        insertRuntimeBinding("bind-1", "tenant-a", "ws-a", "local-process", "READY", false, now);
        insertAcpConnection("tenant-a", "conn-1", now + 60_000L);

        Timer.builder("managed.turn.claim.wait")
                .publishPercentiles(0.95)
                .register(meterRegistry)
                .record(42, TimeUnit.MILLISECONDS);
        meterRegistry.counter("managed.turn.dispatch.retries", "reason", "test").increment(3);

        MvcResult result = mvc.perform(operatorGet(BASE + "/cluster/summary"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andReturn();
        JsonNode root = json.readTree(result.getResponse().getContentAsString());
        assertThat(root.path("store").path("activeSessions").asLong()).isEqualTo(1L);
        assertThat(root.path("store").path("activeTurns").asLong()).isEqualTo(1L);
        assertThat(root.path("store").path("activeRuntimes").asLong()).isEqualTo(1L);
        assertThat(root.path("store").path("activeAcpConnections").asLong()).isEqualTo(1L);
        assertThat(root.path("replica").path("automationMaxSlotsPerTick").asInt())
                .isEqualTo(properties.getAutomation().getMaxSlotsPerTick());
        assertThat(root.path("metrics").path("available").asBoolean()).isTrue();
        assertThat(root.path("metrics").path("timers").path("managed.turn.claim.wait").path("count").asLong())
                .isGreaterThanOrEqualTo(1L);
        assertThat(root.path("metrics").path("counters").path("managed.turn.dispatch.retries").asDouble())
                .isGreaterThanOrEqualTo(3.0);
    }

    @Test
    void harnessFleetAndDrainMutationEnforceIdempotencyAndImmutableAuditLog() throws Exception {
        long now = System.currentTimeMillis();
        jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch,"
                        + " gmt_create, gmt_modified) VALUES (?, ?, ?, ?, ?, ?)",
                "boot-1", "harness-1", now + 45_000L, 2L, now, now);
        jdbc.update("INSERT INTO ma_harness_contract (capability_digest, contract_hash, contract_json,"
                        + " lease_until, generation, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?)",
                "cap-1", SHA64, "{\"v\":1}", now + 60_000L, 4L, now, now);
        insertSession("tenant-a", "sess-1", "harness-1", "boot-1", "ACTIVE");
        jdbc.update("INSERT INTO ma_harness_request (tenant_id, session_id, request_id, placement_epoch,"
                        + " holder_boot_id, method, path, headers_json, state, deadline, is_turn_start,"
                        + " gmt_create, gmt_modified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                "tenant-a", "sess-1", "req-pending", 1L, "boot-1", "POST", "/session/sess-1/prompt",
                "{}", "PENDING", now + 30_000L, 1, now, now);
        jdbc.update("INSERT INTO ma_harness_request (tenant_id, session_id, request_id, placement_epoch,"
                        + " holder_boot_id, method, path, headers_json, state, deadline, is_turn_start,"
                        + " delivered_at, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                "tenant-a", "sess-1", "req-delivered", 1L, "boot-1", "POST", "/session/sess-1/cancel",
                "{}", "DELIVERED", now + 30_000L, 0, now, now, now);

        String drainBody = "{\"draining\":true,\"reason\":\"rolling-upgrade\",\"idempotencyKey\":\"drain-key-1\"}";
        MvcResult first = mvc.perform(operatorPost(BASE + "/harness/harness-1:drain")
                        .header("X-Qwen-Operator-Id", "sre-alice")
                        .content(drainBody))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andReturn();
        JsonNode firstJson = json.readTree(first.getResponse().getContentAsString());
        assertThat(firstJson.path("draining").asBoolean()).isTrue();
        assertThat(firstJson.path("replayed").asBoolean()).isFalse();
        assertThat(firstJson.path("operatorPrincipal").asText()).isEqualTo("sre-alice");
        String auditId = firstJson.path("auditId").asText();
        assertThat(auditId).startsWith("ops_");

        // Same idempotencyKey + identical payload -> idempotent replay, single audit row
        MvcResult replay = mvc.perform(operatorPost(BASE + "/harness/harness-1:drain")
                        .header("X-Qwen-Operator-Id", "sre-alice")
                        .content(drainBody))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode replayJson = json.readTree(replay.getResponse().getContentAsString());
        assertThat(replayJson.path("replayed").asBoolean()).isTrue();
        assertThat(replayJson.path("auditId").asText()).isEqualTo(auditId);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_ops_audit_log", Long.class)).isEqualTo(1L);

        // Same idempotencyKey + different payload -> 409 idempotency_conflict
        mvc.perform(operatorPost(BASE + "/harness/harness-1:drain")
                        .content("{\"draining\":false,\"reason\":\"rolling-upgrade\",\"idempotencyKey\":\"drain-key-1\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("idempotency_conflict"));

        // Fleet view reflects boot lease, held sessions, queue depths, contract, and draining state
        MvcResult fleet = mvc.perform(operatorGet(BASE + "/harness/fleet"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andReturn();
        JsonNode fleetJson = json.readTree(fleet.getResponse().getContentAsString());
        assertThat(fleetJson.path("instances")).hasSize(1);
        JsonNode instance = fleetJson.path("instances").get(0);
        assertThat(instance.path("instanceId").asText()).isEqualTo("harness-1");
        assertThat(instance.path("bootId").asText()).isEqualTo("boot-1");
        assertThat(instance.path("leaseAlive").asBoolean()).isTrue();
        assertThat(instance.path("draining").asBoolean()).isTrue();
        assertThat(instance.path("drainReason").asText()).isEqualTo("rolling-upgrade");
        assertThat(instance.path("heldSessionCount").asLong()).isEqualTo(1L);
        assertThat(instance.path("pendingRequestCount").asLong()).isEqualTo(1L);
        assertThat(instance.path("deliveredRequestCount").asLong()).isEqualTo(1L);
        assertThat(fleetJson.path("contracts").get(0).path("generation").asLong()).isEqualTo(4L);
        assertThat(fleetJson.path("requestQueue").path("pending").asLong()).isEqualTo(1L);
        assertThat(fleetJson.path("requestQueue").path("delivered").asLong()).isEqualTo(1L);

        // Undrain with new idempotencyKey appends a second immutable audit entry
        mvc.perform(operatorPost(BASE + "/harness/harness-1:drain")
                        .content("{\"draining\":false,\"reason\":\"upgrade-done\",\"idempotencyKey\":\"drain-key-2\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.draining").value(false))
                .andExpect(jsonPath("$.replayed").value(false));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_ops_audit_log", Long.class)).isEqualTo(2L);
    }

    @Test
    void recoveryInboxReturnsProvisionerCountsPaginatedBindingsStorageFencesAndCleanupRetries() throws Exception {
        long now = System.currentTimeMillis();
        insertRuntimeBinding("bind-a", "tenant-a", "ws-1", "local-process", "RECOVERY_BLOCKED", false, now);
        insertRuntimeBinding("bind-b", "tenant-a", "ws-2", "local-process", "LOST", true, now);
        insertRuntimeBinding("bind-c", "tenant-b", "ws-3", "ssh-process", "OPERATOR_RECOVERY", false, now);
        insertRuntimeBinding("bind-d", "tenant-b", "ws-4", "ssh-process", "READY", false, now);

        jdbc.update("INSERT INTO ma_storage_owner (physical_id, tenant_id, storage_id, mount_state,"
                        + " storage_kind, maintenance_id, member_count)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?)",
                "phys-1".getBytes(StandardCharsets.UTF_8), "tenant-a", "storage-1", "UNVERIFIED",
                "LOCAL", "1".repeat(32), 2L);
        jdbc.update("INSERT INTO ma_hosted_cleanup_retry (tenant_id, session_id, owner_ref,"
                        + " claim_lease_until, failure_count, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?)",
                "tenant-a", "sess-1", "cleanup-ref-1".getBytes(StandardCharsets.UTF_8),
                now + 60_000L, 5, now, now);

        MvcResult page1 = mvc.perform(operatorGet(BASE + "/recovery/inbox?limit=2"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andReturn();
        JsonNode p1 = json.readTree(page1.getResponse().getContentAsString());
        assertThat(p1.path("bindingCountsByProvisioner").path("local-process").path("RECOVERY_BLOCKED").asLong())
                .isEqualTo(1L);
        assertThat(p1.path("bindingCountsByProvisioner").path("ssh-process").path("READY").asLong())
                .isEqualTo(1L);
        assertThat(p1.path("bindings")).hasSize(2);
        assertThat(p1.path("bindings").get(0).path("bindingId").asText()).isEqualTo("bind-a");
        assertThat(p1.path("bindings").get(1).path("bindingId").asText()).isEqualTo("bind-b");
        assertThat(p1.path("nextCursor").asText()).isEqualTo("bind-b");
        assertThat(p1.path("storageFences")).hasSize(1);
        assertThat(p1.path("storageFences").get(0).path("storageId").asText()).isEqualTo("storage-1");
        assertThat(p1.path("cleanupRetries")).hasSize(1);
        assertThat(p1.path("cleanupRetries").get(0).path("failureCount").asInt()).isEqualTo(5);

        MvcResult page2 = mvc.perform(operatorGet(BASE + "/recovery/inbox?limit=2&cursor=bind-b"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode p2 = json.readTree(page2.getResponse().getContentAsString());
        assertThat(p2.path("bindings")).hasSize(1);
        assertThat(p2.path("bindings").get(0).path("bindingId").asText()).isEqualTo("bind-c");
        assertThat(p2.path("nextCursor").isNull()).isTrue();
    }

    @Test
    void runtimeWorkCountsWhatStillRunsOnOneWorker() throws Exception {
        for (String id : List.of("rb-1", "rb-2")) {
            insertRuntimeBinding(id, "tenant-a", "ws-a", "external-workspace", "READY", false, 1L);
            jdbc.update("UPDATE ma_runtime_binding SET provision_request_id = ? WHERE binding_id = ?", id + ":1", id);
        }
        insertExecution("rb-1", 1, "s1-running", "EXECUTING");
        insertExecution("rb-1", 1, "s2-unknown", "UNKNOWN");
        insertExecution("rb-1", 1, "s1-done", "SETTLED");
        insertExecution("rb-1", 1, "s1-done:process", "PREPARED");
        insertExecution("rb-1", 1, "s2-lost:process", "ABANDONED");
        insertExecution("rb-1", 2, "later", "EXECUTING");

        mvc.perform(operatorGet(BASE + "/runtime/work?provisionRequestId=rb-1:1"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.provisionRequestId").value("rb-1:1"))
                .andExpect(jsonPath("$.runningToolCalls").value(2))
                .andExpect(jsonPath("$.backgroundRuns").value(1));
        mvc.perform(operatorGet(BASE + "/runtime/work?provisionRequestId=rb-2:1"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.runningToolCalls").value(0))
                .andExpect(jsonPath("$.backgroundRuns").value(0));
        // An unknown Worker is not an idle one.
        for (String unknown : List.of("rb-1:2", "rb-1", "rb-3:1")) {
            mvc.perform(operatorGet(BASE + "/runtime/work?provisionRequestId=" + unknown))
                    .andExpect(status().isNotFound())
                    .andExpect(jsonPath("$.error.code").value("runtime_not_found"));
        }
        mvc.perform(operatorGet(BASE + "/runtime/work"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
    }

    @Test
    void topTenantsSortingShortCacheAndThrottleMutationWithAudit() throws Exception {
        long now = System.currentTimeMillis();
        // tenant-a: 3 active turns, 1 runtime, 1 stream, 100 bytes, 1 retry
        insertTurn("tenant-a", "s1", "t1", "RUNNING", 1, now);
        insertTurn("tenant-a", "s1", "t2", "ACCEPTED", 0, now);
        insertTurn("tenant-a", "s1", "t3", "CANCELLING", 0, now);
        insertRuntimeBinding("rb-a1", "tenant-a", "ws-a", "local-process", "READY", false, now);
        insertAcpConnection("tenant-a", "conn-a1", now + 60_000L);
        insertOutputCapture("tenant-a", "s1", "pub-a1", 100L);

        // tenant-b: 1 active turn, 2 runtimes, 3 streams, 5000 bytes, 9 retries
        insertTurn("tenant-b", "s2", "t4", "RUNNING", 9, now);
        insertRuntimeBinding("rb-b1", "tenant-b", "ws-b", "local-process", "READY", false, now);
        insertRuntimeBinding("rb-b2", "tenant-b", "ws-b", "local-process", "PROVISIONING", false, now);
        insertAcpConnection("tenant-b", "conn-b1", now + 60_000L);
        insertAcpConnection("tenant-b", "conn-b2", now + 60_000L);
        insertAcpConnection("tenant-b", "conn-b3", now + 60_000L);
        insertOutputCapture("tenant-b", "s2", "pub-b1", 5000L);

        // Sort by turns -> tenant-a first, cache miss then hit
        MvcResult byTurnsFirst = mvc.perform(operatorGet(BASE + "/tenants/top?sortBy=turns&limit=10"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andReturn();
        JsonNode turnsJson1 = json.readTree(byTurnsFirst.getResponse().getContentAsString());
        assertThat(turnsJson1.path("cached").asBoolean()).isFalse();
        assertThat(turnsJson1.path("items").get(0).path("tenantId").asText()).isEqualTo("tenant-a");
        assertThat(turnsJson1.path("items").get(0).path("activeTurns").asLong()).isEqualTo(3L);

        MvcResult byTurnsCached = mvc.perform(operatorGet(BASE + "/tenants/top?sortBy=turns&limit=10"))
                .andExpect(status().isOk())
                .andReturn();
        assertThat(json.readTree(byTurnsCached.getResponse().getContentAsString()).path("cached").asBoolean())
                .isTrue();

        // Sort by storage, runtimes, streams, retries -> tenant-b first
        for (String sort : List.of("runtimes", "streams", "storage", "retries")) {
            MvcResult res = mvc.perform(operatorGet(BASE + "/tenants/top?sortBy=" + sort + "&limit=10"))
                    .andExpect(status().isOk())
                    .andReturn();
            JsonNode items = json.readTree(res.getResponse().getContentAsString()).path("items");
            assertThat(items.get(0).path("tenantId").asText())
                    .as("sortBy=%s", sort)
                    .isEqualTo("tenant-b");
        }

        // Apply temporary throttle with idempotency + audit + cache invalidation
        long expiresAt = now + 300_000L;
        String throttleBody = "{\"maxActiveTurns\":2,\"expiresAt\":" + expiresAt
                + ",\"reason\":\"noisy-neighbor\",\"idempotencyKey\":\"thr-key-1\"}";
        MvcResult thr1 = mvc.perform(operatorPost(BASE + "/tenants/tenant-a/throttle")
                        .header("X-Qwen-Operator-Id", "sre-bob")
                        .content(throttleBody))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andReturn();
        JsonNode thrJson1 = json.readTree(thr1.getResponse().getContentAsString());
        assertThat(thrJson1.path("throttled").asBoolean()).isTrue();
        assertThat(thrJson1.path("maxActiveTurns").asInt()).isEqualTo(2);
        assertThat(thrJson1.path("replayed").asBoolean()).isFalse();
        String auditId = thrJson1.path("auditId").asText();

        // Idempotent replay returns same auditId and replayed=true
        MvcResult thrReplay = mvc.perform(operatorPost(BASE + "/tenants/tenant-a/throttle")
                        .header("X-Qwen-Operator-Id", "sre-bob")
                        .content(throttleBody))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode thrReplayJson = json.readTree(thrReplay.getResponse().getContentAsString());
        assertThat(thrReplayJson.path("replayed").asBoolean()).isTrue();
        assertThat(thrReplayJson.path("auditId").asText()).isEqualTo(auditId);

        // Conflicting retry with same idempotencyKey -> 409
        mvc.perform(operatorPost(BASE + "/tenants/tenant-a/throttle")
                        .content("{\"maxActiveTurns\":1,\"expiresAt\":" + expiresAt
                                + ",\"reason\":\"noisy-neighbor\",\"idempotencyKey\":\"thr-key-1\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("idempotency_conflict"));

        // Cache was invalidated by throttle write -> fresh read sees throttled=true
        MvcResult refreshed = mvc.perform(operatorGet(BASE + "/tenants/top?sortBy=turns&limit=10"))
                .andExpect(status().isOk())
                .andReturn();
        JsonNode refreshedJson = json.readTree(refreshed.getResponse().getContentAsString());
        assertThat(refreshedJson.path("cached").asBoolean()).isFalse();
        assertThat(refreshedJson.path("items").get(0).path("throttled").asBoolean()).isTrue();
        assertThat(refreshedJson.path("items").get(0).path("throttleMaxActiveTurns").asInt()).isEqualTo(2);

        // Past expiresAt on a new key -> 400 invalid_request
        mvc.perform(operatorPost(BASE + "/tenants/tenant-a/throttle")
                        .content("{\"maxActiveTurns\":2,\"expiresAt\":" + (now - 1_000L)
                                + ",\"reason\":\"expired\",\"idempotencyKey\":\"thr-expired-new\"}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));

        // Lift throttle (maxActiveTurns=null, expiresAt=null)
        mvc.perform(operatorPost(BASE + "/tenants/tenant-a/throttle")
                        .content("{\"maxActiveTurns\":null,\"expiresAt\":null,"
                                + "\"reason\":\"mitigated\",\"idempotencyKey\":\"thr-key-2\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.throttled").value(false));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_ops_audit_log", Long.class)).isEqualTo(2L);
    }

    @Test
    void queuesSummaryAggregatesOperationsSchedulesDeliveriesJournalLagAndAuditLogs() throws Exception {
        long now = System.currentTimeMillis();
        // One pending operation with expired lease, one completed operation
        insertOperation("op-ref-1", "op-1", "CLOSE", "RUNNING", now - 5_000L, now);
        insertOperation("op-ref-2", "op-2", "RENAME", "COMPLETED", null, now);

        // Schedules: 1 active due + blocked, 1 paused
        jdbc.update("INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id, actor_id,"
                        + " record_revision, definition_revision, definition_digest, goal, cron, timezone,"
                        + " session_mode, overlap, catch_up, is_enabled, state, blocked_reason, armed_at,"
                        + " lease_until, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, 1, 1, ?, 'g', '* * * * *', 'UTC', 'reuse', 'skip', 'none',"
                        + " 1, 'live', 'quota_exceeded', ?, ?, ?, ?)",
                "tenant-a", "sch-1", "sess-1", "ws-1", "actor-1", SHA64, now, now - 1_000L, now, now);
        jdbc.update("INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id, actor_id,"
                        + " record_revision, definition_revision, definition_digest, goal, cron, timezone,"
                        + " session_mode, overlap, catch_up, is_enabled, state, armed_at,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, 1, 1, ?, 'g', '* * * * *', 'UTC', 'reuse', 'skip', 'none',"
                        + " 0, 'live', ?, ?, ?)",
                "tenant-a", "sch-2", "sess-1", "ws-1", "actor-1", SHA64, now, now, now);
        jdbc.update("INSERT INTO ma_schedule_occurrence (tenant_id, schedule_id, occurrence_key, run_id,"
                        + " session_id, trigger_kind, outcome, definition_revision, fence, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, 'scheduled', 'missed', 1, 1, ?, ?)",
                "tenant-a", "sch-1", "occ-1", "run-1", "sess-1", now, now);

        // Deliveries: 1 pending, 1 dead-letter
        jdbc.update("INSERT INTO ma_delivery (delivery_kind, source_scope_id, tenant_id, channel_id,"
                        + " delivery_id, payload_json, transport_state, reception_state, consumption_state,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES ('CHANNEL', 'ch-1', 'tenant-a', 'ch-1', 'del-1', '{}', 'sending',"
                        + " 'NOT_APPLICABLE', 'NOT_APPLICABLE', ?, ?)",
                now, now);
        jdbc.update("INSERT INTO ma_delivery (delivery_kind, source_scope_id, tenant_id, channel_id,"
                        + " delivery_id, payload_json, transport_state, reception_state, consumption_state,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES ('CHANNEL', 'ch-1', 'tenant-a', 'ch-1', 'del-2', '{}', 'rejected',"
                        + " 'NOT_APPLICABLE', 'NOT_APPLICABLE', ?, ?)",
                now, now);

        // Journal head with pack lag of 15 revisions (20 - 5)
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id, writer_generation,"
                        + " journal_revision, committed_sequence, activation_epoch, packed_through_revision,"
                        + " gmt_create, gmt_modified, harness_session_id, head_kind)"
                        + " VALUES ('tenant-a', 'ws-1', 'sess-1', 1, 20, 100, 1, 5, ?, ?, 'h-sess-1', 'MANAGED_SESSION')",
                now, now);

        // Record an audit entry to confirm recentAuditLogs projection
        mvc.perform(operatorPost(BASE + "/harness/h-9:drain")
                        .content("{\"draining\":true,\"reason\":\"check\",\"idempotencyKey\":\"q-audit-1\"}"))
                .andExpect(status().isOk());

        MvcResult result = mvc.perform(operatorGet(BASE + "/queues/summary"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andReturn();
        JsonNode root = json.readTree(result.getResponse().getContentAsString());
        assertThat(root.path("operations").path("pendingTotal").asLong()).isEqualTo(1L);
        assertThat(root.path("operations").path("expiredLeaseTotal").asLong()).isEqualTo(1L);
        assertThat(root.path("operations").path("pendingByKind").path("CLOSE").asLong()).isEqualTo(1L);
        assertThat(root.path("schedules").path("active").asLong()).isEqualTo(1L);
        assertThat(root.path("schedules").path("paused").asLong()).isEqualTo(1L);
        assertThat(root.path("schedules").path("blocked").asLong()).isEqualTo(1L);
        assertThat(root.path("schedules").path("due").asLong()).isEqualTo(1L);
        assertThat(root.path("schedules").path("failedOccurrences24h").asLong()).isEqualTo(1L);
        assertThat(root.path("deliveries").path("pending").asLong()).isEqualTo(1L);
        assertThat(root.path("deliveries").path("deadLetter").asLong()).isEqualTo(1L);
        assertThat(root.path("deliveries").path("deadLetterByKind").path("CHANNEL").asLong()).isEqualTo(1L);
        assertThat(root.path("journal").path("packLagSessions").asLong()).isEqualTo(1L);
        assertThat(root.path("journal").path("maxPackLagRevisions").asLong()).isEqualTo(15L);
        assertThat(root.path("recentAuditLogs")).hasSize(1);
        assertThat(root.path("recentAuditLogs").get(0).path("actionKind").asText()).isEqualTo("HARNESS_DRAIN");
    }

    @Test
    void topTenantsCacheExpiresAfterConfiguredTtl() {
        AtomicReference<Instant> current = new AtomicReference<>(Instant.now());
        Clock mutableClock = new Clock() {
            @Override
            public ZoneOffset getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(java.time.ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return current.get();
            }
        };
        ManagedOpsService service = new ManagedOpsService(
                queryStore, auditStore, mutableClock, Duration.ofSeconds(12));
        insertTurn("tenant-x", "sx", "tx-1", "RUNNING", 0, System.currentTimeMillis());

        var first = service.getTopTenants("turns", 10);
        assertThat(first.cached()).isFalse();
        assertThat(first.items()).hasSize(1);

        // Within 12s TTL -> cache hit even if underlying DB changes
        insertTurn("tenant-y", "sy", "ty-1", "RUNNING", 0, System.currentTimeMillis());
        current.set(current.get().plusSeconds(11));
        var second = service.getTopTenants("turns", 10);
        assertThat(second.cached()).isTrue();
        assertThat(second.items()).hasSize(1);

        // Past 12s TTL -> cache miss reloads both tenants
        current.set(current.get().plusSeconds(2));
        var third = service.getTopTenants("turns", 10);
        assertThat(third.cached()).isFalse();
        assertThat(third.items()).hasSize(2);

        // Also verify direct service drain & throttle return non-null audit ids
        HarnessDrainResult drain = service.drainHarness("h-ttl", true, "r", "k-ttl-1", "op");
        assertThat(drain.auditId()).startsWith("ops_");
        TenantThrottleResult throttle = service.throttleTenant("tenant-x", 1,
                current.get().toEpochMilli() + 60_000L, "r", "k-ttl-2", "op");
        assertThat(throttle.throttled()).isTrue();
    }

    private void insertSession(String tenantId, String sessionId, String harnessInstanceId,
            String harnessOwnerBootId, String status) {
        long now = System.currentTimeMillis();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                        + " harness_instance_id, harness_owner_boot_id, harness_placement_epoch,"
                        + " harness_placement_state)"
                        + " VALUES (?, ?, 'agent-1', ?, ?, ?, ?, ?, 1, 'ACTIVE')",
                tenantId, sessionId, status, now, now, harnessInstanceId, harnessOwnerBootId);
    }

    private void insertTurn(String tenantId, String sessionId, String turnId, String status,
            int retryCount, long now) {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, retry_count, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?, ?)",
                tenantId, sessionId, turnId, "prompt-" + turnId, DIGEST71, status, retryCount, now, now);
    }

    private void insertRuntimeBinding(String bindingId, String tenantId, String workspaceId,
            String provisionerKind, String state, boolean drainRequested, long now) {
        jdbc.update("INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id,"
                        + " workspace_id, workspace_generation, canonical_cwd, capability_digest,"
                        + " isolation_class, provisioner_kind, storage_id, runtime_generation,"
                        + " binding_state, attestation_generation, is_drain_requested,"
                        + " operation_generation, record_version, last_active_at)"
                        + " VALUES (?, ?, ?, ?, ?, ?, '.', ?, 'session', ?, 'st-1', 1, ?, 1, ?, 0, 1, ?)",
                bindingId,
                ("req-" + bindingId).getBytes(StandardCharsets.UTF_8),
                ("scope-" + bindingId).getBytes(StandardCharsets.UTF_8),
                tenantId,
                workspaceId,
                "1".getBytes(StandardCharsets.UTF_8),
                "cap".getBytes(StandardCharsets.UTF_8),
                provisionerKind,
                state,
                drainRequested ? 1 : 0,
                now);
    }

    private void insertExecution(String bindingId, long generation, String callId, String state) {
        jdbc.update("INSERT INTO ma_tool_execution (execution_call_id, idempotency_key, binding_id,"
                        + " runtime_generation, harness_session_id, runtime_session_id, turn_id, tool_call_id,"
                        + " request_digest, reference_json, execution_state, last_sequence, is_cancel_requested,"
                        + " dispatch_generation, record_version)"
                        + " VALUES (?, ?, ?, ?, 'session', 'runtime', ?, 'call', 'digest', '{}', ?, 0, 0, 0, 0)",
                callId, callId, bindingId, generation, "turn".getBytes(StandardCharsets.UTF_8), state);
    }

    private void insertAcpConnection(String tenantId, String connKey, long expiresAt) {
        long now = System.currentTimeMillis();
        String hash = String.format("%-64s", connKey).replace(' ', '0');
        jdbc.update("INSERT INTO ma_acp_connection (connection_hash, tenant_id, actor_id,"
                        + " expires_at, gmt_create, gmt_modified) VALUES (?, ?, 'actor-1', ?, ?, ?)",
                hash, tenantId, expiresAt, now, now);
    }

    private void insertOutputCapture(String tenantId, String sessionId, String pubId, long usedBytes) {
        jdbc.update("INSERT INTO ma_output_capture (scope_ref, tenant_id, workspace_id, session_id,"
                        + " publication_id, execution_call_id, capture_id, binding_json, binding_digest,"
                        + " token_hash, state, capture_bytes, producer_bytes, admission_bytes,"
                        + " capture_used_bytes, retention_state)"
                        + " VALUES (?, ?, 'ws-1', ?, ?, ?, ?, '{}', ?, ?, 'OPEN', 10000, 1000, 1000, ?, 'PINNED')",
                (tenantId + ":" + sessionId).getBytes(StandardCharsets.UTF_8),
                tenantId, sessionId, pubId, "exec-" + pubId, "cap-" + pubId, SHA64, SHA64, usedBytes);
    }

    private void insertOperation(String opRef, String opId, String kind, String state,
            Long claimUntil, long now) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, tenant_id, scope_kind, scope_id, operation_kind,"
                        + " operation_id, target_kind, target_id, actor_id, actor_digest, idempotency_key,"
                        + " idempotency_digest, request_digest, request_json, state, phase,"
                        + " claim_until, gmt_create, gmt_modified)"
                        + " VALUES (?, 'tenant-a', 'SESSION', ?, ?, ?, 'SESSION', ?, 'actor-1', ?, ?, ?, ?, '{}',"
                        + " ?, 'EXEC', ?, ?, ?)",
                opRef.getBytes(StandardCharsets.UTF_8),
                ("scope-" + opId).getBytes(StandardCharsets.UTF_8),
                kind, opId, ("target-" + opId).getBytes(StandardCharsets.UTF_8),
                SHA64, "idem-" + opId, SHA64, DIGEST71, state, claimUntil, now, now);
    }

    private MockHttpServletRequestBuilder operatorGet(String path) {
        return loopback(get(path)).header("Authorization", "Bearer " + TOKEN);
    }

    private MockHttpServletRequestBuilder operatorPost(String path) {
        return loopback(post(path))
                .contentType("application/json")
                .header("Authorization", "Bearer " + TOKEN);
    }

    private static MockHttpServletRequestBuilder loopback(MockHttpServletRequestBuilder builder) {
        return builder.with(req -> {
            req.setLocalAddr("127.0.0.1");
            req.setRemoteAddr("127.0.0.1");
            return req;
        });
    }

    private static MockHttpServletRequestBuilder remote(MockHttpServletRequestBuilder builder) {
        return builder.with(req -> {
            req.setLocalAddr("10.0.0.1");
            req.setRemoteAddr("10.0.0.2");
            return req;
        });
    }

    private static MockHttpServletRequestBuilder cloneLike(MockHttpServletRequestBuilder template) {
        var sample = template.buildRequest(new org.springframework.mock.web.MockServletContext());
        MockHttpServletRequestBuilder copy = "POST".equals(sample.getMethod())
                ? post(sample.getRequestURI())
                : get(sample.getRequestURI());
        if (sample.getContentType() != null) {
            copy.contentType(sample.getContentType());
        }
        byte[] content = sample.getContentAsByteArray();
        if (content != null && content.length > 0) {
            copy.content(content);
        }
        return copy;
    }
}
