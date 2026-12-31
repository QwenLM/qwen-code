package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class QwenHostedHarnessNewSessionRegressionTest {
    private static final String BOOT_ID = "11111111-1111-4111-8111-111111111111";
    private static final String SESSION_ID = "33333333-3333-4333-8333-333333333333";

    @Test
    void createsNewDurableSessionWithoutFirstLoadingIt() {
        HostedHarnessClient client = client();
        HarnessSessionRef session = mock(HarnessSessionRef.class);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenThrow(new AssertionError("A new durable session must not"
                        + " be loaded before creation"));
        when(client.createSession(any(CreateHarnessSession.class)))
                .thenReturn(session);
        when(session.getHarnessBootId()).thenReturn(BOOT_ID);
        QwenHostedHarnessConnector connector = connector(client, sessions(null));

        HarnessConnector.Attachment attachment = connector.createOrLoad(
                "tenant-a", SESSION_ID, false);

        assertThat(attachment.bootId()).isEqualTo(BOOT_ID);
        verify(client).createSession(any(CreateHarnessSession.class));
        verify(client, never()).loadSession(any(LoadHarnessSession.class));
    }

    @Test
    void aRenameOnAnotherReplicaLeavesTheFirstAttachmentToTheTurn() {
        var client = client();
        var attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        var turnReplica = connector(client, sessions(null));
        var renameReplica = connector(client, sessions(null));
        // The rename lands while the first open is still in flight.
        when(client.createSession(any(CreateHarnessSession.class))).thenAnswer(call -> {
            renameReplica.rename("tenant-a", SESSION_ID, "title", 1);
            return attached;
        });

        assertThat(turnReplica.createOrLoad("tenant-a", SESSION_ID, false).bootId()).isEqualTo(BOOT_ID);

        verify(client).createSession(any(CreateHarnessSession.class));
        verify(client, never()).loadSession(any(LoadHarnessSession.class));
        verify(client, never()).updateSessionTitle(any(), any(), anyLong());
    }

    @Test
    void aRenameReachesABoundSessionThatAnotherReplicaAttached() {
        var client = client();
        var attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);

        connector(client, sessions(BOOT_ID)).rename("tenant-a", SESSION_ID, "title", 2);

        verify(client).updateSessionTitle(attached, "title", 2);
    }

    @Test
    void aRenameReachesAnUnboundSessionThatThisReplicaAttached() {
        var client = client();
        var attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.createSession(any(CreateHarnessSession.class))).thenReturn(attached);
        var connector = connector(client, sessions(null));
        connector.createOrLoad("tenant-a", SESSION_ID, false);

        connector.rename("tenant-a", SESSION_ID, "title", 3);

        verify(client).updateSessionTitle(attached, "title", 3);
        verify(client, never()).loadSession(any(LoadHarnessSession.class));
    }

    private static HostedHarnessClient client() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        return client;
    }

    private static AgentStateStore sessions(String harnessBootId) {
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(
                new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                        "ACTIVE", harnessBootId, null, 0, 0, 1, 1, null, 1));
        return sessions;
    }

    private static QwenHostedHarnessConnector connector(HostedHarnessClient client, AgentStateStore sessions) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest("sha256:"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        properties.getSessionStore().setWorkspaceId("workspace-a");
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties, sessions,
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        return connector;
    }
}
