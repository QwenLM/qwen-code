package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartSessionSpec;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionImportStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionResourceObjects;
import com.alibaba.qwen.code.managedagent.session.SessionImportCoordinator;
import com.alibaba.qwen.code.managedagent.session.SessionImportServiceTest;
import com.alibaba.qwen.code.managedagent.session.SessionImportStagingGc;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.request;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedSessionImportStoreControllerTest {
    private static final String TENANT = "tenant-ctrl";
    private static final String ACTOR = "actor-ctrl";
    private static final String WORKSPACE = "ws-ctrl";
    private static final ObjectMapper JSON = new ObjectMapper();

    private JdbcTemplate jdbc;
    private JdbcSessionImportStore importStore;
    private JdbcManagedSessionStore sessionStore;
    private SessionImportServiceTest.InMemoryMultipartObjectStore objects;
    private ManagedAgentProperties properties;
    private WriterCredentialPolicy credentials;
    private MockMvc mvc;

    @BeforeEach
    void setUp() throws Exception {
        var ds = new SingleConnectionDataSource(
                "jdbc:h2:mem:import-store-ctrl-" + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "", true);
        ManagedSchema.initialize(ds);
        jdbc = new JdbcTemplate(ds);
        var txManager = new DataSourceTransactionManager(ds);

        properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        properties.getSessionStore().setWorkspaceId(WORKSPACE);
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        properties.getSessionImport().setEnabled(true);
        properties.getSessionImport().setLeaseDuration(Duration.ofSeconds(60));

        objects = new SessionImportServiceTest.InMemoryMultipartObjectStore();
        importStore = new JdbcSessionImportStore(jdbc, txManager, JSON, objects, properties);
        credentials = new WriterCredentialPolicy(properties);
        sessionStore = new JdbcManagedSessionStore(
                jdbc, new JdbcManagedExtensionRecordStore(jdbc), null, null, null, null, objects, null, null,
                credentials, properties, txManager);
        var stagingGc = new SessionImportStagingGc(importStore, providerOf(objects), properties, JSON);
        var coordinator = new SessionImportCoordinator(
                importStore, providerOf(objects), providerOf(null), providerOf(sessionStore),
                credentials, properties, JSON, providerOf(stagingGc));
        var controller = new ManagedSessionImportStoreController(coordinator);
        mvc = MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new ApiExceptionHandler())
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .build();
    }

    @Test
    void servesSourceRangesHeartbeatsPublicBatchesCompleteAndEnforcesAuth() throws Exception {
        String importId = "imp_api_001";
        String sessionId = UUID.randomUUID().toString();
        String stagingKey = "session-imports/" + TENANT + "/" + importId + "/source.jsonl";
        byte[] content = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\n"
                .getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(stagingKey, content);
        long gen = seedClaimedImport(importId, sessionId, stagingKey, content.length);
        String bearer = "Bearer " + credentials.sessionImportToken(TENANT, importId, gen);

        // Missing or wrong bearer token -> 403 import_credential_invalid.
        mvc.perform(get("/internal/managed-session-store/v1/session-imports/{id}/source", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(ManagedSessionImportStoreController.CLAIM_GENERATION_HEADER, Long.toString(gen)))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("import_credential_invalid"));

        // Full source read -> 200 OK.
        MvcResult fullStart = mvc.perform(get("/internal/managed-session-store/v1/session-imports/{id}/source", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, bearer)
                        .header(ManagedSessionImportStoreController.CLAIM_GENERATION_HEADER, Long.toString(gen)))
                .andExpect(request().asyncStarted())
                .andReturn();
        assertThat(fullStart.getRequest().getAsyncContext().getTimeout()).isEqualTo(-1L);
        mvc.perform(asyncDispatch(fullStart))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.ACCEPT_RANGES, "bytes"))
                .andExpect(header().string(HttpHeaders.CONTENT_LENGTH, Integer.toString(content.length)))
                .andExpect(result -> assertThat(result.getResponse().getContentAsByteArray()).isEqualTo(content));

        // Partial Range read -> 206 Partial Content with exact Content-Range.
        MvcResult rangeStart = mvc.perform(get("/internal/managed-session-store/v1/session-imports/{id}/source", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, bearer)
                        .header(ManagedSessionImportStoreController.CLAIM_GENERATION_HEADER, Long.toString(gen))
                        .header(HttpHeaders.RANGE, "bytes=10-19"))
                .andExpect(request().asyncStarted())
                .andReturn();
        assertThat(rangeStart.getRequest().getAsyncContext().getTimeout()).isEqualTo(-1L);
        mvc.perform(asyncDispatch(rangeStart))
                .andExpect(status().isPartialContent())
                .andExpect(header().string(HttpHeaders.CONTENT_RANGE, "bytes 10-19/" + content.length))
                .andExpect(header().string(HttpHeaders.CONTENT_LENGTH, "10"))
                .andExpect(result -> assertThat(result.getResponse().getContentAsString()).isEqualTo("abcdefghij"));

        // Invalid range -> 416.
        mvc.perform(get("/internal/managed-session-store/v1/session-imports/{id}/source", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, bearer)
                        .header(ManagedSessionImportStoreController.CLAIM_GENERATION_HEADER, Long.toString(gen))
                        .header(HttpHeaders.RANGE, "bytes=9999-10000"))
                .andExpect(status().isRequestedRangeNotSatisfiable());

        // Heartbeat with wrong workspaceId -> 403 import_scope_mismatch.
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}/heartbeat", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(Map.of(
                                "workspaceId", "wrong-ws",
                                "claimGeneration", gen,
                                "phase", "INDEXING",
                                "processedBytes", 10,
                                "totalBytes", content.length))))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("import_scope_mismatch"));

        // Valid heartbeat -> 200 with cancelled=false & leaseUntil.
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}/heartbeat", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(Map.of(
                                "workspaceId", WORKSPACE,
                                "claimGeneration", gen,
                                "phase", "INDEXING",
                                "processedBytes", 10,
                                "totalBytes", content.length,
                                "importedTurns", 0,
                                "totalTurns", 1))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.cancelled").value(false))
                .andExpect(jsonPath("$.leaseUntil").isNumber());

        // Out-of-bounds batchIndex / invalid totalBatches -> 400 invalid_public_batch.
        String badBatchBody = JSON.writeValueAsString(Map.of(
                "workspaceId", WORKSPACE,
                "claimGeneration", gen,
                "batchIndex", 1,
                "totalBatches", 1));
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}/public-batches", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(badBatchBody))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_public_batch"));

        // Valid public-batches commit.
        String batchBody = JSON.writeValueAsString(Map.ofEntries(
                Map.entry("workspaceId", WORKSPACE),
                Map.entry("claimGeneration", gen),
                Map.entry("batchIndex", 0),
                Map.entry("totalBatches", 1),
                Map.entry("turns", List.of(Map.of(
                        "turnIndex", 0,
                        "turnId", "turn_imp_000001",
                        "promptId", "imp_" + "a".repeat(24) + "_000001",
                        "input", List.of(Map.of("type", "text", "text", "hello")),
                        "status", "COMPLETED",
                        "createdAt", 1000L,
                        "completedAt", 1010L))),
                Map.entry("messages", List.of(Map.of(
                        "itemId", "item_u1",
                        "turnId", "turn_imp_000001",
                        "type", "message",
                        "role", "user",
                        "status", "completed",
                        "attributes", Map.of(),
                        "parts", List.of(Map.of(
                                "partId", "part_u1",
                                "type", "input_text",
                                "text", "hello",
                                "createdAt", 1000L,
                                "updatedAt", 1000L)),
                        "createdAt", 1000L,
                        "updatedAt", 1000L))),
                Map.entry("toolDetails", Map.of()),
                Map.entry("truncatedDisplayItems", 0),
                Map.entry("truncatedDisplayTurns", 0),
                Map.entry("closedDanglingToolCalls", 0),
                Map.entry("closedDanglingToolCallsByTurn", Map.of())));
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}/public-batches", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(batchBody))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.nextPublicBatchIndex").value(1))
                .andExpect(jsonPath("$.lastPublicSequence").value(1))
                .andExpect(jsonPath("$.replayed").value(false));

        // Complete activates the Session and cleans staging object.
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}:complete", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(Map.ofEntries(
                                Map.entry("workspaceId", WORKSPACE),
                                Map.entry("claimGeneration", gen),
                                Map.entry("sourceSha256", "b".repeat(64)),
                                Map.entry("totalBytes", content.length),
                                Map.entry("resolvedTitle", "Imported"),
                                Map.entry("resolvedTitleSource", "auto"),
                                Map.entry("totalTurns", 1),
                                Map.entry("hotStartTurnIndex", 0),
                                Map.entry("hotBoundaryKind", "full_history"),
                                Map.entry("committedSequence", 0),
                                Map.entry("report", Map.of("hotTurns", 1))))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("succeeded"))
                .andExpect(jsonPath("$.phase").value("completed"));
        assertThat(objects.blobs).doesNotContainKey(stagingKey);
    }

    @Test
    void resourceWriteEndpointsRequireLiveImportAuthorityForImportingSession() throws Exception {
        String importId = "imp_res_001";
        String sessionId = UUID.randomUUID().toString();
        long gen = seedClaimedImport(importId, sessionId, "session-imports/t/imp/file.jsonl", 10L);
        String writerToken = credentials.issue(TENANT, WORKSPACE, sessionId);
        RuntimeLifecycleAuthority liveAuth = new RuntimeLifecycleAuthority(importId, gen);
        RuntimeLifecycleAuthority staleAuth = new RuntimeLifecycleAuthority(importId, gen + 1);

        WriterGrant grant = sessionStore.acquireWriter(TENANT, sessionId, writerToken,
                new AcquireWriterRequest(WORKSPACE, "boot-1", 60_000L), liveAuth);
        var authReq = new AuthorizeLifecycleRequest(WORKSPACE, "boot-1", grant.writerGeneration());

        // Without lifecycleAuthority -> 409 managed_session_not_writable.
        assertThatThrownBy(() -> sessionStore.authorizeResourceWrite(TENANT, sessionId, writerToken, authReq, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("managed_session_not_writable"));

        // With stale SESSION_IMPORT authority -> 409 workspace_lifecycle_claim_fenced.
        assertThatThrownBy(() -> sessionStore.authorizeResourceWrite(
                TENANT, sessionId, writerToken, authReq, staleAuth))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("workspace_lifecycle_claim_fenced"));

        // With live SESSION_IMPORT authority -> succeeds (enables >64 KiB hot message OSS uploads).
        sessionStore.authorizeResourceWrite(TENANT, sessionId, writerToken, authReq, liveAuth);

        // Verify ManagedSessionStoreController propagates lifecycle headers to authorizeResourceWrite.
        properties.getSessionResources().setEnabled(true);
        var resourceObjects = new JdbcSessionResourceObjects(jdbc, objects, properties);
        var storeController = new ManagedSessionStoreController(sessionStore, null, null, resourceObjects);
        var headers = new HttpHeaders();
        headers.set(RuntimeLifecycleAuthority.OPERATION_HEADER, importId);
        headers.set(RuntimeLifecycleAuthority.GENERATION_HEADER, Long.toString(gen));
        byte[] bigPayload = "A".repeat(70_000).getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(bigPayload);
        String resourceId = "res_" + UUID.randomUUID().toString().replace("-", "");

        var alloc = storeController.allocateResource(
                new TenantContext(TENANT, null), sessionId, writerToken,
                new JdbcSessionResourceObjects.AllocateRequest(
                        WORKSPACE, "boot-1", grant.writerGeneration(), resourceId,
                        "managed-message", 1,
                        bigPayload.length, digest),
                headers);
        assertThat(alloc.getStatusCode().is2xxSuccessful()).isTrue();
        var uploaded = storeController.uploadResource(
                new TenantContext(TENANT, null), sessionId, resourceId, writerToken,
                WORKSPACE, "boot-1", grant.writerGeneration(), bigPayload, headers);
        assertThat(uploaded.getStatusCode().is2xxSuccessful()).isTrue();
        var finalized = storeController.finalizeResource(
                new TenantContext(TENANT, null), sessionId, resourceId, writerToken,
                WORKSPACE, "boot-1", grant.writerGeneration(), headers);
        assertThat(finalized.getStatusCode().is2xxSuccessful()).isTrue();
    }

    @Test
    void importAuthorityRejectsLiveExecutionDispatchesAndDisallowedDomains() throws Exception {
        String importId = "imp_fence_001";
        String sessionId = UUID.randomUUID().toString();
        long gen = seedClaimedImport(importId, sessionId, "session-imports/t/imp/fence.jsonl", 10L);
        String writerToken = credentials.issue(TENANT, WORKSPACE, sessionId);
        RuntimeLifecycleAuthority liveAuth = new RuntimeLifecycleAuthority(importId, gen);
        WriterGrant grant = sessionStore.acquireWriter(TENANT, sessionId, writerToken,
                new AcquireWriterRequest(WORKSPACE, "boot-1", 60_000L), liveAuth);

        // Genesis commit succeeds under live SESSION_IMPORT authority.
        byte[] genesisBytes = ("{\"type\":\"system\",\"subtype\":\"managed_session_header_v1\","
                + "\"managedSession\":{\"kind\":\"session.initialized\",\"sessionKey\":{"
                + "\"tenantId\":\"" + TENANT + "\",\"workspaceId\":\"" + WORKSPACE
                + "\",\"sessionId\":\"" + sessionId + "\"}}}\n"
                + "{\"type\":\"system\",\"subtype\":\"managed_session_commit_v1\"}\n")
                .getBytes(StandardCharsets.UTF_8);
        sessionStore.commit(TENANT, sessionId, writerToken, new CommitTransactionRequest(
                WORKSPACE, "boot-1", grant.writerGeneration(), 0L, 0L,
                "tx-0", "session.create", "cmd-0", DigestUtils.sha256Hex("genesis"),
                0L, 0L, 0, null, null, null, 0L, null, 2,
                Base64.getEncoder().encodeToString(genesisBytes),
                DigestUtils.sha256Hex(genesisBytes), List.of()), liveAuth);

        // Live execution dispatches and non-historical domains are refused with workspace_lifecycle_admission_closed.
        List<String> forbiddenLines = List.of(
                "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":{\"kind\":\"input.accepted\",\"payload\":{}}}",
                "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":{\"kind\":\"tool.intent\",\"payload\":{}}}",
                "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":{\"kind\":\"model.attempt\",\"payload\":{\"state\":\"started\"}}}",
                "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":{\"kind\":\"domain.committed\"}}",
                "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":{\"kind\":\"domain.committed\",\"payload\":{\"domain\":\"hook_execution\"}}}",
                "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":{\"kind\":\"domain.committed\",\"payload\":{\"domain\":\"child_run\"}}}");
        int idx = 0;
        for (String line : forbiddenLines) {
            idx++;
            byte[] bytes = (line + "\n{\"subtype\":\"managed_session_commit_v1\"}\n")
                    .getBytes(StandardCharsets.UTF_8);
            String recordDigest = DigestUtils.sha256Hex(bytes);
            String zeroDigest = "0".repeat(64);
            var req = new CommitTransactionRequest(
                    WORKSPACE, "boot-1", grant.writerGeneration(), 1L, 0L,
                    "tx-bad-" + idx, "importJournal", "cmd-bad-" + idx, zeroDigest,
                    1L, 1L, 1, zeroDigest, null, recordDigest, 0L, null, 2,
                    Base64.getEncoder().encodeToString(bytes), recordDigest, List.of());
            assertThatThrownBy(() -> sessionStore.commit(TENANT, sessionId, writerToken, req, liveAuth))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(err -> {
                        var ex = (ManagedAgentException) err;
                        assertThat(ex.getStatus()).isEqualTo(409);
                        assertThat(ex.getCode()).isEqualTo("workspace_lifecycle_admission_closed");
                    });
        }

        // All four allowed historical domains commit cleanly under a live SESSION_IMPORT claim.
        long seq = 0L;
        String prevDigest = DigestUtils.sha256Hex(genesisBytes);
        for (String domain : List.of("session_metadata", "goal_state", "file_history", "session_source")) {
            seq++;
            byte[] body = ("{\"domain\":\"" + domain + "\"}").getBytes(StandardCharsets.UTF_8);
            String resId = UUID.nameUUIDFromBytes(body).toString();
            String bodyDigest = DigestUtils.sha256Hex(body);
            String cmdId = "cmd-ok-" + domain;
            String eventLine = JSON.writeValueAsString(Map.of(
                    "subtype", "managed_session_event_v1",
                    "managedSession", Map.of(
                            "v", 1,
                            "sequence", seq,
                            "eventId", domain + ":" + seq,
                            "sessionKey", Map.of(
                                    "tenantId", TENANT,
                                    "workspaceId", WORKSPACE,
                                    "sessionId", sessionId),
                            "kind", "domain.committed",
                            "occurredAt", 1_000L + seq,
                            "payload", Map.of(
                                    "domain", domain,
                                    "version", 1,
                                    "operationId", cmdId,
                                    "recordRef", Map.of(
                                            "resourceId", resId,
                                            "kind", "managed-" + domain,
                                            "schemaVersion", 1,
                                            "byteLength", body.length,
                                            "digest", bodyDigest)))));
            String commitLine = JSON.writeValueAsString(Map.of(
                    "subtype", "managed_session_commit_v1",
                    "managedSession", Map.of("commandId", cmdId)));
            byte[] okBytes = (eventLine + "\n" + commitLine + "\n").getBytes(StandardCharsets.UTF_8);
            String okDigest = DigestUtils.sha256Hex(okBytes);
            String commitDigest = DigestUtils.sha256Hex("tx-ok-" + domain);
            sessionStore.commit(TENANT, sessionId, writerToken, new CommitTransactionRequest(
                    WORKSPACE, "boot-1", grant.writerGeneration(), seq, seq - 1,
                    "tx-ok-" + domain, "importJournal", cmdId, DigestUtils.sha256Hex(cmdId),
                    seq, seq, 1, DigestUtils.sha256Hex("events-" + cmdId),
                    seq == 1L ? null : prevDigest, commitDigest, 0L, null, 2,
                    Base64.getEncoder().encodeToString(okBytes), okDigest,
                    List.of(new CommitResource(resId, "managed-" + domain, 1,
                            body.length, bodyDigest, Base64.getEncoder().encodeToString(body)))), liveAuth);
            prevDigest = commitDigest;
        }
    }

    @Test
    void supersededGenerationTokenIsRejectedAcrossAllFiveCallbackRoutesWithoutMutatingState() throws Exception {
        String importId = "imp_stale_001";
        String sessionId = UUID.randomUUID().toString();
        String stagingKey = "session-imports/" + TENANT + "/" + importId + "/stale.jsonl";
        byte[] content = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(stagingKey, content);

        long gen1 = seedClaimedImport(importId, sessionId, stagingKey, content.length);
        assertThat(gen1).isEqualTo(1L);
        String gen1Bearer = "Bearer " + credentials.sessionImportToken(TENANT, importId, gen1);

        // Expire gen-1 lease and re-claim as gen-2.
        jdbc.update("UPDATE ma_operation SET claim_until = 1 WHERE tenant_id = ? AND operation_id = ?",
                TENANT, importId);
        long gen2 = importStore.claimDueImports("inst:boot-2", 60_000L, 1).getFirst().claimGeneration();
        assertThat(gen2).isEqualTo(2L);
        String gen2Bearer = "Bearer " + credentials.sessionImportToken(TENANT, importId, gen2);

        // 1) /source: stale gen1 token + gen1 header -> 409 import_claim_superseded; with gen2 header -> 403.
        mvc.perform(get("/internal/managed-session-store/v1/session-imports/{id}/source", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, gen1Bearer)
                        .header(ManagedSessionImportStoreController.CLAIM_GENERATION_HEADER, Long.toString(gen1)))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("import_claim_superseded"));
        mvc.perform(get("/internal/managed-session-store/v1/session-imports/{id}/source", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, gen1Bearer)
                        .header(ManagedSessionImportStoreController.CLAIM_GENERATION_HEADER, Long.toString(gen2)))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("import_credential_invalid"));

        // 2) /heartbeat: stale gen1 token + gen1 -> 409; with gen2 -> 403.
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}/heartbeat", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, gen1Bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(Map.of(
                                "workspaceId", WORKSPACE,
                                "claimGeneration", gen1,
                                "phase", "INDEXING",
                                "processedBytes", 5,
                                "totalBytes", content.length))))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("import_claim_superseded"));
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}/heartbeat", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, gen1Bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(Map.of(
                                "workspaceId", WORKSPACE,
                                "claimGeneration", gen2,
                                "phase", "INDEXING",
                                "processedBytes", 5,
                                "totalBytes", content.length))))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("import_credential_invalid"));

        // 3) /public-batches: stale gen1 token -> 409 and zero turns/events inserted.
        String batchBody = JSON.writeValueAsString(Map.ofEntries(
                Map.entry("workspaceId", WORKSPACE),
                Map.entry("claimGeneration", gen1),
                Map.entry("batchIndex", 0),
                Map.entry("totalBatches", 1),
                Map.entry("turns", List.of(Map.of(
                        "turnIndex", 0,
                        "turnId", "turn_imp_stale_1",
                        "promptId", "imp_" + "c".repeat(24) + "_000001",
                        "input", List.of(Map.of("type", "text", "text", "stale")),
                        "status", "COMPLETED",
                        "createdAt", 1000L,
                        "completedAt", 1010L))),
                Map.entry("messages", List.of()),
                Map.entry("toolDetails", Map.of()),
                Map.entry("truncatedDisplayItems", 0),
                Map.entry("truncatedDisplayTurns", 0),
                Map.entry("closedDanglingToolCalls", 0),
                Map.entry("closedDanglingToolCallsByTurn", Map.of())));
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}/public-batches", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, gen1Bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(batchBody))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("import_claim_superseded"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Integer.class, TENANT, sessionId)).isZero();

        // 4) :complete and 5) :fail: stale gen1 token -> 409 and session/operation remain RUNNING/IMPORTING.
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}:complete", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, gen1Bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(Map.ofEntries(
                                Map.entry("workspaceId", WORKSPACE),
                                Map.entry("claimGeneration", gen1),
                                Map.entry("sourceSha256", "d".repeat(64)),
                                Map.entry("totalBytes", content.length),
                                Map.entry("resolvedTitle", "Stale"),
                                Map.entry("resolvedTitleSource", "auto"),
                                Map.entry("totalTurns", 0),
                                Map.entry("hotStartTurnIndex", 0),
                                Map.entry("hotBoundaryKind", "empty"),
                                Map.entry("committedSequence", 0),
                                Map.entry("report", Map.of())))))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("import_claim_superseded"));
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}:fail", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, gen1Bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(Map.of(
                                "workspaceId", WORKSPACE,
                                "claimGeneration", gen1,
                                "failureCode", "stale_worker",
                                "message", "zombie fail",
                                "retryable", false))))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("import_claim_superseded"));

        assertThat(importStore.findById(TENANT, importId).orElseThrow().state()).isEqualTo("RUNNING");
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, sessionId)).isEqualTo("IMPORTING");
        assertThat(objects.blobs).containsKey(stagingKey);

        // Live gen-2 bearer completes cleanly.
        mvc.perform(post("/internal/managed-session-store/v1/session-imports/{id}:complete", importId)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header(HttpHeaders.AUTHORIZATION, gen2Bearer)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(Map.ofEntries(
                                Map.entry("workspaceId", WORKSPACE),
                                Map.entry("claimGeneration", gen2),
                                Map.entry("sourceSha256", "d".repeat(64)),
                                Map.entry("totalBytes", content.length),
                                Map.entry("resolvedTitle", "Live Gen2"),
                                Map.entry("resolvedTitleSource", "auto"),
                                Map.entry("totalTurns", 0),
                                Map.entry("hotStartTurnIndex", 0),
                                Map.entry("hotBoundaryKind", "empty"),
                                Map.entry("committedSequence", 0),
                                Map.entry("report", Map.of())))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("succeeded"));
    }

    @Test
    void ordinaryV1LifecycleAuthorityStillWritesLargeResourcesWhileV2AndImportingStayFenced() throws Exception {
        // First activate a session via import completion so ma_session is ACTIVE.
        String importId = "imp_v1_res_001";
        String sessionId = UUID.randomUUID().toString();
        String stagingKey = "session-imports/" + TENANT + "/" + importId + "/v1.jsonl";
        byte[] content = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        objects.putIfAbsent(stagingKey, content);
        long gen = seedClaimedImport(importId, sessionId, stagingKey, content.length);
        String writerToken = credentials.issue(TENANT, WORKSPACE, sessionId);
        RuntimeLifecycleAuthority liveImport = new RuntimeLifecycleAuthority(importId, gen);
        WriterGrant importGrant = sessionStore.acquireWriter(TENANT, sessionId, writerToken,
                new AcquireWriterRequest(WORKSPACE, "boot-1", 60_000L), liveImport);

        // Non-import authority on IMPORTING session must still be refused with 409 workspace_lifecycle_claim_fenced.
        RuntimeLifecycleAuthority nonImportAuth = new RuntimeLifecycleAuthority("op-close-v1", 1L);
        assertThatThrownBy(() -> sessionStore.authorizeResourceWrite(
                TENANT, sessionId, writerToken,
                new AuthorizeLifecycleRequest(WORKSPACE, "boot-1", importGrant.writerGeneration()),
                nonImportAuth))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("workspace_lifecycle_claim_fenced"));

        // Seal import writer and complete import so session becomes ACTIVE.
        sessionStore.sealWriter(TENANT, sessionId, writerToken,
                new SealWriterRequest(WORKSPACE, "boot-1", importGrant.writerGeneration()), liveImport);
        importStore.complete(TENANT, importId, gen,
                new CompleteCommand(
                        "e".repeat(64), content.length, "Active", "auto", 0, 0, "empty",
                        0L, null, JSON.createObjectNode()));
        WriterGrant activeGrant = sessionStore.acquireWriter(TENANT, sessionId, writerToken,
                new AcquireWriterRequest(WORKSPACE, "boot-2", 60_000L), null);

        // Seed an ordinary v1 CLOSE operation on the ACTIVE session.
        long now = System.currentTimeMillis();
        byte[] closeOpRef = ManagedSchemaKeys.identity(TENANT + ":op-close-v1");
        jdbc.update(
                "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id,"
                        + " operation_kind, tenant_id, workspace_id, session_id, target_kind, target_id,"
                        + " actor_id, idempotency_key, idempotency_digest, request_digest, actor_digest,"
                        + " request_json, result_json, state, phase, delivery_state,"
                        + " lifecycle_protocol_version, claim_generation, available_at, attempt_count,"
                        + " deadline, gmt_create, gmt_modified)"
                        + " VALUES (?, 'SESSION', ?, 'op-close-v1', 'CLOSE', ?, ?, ?, 'SESSION', ?,"
                        + " ?, 'idem-close-v1', 'd1', 'r1', 'a1', '{}', '{}', 'RUNNING', 'CLOSING', 'LEASED',"
                        + " 1, 1, 0, 1, ?, ?, ?)",
                closeOpRef, ManagedSchemaKeys.identity(sessionId), TENANT, WORKSPACE, sessionId,
                sessionId, ACTOR, now + 60_000L, now, now);

        // Externalizing a >64 KiB resource during v1 CLOSE dispatch succeeds (restoring pre-PR behavior).
        properties.getSessionResources().setEnabled(true);
        var resourceObjects = new JdbcSessionResourceObjects(jdbc, objects, properties);
        var storeController = new ManagedSessionStoreController(sessionStore, null, null, resourceObjects);
        var headers = new HttpHeaders();
        headers.set(RuntimeLifecycleAuthority.OPERATION_HEADER, "op-close-v1");
        headers.set(RuntimeLifecycleAuthority.GENERATION_HEADER, "1");
        byte[] bigPayload = "B".repeat(70_000).getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(bigPayload);
        String resourceId = "res_" + UUID.randomUUID().toString().replace("-", "");

        var alloc = storeController.allocateResource(
                new TenantContext(TENANT, null), sessionId, writerToken,
                new JdbcSessionResourceObjects.AllocateRequest(
                        WORKSPACE, "boot-2", activeGrant.writerGeneration(), resourceId,
                        "managed-message", 1, bigPayload.length, digest),
                headers);
        assertThat(alloc.getStatusCode().is2xxSuccessful()).isTrue();
        var uploaded = storeController.uploadResource(
                new TenantContext(TENANT, null), sessionId, resourceId, writerToken,
                WORKSPACE, "boot-2", activeGrant.writerGeneration(), bigPayload, headers);
        assertThat(uploaded.getStatusCode().is2xxSuccessful()).isTrue();
        var finalized = storeController.finalizeResource(
                new TenantContext(TENANT, null), sessionId, resourceId, writerToken,
                WORKSPACE, "boot-2", activeGrant.writerGeneration(), headers);
        assertThat(finalized.getStatusCode().is2xxSuccessful()).isTrue();

        // Upgrading the CLOSE claim to v2 must keep ordinary resource writes fenced with 409.
        jdbc.update("UPDATE ma_operation SET lifecycle_protocol_version = 2 WHERE operation_ref = ?", closeOpRef);
        assertThatThrownBy(() -> sessionStore.authorizeResourceWrite(
                TENANT, sessionId, writerToken,
                new AuthorizeLifecycleRequest(WORKSPACE, "boot-2", activeGrant.writerGeneration()),
                nonImportAuth))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("workspace_lifecycle_claim_fenced"));
    }

    private long seedClaimedImport(String importId, String sessionId, String stagingKey, long bytes) throws Exception {
        String reqJson = JSON.writeValueAsString(Map.of(
                "agentId", "qwen-code",
                "stagingKey", stagingKey,
                "uploadMode", "single_put",
                "expectedBytes", bytes,
                "workspaceId", WORKSPACE,
                "cwdRelative", "."));
        importStore.initiate(new InitiateCommand(
                importId, TENANT, ACTOR, WORKSPACE, "idem-" + importId,
                "sha256:" + importId, reqJson, System.currentTimeMillis() + 3_600_000L, 10));
        var binding = new ContextBinding(TENANT, WORKSPACE, 1L, "storage-0", ".", "cfg", 1L);
        importStore.startImport(TENANT, ACTOR, importId, new StartSessionSpec(
                sessionId, "qwen-code", "1", null, "Title", "default",
                "hosted-workspace-files/1", ACTOR, ACTOR, false, binding, "cfg", "pol",
                null, null, null, null, null, false, "sha256:s-" + importId, bytes, null));
        return importStore.claimDueImports("inst:boot-1", 60_000L, 1).getFirst().claimGeneration();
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
