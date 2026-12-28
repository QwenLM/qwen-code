package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ManagedModelHealthModels.ModelHealthSnapshot;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelHealthStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.WorkspaceSummary;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedModelHealthServiceTest {
    private static final long FIXED_NOW = 1_750_000_000_000L;
    private static final Clock FIXED_CLOCK = Clock.fixed(Instant.ofEpochMilli(FIXED_NOW), ZoneOffset.UTC);

    @Test
    void rejectsBlankOrControlCharacterWorkspaceIdWithBadRequest() {
        ManagedModelHealthStore store = mock(ManagedModelHealthStore.class);
        ManagedWorkspaceRegistry workspaces = mock(ManagedWorkspaceRegistry.class);
        ManagedModelHealthService service = new ManagedModelHealthService(store, workspaces, FIXED_CLOCK);

        for (String invalid : List.of("", "   ", "ws\n1", "a".repeat(513))) {
            assertThatThrownBy(() -> service.query("tenant-1", "actor-1", invalid))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(400);
                        assertThat(error.getCode()).isEqualTo("invalid_request");
                    });
        }
        verifyNoInteractions(store, workspaces);
    }

    @Test
    void rejectsUnreadableWorkspaceWithoutFallingBackToGlobalScope() {
        ManagedModelHealthStore store = mock(ManagedModelHealthStore.class);
        ManagedWorkspaceRegistry workspaces = mock(ManagedWorkspaceRegistry.class);
        when(workspaces.findReadable("tenant-1", "actor-1", "ws-hidden")).thenReturn(null);
        ManagedModelHealthService service = new ManagedModelHealthService(store, workspaces, FIXED_CLOCK);

        assertThatThrownBy(() -> service.query("tenant-1", "actor-1", "ws-hidden"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("workspace_not_found");
                });
        verify(workspaces).findReadable("tenant-1", "actor-1", "ws-hidden");
        verifyNoInteractions(store);
    }

    @Test
    void passesBoundedLimitAndVerifiedWorkspaceToStore() {
        ManagedModelHealthStore store = mock(ManagedModelHealthStore.class);
        ManagedWorkspaceRegistry workspaces = mock(ManagedWorkspaceRegistry.class);
        WorkspaceSummary summary = mock(WorkspaceSummary.class);
        when(workspaces.findReadable("tenant-1", "actor-1", "ws-1")).thenReturn(summary);
        when(store.findRecentVisibleStatistics("tenant-1", "actor-1", "ws-1", ManagedModelHealthService.MAX_SESSIONS_SCANNED))
                .thenReturn(List.of());
        ManagedModelHealthService service = new ManagedModelHealthService(store, workspaces, FIXED_CLOCK);

        ModelHealthSnapshot snapshot = service.query("tenant-1", "actor-1", " ws-1 ");

        assertThat(snapshot.v()).isEqualTo(1);
        assertThat(snapshot.generatedAt()).isEqualTo(FIXED_NOW);
        assertThat(snapshot.routes()).isEmpty();
        verify(workspaces).findReadable("tenant-1", "actor-1", "ws-1");
        verify(store).findRecentVisibleStatistics("tenant-1", "actor-1", "ws-1", ManagedModelHealthService.MAX_SESSIONS_SCANNED);
    }

    @Test
    void omitsWorkspaceCheckWhenWorkspaceIdIsNull() {
        ManagedModelHealthStore store = mock(ManagedModelHealthStore.class);
        ManagedWorkspaceRegistry workspaces = mock(ManagedWorkspaceRegistry.class);
        when(store.findRecentVisibleStatistics("tenant-1", "actor-1", null, ManagedModelHealthService.MAX_SESSIONS_SCANNED))
                .thenReturn(List.of());
        ManagedModelHealthService service = new ManagedModelHealthService(store, workspaces, FIXED_CLOCK);

        ModelHealthSnapshot snapshot = service.query("tenant-1", "actor-1", null);

        assertThat(snapshot.routes()).isEmpty();
        verifyNoInteractions(workspaces);
        verify(store).findRecentVisibleStatistics("tenant-1", "actor-1", null, ManagedModelHealthService.MAX_SESSIONS_SCANNED);
    }
}
