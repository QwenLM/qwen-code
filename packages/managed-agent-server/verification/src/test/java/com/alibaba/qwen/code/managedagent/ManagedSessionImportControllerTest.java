package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.ManagedSessionImportController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionOptions;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.FailCommand;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionImportStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ResolvedBinding;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.WorkspaceSummary;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.SessionImportCoordinator;
import com.alibaba.qwen.code.managedagent.session.SessionImportService;
import com.alibaba.qwen.code.managedagent.session.SessionImportServiceTest;
import com.alibaba.qwen.code.managedagent.session.SessionImportStagingGc;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

class ManagedSessionImportControllerTest {
    private static final String TENANT = "tenant-imp-http";
    private static final String ACTOR = "actor-owner";
    private static final String OTHER_ACTOR = "actor-other";
    private static final String WORKSPACE_ID = "ws-imp-http";
    private static final String PUBLIC_BASE = "/v1/agents/session-imports";
    private static final String WEBSHELL_BASE = "/api/agent/web-shell/v1/session-imports";
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final OpenApiContract CONTRACT = OpenApiContract.load();

    private JdbcTemplate jdbc;
    private JdbcSessionImportStore importStore;
    private SessionImportServiceTest.InMemoryMultipartObjectStore objects;
    private ManagedWorkspaceRegistry workspaces;
    private SessionPolicyStore policyStore;
    private HarnessConnector harness;
    private ManagedAgentProperties properties;
    private SessionImportCoordinator coordinator;
    private SessionImportService service;
    private MockMvc mvc;

    @BeforeEach
    void setUp() throws Exception {
        var ds = new SingleConnectionDataSource(
                "jdbc:h2:mem:session-import-http-" + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "", true);
        ManagedSchema.initialize(ds);
        jdbc = new JdbcTemplate(ds);
        var txManager = new DataSourceTransactionManager(ds);

        properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setWorkspaceId("default-ws");
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getSessionImport().setEnabled(true);
        properties.getSessionImport().setSinglePutMaxBytes(1024L);
        properties.getSessionImport().setPartSizeBytes(1024);
        properties.getSessionImport().setMaxImportBytes(16 * 1024L);
        properties.getSessionImport().setMaxConcurrentPerTenant(2);

        objects = new SessionImportServiceTest.InMemoryMultipartObjectStore();
        importStore = new JdbcSessionImportStore(jdbc, txManager, JSON, objects, properties);
        workspaces = mock(ManagedWorkspaceRegistry.class);
        policyStore = mock(SessionPolicyStore.class);
        harness = mock(HarnessConnector.class);
        coordinator = mock(SessionImportCoordinator.class);
        var stagingGc = new SessionImportStagingGc(importStore, providerOf(objects), properties, JSON);

        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsModelSelection()).thenReturn(true);
        when(harness.supportsHostModelCatalog()).thenReturn(true);
        when(policyStore.modelOptions(anyString(), anyString(), anyBoolean(), anyBoolean())).thenReturn(List.of(
                new WebShellModelOption("qwen3-coder", "Qwen3 Coder")));
        allowWorkspace(WORKSPACE_ID);

