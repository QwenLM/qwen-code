package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionRecovery;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionRecoveryActions;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellLifecycleOperation;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkerEnvironmentRouting;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.beans.factory.support.StaticListableBeanFactory;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyCollection;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedAgentSessionCapabilitiesTest {
    @Test
    void onlySessionDetailProjectsTheCurrentWorker() {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class),
                mock(HarnessConnector.class), workspaces, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var session = new SessionRecord("tenant", "session", "qwen-code", "1", "title",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                WorkspaceToolProfiles.FILES, null, 1);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(session), false));
        var routing = mock(WorkerEnvironmentRouting.class);
        service.setWorkerEnvironments(routing);
        var labels = Map.of("platform", "darwin", "arch", "arm64");
        when(routing.detail(session)).thenReturn(labels);
        assertThat(service.getWebShellSession("tenant", "actor", "session").environment())
                .isEqualTo(Map.of("workerEnvironment", labels));
        assertThat(service.getWebShellSessionMetadata("tenant", "actor", "session").environment()).isNull();
        assertThat(service.listWebShellSessions("tenant", "actor", null, 10).data().getFirst().environment()).isNull();
        verify(routing).detail(session);
    }

    @ParameterizedTest
    @CsvSource({"false,true", "false,false", "true,true", "true,false"})
    void publicChildRestrictionsComposeWithLifecycleOwnership(boolean child, boolean owner) {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var warmer = mock(RuntimeWarmer.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        service.setRuntimeWarmer(warmer);
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var session = new SessionRecord("tenant", "session", "qwen-code", "1", "title",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                WorkspaceToolProfiles.FILES, null, 1);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsPublicChildAgents()).thenReturn(true);
        when(harness.supportsPlanMode()).thenReturn(true);
        when(harness.supportsLifecycle(anyString())).thenReturn(true);
        when(warmer.supportsWorkspaceContextChange(workspace)).thenReturn(true);
        when(warmer.supportsWorkspaceClose(workspace)).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any())).thenReturn(Set.of("session"));
        when(store.findApprovalOwners("tenant", "actor", List.of("session")))
                .thenReturn(owner ? Set.of("session") : Set.of());
        when(store.planModeSupportedSessions(eq("tenant"), eq(List.of(session)), anyMap()))
                .thenReturn(Set.of("session"));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(session), false));
        when(store.findChildLineages("tenant", List.of("session")))
                .thenReturn(child ? Map.of("session", new SessionLineage("parent", "parent", "run", 1)) : Map.of());

        var views = List.of(service.getWebShellSession("tenant", "actor", "session"),
                service.listWebShellSessions("tenant", "actor", null, 10).data().getFirst());
        assertThat(views).allSatisfy(view -> {
            assertThat(view.capabilities().workspaceTurns()).isEqualTo(!child);
            assertThat(view.capabilities().cwdChange()).isFalse();
            assertThat(view.capabilities().approvalModeChange()).isEqualTo(!child && owner);
            assertThat(view.planModeSupported()).isEqualTo(!child && owner);
            assertThat(view.capabilities().sessionClose()).isEqualTo(owner);
            assertThat(view.capabilities().sessionDelete()).isEqualTo(owner);
            assertThat(view.capabilities().childAgents()).isEqualTo(!child);
        });
    }

    @Test
    void anUnprovableExternalRegistrationDoesNotFailTheWholeSessionPage() {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var external = new SessionRecord("tenant", "external", "qwen-code", "1", "External",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                WorkspaceToolProfiles.EXTERNAL_FILES, null, 1);
        var local = new SessionRecord("tenant", "local", "qwen-code", "1", "Local",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                WorkspaceToolProfiles.FILES, null, 1);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any()))
                .thenReturn(Set.of("external", "local"));
        when(store.requireSession("tenant", "external")).thenReturn(external);
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(external, local), false));
        // The durable registration read refuses an unreadable or undecodable
        // record by throwing. Rendering a capability flag must not propagate
        // that: one bad row would otherwise fail the listing for every Session.
        when(workspaces.externalFilesAllowed(workspace)).thenThrow(
                new com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException(503,
                        "managed_runtime_unavailable", "External registration is unreadable", true));

        var page = service.listWebShellSessions("tenant", "actor", null, 10).data();

        assertThat(page).hasSize(2);
        // Unproven eligibility advertises no context change; the mutating path
        // still calls the throwing admission check, so nothing is admitted.
        assertThat(page.getFirst().capabilities().modelChange()).isFalse();
        assertThat(page.getFirst().capabilities().approvalModeChange()).isFalse();
    }

    @Test
    void recoveryProjectionKeepsAnUnsettledLifecycleOperationOnSingleSessionReads() {
        var store = mock(AgentStateStore.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), mock(HarnessConnector.class), mock(JdbcManagedWorkspaceRegistry.class), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var session = new SessionRecord("tenant", "session", "qwen-code", "title", "CLOSING",
                null, null, 0, 0, 1, 1, null, 1);
        var operation = new WebShellLifecycleOperation("op-close", "close", "running", null);
        var recovery = new SessionRecovery("operator_required", "session_not_active", null, false,
                new SessionRecoveryActions(false, false, false), null);
        var recoveries = mock(SessionRecoveryService.class);
        var services = new StaticListableBeanFactory(Map.of("recovery", recoveries));
        service.setRecoveryServices(services.getBeanProvider(SessionRecoveryService.class));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.findLatestLifecycleOperations("tenant", List.of("session")))
                .thenReturn(Map.of("session", operation));
        when(recoveries.projection(session, "actor")).thenReturn(recovery);

        var view = service.getWebShellSession("tenant", "actor", "session");

        assertThat(view.lifecycleOperation()).isEqualTo(operation);
        assertThat(view.recovery()).isEqualTo(recovery);
        assertThat(view.capabilities().workspaceTurns()).isFalse();
    }

    @Test
    void mixedPageDoesNotGrantApprovalSelectionToAnUnsupportedProfile() {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var warmer = mock(RuntimeWarmer.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        service.setRuntimeWarmer(warmer);
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var supported = new SessionRecord("tenant", "supported", "qwen-code", "1", "Supported",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default", WorkspaceToolProfiles.FILES);
        var excluded = new SessionRecord("tenant", "excluded", "custom-agent", "1", "Excluded",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default", WorkspaceToolProfiles.FILES);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsPlanMode()).thenReturn(true);
        when(harness.supportsLifecycle(anyString())).thenReturn(true);
        when(warmer.supportsWorkspaceContextChange(workspace)).thenReturn(true);
        when(warmer.supportsWorkspaceClose(workspace)).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any()))
                .thenReturn(Set.of("supported", "excluded"));
        when(store.findApprovalOwners(eq("tenant"), eq("actor"), anyList()))
                .thenAnswer(call -> new HashSet<String>(call.getArgument(2)));
        when(store.findChildLineages(eq("tenant"), anyList())).thenReturn(Map.of());
        when(store.planModeSupportedSessions(eq("tenant"), anyList(), anyMap()))
                .thenAnswer(call -> {
                    List<SessionRecord> candidates = call.getArgument(1);
                    return candidates.stream()
                            .filter(WorkspaceToolProfiles::supportsApprovalSelection)
                            .map(SessionRecord::sessionId)
                            .collect(java.util.stream.Collectors.toSet());
                });
        when(store.requireSession("tenant", "excluded")).thenReturn(excluded);
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(supported, excluded), false));

        var views = service.listWebShellSessions("tenant", "actor", null, 10).data();
        assertThat(views.getFirst().capabilities().approvalModeChange()).isTrue();
        var view = views.getLast();
        assertThat(view.capabilities().cwdChange()).isFalse();
        assertThat(view.capabilities().sessionClose()).isTrue();
        assertThat(view.planModeSupported()).isFalse();
        assertThat(service.getWebShellSession("tenant", "actor", "excluded")
                .capabilities().approvalModeChange()).isFalse();
        assertThat(view.capabilities().approvalModeChange()).isFalse();
    }

    @ParameterizedTest
    @CsvSource({
        "hosted-workspace-files/1,ACTIVE,true,true,true", "hosted-workspace-files/1,CLOSED,true,true,true",
        "hosted-workspace-files/1,ACTIVE,false,true,true", "hosted-workspace-files/1,ACTIVE,true,false,true",
        "hosted-workspace-files/1,ACTIVE,true,true,false"
    })
    void publicAndWebShellViewsUseBindingCloseSupport(String profile, String status,
            boolean globalSupport, boolean bindingSupport, boolean harnessSupport) {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var warmer = mock(RuntimeWarmer.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        service.setRuntimeWarmer(warmer);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(warmer.supportsWorkspaceClose()).thenReturn(globalSupport);
        when(harness.supportsLifecycle(anyString())).thenReturn(harnessSupport);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", "config", 1);
        when(warmer.supportsWorkspaceClose(workspace)).thenReturn(bindingSupport);
        var session = new SessionRecord("tenant", "session", "agent", "1", "title",
                status, null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                profile);
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.listSessions("tenant", "actor", null, null, 10))
                .thenReturn(new SessionPage(List.of(session), false));
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(session), false));
        when(store.findApprovalOwners("tenant", "actor", List.of("session")))
                .thenReturn(Set.of("session"));
        when(store.completedWorkspaceCloses("tenant", List.of("session")))
                .thenReturn("CLOSED".equals(status) ? Set.of("session") : Set.of());

        var publicViews = List.of(service.getPublicSession("tenant", "actor", "session"),
                service.listPublicSessions("tenant", "actor", null, 10).data().getFirst());
        assertThat(publicViews).allSatisfy(view -> {
            assertThat(view.capabilities().sessionClose()).isEqualTo(bindingSupport && harnessSupport);
            assertThat(view.capabilities().sessionDelete())
                    .isEqualTo("CLOSED".equals(status) || bindingSupport && harnessSupport);
        });
        var webShellViews = List.of(service.getWebShellSession("tenant", "actor", "session"),
                service.listWebShellSessions("tenant", "actor", null, 10).data().getFirst());
        assertThat(webShellViews).allSatisfy(view -> {
            assertThat(view.capabilities().sessionClose()).isEqualTo(bindingSupport && harnessSupport);
            assertThat(view.capabilities().sessionDelete())
                    .isEqualTo("CLOSED".equals(status) || bindingSupport && harnessSupport);
        });
    }

    @ParameterizedTest
    @CsvSource({"false", "true"})
    void userShellAndTerminalCapabilitiesUseTheirOwnOptInsAndPlacements(boolean external) {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var warmer = mock(RuntimeWarmer.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        service.setRuntimeWarmer(warmer);
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var session = new SessionRecord("tenant", "session", "qwen-code", "1", "title",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                external ? WorkspaceToolProfiles.EXTERNAL_SHELL : WorkspaceToolProfiles.SHELL, null, 1);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(store.workspaceShellEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsPlanMode()).thenReturn(true);
        when(harness.supportsLifecycle(anyString())).thenReturn(true);
        when(harness.supportsSavedLifecycle(WorkspaceToolProfiles.EXTERNAL_SHELL)).thenReturn(true);
        when(workspaces.externalShellAllowed(workspace)).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any()))
                .thenReturn(Set.of("session"));
        when(store.findApprovalOwners("tenant", "actor", List.of("session")))
                .thenReturn(Set.of("session"));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.listSessions("tenant", "actor", null, null, 10, "all"))
                .thenReturn(new SessionPage(List.of(session), false));

        var properties = mock(com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.class);
        var brokerSettings = mock(com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.RuntimeBroker.class);
        when(properties.getRuntimeBroker()).thenReturn(brokerSettings);
        service.configureTerminal(properties);
        var resolver = mock(com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver.class);
        when(resolver.isExternalBinding(workspace)).thenReturn(external);
        when(resolver.localTerminalCapable(session)).thenReturn(!external);
        when(resolver.externalTerminalHints(session)).thenReturn(
                new com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver
                        .ExternalTerminalHints(false, external));
        var factory = new StaticListableBeanFactory(Map.of("resolver", resolver));
        service.configureTerminalPlacement(factory.getBeanProvider(
                com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver.class));

        var disabled = service.getWebShellSession("tenant", "actor", "session").capabilities();
        assertThat(disabled.terminal()).isNull();
        assertThat(disabled.userShell()).isNull();
        // With all terminal switches off, neither a single session nor a list
        // page may query the placement type or capability predicates per row.
        service.listWebShellSessions("tenant", "actor", null, 10);
        verify(resolver, never()).isExternalBinding(any());
        verify(resolver, never()).localTerminalCapable(any());
        verify(resolver, never()).externalTerminalHints(any());

        when(brokerSettings.isWebTerminal()).thenReturn(!external);
        when(brokerSettings.isExternalUserShell()).thenReturn(external);
        var enabled = service.getWebShellSession("tenant", "actor", "session").capabilities();
        if (external) {
            var json = new ObjectMapper().valueToTree(enabled);
            assertThat(json.has("terminal")).isFalse();
            assertThat(json.path("userShell").booleanValue()).isTrue();
            // Both external capabilities come from the one hints lookup.
            verify(resolver, times(1)).externalTerminalHints(session);
            verify(resolver, never()).localTerminalCapable(any());
        } else {
            assertThat(enabled.terminal()).isTrue();
            // Local terminal + userShell share the single capability read.
            verify(resolver, times(1)).localTerminalCapable(session);
            verify(resolver, never()).externalTerminalHints(any());
        }
        assertThat(enabled.userShell()).isTrue();

        when(resolver.localTerminalCapable(session)).thenReturn(false);
        when(resolver.externalTerminalHints(session)).thenReturn(
                new com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver
                        .ExternalTerminalHints(false, false));
        assertThat(service.getWebShellSession("tenant", "actor", "session")
                .capabilities().userShell()).isFalse();
    }

    @Test
    void externalWebTerminalAloneDoesNotAdvertiseUserShellCapability() {
        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var warmer = mock(RuntimeWarmer.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        service.setRuntimeWarmer(warmer);
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var session = new SessionRecord("tenant", "session", "qwen-code", "1", "title",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                WorkspaceToolProfiles.EXTERNAL_SHELL, null, 1);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(store.workspaceShellEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsPlanMode()).thenReturn(true);
        when(harness.supportsLifecycle(anyString())).thenReturn(true);
        when(harness.supportsSavedLifecycle(WorkspaceToolProfiles.EXTERNAL_SHELL)).thenReturn(true);
        when(workspaces.externalShellAllowed(workspace)).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any()))
                .thenReturn(Set.of("session"));
        when(store.findApprovalOwners("tenant", "actor", List.of("session")))
                .thenReturn(Set.of("session"));
        when(store.requireSession("tenant", "session")).thenReturn(session);

        var properties = mock(com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.class);
        var brokerSettings = mock(com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.RuntimeBroker.class);
        when(properties.getRuntimeBroker()).thenReturn(brokerSettings);
        when(brokerSettings.isExternalWorkspaceEnabled()).thenReturn(true);
        when(brokerSettings.isExternalWebTerminal()).thenReturn(true);
        when(brokerSettings.isWebTerminal()).thenReturn(false);
        when(brokerSettings.isExternalUserShell()).thenReturn(false);
        service.configureTerminal(properties);

        var resolver = mock(com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver.class);
        when(resolver.isExternalBinding(workspace)).thenReturn(true);
        when(resolver.externalTerminalHints(session)).thenReturn(
                new com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver
                        .ExternalTerminalHints(true, true));
        var factory = new StaticListableBeanFactory(Map.of("resolver", resolver));
        service.configureTerminalPlacement(factory.getBeanProvider(
                com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver.class));

        var externalOnly = service.getWebShellSession("tenant", "actor", "session").capabilities();
        assertThat(externalOnly.terminal()).isTrue();
        assertThat(externalOnly.userShell()).isNull();

        // Even with local web-terminal also enabled, an external binding still cannot run !cmd
        // unless external-user-shell is enabled. Both external capabilities
        // still cost only one hints lookup per rendered Session.
        when(brokerSettings.isWebTerminal()).thenReturn(true);
        var mixed = service.getWebShellSession("tenant", "actor", "session").capabilities();
        assertThat(mixed.terminal()).isTrue();
        assertThat(mixed.userShell()).isFalse();
        verify(resolver, times(2)).externalTerminalHints(session);

        when(brokerSettings.isExternalUserShell()).thenReturn(true);
        var withExternalUserShell = service.getWebShellSession("tenant", "actor", "session").capabilities();
        assertThat(withExternalUserShell.terminal()).isTrue();
        assertThat(withExternalUserShell.userShell()).isTrue();
        verify(resolver, times(3)).externalTerminalHints(session);
        verify(resolver, never()).localTerminalCapable(any());
    }

    @ParameterizedTest
    @CsvSource({
        "true,true,ACTIVE,true,true,true",
        "true,true,CLOSED,true,false,true",
        "false,true,ACTIVE,true,false,true",
        "true,false,ACTIVE,true,false,false",
        // Registration refuses a Workspace-less Session, so the capability
        // must not advertise it there even with the flag and harness on.
        "true,true,ACTIVE,false,false,true",
        // foregroundOnly (ssh workspace + extensions off): the flag and the
        // parameterless harness capability are on, but the session-aware
        // predicate refuses because the register route would answer 409, so the
        // capability must be false. Removing the session-aware check reds this.
        "true,true,ACTIVE,true,false,false"
    })
    void clientFilesCapabilityRequiresTheDeploymentFlagHarnessSupportAndAnActiveSession(boolean enabled,
            boolean harnessSupports, String status, boolean hasWorkspace, boolean expected,
            boolean sessionAwareSupports) {
        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var session = hasWorkspace
                ? new SessionRecord("tenant", "session", "qwen-code", "1", "title", status,
                        null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default",
                        WorkspaceToolProfiles.FILES, null, 1)
                : new SessionRecord("tenant", "session", "qwen-code", "title", status,
                        null, null, 0, 0, 1, 1, null, 1);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(workspaces.findReadable(eq("tenant"), eq("actor"), anyCollection()))
                .thenReturn(Map.of("workspace",
                        new JdbcManagedWorkspaceRegistry.ReadableGrant("workspace", 1, "storage", true)));
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any())).thenReturn(Set.of("session"));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        assertThat(service.getWebShellSession("tenant", "actor", "session")
                .capabilities().clientFiles()).isFalse();

        var settings = mock(ManagedAgentSettings.class);
        var clientFiles = mock(ManagedAgentSettings.ClientFiles.class);
        when(settings.getClientFiles()).thenReturn(clientFiles);
        when(clientFiles.isEnabled()).thenReturn(enabled);
        when(harness.supportsClientFiles()).thenReturn(harnessSupports);
        when(harness.supportsClientFiles(any(SessionRecord.class))).thenReturn(sessionAwareSupports);
        service.configureClientFiles(settings);

        assertThat(service.getWebShellSession("tenant", "actor", "session")
                .capabilities().clientFiles()).isEqualTo(expected);
    }

    @Test
    void componentTimingsCapabilityIsExposedOnlyWhenEnabledAndSessionVisible() throws Exception {
        var store = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var active = new SessionRecord("tenant", "session", "qwen-code", "title", "ACTIVE",
                null, null, 0, 0, 1, 1, null, 1);
        when(store.requireSession("tenant", "session")).thenReturn(active);

        ObjectMapper mapper = new ObjectMapper();
        var disabledCaps = service.getWebShellSession("tenant", "actor", "session").capabilities();
        assertThat(disabledCaps.componentTimings()).isNull();
        assertThat(mapper.readTree(mapper.writeValueAsString(disabledCaps)).has("componentTimings")).isFalse();

        var settings = mock(ManagedAgentSettings.class);
        when(settings.isSessionComponentTimingsEnabled()).thenReturn(true);
        service.configureComponentTimings(settings);

        var enabledCaps = service.getWebShellSession("tenant", "actor", "session").capabilities();
        assertThat(enabledCaps.componentTimings()).isTrue();
        assertThat(mapper.readTree(mapper.writeValueAsString(enabledCaps)).path("componentTimings").asBoolean())
                .isTrue();

        var deleted = new SessionRecord("tenant", "deleted", "qwen-code", "title", "CLOSED",
                null, null, 0, 0, 1, 1, 100L, 1);
        when(store.requireSession("tenant", "deleted")).thenReturn(deleted);
        var deletedCaps = service.getWebShellSession("tenant", "actor", "deleted").capabilities();
        assertThat(deletedCaps.componentTimings()).isNull();
        assertThat(mapper.readTree(mapper.writeValueAsString(deletedCaps)).has("componentTimings")).isFalse();
    }

    @Test
    void externalShellForegroundCapabilityAlsoHonoursTheImmutablyCreatedMode() {
        var store = mock(AgentStateStore.class);
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var harness = mock(HarnessConnector.class);
        var service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, workspaces,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var workspace = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        // The Session was created with yolo; the owner has since selected default.
        var session = new SessionRecord("tenant", "session", "qwen-code", "1", "title",
                "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, workspace, "yolo",
                WorkspaceToolProfiles.EXTERNAL_SHELL, null, 0);
        when(store.workspaceFilesEnabled()).thenReturn(true);
        when(store.workspaceShellEnabled()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsLifecycle(anyString())).thenReturn(true);
        when(harness.supportsSavedLifecycle(WorkspaceToolProfiles.EXTERNAL_SHELL)).thenReturn(true);
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(false);
        when(workspaces.externalShellAllowed(workspace)).thenReturn(true);
        when(workspaces.canRead("tenant", "actor", "workspace")).thenReturn(true);
        when(store.sessionsWithExecutionRegistryFacts(eq("tenant"), any()))
                .thenReturn(Set.of("session"));
        when(store.findApprovalOwners("tenant", "actor", List.of("session")))
                .thenReturn(Set.of("session"));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.findApprovalSelections("tenant", List.of("session")))
                .thenReturn(Map.of("session",
                        new com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection("default", 1)));

        // Dispatch rebuilds the Harness Session from the immutable initial yolo mode, so the
        // capability must stay unavailable even though the effective selection is asking.
        assertThat(service.getWebShellSession("tenant", "actor", "session")
                .capabilities().foregroundShell()).isFalse();
    }
}
