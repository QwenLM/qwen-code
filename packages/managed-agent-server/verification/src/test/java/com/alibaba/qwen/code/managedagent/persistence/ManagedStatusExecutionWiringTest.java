package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsAuditPort;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessDrainCommand;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantThrottleCommand;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository;
import com.alibaba.qwen.code.managedagent.session.HarnessWorkPoll;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedStatusService;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.PerformanceQuery;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupModels.UsageQuery;
import com.alibaba.qwen.code.managedagent.session.ManagedUsageRollupService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.TestPropertySource;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * End-to-end execution wiring tests closing F1 (rollup bridge), F2 (harness drain),
 * F3 (tenant throttle enforcement), and F4 (READY runtime state projection).
 */
@SpringBootTest
@TestPropertySource(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-status-wiring;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.runtime-broker.enabled=false",
        "qwen.managed-agent.dispatch.enabled=false",
        "qwen.managed-agent.events.enabled=false",
        "qwen.managed-agent.session-store.enabled=true"
})
class ManagedStatusExecutionWiringTest {
    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private ManagedUsageRollupRepository usageRollupRepository;

    @Autowired
    private ManagedUsageRollupService usageRollupService;

    @Autowired
    private ManagedOpsAuditPort opsAuditPort;

    @Autowired
    private ManagedAgentService managedAgentService;

    @Autowired
    private AgentStateStore agentStateStore;

    @Autowired
    private ManagedStatusService managedStatusService;

    @Autowired(required = false)
    private HarnessWorkPoll harnessWorkPoll;

    @Test
    void modelRollupBridgeProjectsIncrementalDeltasAndPreservesCacheHonesty() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String tenantId = "tenant-wire-" + suffix;
        String wsId = "ws-wire-" + suffix;
        String actorId = "actor-wire-" + suffix;
        String sessionId = "sess-wire-" + suffix;
        long now = Instant.now().toEpochMilli();

        seedWorkspaceAndSession(tenantId, wsId, actorId, sessionId, now);

        String keyA = "a".repeat(64);
        String keyB = "b".repeat(64);
        JsonNode rev1 = objectMapper.readTree("""
                {
                  "version": 1,
                  "snapshotRevision": 1,
                  "observedAt": %d,
                  "rawOutputTokensTotal": 200,
                  "coverage": { "gaps": [] },
                  "sources": {
                    "main": { "requests": { "total": 2, "success": 2, "error": 0, "cancelled": 0, "interrupted": 0 } },
                    "hook": { "requests": { "total": 0, "success": 0, "error": 0, "cancelled": 0, "interrupted": 0 } },
                    "compression": { "requests": { "total": 0, "success": 0, "error": 0, "cancelled": 0, "interrupted": 0 } }
                  },
                  "models": [
                    {
                      "key": "%s",
                      "name": "qwen3-coder-plus",
                      "nameTruncated": false,
                      "metrics": {
                        "requests": { "total": 1, "success": 1, "error": 0, "cancelled": 0, "interrupted": 0 },
                        "tokens": { "prompt": 1000, "candidates": 200, "total": 1200, "cached": 600, "thoughts": 0 },
                        "usageKnown": { "prompt": 1, "candidates": 1, "total": 1, "cached": 1, "thoughts": 0 },
                        "latencyMs": 1200,
                        "timing": { "ttftCount": 1, "totalTtftMs": 400, "generationCount": 1, "totalGenerationMs": 800, "throughputOutputTokens": 200 },
                        "failures": { "http": 0, "transport": 0, "timeout": 0, "other": 0 },
                        "backoffRetries": 0
                      }
                    },
                    {
                      "key": "%s",
                      "name": "unknown-cache-model",
                      "nameTruncated": false,
                      "metrics": {
                        "requests": { "total": 1, "success": 1, "error": 0, "cancelled": 0, "interrupted": 0 },
                        "tokens": { "prompt": 500, "candidates": 100, "total": 600, "cached": 0, "thoughts": 0 },
                        "usageKnown": { "prompt": 1, "candidates": 1, "total": 1, "cached": 0, "thoughts": 0 },
                        "latencyMs": 900,
                        "timing": { "ttftCount": 1, "totalTtftMs": 300, "generationCount": 1, "totalGenerationMs": 600, "throughputOutputTokens": 100 },
                        "failures": { "http": 0, "transport": 0, "timeout": 0, "other": 0 },
                        "backoffRetries": 0
                      }
                    }
                  ],
                  "recent": []
                }
                """.formatted(now, keyA, keyB));

