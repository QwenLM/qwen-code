package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** Every Turn dispatch passes the approval-selection gate twice; it reads the active Turn only when needed. */
class QwenHostedHarnessActiveTurnReadTest {
    private static final String SESSION_ID = "33333333-3333-4333-8333-333333333333";
    private static final String BOOT_ID = "11111111-1111-4111-8111-111111111111";

    @Test
    void aHarnessThatTakesAttachmentsLoadsWithoutReadingTheActiveTurn() {
        AgentStateStore sessions = sessions();
        HostedHarnessClient client = client(List.of("input-attachments/1"));

        connector(client, sessions).recoverManagedRuntime("tenant-a", SESSION_ID, false);

        verify(client).loadSession(any(LoadHarnessSession.class));
        verify(sessions, never()).findActiveTurns(any(), any());
        verify(sessions, never()).findTurn(any(), any(), any());
    }

    @Test
    void aHarnessWithoutAttachmentsStillRefusesAnActiveTurnThatCarriesOne() {
        AgentStateStore sessions = sessions();
        TurnSummary active = mock(TurnSummary.class);
        when(active.turnId()).thenReturn("active-turn");
        when(sessions.findActiveTurns("tenant-a", List.of(SESSION_ID))).thenReturn(Map.of(SESSION_ID, active));
        TurnRecord turn = mock(TurnRecord.class);
        when(turn.input()).thenReturn(List.of(Map.of("type", "image")));
        when(sessions.findTurn("tenant-a", SESSION_ID, "active-turn")).thenReturn(Optional.of(turn));
        HostedHarnessClient client = client(List.of());

        assertThatThrownBy(() -> connector(client, sessions).recoverManagedRuntime("tenant-a", SESSION_ID, false))
                .hasMessageContaining("input attachments are unavailable");
        verify(client, never()).loadSession(any(LoadHarnessSession.class));
    }

    private static HostedHarnessClient client(List<String> features) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(features);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        return client;
    }

    private static AgentStateStore sessions() {
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(
                new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                        "ACTIVE", null, null, 0, 0, 1, 1, null, 1));
        return sessions;
    }

    private static QwenHostedHarnessConnector connector(HostedHarnessClient client, AgentStateStore sessions) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        properties.getSessionStore().setWorkspaceId("workspace-a");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions,
                mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        return connector;
    }
}
