package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.RecoveryStatus;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.SessionRecoveryRepository;
import com.alibaba.qwen.code.managedagent.repository.SessionRecoveryRepository.HeadRecovery;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.support.StaticListableBeanFactory;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** #20931: reads that only need Session metadata must not ask the Harness for recovery evidence. */
class ManagedAgentSessionMetadataReadTest {
    private final AgentStateStore store = mock(AgentStateStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final JdbcManagedWorkspaceRegistry workspaces = mock(JdbcManagedWorkspaceRegistry.class);
    private final SessionRecoveryRepository recoveries = mock(SessionRecoveryRepository.class);
    private final SessionRecord session = new SessionRecord("tenant", "session",
            "qwen-code", "title", "ACTIVE", "boot", "epoch", 1, 1, 1, 1, null, 1);
    private final ManagedAgentService service = new ManagedAgentService(store, new RequestDigests(),
            mock(HarnessCoordinator.class), harness, workspaces, new SdkHarnessRules());

    @BeforeEach
    void setup() {
        var recovery = new SessionRecoveryService(service, store, mock(HarnessCoordinator.class), harness,
                recoveries, mock(ManagedSessionStore.class));
        service.setRecoveryServices(new StaticListableBeanFactory(Map.of("recovery", recovery))
                .getBeanProvider(SessionRecoveryService.class));
        when(store.requireSession("tenant", "session")).thenReturn(session);
        // A settled Turn on a live head: durable state alone cannot prove
        // readiness, so a full read must ask the Harness.
        var turn = new TurnRecord("tenant", "session", "turn", "private-prompt", List.of(),
                "digest", "FAILED", true, "epoch", 1L, null, null, 3, 3, 0, 10_000L,
                "failure", "original diagnostic", 1, 2, 2L, 1);
        when(store.findLatestTurns("tenant", List.of("session"))).thenReturn(Map.of("session",
                new TurnSummary("session", "turn", "FAILED", 1, 2L, "failure")));
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(turn));
        when(recoveries.heads("tenant", "session")).thenReturn(List.of(new HeadRecovery("READY", null,
                "ACTIVE", null, null, 1L, false, null, null, false, false)));
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void metadataReadsSendNoProbeWhereAFullReadNeedsLiveEvidence(boolean attached) {
        var ready = new RecoveryStatus("ready", null, "private-prompt", true, true, true);
        if (attached) {
            when(harness.cachedRecoveryAttachment("tenant", "session"))
                    .thenReturn(new Attachment("boot", null, 1L, "epoch"));
            when(harness.inspectRecovery("tenant", "session", "private-prompt")).thenReturn(ready);
        } else {
            when(harness.inspectUnattachedRecovery(session, "private-prompt")).thenReturn(ready);
        }

        var metadata = service.getPublicSessionMetadata("tenant", "actor", "session");

        assertThat(metadata.recovery()).isNull();
        verify(harness, never()).inspectRecovery(anyString(), anyString(), any());
        verify(harness, never()).inspectUnattachedRecovery(any(), any());

        var full = service.getPublicSession("tenant", "actor", "session");

        assertThat(full.recovery().nextTurnAllowed()).isTrue();
        assertThat(full.withRecovery(null)).isEqualTo(metadata);
        verify(harness).inspectRecovery("tenant", "session", "private-prompt");
        verify(harness, times(attached ? 0 : 1)).inspectUnattachedRecovery(session, "private-prompt");
    }

    @Test
    void metadataReadsKeepTheSessionVisibilityCheck() {
        var owned = new SessionRecord("tenant", "session", "qwen-code", null, "title", "ACTIVE",
                "boot", "epoch", 1, 1, 0, 1, 1, null, 1, null, null, null, null, 0, null, null, true,
                null, null);
        when(store.requireSession("tenant", "session")).thenReturn(owned);

        assertThatThrownBy(() -> service.getPublicSessionMetadata("tenant", "actor", "session"))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        refused -> assertThat(refused.getStatus()).isEqualTo(404));
        assertThatThrownBy(() -> service.getWebShellSessionMetadata("tenant", "actor", "session"))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        refused -> assertThat(refused.getStatus()).isEqualTo(404));
        verify(harness, never()).inspectRecovery(anyString(), anyString(), any());
    }

    @Test
    void webShellMetadataReadsSkipHarnessRecoveryProbeWhileFullWebShellReadsKeepIt() {
        var ready = new RecoveryStatus("ready", null, "private-prompt", true, true, true);
        when(harness.cachedRecoveryAttachment("tenant", "session"))
                .thenReturn(new Attachment("boot", null, 1L, "epoch"));
        when(harness.inspectRecovery("tenant", "session", "private-prompt")).thenReturn(ready);

        var metadata = service.getWebShellSessionMetadata("tenant", "actor", "session");

        assertThat(metadata.recovery()).isNull();
        verify(harness, never()).inspectRecovery(anyString(), anyString(), any());
        verify(harness, never()).inspectUnattachedRecovery(any(), any());

        var full = service.getWebShellSession("tenant", "actor", "session");

        assertThat(full.recovery().nextTurnAllowed()).isTrue();
        assertThat(full.withRecovery(null)).isEqualTo(metadata);
        verify(harness).inspectRecovery("tenant", "session", "private-prompt");
    }
}