        ManagedModelRollupBridge.projectStatisticsDelta(
                jdbc, usageRollupRepository, tenantId, wsId, sessionId, null, rev1, now);

        JsonNode rev2 = objectMapper.readTree("""
                {
                  "version": 1,
                  "snapshotRevision": 2,
                  "observedAt": %d,
                  "rawOutputTokensTotal": 450,
                  "coverage": { "gaps": [] },
                  "sources": {
                    "main": { "requests": { "total": 4, "success": 3, "error": 1, "cancelled": 0, "interrupted": 0 } },
                    "hook": { "requests": { "total": 0, "success": 0, "error": 0, "cancelled": 0, "interrupted": 0 } },
                    "compression": { "requests": { "total": 0, "success": 0, "error": 0, "cancelled": 0, "interrupted": 0 } }
                  },
                  "models": [
                    {
                      "key": "%s",
                      "name": "qwen3-coder-plus",
                      "nameTruncated": false,
                      "metrics": {
                        "requests": { "total": 3, "success": 2, "error": 1, "cancelled": 0, "interrupted": 0 },
                        "tokens": { "prompt": 2500, "candidates": 450, "total": 2950, "cached": 1600, "thoughts": 0 },
                        "usageKnown": { "prompt": 3, "candidates": 3, "total": 3, "cached": 3, "thoughts": 0 },
                        "latencyMs": 2800,
                        "timing": { "ttftCount": 2, "totalTtftMs": 900, "generationCount": 2, "totalGenerationMs": 1900, "throughputOutputTokens": 450 },
                        "failures": { "http": 1, "transport": 0, "timeout": 0, "other": 0 },
                        "backoffRetries": 2
                      }
                    },
                    {
                      "key": "%s",
                      "name": "unknown-cache-model",
                      "nameTruncated": false,
                      "metrics": {
                        "requests": { "total": 1, "success": 1, "error": 0, "cancelled": 0, "interrupted": 0 },
                        "tokens": { "prompt": 500, "candidates": 100, "total": 600, "cached": 0, "thoughts": 0 },
                        "usageKnown": { "prompt": 1, "candidates": 1, "total": 1, "cached": 0, "thoughts": 0 },
                        "latencyMs": 900,
                        "timing": { "ttftCount": 1, "totalTtftMs": 300, "generationCount": 1, "totalGenerationMs": 600, "throughputOutputTokens": 100 },
                        "failures": { "http": 0, "transport": 0, "timeout": 0, "other": 0 },
                        "backoffRetries": 0
                      }
                    }
                  ],
                  "recent": [
                    {
                      "executionId": "11111111-1111-4111-8111-111111111111",
                      "source": "main",
                      "modelKey": "%s",
                      "at": %d,
                      "outcome": "error",
                      "durationMs": 500,
                      "ttftMs": null,
                      "generationMs": null,
                      "outputTokens": null,
                      "failureKind": "http",
                      "statusCode": 429,
                      "backoffRetryOrdinal": 1
                    }
                  ]
                }
                """.formatted(now + 1000, keyA, keyB, keyA, now + 1000));

        ManagedModelRollupBridge.projectStatisticsDelta(
                jdbc, usageRollupRepository, tenantId, wsId, sessionId, rev1, rev2, now + 1000);

