package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitCloneChannel;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class CloneEgressLeaseTest {
    private static final String WORKER = "a".repeat(64);
    private static final String POLICY = "b".repeat(64);
    private static final Path SOCKET = Path.of("/relay");
    private static final Binding BASE = new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 3);
    private final ManagedAgentProperties settings = new ManagedAgentProperties();
    private final LocalGitCloneSupervisor.Factory factory = mock(LocalGitCloneSupervisor.Factory.class);
    private long now = 100;

    CloneEgressLeaseTest() {
        var broker = settings.getRuntimeBroker();
        broker.setWorkspaceCreationRoot("/data");
        broker.setProviderOptions(Map.of("git-clone-tenant", "t", "git-clone-actor", "a", "git-clone-version", "v",
                "git-clone-relay", "/relay", "git-clone-relay-id", "1:2", "git-clone-sha256", WORKER,
                "git-clone-max-bytes", "1024"));
    }

    private WorkspaceGitCloneJobs.Grant grant(CloneEgressLease lease) throws IOException {
        return ManagedGitCloneConfiguration.grant(settings, lease,
                (root, bytes) -> root.equals(Path.of("/data")) && bytes == 1024, factory);
    }

    private boolean allowed(CloneEgressLease lease) {
        return lease.githubOnly("t", "a", "v", SOCKET, "1:2");
    }

    @Test
    void startupCheckWithoutProofLatchesTheLease() throws IOException {
        var missing = new CloneEgressLease(BASE, settings, () -> now);
        assertThat(grant(missing)).isNull();
        missing.renew(new Proof(BASE, 1, now, 10));
        assertThat(grant(missing)).isNull();
        var other = new Binding("t", "a", "v", POLICY, SOCKET, "1:2", "h", "b", "i", POLICY, 3);
        var mismatch = new CloneEgressLease(other, settings, () -> now);
        mismatch.renew(new Proof(other, 1, now, 10));
        assertThat(grant(mismatch)).isNull();
        verifyNoInteractions(factory);
    }

    @Test
    void matchingProofStillRequiresAllFiveGrantArguments() throws IOException {
        for (var other : List.of(
                new Binding("x", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "x", "v", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "x", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, Path.of("/other"), "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:3", "h", "b", "i", POLICY, 3))) {
            var lease = new CloneEgressLease(other, settings, () -> now);
            lease.renew(new Proof(other, 1, now, 10));
            assertThat(grant(lease)).as(other.toString()).isNull();
        }
        verifyNoInteractions(factory);
    }

    @Test
    void liveGrantDispatchesQueuedJobAndStopsAfterRevocation() throws IOException {
        var supervisor = mock(LocalGitCloneSupervisor.class);
        when(factory.createCloneSupervisor(settings)).thenReturn(supervisor);
        when(supervisor.available()).thenReturn(true);
        var lease = new CloneEgressLease(BASE, settings, () -> now);
        lease.renew(new Proof(BASE, 1, now, 10));
        var grant = grant(lease);
        assertThat(grant).isNotNull();
        verify(factory).createCloneSupervisor(settings);
        var config = new ManagedGitCloneConfiguration();
        var store = mock(WorkspaceCreationStore.class);
        when(store.enabled()).thenReturn(true);
        assertThat(config.workspaceGitCloneChannel(grant, store)).isNotNull();
        var dispatcher = mock(WorkspaceGitCloneChannel.class);
        var journal = mock(WorkspaceGitJournal.class);
        when(journal.pending(32)).thenReturn(List.of(new WorkspaceGitJournal.Entry("t", "a", "job", 0,
                "queued", Map.of(), "cloneStart")));
        var jobs = config.workspaceGitCloneJobs(grant, store, mock(WorkspaceStorageGuard.class), dispatcher, journal);
        var owner = mock(ScheduledExecutorService.class);
        now = 109;
        lease.renew(new Proof(BASE, 2, now, 10));
        now = 110;
        assertThat(grant.allows("t", "a")).isTrue();
        jobs.scan(owner);
        verify(dispatcher).execute(any(), eq(journal), eq("t"), eq("a"), eq("job"));
        lease.revoke();
        now++;
        lease.renew(new Proof(BASE, 3, now, 10));
        assertThat(grant.allows("t", "a")).isFalse();
        assertThat(config.workspaceGitCloneChannel(grant, store)).isNull();
        jobs.scan(owner);
        verifyNoMoreInteractions(dispatcher);
    }

    @Test
    void firstProofMustMatchOrTheInstanceCloses() {
        var lease = new CloneEgressLease(BASE, settings, () -> now);
        var other = new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "x", POLICY, 3);
        lease.renew(new Proof(other, 1, now, 10));
        now++;
        lease.renew(new Proof(BASE, 2, now, 10));
        assertThat(allowed(lease)).isFalse();
    }

    @Test
    void nullProofClosesTheInstance() {
        var lease = new CloneEgressLease(BASE, settings, () -> now);
        lease.renew(null);
        lease.renew(new Proof(BASE, 1, now, 10));
        assertThat(allowed(lease)).isFalse();
    }

    @Test
    void renewalClockFailureClosesTheInstance() {
        var failing = new AtomicBoolean(true);
        var lease = new CloneEgressLease(BASE, settings, () -> {
            if (failing.get()) {
                throw new IllegalStateException();
            }
            return now;
        });
        lease.renew(new Proof(BASE, 1, now, 10));
        failing.set(false);
        now++;
        lease.renew(new Proof(BASE, 2, now, 10));
        assertThat(allowed(lease)).isFalse();
    }

    @Test
    void malformedBaselineCannotArm() {
        var missing = new CloneEgressLease(null, settings, () -> now);
        missing.renew(new Proof(BASE, 1, now, 10));
        assertThat(allowed(missing)).isFalse();

        for (var binding : List.of(
                new Binding("", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", " ", "v", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", " ", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", " ", SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", null, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, " ", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, null, "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", " ", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", " ", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", " ", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", " ", 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", null, 3),
                new Binding("t", "a", "v", WORKER, null, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, Path.of("relay"), "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, Path.of("/relay/../relay"), "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:x", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", "A".repeat(64), SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", "x", 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 0))) {
            var lease = new CloneEgressLease(binding, settings, () -> now);
            lease.renew(new Proof(binding, 1, now, 10));
            assertThat(binding.valid()).as(binding.toString()).isFalse();
            assertThat(allowed(lease)).as(binding.toString()).isFalse();
        }
    }

    @Test
    void nonPositiveSequenceCannotArm() {
        var lease = new CloneEgressLease(BASE, settings, () -> now);
        lease.renew(new Proof(BASE, 0, now, 10));
        now++;
        lease.renew(new Proof(BASE, 1, now, 10));
        assertThat(allowed(lease)).isFalse();
    }

    @Test
    void acceptsThirtySecondCeiling() {
        var lease = new CloneEgressLease(BASE, settings, () -> now);
        lease.renew(new Proof(BASE, 1, now, TimeUnit.SECONDS.toNanos(30)));
        assertThat(allowed(lease)).isTrue();
    }

    @Test
    void everyBindingFieldMustMatchTheProtectedBaseline() {
        for (var other : List.of(
                new Binding("x", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "x", "v", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "x", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", POLICY, SOCKET, "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, Path.of("/other"), "1:2", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:3", "h", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "x", "b", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "x", "i", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "x", POLICY, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", WORKER, 3),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 2),
                new Binding("t", "a", "v", WORKER, SOCKET, "1:2", "h", "b", "i", POLICY, 4))) {
            var lease = new CloneEgressLease(BASE, settings, () -> now);
            lease.renew(new Proof(BASE, 1, 99, 10));
            lease.renew(new Proof(other, 2, now, 10));
            assertThat(allowed(lease)).as(other.toString()).isFalse();
        }
    }

    @Test
    void expiredLeaseCannotBeBridgedEvenWithoutReaders() {
        var lease = new CloneEgressLease(BASE, settings, () -> now);
        lease.renew(new Proof(BASE, 1, 95, 10));
        now = 105;
        lease.renew(new Proof(BASE, 2, now, 10));
        now++;
        lease.renew(new Proof(BASE, 3, now, 10));
        assertThat(allowed(lease)).isFalse();
    }

    @Test
    void futureRenewalStaysRejectedWhenItsChallengeTimeArrives() {
        var lease = new CloneEgressLease(BASE, settings, () -> now);
        lease.renew(new Proof(BASE, 1, now, 10));
        lease.renew(new Proof(BASE, 2, now + 1, 10));
        now += 2;
        lease.renew(new Proof(BASE, 3, now, 10));
        assertThat(allowed(lease)).isFalse();
    }

    @Test
    void rejectsUnboundedFutureStaleAndReplayedRenewals() {
        for (var proof : List.of(new Proof(BASE, 3, now, TimeUnit.SECONDS.toNanos(30) + 1),
                new Proof(BASE, 3, 101, 10), new Proof(BASE, 3, 99, 1), new Proof(BASE, 3, now, 0),
                new Proof(BASE, 2, now, 10), new Proof(BASE, 1, now, 10), new Proof(BASE, 3, 98, 10))) {
            now = 100;
            var lease = new CloneEgressLease(BASE, settings, () -> now);
            lease.renew(new Proof(BASE, 2, 98, 10));
            lease.renew(proof);
            now = 102;
            lease.renew(new Proof(BASE, 4, now, 10));
            assertThat(allowed(lease)).as(proof.toString()).isFalse();
        }
    }

    @Test
    void exactDeadlineAndClockFailureCloseTheLease() {
        var lease = new CloneEgressLease(BASE, settings, () -> now);
        lease.renew(new Proof(BASE, 1, 95, 10));
        now = 104;
        assertThat(allowed(lease)).isTrue();
        now++;
        assertThat(allowed(lease)).isFalse();
        var broken = new CloneEgressLease(BASE, settings, () -> {
            if (now == 106) {
                throw new IllegalStateException();
            }
            return now;
        });
        broken.renew(new Proof(BASE, 1, now, 10));
        now++;
        assertThat(allowed(broken)).isFalse();
        now++;
        broken.renew(new Proof(BASE, 2, now, 10));
        assertThat(allowed(broken)).isFalse();
        now++;
        assertThat(allowed(broken)).isFalse();
    }

    @Test
    void renewalClockFailureAfterArmingClosesTheInstance() {
        var failing = new AtomicBoolean(false);
        var lease = new CloneEgressLease(BASE, settings, () -> {
            if (failing.get()) {
                throw new IllegalStateException();
            }
            return now;
        });
        lease.renew(new Proof(BASE, 1, now, 10));
        failing.set(true);
        now++;
        lease.renew(new Proof(BASE, 2, now, 10));
        failing.set(false);
        lease.renew(new Proof(BASE, 3, now, 10));
        assertThat(allowed(lease)).isFalse();
    }

    @Test
    void mismatchedGrantArgumentsCloseTheInstance() {
        var lease = new CloneEgressLease(BASE, settings, () -> now);
        lease.renew(new Proof(BASE, 1, now, 10));
        assertThat(lease.githubOnly("t", "a", "v", SOCKET, "9:9")).isFalse();
        now++;
        lease.renew(new Proof(BASE, 2, now, 10));
        assertThat(allowed(lease)).isFalse();
    }

    @Test
    void defaultConstructorUsesTheMonotonicClock() {
        var lease = new CloneEgressLease(BASE, settings);
        lease.renew(new Proof(BASE, 1, System.nanoTime(), TimeUnit.SECONDS.toNanos(30)));
        assertThat(allowed(lease)).isTrue();
    }
}
