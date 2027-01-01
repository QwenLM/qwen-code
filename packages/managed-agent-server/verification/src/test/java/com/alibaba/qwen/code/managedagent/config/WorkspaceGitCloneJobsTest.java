package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.ManagedGitCloneConfiguration.CloneCapacity;
import com.alibaba.qwen.code.managedagent.config.ManagedGitCloneConfiguration.CloneEgress;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitCloneChannel;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal.Entry;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;

import java.io.IOException;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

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
    private boolean authorized = true;
    private final WorkspaceGitCloneJobs.Grant grant = new WorkspaceGitCloneJobs.Grant("t", "a", "v", supervisor, () -> authorized);
    private final WorkspaceCreationStore store = mock(WorkspaceCreationStore.class);
    private final WorkspaceGitJournal journal = mock(WorkspaceGitJournal.class);

    @Test
    void requiresIndependentLiveRouteAndQuota() throws IOException {
        var settings = new ManagedAgentProperties();
        var broker = settings.getRuntimeBroker();
        broker.setWorkspaceCreationRoot("/data");
        broker.setProviderOptions(Map.of("git-clone-tenant", "t", "git-clone-actor", "a", "git-clone-version", "v",
                "git-clone-relay", "/relay", "git-clone-relay-id", "1:2", "git-clone-sha256", "a".repeat(64),
                "git-clone-max-bytes", "1024"));
        var route = mock(CloneEgress.class);
        var quota = mock(CloneCapacity.class);
        var factory = mock(LocalGitCloneSupervisor.Factory.class);
        var config = new ManagedGitCloneConfiguration();
        assertThat(config.workspaceGitCloneGrant(settings, null, quota)).isNull();
        assertThat(config.workspaceGitCloneGrant(settings, route, null)).isNull();
        when(route.githubOnly("t", "a", "v", Path.of("/relay"), "1:2")).thenReturn(true);
        assertThat(ManagedGitCloneConfiguration.grant(settings, route, quota, factory)).isNull();
        verifyNoMoreInteractions(factory);
        when(quota.hardLimit(Path.of("/data"), 1024L)).thenReturn(true);
        when(factory.createCloneSupervisor(settings)).thenReturn(supervisor);
        when(supervisor.available()).thenReturn(true);
        var live = ManagedGitCloneConfiguration.grant(settings, route, quota, factory);
        assertThat(live.allows("t", "a")).isTrue();
        when(quota.hardLimit(Path.of("/data"), 1024L)).thenReturn(false);
        assertThat(live.allows("t", "a")).isFalse();
        when(quota.hardLimit(Path.of("/data"), 1024L)).thenReturn(true);
        assertThat(live.allows("t", "a")).isTrue();
        when(route.githubOnly("t", "a", "v", Path.of("/relay"), "1:2")).thenReturn(false);
        assertThat(live.allows("t", "a")).isFalse();
    }

    @Test
    void registersOnlyWithCreationAndUsesCloneWitness() {
        var config = new ManagedGitCloneConfiguration();
        when(supervisor.available()).thenReturn(true);
        assertThat(config.workspaceGitCloneChannel(grant, store)).isNull();
        assertThat(config.workspaceGitCloneStopVerifier(null)).isNull();
        when(store.enabled()).thenReturn(true);
        authorized = false;
        assertThat(config.workspaceGitCloneChannel(grant, store)).isNull();
        authorized = true;
        var channel = config.workspaceGitCloneChannel(grant, store);
        assertThat(channel).isNotNull();
        assertThat(config.workspaceGitCloneJobs(grant, store, mock(WorkspaceStorageGuard.class), channel, journal)).isNotNull();
        var witness = mock(WorkspaceGitCloneChannel.class);
        var entry = new Entry("t", "a", "job", 1, "running", Map.of(), "cloneRetry");
        var proof = Map.<String, Object>of("kind", "exited");
        when(witness.verify(entry, proof)).thenReturn(true);
        var verifier = ManagedWorkspaceGitConfiguration.stopVerifier(null, config.workspaceGitCloneStopVerifier(witness));
        assertThat(verifier.verify(entry, proof)).isTrue();
        assertThat(verifier.verify(new Entry("t", "a", "job", 1, "running", Map.of(), "stage"), proof)).isFalse();
        verify(witness).verify(entry, proof);
        verifyNoMoreInteractions(witness);
    }

    @Test
    void liveSupervisorCannotReplaceRevokedOrUnavailableProof() {
        when(supervisor.available()).thenReturn(true);
        assertThat(grant.allows("t", "a")).isTrue();
        assertThat(grant.allows("other", "a")).isFalse();
        assertThat(grant.allows("t", "other")).isFalse();
        authorized = false;
        assertThat(grant.allows("t", "a")).isFalse();
        var unavailable = new WorkspaceGitCloneJobs.Grant("t", "a", "v", supervisor, () -> {
            throw new IllegalStateException();
        });
        assertThat(unavailable.allows("t", "a")).isFalse();
        var broken = new WorkspaceGitCloneJobs.Grant("t", "a", "v", supervisor, () -> {
            throw new AssertionError("broken");
        });
        assertThat(broken.allows("t", "a")).isFalse();
    }

    @Test
    void stopWaitsForInterruptedScanCleanup() throws Exception {
        var started = new CountDownLatch(1);
        var finished = new CountDownLatch(1);
        when(journal.pending(32)).thenAnswer(invocation -> {
            started.countDown();
            try {
                Thread.sleep(30_000);
            } catch (InterruptedException expected) {
                Thread.sleep(300);
            } finally {
                finished.countDown();
            }
            return List.of();
        });
        var jobs = new WorkspaceGitCloneJobs(grant, store, mock(WorkspaceStorageGuard.class),
                mock(WorkspaceGitCloneChannel.class), journal);
        jobs.start();
        try {
            assertThat(started.await(3, TimeUnit.SECONDS)).isTrue();
        } finally {
            jobs.stop();
        }
        assertThat(finished.getCount()).isZero();
        assertThat(jobs.isRunning()).isFalse();
    }

    @Test
    void stoppingDuringAuthorizationPreventsDispatchEvenIfInterruptIsCleared() throws Exception {
        var checking = new CountDownLatch(1);
        var interrupted = new CountDownLatch(1);
        var channel = mock(WorkspaceGitCloneChannel.class);
        when(journal.pending(32)).thenReturn(List.of(new Entry("t", "a", "job", 0, "queued", Map.of(), "cloneStart")));
        when(supervisor.available()).thenAnswer(invocation -> {
            checking.countDown();
            try {
                Thread.sleep(30_000);
            } catch (InterruptedException expected) {
                interrupted.countDown();
            }
            return true;
        });
        var jobs = new WorkspaceGitCloneJobs(grant, store, mock(WorkspaceStorageGuard.class), channel, journal);
        jobs.start();
        try {
            assertThat(checking.await(3, TimeUnit.SECONDS)).isTrue();
        } finally {
            jobs.stop();
        }
        assertThat(interrupted.getCount()).isZero();
        verifyNoMoreInteractions(channel);
    }

    @Test
    void staleOwnerScanDoesNotDispatchAfterRestartAndNewOwnerRunsOnce() {
        var oldOwner = mock(ScheduledExecutorService.class);
        var newOwner = mock(ScheduledExecutorService.class);
        var job = new Entry("t", "a", "job", 0, "queued", Map.of(), "cloneStart");
        when(journal.pending(32)).thenReturn(List.of(job));
        when(oldOwner.isShutdown()).thenReturn(false);
        when(newOwner.isShutdown()).thenReturn(false);
        when(supervisor.available()).thenAnswer(invocation -> {
            when(oldOwner.isShutdown()).thenReturn(true);
            return true;
        });
        var channel = mock(WorkspaceGitCloneChannel.class);
        var jobs = new WorkspaceGitCloneJobs(grant, store, mock(WorkspaceStorageGuard.class), channel, journal);
        jobs.scan(oldOwner);
        verifyNoMoreInteractions(channel);
        jobs.scan(newOwner);
        verify(channel).execute(any(), eq(journal), eq("t"), eq("a"), eq("job"));
        verifyNoMoreInteractions(channel);
    }

    @Test
    void rejectsMalformedOptionsBeforeBuildingSupervisorAndPropagatesFactoryFailure() throws Exception {
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setWorkspaceCreationRoot("/data");
        var valid = Map.of("git-clone-tenant", "t", "git-clone-actor", "a", "git-clone-version", "v",
                "git-clone-relay", "/relay", "git-clone-relay-id", "1:2", "git-clone-sha256", "a".repeat(64),
                "git-clone-max-bytes", "1024");
        var route = mock(CloneEgress.class);
        var quota = mock(CloneCapacity.class);
        var variants = List.<Map<String, String>>of(
                withOption(valid, "git-clone-relay", "relay.sock"),
                withOption(valid, "git-clone-relay-id", "1:x"),
                withOption(valid, "git-clone-relay-id", "dev"),
                withOption(valid, "git-clone-sha256", "abc"),
                withOption(valid, "git-clone-sha256", "A".repeat(64)),
                withOption(valid, "git-clone-max-bytes", "0"),
                withOption(valid, "git-clone-max-bytes", "01"),
                withOption(valid, "git-clone-max-bytes", "1234567890123456789"),
                withOption(valid, "git-clone-tenant", ""),
                withOption(valid, "git-clone-actor", " "),
                withOption(valid, "git-clone-version", ""));
        var config = new ManagedGitCloneConfiguration();
        for (var options : variants) {
            settings.getRuntimeBroker().setProviderOptions(options);
            var factory = mock(LocalGitCloneSupervisor.Factory.class);
            assertThat(ManagedGitCloneConfiguration.grant(settings, route, quota, factory)).as(options.toString()).isNull();
            verifyNoMoreInteractions(factory);
        }
        settings.getRuntimeBroker().setProviderOptions(valid);
        var broken = mock(LocalGitCloneSupervisor.Factory.class);
        when(broken.createCloneSupervisor(settings)).thenThrow(new IOException("unavailable"));
        when(route.githubOnly(any(), any(), any(), any(), any())).thenReturn(true);
        when(quota.hardLimit(Path.of("/data"), 1024L)).thenReturn(true);
        assertThatThrownBy(() -> ManagedGitCloneConfiguration.grant(settings, route, quota, broken))
                .isInstanceOf(IOException.class);
    }

    private static Map<String, String> withOption(Map<String, String> base, String key, String value) {
        var copy = new HashMap<>(base);
        copy.put(key, value);
        return Map.copyOf(copy);
    }

    @Test
    void springContextRoutesCloneJobsAndStartsAndStopsLifecycle() {
        when(supervisor.available()).thenReturn(true);
        when(supervisor.hostId()).thenReturn("host");
        when(supervisor.bootId()).thenReturn("boot");
        when(store.enabled()).thenReturn(true);
        var liveChannel = new WorkspaceGitCloneChannel(supervisor, grant.version());
        var liveJobs = new WorkspaceGitCloneJobs(grant, store, mock(WorkspaceStorageGuard.class), liveChannel, journal);
        var config = new ManagedGitCloneConfiguration();
        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(ManagedWorkspaceGitConfiguration.class);
            var factory = context.getDefaultListableBeanFactory();
            factory.registerSingleton("managedJdbcTemplate", mock(JdbcTemplate.class));
            factory.registerSingleton("managedAgentTransactionManager", mock(PlatformTransactionManager.class));
            factory.registerSingleton("files", mock(WorkspaceFileStore.class));
            factory.registerSingleton("registry", mock(JdbcManagedWorkspaceRegistry.class));
            factory.registerSingleton("guard", mock(WorkspaceStorageGuard.class));
            factory.registerSingleton("worktrees", mock(WorktreeFiles.class));
            factory.registerSingleton("workspaceGitCloneJobs", liveJobs);
            factory.registerSingleton("workspaceGitCloneChannel", liveChannel);
            factory.registerSingleton("workspaceGitCloneStopVerifier", config.workspaceGitCloneStopVerifier(liveChannel));
            context.refresh();
            assertThat(liveJobs.isRunning()).isTrue();
            var service = context.getBean(WorkspaceGitService.class);
            assertThat(service).isNotNull();
            String id = "a".repeat(32);
            when(journal.get("t", "a", id)).thenReturn(new Entry("t", "a", id, 0, "queued",
                    Map.of("intent", Map.of("receiptKey", "key"), "evidence", Map.of()), "cloneStart"));
            var result = service.handle("t", "a", Map.of("operation", "cloneStatus", "jobId", id));
            assertThat(result).containsEntry("operation", "cloneStatus");
            assertThat(result.get("data")).isEqualTo(Map.of("v", 1, "jobId", id, "state", "queued"));
            assertThatThrownBy(() -> service.handle("t", "a", Map.of("operation", "preview")))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_git_unsupported"));
        }
        assertThat(liveJobs.isRunning()).isFalse();
    }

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
                new Entry("t", "a", "4", 0, "queued", Map.of(), "cloneRetry"),
                new Entry("t", "a", "5", 1, "running", Map.of(), "push"),
                new Entry("t", "a", "6", 0, "queued", Map.of(), "createPr"),
                new Entry("t", "a", "7", 0, "queued", Map.of(), "fetch")));
        jobs.scan(mock(ScheduledExecutorService.class));
        verify(channel).execute(any(), eq(journal), eq("t"), eq("a"), eq("4"));
        verifyNoMoreInteractions(channel);
    }
}
