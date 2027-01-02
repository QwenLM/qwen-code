package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionImportStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore.DefinitionRevision;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ResolvedBinding;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.WorkspaceSummary;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.ImportView;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.InitiateRequest;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.InitiateView;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.StartPart;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.StartRequest;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.StartView;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.UploadPlan;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

public class SessionImportServiceTest {
    private static final String TENANT = "tenant-imp-svc";
    private static final String ACTOR = "actor-1";
    private static final String WORKSPACE_ID = "ws-imp-1";
    private static final ObjectMapper JSON = new ObjectMapper();

    private JdbcTemplate jdbc;
    private JdbcSessionImportStore importStore;
    private InMemoryMultipartObjectStore objects;
    private ManagedWorkspaceRegistry workspaces;
    private ManagedAgentDefinitionStore definitions;
    private SessionPolicyStore policyStore;
    private HarnessConnector harness;
    private ManagedAgentProperties properties;
    private SessionImportCoordinator coordinator;
    private SessionImportStagingGc stagingGc;
    private SessionImportService service;
    private Clock clock;

    @BeforeEach
    void setUp() throws Exception {
        var ds = new SingleConnectionDataSource(
                "jdbc:h2:mem:session-import-svc-" + UUID.randomUUID()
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

        objects = new InMemoryMultipartObjectStore();
        importStore = new JdbcSessionImportStore(jdbc, txManager, JSON, objects, properties);
        workspaces = mock(ManagedWorkspaceRegistry.class);
        definitions = mock(ManagedAgentDefinitionStore.class);
        policyStore = mock(SessionPolicyStore.class);
        harness = mock(HarnessConnector.class);
        coordinator = mock(SessionImportCoordinator.class);
        stagingGc = new SessionImportStagingGc(importStore, providerOf(objects), properties, JSON);
        clock = Clock.fixed(Instant.ofEpochMilli(System.currentTimeMillis()), ZoneOffset.UTC);

        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsModelSelection()).thenReturn(true);
        when(harness.supportsHostModelCatalog()).thenReturn(true);
        when(policyStore.modelOptions(anyString(), anyString(), anyBoolean(), anyBoolean())).thenReturn(List.of(
                new WebShellModelOption("qwen3-coder", "Qwen3 Coder")));
        allowWorkspace(WORKSPACE_ID, true);

        service = new SessionImportService(
                importStore,
                providerOf(objects),
                workspaces,
                providerOf(definitions),
                policyStore,
                harness,
                properties,
                new RequestDigests(),
                JSON,
                providerOf(coordinator),
                providerOf(stagingGc),
                clock);
    }

    @Test
    void rejectsWhenDisabledOrMissingObjectStorage() {
        properties.getSessionImport().setEnabled(false);
        assertThat(service.isAvailable()).isFalse();
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "k-disabled",
                singlePutRequest(100, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("session_import_disabled");
                });

        properties.getSessionImport().setEnabled(true);
        var noObjectsService = new SessionImportService(
                importStore, providerOf(null), workspaces, providerOf(definitions),
                policyStore, harness, properties, new RequestDigests(), JSON,
                providerOf(coordinator), providerOf(stagingGc), clock);
        assertThat(noObjectsService.isAvailable()).isFalse();
        assertThatThrownBy(() -> noObjectsService.initiate(TENANT, ACTOR, "k-no-oss",
                singlePutRequest(100, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(503);
                    assertThat(ex.getCode()).isEqualTo("session_import_unavailable");
                });
    }

    @Test
    void singlePutLifecycleReplayStartAndSessionVisibility() throws Exception {
        byte[] payload = "{\"type\":\"user\"}\n".repeat(10).getBytes(StandardCharsets.UTF_8);
        String sha256 = DigestUtils.sha256Hex(payload);

        InitiateView created = service.initiate(TENANT, ACTOR, "idem-single-1",
                singlePutRequest(payload.length, sha256));
        assertThat(created.replayed()).isFalse();
        assertThat(created.view().state()).isEqualTo("pending");
        assertThat(created.view().phase()).isEqualTo("awaiting_upload");
        assertThat(created.view().sessionId()).isNull();
        assertThat(created.view().upload()).isNotNull();
        assertThat(created.view().upload().mode()).isEqualTo("single_put");
        assertThat(created.view().upload().partCount()).isEqualTo(1);
        assertThat(created.view().upload().urls()).hasSize(1);

        // No ma_session row exists before start.
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isZero();

        // Same Idempotency-Key + same payload replays cleanly with fresh upload URL.
        InitiateView replayed = service.initiate(TENANT, ACTOR, "idem-single-1",
                singlePutRequest(payload.length, sha256));
        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.view().importId()).isEqualTo(created.view().importId());

