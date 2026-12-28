package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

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

class QwenHostedHarnessAskUserQuestionControlTest {
    private static final String TENANT = "tenant-a";
    private static final String SESSION_ID = "33333333-3333-4333-8333-333333333333";
    private static final String BOOT_ID = "11111111-1111-4111-8111-111111111111";

    @Test
    void advertisesCapabilityAndGatesServesAndAttachOnOlderHarness() {
        var sessions = mock(AgentStateStore.class);
        var disabled = sessionRecord(false);
        var enabled = sessionRecord(true);

        var oldConnector = connector(sessions, client(List.of("approval-selection/1")));
        assertThat(oldConnector.supportsAskUserQuestionControl()).isFalse();
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(enabled);
        assertThat(oldConnector.serves(TENANT, SESSION_ID, null)).isTrue();
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(disabled);
        assertThat(oldConnector.serves(TENANT, SESSION_ID, null)).isFalse();
        assertThatThrownBy(() -> oldConnector.createOrLoad(TENANT, SESSION_ID, false))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("ask_user_question");

        var newConnector = connector(sessions, client(List.of("ask-user-question-control/1")));
        assertThat(newConnector.supportsAskUserQuestionControl()).isTrue();
        assertThat(newConnector.serves(TENANT, SESSION_ID, null)).isTrue();
    }

    @Test
    void createAndLoadForwardAskUserQuestionFalseOnlyWhenDisabled() {
        var sessions = mock(AgentStateStore.class);
        var client = client(List.of("ask-user-question-control/1"));
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessSessionId()).thenReturn(SESSION_ID);
        when(ref.getHarnessClientId()).thenReturn("client-1");
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.createSession(any())).thenReturn(ref);
        when(client.loadSession(any())).thenReturn(ref);

        // Disabled Session sends askUserQuestionEnabled=false on create and load.
        var disabled = sessionRecord(false);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(disabled);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(disabled));
        var createConnector = connector(sessions, client);
        createConnector.createOrLoad(TENANT, SESSION_ID, false);
        var createCaptor = ArgumentCaptor.forClass(CreateHarnessSession.class);
        verify(client).createSession(createCaptor.capture());
        Map<String, Object> createWire = ReflectionTestUtils.invokeMethod(createCaptor.getValue(), "toJson");
        assertThat(createWire).containsEntry("askUserQuestionEnabled", false);

        var loadConnector = connector(sessions, client);
        loadConnector.createOrLoad(TENANT, SESSION_ID, true);
        var loadCaptor = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(loadCaptor.capture());
        Map<String, Object> loadWire = ReflectionTestUtils.invokeMethod(loadCaptor.getValue(), "toJson");
        assertThat(loadWire).containsEntry("askUserQuestionEnabled", false);

        // Enabled Session omits askUserQuestionEnabled on create and load.
        var enabledClient = client(List.of("ask-user-question-control/1"));
        when(enabledClient.createSession(any())).thenReturn(ref);
        when(enabledClient.loadSession(any())).thenReturn(ref);
        var enabled = sessionRecord(true);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(enabled);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(enabled));
        connector(sessions, enabledClient).createOrLoad(TENANT, SESSION_ID, false);
        var enabledCreate = ArgumentCaptor.forClass(CreateHarnessSession.class);
        verify(enabledClient).createSession(enabledCreate.capture());
        Map<String, Object> enabledWire = ReflectionTestUtils.invokeMethod(enabledCreate.getValue(), "toJson");
        assertThat(enabledWire).doesNotContainKey("askUserQuestionEnabled");
        verify(enabledClient, never()).loadSession(any());
    }

    private static QwenHostedHarnessConnector connector(AgentStateStore sessions, HostedHarnessClient client) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        var connector = new QwenHostedHarnessConnector(properties, sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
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

    private static SessionRecord sessionRecord(boolean askUserQuestionEnabled) {
        return new SessionRecord(
                TENANT, SESSION_ID, "qwen-code", null, null, "ACTIVE", null, null,
                0L, 0L, 0L, 0L, 0L, null, 0L, null, "default", null, null, 0,
                null, null, false, null, null, false, askUserQuestionEnabled, false);
    }
}