        var usage = usageRollupService.queryUsage(
                new TenantContext(tenantId, actorId),
                new UsageQuery(wsId, "today", null, null, 0, null, null));
        assertThat(usage.totals().requestsTotal()).isEqualTo(4L);
        assertThat(usage.totals().promptTokens()).isEqualTo(3000L);
        assertThat(usage.totals().outputTokens()).isEqualTo(550L);
        assertThat(usage.totals().cachedTokens()).isEqualTo(1600L);
        // Unknown-cache model (500 prompt tokens) is excluded from cache denominator (2500).
        assertThat(usage.totals().cacheKnownPromptTokens()).isEqualTo(2500L);
        assertThat(usage.totals().cacheHitRate()).isEqualTo(1600.0 / 2500.0);
        assertThat(usage.models()).anySatisfy(m -> {
            assertThat(m.modelDisplayName()).isEqualTo("unknown-cache-model");
            assertThat(m.cacheHitUnknown()).isTrue();
            assertThat(m.cacheHitRate()).isNull();
        });
    }

    @Test
    void ownerOnlyWorkspaceSessionUsageIsVisibleOnlyToItsOwner() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String tenantId = "tenant-vis-" + suffix;
        String wsId = "ws-vis-" + suffix;
        String ownerA = "actor-a-" + suffix;
        String ownerB = "actor-b-" + suffix;
        String sharedSession = "sess-shared-" + suffix;
        String privateSession = "sess-private-" + suffix;
        long now = Instant.now().toEpochMilli();
        seedWorkspaceAndSession(tenantId, wsId, ownerA, sharedSession, now);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'OWNER')", tenantId, wsId, ownerB);
        seedOwnerOnlySession(tenantId, wsId, ownerA, privateSession, now);

        String modelKey = "e".repeat(64);
        ManagedModelRollupBridge.projectStatisticsDelta(
                jdbc, usageRollupRepository, tenantId, wsId, sharedSession, null,
                modelStats(modelKey, now, 1, 100, 20), now);
        ManagedModelRollupBridge.projectStatisticsDelta(
                jdbc, usageRollupRepository, tenantId, wsId, privateSession, null,
                modelStats(modelKey, now, 2, 200, 40), now);

        var ownerUsage = usageRollupService.queryUsage(
                new TenantContext(tenantId, ownerA),
                new UsageQuery(wsId, "today", null, null, 0, null, null, 1));
        assertThat(ownerUsage.totals().requestsTotal()).isEqualTo(3L);
        assertThat(ownerUsage.totals().promptTokens()).isEqualTo(300L);
        assertThat(ownerUsage.heatmap()).isNotEmpty();
        assertThat(ownerUsage.heatmap().stream().mapToLong(p -> p.promptTokens()).sum())
                .isEqualTo(300L);

        var otherUsage = usageRollupService.queryUsage(
                new TenantContext(tenantId, ownerB),
                new UsageQuery(wsId, "today", null, null, 0, null, null, 1));
        assertThat(otherUsage.totals().requestsTotal()).isEqualTo(1L);
        assertThat(otherUsage.totals().promptTokens()).isEqualTo(100L);
        assertThat(otherUsage.heatmap().stream().mapToLong(p -> p.promptTokens()).sum())
                .isEqualTo(100L);

        var otherPerf = usageRollupService.queryPerformance(
                new TenantContext(tenantId, ownerB),
                new PerformanceQuery(wsId, "today", null, null, 0, null, null));
        assertThat(otherPerf.summary().requestsTotal()).isEqualTo(1L);
    }

    private JsonNode modelStats(
            String key, long now, long requests, long promptTokens, long outputTokens)
            throws Exception {
        return objectMapper.readTree("""
                {
                  "version": 1,
                  "snapshotRevision": 1,
                  "observedAt": %d,
                  "rawOutputTokensTotal": %d,
                  "coverage": { "gaps": [] },
                  "sources": {
                    "main": { "requests": { "total": %d, "success": %d, "error": 0, "cancelled": 0, "interrupted": 0 } },
                    "hook": { "requests": { "total": 0, "success": 0, "error": 0, "cancelled": 0, "interrupted": 0 } },
                    "compression": { "requests": { "total": 0, "success": 0, "error": 0, "cancelled": 0, "interrupted": 0 } }
                  },
                  "models": [
                    {
                      "key": "%s",
                      "name": "qwen3-coder-plus",
                      "nameTruncated": false,
                      "metrics": {
                        "requests": { "total": %d, "success": %d, "error": 0, "cancelled": 0, "interrupted": 0 },
                        "tokens": { "prompt": %d, "candidates": %d, "total": %d, "cached": 0, "thoughts": 0 },
                        "usageKnown": { "prompt": %d, "candidates": %d, "total": %d, "cached": 0, "thoughts": 0 },
                        "latencyMs": 0,
                        "timing": { "ttftCount": 0, "totalTtftMs": 0, "generationCount": 0, "totalGenerationMs": 0, "throughputOutputTokens": 0 },
                        "failures": { "http": 0, "transport": 0, "timeout": 0, "other": 0 },
                        "backoffRetries": 0
                      }
                    }
                  ],
                  "recent": []
                }
                """.formatted(now, outputTokens, requests, requests,
                key, requests, requests,
                promptTokens, outputTokens, promptTokens + outputTokens,
                requests, requests, requests));
    }

    private void seedOwnerOnlySession(
            String tenantId, String wsId, String actorId, String sessionId, long now) {
        String storageId = "st-" + wsId;
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status,"
                        + " harness_boot_id, gmt_create, gmt_modified, workspace_id,"
                        + " workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, creator_actor_key, owner_actor_key,"
                        + " owner_only, session_kind)"
                        + " VALUES (?, ?, 'qwen-code', 'Private Wire Session', 'ACTIVE', 'boot-wire', ?, ?, ?,"
                        + " 1, ?, '.', ?, 1, ?, ?, ?, ?, 1, 'PUBLIC')",
                tenantId, sessionId, now, now, wsId, storageId,
                JdbcManagedWorkspaceRegistry.descriptorRef("cfg", "pol")
                        .getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "cfg".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "pol".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                actorId, actorId);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, replay_floor_sequence, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, ?)",
                tenantId, sessionId, now);
    }

    @Test
    void harnessDrainAndTenantThrottleAreEnforcedInControlPlane() {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String instanceId = "harness-drain-" + suffix;
        assertThat(opsAuditPort.isHarnessDraining(instanceId)).isFalse();
        assertThat(harnessWorkPoll).isNotNull();

        opsAuditPort.recordHarnessDrain(new HarnessDrainCommand(
                instanceId, true, "drain maintenance", "idem-d1-" + suffix,
                "sre-test", "sha256:" + "1".repeat(64)));
        assertThat(opsAuditPort.isHarnessDraining(instanceId)).isTrue();

        opsAuditPort.recordHarnessDrain(new HarnessDrainCommand(
                instanceId, false, "resume service", "idem-d2-" + suffix,
                "sre-test", "sha256:" + "2".repeat(64)));
        assertThat(opsAuditPort.isHarnessDraining(instanceId)).isFalse();

        String tenantId = "tenant-thr-" + suffix;
        String wsId = "ws-thr-" + suffix;
        String actorId = "actor-thr-" + suffix;
        String sessionId = "sess-thr-" + suffix;
        long now = Instant.now().toEpochMilli();
        seedWorkspaceAndSession(tenantId, wsId, actorId, sessionId, now);

        // Insert 1 active Turn so cap=1 is saturated.
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, '[]', ?, 'RUNNING', ?, ?)",
                tenantId, sessionId, "turn-active-" + suffix, "prompt-" + suffix,
                "sha256:" + "a".repeat(64), now, now);

        opsAuditPort.recordTenantThrottle(new TenantThrottleCommand(
                tenantId, 1, now + 600_000L, "burst protection", "idem-t1-" + suffix,
                "sre-test", "sha256:" + "3".repeat(64)));

        // Summary reflects effective throttled limit=1.
        var summary = managedStatusService.summary(new TenantContext(tenantId, actorId), wsId);
        assertThat(summary.quota().concurrentTurns().limit()).isEqualTo(1L);
        assertThat(summary.quota().concurrentTurns().state()).isEqualTo("exhausted");

        // Fresh submitTurn on an active session in the throttled tenant must be rejected with 429 tenant_throttled.
        String submitSessionId = "sess-submit-" + suffix;
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status,"
                        + " harness_boot_id, gmt_create, gmt_modified, creator_actor_key,"
                        + " owner_actor_key, owner_only, session_kind)"
                        + " VALUES (?, ?, 'qwen-code', 'Throttle Target', 'ACTIVE', 'boot-wire', ?, ?, ?, ?, 0, 'PUBLIC')",
                tenantId, submitSessionId, now, now, actorId, actorId);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, replay_floor_sequence, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, ?)",
                tenantId, submitSessionId, now);
        assertThatThrownBy(() -> managedAgentService.submitTurn(
                tenantId, actorId, "idem-submit-" + suffix, submitSessionId,
                List.of(new InputBlock("text", "hello under throttle"))))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(ex -> {
                    ManagedAgentException mae = (ManagedAgentException) ex;
                    assertThat(mae.getStatus()).isEqualTo(429);
                    assertThat(mae.getCode()).isEqualTo("tenant_throttled");
                });

        // Lift throttle and confirm quota cap restores.
        opsAuditPort.recordTenantThrottle(new TenantThrottleCommand(
                tenantId, null, null, "lift throttle", "idem-t2-" + suffix,
                "sre-test", "sha256:" + "4".repeat(64)));
        var lifted = managedStatusService.summary(new TenantContext(tenantId, actorId), wsId);
        assertThat(lifted.quota().concurrentTurns().limit()).isGreaterThan(1L);
    }

    @Test
    void concurrentSubmitTurnsNeverExceedActiveTenantThrottleCap() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String tenantId = "tenant-conc-" + suffix;
        String actorId = "actor-conc-" + suffix;
        long now = Instant.now().toEpochMilli();
        int cap = 2;
        int workers = 6;

        List<String> sessions = new ArrayList<>();
        for (int i = 0; i < workers; i++) {
            String sid = "sess-conc-" + i + "-" + suffix;
            sessions.add(sid);
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status,"
                            + " harness_boot_id, gmt_create, gmt_modified, creator_actor_key,"
                            + " owner_actor_key, owner_only, session_kind)"
                            + " VALUES (?, ?, 'qwen-code', 'Concurrent Target', 'ACTIVE', 'boot-wire', ?, ?, ?, ?, 0, 'PUBLIC')",
                    tenantId, sid, now, now, actorId, actorId);
            jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                            + " last_sequence, replay_floor_sequence, gmt_modified)"
                            + " VALUES (?, ?, 'SESSION', '', 0, 0, ?)",
                    tenantId, sid, now);
        }

        opsAuditPort.recordTenantThrottle(new TenantThrottleCommand(
                tenantId, cap, now + 600_000L, "concurrent cap test", "idem-conc-thr-" + suffix,
                "sre-test", "sha256:" + "9".repeat(64)));

        CountDownLatch ready = new CountDownLatch(workers);
        CountDownLatch go = new CountDownLatch(1);
        AtomicInteger admitted = new AtomicInteger();
        AtomicInteger throttled = new AtomicInteger();
        List<String> admittedKeys = java.util.Collections.synchronizedList(new ArrayList<>());
        List<String> admittedSessions = java.util.Collections.synchronizedList(new ArrayList<>());
        ExecutorService pool = Executors.newFixedThreadPool(workers);
        try {
            List<Future<?>> futures = new ArrayList<>();
            for (int i = 0; i < workers; i++) {
                final int idx = i;
                final String sid = sessions.get(i);
                final String key = "idem-conc-turn-" + idx + "-" + suffix;
                final String digest = "sha256:" + String.format("%064d", idx + 1);
                futures.add(pool.submit(() -> {
                    ready.countDown();
                    try {
                        assertThat(go.await(5, TimeUnit.SECONDS)).isTrue();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        throw new RuntimeException(interrupted);
                    }
                    try {
                        agentStateStore.insertTurnCommand(
                                tenantId, "SUBMIT_TURN", key, digest, sid,
                                List.of(Map.of("type", "text", "text", "msg-" + idx)),
                                digest, actorId);
                        admitted.incrementAndGet();
                        admittedKeys.add(key);
                        admittedSessions.add(sid);
                    } catch (ManagedAgentException ex) {
                        assertThat(ex.getStatus()).isEqualTo(429);
                        assertThat(ex.getCode()).isEqualTo("tenant_throttled");
                        throttled.incrementAndGet();
                    }
                }));
            }
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            go.countDown();
            for (Future<?> f : futures) {
                f.get(15, TimeUnit.SECONDS);
            }
        } finally {
            pool.shutdownNow();
        }

        assertThat(admitted.get()).isEqualTo(cap);
        assertThat(throttled.get()).isEqualTo(workers - cap);
        assertThat(opsAuditPort.countActiveTurnsForTenant(tenantId)).isEqualTo(cap);

        // Idempotent replay of an already-admitted key still succeeds while tenant is saturated.
        String replayKey = admittedKeys.getFirst();
        String replaySession = admittedSessions.getFirst();
        int idx = Integer.parseInt(replayKey.split("-")[3]);
        String replayDigest = "sha256:" + String.format("%064d", idx + 1);
        var replayed = agentStateStore.insertTurnCommand(
                tenantId, "SUBMIT_TURN", replayKey, replayDigest, replaySession,
                List.of(Map.of("type", "text", "text", "msg-" + idx)),
                replayDigest, actorId);
        assertThat(replayed.replayed()).isTrue();
        assertThat(opsAuditPort.countActiveTurnsForTenant(tenantId)).isEqualTo(cap);
    }

    @Test
    void sessionCreationWithInitialInputEnforcesTenantThrottleAndPreservesReplayAndEmptyCreate() {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String tenantId = "tenant-sess-thr-" + suffix;
        String actorId = "actor-sess-thr-" + suffix;
        String wsId = "ws-sess-thr-" + suffix;
        long now = Instant.now().toEpochMilli();
        seedWorkspaceAndSession(tenantId, wsId, actorId, "seed-sess-" + suffix, now);

        String firstKey = "idem-sess-first-" + suffix;
        String firstDigest = "sha256:" + "a".repeat(64);
        String inputDigest = "sha256:" + "b".repeat(64);
        var first = agentStateStore.insertSessionCommand(
                tenantId, actorId, "CREATE_SESSION", firstKey, firstDigest,
                "qwen-code", null, "Throttle Seed Session",
                List.of(Map.of("type", "text", "text", "hello")), inputDigest);
        assertThat(first.turnId()).isNotNull();

        opsAuditPort.recordTenantThrottle(new TenantThrottleCommand(
                tenantId, 0, now + 600_000L, "zero cap", "idem-sess-thr-" + suffix,
                "sre-test", "sha256:" + "c".repeat(64)));

        var replayed = agentStateStore.insertSessionCommand(
                tenantId, actorId, "CREATE_SESSION", firstKey, firstDigest,
                "qwen-code", null, "Throttle Seed Session",
                List.of(Map.of("type", "text", "text", "hello")), inputDigest);
        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.turnId()).isEqualTo(first.turnId());

        assertThatThrownBy(() -> agentStateStore.insertSessionCommand(
                tenantId, actorId, "CREATE_SESSION", "idem-sess-blocked-" + suffix,
                "sha256:" + "d".repeat(64), "qwen-code", null, "Blocked Create Session",
                List.of(Map.of("type", "text", "text", "blocked")), "sha256:" + "e".repeat(64)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(429);
                    assertThat(ex.getCode()).isEqualTo("tenant_throttled");
                });
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND title = 'Blocked Create Session'",
                Integer.class, tenantId)).isZero();

        var empty = agentStateStore.insertSessionCommand(
                tenantId, actorId, "CREATE_SESSION", "idem-sess-empty-" + suffix,
                "sha256:" + "f".repeat(64), "qwen-code", null, "Allowed Empty Session",
                List.of(), "sha256:" + "0".repeat(64));
        assertThat(empty.turnId()).isNull();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND title = 'Allowed Empty Session'",
                Integer.class, tenantId)).isEqualTo(1);
    }

    @Test
    void recoveryBlockedTurnOccupiesQuotaAndTenantThrottleConsistently() {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String tenantId = "tenant-rec-" + suffix;
        String wsId = "ws-rec-" + suffix;
        String actorId = "actor-rec-" + suffix;
        String sessionId = "sess-rec-" + suffix;
        long now = Instant.now().toEpochMilli();
        seedWorkspaceAndSession(tenantId, wsId, actorId, sessionId, now);
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, '[]', ?, 'RECOVERY_BLOCKED', ?, ?)",
                tenantId, sessionId, "turn-rec-" + suffix, "prompt-rec-" + suffix,
                "sha256:" + "a".repeat(64), now, now);

        opsAuditPort.recordTenantThrottle(new TenantThrottleCommand(
                tenantId, 1, now + 600_000L, "recovery occupancy", "idem-rec-" + suffix,
                "sre-test", "sha256:" + "5".repeat(64)));

        var summary = managedStatusService.summary(new TenantContext(tenantId, actorId), wsId);
        assertThat(summary.quota().concurrentTurns().used()).isEqualTo(1L);
        assertThat(summary.quota().concurrentTurns().limit()).isEqualTo(1L);
        assertThat(summary.quota().concurrentTurns().state()).isEqualTo("exhausted");
        assertThat(opsAuditPort.countActiveTurnsForTenant(tenantId)).isEqualTo(1);
    }

    @Test
    void resourceStorageQuotaCountsLiveResourcesThroughOwningSession() {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String tenantId = "tenant-res-" + suffix;
        String wsId = "ws-res-" + suffix;
        String actorId = "actor-res-" + suffix;
        String sessionId = "sess-res-" + suffix;
        String hiddenSessionId = "sess-hidden-" + suffix;
        long now = Instant.now().toEpochMilli();
        seedWorkspaceAndSession(tenantId, wsId, actorId, sessionId, now);
        String storageId = "st-" + wsId;
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status,"
                        + " harness_boot_id, gmt_create, gmt_modified, workspace_id,"
                        + " workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, creator_actor_key, owner_actor_key,"
                        + " owner_only, session_kind)"
                        + " VALUES (?, ?, 'qwen-code', 'Hidden Session', 'ACTIVE', 'boot-wire', ?, ?, ?,"
                        + " 1, ?, '.', ?, 1, ?, ?, ?, ?, 1, 'PUBLIC')",
                tenantId, hiddenSessionId, now, now, wsId, storageId,
                JdbcManagedWorkspaceRegistry.descriptorRef("cfg", "pol")
                        .getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "cfg".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "pol".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                actorId, "other-owner");
        insertResource(tenantId, wsId, sessionId, "res-ref-" + suffix, 100L, "REFERENCED", now);
        insertResource(tenantId, null, sessionId, "res-null-ws-" + suffix, 700L, "PUBLISHED", now);
        insertResource(tenantId, wsId, sessionId, "res-alloc-" + suffix, 300L, "ALLOCATED", now);
        insertResource(tenantId, wsId, sessionId, "res-collected-" + suffix, 500L, "COLLECTED", now);
        insertResource(tenantId, wsId, hiddenSessionId, "res-hidden-" + suffix, 900L, "REFERENCED", now);

        var summary = managedStatusService.summary(new TenantContext(tenantId, actorId), wsId);
        assertThat(summary.quota().storageBytes().used()).isEqualTo(1100L);
    }

    @Test
    void automationSummaryReportsServerBlockedAndLiveGatedEnabled() {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String tenantId = "tenant-auto-" + suffix;
        String wsId = "ws-auto-" + suffix;
        String actorId = "actor-auto-" + suffix;
        String sessionId = "sess-auto-" + suffix;
        long now = Instant.now().toEpochMilli();
        seedWorkspaceAndSession(tenantId, wsId, actorId, sessionId, now);
        String blockedId = "sched-blocked-" + suffix;
        String retiredId = "sched-retired-" + suffix;
        insertSchedule(tenantId, wsId, actorId, sessionId, blockedId, "live", true, "gate failed", now);
        insertSchedule(tenantId, wsId, actorId, sessionId, retiredId, "retired", true, "gate failed", now);

        var summary = managedStatusService.summary(new TenantContext(tenantId, actorId), wsId);
        var blocked = summary.automations().stream()
                .filter(a -> a.scheduleId().equals(blockedId)).findFirst().orElseThrow();
        var retired = summary.automations().stream()
                .filter(a -> a.scheduleId().equals(retiredId)).findFirst().orElseThrow();
        assertThat(blocked.state()).isEqualTo("live");
        assertThat(blocked.enabled()).isTrue();
        assertThat(blocked.blocked()).isTrue();
        assertThat(retired.state()).isEqualTo("retired");
        assertThat(retired.enabled()).isFalse();
        assertThat(retired.blocked()).isFalse();
    }

    private void insertResource(String tenantId, String workspaceId, String sessionId,
            String resourceId, long byteLength, String state, long now) {
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id,"
                        + " kind, schema_version, byte_length, sha256, storage_kind, state, gmt_create)"
                        + " VALUES (?, ?, ?, ?, 'artifact/1', 1, ?, ?, 'MYSQL_INLINE', ?, ?)",
                tenantId, workspaceId, sessionId, resourceId, byteLength,
                "a".repeat(64), state, now);
    }

    private void insertSchedule(String tenantId, String wsId, String actorId, String sessionId,
            String scheduleId, String state, boolean enabled, String blockedReason, long now) {
        jdbc.update("INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id,"
                        + " actor_id, record_revision, definition_revision, definition_digest,"
                        + " goal, cron, timezone, session_mode, overlap, catch_up, is_enabled,"
                        + " state, blocked_reason, armed_at, fence, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, 1, 1, ?, 'goal', '0 * * * *', 'UTC',"
                        + " 'PERSISTENT', 'SKIP', 'NONE', ?, ?, ?, ?, 0, ?, ?)",
                tenantId, scheduleId, sessionId, wsId, actorId, "b".repeat(64),
                enabled ? 1 : 0, state, blockedReason, now, now, now);
    }

    private void seedWorkspaceAndSession(
            String tenantId, String wsId, String actorId, String sessionId, long now) {
        String storageId = "st-" + wsId;
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, registration_state,"
                        + " storage_kind, physical_id, registration_revision, registration_json,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'REGISTERED', 'LOCAL', ?, 1, '{}', ?, ?)",
                tenantId, storageId, "phys-" + storageId, now, now);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state,"
                        + " workspace_kind, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE', 'ROOT', ?, ?)",
                tenantId, wsId, storageId, "WS " + wsId,
                "cfg".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "pol".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                now, now);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OWNER')",
                tenantId, wsId, actorId);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status,"
                        + " harness_boot_id, gmt_create, gmt_modified, workspace_id,"
                        + " workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, creator_actor_key, owner_actor_key,"
                        + " owner_only, session_kind)"
                        + " VALUES (?, ?, 'qwen-code', 'Wire Test Session', 'ACTIVE', 'boot-wire', ?, ?, ?,"
                        + " 1, ?, '.', ?, 1, ?, ?, ?, ?, 0, 'PUBLIC')",
                tenantId, sessionId, now, now, wsId, storageId,
                JdbcManagedWorkspaceRegistry.descriptorRef("cfg", "pol")
                        .getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "cfg".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "pol".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                actorId, actorId);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, replay_floor_sequence, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, ?)",
                tenantId, sessionId, now);
    }
}