        // Same Idempotency-Key + different payload conflicts (409).
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-single-1",
                singlePutRequest(payload.length + 1, sha256)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getStatus()).isEqualTo(409));

        // Starting before uploading fails with 400 import_source_not_uploaded.
        String importId = created.view().importId();
        assertThatThrownBy(() -> service.start(TENANT, ACTOR, importId, new StartRequest(null, sha256)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_source_not_uploaded"));

        // Upload wrong byte size -> 400 import_source_size_mismatch.
        String stagingKey = stagingKeyOf(importId);
        objects.putIfAbsent(stagingKey, new byte[payload.length - 1]);
        assertThatThrownBy(() -> service.start(TENANT, ACTOR, importId, new StartRequest(null, sha256)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_source_size_mismatch"));

        // Upload exact payload and start.
        objects.replaceForTest(stagingKey, payload);
        StartView started = service.start(TENANT, ACTOR, importId, new StartRequest(null, sha256));
        assertThat(started.replayed()).isFalse();
        assertThat(started.view().phase()).isEqualTo("queued");
        // sessionId remains hidden until SUCCEEDED.
        assertThat(started.view().sessionId()).isNull();
        verify(coordinator).wakePollers();

        // Cross-tenant and cross-actor access returns 404 without leaking existence.
        assertThatThrownBy(() -> service.get("other-tenant", ACTOR, importId))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("session_import_not_found"));
        assertThatThrownBy(() -> service.get(TENANT, "other-actor", importId))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("session_import_not_found"));

        // Idempotent start replay succeeds even after staging object is later removed.
        objects.deleteIfPresent(stagingKey);
        StartView startReplay = service.start(TENANT, ACTOR, importId, new StartRequest(null, sha256));
        assertThat(startReplay.replayed()).isTrue();

        // Complete via store and verify get() now exposes sessionId and report.
        var claimed = importStore.claimDueImports("inst:boot", 60_000L, 1).getFirst();
        importStore.complete(TENANT, importId, claimed.claimGeneration(), new CompleteCommand(
                sha256, payload.length, "Imported Chat", "auto", 1, 0, "full_history",
                0L, null, JSON.createObjectNode().put("hotTurns", 1)));
        ImportView done = service.get(TENANT, ACTOR, importId);
        assertThat(done.state()).isEqualTo("succeeded");
        assertThat(done.phase()).isEqualTo("completed");
        assertThat(done.sessionId()).isEqualTo(claimed.record().sessionId());
        assertThat(done.report().path("hotTurns").asInt()).isEqualTo(1);
    }

    @Test
    void multipartLifecycleAbortsOrphanOnReplayRefreshesUrlsAndAssemblesParts() throws Exception {
        byte[] part1 = new byte[1024];
        byte[] part2 = new byte[1024];
        byte[] part3 = new byte[512];
        Arrays.fill(part1, (byte) 'a');
        Arrays.fill(part2, (byte) 'b');
        Arrays.fill(part3, (byte) 'c');
        long totalBytes = part1.length + part2.length + part3.length;

        InitiateRequest req = new InitiateRequest(
                "qwen-code", "1", "Multipart Session", new WorkspaceSelection(WORKSPACE_ID, "."),
                "qwen3-coder", "default", SessionImportService.SOURCE_FORMAT_V1,
                totalBytes, null, SessionImportService.HOT_CONTEXT_MODE_AUTO);
        InitiateView initiated = service.initiate(TENANT, ACTOR, "idem-mp-1", req);
        assertThat(initiated.view().upload().mode()).isEqualTo("multipart");
        assertThat(initiated.view().upload().partCount()).isEqualTo(3);
        assertThat(initiated.view().upload().urls()).hasSize(3);
        assertThat(objects.abortedUploads.get()).isZero();

        // Replaying initiate creates a speculative multipart upload and must immediately abort the unused duplicate.
        String importId = initiated.view().importId();
        String key = stagingKeyOf(importId);
        String uploadId = uploadIdOf(importId);
        InitiateView replayed = service.initiate(TENANT, ACTOR, "idem-mp-1", req);
        assertThat(replayed.replayed()).isTrue();
        assertThat(objects.abortedUploads.get()).isEqualTo(1);
        assertThat(objects.abortedUploadKeys).doesNotContain(key + "#" + uploadId);
        assertThat(replayed.view().upload().urls())
                .allSatisfy(url -> assertThat(url.url()).contains("uploadId=" + uploadId));

        UploadPlan refreshed = service.refreshUploadUrls(TENANT, ACTOR, importId, List.of(3, 1, 3));
        assertThat(refreshed.urls()).extracting(SessionImportService.UploadUrl::partNumber)
                .containsExactly(1, 3);

        // Reject out-of-range part numbers.
        assertThatThrownBy(() -> service.refreshUploadUrls(TENANT, ACTOR, importId, List.of(4)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("invalid_part_numbers"));

        // Stage the 3 parts and complete via start().
        objects.putPart(key, uploadId, 1, part1, "etag-1");
        objects.putPart(key, uploadId, 2, part2, "etag-2");
        objects.putPart(key, uploadId, 3, part3, "etag-3");

        StartView started = service.start(TENANT, ACTOR, importId, new StartRequest(List.of(
                new StartPart(2, "etag-2"),
                new StartPart(1, "etag-1"),
                new StartPart(3, "etag-3")), null));
        assertThat(started.replayed()).isFalse();
        assertThat(started.view().phase()).isEqualTo("queued");
        assertThat(objects.objectSize(key)).isEqualTo(totalBytes);
        byte[] expectedAssembled = new byte[(int) totalBytes];
        System.arraycopy(part1, 0, expectedAssembled, 0, part1.length);
        System.arraycopy(part2, 0, expectedAssembled, part1.length, part2.length);
        System.arraycopy(part3, 0, expectedAssembled, part1.length + part2.length, part3.length);
        assertThat(objects.blobs.get(key)).isEqualTo(expectedAssembled);
    }

    @Test
    void refreshUploadUrlsSupportsSinglePutWithinLiveWindow() {
        InitiateView initiated = service.initiate(TENANT, ACTOR, "idem-single-refresh",
                singlePutRequest(256L, null));
        String importId = initiated.view().importId();

        UploadPlan refreshed = service.refreshUploadUrls(TENANT, ACTOR, importId, List.of(1));
        assertThat(refreshed.mode()).isEqualTo(SessionImportService.UPLOAD_MODE_SINGLE_PUT);
        assertThat(refreshed.partCount()).isEqualTo(1);
        assertThat(refreshed.urls()).hasSize(1);
        assertThat(refreshed.urls().getFirst().partNumber()).isEqualTo(1);
        assertThat(refreshed.urls().getFirst().expiresAt()).isLessThanOrEqualTo(initiated.view().expiresAt());

        UploadPlan refreshedEmpty = service.refreshUploadUrls(TENANT, ACTOR, importId, List.of());
        assertThat(refreshedEmpty.urls()).hasSize(1);

        assertThatThrownBy(() -> service.refreshUploadUrls(TENANT, ACTOR, importId, List.of(2)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("invalid_part_numbers"));
    }

    @Test
    void startAllowsBuiltInAgentRevisionBumpWithoutExplicitClientRevision() throws Exception {
        properties.setAgentRevision("1");
        byte[] payload = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        InitiateView initiated = service.initiate(TENANT, ACTOR, "idem-rev-bump", new InitiateRequest(
                "qwen-code", null, "Built-in Revision Bump", new WorkspaceSelection(WORKSPACE_ID, "."),
                null, "default", SessionImportService.SOURCE_FORMAT_V1, payload.length, null, null));
        String importId = initiated.view().importId();
        objects.putIfAbsent(stagingKeyOf(importId), payload);

        // Deployment bumps agentRevision between initiate and start.
        properties.setAgentRevision("2");
        StartView started = service.start(TENANT, ACTOR, importId, new StartRequest(null, null));
        assertThat(started.view().phase()).isEqualTo("queued");
        ImportRecord record = importStore.findById(TENANT, importId).orElseThrow();
        assertThat(jdbc.queryForObject(
                "SELECT agent_revision FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, record.sessionId())).isEqualTo("2");
    }

    @Test
    void startRevalidatesWorkspacePermissionAgainstToctouRevocation() throws Exception {
        byte[] payload = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        InitiateView initiated = service.initiate(TENANT, ACTOR, "idem-toctou-1",
                singlePutRequest(payload.length, null));
        String importId = initiated.view().importId();
        objects.putIfAbsent(stagingKeyOf(importId), payload);

        // Revoke canCreateSession between initiate and start.
        allowWorkspace(WORKSPACE_ID, false);
        assertThatThrownBy(() -> service.start(TENANT, ACTOR, importId, new StartRequest(null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(403);
                    assertThat(ex.getCode()).isEqualTo("workspace_forbidden");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isZero();
    }

    @Test
    void cancelAbortsMultipartDeletesStagingAndMarksCleaned() throws Exception {
        InitiateRequest req = new InitiateRequest(
                "qwen-code", "1", null, null, null, null,
                SessionImportService.SOURCE_FORMAT_V1, 2048L, null, null);
        InitiateView initiated = service.initiate(TENANT, ACTOR, "idem-cancel-1", req);
        String importId = initiated.view().importId();
        String key = stagingKeyOf(importId);

        ImportView cancelled = service.cancel(TENANT, ACTOR, importId);
        assertThat(cancelled.state()).isEqualTo("cancelled");
        assertThat(cancelled.phase()).isEqualTo("cancelled");
        assertThat(objects.abortedUploads.get()).isEqualTo(1);
        assertThat(objects.deletedKeys).contains(key);
        assertThat(importStore.findStagingCleanupCandidates(10)).isEmpty();
    }

    @Test
    void supportsCustomAgentDefinitionAndRejectsInvalidModelOrApprovalMode() throws Exception {
        String defJson = "{\"instructions\":\"You are a test agent.\","
                + "\"permission_policy\":{\"approval_mode\":\"default\"},"
                + "\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\"hosted-workspace-files/1\"}]}";
        when(definitions.latest(TENANT, "custom-agent")).thenReturn(Optional.of(
                new DefinitionRevision("custom-agent", 3L, "d".repeat(64), defJson, 100L)));
        when(definitions.find(TENANT, "custom-agent", 3L)).thenReturn(Optional.of(
                new DefinitionRevision("custom-agent", 3L, "d".repeat(64), defJson, 100L)));

        // Unknown catalog model rejected.
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-bad-model", new InitiateRequest(
                "qwen-code", "1", null, new WorkspaceSelection(WORKSPACE_ID, "."),
                "unknown-model", "default", SessionImportService.SOURCE_FORMAT_V1, 128L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode()).isEqualTo("invalid_model_id"));

        // Custom AgentDefinition cannot override compiled approvalMode.
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-bad-approval", new InitiateRequest(
                "custom-agent", null, null, new WorkspaceSelection(WORKSPACE_ID, "."),
                null, "yolo", SessionImportService.SOURCE_FORMAT_V1, 128L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("invalid_approval_mode"));

        // Disallowed external workspace is rejected rather than falling back to hosted profiles.
        var extBinding = new ContextBinding(TENANT, "ws-ext-blocked", 1L, "ext-0", ".", "cfg", 1L);
        when(workspaces.findReadable(TENANT, ACTOR, "ws-ext-blocked")).thenReturn(
                new WorkspaceSummary("ws-ext-blocked", "Ext", "ACTIVE", true));
        when(workspaces.resolveForCreation(TENANT, ACTOR, new WorkspaceSelection("ws-ext-blocked", ".")))
                .thenReturn(new ResolvedBinding(extBinding, "cfg", "pol"));
        when(workspaces.isExternal(extBinding)).thenReturn(true);
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-ext-blocked", new InitiateRequest(
                "qwen-code", "1", null, new WorkspaceSelection("ws-ext-blocked", "."),
                null, null, SessionImportService.SOURCE_FORMAT_V1, 64L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("workspace_execution_unavailable");
                });

        // External workspace with shell allowed rejects custom non-external definition and default yolo mode.
        when(workspaces.externalFilesAllowed(extBinding)).thenReturn(true);
        when(workspaces.externalShellAllowed(extBinding)).thenReturn(true);
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-ext-custom", new InitiateRequest(
                "custom-agent", null, null, new WorkspaceSelection("ws-ext-blocked", "."),
                null, null, SessionImportService.SOURCE_FORMAT_V1, 64L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("workspace_execution_unavailable");
                });
        properties.getHarness().setApprovalMode("yolo");
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(false);
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-ext-yolo", new InitiateRequest(
                "qwen-code", "1", null, new WorkspaceSelection("ws-ext-blocked", "."),
                null, null, SessionImportService.SOURCE_FORMAT_V1, 64L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("workspace_execution_unavailable");
                });
        // Explicit asking approval mode succeeds on external shell workspace.
        InitiateView extShellOk = service.initiate(TENANT, ACTOR, "idem-ext-default-ok", new InitiateRequest(
                "qwen-code", "1", null, new WorkspaceSelection("ws-ext-blocked", "."),
                null, "default", SessionImportService.SOURCE_FORMAT_V1, 64L, null, null));
        assertThat(extShellOk.view().phase()).isEqualTo("awaiting_upload");
        properties.getHarness().setApprovalMode("default");
        service.cancel(TENANT, ACTOR, extShellOk.view().importId());

        // External shell explicit non-asking mode (yolo) is rejected when supportsExternalShellApprovalSelection is false,
        // accepted for built-in qwen-code when true, and still rejected for pinned custom definitions even when true.
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-ext-yolo-explicit-denied", new InitiateRequest(
                "qwen-code", "1", null, new WorkspaceSelection("ws-ext-blocked", "."),
                null, "yolo", SessionImportService.SOURCE_FORMAT_V1, 64L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("invalid_approval_mode");
                });
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(true);
        InitiateView extYoloOk = service.initiate(TENANT, ACTOR, "idem-ext-yolo-allowed", new InitiateRequest(
                "qwen-code", "1", null, new WorkspaceSelection("ws-ext-blocked", "."),
                null, "yolo", SessionImportService.SOURCE_FORMAT_V1, 64L, null, null));
        assertThat(extYoloOk.view().phase()).isEqualTo("awaiting_upload");
        service.cancel(TENANT, ACTOR, extYoloOk.view().importId());

        properties.setDefinitionToolProfiles(List.of(
                WorkspaceToolProfiles.FILES, WorkspaceToolProfiles.EXTERNAL_SHELL));
        String extPinnedYoloDef = "{\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\""
                + WorkspaceToolProfiles.EXTERNAL_SHELL + "\"}],"
                + "\"permission_policy\":{\"approval_mode\":\"yolo\"}}";
        when(definitions.latest(TENANT, "custom-ext-yolo")).thenReturn(Optional.of(
                new DefinitionRevision("custom-ext-yolo", 1L, "d".repeat(64), extPinnedYoloDef, 100L)));
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-ext-pinned-yolo-denied", new InitiateRequest(
                "custom-ext-yolo", null, null, new WorkspaceSelection("ws-ext-blocked", "."),
                null, null, SessionImportService.SOURCE_FORMAT_V1, 64L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("workspace_execution_unavailable");
                });
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(false);
        properties.setDefinitionToolProfiles(List.of(WorkspaceToolProfiles.FILES));

        // Valid custom AgentDefinition initiates and starts cleanly.
        InitiateView ok = service.initiate(TENANT, ACTOR, "idem-custom-ok", new InitiateRequest(
                "custom-agent", null, "Custom", new WorkspaceSelection(WORKSPACE_ID, "."),
                null, "default", SessionImportService.SOURCE_FORMAT_V1, 64L, null, null));
        byte[] payload = new byte[64];
        Arrays.fill(payload, (byte) 'x');
        objects.putIfAbsent(stagingKeyOf(ok.view().importId()), payload);
        StartView started = service.start(TENANT, ACTOR, ok.view().importId(), new StartRequest(null, null));
        assertThat(started.view().phase()).isEqualTo("queued");
    }

    @Test
    void externalShellImportAdmitsBuiltInYoloAndRefusesPinnedDefinitions() {
        var extBinding = new ContextBinding(TENANT, "ws-ext-shell", 1L, "ext-1", ".", "cfg", 1L);
        when(workspaces.findReadable(TENANT, ACTOR, "ws-ext-shell")).thenReturn(
                new WorkspaceSummary("ws-ext-shell", "Ext", "ACTIVE", true));
        when(workspaces.resolveForCreation(TENANT, ACTOR, new WorkspaceSelection("ws-ext-shell", ".")))
                .thenReturn(new ResolvedBinding(extBinding, "cfg", "pol"));
        when(workspaces.isExternal(extBinding)).thenReturn(true);
        when(workspaces.externalShellAllowed(extBinding)).thenReturn(true);
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(true);
        properties.getHarness().setApprovalMode("yolo");

        InitiateView builtIn = service.initiate(TENANT, ACTOR, "ext-shell-built-in-yolo", new InitiateRequest(
                "qwen-code", "1", null, new WorkspaceSelection("ws-ext-shell", "."),
                null, null, SessionImportService.SOURCE_FORMAT_V1, 64L, null, null));
        assertThat(builtIn.view().phase()).isEqualTo("awaiting_upload");

        String shellDefinition = "{\"instructions\":\"You are a shell agent.\","
                + "\"permission_policy\":{\"approval_mode\":\"yolo\"},"
                + "\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\""
                + WorkspaceToolProfiles.EXTERNAL_SHELL + "\"}]}";
        when(definitions.latest(TENANT, "shell-agent")).thenReturn(Optional.of(
                new DefinitionRevision("shell-agent", 2L, "e".repeat(64), shellDefinition, 100L)));
        properties.setDefinitionToolProfiles(List.of(WorkspaceToolProfiles.EXTERNAL_SHELL));
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "ext-shell-pinned-yolo", new InitiateRequest(
                "shell-agent", null, null, new WorkspaceSelection("ws-ext-shell", "."),
                null, null, SessionImportService.SOURCE_FORMAT_V1, 64L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("workspace_execution_unavailable");
                });

        // The refusal is bound to the compiled mode: a pinned Shell definition
        // that starts from an asking policy stays importable (#13271).
        String askingShellDefinition = "{\"instructions\":\"You are a shell agent.\","
                + "\"permission_policy\":{\"approval_mode\":\"default\"},"
                + "\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\""
                + WorkspaceToolProfiles.EXTERNAL_SHELL + "\"}]}";
        when(definitions.latest(TENANT, "shell-agent-asking")).thenReturn(Optional.of(
                new DefinitionRevision("shell-agent-asking", 4L, "f".repeat(64), askingShellDefinition, 100L)));
        InitiateView pinnedAsking = service.initiate(TENANT, ACTOR, "ext-shell-pinned-default", new InitiateRequest(
                "shell-agent-asking", null, null, new WorkspaceSelection("ws-ext-shell", "."),
                null, null, SessionImportService.SOURCE_FORMAT_V1, 64L, null, null));
        assertThat(pinnedAsking.view().phase()).isEqualTo("awaiting_upload");
    }

    @Test
    void expiredUploadWindowReturns410OnRefreshAndStart() {
        properties.getSessionImport().setUploadTtl(Duration.ofSeconds(1));
        Clock pastClock = Clock.fixed(Instant.now().minusSeconds(30), ZoneOffset.UTC);
        var pastService = new SessionImportService(
                importStore, providerOf(objects), workspaces, providerOf(definitions),
                policyStore, harness, properties, new RequestDigests(), JSON,
                providerOf(coordinator), providerOf(stagingGc), pastClock);
        InitiateRequest expiredMultipartReq = new InitiateRequest(
                "qwen-code", "1", null, null, null, null,
                SessionImportService.SOURCE_FORMAT_V1, 2048L, null, null);
        InitiateView initiated = pastService.initiate(TENANT, ACTOR, "idem-exp-1", expiredMultipartReq);
        String importId = initiated.view().importId();

        // Replaying initiate after upload deadline does not mint fresh presigned URLs (multipart and single_put).
        int presignsBeforeReplay = objects.presignCalls.get();
        InitiateView expiredReplay = service.initiate(TENANT, ACTOR, "idem-exp-1", expiredMultipartReq);
        assertThat(expiredReplay.replayed()).isTrue();
        assertThat(expiredReplay.view().phase()).isEqualTo("expired");
        assertThat(expiredReplay.view().upload()).isNull();
        assertThat(objects.presignCalls.get()).isEqualTo(presignsBeforeReplay);

        InitiateRequest expiredSingleReq = new InitiateRequest(
                "qwen-code", "1", null, null, null, null,
                SessionImportService.SOURCE_FORMAT_V1, 512L, null, null);
        pastService.initiate(TENANT, ACTOR, "idem-exp-single-1", expiredSingleReq);
        int presignsBeforeSingleReplay = objects.presignCalls.get();
        InitiateView expiredSingleReplay = service.initiate(TENANT, ACTOR, "idem-exp-single-1", expiredSingleReq);
        assertThat(expiredSingleReplay.replayed()).isTrue();
        assertThat(expiredSingleReplay.view().phase()).isEqualTo("expired");
        assertThat(expiredSingleReplay.view().upload()).isNull();
        assertThat(objects.presignCalls.get()).isEqualTo(presignsBeforeSingleReplay);

        assertThatThrownBy(() -> service.refreshUploadUrls(TENANT, ACTOR, importId, List.of(1)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(410);
                    assertThat(ex.getCode()).isEqualTo("session_import_expired");
                });
        assertThatThrownBy(() -> service.start(TENANT, ACTOR, importId,
                new StartRequest(List.of(new StartPart(1, "e1"), new StartPart(2, "e2")), null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getStatus()).isEqualTo(410));
    }

    @Test
    void unboundImportSetsOwnerOnlyAndEnforcesTitleModelSelectionAndReplayNormalization() throws Exception {
        // Unbound import sets owner_only = 1 on ma_session (matching AgentSessionAdmissions).
        byte[] payload = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        String sha = DigestUtils.sha256Hex(payload);
        InitiateRequest unboundBlankApproval = new InitiateRequest(
                "qwen-code", " 1 ", "Unbound Chat", null, null, "  ",
                SessionImportService.SOURCE_FORMAT_V1, payload.length, sha, SessionImportService.HOT_CONTEXT_MODE_AUTO);
        InitiateView created = service.initiate(TENANT, ACTOR, "idem-unbound-1", unboundBlankApproval);
        String importId = created.view().importId();

        // Idempotent replay with omitted/null approvalMode and trimmed agentRevision matches digest.
        InitiateRequest unboundOmitted = new InitiateRequest(
                "qwen-code", "1", "Unbound Chat", null, null, null,
                SessionImportService.SOURCE_FORMAT_V1, payload.length, sha, SessionImportService.HOT_CONTEXT_MODE_AUTO);
        InitiateView replayed = service.initiate(TENANT, ACTOR, "idem-unbound-1", unboundOmitted);
        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.view().importId()).isEqualTo(importId);

        objects.putIfAbsent(stagingKeyOf(importId), payload);
        service.start(TENANT, ACTOR, importId, new StartRequest(null, sha));
        String sessionId = importStore.findById(TENANT, importId).orElseThrow().sessionId();
        Map<String, Object> row = jdbc.queryForMap(
                "SELECT workspace_id, owner_only, creator_actor_key, owner_actor_key FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                TENANT, sessionId);
        assertThat(row.get("workspace_id")).isNull();
        assertThat(((Number) row.get("owner_only")).intValue()).isEqualTo(1);
        assertThat(row.get("creator_actor_key")).isEqualTo(ACTOR);
        assertThat(row.get("owner_actor_key")).isEqualTo(ACTOR);

        // Title > 256 characters or containing control characters is rejected at initiate time.
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-title-len", new InitiateRequest(
                "qwen-code", "1", "a".repeat(257), null, null, null,
                SessionImportService.SOURCE_FORMAT_V1, 32L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("invalid_title");
                });
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-title-ctrl", new InitiateRequest(
                "qwen-code", "1", "bad\u0001title", null, null, null,
                SessionImportService.SOURCE_FORMAT_V1, 32L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("invalid_title");
                });

        // Requesting a modelId when the Harness does not support model selection fails with 409 unsupported_feature.
        when(harness.supportsModelSelection()).thenReturn(false);
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-model-unsupported",
                singlePutRequest(32L, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("unsupported_feature");
                });
    }

    @Test
    void enforcesMigrationFenceAndPrivateRootConfinementOnImportAdmission() throws Exception {
        // Migration-fenced storage is refused at initiate with 409 workspace_unavailable and zero ma_session rows.
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, storage_kind, fence_operation_id)"
                + " VALUES (?, 'storage-0', 'LOCAL', 'mig-fence-1')", TENANT);
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-fenced-init",
                singlePutRequest(32L, null)))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(err -> {
                    var ex = (RuntimeBrokerException) err;
                    assertThat(ex.getStatusCode()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("workspace_unavailable");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isZero();

        // Removing the fence lets initiate succeed; installing a fence before start refuses start with zero sessions.
        jdbc.update("UPDATE ma_storage SET fence_operation_id = NULL WHERE tenant_id = ? AND storage_id = 'storage-0'",
                TENANT);
        byte[] payload = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        String sha = DigestUtils.sha256Hex(payload);
        InitiateView preFence = service.initiate(TENANT, ACTOR, "idem-fenced-start",
                singlePutRequest(payload.length, sha));
        String preFenceId = preFence.view().importId();
        objects.putIfAbsent(stagingKeyOf(preFenceId), payload);
        jdbc.update("UPDATE ma_storage SET fence_operation_id = 'mig-fence-2'"
                + " WHERE tenant_id = ? AND storage_id = 'storage-0'", TENANT);
        assertThatThrownBy(() -> service.start(TENANT, ACTOR, preFenceId, new StartRequest(null, sha)))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(err -> {
                    var ex = (RuntimeBrokerException) err;
                    assertThat(ex.getStatusCode()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("workspace_unavailable");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isZero();
        jdbc.update("DELETE FROM ma_storage WHERE tenant_id = ? AND storage_id = 'storage-0'", TENANT);
        service.cancel(TENANT, ACTOR, preFenceId);

        // Private-root confinement pins hosted-workspace-confined-shell/1 for eligible built-in imports
        // and refuses non-'.' cwd, yolo approval mode, or custom definitions with 409 managed_runtime_confinement_denied.
        properties.getRuntimeBroker().setProviderOptions(Map.of("private-rootfs", "/opt/private-rootfs"));
        var subBinding = new ContextBinding(TENANT, WORKSPACE_ID, 1L, "storage-0", "sub", "cfg-1", 1L);
        when(workspaces.resolveForCreation(TENANT, ACTOR, new WorkspaceSelection(WORKSPACE_ID, "sub")))
                .thenReturn(new ResolvedBinding(subBinding, "cfg-1", "pol-1"));
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-pr-sub", new InitiateRequest(
                "qwen-code", "1", null, new WorkspaceSelection(WORKSPACE_ID, "sub"),
                null, "default", SessionImportService.SOURCE_FORMAT_V1, 32L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo(WorkspaceExecutionProfile.CONFINEMENT_DENIED);
                });
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-pr-yolo", new InitiateRequest(
                "qwen-code", "1", null, new WorkspaceSelection(WORKSPACE_ID, "."),
                null, "yolo", SessionImportService.SOURCE_FORMAT_V1, 32L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo(WorkspaceExecutionProfile.CONFINEMENT_DENIED);
                });
        String customDefJson = "{\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\""
                + WorkspaceToolProfiles.FILES + "\"}]}";
        when(definitions.latest(TENANT, "custom-pr")).thenReturn(Optional.of(
                new DefinitionRevision("custom-pr", 1L, "e".repeat(64), customDefJson, 100L)));
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-pr-custom", new InitiateRequest(
                "custom-pr", null, null, new WorkspaceSelection(WORKSPACE_ID, "."),
                null, null, SessionImportService.SOURCE_FORMAT_V1, 32L, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo(WorkspaceExecutionProfile.CONFINEMENT_DENIED);
                });

        InitiateView confined = service.initiate(TENANT, ACTOR, "idem-pr-ok", new InitiateRequest(
                "qwen-code", "1", "Confined", new WorkspaceSelection(WORKSPACE_ID, "."),
                null, "default", SessionImportService.SOURCE_FORMAT_V1, payload.length, sha, null));
        String confinedId = confined.view().importId();
        objects.putIfAbsent(stagingKeyOf(confinedId), payload);
        service.start(TENANT, ACTOR, confinedId, new StartRequest(null, sha));
        String confinedSessionId = importStore.findById(TENANT, confinedId).orElseThrow().sessionId();
        String persistedProfile = jdbc.queryForObject(
                "SELECT tool_profile FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, confinedSessionId);
        assertThat(persistedProfile).isEqualTo(WorkspaceToolProfiles.CONFINED_SHELL);

        // SSH-backed storage bypasses private-root confinement and retains the standard public shell profile.
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, storage_kind) VALUES (?, 'storage-ssh', 'SSH_LOCAL')",
                TENANT);
        var sshBinding = new ContextBinding(TENANT, "ws-ssh", 1L, "storage-ssh", ".", "cfg-1", 1L);
        when(workspaces.findReadable(TENANT, ACTOR, "ws-ssh")).thenReturn(
                new WorkspaceSummary("ws-ssh", "SSH WS", "ACTIVE", true));
        when(workspaces.resolveForCreation(TENANT, ACTOR, new WorkspaceSelection("ws-ssh", ".")))
                .thenReturn(new ResolvedBinding(sshBinding, "cfg-1", "pol-1"));
        InitiateView sshOk = service.initiate(TENANT, ACTOR, "idem-pr-ssh", new InitiateRequest(
                "qwen-code", "1", "SSH Session", new WorkspaceSelection("ws-ssh", "."),
                null, "default", SessionImportService.SOURCE_FORMAT_V1, payload.length, sha, null));
        String sshId = sshOk.view().importId();
        objects.putIfAbsent(stagingKeyOf(sshId), payload);
        service.start(TENANT, ACTOR, sshId, new StartRequest(null, sha));
        String sshSessionId = importStore.findById(TENANT, sshId).orElseThrow().sessionId();
        String sshProfile = jdbc.queryForObject(
                "SELECT tool_profile FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, sshSessionId);
        assertThat(sshProfile).isEqualTo(WorkspaceToolProfiles.SHELL);
    }

    @Test
    void initiateRefusesDisallowedToolProfilesAndMcpServersOnSshWorkspaces() {
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, storage_kind) VALUES (?, 'storage-ssh', 'SSH_LOCAL')",
                TENANT);
        var sshBinding = new ContextBinding(TENANT, "ws-ssh", 1L, "storage-ssh", ".", "cfg-1", 1L);
        when(workspaces.findReadable(TENANT, ACTOR, "ws-ssh")).thenReturn(
                new WorkspaceSummary("ws-ssh", "SSH WS", "ACTIVE", true));
        when(workspaces.resolveForCreation(TENANT, ACTOR, new WorkspaceSelection("ws-ssh", ".")))
                .thenReturn(new ResolvedBinding(sshBinding, "cfg-1", "pol-1"));
        properties.setDefinitionToolProfiles(List.of(
                WorkspaceToolProfiles.FILES, WorkspaceToolProfiles.READ,
                WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.MCP));

        String mcpPin = "{\"server_id\":\"srv-1\",\"server_revision\":1,\"definition_digest\":\""
                + "a".repeat(64) + "\"}";
        Map<String, String> refusedDefs = Map.of(
                "ssh-read-profile", "{\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\""
                        + WorkspaceToolProfiles.READ + "\"}]}",
                "ssh-mcp-profile", "{\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\""
                        + WorkspaceToolProfiles.MCP + "\"}],\"mcp_servers\":[" + mcpPin + "]}",
                "ssh-shell-mcp", "{\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\""
                        + WorkspaceToolProfiles.SHELL + "\"}],\"mcp_servers\":[" + mcpPin + "]}");
        for (var entry : refusedDefs.entrySet()) {
            when(definitions.latest(TENANT, entry.getKey())).thenReturn(Optional.of(
                    new DefinitionRevision(entry.getKey(), 1L, "1".repeat(64), entry.getValue(), 100L)));
            assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-" + entry.getKey(), new InitiateRequest(
                    entry.getKey(), null, null, new WorkspaceSelection("ws-ssh", "."),
                    null, null, SessionImportService.SOURCE_FORMAT_V1, 32L, null, null)))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(err -> {
                        var ex = (ManagedAgentException) err;
                        assertThat(ex.getStatus()).isEqualTo(409);
                        assertThat(ex.getCode()).isEqualTo("workspace_execution_unavailable");
                    });
        }
        String shellOnlyDef = "{\"tools\":[{\"type\":\"hosted_profile\",\"profile\":\""
                + WorkspaceToolProfiles.SHELL + "\"}]}";
        when(definitions.latest(TENANT, "ssh-shell-only")).thenReturn(Optional.of(
                new DefinitionRevision("ssh-shell-only", 1L, "2".repeat(64), shellOnlyDef, 100L)));
        InitiateView ok = service.initiate(TENANT, ACTOR, "idem-ssh-shell-only", new InitiateRequest(
                "ssh-shell-only", null, null, new WorkspaceSelection("ws-ssh", "."),
                null, null, SessionImportService.SOURCE_FORMAT_V1, 32L, null, null));
        assertThat(ok.view().importId()).isNotBlank();
    }

    @Test
    void rejectsModelSelectionWhenWorkspaceFilesDisabledAndSurfacesReportDiagnostics() throws Exception {
        properties.getHarness().setWorkspaceFilesEnabled(false);
        assertThatThrownBy(() -> service.initiate(TENANT, ACTOR, "idem-no-ws-files", singlePutRequest(100L, null)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status", "code").containsExactly(400, "unsupported_model");
        properties.getHarness().setWorkspaceFilesEnabled(true);

        byte[] payload = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        String sha = DigestUtils.sha256Hex(payload);
        String importId = service.initiate(TENANT, ACTOR, "idem-diag-1",
                singlePutRequest(payload.length, sha)).view().importId();
        objects.putIfAbsent(stagingKeyOf(importId), payload);
        service.start(TENANT, ACTOR, importId, new StartRequest(null, sha));
        var claimed = importStore.claimDueImports("harness-1:boot-1", 60_000L, 1).getFirst();
        var report = JSON.readTree("{\"hotBoundaryKind\":\"source_chat_compression\","
                + "\"diagnostics\":[{\"code\":\"cold_turns_excluded_from_private_journal\",\"count\":2}]}");
        importStore.complete(TENANT, importId, claimed.claimGeneration(), new CompleteCommand(
                sha, payload.length, "Diag Session", "manual", 3, 2, "source_chat_compression", 0L, "0".repeat(64),
                report));
        ImportView done = service.get(TENANT, ACTOR, importId);
        assertThat(done.diagnostics()).isNotNull().hasSize(1);
        assertThat(done.diagnostics().get(0).path("code").asText())
                .isEqualTo("cold_turns_excluded_from_private_journal");
        assertThat(done.diagnostics().get(0).path("count").asInt()).isEqualTo(2);
    }

    @Test
    void mapsTransientStorageFailuresTo503WhileMissingObjectsRemain400() throws Exception {
        String sha = DigestUtils.sha256Hex("a".repeat(2048).getBytes(StandardCharsets.UTF_8));
        var failingObjects = mock(ToolPublicationObjectStore.class);
        when(failingObjects.initiateMultipartUpload(anyString())).thenReturn("up-transient");
        when(failingObjects.presign(anyString(), anyString(), any())).thenReturn(URI.create("https://oss.test/put"));
        when(failingObjects.presignPart(anyString(), anyString(), anyInt(), any()))
                .thenReturn(URI.create("https://oss.test/part"));
        var transientService = new SessionImportService(importStore, providerOf(failingObjects), workspaces,
                providerOf(definitions), policyStore, harness, properties, new RequestDigests(), JSON,
                providerOf(coordinator), providerOf(stagingGc), clock);

        String singleId = transientService.initiate(TENANT, ACTOR, "idem-tr-single",
                singlePutRequest(100L, null)).view().importId();
        when(failingObjects.objectSize(anyString())).thenThrow(new ToolPublicationStorageException(
                ToolPublicationStorageException.Reason.FAILURE, new IOException("oss timeout")));
        assertThatThrownBy(() -> transientService.start(TENANT, ACTOR, singleId, new StartRequest(null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status", "code").containsExactly(503, "import_storage_unavailable");

        String multiId = transientService.initiate(TENANT, ACTOR, "idem-tr-multi",
                singlePutRequest(2048L, sha)).view().importId();
        var parts = List.of(new StartPart(1, "\"e1\""), new StartPart(2, "\"e2\""));
        doThrow(new ToolPublicationStorageException(
                ToolPublicationStorageException.Reason.FAILURE, new IOException("oss 503")))
                .when(failingObjects).completeMultipartUpload(anyString(), anyString(), anyList());
        assertThatThrownBy(() -> transientService.start(TENANT, ACTOR, multiId, new StartRequest(parts, sha)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status", "code").containsExactly(503, "import_storage_unavailable");

        doThrow(new ToolPublicationStorageException(
                ToolPublicationStorageException.Reason.NOT_FOUND, new IOException("NoSuchKey")))
                .when(failingObjects).objectSize(anyString());
        assertThatThrownBy(() -> transientService.start(TENANT, ACTOR, singleId, new StartRequest(null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status", "code").containsExactly(400, "import_source_not_uploaded");
        for (var reason : List.of(ToolPublicationStorageException.Reason.INVALID_REQUEST,
                ToolPublicationStorageException.Reason.NOT_FOUND)) {
            doThrow(new ToolPublicationStorageException(reason, new IOException(reason.name())))
                    .when(failingObjects).completeMultipartUpload(anyString(), anyString(), anyList());
            assertThatThrownBy(() -> transientService.start(TENANT, ACTOR, multiId, new StartRequest(parts, sha)))
                    .isInstanceOf(ManagedAgentException.class)
                    .extracting("status", "code").containsExactly(400, "import_upload_incomplete");
        }
    }

    private InitiateRequest singlePutRequest(long bytes, String sha256) {
        return new InitiateRequest(
                "qwen-code", "1", "My Session", new WorkspaceSelection(WORKSPACE_ID, "."),
                "qwen3-coder", "default", SessionImportService.SOURCE_FORMAT_V1,
                bytes, sha256, SessionImportService.HOT_CONTEXT_MODE_AUTO);
    }

    private void allowWorkspace(String workspaceId, boolean canCreate) {
        when(workspaces.findReadable(TENANT, ACTOR, workspaceId)).thenReturn(
                new WorkspaceSummary(workspaceId, "WS", "ACTIVE", canCreate));
        var binding = new ContextBinding(TENANT, workspaceId, 1L, "storage-0", ".", "cfg-1", 1L);
        when(workspaces.resolveForCreation(TENANT, ACTOR, new WorkspaceSelection(workspaceId, ".")))
                .thenReturn(new ResolvedBinding(binding, "cfg-1", "pol-1"));
    }

    private String stagingKeyOf(String importId) throws Exception {
        ImportRecord rec = importStore.findById(TENANT, importId).orElseThrow();
        return JSON.readTree(rec.requestJson()).path("stagingKey").asText();
    }

    private String uploadIdOf(String importId) throws Exception {
        ImportRecord rec = importStore.findById(TENANT, importId).orElseThrow();
        return JSON.readTree(rec.requestJson()).path("multipartUploadId").asText();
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

    public static final class InMemoryMultipartObjectStore implements ToolPublicationObjectStore {
        public final Map<String, byte[]> blobs = new ConcurrentHashMap<>();
        public final Map<String, Map<Integer, PartData>> uploads = new ConcurrentHashMap<>();
        public final Set<String> abortedUploadKeys = ConcurrentHashMap.newKeySet();
        public final List<String> deletedKeys = new CopyOnWriteArrayList<>();
        public final AtomicInteger abortedUploads = new AtomicInteger();
        public final AtomicInteger presignCalls = new AtomicInteger();

        record PartData(byte[] bytes, String etag) {
        }

        void replaceForTest(String key, byte[] bytes) {
            blobs.put(key, bytes.clone());
        }

        public void putPart(String key, String uploadId, int partNumber, byte[] bytes, String etag) {
            String composite = key + "#" + uploadId;
            if (abortedUploadKeys.contains(composite)) {
                throw new ToolPublicationStorageException(
                        ToolPublicationStorageException.Reason.NOT_FOUND, new IllegalStateException("NoSuchUpload"));
            }
            uploads.computeIfAbsent(composite, ignored -> new ConcurrentHashMap<>())
                    .put(partNumber, new PartData(bytes.clone(), etag));
        }

        @Override
        public void putIfAbsent(String key, byte[] bytes) {
            blobs.putIfAbsent(key, bytes.clone());
        }

        @Override
        public URI presign(String key, String method, Instant expiresAt) {
            presignCalls.incrementAndGet();
            return URI.create("https://oss.example.test/" + key + "?method=" + method
                    + "&expires=" + expiresAt.toEpochMilli());
        }

        @Override
        public String initiateMultipartUpload(String key) {
            String uploadId = "up-" + UUID.randomUUID();
            uploads.put(key + "#" + uploadId, new ConcurrentHashMap<>());
            return uploadId;
        }

        @Override
        public URI presignPart(String key, String uploadId, int partNumber, Instant expiresAt) {
            presignCalls.incrementAndGet();
            return URI.create("https://oss.example.test/" + key + "?uploadId=" + uploadId
                    + "&partNumber=" + partNumber + "&expires=" + expiresAt.toEpochMilli());
        }

        @Override
        public void completeMultipartUpload(String key, String uploadId, List<CompletedPart> parts) {
            String composite = key + "#" + uploadId;
            if (abortedUploadKeys.contains(composite)) {
                throw new ToolPublicationStorageException(
                        ToolPublicationStorageException.Reason.NOT_FOUND, new IllegalStateException("NoSuchUpload"));
            }
            Map<Integer, PartData> staged = uploads.remove(composite);
            if (staged == null) {
                throw new ToolPublicationStorageException(
                        ToolPublicationStorageException.Reason.NOT_FOUND, new IllegalStateException("NoSuchUpload"));
            }
            ByteArrayOutputStream assembled = new ByteArrayOutputStream();
            for (CompletedPart part : parts) {
                PartData data = staged.get(part.partNumber());
                if (data == null || !part.etag().equals(data.etag())) {
                    throw new ToolPublicationStorageException(
                            ToolPublicationStorageException.Reason.INVALID_REQUEST,
                            new IllegalStateException("InvalidPart"));
                }
                assembled.writeBytes(data.bytes());
            }
            blobs.put(key, assembled.toByteArray());
        }

        @Override
        public void abortMultipartUpload(String key, String uploadId) {
            String composite = key + "#" + uploadId;
            uploads.remove(composite);
            abortedUploadKeys.add(composite);
            abortedUploads.incrementAndGet();
        }

        @Override
        public long objectSize(String key) {
            byte[] data = blobs.get(key);
            if (data == null) {
                throw new ToolPublicationStorageException(
                        ToolPublicationStorageException.Reason.NOT_FOUND, new IllegalStateException("NoSuchKey"));
            }
            return data.length;
        }

        @Override
        public InputStream open(String key) {
            byte[] data = blobs.get(key);
            if (data == null) {
                throw new ToolPublicationStorageException(
                        ToolPublicationStorageException.Reason.NOT_FOUND, new IllegalStateException("NoSuchKey"));
            }
            return new ByteArrayInputStream(data);
        }

        @Override
        public InputStream openRange(String key, long offset, long length, Runnable guard) {
            guard.run();
            byte[] data = blobs.get(key);
            if (data == null) {
                throw new ToolPublicationStorageException(
                        ToolPublicationStorageException.Reason.NOT_FOUND, new IllegalStateException("NoSuchKey"));
            }
            return new ByteArrayInputStream(data, (int) offset, (int) length);
        }

        @Override
        public void deleteIfPresent(String key) {
            blobs.remove(key);
            deletedKeys.add(key);
        }

        @Override
        public void validateConfiguration() {
        }
    }
}
