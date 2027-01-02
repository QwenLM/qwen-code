package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Source;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/** The control plane tells the Hosted side, on create and on load, whether a Session may delegate. */
class QwenHostedHarnessDelegationTest {
    private static final String TENANT = "tenant-a";
    private static final String SESSION_ID = "33333333-3333-4333-8333-333333333333";
    private static final String BOOT_ID = "11111111-1111-4111-8111-111111111111";
    private static final String FEATURE = "cross-workspace-delegation/1";
    private static final String SHELL = WorkspaceToolProfiles.SHELL;
    private static final Source ALLOWED = source("ACTIVE", "ws-a", SHELL, false, false, false);

    private ContextBinding local;
    private final AgentStateStore sessions = mock(AgentStateStore.class);
    private final SessionDelegationStore delegations = mock(SessionDelegationStore.class);

    @BeforeEach
    void setUp() {
        session("default");
        when(delegations.source(TENANT, SESSION_ID)).thenReturn(ALLOWED);
    }

    @Test
    void createAndLoadSayThatTheSessionMayDelegate() {
        assertThat(created(true, List.of(FEATURE))).containsEntry("crossWorkspaceDelegation", true);
        assertThat(loaded(true, List.of(FEATURE))).containsEntry("crossWorkspaceDelegation", true);
    }

    @Test
    void localWorktreesRequireTheirOwnFeatureAndBinding() {
        local = new ContextBinding(TENANT, "ws-a", 1, "storage", "project", "config", 1);
        session(SHELL);
        var features = List.of("same-workspace-worktree-delegation/1");
        var parent = sessions.requireSession(TENANT, SESSION_ID);
        var connector = connector(false, client(features));
        assertThat((Boolean) ReflectionTestUtils.invokeMethod(connector, "mayDelegateWorktree", parent)).isFalse();
        when(delegations.localProject(TENANT, SESSION_ID)).thenReturn(local);
        assertThat((Boolean) ReflectionTestUtils.invokeMethod(connector, "mayDelegateWorktree", parent)).isTrue();
        var old = connector(false, client(List.of(FEATURE)));
        assertThat((Boolean) ReflectionTestUtils.invokeMethod(old, "mayDelegateWorktree", parent)).isFalse();
    }

    @Test
    void storageRootOnlyOffersCrossWorkspaceDelegation() {
        local = new ContextBinding(TENANT, "ws-a", 1, "storage", ".", "config", 1);
        session(SHELL);
        when(delegations.localProject(TENANT, SESSION_ID)).thenReturn(local);
        var features = List.of(FEATURE, "same-workspace-worktree-delegation/1");
        var connector = connector(true, client(features));
        var parent = sessions.requireSession(TENANT, SESSION_ID);
        assertThat((Boolean) ReflectionTestUtils.invokeMethod(connector, "mayDelegateWorktree", parent)).isFalse();
        assertThat((Boolean) ReflectionTestUtils.invokeMethod(connector, "mayDelegate", parent)).isTrue();
    }

    @Test
    void theSettingAndTheHarnessBothDecide() {
        assertThat(created(false, List.of(FEATURE))).doesNotContainKey("crossWorkspaceDelegation");
        assertThat(created(true, List.of())).doesNotContainKey("crossWorkspaceDelegation");
        verifyNoInteractions(delegations);
    }

    @Test
    void aForegroundOnlySessionIsNeverOfferedIt() {
        session(WorkspaceToolProfiles.CONFINED_SHELL);
        assertThat(loaded(true, List.of(FEATURE))).doesNotContainKey("crossWorkspaceDelegation");
        verifyNoInteractions(delegations);
    }

    @ParameterizedTest
    @MethodSource("refusedSources")
    void aSessionThatMayNotDelegateIsNotOfferedIt(Source source) {
        when(delegations.source(TENANT, SESSION_ID)).thenReturn(source);
        assertThat(created(true, List.of(FEATURE))).doesNotContainKey("crossWorkspaceDelegation");
        assertThat(loaded(true, List.of(FEATURE))).doesNotContainKey("crossWorkspaceDelegation");
    }

    static Stream<Source> refusedSources() {
        return Stream.of(null, source("CLOSING", "ws-a", SHELL, false, false, false),
                source("ACTIVE", null, SHELL, false, false, false),
                source("ACTIVE", "ws-a", "default", false, false, false),
                source("ACTIVE", "ws-a", SHELL, true, false, false),
                source("ACTIVE", "ws-a", SHELL, false, true, false),
                source("ACTIVE", "ws-a", SHELL, false, false, true));
    }

    private static Source source(String status, String workspace, String profile, boolean ownerOnly,
            boolean child, boolean delegated) {
        return new Source(status, workspace, profile, ownerOnly, child, delegated, "owner");
    }

    private Map<String, Object> created(boolean enabled, List<String> features) {
        var client = client(features);
        connector(enabled, client).createOrLoad(TENANT, SESSION_ID, false);
        var sent = ArgumentCaptor.forClass(CreateHarnessSession.class);
        verify(client).createSession(sent.capture());
        return ReflectionTestUtils.invokeMethod(sent.getValue(), "toJson");
    }

    private Map<String, Object> loaded(boolean enabled, List<String> features) {
        var client = client(features);
        connector(enabled, client).createOrLoad(TENANT, SESSION_ID, true);
        var sent = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(sent.capture());
        return ReflectionTestUtils.invokeMethod(sent.getValue(), "toJson");
    }

    private QwenHostedHarnessConnector connector(boolean enabled, HostedHarnessClient client) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        properties.getHarness().setCrossWorkspaceDelegationEnabled(enabled);
        if (local != null) {
            properties.getHarness().setSameWorkspaceWorktreeDelegationEnabled(true);
            var broker = properties.getRuntimeBroker();
            broker.setSessionWorktreesEnabled(true);
            broker.setEnabled(true);
            broker.setDurableLocalProcess(true);
            broker.setProvisioner("local-process");
            broker.setBoundSessionIsolationClass("session");
        }
        var connector = new QwenHostedHarnessConnector(properties, sessions, mock(JdbcWorkspaceExecutionStore.class));
        connector.configureSessionDelegations(delegations);
        ReflectionTestUtils.setField(connector, "client", client);
        return connector;
    }

    private static HostedHarnessClient client(List<String> features) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(features);
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessSessionId()).thenReturn(SESSION_ID);
        when(ref.getHarnessClientId()).thenReturn("client-1");
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.createSession(any())).thenReturn(ref);
        when(client.loadSession(any())).thenReturn(ref);
        return client;
    }

    private void session(String toolProfile) {
        var session = new SessionRecord(TENANT, SESSION_ID, "qwen-code", null, null, "ACTIVE", null, null,
                0L, 0L, 0L, 0L, 0L, null, 0L, local, "default", toolProfile, null, 0,
                null, null, false, null, null, false, true, false);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(session);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(session));
    }
}
