package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ExternalOwnerRecoveryRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalOwnerLossDeclarer;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ExternalOwnerRecoveryServiceTest {
    @Test
    @SuppressWarnings("unchecked")
    void infrastructureFailurePropagatesFromConfirmButWithholdsListProjection() {
        var sessions = mock(ManagedAgentService.class);
        var workspaces = mock(ManagedWorkspaceRegistry.class);
        var repository = mock(ExternalOwnerRecoveryRepository.class);
        var settings = mock(ManagedAgentSettings.class);
        var broker = mock(ManagedAgentSettings.RuntimeBroker.class);
        var declarers = mock(ObjectProvider.class);
        var declarer = mock(ExternalOwnerLossDeclarer.class);
        when(settings.getRuntimeBroker()).thenReturn(broker);
        when(broker.isExternalWorkspaceEnabled()).thenReturn(true);
        when(broker.isExternalOwnerRecoveryEnabled()).thenReturn(true);
        doReturn(declarer).when(declarers).getIfAvailable();
        var binding = new ContextBinding("tenant", "workspace", 1,
                "storage", ".", "config", 1);
        var session = new SessionRecord("tenant", "session", "qwen-code",
                null, null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 0,
                binding, "yolo", "hosted-workspace-shell/1");
        when(sessions.requireReadableSession("tenant", "actor", "session"))
                .thenReturn(session);
        when(workspaces.isSessionOwner("tenant", "actor", "session"))
                .thenReturn(true);
        var unavailable = new RuntimeBrokerException(503,
                "runtime_external_unavailable",
                "External storage registration is temporarily unreadable.", true);
        when(repository.isOwnerSelfRecoveryEligible("tenant", "actor", "storage"))
                .thenThrow(unavailable);
        var service = new ExternalOwnerRecoveryService(sessions, workspaces,
                repository, settings, new RequestDigests(), declarers);

        RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class,
                () -> service.confirmReattach("tenant", "actor", "session",
                        "retry-key", null));
        assertEquals(503, error.getStatusCode());
        assertTrue(error.isRetryable());
        assertFalse(service.isConfirmReattachAvailable(session, "actor"));
    }
}
