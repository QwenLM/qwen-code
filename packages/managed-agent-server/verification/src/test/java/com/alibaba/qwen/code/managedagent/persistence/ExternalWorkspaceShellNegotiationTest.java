package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedLocalConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ExternalWorkspaceShellNegotiationTest {
    private static final ContextBinding BINDING = new ContextBinding(
            "tenant", "pw_ws_1", 1, "pw_ws_1", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);

    @Test
    void builtInSessionSelectsExternalShellWhenAllowedAndProfileOmitted() {
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        when(workspaces.externalShellAllowed(BINDING)).thenReturn(true);
        when(workspaces.externalFilesAllowed(BINDING)).thenReturn(true);

        var pin = new AgentSessionPolicies.AgentPin(
                "1", null, "default", WorkspaceToolProfiles.SHELL, false, false, List.of());
        var command = SessionCreationCommand.builder()
                .agentId("qwen-code")
                .input(List.of())
                .build();

        var resolved = ExternalWorkspaceSessionPolicies.creationPin(true, workspaces, BINDING, pin, command);
        assertThat(resolved.toolProfile()).isEqualTo(WorkspaceToolProfiles.EXTERNAL_SHELL);
        assertThat(resolved.approvalMode()).isEqualTo("default");
    }

    @Test
    void builtInSessionFallsBackToExternalFilesWhenExternalShellDisallowed() {
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        when(workspaces.externalShellAllowed(BINDING)).thenReturn(false);
        when(workspaces.externalFilesAllowed(BINDING)).thenReturn(true);

        var pin = new AgentSessionPolicies.AgentPin(
                "1", null, "default", WorkspaceToolProfiles.SHELL, false, false, List.of());
        var command = SessionCreationCommand.builder()
                .agentId("qwen-code")
                .input(List.of())
                .build();

        var resolved = ExternalWorkspaceSessionPolicies.creationPin(true, workspaces, BINDING, pin, command);
        assertThat(resolved.toolProfile()).isEqualTo(WorkspaceToolProfiles.EXTERNAL_FILES);
        assertThat(resolved.approvalMode()).isEqualTo("default");
    }

    @Test
    void explicitExternalFilesRequestIsNeverUpgradedToExternalShell() {
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        when(workspaces.externalShellAllowed(BINDING)).thenReturn(true);
        when(workspaces.externalFilesAllowed(BINDING)).thenReturn(true);

        var pin = new AgentSessionPolicies.AgentPin(
                "1", null, "auto-edit", WorkspaceToolProfiles.SHELL, false, false, List.of());
        var command = SessionCreationCommand.builder()
                .agentId("qwen-code")
                .requestedToolProfile(WorkspaceToolProfiles.EXTERNAL_FILES)
                .input(List.of())
                .build();

        var resolved = ExternalWorkspaceSessionPolicies.creationPin(true, workspaces, BINDING, pin, command);
        assertThat(resolved.toolProfile()).isEqualTo(WorkspaceToolProfiles.EXTERNAL_FILES);
    }

    @Test
    void storedExternalFilesDefinitionKeepsItsCompiledProfileWhenShellAllowed() {
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        when(workspaces.externalShellAllowed(BINDING)).thenReturn(true);
        when(workspaces.externalFilesAllowed(BINDING)).thenReturn(true);

        var pin = new AgentSessionPolicies.AgentPin(
                "1", "a".repeat(64), "default", WorkspaceToolProfiles.EXTERNAL_FILES, false, false, List.of());
        var command = SessionCreationCommand.builder()
                .agentId("custom-agent")
                .input(List.of())
                .build();

        var resolved = ExternalWorkspaceSessionPolicies.creationPin(true, workspaces, BINDING, pin, command);
        assertThat(resolved.toolProfile()).isEqualTo(WorkspaceToolProfiles.EXTERNAL_FILES);
    }

    @Test
    void externalShellYoloAdmissionDependsOnExternalShellApprovalSelectionCapability() {
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        when(workspaces.externalShellAllowed(BINDING)).thenReturn(true);
        when(workspaces.externalFilesAllowed(BINDING)).thenReturn(true);

        var pin = new AgentSessionPolicies.AgentPin(
                "1", null, "default", WorkspaceToolProfiles.SHELL, false, false, List.of());
        var unsupportedCommand = SessionCreationCommand.builder()
                .agentId("qwen-code")
                .requestedApprovalMode("yolo")
                .approvalSelectionSupported(true)
                .externalShellApprovalSelectionSupported(false)
                .input(List.of())
                .build();

        assertThatThrownBy(() -> ExternalWorkspaceSessionPolicies.creationPin(
                true, workspaces, BINDING, pin, unsupportedCommand))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("unsupported_approval_mode"));

        var supportedCommand = SessionCreationCommand.builder()
                .agentId("qwen-code")
                .requestedApprovalMode("yolo")
                .approvalSelectionSupported(true)
                .externalShellApprovalSelectionSupported(true)
                .input(List.of())
                .build();
        var resolved = ExternalWorkspaceSessionPolicies.creationPin(
                true, workspaces, BINDING, pin, supportedCommand);
        assertThat(resolved.toolProfile()).isEqualTo(WorkspaceToolProfiles.EXTERNAL_SHELL);
        assertThat(resolved.approvalMode()).isEqualTo("yolo");

        // An explicit external-Shell profile request from a built-in session is owner choice,
        // not a published definition pin, so yolo stays admitted when the capability is present.
        var explicitProfileCommand = SessionCreationCommand.builder()
                .agentId("qwen-code")
                .requestedToolProfile(WorkspaceToolProfiles.EXTERNAL_SHELL)
                .requestedApprovalMode("yolo")
                .approvalSelectionSupported(true)
                .externalShellApprovalSelectionSupported(true)
                .input(List.of())
                .build();
        var explicitProfile = ExternalWorkspaceSessionPolicies.creationPin(
                true, workspaces, BINDING, pin, explicitProfileCommand);
        assertThat(explicitProfile.toolProfile()).isEqualTo(WorkspaceToolProfiles.EXTERNAL_SHELL);
        assertThat(explicitProfile.approvalMode()).isEqualTo("yolo");
    }

    @Test
    void personalWorkerNeedsAnExplicitShellSignalAfterRegistration() {
        String workspace = "pw_" + "a".repeat(16);
        String root = "/personal/" + workspace;
        for (Boolean supported : new Boolean[] {null, false, true}) {
            var registration = new ExternalStorageRegistry.RegisteredExternalStorage(
                    "custom-gateway", "pwk_" + "b".repeat(48), 1, workspace, root, root,
                    null, "session", "alice", true, supported);
            assertThat(registration.allowsForegroundShell()).isEqualTo(Boolean.TRUE.equals(supported));
        }
    }

    @Test
    void noShellRegistrationDisallowsExternalShellWhileAdmittingExternalFiles() throws Exception {
        var mapper = new ObjectMapper();
        var noShellRegistration = new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("worker-gateway", "phys-1", 1),
                new ExternalStorageRegistration.StorageAlias(
                        "pw_ws_1", "/workspace", "/workspace", "session", null, null, false));
        var decodedNoShell = ExternalStorageRegistry.decodeRegistration(
                mapper.writeValueAsString(noShellRegistration));
        assertThat(decodedNoShell.foregroundShellSupported()).isFalse();
        assertThat(decodedNoShell.allowsForegroundShell()).isFalse();

        var shellRegistration = new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("worker-gateway", "phys-2", 1),
                new ExternalStorageRegistration.StorageAlias(
                        "pw_ws_1", "/workspace", "/workspace", "session", null, null, true));
        var decodedShell = ExternalStorageRegistry.decodeRegistration(
                mapper.writeValueAsString(shellRegistration));
        assertThat(decodedShell.foregroundShellSupported()).isTrue();
        assertThat(decodedShell.allowsForegroundShell()).isTrue();

        var legacyRegistration = new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("worker-gateway", "phys-3", 1),
                new ExternalStorageRegistration.StorageAlias(
                        "pw_ws_1", "/workspace", "/workspace", "session"));
        String legacyJson = mapper.writeValueAsString(legacyRegistration);
        assertThat(legacyJson).doesNotContain("foregroundShellSupported");
        var decodedLegacy = ExternalStorageRegistry.decodeRegistration(legacyJson);
        assertThat(decodedLegacy.foregroundShellSupported()).isNull();
        assertThat(decodedLegacy.allowsForegroundShell()).isTrue();

        var workspaceIsolated = new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("worker-gateway", "phys-4", 1),
                new ExternalStorageRegistration.StorageAlias(
                        "pw_ws_1", "/workspace", "/workspace", "workspace", null, null, true));
        var decodedWorkspaceIsolated = ExternalStorageRegistry.decodeRegistration(
                mapper.writeValueAsString(workspaceIsolated));

        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setExternalProviderId("worker-gateway");
        var jdbc = mock(JdbcTemplate.class);
        when(jdbc.query(anyString(), any(RowMapper.class), any(), any(), any(), any()))
                .thenReturn(List.of(true));

        var noShellStore = mock(ExternalStorageRegistrationStore.class);
        when(noShellStore.find("tenant", "pw_ws_1")).thenReturn(Optional.of(decodedNoShell));
        assertThat(ExternalWorkspaceEligibility.externalBindingCurrent(
                jdbc, noShellStore, properties, BINDING, WorkspaceToolProfiles.EXTERNAL_SHELL, false)).isFalse();
        assertThat(ExternalWorkspaceEligibility.externalBindingCurrent(
                jdbc, noShellStore, properties, BINDING, WorkspaceToolProfiles.EXTERNAL_FILES, false)).isTrue();

        var shellStore = mock(ExternalStorageRegistrationStore.class);
        when(shellStore.find("tenant", "pw_ws_1")).thenReturn(Optional.of(decodedShell));
        assertThat(ExternalWorkspaceEligibility.externalBindingCurrent(
                jdbc, shellStore, properties, BINDING, WorkspaceToolProfiles.EXTERNAL_SHELL, false)).isTrue();

        var workspaceIsoStore = mock(ExternalStorageRegistrationStore.class);
        when(workspaceIsoStore.find("tenant", "pw_ws_1")).thenReturn(Optional.of(decodedWorkspaceIsolated));
        assertThat(ExternalWorkspaceEligibility.externalBindingCurrent(
                jdbc, workspaceIsoStore, properties, BINDING, WorkspaceToolProfiles.EXTERNAL_SHELL, false)).isFalse();
        assertThat(ExternalWorkspaceEligibility.externalBindingCurrent(
                jdbc, workspaceIsoStore, properties, BINDING, WorkspaceToolProfiles.EXTERNAL_FILES, false)).isTrue();

        // Also verify externalEligibility gates shell-only admission on allowsForegroundShell.
        var registry = mock(JdbcManagedWorkspaceRegistry.class);
        when(registry.externalFilesAvailable()).thenReturn(false);
        when(registry.externalExtensionsAvailable()).thenReturn(false);
        when(registry.externalShellAvailable()).thenReturn(true);
        var row = new JdbcManagedWorkspaceRegistry.WorkspaceRow(
                "pw_ws_1", "Remote", "ACTIVE", "ROOT", 1L, "pw_ws_1",
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF,
                "EXTERNAL", null, "OWNER");
        when(noShellStore.states("tenant", List.of("pw_ws_1")))
                .thenReturn(Map.of("pw_ws_1", new ExternalStorageRegistrationStore.RegistrationState(
                        true, "worker-gateway", "pw_ws_1", "session", decodedNoShell.allowsForegroundShell())));
        assertThat(ExternalWorkspaceEligibility.externalEligibility(
                registry, noShellStore, properties, "tenant", List.of(row))).containsExactly(false);
        when(shellStore.states("tenant", List.of("pw_ws_1")))
                .thenReturn(Map.of("pw_ws_1", new ExternalStorageRegistrationStore.RegistrationState(
                        true, "worker-gateway", "pw_ws_1", "session", decodedShell.allowsForegroundShell())));
        assertThat(ExternalWorkspaceEligibility.externalEligibility(
                registry, shellStore, properties, "tenant", List.of(row))).containsExactly(true);
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void toolPublicationCollectorReclaimsLocalBinFilesAndHeldBytesWhenGcEnabled(@TempDir Path temp)
            throws Exception {
        Path dataDir = temp.toRealPath().resolve("managed-local");
        Files.createDirectory(dataDir, PosixFilePermissions.asFileAttribute(
                PosixFilePermissions.fromString("rwx------")));
        var objects = new ManagedLocalConfiguration().managedLocalToolPublicationObjectStore(
                new MockEnvironment().withProperty("QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY", dataDir.toString()),
                new ManagedAgentProperties());

        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:local-pub-gc-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var txManager = new DataSourceTransactionManager(source);
        var tx = new TransactionTemplate(txManager);
        var retention = new ToolPublicationRetentionStore(jdbc, txManager);

        String tenant = UUID.randomUUID().toString();
        String session = "session-gc-1";
        String scope = ManagedIdentityRefs.publicationScopeRef(tenant, "workspace-1", session);
        String objectKey = "sessions/" + session + "/pub-1/stdout/chunk-0";
        objects.putIfAbsent(objectKey, "reclaimable output".getBytes(StandardCharsets.UTF_8));
        Path stored = dataDir.resolve("tool-publications")
                .resolve(DigestUtils.sha256Hex(objectKey) + ".bin");
        assertThat(Files.exists(stored)).isTrue();

        jdbc.update("INSERT INTO ma_output_capture (scope_ref, tenant_id, workspace_id, session_id,"
                + " publication_id, execution_call_id, capture_id, binding_json, binding_digest, token_hash, state,"
                + " capture_bytes, producer_bytes, admission_bytes, producer_phase, is_write_evidence, is_accepted_complete,"
                + " capture_held_bytes, producer_held_bytes, admission_held_bytes, capture_used_bytes)"
                + " VALUES (?, ?, 'workspace-1', ?, 'pub-1', 'execution', 'capture-1', '{}', ?, ?, 'FENCED',"
                + " 1000, 1000, 1000, 'REFERENCED', TRUE, TRUE, 1000, 1000, 1000, 18)",
                scope, tenant, session, ManagedSchemaKeys.key("binding"), ManagedSchemaKeys.key("token"));
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version,"
                + " byte_length, sha256, storage_kind, state, scope_ref, publication_id, slot_key, capture_state,"
                + " capture_object_key, inline_bytes, operation_id, gmt_create)"
                + " VALUES (?, 'workspace-1', ?, 'stdout', 'managed-tool-result-content', 1, 18, ?, 'TOOL_PUBLICATION',"
                + " 'PUBLISHED', ?, 'pub-1', 'stdout', 'VERIFIED', ?, NULL, 'op', " + ManagedSchemaTime.SQL_NOW + ")",
                tenant, session, ToolPublicationRetentionStore.hash("stdout"), scope, objectKey);

        tx.executeWithoutResult(status -> {
            ToolPublicationRetentionStore.lockDeletion(jdbc, tenant, session);
            ToolPublicationRetentionStore.retire(jdbc, tenant, session, "delete-1");
        });

        var disabledProps = new ManagedAgentProperties();
        disabledProps.getToolPublication().setGcEnabled(false);
        disabledProps.getToolPublication().setDeletionGrace(Duration.ZERO);
        var disabledCollector = new ToolPublicationCollector(jdbc, txManager, retention, objects, disabledProps);
        assertThat(disabledCollector.runOnce()).isFalse();
        assertThat(Files.exists(stored)).isTrue();

        var enabledProps = new ManagedAgentProperties();
        enabledProps.getToolPublication().setGcEnabled(true);
        enabledProps.getToolPublication().setDeletionGrace(Duration.ZERO);
        var enabledCollector = new ToolPublicationCollector(jdbc, txManager, retention, objects, enabledProps);
        assertThat(enabledCollector.runOnce()).isTrue();
        assertThat(Files.exists(stored)).isFalse();
        long remainingHeld = jdbc.queryForObject(
                "SELECT capture_held_bytes + producer_held_bytes + admission_held_bytes"
                        + " FROM ma_output_capture WHERE scope_ref = ?",
                Long.class, scope);
        assertThat(remainingHeld).isZero();
    }

    @Test
    void updateExternalStorageCapabilitiesReconcilesShellToggleWithoutMutatingIdentity() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:ext-cap-sync-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var txManager = new DataSourceTransactionManager(source);
        var store = new ExternalStorageRegistrationStore(jdbc, txManager);

        String tenant = "tenant-cap-sync";
        var initial = new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("worker-gateway", "phys-cap-1", 1),
                new ExternalStorageRegistration.StorageAlias(
                        "pw_ws_sync", "/workspace", "/workspace", "session", "actor-alice", true));
        store.registerExternalStorage(tenant, "idem-cap-1", initial);

        Map<String, Object> beforeRow = jdbc.queryForMap(
                "SELECT s.physical_id, s.alias_path_hash, s.registration_revision, s.mount_revision,"
                        + " o.mount_root FROM ma_storage s JOIN ma_storage_owner o"
                        + " ON o.physical_id = s.physical_id"
                        + " WHERE s.tenant_id = ? AND s.storage_id = ?",
                tenant, "pw_ws_sync");

        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setExternalProviderId("worker-gateway");
        var mockJdbc = mock(JdbcTemplate.class);
        when(mockJdbc.query(anyString(), any(RowMapper.class), any(), any(), any(), any()))
                .thenReturn(List.of(true));
        var binding = new ContextBinding(
                tenant, "pw_ws_sync", 1, "pw_ws_sync", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);

        // Pre-PR registration (foregroundShellSupported=null) allows EXTERNAL_SHELL initially.
        assertThat(store.find(tenant, "pw_ws_sync")).isPresent()
                .get()
                .satisfies(reg -> {
                    assertThat(reg.foregroundShellSupported()).isNull();
                    assertThat(reg.allowsForegroundShell()).isTrue();
                });
        assertThat(ExternalWorkspaceEligibility.externalBindingCurrent(
                mockJdbc, store, properties, binding, WorkspaceToolProfiles.EXTERNAL_SHELL, false)).isTrue();

        // Worker reconnects with --no-shell -> update sets foregroundShellSupported=false.
        var toDisabled = store.updateExternalStorageCapabilities(tenant, "worker-gateway", "pw_ws_sync", false);
        assertThat(toDisabled.updated()).isTrue();
        assertThat(toDisabled.foregroundShellSupported()).isFalse();
        assertThat(store.find(tenant, "pw_ws_sync")).isPresent()
                .get()
                .satisfies(reg -> {
                    assertThat(reg.foregroundShellSupported()).isFalse();
                    assertThat(reg.allowsForegroundShell()).isFalse();
                    assertThat(reg.isolationClass()).isEqualTo("session");
                    assertThat(reg.privateOwnerActorId()).isEqualTo("actor-alice");
                    assertThat(reg.ownerSelfRecovery()).isTrue();
                });
        assertThat(ExternalWorkspaceEligibility.externalBindingCurrent(
                mockJdbc, store, properties, binding, WorkspaceToolProfiles.EXTERNAL_SHELL, false)).isFalse();
        assertThat(ExternalWorkspaceEligibility.externalBindingCurrent(
                mockJdbc, store, properties, binding, WorkspaceToolProfiles.EXTERNAL_FILES, false)).isTrue();
        assertThat(store.states(tenant, List.of("pw_ws_sync")).get("pw_ws_sync").allowsForegroundShell())
                .isFalse();

        // Idempotent repeat returns updated=false.
        var repeatDisabled = store.updateExternalStorageCapabilities(tenant, "worker-gateway", "pw_ws_sync", false);
        assertThat(repeatDisabled.updated()).isFalse();

        // Worker reconnects with Shell enabled again -> flips back to true.
        var toEnabled = store.updateExternalStorageCapabilities(tenant, "worker-gateway", "pw_ws_sync", true);
        assertThat(toEnabled.updated()).isTrue();
        assertThat(toEnabled.foregroundShellSupported()).isTrue();
        assertThat(ExternalWorkspaceEligibility.externalBindingCurrent(
                mockJdbc, store, properties, binding, WorkspaceToolProfiles.EXTERNAL_SHELL, false)).isTrue();
        assertThat(store.states(tenant, List.of("pw_ws_sync")).get("pw_ws_sync").allowsForegroundShell())
                .isTrue();

        // Immutable columns must remain completely unchanged.
        Map<String, Object> afterRow = jdbc.queryForMap(
                "SELECT s.physical_id, s.alias_path_hash, s.registration_revision, s.mount_revision,"
                        + " o.mount_root FROM ma_storage s JOIN ma_storage_owner o"
                        + " ON o.physical_id = s.physical_id"
                        + " WHERE s.tenant_id = ? AND s.storage_id = ?",
                tenant, "pw_ws_sync");
        assertThat(afterRow).isEqualTo(beforeRow);

        // Provider mismatch -> 403; unknown storage -> 404.
        assertThatThrownBy(() -> store.updateExternalStorageCapabilities(
                tenant, "other-provider", "pw_ws_sync", false))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(err -> assertThat(((RuntimeBrokerException) err).getStatusCode()).isEqualTo(403));
        assertThatThrownBy(() -> store.updateExternalStorageCapabilities(
                tenant, "worker-gateway", "pw_ws_missing", false))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(err -> assertThat(((RuntimeBrokerException) err).getStatusCode()).isEqualTo(404));
    }
}
