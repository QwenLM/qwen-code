package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ExternalWorkspaceGit;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;

import javax.sql.DataSource;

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
    private WorkspaceFileStore files;
    private ExternalWorkspaceGit externalGit;

    @BeforeEach
    void setUp() {
        DataSource source = new DriverManagerDataSource("jdbc:h2:mem:external-git-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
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

        var ssh = mock(com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService.class);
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
