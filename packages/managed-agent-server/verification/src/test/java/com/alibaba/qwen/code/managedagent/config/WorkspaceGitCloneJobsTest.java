package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitCloneChannel;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class WorkspaceGitCloneJobsTest {
    private final LocalGitCloneSupervisor supervisor = mock(LocalGitCloneSupervisor.class);
    private final WorkspaceGitCloneJobs.Grant grant = new WorkspaceGitCloneJobs.Grant("t", "a", "v", supervisor);
    private final WorkspaceCreationStore store = mock(WorkspaceCreationStore.class);
    private final WorkspaceGitJournal journal = mock(WorkspaceGitJournal.class);

    @Test
    void requiresCreationAndLiveDeploymentEvenAfterRegistration() {
        when(store.enabled()).thenReturn(true);
        when(supervisor.available()).thenReturn(true);
        when(supervisor.hostId()).thenReturn("host");
        when(supervisor.bootId()).thenReturn("boot");
        var channel = new WorkspaceGitCloneChannel(supervisor, grant.version());
        var jobs = new WorkspaceGitCloneJobs(grant, store, mock(WorkspaceStorageGuard.class), channel, journal);
        String id = "a".repeat(32);
        when(journal.get("t", "a", id)).thenReturn(new Entry("t", "a", id, 0, "queued",
                Map.of("intent", Map.of("receiptKey", "key"), "evidence", Map.of()), "cloneStart"));
        var request = Map.<String, Object>of("operation", "cloneStatus", "jobId", id);
        assertThat(jobs.handle("t", "a", request)).isEqualTo(Map.of("operation", "cloneStatus",
                "data", Map.of("v", 1, "jobId", id, "state", "queued")));
        assertThatThrownBy(() -> jobs.handle("t", "other", request)).isInstanceOf(ManagedAgentException.class);
        when(supervisor.available()).thenReturn(false);
        assertThatThrownBy(() -> jobs.handle("t", "a", request)).isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void scansOnlyAuthorizedQueuedCloneJobs() {
        var channel = mock(WorkspaceGitCloneChannel.class);
        var jobs = new WorkspaceGitCloneJobs(grant, store, mock(WorkspaceStorageGuard.class), channel, journal);
        when(supervisor.available()).thenReturn(true);
        when(journal.pending(32)).thenReturn(List.of(
                new Entry("t", "a", "1", 1, "running", Map.of(), "cloneStart"),
                new Entry("t", "a", "2", 0, "pending", Map.of(), "stage"),
                new Entry("other", "a", "3", 0, "queued", Map.of(), "cloneStart"),
                new Entry("t", "a", "4", 0, "queued", Map.of(), "cloneRetry")));
        jobs.scan();
        verify(channel).execute(any(), eq(journal), eq("t"), eq("a"), eq("4"));
        verifyNoMoreInteractions(channel);
    }
}
