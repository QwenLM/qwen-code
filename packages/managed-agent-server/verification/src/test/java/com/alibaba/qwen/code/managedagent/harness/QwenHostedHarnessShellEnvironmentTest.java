package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.PromptReceipt;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSelection;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class QwenHostedHarnessShellEnvironmentTest {
    private static final String TENANT = "tenant-a";
    private static final String SESSION_ID = "33333333-3333-4333-8333-333333333333";
    private static final String BOOT_ID = "11111111-1111-4111-8111-111111111111";
    private static final String PROMPT_ID = "66666666-6666-4666-8666-666666666666";
    private static final List<Map<String, Object>> CONTENT = List.of(Map.of("type", "text", "text", "hi"));
    private static final String DIGEST = SubmitHarnessTurn.computePayloadDigest(CONTENT);

    @Test
    void aSessionWithValuesNeverGoesToAnOlderHarness() {
        var sessions = mock(AgentStateStore.class);
        var older = connector(sessions, List.of("model-selection/1"));
        assertThat(older.supportsShellEnvironment()).isFalse();
        assertThat(connector(sessions, List.of("shell-environment/1")).supportsShellEnvironment()).isTrue();

        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false));
        assertThat(older.serves(TENANT, SESSION_ID, null)).isTrue();
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(true)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(true));
        assertThat(older.serves(TENANT, SESSION_ID, null)).isFalse();
    }

    @Test
    void submitSendsTheFrozenValuesAndRefusesAnOlderHarnessBeforeSending() {
        var sessions = mock(AgentStateStore.class);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false));
        Map<String, String> frozen = new HashMap<>();
        frozen.put("PROJECT_ID", "alpha");
        frozen.put("RESOURCE_GROUP_ID", null);
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(null, frozen));

        var oldClient = client(List.of("model-selection/1"));
        assertThatThrownBy(() -> submit(sessions, oldClient)).hasMessageContaining("Shell environment")
                .hasMessageNotContaining("alpha");
        verify(oldClient, never()).submitTurn(any());

        var newClient = client(List.of("shell-environment/1"));
        assertThat(sent(sessions, newClient)).containsEntry("shellEnvironment", frozen);

        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(null, null));
        assertThat(sent(sessions, client(List.of("model-selection/1")))).doesNotContainKey("shellEnvironment");
    }

    private static Map<String, Object> sent(AgentStateStore sessions, HostedHarnessClient client) {
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessSessionId()).thenReturn(SESSION_ID);
        when(ref.getHarnessClientId()).thenReturn("client-1");
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.createSession(any())).thenReturn(ref);
        when(client.loadSession(any())).thenReturn(ref);
        when(client.submitTurn(any())).thenReturn(mock(PromptReceipt.class));
        submit(sessions, client);
        var captor = ArgumentCaptor.forClass(SubmitHarnessTurn.class);
        verify(client).submitTurn(captor.capture());
        return ReflectionTestUtils.invokeMethod(captor.getValue(), "toJson");
    }

    private static void submit(AgentStateStore sessions, HostedHarnessClient client) {
        var connector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        connector.submit(TENANT, SESSION_ID, PROMPT_ID, CONTENT, DIGEST, "turn-1", () -> true);
    }

    private static QwenHostedHarnessConnector connector(AgentStateStore sessions, List<String> features) {
        var connector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client(features));
        return connector;
    }

    private static HostedHarnessClient client(List<String> features) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(features);
        return client;
    }

    private static ManagedAgentProperties properties() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        return properties;
    }

    private static SessionRecord sessionRecord(boolean shellEnvironment) {
        return new SessionRecord(
                TENANT, SESSION_ID, "qwen-code", null, null, "ACTIVE", null, null,
                0L, 0L, 0L, 0L, 0L, null, 0L, null, "default", null, null, 0,
                null, null, false, null, null, false, true, shellEnvironment);
    }
}
