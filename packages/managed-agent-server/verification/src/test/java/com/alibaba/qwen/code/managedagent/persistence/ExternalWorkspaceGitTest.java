package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ExternalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ExternalWorkspaceGit;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.session.ManagedUserMessagePolicy;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ExternalWorkspaceGitTest {
    private ManagedSchemaJdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private ExternalStorageRegistrationStore registrations;
    private ExternalWorkspaceMaterializationStore materializations;
    private JdbcManagedWorkspaceRegistry registry;
    private ManagedAgentProperties properties;
    WorkspaceFileStore files;
    private ExternalWorkspaceGit externalGit;
    private com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService ssh;

    @BeforeEach
    void setUp() {
        DataSource source = new DriverManagerDataSource("jdbc:h2:mem:external-git-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        initialize(source);
    }

    void initialize(DataSource source) {
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        registrations = new ExternalStorageRegistrationStore(jdbc, manager);
        materializations = new ExternalWorkspaceMaterializationStore(jdbc, manager);
        registry = new JdbcManagedWorkspaceRegistry(jdbc);
        properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setExternalWorkspaceCompanionEnabled(true);
        properties.getRuntimeBroker().setExternalProviderId("worker-gateway");

        ReflectionTestUtils.setField(registry, "properties", properties);
        ReflectionTestUtils.setField(registry, "externalRegistrations", registrations);
        ReflectionTestUtils.setField(registry, "externalFilesActivation", (java.util.function.BooleanSupplier) () -> true);

        ssh = mock(com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService.class);
        files = new WorkspaceFileStore(registry, new WorkspaceStorageGuard(jdbc, manager, properties, path ->
                new com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity(
                        path.toString(), "test-host", "1", "2", "2026-12-31T00:00:00Z")),
                ssh, properties, jdbc, manager, new ObjectMapper());
        com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(files);

        externalGit = mock(ExternalWorkspaceGit.class);
        files.configureExternalGit(externalGit);
        files.configureExternalStorage(registrations);
    }

    private void registerWorkspace(String workspaceId, String ownerActor) {
        registrations.registerExternalStorage("tenant", "reg-" + workspaceId, new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("worker-gateway", "pwk_" + workspaceId, 1),
                new ExternalStorageRegistration.StorageAlias(workspaceId,
                        "/personal/" + workspaceId, "/personal/" + workspaceId)));
        materializations.materialize("tenant", workspaceId, "Name", ownerActor, "mat-" + workspaceId, null);
    }

    private void insertSession(String sessionId, String workspaceId) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id,"
                + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                + " workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                + " VALUES ('tenant', ?, 'qwen-code', 1, 1, ?, 1, ?, '.', ?, 1, ?, ?, ?, ?)",
                sessionId, workspaceId, workspaceId, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF,
                "hosted-workspace-external-files/1", "actor");
    }

    private WorkspaceFileStore.Locator privateSession() {
        registrations.registerExternalStorage("tenant", "reg-pw", new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("worker-gateway", "pwk_ws", 1),
                new ExternalStorageRegistration.StorageAlias("pw_ws", "/personal/pw_ws", "/personal/pw_ws", "workspace", "actor", true)));
        materializations.materialize("tenant", "pw_ws", "Name", "actor", "mat-pw", null);
        insertSession("sess-1", "pw_ws");
        return new WorkspaceFileStore.Locator("sess-1", null, null);
    }

    @Test
    void sharedSessionDoesNotGrantTeamMembersAccessToPrivateWorkerFiles() {
        var locator = privateSession();
        jdbc.update("UPDATE ma_session SET owner_only = 0, owner_actor_key = creator_actor_key WHERE session_id = 'sess-1'");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES ('tenant', 'pw_ws', 'member', 'OPERATOR')");
        var transport = mock(ExternalWorkspaceFiles.class);
        files.configureExternalFiles(transport);
        assertThat(registry.nonLocalFilePreviews("tenant", "member", List.of("pw_ws"))).containsEntry("pw_ws", false);
        assertManagedError(() -> files.query("tenant", "member", locator, ".", "", null), 404, "session_not_found");
        verify(transport, never()).readFiles(any(), any(), any());
    }

    @Test
    void previewsOnlySessionBoundDirectoryPagesAndSmallSnapshotsWithoutEditorOrUploadLimits() {
        var locator = privateSession();
        assertThat(registry.nonLocalFilePreviews("tenant", "actor", List.of("pw_ws"))).containsEntry("pw_ws", true);
        assertThat(registry.nonLocalFilePreviews("tenant", "other", List.of("pw_ws"))).containsEntry("pw_ws", false);
        var calls = new AtomicInteger();
        files.configureExternalFiles((binding, storage, request) -> {
            assertThat(org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            assertThat(storage.privateOwnerActorId()).isEqualTo("actor");
            assertThat(binding.getWorkspaceId()).isEqualTo("pw_ws");
            assertThat(request.get("protocolVersion")).isEqualTo(1);
            calls.incrementAndGet();
            if ("query".equals(request.get("operation"))) {
                assertThat(request.get("scopeRevision")).isInstanceOf(String.class);
                return Map.of("files", Map.of("protocolVersion", 1, "directory", ".", "truncated", false,
                        "entries", List.of(Map.of("name", "file.txt", "path", "file.txt", "kind", "file")),
                        "maxEditBytes", 262144, "maxUploadBytes", 8388608));
            }
            assertThat(request.get("operation")).isEqualTo("read");
            return Map.of("files", Map.of("protocolVersion", 1, "name", "file.txt", "path", "file.txt", "text", "marker",
                    "byteLength", 6, "sha256", DigestUtils.sha256Hex("marker")));
        });
        var page = files.query("tenant", "actor", locator, ".", "", null);
        assertThat(page.entries()).containsExactly(new WorkspaceFileStore.Entry("file.txt", "file.txt", "file"));
        assertThat(page.maxEditBytes()).isNull();
        assertThat(page.maxUploadBytes()).isNull();
        String revision = page.scopeRevision();
        assertThat(files.read("tenant", "actor", locator, "file.txt", revision).text()).isEqualTo("marker");
        assertManagedError(() -> files.query("tenant", "actor", "pw_ws", ".", ".", "", null), 409, "workspace_files_unsupported");
        assertManagedError(() -> files.query("tenant", "actor", locator, ".", "search", null), 409, "workspace_files_unsupported");
        assertManagedError(() -> files.read("tenant", "actor", locator, "../file.txt", revision), 409, "workspace_files_unsupported");
        assertManagedError(() -> files.read("tenant", "actor", locator, "file.txt", null), 409, "workspace_files_unsupported");
        assertManagedError(() -> files.read("tenant", "actor", locator, "file.txt", "stale"), 409, "workspace_file_scope_changed");
        assertManagedError(() -> files.readEditor("tenant", "actor", locator, "file.txt", revision), 409, "workspace_files_unsupported");
        var writes = new WorkspaceFileUploadStore(files, registry, files.guard, files.ssh, properties,
                jdbc, manager, new ObjectMapper(), Runnable::run);
        assertManagedError(() -> writes.save("tenant", "actor", locator, "file.txt", revision, "a".repeat(64),
                UUID.randomUUID().toString(), "write"), 409, "workspace_files_unsupported");
        assertManagedError(() -> writes.upload("tenant", "actor", locator, "file.txt", revision,
                UUID.randomUUID().toString(), new java.io.ByteArrayInputStream(new byte[]{1}), 1), 409, "workspace_files_unsupported");
        assertManagedError(() -> files.query("tenant", "other", locator, ".", "", null), 404, "session_not_found");
        assertManagedError(() -> files.query("other", "actor", locator, ".", "", null), 404, "session_not_found");
        jdbc.update("UPDATE ma_storage_owner SET mount_revision = 2 WHERE storage_id = 'pw_ws'");
        assertManagedError(() -> files.query("tenant", "actor", locator, ".", "", null), 409, "workspace_files_unsupported");
        assertThat(calls).hasValue(2);
    }

    @Test
    void externalPreviewRequiresTheDeclaredUtf8ByteLength() {
        var locator = privateSession();
        String text = "你好";
        var snapshot = new HashMap<String, Object>(Map.of("protocolVersion", 1,
                "name", "file.txt", "path", "file.txt", "text", text, "sha256", DigestUtils.sha256Hex(text)));
        files.configureExternalFiles((binding, storage, request) -> Map.of("files", "query".equals(request.get("operation"))
                ? Map.of("protocolVersion", 1, "directory", ".", "entries", List.of(), "truncated", false) : snapshot));
        String revision = files.query("tenant", "actor", locator, ".", "", null).scopeRevision();
        Runnable read = () -> files.read("tenant", "actor", locator, "file.txt", revision);
        assertManagedError(read, 409, "workspace_file_unavailable");
        snapshot.put("byteLength", text.length());
        assertManagedError(read, 409, "workspace_file_unavailable");
        snapshot.put("byteLength", 6);
        assertThat(files.read("tenant", "actor", locator, "file.txt", revision).text()).isEqualTo(text);
    }

    @Test
    void refusesUnownedStorageOfflineAndLegacyPeersAndDiscardsDrift() {
        registerWorkspace("public", "actor");
        insertSession("public-session", "public");
        var locator = privateSession();
        var transport = mock(ExternalWorkspaceFiles.class);
        files.configureExternalFiles(transport);
        assertManagedError(() -> files.query("tenant", "actor", new WorkspaceFileStore.Locator("public-session", null, null),
                ".", "", null), 409, "workspace_files_unsupported");
        verify(transport, never()).readFiles(any(), any(), any());
        when(transport.readFiles(any(), any(), any()))
                .thenThrow(new RuntimeBrokerException(409, "workspace_files_unsupported", "old", false))
                .thenThrow(new RuntimeBrokerException(503, "runtime_external_provider_failed", "offline", true))
                .thenAnswer(invocation -> {
                    jdbc.update("UPDATE ma_session SET context_revision = 2 WHERE session_id = 'sess-1'");
                    return Map.of("files", Map.of("protocolVersion", 1, "directory", ".", "entries", List.of(), "truncated", false));
                }).thenAnswer(invocation -> {
                    jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = 'tenant' AND workspace_id = 'pw_ws'");
                    return Map.of("files", Map.of("protocolVersion", 1, "directory", ".", "entries", List.of(), "truncated", false));
                });
        Runnable query = () -> files.query("tenant", "actor", locator, ".", "", null);
        assertManagedError(query, 409, "workspace_files_unsupported");
        assertManagedError(query, 503, "workspace_file_unavailable");
        assertManagedError(query, 409, "workspace_file_scope_changed");
        assertManagedError(query, 404, "session_not_found");
    }

    static Map<String, Object> textFrame(String text, String mime) {
        return Map.of("files", Map.of("protocolVersion", 1, "path", "dir/a.txt", "name", "a.txt",
                "mimeType", mime, "text", text, "byteLength", text.getBytes(StandardCharsets.UTF_8).length,
                "sha256", DigestUtils.sha256Hex(text)));
    }

    Map<String, String> reference(String text) {
        var locator = privateSession();
        String revision = files.readScope("tenant", "actor", locator).revision();
        return Map.of("path", "dir/a.txt", "scopeRevision", revision, "sha256", DigestUtils.sha256Hex(text));
    }

    @Test
    void retriesFrozenTextOnlyForTheOriginalAuthorizedScope() {
        String text = "文".repeat(8192);
        var reference = reference(text);
        var calls = new AtomicInteger();
        files.configureExternalFiles((binding, storage, request) -> {
            assertThat(request).isEqualTo(Map.of("operation", "read", "protocolVersion", 1, "path", "dir/a.txt"));
            return textFrame(calls.incrementAndGet() == 1 ? text : "changed", "text/plain");
        });
        var policy = mock(UserMessagePolicy.class);
        var resolver = new ExternalTextReferences(files, policy);
        var snapshot = resolver.resolve("tenant", "actor", "sess-1", reference);
        assertThat(snapshot.file().byteLength()).isEqualTo(24576);
        assertThat(resolver.retry("tenant", "actor", "sess-1", snapshot).file().text()).isEqualTo(text);
        assertManagedError(() -> resolver.retry("tenant", "other", "sess-1", snapshot), 409, "workspace_file_unavailable");
        assertManagedError(() -> resolver.retry("tenant", "actor", "sess-2", snapshot), 409, "workspace_file_unavailable");
        assertManagedError(() -> resolver.retry("other", "actor", "sess-1", snapshot), 409, "workspace_file_unavailable");
        assertThat(calls).hasValue(1);
        assertManagedError(() -> resolver.resolve("tenant", "actor", "sess-1", reference), 409, "workspace_file_scope_changed");
        jdbc.update("UPDATE ma_session SET context_revision = 2 WHERE session_id = ?", "sess-1");
        assertManagedError(() -> resolver.retry("tenant", "actor", "sess-1", snapshot), 409, "workspace_file_scope_changed");
        assertManagedError(() -> resolver.resolve("tenant", "actor", "sess-1", reference), 409, "workspace_file_scope_changed");
        assertThat(calls).hasValue(2);
    }

    @Test
    void refusesUntrustedFieldsPathsAndOrdinaryInputBeforeDispatch() {
        var policy = mock(UserMessagePolicy.class);
        var resolver = new ExternalTextReferences(files, policy);
        var input = new HashMap<>(reference("text"));
        Runnable resolve = () -> resolver.resolve("tenant", "actor", "sess-1", input);
        for (String key : List.of("nodeId", "root", "text", "data", "sessionId", "workspaceId")) {
            input.put(key, "client");
            assertManagedError(resolve, 400, "invalid_input");
            input.remove(key);
        }
        for (String path : List.of("../a", "C:/a", "/a", "a\\b", ".git/config", "a//b")) {
            input.put("path", path);
            assertManagedError(resolve, 400, "invalid_input");
        }
        input.put("path", "a");
        input.put("sha256", "bad");
        assertManagedError(resolve, 400, "invalid_input");
        input.remove("scopeRevision");
        assertManagedError(resolve, 400, "invalid_input");
        verify(policy, never()).authorizeUserMessages(any(), any(), any());
        var ordinary = new ManagedUserMessagePolicy(null, null, null, registry);
        assertManagedError(() -> ordinary.userMessageInput(List.of(new InputBlock("external_text_reference", "text"))),
                400, "unsupported_input");
    }

    @Test
    void rejectsOfflineInvalidTextAndBindingChangesDuringRead() {
        var reference = reference("ok");
        var resolver = new ExternalTextReferences(files, mock(UserMessagePolicy.class));
        Runnable resolve = () -> resolver.resolve("tenant", "actor", "sess-1", reference);
        for (String text : List.of("", "a\0b", "\ud800", "文".repeat(8192) + "a")) {
            files.configureExternalFiles((binding, storage, request) -> textFrame(text, "text/plain"));
            assertManagedError(resolve, 409, "workspace_file_unavailable");
        }
        files.configureExternalFiles((binding, storage, request) -> textFrame("ok", "application/octet-stream"));
        assertManagedError(resolve, 409, "workspace_file_unavailable");
        files.configureExternalFiles((binding, storage, request) -> {
            throw new RuntimeBrokerException(503, "runtime_external_provider_failed", "offline", true);
        });
        assertManagedError(resolve, 503, "workspace_file_unavailable");
        files.configureExternalFiles((binding, storage, request) -> {
            jdbc.update("UPDATE ma_session SET context_revision = 2 WHERE session_id = ?", "sess-1");
            return textFrame("ok", "text/plain");
        });
        assertManagedError(resolve, 409, "workspace_file_scope_changed");
    }

    @Test
    void rechecksSubmissionAuthorityAfterReadAndBeforeRetry() {
        var reference = reference("ok");
        var policy = mock(UserMessagePolicy.class);
        var resolver = new ExternalTextReferences(files, policy);
        var calls = new AtomicInteger();
        files.configureExternalFiles((binding, storage, request) ->
                textFrame(calls.incrementAndGet() == 1 ? "ok" : "changed", "text/plain"));
        var snapshot = resolver.resolve("tenant", "actor", "sess-1", reference);
        when(policy.authorizeUserMessages("tenant", "actor", "sess-1")).thenReturn(null)
                .thenThrow(new ManagedAgentException(403, "session_operation_forbidden", "denied"));
        Runnable resolve = () -> resolver.resolve("tenant", "actor", "sess-1", reference);
        assertManagedError(resolve, 403, "session_operation_forbidden");
        assertManagedError(resolve, 403, "session_operation_forbidden");
        assertManagedError(() -> resolver.retry("tenant", "actor", "sess-1", snapshot), 403, "session_operation_forbidden");
        assertThat(calls).hasValue(2);
    }

    @Test
    void refusesNonExternalStorageAndRetryReportsTheSameUnavailable() {
        var reference = reference("ok");
        var calls = new AtomicInteger();
        files.configureExternalFiles((binding, storage, request) -> {
            calls.incrementAndGet();
            return textFrame("ok", "text/plain");
        });
        var resolver = new ExternalTextReferences(files, mock(UserMessagePolicy.class));
        var snapshot = resolver.resolve("tenant", "actor", "sess-1", reference);
        assertThat(calls).hasValue(1);
        jdbc.update("UPDATE ma_storage SET storage_kind = 'LOCAL' WHERE tenant_id = 'tenant' AND storage_id = 'pw_ws'");
        assertManagedError(() -> resolver.resolve("tenant", "actor", "sess-1", reference), 409, "workspace_file_unavailable");
        assertManagedError(() -> resolver.retry("tenant", "actor", "sess-1", snapshot), 409, "workspace_file_unavailable");
        assertThat(calls).hasValue(1);
        verify(ssh, never()).files(any(), any(), any());
    }

    @Test
    void storeRefusesTextThatCannotRoundTripUtf8() {
        var locator = privateSession();
        String revision = files.readScope("tenant", "actor", locator).revision();
        files.configureExternalFiles((binding, storage, request) -> textFrame("\ud800", "text/plain"));
        assertManagedError(() -> files.read("tenant", "actor", locator, "dir/a.txt", revision, true),
                409, "workspace_file_unavailable");
    }

    private static Map<String, Object> validStatus() {
        return Map.of("qwenVersion", "0.35.1", "git", Map.of(
                "protocolVersion", 1, "operation", "status",
                "data", Map.of("v", 2, "branch", "main", "detached", false, "hasHead", true,
                        "staged", 0, "unstaged", 2, "untracked", 1, "conflicted", 0)));
    }

    @Test
    void supportsCapabilitiesAndReadOperationsForExternalWorkspaceAndSessionLocators() {
        registerWorkspace("pw_ws", "actor");
        insertSession("sess-1", "pw_ws");

        org.mockito.Mockito.doAnswer(invocation -> {
            Map<String, Object> git = invocation.getArgument(2);
            String op = (String) git.get("operation");
            if ("capabilities".equals(op)) {
                return Map.of("workspaceGit", 1);
            }
            if ("status".equals(op)) {
                return validStatus();
            }
            if ("log".equals(op)) {
                return Map.of("qwenVersion", "0.35.1", "git", Map.of("protocolVersion", 1,
                        "operation", "log", "data", Map.of("v", 1, "available", true,
                                "entries", java.util.List.of(), "hasMore", false)));
            }
            if ("diff".equals(op)) {
                return Map.of("qwenVersion", "0.35.1", "git", Map.of("protocolVersion", 1,
                        "operation", "diff", "data", Map.of("v", 1, "available", true,
                                "filesCount", 1L, "linesAdded", 3L, "linesRemoved", 1L, "hiddenCount", 0L,
                                "files", java.util.List.of(Map.of("path", "README.md", "isBinary", false,
                                        "isUntracked", false, "isDeleted", false, "truncated", false)))));
            }
            if ("diffFile".equals(op)) {
                return Map.of("qwenVersion", "0.35.1", "git", Map.of("protocolVersion", 1,
                        "operation", "diffFile", "data", Map.of("v", 1, "available", true,
                                "path", git.get("path"), "hunks", java.util.List.of(), "truncated", false)));
            }
            throw new IllegalArgumentException("unexpected op " + op);
        }).when(externalGit).git(any(), any(), any());

        for (var locator : java.util.List.of(
                new WorkspaceFileStore.Locator(null, "pw_ws", "."),
                new WorkspaceFileStore.Locator("sess-1", null, null))) {
            var capabilities = files.git("tenant", "actor", locator, Map.of("operation", "capabilities"));
            assertThat(capabilities).containsEntry("operation", "capabilities");
            @SuppressWarnings("unchecked")
            var capData = (Map<String, Object>) capabilities.get("data");
            assertThat(capData).containsEntry("gitRead", true).containsEntry("gitInspect", false)
                    .containsEntry("workspaceId", "pw_ws").containsEntry("cwdRelative", ".");

            var status = files.git("tenant", "actor", locator, Map.of("operation", "status"));
            assertThat(status).containsEntry("operation", "status");
            @SuppressWarnings("unchecked")
            var statusData = (Map<String, Object>) status.get("data");
            assertThat(statusData).containsEntry("branch", "main").containsEntry("unstaged", 2);

            var log = files.git("tenant", "actor", locator, Map.of("operation", "log"));
            assertThat(log).containsEntry("operation", "log");

            var diff = files.git("tenant", "actor", locator, Map.of("operation", "diff"));
            assertThat(diff).containsEntry("operation", "diff");

            var diffFile = files.git("tenant", "actor", locator,
                    Map.of("operation", "diffFile", "path", "README.md"));
            assertThat(diffFile).containsEntry("operation", "diffFile");
        }
    }

    @Test
    void domainErrorsFromProviderAreMappedWithoutLeakingInternals() {
        registerWorkspace("pw_ws", "actor");
        var locator = new WorkspaceFileStore.Locator(null, "pw_ws", ".");

        org.mockito.Mockito.doReturn(Map.of("qwenVersion", "0.35.1",
                "git", Map.of("protocolVersion", 1, "error", Map.of("code", "workspace_git_not_repository"))))
                .when(externalGit).git(any(), any(), any());
        assertManagedError(() -> files.git("tenant", "actor", locator, Map.of("operation", "status")),
                409, "workspace_git_not_repository");

        org.mockito.Mockito.doReturn(Map.of("qwenVersion", "0.35.1",
                "git", Map.of("protocolVersion", 1, "error", Map.of("code", "internal_secret_stacktrace"))))
                .when(externalGit).git(any(), any(), any());
        assertManagedError(() -> files.git("tenant", "actor", locator, Map.of("operation", "status")),
                502, "workspace_git_unavailable");

        org.mockito.Mockito.doThrow(new RuntimeBrokerException(
                409, "workspace_files_unsupported", "legacy provider", false))
                .when(externalGit).git(any(), any(), any());
        assertManagedError(() -> files.git("tenant", "actor", locator, Map.of("operation", "capabilities")),
                409, "workspace_git_unsupported");
        assertManagedError(() -> files.git("tenant", "actor", locator, Map.of("operation", "status")),
                409, "workspace_git_unsupported");

        org.mockito.Mockito.doThrow(new RuntimeBrokerException(
                409, "workspace_git_scope_invalid", "scope mismatch", false))
                .when(externalGit).git(any(), any(), any());
        assertManagedError(() -> files.git("tenant", "actor", locator, Map.of("operation", "capabilities")),
                409, "workspace_git_scope_invalid");
    }

    @Test
    void rejectsUnconfiguredProviderWrongProviderIdCrossActorAndCrossTenantAccess() {
        registerWorkspace("pw_ws", "actor");

        // Missing externalGit bean (e.g., broker disabled with no ExternalRuntimeClient) fails closed with 409.
        files.configureExternalGit(null);
        assertManagedError(() -> files.git("tenant", "actor", new WorkspaceFileStore.Locator(null, "pw_ws", "."),
                Map.of("operation", "capabilities")), 409, "workspace_git_unsupported");
        files.configureExternalGit(externalGit);

        // Cross-actor access on external workspace fails before calling externalGit.
        assertManagedError(() -> files.git("tenant", "intruder", new WorkspaceFileStore.Locator(null, "pw_ws", "."),
                Map.of("operation", "capabilities")), 404, "workspace_not_found");
        assertManagedError(() -> files.git("other-tenant", "actor", new WorkspaceFileStore.Locator(null, "pw_ws", "."),
                Map.of("operation", "capabilities")), 404, "workspace_not_found");

        // Wrong providerId on the storage registration is rejected fail-closed (409 non-retryable).
        jdbc.update("UPDATE ma_storage SET registration_json = REPLACE(registration_json, 'worker-gateway', 'other-provider') WHERE storage_id = 'pw_ws'");
        assertThatThrownBy(() -> files.git("tenant", "actor", new WorkspaceFileStore.Locator(null, "pw_ws", "."),
                Map.of("operation", "capabilities")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isIn("workspace_git_unsupported", "workspace_unavailable");
                });

        verify(externalGit, never()).git(any(), any(), any());
    }

    @Test
    void rejectsMidFlightWorkspaceAndRegistrationDrift() {
        registerWorkspace("pw_ws", "actor");
        var locator = new WorkspaceFileStore.Locator(null, "pw_ws", ".");

        org.mockito.Mockito.doAnswer(invocation -> {
            jdbc.update("UPDATE ma_session SET cwd_relative = 'sub' WHERE session_id = 'unrelated'");
            jdbc.update("UPDATE ma_workspace SET display_name = 'changed' WHERE workspace_id = 'pw_ws'");
            return Map.of("workspaceGit", 1);
        }).when(externalGit).git(any(), any(), any());
        // Changing display_name does not alter the git scope, so discovery succeeds.
        assertThat(files.git("tenant", "actor", locator, Map.of("operation", "capabilities")))
                .containsEntry("operation", "capabilities");

        var driftStorage = mock(ExternalStorageRegistry.class);
        when(driftStorage.find("tenant", "pw_ws")).thenAnswer(new org.mockito.stubbing.Answer<Optional<ExternalStorageRegistry.RegisteredExternalStorage>>() {
            private final AtomicInteger calls = new AtomicInteger();

            @Override
            public Optional<ExternalStorageRegistry.RegisteredExternalStorage> answer(
                    org.mockito.invocation.InvocationOnMock invocation) {
                long revision = calls.getAndIncrement() == 0 ? 1 : 2;
                return Optional.of(new ExternalStorageRegistry.RegisteredExternalStorage(
                        "worker-gateway", "pwk_pw_ws", revision, "pw_ws", "/personal/pw_ws", "/personal/pw_ws"));
            }
        });
        files.configureExternalStorage(driftStorage);
        assertManagedError(() -> files.git("tenant", "actor", locator, Map.of("operation", "capabilities")),
                409, "workspace_file_scope_changed");
    }

    private static void assertManagedError(Runnable action, int status, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(status);
            assertThat(error.getCode()).isEqualTo(code);
        });
    }
}
