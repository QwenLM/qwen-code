package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeStorage;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class WorkspaceRuntimeResolverTest {
    private final AgentStateStore sessions = mock(AgentStateStore.class);
    private final JdbcWorkspaceExecutionStore authority = mock(JdbcWorkspaceExecutionStore.class);
    private final ExternalStorageRegistry registrations = mock(ExternalStorageRegistry.class);
    private final ManagedAgentProperties properties = new ManagedAgentProperties();
    private final SessionRecord session = mock(SessionRecord.class);
    private final ContextBinding binding = new ContextBinding("tenant", "workspace", 7, "workspace", ".",
            WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);

    @BeforeEach
    void setUp() {
        properties.getRuntimeBroker().setBoundSessionIsolationClass("session");
        when(sessions.findSessionById("session")).thenReturn(Optional.of(session));
        when(session.tenantId()).thenReturn("tenant");
        when(session.workspace()).thenReturn(binding);
        when(authority.isExternal(binding)).thenReturn(true);
        when(registrations.find("tenant", "workspace")).thenReturn(Optional.of(registration("workspace")));
    }

    @Test
    void externalScopeUsesRegisteredMountAndAuthorizesSavedSession() {
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        var resolved = resolver().resolve("session");
        assertThat(resolved.binding()).isEqualTo(binding);
        assertThat(resolved.scope().getTenantId()).isEqualTo("tenant");
        assertThat(resolved.scope().getWorkspaceId()).isEqualTo("workspace");
        assertThat(resolved.scope().getWorkspaceGeneration()).isEqualTo("7");
        assertThat(resolved.scope().getCanonicalCwd()).isEqualTo("/worker/registered-root");
        assertThat(resolved.scope().getCapabilityDigest()).isEqualTo(WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        assertThat(resolved.scope().getIsolationClass()).isEqualTo("session");
        verify(authority).authorizeExternal(session, null);
        verify(authority, never()).authorize(session);
    }

    @Test
    void capabilitiesAnswerTheProjectDirectoryOfAWorktree() {
        String worktree = ".qwen-managed-worktrees/id/queries";
        var saved = new ContextBinding("tenant", "workspace", 7, "workspace", worktree,
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 3);
        when(session.workspace()).thenReturn(saved);
        when(authority.isExternal(saved)).thenReturn(true);
        when(sessions.projectRelative("tenant", worktree)).thenReturn("queries");
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setProvisioner("external-workspace");

        var capabilities = ManagedRuntimeCoordinator.resolver(sessions, resolver(), properties, "", "/", null)
                .resolveCapabilities("session", null).toCompletableFuture().join();
        assertThat(capabilities.workspaceContext())
                .isEqualTo(new HarnessSessionResolver.WorkspaceContext(worktree, "3", "queries"));
        assertThat(capabilities.grepSupported()).isFalse();
    }

    @Test
    void capabilitiesExposeGrepSupportedFromPersistedExternalRegistrationOnly(@TempDir Path mount) throws IOException {
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        var coordinator = ManagedRuntimeCoordinator.resolver(sessions, resolver(), properties, "", "/", null);

        // Null (legacy) and explicit false fail closed.
        assertThat(coordinator.resolveCapabilities("session", null).toCompletableFuture().join().grepSupported())
                .isFalse();
        when(registrations.find("tenant", "workspace"))
                .thenReturn(Optional.of(registration("workspace", Boolean.FALSE)));
        assertThat(coordinator.resolveCapabilities("session", null).toCompletableFuture().join().grepSupported())
                .isFalse();

        // Explicit true surfaces for both EXTERNAL_FILES and EXTERNAL_SHELL.
        when(registrations.find("tenant", "workspace"))
                .thenReturn(Optional.of(registration("workspace", Boolean.TRUE)));
        for (String profile : List.of(WorkspaceToolProfiles.EXTERNAL_FILES, WorkspaceToolProfiles.EXTERNAL_SHELL)) {
            when(session.toolProfile()).thenReturn(profile);
            var resolved = resolver().resolve("session");
            assertThat(resolved.grepSupported()).isTrue();
            assertThat(coordinator.resolveCapabilities("session", null).toCompletableFuture().join().grepSupported())
                    .isTrue();
        }

        // Local workspace stays false.
        Path canonicalMount = mount.toRealPath();
        properties.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.LOCAL_PROCESS);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                binding.getTenantId(), binding.getStorageId(), canonicalMount.toString())));
        when(authority.isExternal(binding)).thenReturn(false);
        when(session.toolProfile()).thenReturn(WorkspaceToolProfiles.FILES);
        var localCoordinator = ManagedRuntimeCoordinator.resolver(sessions, resolver(), properties, "", "/", null);
        assertThat(localCoordinator.resolveCapabilities("session", null).toCompletableFuture().join().grepSupported())
                .isFalse();
    }

    @Test
    void externalHooksAreRefusedBeforeAuthorizationOrRegistrationLookup() {
        refused(() -> resolver().resolveHook("session", null));
        verify(authority, never()).authorizeExternal(session, null);
        verifyNoInteractions(registrations);
    }

    @Test
    void anIncompleteExecutionConfigurationCannotResolveAPublicShellSession() {
        when(session.toolProfile()).thenReturn(WorkspaceToolProfiles.SHELL);
        properties.getExtensions().setEnabled(true);
        properties.getManagedExtensions().setEnabled(true);
        refused(() -> resolver().resolve("session"));
        verify(authority, never()).authorizeExternal(session, null);
        verifyNoInteractions(registrations);
    }

    @Test
    void configuredExecutionUsesTheRegisteredMountAndDeveloperDigestForShellHooks() {
        when(session.toolProfile()).thenReturn(WorkspaceToolProfiles.SHELL);
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getExtensions().setEnabled(true);
        properties.getToolPublication().setEnabled(true);
        properties.getManagedExtensions().setEnabled(true);
        properties.getManagedExtensions().setMode("developer-process-group");
        properties.getManagedExtensions().setCacheDirectory("/worker/extension-cache");

        var resolved = resolver().resolveHook("session", null);
        assertThat(resolved.binding()).isEqualTo(binding);
        assertThat(resolved.scope().getCanonicalCwd()).isEqualTo("/worker/registered-root");
        assertThat(resolved.scope().getIsolationClass()).isEqualTo("workspace");
        assertThat(resolved.scope().getCapabilityDigest()).isEqualTo(ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
        verify(authority).authorizeExternal(session, null);
    }

    @Test
    void externalRegistrationCannotResolveAnotherWorkspace() {
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        when(registrations.find("tenant", "workspace")).thenReturn(Optional.of(registration("other-workspace")));
        refused(() -> resolver().resolve("session"));
        verify(authority).authorizeExternal(session, null);
    }

    @Test
    void persistedConfinedSessionCannotFallBackWhenPrivateRootIsDisabled(@TempDir Path mount) throws IOException {
        Path canonicalMount = mount.toRealPath();
        var broker = properties.getRuntimeBroker();
        broker.setProvisioner(RuntimeProviderKinds.LOCAL_PROCESS);
        broker.setWorkspaceMounts(List.of(new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                binding.getTenantId(), binding.getStorageId(), canonicalMount.toString())));
        when(authority.isExternal(binding)).thenReturn(false);
        when(session.toolProfile()).thenReturn(WorkspaceToolProfiles.CONFINED_SHELL);
        var resolver = resolver();

        assertThatThrownBy(() -> resolver.resolve("session"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo(WorkspaceExecutionProfile.CONFINEMENT_UNAVAILABLE);
                    assertThat(error.isRetryable()).isFalse();
                });
        verifyNoInteractions(authority, registrations);

        when(session.toolProfile()).thenReturn(WorkspaceToolProfiles.SHELL);
        var ordinary = resolver.resolve("session");
        assertThat(ordinary.scope().getCanonicalCwd()).isEqualTo(canonicalMount.toString());
        assertThat(ordinary.scope().getCapabilityDigest()).isEqualTo(WorkspaceExecutionProfile.CAPABILITY_DIGEST);
    }

    @Test
    void linuxSshPlacementKeepsItsCgroupDigest() {
        when(authority.isExternal(binding)).thenReturn(false);
        properties.getExtensions().setEnabled(true);
        properties.getManagedExtensions().setEnabled(true);
        properties.getManagedExtensions().setMode("developer-process-group");
        var ssh = mock(SshWorkspaceService.class);
        var storage = mock(SshRuntimeStorage.class);
        when(ssh.runtimeStorage(binding)).thenReturn(storage);
        when(storage.mountRoot()).thenReturn("/worker/registered-root");
        when(storage.registration()).thenReturn(Map.of("platform", "linux"));

        var resolver = new WorkspaceRuntimeResolver(sessions, authority, properties, ssh, registrations);
        assertThat(resolver.resolve("session").scope().getCapabilityDigest())
                .isEqualTo(ManagedExtensionExecutionProfile.LINUX_CAPABILITY_DIGEST);
    }

    private WorkspaceRuntimeResolver resolver() {
        return new WorkspaceRuntimeResolver(sessions, authority, properties, null, registrations);
    }

    private static RegisteredExternalStorage registration(String workspace) {
        return registration(workspace, null);
    }

    private static RegisteredExternalStorage registration(String workspace, Boolean grepSupported) {
        return new RegisteredExternalStorage("provider", "physical", 1, workspace,
                "/aliases/registered-root", "/worker/registered-root", null, null, null, false, null, grepSupported);
    }

    private static void refused(Runnable action) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
            assertThat(error.getStatusCode()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("workspace_unavailable");
            assertThat(error.isRetryable()).isFalse();
        });
    }
}