        service = new SessionImportService(
                importStore,
                providerOf(objects),
                workspaces,
                providerOf(null),
                policyStore,
                harness,
                properties,
                new RequestDigests(),
                JSON,
                providerOf(coordinator),
                providerOf(stagingGc),
                txManager);
        mvc = MockMvcBuilders.standaloneSetup(new ManagedSessionImportController(service))
                .setControllerAdvice(new ApiExceptionHandler())
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .addFilters(new RequestIdFilter())
                .build();
    }

    @Test
    void publicSinglePutLifecycleValidatesOpenApiAndEnforcesActorIsolation() throws Exception {
        byte[] sourceBytes = "{\"uuid\":\"u1\",\"type\":\"user\",\"message\":{\"role\":\"user\",\"parts\":[{\"text\":\"hi\"}]}}\n"
                .getBytes(StandardCharsets.UTF_8);
        String createBody = JSON.writeValueAsString(Map.of(
                "agent_id", "qwen-code",
                "title", "Imported chat",
                "source_format", SessionImportService.SOURCE_FORMAT_V1,
                "expected_bytes", sourceBytes.length,
                "expected_sha256", DigestUtils.sha256Hex(sourceBytes),
                "hot_context_mode", SessionImportService.HOT_CONTEXT_MODE_AUTO));

        JsonNode created = performAndValidate("createSessionImport", 200,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "pub-single-1"), createBody);
        String importId = created.path("import_id").asText();
        assertThat(importId).startsWith("imp_");
        assertThat(created.path("state").asText()).isEqualTo("pending");
        assertThat(created.path("phase").asText()).isEqualTo("awaiting_upload");
        assertThat(created.has("session_id")).isFalse();
        assertThat(created.path("upload").path("mode").asText()).isEqualTo("single_put");
        assertThat(created.path("upload").path("part_count").asInt()).isEqualTo(1);
        assertThat(created.path("upload").path("urls")).hasSize(1);
        assertThat(created.path("upload").path("urls").get(0).path("part_number").asInt()).isEqualTo(1);

        // Idempotent replay returns the same import_id.
        JsonNode replayed = performAndValidate("createSessionImport", 200,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "pub-single-1"), createBody);
        assertThat(replayed.path("import_id").asText()).isEqualTo(importId);

        // Foreign actor gets 404 session_import_not_found on upload-urls, start, get, and cancel.
        JsonNode foreignUrls = performAndValidate("refreshSessionImportUploadUrls", 404,
                withActor(post(PUBLIC_BASE + "/{id}/upload-urls", importId), OTHER_ACTOR),
                "{\"part_numbers\":[1]}");
        assertThat(foreignUrls.path("error").path("code").asText()).isEqualTo("session_import_not_found");
        JsonNode foreignStart = performAndValidate("startSessionImport", 404,
                withActor(post(PUBLIC_BASE + "/{id}/start", importId), OTHER_ACTOR), null);
        assertThat(foreignStart.path("error").path("code").asText()).isEqualTo("session_import_not_found");
        JsonNode foreignCancel = performAndValidate("cancelSessionImport", 404,
                withActor(post(PUBLIC_BASE + "/{id}/cancel", importId), OTHER_ACTOR), null);
        assertThat(foreignCancel.path("error").path("code").asText()).isEqualTo("session_import_not_found");

        // Stage object bytes and start import with empty body.
        objects.putIfAbsent(stagingKeyOf(importId), sourceBytes);
        JsonNode started = performAndValidate("startSessionImport", 202,
                withActor(post(PUBLIC_BASE + "/{id}/start", importId), ACTOR), null);
        assertThat(started.path("state").asText()).isEqualTo("pending");
        assertThat(started.path("phase").asText()).isEqualTo("queued");
        assertThat(started.has("session_id")).isFalse();
        assertThat(started.path("progress").path("total_bytes").asLong()).isEqualTo(sourceBytes.length);
        verify(coordinator).wakePollers();

        // Creator can read; another actor gets 404 session_import_not_found.
        JsonNode polled = performAndValidate("getSessionImport", 200,
                withActor(get(PUBLIC_BASE + "/{id}", importId), ACTOR), null);
        assertThat(polled.path("phase").asText()).isEqualTo("queued");
        assertThat(polled.has("session_id")).isFalse();
        JsonNode foreignGet = performAndValidate("getSessionImport", 404,
                withActor(get(PUBLIC_BASE + "/{id}", importId), OTHER_ACTOR), null);
        assertThat(foreignGet.path("error").path("code").asText()).isEqualTo("session_import_not_found");

        // Complete through store with a structured report -> session_id and report become visible on GET.
        var claimedList = importStore.claimDueImports("harness-1:boot-1", 60_000L, 1);
        assertThat(claimedList).hasSize(1);
        var claimed = claimedList.getFirst();
        JsonNode report = JSON.readTree("{\"totalTurns\":1,\"hotBoundaryKind\":\"full_history\"}");
        importStore.complete(TENANT, importId, claimed.claimGeneration(), new CompleteCommand(
                DigestUtils.sha256Hex(sourceBytes), sourceBytes.length,
                "Imported chat", "user_override", 1, 0, "full_history", 0L, "0".repeat(64), report));
        JsonNode succeeded = performAndValidate("getSessionImport", 200,
                withActor(get(PUBLIC_BASE + "/{id}", importId), ACTOR), null);
        assertThat(succeeded.path("state").asText()).isEqualTo("succeeded");
        assertThat(succeeded.path("phase").asText()).isEqualTo("completed");
        assertThat(succeeded.path("session_id").asText()).isEqualTo(claimed.record().sessionId());
        assertThat(succeeded.path("progress").path("imported_turns").asInt()).isEqualTo(1);
        assertThat(succeeded.path("progress").path("total_turns").asInt()).isEqualTo(1);
        assertThat(succeeded.path("report").path("hotBoundaryKind").asText()).isEqualTo("full_history");

        // Fail another import with structured diagnostics and validate failed response against OpenAPI.
        JsonNode toFail = performAndValidate("createSessionImport", 200,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "pub-fail-1"), createBody);
        String failId = toFail.path("import_id").asText();
        objects.putIfAbsent(stagingKeyOf(failId), sourceBytes);
        performAndValidate("startSessionImport", 202,
                withActor(post(PUBLIC_BASE + "/{id}/start", failId), ACTOR), null);
        var failClaim = importStore.claimDueImports("harness-1:boot-1", 60_000L, 1).getFirst();
        JsonNode diagnostics = JSON.readTree("[{\"line\":1,\"code\":\"malformed_json\"}]");
        importStore.fail(TENANT, failId, failClaim.claimGeneration(), new FailCommand(
                "invalid_source_jsonl", "Malformed JSONL at line 1", false, diagnostics, 1, 0L));
        JsonNode failed = performAndValidate("getSessionImport", 200,
                withActor(get(PUBLIC_BASE + "/{id}", failId), ACTOR), null);
        assertThat(failed.path("state").asText()).isEqualTo("failed");
        assertThat(failed.path("phase").asText()).isEqualTo("failed");
        assertThat(failed.has("session_id")).isFalse();
        assertThat(failed.path("failure_code").asText()).isEqualTo("invalid_source_jsonl");
        assertThat(failed.path("failure_message").asText()).isEqualTo("Malformed JSONL at line 1");
        assertThat(failed.path("diagnostics")).hasSize(1);

        // Cancel an awaiting import over Public API.
        JsonNode second = performAndValidate("createSessionImport", 200,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "pub-cancel-1"), createBody);
        JsonNode cancelled = performAndValidate("cancelSessionImport", 200,
                withActor(post(PUBLIC_BASE + "/{id}/cancel", second.path("import_id").asText()), ACTOR), null);
        assertThat(cancelled.path("state").asText()).isEqualTo("cancelled");
        assertThat(cancelled.path("phase").asText()).isEqualTo("cancelled");
    }

    @Test
    void webShellMultipartLifecycleValidatesOpenApiAndEchoesRequestId() throws Exception {
        byte[] part1 = "a".repeat(1024).getBytes(StandardCharsets.UTF_8);
        byte[] part2 = "b".repeat(1024).getBytes(StandardCharsets.UTF_8);
        byte[] part3 = "c".repeat(452).getBytes(StandardCharsets.UTF_8);
        byte[] full = ("a".repeat(1024) + "b".repeat(1024) + "c".repeat(452)).getBytes(StandardCharsets.UTF_8);
        String createBody = JSON.writeValueAsString(Map.of(
                "requestId", "req-imp-create",
                "idempotencyKey", "ws-mp-1",
                "agentId", "qwen-code",
                "title", "Large WebShell chat",
                "workspace", Map.of("workspaceId", WORKSPACE_ID, "cwdRelative", "sub"),
                "modelId", "qwen3-coder",
                "approvalMode", "default",
                "sourceFormat", SessionImportService.SOURCE_FORMAT_V1,
                "expectedBytes", full.length));

        MockHttpServletResponse createRes = performRaw("createWebShellSessionImport", 200,
                withActor(post(WEBSHELL_BASE + "/create"), ACTOR), createBody);
        assertThat(createRes.getHeader(RequestIdFilter.HEADER)).isEqualTo("req-imp-create");
        JsonNode created = JSON.readTree(createRes.getContentAsString(StandardCharsets.UTF_8));
        String importId = created.path("importId").asText();
        assertThat(created.path("upload").path("mode").asText()).isEqualTo("multipart");
        assertThat(created.path("upload").path("partSizeBytes").asInt()).isEqualTo(1024);
        assertThat(created.path("upload").path("partCount").asInt()).isEqualTo(3);

        // Foreign actor gets 404 session_import_not_found across WebShell upload-urls, start, get, and cancel.
        JsonNode webForeignUrls = performAndValidate("refreshWebShellSessionImportUploadUrls", 404,
                withActor(post(WEBSHELL_BASE + "/upload-urls"), OTHER_ACTOR),
                JSON.writeValueAsString(Map.of("importId", importId, "partNumbers", List.of(1))));
        assertThat(webForeignUrls.path("error").path("code").asText()).isEqualTo("session_import_not_found");
        JsonNode webForeignStart = performAndValidate("startWebShellSessionImport", 404,
                withActor(post(WEBSHELL_BASE + "/start"), OTHER_ACTOR),
                JSON.writeValueAsString(Map.of("importId", importId)));
        assertThat(webForeignStart.path("error").path("code").asText()).isEqualTo("session_import_not_found");
        JsonNode webForeignGet = performAndValidate("getWebShellSessionImport", 404,
                withActor(post(WEBSHELL_BASE + "/get"), OTHER_ACTOR),
                JSON.writeValueAsString(Map.of("importId", importId)));
        assertThat(webForeignGet.path("error").path("code").asText()).isEqualTo("session_import_not_found");
        JsonNode webForeignCancel = performAndValidate("cancelWebShellSessionImport", 404,
                withActor(post(WEBSHELL_BASE + "/cancel"), OTHER_ACTOR),
                JSON.writeValueAsString(Map.of("importId", importId)));
        assertThat(webForeignCancel.path("error").path("code").asText()).isEqualTo("session_import_not_found");

        // Refresh part URLs for parts 2 and 3.
        String refreshBody = JSON.writeValueAsString(Map.of(
                "requestId", "req-imp-urls",
                "importId", importId,
                "partNumbers", List.of(3, 2)));
        MockHttpServletResponse refreshRes = performRaw("refreshWebShellSessionImportUploadUrls", 200,
                withActor(post(WEBSHELL_BASE + "/upload-urls"), ACTOR), refreshBody);
        assertThat(refreshRes.getHeader(RequestIdFilter.HEADER)).isEqualTo("req-imp-urls");
        JsonNode refreshed = JSON.readTree(refreshRes.getContentAsString(StandardCharsets.UTF_8));
        assertThat(refreshed.path("urls")).hasSize(2);
        assertThat(refreshed.path("urls").get(0).path("partNumber").asInt()).isEqualTo(2);
        assertThat(refreshed.path("urls").get(1).path("partNumber").asInt()).isEqualTo(3);

        // Upload multipart chunks into object store using the uploadId returned in the presigned URL.
        String stagingKey = stagingKeyOf(importId);
        String uploadId = extractUploadId(created.path("upload").path("urls").get(0).path("url").asText());
        String etag1 = "\"etag-ws-1\"";
        String etag2 = "\"etag-ws-2\"";
        String etag3 = "\"etag-ws-3\"";
        objects.putPart(stagingKey, uploadId, 1, part1, etag1);
        objects.putPart(stagingKey, uploadId, 2, part2, etag2);
        objects.putPart(stagingKey, uploadId, 3, part3, etag3);

        String startBody = JSON.writeValueAsString(Map.of(
                "requestId", "req-imp-start",
                "importId", importId,
                "parts", List.of(
                        Map.of("partNumber", 1, "etag", etag1),
                        Map.of("partNumber", 2, "etag", etag2),
                        Map.of("partNumber", 3, "etag", etag3)),
                "sha256", DigestUtils.sha256Hex(full)));
        MockHttpServletResponse startRes = performRaw("startWebShellSessionImport", 202,
                withActor(post(WEBSHELL_BASE + "/start"), ACTOR), startBody);
        assertThat(startRes.getHeader(RequestIdFilter.HEADER)).isEqualTo("req-imp-start");
        JsonNode started = JSON.readTree(startRes.getContentAsString(StandardCharsets.UTF_8));
        assertThat(started.path("phase").asText()).isEqualTo("queued");
        assertThat(started.has("sessionId")).isFalse();

        // WebShell get and cancel.
        MockHttpServletResponse getRes = performRaw("getWebShellSessionImport", 200,
                withActor(post(WEBSHELL_BASE + "/get"), ACTOR),
                JSON.writeValueAsString(Map.of("requestId", "req-imp-get", "importId", importId)));
        assertThat(getRes.getHeader(RequestIdFilter.HEADER)).isEqualTo("req-imp-get");
        assertThat(JSON.readTree(getRes.getContentAsString(StandardCharsets.UTF_8))
                .path("phase").asText()).isEqualTo("queued");

        MockHttpServletResponse cancelRes = performRaw("cancelWebShellSessionImport", 200,
                withActor(post(WEBSHELL_BASE + "/cancel"), ACTOR),
                JSON.writeValueAsString(Map.of("requestId", "req-imp-cancel", "importId", importId)));
        assertThat(cancelRes.getHeader(RequestIdFilter.HEADER)).isEqualTo("req-imp-cancel");
        assertThat(JSON.readTree(cancelRes.getContentAsString(StandardCharsets.UTF_8))
                .path("state").asText()).isEqualTo("cancelled");
    }

    @Test
    void publicMultipartUploadUrlsAndStartPartsValidateOpenApi() throws Exception {
        byte[] part1 = "x".repeat(1024).getBytes(StandardCharsets.UTF_8);
        byte[] part2 = "y".repeat(256).getBytes(StandardCharsets.UTF_8);
        byte[] full = ("x".repeat(1024) + "y".repeat(256)).getBytes(StandardCharsets.UTF_8);
        String createBody = JSON.writeValueAsString(Map.of(
                "agent_id", "qwen-code",
                "workspace", Map.of("workspace_id", WORKSPACE_ID, "cwd_relative", "."),
                "source_format", SessionImportService.SOURCE_FORMAT_V1,
                "expected_bytes", full.length));
        JsonNode created = performAndValidate("createSessionImport", 200,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "pub-mp-1"), createBody);
        String importId = created.path("import_id").asText();

        JsonNode refreshed = performAndValidate("refreshSessionImportUploadUrls", 200,
                withActor(post(PUBLIC_BASE + "/{id}/upload-urls", importId), ACTOR),
                "{\"part_numbers\":[1,2]}");
        assertThat(refreshed.path("mode").asText()).isEqualTo("multipart");
        assertThat(refreshed.path("urls")).hasSize(2);

        String stagingKey = stagingKeyOf(importId);
        String uploadId = extractUploadId(refreshed.path("urls").get(0).path("url").asText());
        String etag1 = "\"etag-pub-1\"";
        String etag2 = "\"etag-pub-2\"";
        objects.putPart(stagingKey, uploadId, 1, part1, etag1);
        objects.putPart(stagingKey, uploadId, 2, part2, etag2);
        String startBody = JSON.writeValueAsString(Map.of(
                "parts", List.of(
                        Map.of("part_number", 1, "etag", etag1),
                        Map.of("part_number", 2, "etag", etag2)),
                "sha256", DigestUtils.sha256Hex(full)));
        JsonNode started = performAndValidate("startSessionImport", 202,
                withActor(post(PUBLIC_BASE + "/{id}/start", importId), ACTOR), startBody);
        assertThat(started.path("phase").asText()).isEqualTo("queued");
    }

    @Test
    void enforcesAuthDisabledNullWorkspaceOversizeConcurrencyAndExpiryErrors() throws Exception {
        String validPublicCreate = "{\"agent_id\":\"qwen-code\",\"source_format\":\"qwen-chat-record-jsonl/1\","
                + "\"expected_bytes\":32}";

        // Anonymous -> 401 actor_required.
        JsonNode unauth = performAndValidate("createSessionImport", 401,
                post(PUBLIC_BASE).requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, null))
                        .header("Idempotency-Key", "anon-1"),
                validPublicCreate);
        assertThat(unauth.path("error").path("code").asText()).isEqualTo("actor_required");

        // Missing Idempotency-Key on Public create -> 400.
        performAndValidate("createSessionImport", 400,
                withActor(post(PUBLIC_BASE), ACTOR), validPublicCreate);

        // Explicit workspace: null -> 400 invalid_request on both surfaces.
        JsonNode pubNullWs = performAndValidate("createSessionImport", 400,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "null-ws-pub"),
                "{\"agent_id\":\"qwen-code\",\"workspace\":null,"
                        + "\"source_format\":\"qwen-chat-record-jsonl/1\",\"expected_bytes\":32}");
        assertThat(pubNullWs.path("error").path("code").asText()).isEqualTo("invalid_request");
        JsonNode webNullWs = performAndValidate("createWebShellSessionImport", 400,
                withActor(post(WEBSHELL_BASE + "/create"), ACTOR),
                "{\"idempotencyKey\":\"null-ws-web\",\"agentId\":\"qwen-code\",\"workspace\":null,"
                        + "\"sourceFormat\":\"qwen-chat-record-jsonl/1\",\"expectedBytes\":32}");
        assertThat(webNullWs.path("error").path("code").asText()).isEqualTo("invalid_request");

        // Oversize (>256) and control-character titles are rejected before upload (aligned with 256-char title policy).
        assertThat(CONTRACT.node("/components/schemas/SessionImportCreateRequest/properties/title/maxLength").asInt())
                .isEqualTo(256);
        assertThat(CONTRACT.node("/components/schemas/WebShellSessionImportCreateRequest/properties/title/maxLength")
                .asInt()).isEqualTo(256);
        performAndValidate("createSessionImport", 400,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "title-too-long"),
                JSON.writeValueAsString(Map.of(
                        "agent_id", "qwen-code",
                        "title", "x".repeat(257),
                        "source_format", SessionImportService.SOURCE_FORMAT_V1,
                        "expected_bytes", 32)));
        JsonNode controlTitle = performAndValidate("createSessionImport", 400,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "title-control"),
                JSON.writeValueAsString(Map.of(
                        "agent_id", "qwen-code",
                        "title", "line1\nline2",
                        "source_format", SessionImportService.SOURCE_FORMAT_V1,
                        "expected_bytes", 32)));
        assertThat(controlTitle.path("error").path("code").asText()).isEqualTo("invalid_title");

        // Oversize -> 413 import_file_too_large.
        JsonNode oversize = performAndValidate("createSessionImport", 413,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "oversize-1"),
                "{\"agent_id\":\"qwen-code\",\"source_format\":\"qwen-chat-record-jsonl/1\","
                        + "\"expected_bytes\":999999}");
        assertThat(oversize.path("error").path("code").asText()).isEqualTo("import_file_too_large");

        // Feature disabled -> 409 session_import_disabled.
        properties.getSessionImport().setEnabled(false);
        JsonNode disabled = performAndValidate("createWebShellSessionImport", 409,
                withActor(post(WEBSHELL_BASE + "/create"), ACTOR),
                "{\"idempotencyKey\":\"disabled-1\",\"agentId\":\"qwen-code\","
                        + "\"sourceFormat\":\"qwen-chat-record-jsonl/1\",\"expectedBytes\":32}");
        assertThat(disabled.path("error").path("code").asText()).isEqualTo("session_import_disabled");
        properties.getSessionImport().setEnabled(true);

        // Concurrency cap (maxConcurrentPerTenant = 2) -> 3rd gets 429.
        JsonNode first = performAndValidate("createSessionImport", 200,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "conc-1"),
                "{\"agent_id\":\"qwen-code\",\"source_format\":\"qwen-chat-record-jsonl/1\","
                        + "\"expected_bytes\":2048}");
        performAndValidate("createSessionImport", 200,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "conc-2"), validPublicCreate);
        JsonNode capped = performAndValidate("createSessionImport", 429,
                withActor(post(PUBLIC_BASE), ACTOR).header("Idempotency-Key", "conc-3"), validPublicCreate);
        assertThat(capped.path("error").path("code").asText()).isEqualTo("session_import_concurrency_limit");

        // Expired upload deadline -> 410 session_import_expired on upload-urls and start.
        String expiredId = first.path("import_id").asText();
        jdbc.update("UPDATE ma_operation SET deadline = 1 WHERE tenant_id = ? AND operation_id = ?",
                TENANT, expiredId);
        JsonNode expiredUrls = performAndValidate("refreshSessionImportUploadUrls", 410,
                withActor(post(PUBLIC_BASE + "/{id}/upload-urls", expiredId), ACTOR),
                "{\"part_numbers\":[1]}");
        assertThat(expiredUrls.path("error").path("code").asText()).isEqualTo("session_import_expired");
        JsonNode expiredStart = performAndValidate("startSessionImport", 410,
                withActor(post(PUBLIC_BASE + "/{id}/start", expiredId), ACTOR),
                "{\"parts\":[{\"part_number\":1,\"etag\":\"e1\"},{\"part_number\":2,\"etag\":\"e2\"}]}");
        assertThat(expiredStart.path("error").path("code").asText()).isEqualTo("session_import_expired");
    }

    @Test
    void webShellSessionOptionsAdvertisesSessionImportSupported() {
        AgentStateStore stateStore = mock(AgentStateStore.class);
        HarnessCoordinator harnessCoordinator = mock(HarnessCoordinator.class);
        when(stateStore.workspaceSessionOptions(TENANT, "qwen-code")).thenReturn(
                new WebShellSessionOptions("default", List.of("default", "auto-edit", "yolo"),
                        true, false, false, false, false, List.of()));
        when(stateStore.workspaceShellEnabled()).thenReturn(true);
        when(stateStore.workspaceFilesEnabled()).thenReturn(true);
        when(stateStore.modelOptions(anyString(), anyString(), anyBoolean(), anyBoolean())).thenReturn(List.of());

        var managedAgentService = new ManagedAgentService(
                stateStore, new RequestDigests(), harnessCoordinator, harness, workspaces, mock(HarnessRules.class));
        assertThat(managedAgentService.queryWebShellSessionOptions(TENANT, ACTOR, "qwen-code")
                .sessionImportSupported()).isFalse();

        managedAgentService.setSessionImports(service);
        WebShellSessionOptions enabledOptions =
                managedAgentService.queryWebShellSessionOptions(TENANT, ACTOR, "qwen-code");
        assertThat(enabledOptions.sessionImportSupported()).isTrue();
        assertThat(CONTRACT.validate("/components/schemas/WebShellSessionOptions",
                JSON.valueToTree(enabledOptions))).isEmpty();

        properties.getSessionImport().setEnabled(false);
        WebShellSessionOptions disabledOptions =
                managedAgentService.queryWebShellSessionOptions(TENANT, ACTOR, "qwen-code");
        assertThat(disabledOptions.sessionImportSupported()).isFalse();
        assertThat(CONTRACT.validate("/components/schemas/WebShellSessionOptions",
                JSON.valueToTree(disabledOptions))).isEmpty();
    }

    @Test
    void enabledSpringContextAdvertisesSessionImportSupportedOverHttp() throws Exception {
        var backingObjects = new SessionImportServiceTest.InMemoryMultipartObjectStore();
        List<String> args = List.of(
                "--server.address=127.0.0.1",
                "--server.port=0",
                "--spring.datasource.url=jdbc:h2:mem:session-import-opts-" + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
                "--spring.datasource.driver-class-name=org.h2.Driver",
                "--spring.datasource.username=sa",
                "--spring.datasource.password=",
                "--qwen.managed-agent.trusted-actor-header=X-Test-Actor",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.workspace-id=" + WORKSPACE_ID,
                "--qwen.managed-agent.session-resources.enabled=true",
                "--qwen.managed-agent.session-import.enabled=true");
        var app = new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(ctx -> ((GenericApplicationContext) ctx)
                        .registerBean(ToolPublicationObjectStore.class, () -> backingObjects));
        try (ServletWebServerApplicationContext spring =
                     (ServletWebServerApplicationContext) app.run(args.toArray(String[]::new))) {
            int port = spring.getWebServer().getPort();
            HttpClient client = HttpClient.newHttpClient();
            HttpRequest request = HttpRequest.newBuilder()
                    .uri(URI.create("http://127.0.0.1:" + port + "/api/agent/web-shell/v1/session-options/query"))
                    .header("Content-Type", MediaType.APPLICATION_JSON_VALUE)
                    .header(TenantContextFilter.HEADER, TENANT)
                    .header("X-Test-Actor", ACTOR)
                    .POST(HttpRequest.BodyPublishers.ofString("{\"agentId\":\"qwen-code\"}"))
                    .build();
            HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
            assertThat(response.statusCode()).isEqualTo(200);
            JsonNode body = JSON.readTree(response.body());
            assertThat(body.path("sessionImportSupported").isBoolean()).isTrue();
            assertThat(body.path("sessionImportSupported").asBoolean()).isTrue();
            assertThat(CONTRACT.validate("/components/schemas/WebShellSessionOptions", body)).isEmpty();
        }
    }

    private JsonNode performAndValidate(String operationId, int expectedStatus,
            MockHttpServletRequestBuilder builder, String body) throws Exception {
        MockHttpServletResponse response = performRaw(operationId, expectedStatus, builder, body);
        return JSON.readTree(response.getContentAsString(StandardCharsets.UTF_8));
    }

    private MockHttpServletResponse performRaw(String operationId, int expectedStatus,
            MockHttpServletRequestBuilder builder, String body) throws Exception {
        OpenApiContract.Operation operation = CONTRACT.operation(operationId);
        if (body != null) {
            builder.contentType(MediaType.APPLICATION_JSON).content(body);
            if (expectedStatus < 300) {
                String reqPointer = CONTRACT.requestPointer(operation);
                assertThat(reqPointer).as("request schema for %s", operationId).isNotNull();
                assertThat(CONTRACT.validate(reqPointer, JSON.readTree(body)))
                        .as("request validation for %s", operationId).isEmpty();
            }
        }
        MockHttpServletResponse response = mvc.perform(builder).andReturn().getResponse();
        String content = response.getContentAsString(StandardCharsets.UTF_8);
        assertThat(response.getStatus())
                .as("%s status (body=%s)", operationId, content)
                .isEqualTo(expectedStatus);
        if (expectedStatus < 300) {
            assertThat(response.getHeader("Cache-Control"))
                    .as("%s Cache-Control", operationId)
                    .contains("private", "no-store");
        }
        String resPointer = CONTRACT.responsePointer(operation, expectedStatus);
        assertThat(resPointer).as("%s response %d declared", operationId, expectedStatus).isNotNull();
        String schemaPointer = resPointer + "/content/application~1json/schema";
        assertThat(CONTRACT.validate(schemaPointer, JSON.readTree(content)))
                .as("response validation for %s %d (%s)", operationId, expectedStatus, content)
                .isEmpty();
        return response;
    }

    private String stagingKeyOf(String importId) throws Exception {
        var record = importStore.findById(TENANT, importId).orElseThrow();
        return JSON.readTree(record.requestJson()).path("stagingKey").asText();
    }

    private static String extractUploadId(String presignedUrl) {
        int start = presignedUrl.indexOf("uploadId=");
        assertThat(start).as("uploadId query param in %s", presignedUrl).isGreaterThanOrEqualTo(0);
        int valueStart = start + "uploadId=".length();
        int end = presignedUrl.indexOf('&', valueStart);
        return end < 0 ? presignedUrl.substring(valueStart) : presignedUrl.substring(valueStart, end);
    }

    private MockHttpServletRequestBuilder withActor(MockHttpServletRequestBuilder builder, String actorId) {
        return builder.requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext(TENANT, actorId));
    }

    private void allowWorkspace(String workspaceId) {
        when(workspaces.findReadable(TENANT, ACTOR, workspaceId))
                .thenReturn(new WorkspaceSummary(workspaceId, "Workspace", "ACTIVE", true));
        when(workspaces.resolveForCreation(TENANT, ACTOR, new WorkspaceSelection(workspaceId, ".")))
                .thenReturn(new ResolvedBinding(
                        new ContextBinding(TENANT, workspaceId, 1L, "storage-1", ".", "cfg", 1L), "cfg", "pol"));
        when(workspaces.resolveForCreation(TENANT, ACTOR, new WorkspaceSelection(workspaceId, "sub")))
                .thenReturn(new ResolvedBinding(
                        new ContextBinding(TENANT, workspaceId, 1L, "storage-1", "sub", "cfg", 1L), "cfg", "pol"));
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
