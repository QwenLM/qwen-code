package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SessionImportConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsAuditPort;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.Phase;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartSessionSpec;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionImportStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore.DefinitionRevision;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.SessionImportStore;
import com.alibaba.qwen.code.managedagent.session.SessionImportServiceTest.InMemoryMultipartObjectStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class SessionImportCoordinatorAndGcTest {
    private static final String TENANT = "tenant-coord";
    private static final String ACTOR = "actor-coord";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final List<String> BASE_FEATURES = List.of(
            "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
            "holder-channel/1", "event-ingest/1", "first-placement/1");
    private static final List<String> IMPORT_FEATURES = List.of(
            "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
            "holder-channel/1", "event-ingest/1", "first-placement/1",
            SessionImportWorkSource.FEATURE);
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final JsonNode CAPABILITIES = JSON.createObjectNode().put("v", 1);

    private JdbcTemplate jdbc;
    private JdbcSessionImportStore store;
    private InMemoryMultipartObjectStore objects;
    private ManagedAgentProperties properties;
    private WriterCredentialPolicy credentials;
    private SessionImportStagingGc stagingGc;
    private SessionImportCoordinator coordinator;
    private HarnessConnector harness;
    private HarnessWorkPoll workPoll;

    @BeforeEach
    void setUp() throws Exception {
        var ds = new SingleConnectionDataSource(
                "jdbc:h2:mem:session-import-coord-" + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "", true);
        ManagedSchema.initialize(ds);
        jdbc = new JdbcTemplate(ds);
        var txManager = new DataSourceTransactionManager(ds);

        properties = new ManagedAgentProperties();
        properties.getHarness().setToken("harness-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        properties.getSessionStore().setWorkspaceId("default-ws");
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        properties.getSessionImport().setEnabled(true);
        properties.getSessionImport().setLeaseDuration(Duration.ofSeconds(60));
        properties.getSessionImport().setRetryDelay(Duration.ZERO);
        properties.getSessionImport().setMaxAttempts(3);

        objects = new InMemoryMultipartObjectStore();
        store = new JdbcSessionImportStore(jdbc, txManager, JSON, objects, properties);
        credentials = new WriterCredentialPolicy(properties);
        stagingGc = new SessionImportStagingGc(store, providerOf(objects), properties, JSON);
        coordinator = new SessionImportCoordinator(
                store, providerOf(objects), providerOf(null), providerOf(null), credentials, properties,
                JSON, providerOf(stagingGc), Clock.systemUTC());

        var placements = mock(HarnessPlacementStore.class);
        var requests = mock(HarnessRequestStore.class);
        var boots = mock(HarnessBootLeaseStore.class);
        harness = mock(HarnessConnector.class);
        when(harness.acceptsWorkPullClaims("pod-1", "boot-1")).thenReturn(true);
        when(harness.acceptsWorkPullReoffers("pod-1", "boot-1")).thenReturn(true);

        workPoll = new HarnessWorkPoll(placements, requests, boots, harness, properties);
        workPoll.useSessionImports(coordinator);
    }

    @AfterEach
    void tearDown() {
        workPoll.shutdown();
    }

    @Test
    void dispatchesOnlyToCapableNonDrainingPollersAndHandlesReplies() throws Exception {
        String importId = "imp_coord_001";
        String sessionId = UUID.randomUUID().toString();
        String stagingKey = "session-imports/" + TENANT + "/" + importId + "/file.jsonl";
        byte[] content = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(stagingKey, content);
        seedQueuedImport(importId, sessionId, "ws-1", stagingKey, content.length, null);

        // Invalid freeImportSlots rejected at poll authentication.
        assertThatThrownBy(() -> workPoll.poll("harness-token", new HarnessWorkPoll.Poll(
                "pod-1", "boot-1", DIGEST, IMPORT_FEATURES, 0, 0, CAPABILITIES, 0, null, null, null, -1)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code").isEqualTo("harness_work_poller_refused");

        // Poller without hosted-session-import/1 feature receives nothing.
        var noFeatureReply = workPoll.poll("harness-token", new HarnessWorkPoll.Poll(
                "pod-1", "boot-1", DIGEST, BASE_FEATURES, 0, 0, CAPABILITIES, 0, null, null, null, 2))
                .get(5, TimeUnit.SECONDS);
        assertThat(noFeatureReply.requests()).isEmpty();

        // Draining poller receives nothing.
        ManagedOpsAuditPort audit = mock(ManagedOpsAuditPort.class);
        when(audit.isHarnessDraining("pod-1")).thenReturn(true);
        workPoll.configureOpsAuditPort(audit);
        var drainingReply = workPoll.poll("harness-token", new HarnessWorkPoll.Poll(
                "pod-1", "boot-1", DIGEST, IMPORT_FEATURES, 0, 0, CAPABILITIES, 0, null, null, null, 2))
                .get(5, TimeUnit.SECONDS);
        assertThat(drainingReply.requests()).isEmpty();

        // Healthy capable poller receives POST /internal/hosted-session-imports/start.
        when(audit.isHarnessDraining("pod-1")).thenReturn(false);
        var reply = workPoll.poll("harness-token", new HarnessWorkPoll.Poll(
                "pod-1", "boot-1", DIGEST, IMPORT_FEATURES, 0, 0, CAPABILITIES, 0, null, null, null, 2))
                .get(5, TimeUnit.SECONDS);
        assertThat(reply.requests()).hasSize(1);
        HarnessWorkPoll.RequestItem item = reply.requests().getFirst();
        assertThat(item.sessionId()).isNull();
        assertThat(item.method()).isEqualTo("POST");
        assertThat(item.path()).isEqualTo(SessionImportWorkSource.START_PATH);
        assertThat(item.requestId()).isEqualTo("impdisp_" + importId + "_1");

        JsonNode body = JSON.readTree(item.body());
        assertThat(body.path("importId").asText()).isEqualTo(importId);
        assertThat(body.path("tenantId").asText()).isEqualTo(TENANT);
        assertThat(body.path("workspaceId").asText()).isEqualTo("ws-1");
        assertThat(body.path("sessionId").asText()).isEqualTo(sessionId);
        assertThat(body.path("claimGeneration").asLong()).isEqualTo(1L);
        assertThat(body.path("importToken").asText()).isEqualTo(credentials.sessionImportToken(TENANT, importId, 1L));
        assertThat(body.path("store").path("writerId").asText()).isEqualTo("boot-1");
        assertThat(body.path("store").path("writerToken").asText())
                .isEqualTo(credentials.issue(TENANT, "ws-1", sessionId));
        assertThat(body.path("lifecycleAuthority").path("operationId").asText()).isEqualTo(importId);
        assertThat(body.path("lifecycleAuthority").path("claimGeneration").asLong()).isEqualTo(1L);
        assertThat(body.path("source").path("url").asText()).contains(stagingKey);
        assertThat(body.path("source").path("internalSourcePath").asText())
                .isEqualTo("/internal/managed-session-store/v1/session-imports/" + importId + "/source");
        assertThat(body.path("source").path("byteLength").asLong()).isEqualTo(content.length);

        // Parked poller advertising freeImportSlots=0 is refreshed immediately when 202 reply lands.
        CompletableFuture<HarnessWorkPoll.Reply> parked = workPoll.poll("harness-token", new HarnessWorkPoll.Poll(
                "pod-1", "boot-1", DIGEST, IMPORT_FEATURES, 0, 10_000, CAPABILITIES, 0, null, null, null, 0));
        workPoll.reply("harness-token", item.requestId(),
                new HarnessWorkPoll.RequestReply(TENANT, "pod-1", "boot-1", 202, Map.of(), new byte[0]));
        assertThat(parked.get(3, TimeUnit.SECONDS).requests()).isEmpty();
        assertThat(store.findById(TENANT, importId).orElseThrow().state()).isEqualTo("RUNNING");

        // A 503 rejection releases the claim back to PENDING immediately for re-claim.
        String import2 = "imp_coord_002";
        String session2 = UUID.randomUUID().toString();
        String key2 = "session-imports/" + TENANT + "/" + import2 + "/file.jsonl";
        objects.putIfAbsent(key2, content);
        seedQueuedImport(import2, session2, null, key2, content.length, null);

        var reply2 = workPoll.poll("harness-token", new HarnessWorkPoll.Poll(
                "pod-1", "boot-1", DIGEST, IMPORT_FEATURES, 0, 0, CAPABILITIES, 0, null, null, null, 1))
                .get(5, TimeUnit.SECONDS);
        assertThat(reply2.requests()).hasSize(1);
        JsonNode body2 = JSON.readTree(reply2.requests().getFirst().body());
        // Unbound session falls back to session-store.workspace-id.
        assertThat(body2.path("workspaceId").asText()).isEqualTo("default-ws");

        workPoll.reply("harness-token", reply2.requests().getFirst().requestId(),
                new HarnessWorkPoll.RequestReply(TENANT, "pod-1", "boot-1", 503, Map.of(), new byte[0]));
        ImportRecord released = store.findById(TENANT, import2).orElseThrow();
        assertThat(released.state()).isEqualTo("PENDING");
        assertThat(released.claimOwner()).isNull();
        assertThat(store.hasDueImports()).isTrue();
    }

    @Test
    void stagingGcExpiresAbandonedUploadsAbortsMultipartAndRetriesOnTransientStorageFailure() throws Exception {
        String keyExpired = "session-imports/" + TENANT + "/imp_gc_exp/file.jsonl";
        String uploadId = objects.initiateMultipartUpload(keyExpired);
        objects.putIfAbsent(keyExpired, "partial".getBytes(StandardCharsets.UTF_8));
        String reqJson = JSON.writeValueAsString(Map.of(
                "stagingKey", keyExpired,
                "uploadMode", "multipart",
                "multipartUploadId", uploadId));
        store.initiate(new InitiateCommand(
                "imp_gc_exp", TENANT, ACTOR, null, "idem-gc-1", "sha256:gc1", reqJson, 1L, 4));

        // Seed an active QUEUED import whose staging blob must survive every GC sweep.
        String keyActive = "session-imports/" + TENANT + "/imp_gc_active/file.jsonl";
        byte[] activeContent = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(keyActive, activeContent);
        seedQueuedImport("imp_gc_active", UUID.randomUUID().toString(), "ws-1", keyActive, activeContent.length, null);

        AtomicBoolean failDelete = new AtomicBoolean(true);
        ToolPublicationObjectStore flakyObjects = new ToolPublicationObjectStore() {
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                objects.putIfAbsent(key, bytes);
            }

            @Override
            public void abortMultipartUpload(String key, String id) {
                objects.abortMultipartUpload(key, id);
            }

            @Override
            public void deleteIfPresent(String key) {
                if (failDelete.get()) {
                    throw new ToolPublicationStorageException(
                            ToolPublicationStorageException.Reason.FAILURE, new IllegalStateException("transient"));
                }
                objects.deleteIfPresent(key);
            }

            @Override
            public InputStream open(String key) {
                return objects.open(key);
            }

            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                return objects.openRange(key, offset, length, guard);
            }

            @Override
            public void validateConfiguration() {
            }
        };
        var flakyGc = new SessionImportStagingGc(store, providerOf(flakyObjects), properties, JSON);

        // First sweep expires the operation, attempts cleanup, fails on delete -> stays candidate.
        assertThat(flakyGc.sweep()).isZero();
        assertThat(store.findById(TENANT, "imp_gc_exp").orElseThrow().state()).isEqualTo("EXPIRED");
        assertThat(store.findStagingCleanupCandidates(10)).hasSize(1);

        // Second sweep succeeds -> aborts multipart, deletes expired staging key, keeps active import intact.
        failDelete.set(false);
        assertThat(flakyGc.sweep()).isEqualTo(1);
        assertThat(store.findStagingCleanupCandidates(10)).isEmpty();
        assertThat(objects.abortedUploads.get()).isGreaterThanOrEqualTo(1);
        assertThat(objects.uploads).doesNotContainKey(keyExpired + "#" + uploadId);
        assertThat(objects.blobs).doesNotContainKey(keyExpired);
        assertThat(objects.blobs).containsKey(keyActive);
        assertThat(store.findById(TENANT, "imp_gc_active").orElseThrow().state()).isEqualTo("PENDING");
    }

    @Test
    void leaseExpiryReclaimsIncrementingGenerationExhaustsMaxAttemptsAndRetiresImportingSession() throws Exception {
        String importId = "imp_recover_001";
        String sessionId = UUID.randomUUID().toString();
        String stagingKey = "session-imports/" + TENANT + "/" + importId + "/recover.jsonl";
        byte[] content = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(stagingKey, content);
        seedQueuedImport(importId, sessionId, "ws-1", stagingKey, content.length, null);

        // Attempt 1 claim.
        var claim1 = coordinator.claimForPoll("pod-1", "boot-1", 1);
        assertThat(claim1).hasSize(1);
        assertThat(claim1.getFirst().requestId()).isEqualTo("impdisp_" + importId + "_1");
        JsonNode body1 = JSON.readTree(claim1.getFirst().body());
        long gen1 = body1.path("claimGeneration").asLong();
        String gen1Bearer = "Bearer " + body1.path("importToken").asText();
        assertThat(gen1).isEqualTo(1L);
        assertThat(store.hasDueImports()).isFalse();

        // Worker crashes after 202: lease expires -> due again -> re-claim yields gen=2 and a new requestId.
        jdbc.update("UPDATE ma_operation SET claim_until = 1 WHERE tenant_id = ? AND operation_id = ?",
                TENANT, importId);
        assertThat(store.hasDueImports()).isTrue();
        var claim2 = coordinator.claimForPoll("pod-2", "boot-2", 1);
        assertThat(claim2).hasSize(1);
        assertThat(claim2.getFirst().requestId()).isEqualTo("impdisp_" + importId + "_2");
        assertThat(JSON.readTree(claim2.getFirst().body()).path("claimGeneration").asLong()).isEqualTo(2L);

        // Superseded gen-1 token is fenced with 409 import_claim_superseded.
        assertThatThrownBy(() -> coordinator.heartbeat(TENANT, importId, gen1, "ws-1", gen1Bearer,
                new HeartbeatCommand(Phase.INDEXING, 1L, content.length, 0, 1, 0)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("import_claim_superseded");
                });

        // Expire gen-2 lease -> re-claim yields attempt 3 (gen=3).
        jdbc.update("UPDATE ma_operation SET claim_until = 1 WHERE tenant_id = ? AND operation_id = ?",
                TENANT, importId);
        var claim3 = coordinator.claimForPoll("pod-3", "boot-3", 1);
        assertThat(claim3).hasSize(1);
        assertThat(claim3.getFirst().requestId()).isEqualTo("impdisp_" + importId + "_3");
        assertThat(JSON.readTree(claim3.getFirst().body()).path("claimGeneration").asLong()).isEqualTo(3L);

        // Expire attempt 3 lease (maxAttempts=3 reached) -> next poll terminates as FAILED + retires session.
        jdbc.update("UPDATE ma_operation SET claim_until = 1 WHERE tenant_id = ? AND operation_id = ?",
                TENANT, importId);
        assertThat(coordinator.claimForPoll("pod-4", "boot-4", 1)).isEmpty();
        ImportRecord exhausted = store.findById(TENANT, importId).orElseThrow();
        assertThat(exhausted.state()).isEqualTo("FAILED");
        assertThat(exhausted.failureCode()).isEqualTo("import_attempts_exhausted");
        assertThat(jdbc.queryForObject(
                "SELECT retired_at FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, sessionId)).isNotNull();

        // GC reclaims staging object and leaves zero cleanup candidates.
        assertThat(stagingGc.sweep()).isEqualTo(1);
        assertThat(objects.blobs).doesNotContainKey(stagingKey);
        assertThat(store.findStagingCleanupCandidates(10)).isEmpty();
    }

    @Test
    void nonRetryableFailTransitionsImmediatelyToFailedAndCleansStaging() throws Exception {
        String importId = "imp_nonretry_001";
        String sessionId = UUID.randomUUID().toString();
        String stagingKey = "session-imports/" + TENANT + "/" + importId + "/bad.jsonl";
        byte[] content = "not-valid-jsonl\n".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(stagingKey, content);
        seedQueuedImport(importId, sessionId, "ws-1", stagingKey, content.length, null);

        var claimed = coordinator.claimForPoll("pod-1", "boot-1", 1);
        assertThat(claimed).hasSize(1);
        JsonNode body = JSON.readTree(claimed.getFirst().body());
        long gen = body.path("claimGeneration").asLong();
        String bearer = "Bearer " + body.path("importToken").asText();

        ImportRecord failed = coordinator.fail(TENANT, importId, gen, "ws-1", bearer,
                "import_format_unsupported", "Bad line 1", false, null);
        assertThat(failed.state()).isEqualTo("FAILED");
        assertThat(failed.attemptCount()).isEqualTo(1);
        assertThat(failed.failureCode()).isEqualTo("import_format_unsupported");
        assertThat(jdbc.queryForObject(
                "SELECT retired_at FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, sessionId)).isNotNull();
        assertThat(objects.blobs).doesNotContainKey(stagingKey);
        assertThat(store.findStagingCleanupCandidates(10)).isEmpty();
    }

    @Test
    void customDefinitionPublishesInstructionAndSkillRefsKeepingDispatchUnder64KiB() throws Exception {
        String agentId = "agent_" + "a".repeat(32);
        String digest = "b".repeat(64);
        String largeInstructions = "I".repeat(64 * 1024);
        String defJson = JSON.writeValueAsString(Map.of(
                "instructions", largeInstructions,
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-files/1")),
                "skills", List.of(Map.of("name", "demo-skill", "description", "Demo", "body", "S".repeat(2048)))));
        assertThat(defJson.getBytes(StandardCharsets.UTF_8).length).isGreaterThan(64 * 1024);

        ManagedAgentDefinitionStore defs = mock(ManagedAgentDefinitionStore.class);
        when(defs.find(TENANT, agentId, 2L)).thenReturn(Optional.of(
                new DefinitionRevision(agentId, 2L, digest, defJson, 100L)));
        ManagedSessionStore sessionStore = mock(ManagedSessionStore.class);
        when(sessionStore.publishAgentInstructions(eq(TENANT), eq("ws-1"), anyString(), eq(largeInstructions)))
                .thenReturn(new ToolResultResourceRef(
                        "agent-instructions-" + "1".repeat(64), "managed-agent-instructions",
                        1, largeInstructions.length(), "1".repeat(64)));
        when(sessionStore.publishAgentSkills(eq(TENANT), eq("ws-1"), anyString(), anyList()))
                .thenReturn(new ToolResultResourceRef(
                        "agent-skills-" + "2".repeat(64), "managed-agent-skills",
                        1, 2100, "2".repeat(64)));

        var defCoordinator = new SessionImportCoordinator(
                store, providerOf(objects), providerOf(defs), providerOf(sessionStore),
                credentials, properties, JSON, providerOf(stagingGc), Clock.systemUTC());

        String importId = "imp_def_large_001";
        String sessionId = UUID.randomUUID().toString();
        String stagingKey = "session-imports/" + TENANT + "/" + importId + "/file.jsonl";
        byte[] content = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(stagingKey, content);

        Map<String, Object> req = new LinkedHashMap<>();
        req.put("agentId", agentId);
        req.put("pinnedAgentRevision", "2");
        req.put("pinnedToolProfile", "hosted-workspace-files/1");
        req.put("pinnedApprovalMode", "default");
        req.put("stagingKey", stagingKey);
        req.put("uploadMode", "single_put");
        req.put("expectedBytes", content.length);
        req.put("workspaceId", "ws-1");
        req.put("cwdRelative", ".");
        store.initiate(new InitiateCommand(
                importId, TENANT, ACTOR, "ws-1", "idem-" + importId,
                "sha256:" + importId, JSON.writeValueAsString(req),
                System.currentTimeMillis() + 3_600_000L, 10));
        ContextBinding binding = new ContextBinding(TENANT, "ws-1", 1L, "storage-0", ".", "cfg", 1L);
        store.startImport(TENANT, ACTOR, importId, new StartSessionSpec(
                sessionId, agentId, "2", digest, "Custom Large", "default", "hosted-workspace-files/1",
                ACTOR, ACTOR, false, binding, "cfg", "pol",
                null, null, null, null, null, false, "sha256:start-" + importId, content.length, null));

        var claimed = defCoordinator.claimForPoll("pod-1", "boot-1", 1);
        assertThat(claimed).hasSize(1);
        JsonNode payload = JSON.readTree(claimed.getFirst().body());
        JsonNode definitionNode = payload.path("sessionConfig").path("definition");
        assertThat(JSON.writeValueAsBytes(definitionNode).length)
                .isLessThanOrEqualTo(SessionImportCoordinator.MAX_SESSION_CONFIG_DEFINITION_BYTES);
        assertThat(definitionNode.path("toolProfile").asText()).isEqualTo("hosted-workspace-files/1");
        assertThat(definitionNode.path("agentDefinition").path("agentId").asText()).isEqualTo(agentId);
        assertThat(definitionNode.path("agentDefinition").path("revision").asText()).isEqualTo("2");
        assertThat(definitionNode.path("agentDefinition").path("digest").asText()).isEqualTo(digest);
        assertThat(definitionNode.path("agentDefinition").path("instructionsRef").path("kind").asText())
                .isEqualTo("managed-agent-instructions");
        assertThat(definitionNode.path("agentDefinition").path("skillsRef").path("kind").asText())
                .isEqualTo("managed-agent-skills");
    }

    @Test
    void workPollSkipsDrainProbeWithoutImportFeatureAndSkipsClaimWhenNoDueImports() throws Exception {
        SessionImportStore spyStore = spy(store);
        var spyCoordinator = new SessionImportCoordinator(
                spyStore, providerOf(objects), providerOf(null), providerOf(null),
                credentials, properties, JSON, providerOf(stagingGc), Clock.systemUTC());
        workPoll.useSessionImports(spyCoordinator);

        ManagedOpsAuditPort audit = mock(ManagedOpsAuditPort.class);
        workPoll.configureOpsAuditPort(audit);

        // Poller without hosted-session-import/1 and freeSlots=0 must not probe operator drain.
        var noFeatureReply = workPoll.poll("harness-token", new HarnessWorkPoll.Poll(
                "pod-1", "boot-1", DIGEST, BASE_FEATURES, 0, 0, CAPABILITIES, 0, null, null, null, 2))
                .get(5, TimeUnit.SECONDS);
        assertThat(noFeatureReply.requests()).isEmpty();
        verify(audit, never()).isHarnessDraining("pod-1");

        // Import-capable poller with nothing queued gates on hasDueImports() and never runs claimDueImports().
        var emptyQueueReply = workPoll.poll("harness-token", new HarnessWorkPoll.Poll(
                "pod-1", "boot-1", DIGEST, IMPORT_FEATURES, 0, 0, CAPABILITIES, 0, null, null, null, 2))
                .get(5, TimeUnit.SECONDS);
        assertThat(emptyQueueReply.requests()).isEmpty();
        verify(spyStore, never()).claimDueImports(anyString(), anyLong(), anyInt());
    }

    @Test
    void startupConfigurationRequiresSessionResourcesEnabled() {
        var config = new SessionImportConfiguration();
        var props = new ManagedAgentProperties();
        props.getSessionImport().setEnabled(true);
        props.getSessionStore().setEnabled(true);
        props.getSessionResources().setEnabled(false);

        assertThatThrownBy(() -> config.sessionImportStagingGcRunner(
                stagingGc, props, providerOf(objects), mock(ThreadPoolTaskScheduler.class)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("qwen.managed-agent.session-resources.enabled");
    }

    @Test
    void claimForPollBoundsMaxLengthInstanceAndBootIdToColumnWidth() throws Exception {
        String importId = "imp_longowner_1";
        String sessionId = "sess-longowner-1";
        String stagingKey = "session-imports/tenant/imp_longowner_1/source.jsonl";
        objects.putIfAbsent(stagingKey, "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8));
        seedQueuedImport(importId, sessionId, "ws-1", stagingKey, 16L, null);

        String maxInstanceId = "i".repeat(128);
        String uuidBootId = "b".repeat(36);
        List<HarnessWorkPoll.RequestItem> claimed = coordinator.claimForPoll(maxInstanceId, uuidBootId, 1);
        assertThat(claimed).hasSize(1);
        var record = store.findById(TENANT, importId).orElseThrow();
        assertThat(record.state()).isEqualTo("RUNNING");
        assertThat(record.claimOwner()).isNotBlank();
        assertThat(record.claimOwner().length()).isLessThanOrEqualTo(128);
    }

    @Test
    void rejectsCompiledDefinitionPayloadExceeding64KiBBeforeDispatch() throws Exception {
        String agentId = "agent_" + "c".repeat(32);
        String oversizedDigest = "d".repeat(SessionImportCoordinator.MAX_SESSION_CONFIG_DEFINITION_BYTES + 128);
        String defJson = JSON.writeValueAsString(Map.of(
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-files/1"))));
        ManagedAgentDefinitionStore defs = mock(ManagedAgentDefinitionStore.class);
        when(defs.find(TENANT, agentId, 1L)).thenReturn(Optional.of(
                new DefinitionRevision(agentId, 1L, oversizedDigest, defJson, 100L)));
        var defCoordinator = new SessionImportCoordinator(
                store, providerOf(objects), providerOf(defs), providerOf(mock(ManagedSessionStore.class)),
                credentials, properties, JSON, providerOf(stagingGc), Clock.systemUTC());

        String importId = "imp_def_oversize_001";
        String sessionId = UUID.randomUUID().toString();
        String stagingKey = "session-imports/" + TENANT + "/" + importId + "/file.jsonl";
        byte[] content = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(stagingKey, content);

        Map<String, Object> req = new LinkedHashMap<>();
        req.put("agentId", agentId);
        req.put("pinnedAgentRevision", "1");
        req.put("pinnedToolProfile", "hosted-workspace-files/1");
        req.put("pinnedApprovalMode", "default");
        req.put("stagingKey", stagingKey);
        req.put("uploadMode", "single_put");
        req.put("expectedBytes", content.length);
        req.put("workspaceId", "ws-1");
        req.put("cwdRelative", ".");
        store.initiate(new InitiateCommand(
                importId, TENANT, ACTOR, "ws-1", "idem-" + importId,
                "sha256:" + importId, JSON.writeValueAsString(req),
                System.currentTimeMillis() + 3_600_000L, 10));
        ContextBinding binding = new ContextBinding(TENANT, "ws-1", 1L, "storage-0", ".", "cfg", 1L);
        store.startImport(TENANT, ACTOR, importId, new StartSessionSpec(
                sessionId, agentId, "1", "e".repeat(64), "Oversize Def", "default",
                "hosted-workspace-files/1", ACTOR, ACTOR, false, binding,
                "cfg", "pol", null, null, null, null, null, false, "sha256:start-" + importId, content.length, null));

        List<HarnessWorkPoll.RequestItem> claimed = defCoordinator.claimForPoll("pod-1", "boot-1", 1);
        assertThat(claimed).isEmpty();
        ImportRecord failed = store.findById(TENANT, importId).orElseThrow();
        assertThat(failed.state()).isEqualTo("FAILED");
        assertThat(failed.phase()).isEqualTo(Phase.FAILED);
        assertThat(failed.failureCode()).isEqualTo("import_definition_too_large");
        assertThat(jdbc.queryForObject(
                "SELECT retired_at FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, sessionId)).isNotNull();
    }

    @Test
    void openSourceMapsMissingObjectTo409AndTransientStorageFailureTo503() throws Exception {
        String importId = "imp_source_err_1";
        String sessionId = UUID.randomUUID().toString();
        String stagingKey = "session-imports/" + TENANT + "/" + importId + "/file.jsonl";
        byte[] content = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(stagingKey, content);
        seedQueuedImport(importId, sessionId, "ws-1", stagingKey, content.length, null);

        var claimed = coordinator.claimForPoll("pod-1", "boot-1", 1);
        assertThat(claimed).hasSize(1);
        long gen = JSON.readTree(claimed.getFirst().body()).path("claimGeneration").asLong();
        String bearer = "Bearer " + JSON.readTree(claimed.getFirst().body()).path("importToken").asText();

        // Missing object (NOT_FOUND) maps to 409 import_source_missing for both full and range reads.
        objects.deleteIfPresent(stagingKey);
        assertThatThrownBy(() -> coordinator.openSource(TENANT, importId, gen, bearer, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("import_source_missing");
                });
        assertThatThrownBy(() -> coordinator.openSource(
                TENANT, importId, gen, bearer, new SessionImportCoordinator.ByteRange(0L, 4L)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("import_source_missing");
                });

        // Transient storage failure (FAILURE) maps to retryable 503 import_storage_unavailable.
        var failingObjects = mock(ToolPublicationObjectStore.class);
        when(failingObjects.open(eq(stagingKey), any()))
                .thenThrow(new ToolPublicationStorageException(
                        ToolPublicationStorageException.Reason.FAILURE, new IOException("oss timeout")));
        var failingCoordinator = new SessionImportCoordinator(
                store, providerOf(failingObjects), providerOf(null), providerOf(null), credentials,
                properties, JSON, providerOf(stagingGc), Clock.systemUTC());
        assertThatThrownBy(() -> failingCoordinator.openSource(TENANT, importId, gen, bearer, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(503);
                    assertThat(ex.getCode()).isEqualTo("import_storage_unavailable");
                });
    }

    @Test
    void undeliveredDispatchRestoresAttemptCountAndPreservesMonotonicGeneration() throws Exception {
        String importId = "imp_undelivered_1";
        String sessionId = UUID.randomUUID().toString();
        String stagingKey = "session-imports/" + TENANT + "/" + importId + "/file.jsonl";
        byte[] content = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(stagingKey, content);
        seedQueuedImport(importId, sessionId, "ws-1", stagingKey, content.length, null);

        // Exceed maxAttempts (3) with undelivered dispatches: none may exhaust the operation.
        List<HarnessWorkPoll.RequestItem> round4 = List.of();
        for (int round = 1; round <= 4; round++) {
            List<HarnessWorkPoll.RequestItem> claimed = coordinator.claimForPoll("pod-1", "boot-1", 1);
            assertThat(claimed).hasSize(1);
            assertThat(claimed.getFirst().requestId()).isEqualTo("impdisp_" + importId + "_" + round);
            if (round == 4) {
                round4 = claimed;
            }
            coordinator.onUndelivered("pod-1", "boot-1", claimed);
            ImportRecord released = store.findById(TENANT, importId).orElseThrow();
            assertThat(released.state()).isEqualTo("PENDING");
            assertThat(released.claimOwner()).isNull();
            assertThat(released.claimUntil()).isNull();
            assertThat(released.attemptCount()).isZero();
            assertThat(released.claimGeneration()).isEqualTo(round);
        }

        // Next healthy claim receives monotonic generation 5 and attemptCount 1; older tokens remain fenced.
        List<HarnessWorkPoll.RequestItem> fifth = coordinator.claimForPoll("pod-2", "boot-2", 1);
        assertThat(fifth).hasSize(1);
        assertThat(fifth.getFirst().requestId()).isEqualTo("impdisp_" + importId + "_5");
        coordinator.onUndelivered("pod-1", "boot-1", round4);
        ImportRecord active = store.findById(TENANT, importId).orElseThrow();
        assertThat(active.state()).isEqualTo("RUNNING");
        assertThat(active.claimOwner()).isEqualTo("pod-2:boot-2");
        assertThat(active.attemptCount()).isEqualTo(1);
        assertThat(active.claimGeneration()).isEqualTo(5L);
    }

    @Test
    void stalePollHandsBackWithoutClaimingDueImport() throws Exception {
        AtomicLong nanoNow = new AtomicLong(1_000_000_000L);
        var placements = mock(HarnessPlacementStore.class);
        var requests = mock(HarnessRequestStore.class);
        var boots = mock(HarnessBootLeaseStore.class);
        HarnessWorkPoll timedPoll = new HarnessWorkPoll(
                placements, requests, boots, harness, properties, nanoNow::get);
        timedPoll.useSessionImports(coordinator);
        try {
            // Park a long poll while no imports are due; its first check consumes the fresh check.
            CompletableFuture<HarnessWorkPoll.Reply> parked = timedPoll.poll("harness-token",
                    new HarnessWorkPoll.Poll("pod-1", "boot-1", DIGEST, IMPORT_FEATURES,
                            0, 10_000, CAPABILITIES, 0, null, null, null, 2));
            Thread.sleep(50L);
            assertThat(parked).isNotDone();

            // Age the poll past CLAIM_FRESH_NANOS (2s), then enqueue a due import and wake pollers.
            nanoNow.addAndGet(TimeUnit.SECONDS.toNanos(5));
            String importId = "imp_stale_poll_1";
            String sessionId = UUID.randomUUID().toString();
            String stagingKey = "session-imports/" + TENANT + "/" + importId + "/file.jsonl";
            byte[] content = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
            objects.putIfAbsent(stagingKey, content);
            seedQueuedImport(importId, sessionId, "ws-1", stagingKey, content.length, null);
            coordinator.wakePollers();

            // The stale poll must hand back empty without claiming the import.
            HarnessWorkPoll.Reply handBack = parked.get(5, TimeUnit.SECONDS);
            assertThat(handBack.requests()).isEmpty();
            ImportRecord unclaimed = store.findById(TENANT, importId).orElseThrow();
            assertThat(unclaimed.state()).isEqualTo("PENDING");
            assertThat(unclaimed.attemptCount()).isZero();
            assertThat(unclaimed.claimGeneration()).isZero();

            // The follow-up fresh poll claims and receives the import immediately.
            HarnessWorkPoll.Reply freshReply = timedPoll.poll("harness-token",
                    new HarnessWorkPoll.Poll("pod-1", "boot-1", DIGEST, IMPORT_FEATURES,
                            0, 0, CAPABILITIES, 0, null, null, null, 2)).get(5, TimeUnit.SECONDS);
            assertThat(freshReply.requests()).hasSize(1);
            assertThat(freshReply.requests().getFirst().requestId()).isEqualTo("impdisp_" + importId + "_1");
        } finally {
            timedPoll.shutdown();
        }
    }

    private void seedQueuedImport(String importId, String sessionId, String workspaceId,
            String stagingKey, long bytes, String uploadId) throws Exception {
        Map<String, Object> req = new LinkedHashMap<>();
        req.put("agentId", "qwen-code");
        req.put("pinnedAgentRevision", "1");
        req.put("stagingKey", stagingKey);
        req.put("uploadMode", uploadId == null ? "single_put" : "multipart");
        req.put("expectedBytes", bytes);
        if (workspaceId != null) {
            req.put("workspaceId", workspaceId);
            req.put("cwdRelative", ".");
        }
        if (uploadId != null) {
            req.put("multipartUploadId", uploadId);
        }
        store.initiate(new InitiateCommand(
                importId, TENANT, ACTOR, workspaceId, "idem-" + importId,
                "sha256:" + importId, JSON.writeValueAsString(req),
                System.currentTimeMillis() + 3_600_000L, 10));
        ContextBinding binding = workspaceId == null
                ? null : new ContextBinding(TENANT, workspaceId, 1L, "storage-0", ".", "cfg", 1L);
        store.startImport(TENANT, ACTOR, importId, new StartSessionSpec(
                sessionId, "qwen-code", "1", null, "Title", "default",
                workspaceId == null ? null : "hosted-workspace-files/1",
                ACTOR, ACTOR, false, binding,
                binding == null ? null : "cfg", binding == null ? null : "pol",
                null, null, null, null, null, false, "sha256:start-" + importId, bytes, null));
    }

    private static <T> ObjectProvider<T> providerOf(T instance) {
        return new ObjectProvider<>() {
            @Override
            public T getObject(Object... args) {
                return instance;
            }

            @Override
            public T getIfAvailable() {
                return instance;
            }

            @Override
            public T getIfUnique() {
                return instance;
            }

            @Override
            public T getObject() {
                return instance;
            }
        };
    }
}
