package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSelection;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.test.util.ReflectionTestUtils;

import java.time.Duration;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ExternalShellApprovalConnectorTest {
    private static final String SESSION_ID = "11111111-1111-4111-8111-111111111111";
    private static final String PROMPT_ID = "22222222-2222-4222-8222-222222222222";
    private static final String BOOT_ID = "boot-external-shell-approval";
    private static final List<Map<String, Object>> CONTENT =
            List.of(Map.of("type", "text", "text", "hello"));
    private static final String DIGEST = SubmitHarnessTurn.computePayloadDigest(CONTENT);

    @ParameterizedTest
    @CsvSource({
            "yolo, yolo, 0",
            "default, yolo, 1",
            "default, auto, 1",
            "yolo, default, 1"
    })
    void externalShellNonAskingModesFailClosedWhenHarnessWithdrawsFeature(
            String initialMode, String selectedMode, long revision) throws Exception {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        var attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getLifecycleProtocolVersion()).thenReturn(1);
        when(capabilities.getFeatures()).thenReturn(List.of(
                "approval-selection/1",
                "auto-approval/1",
                "external-shell-approval-selection/1",
                WorkspaceToolProfiles.EXTERNAL_SHELL));
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn(initialMode);
        when(client.createSession(any())).thenReturn(attached);
        when(client.loadSession(any())).thenReturn(attached);

        var sessions = mock(AgentStateStore.class);
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "ext-ws", 1, "storage", ".",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1),
                initialMode, WorkspaceToolProfiles.EXTERNAL_SHELL, null);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(sessions.findApprovalSelections("tenant-a", List.of(SESSION_ID)))
                .thenReturn(Map.of(SESSION_ID, new WebShellApprovalSelection(selectedMode, revision)));
        when(sessions.findTurnApprovalSelection("tenant-a", SESSION_ID, PROMPT_ID))
                .thenReturn(new WebShellApprovalSelection(selectedMode, revision));
        when(sessions.findTurnSelection(any(), any(), any())).thenReturn(new TurnSelection(null, null));

        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest("digest");
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        properties.getSessionStore().setWorkspaceId("workspace-a");
        properties.getSessionStore().setWriterLeaseDuration(Duration.ofSeconds(60));
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn(initialMode);
        var definitions = mock(JdbcManagedAgentDefinitionStore.class);
        var workspaceExecution = mock(JdbcWorkspaceExecutionStore.class);
        when(workspaceExecution.isExternal(session.workspace())).thenReturn(true);
        var connector = new QwenHostedHarnessConnector(
                properties, sessions, workspaceExecution,
                actions, definitions, mock(JdbcManagedSessionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);

        connector.createOrLoad("tenant-a", SESSION_ID, false);
        clearInvocations(client);

        // Withdraw external-shell-approval-selection/1 while keeping approval-selection/1 and auto-approval/1.
        when(capabilities.getFeatures()).thenReturn(List.of(
                "approval-selection/1",
                "auto-approval/1",
                WorkspaceToolProfiles.EXTERNAL_SHELL));

        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, false))
                .hasMessageContaining("external Shell approval selection is unavailable");
        assertThatThrownBy(() -> connector.submit("tenant-a", SESSION_ID, PROMPT_ID, CONTENT,
                DIGEST, "turn-1", () -> true))
                .hasMessageContaining("external Shell approval selection is unavailable");
        verify(client, never()).loadSession(any());
        verify(client, never()).createSession(any());
        verify(client, never()).submitTurn(any());
    }
}
