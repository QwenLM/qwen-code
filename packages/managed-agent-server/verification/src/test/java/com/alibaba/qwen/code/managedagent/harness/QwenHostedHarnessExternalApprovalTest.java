package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.daemon.PromptReceipt;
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
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

import java.time.Duration;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class QwenHostedHarnessExternalApprovalTest {
    private static final String SESSION_ID = "33333333-3333-4333-8333-333333333333";
    private static final String BOOT_ID = "44444444-4444-4444-8444-444444444444";
    private static final String PROMPT_0 = "55555555-5555-4555-8555-555555555555";
    private static final String PROMPT_1 = "77777777-7777-4777-8777-777777777777";
    private static final List<Map<String, Object>> CONTENT = List.of(Map.of("type", "text", "text", "hello"));
    private static final String DIGEST = SubmitHarnessTurn.computePayloadDigest(CONTENT);

    @ParameterizedTest
    @ValueSource(strings = {WorkspaceToolProfiles.EXTERNAL_FILES, WorkspaceToolProfiles.EXTERNAL_SHELL})
    void forwardsPositiveApprovalSelectionAndGatesOldHarnessesForPinnedExternalProfiles(String profile) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        var attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getLifecycleProtocolVersion()).thenReturn(1);
        when(capabilities.getFeatures()).thenReturn(List.of(profile));
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.loadSession(any())).thenReturn(attached);
        when(client.submitTurn(any())).thenReturn(mock(PromptReceipt.class));

        var binding = new ContextBinding("tenant-a", "selected-workspace", 1, "storage", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var session = new SessionRecord("tenant-a", SESSION_ID,
                "agent_00112233445566778899aabbccddeeff", "2",
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                binding, "default", profile, "a".repeat(64));
        var sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(sessions.findTurnSelection(any(), any(), any())).thenReturn(new TurnSelection(null, null));
        when(sessions.findTurnApprovalSelection("tenant-a", SESSION_ID, PROMPT_0))
                .thenReturn(new WebShellApprovalSelection("default", 0));
        when(sessions.findTurnApprovalSelection("tenant-a", SESSION_ID, PROMPT_1))
                .thenReturn(new WebShellApprovalSelection("auto-edit", 1));
        when(sessions.findApprovalSelections("tenant-a", List.of(SESSION_ID)))
                .thenReturn(Map.of(SESSION_ID, new WebShellApprovalSelection("default", 0)));

        var execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.isExternal(binding)).thenReturn(true);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        var definitions = mock(JdbcManagedAgentDefinitionStore.class);
        when(definitions.pinnedContent(session)).thenReturn(Map.of());
        var resources = mock(JdbcManagedSessionStore.class);

        var settings = properties();
        var connector = new QwenHostedHarnessConnector(settings, sessions, execution, actions, definitions, resources);
        ReflectionTestUtils.setField(connector, "client", client);

        // Revision 0 omits approvalSelection even before approval-selection features are advertised.
        connector.submit("tenant-a", SESSION_ID, PROMPT_0, CONTENT, DIGEST, "turn-0", () -> true);

        // Positive revision requires both approval-selection/1 and agent-definition-approval-selection/1.
        when(sessions.findApprovalSelections("tenant-a", List.of(SESSION_ID)))
                .thenReturn(Map.of(SESSION_ID, new WebShellApprovalSelection("auto-edit", 1)));
        when(capabilities.getFeatures()).thenReturn(List.of(profile, "approval-selection/1"));
        assertThatThrownBy(() -> connector.submit("tenant-a", SESSION_ID, PROMPT_1, CONTENT, DIGEST, "turn-1", () -> true))
                .hasMessageContaining("approval selection is unavailable");

        when(capabilities.getFeatures()).thenReturn(List.of(
                profile, "approval-selection/1", "agent-definition-approval-selection/1"));
        connector.submit("tenant-a", SESSION_ID, PROMPT_1, CONTENT, DIGEST, "turn-1", () -> true);

        var sent = ArgumentCaptor.forClass(SubmitHarnessTurn.class);
        verify(client, times(2)).submitTurn(sent.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(sent.getAllValues().get(0), "toJson"))
                .doesNotContainKey("approvalSelection");
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(sent.getAllValues().get(1), "toJson"))
                .containsEntry("approvalSelection", Map.of("mode", "auto-edit", "revision", 1L));

        var load = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(load.capture());
        Map<String, Object> loadBody = ReflectionTestUtils.invokeMethod(load.getValue(), "toJson");
        assertThat(loadBody).containsEntry("agentDefinition", Map.of(
                "agentId", session.agentId(), "revision", "2", "digest", "a".repeat(64)));

        // Dropping agent-definition-approval-selection/1 blocks execution attachments while keeping cancellation.
        clearInvocations(client);
        when(capabilities.getFeatures()).thenReturn(List.of(profile, "approval-selection/1"));
        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, false))
                .hasMessageContaining("approval selection is unavailable");
        assertThatThrownBy(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, false))
                .hasMessageContaining("approval selection is unavailable");
        assertThatThrownBy(() -> connector.continueManagedRuntime(
                "tenant-a", SESSION_ID, PROMPT_1, "checkpoint", "activation"))
                .hasMessageContaining("approval selection is unavailable");
        var response = new ObjectMapper().createObjectNode().put("optionId", "allow")
                .put("inputRevision", 1L).put("policyRevision", "hosted-tool-approval/1");
        assertThatThrownBy(() -> connector.resolveAction("tenant-a", SESSION_ID, "action", response))
                .hasMessageContaining("approval selection is unavailable");
        verify(client, never()).loadSession(any());
        verify(client, never()).createSession(any());
        verify(client, never()).resolveAction(any(), any(), any(), anyLong(), any());

        when(capabilities.getFeatures()).thenReturn(List.of(profile, "targeted-cancel/1"));
        connector.recoverManagedCancellation("tenant-a", SESSION_ID, PROMPT_1);
        verify(client).loadSession(any());
    }

    private static ManagedAgentProperties properties() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setToken("token");
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        properties.getSessionStore().setWorkspaceId("workspace-a");
        properties.getSessionStore().setWriterLeaseDuration(Duration.ofSeconds(60));
        return properties;
    }
}
