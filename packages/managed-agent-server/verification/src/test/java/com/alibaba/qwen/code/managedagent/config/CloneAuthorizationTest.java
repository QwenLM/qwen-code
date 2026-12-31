package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.AuthenticatedManager;
import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.Inventory;
import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.ProtectedLauncher;
import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.RestartFence;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import com.alibaba.qwen.code.managedagent.config.LinuxExt4CloneCapacity.Expected;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitCloneChannel;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

import static com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.connect;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockConstruction;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class CloneAuthorizationTest {
    private static final UUID BOOT = UUID.randomUUID();
    private static final Path ROOT = Path.of("/data");
    private static final Binding PIN = new Binding("t", "a", "v", "a".repeat(64), Path.of("/relay"), "1:2",
            "b".repeat(32), BOOT.toString(), "instance", "c".repeat(64), 2);
    private static final Expected DISK = new Expected(ROOT, 1024, BOOT, 1, 2, "8:1", 3,
            UUID.randomUUID(), UUID.randomUUID(), 2);
    private final ManagedAgentProperties settings = new ManagedAgentProperties();
    private final List<String> events = new ArrayList<>();
    private CloneAuthorization active;
    private Consumer<Proof> renew;
    private Runnable disconnect;
    private Runnable loseOwnership;
    private final ProtectedLauncher launcher = () -> new Inventory(PIN, DISK);
    private final RestartFence fence = (inventory, revoke) -> {
        events.add("acquire");
        loseOwnership = revoke;
        return () -> events.add("release");
    };
    private final AuthenticatedManager manager = (binding, update, revoke) -> {
        events.add("subscribe");
        disconnect = revoke;
        renew = update;
        update.accept(proof(1));
        return () -> events.add("unsubscribe");
    };
    private final AuthenticatedManager observedManager = (binding, update, revoke) -> {
        var handle = manager.subscribe(binding, update, revoke);
        return () -> {
            events.add(live(active) ? "still live" : "revoked");
            handle.close();
        };
    };

    CloneAuthorizationTest() {
        var broker = settings.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setProvisioner("local-process");
        broker.setWorkspaceCreationRoot("/data");
        broker.setProviderOptions(Map.of("git-clone-tenant", "t", "git-clone-actor", "a", "git-clone-version", "v",
                "git-clone-relay", "/relay", "git-clone-relay-id", "1:2", "git-clone-sha256", PIN.workerSha256(),
                "git-clone-max-bytes", "1024"));
    }

    private static Proof proof(long sequence) {
        return new Proof(PIN, sequence, System.nanoTime(), TimeUnit.SECONDS.toNanos(30));
    }

    private static boolean live(CloneAuthorization authorization) {
        return authorization.githubOnly("t", "a", "v", PIN.socket(), PIN.identity());
    }

    @Test
    void optionsAndLooseBeansCannotAuthorize() {
        var config = new CloneAuthorizationConfiguration();
        assertThat(config.cloneAuthorization(settings, null, fence, manager)).isNull();
        assertThat(config.cloneAuthorization(settings, launcher, null, manager)).isNull();
        assertThat(config.cloneAuthorization(settings, launcher, fence, null)).isNull();
        assertThat(new ManagedGitCloneConfiguration().workspaceGitCloneGrant(settings,
                (tenant, actor, version, socket, identity) -> true, (root, bytes) -> true)).isNull();
        assertThat(events).isEmpty();
    }

    @Test
    void missingInventoryOrRefusedGenerationNeverSubscribes() {
        var feed = mock(AuthenticatedManager.class);
        assertThat(connect(settings, () -> null, fence, feed)).isNull();
        assertThat(connect(settings, () -> new Inventory(PIN, null), fence, feed)).isNull();
        var other = new Expected(ROOT, 1024, UUID.randomUUID(), 1, 2, "8:1", 3,
                DISK.partition(), DISK.filesystem(), 2);
        assertThat(connect(settings, () -> new Inventory(PIN, other), fence, feed)).isNull();
        assertThat(connect(settings, launcher, (inventory, revoke) -> null, feed)).isNull();
        verifyNoInteractions(feed);
        assertThat(events).isEmpty();
    }

    @Test
    void brokerAndProvisionerMustMatch() {
        var config = new CloneAuthorizationConfiguration();
        settings.getRuntimeBroker().setEnabled(false);
        assertThat(config.cloneAuthorization(settings, launcher, fence, manager)).isNull();
        settings.getRuntimeBroker().setEnabled(true);
        settings.getRuntimeBroker().setProvisioner("ssh");
        assertThat(config.cloneAuthorization(settings, launcher, fence, manager)).isNull();
        assertThat(events).isEmpty();
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void reentrantCloseReleasesEachHandleOnce() {
        int[] closes = new int[2];
        CloneAuthorization[] holder = new CloneAuthorization[1];
        RestartFence countedFence = (inventory, revoke) -> () -> closes[1]++;
        AuthenticatedManager reentrantManager = (binding, update, revoke) -> {
            update.accept(proof(1));
            return () -> {
                closes[0]++;
                events.add(Thread.holdsLock(holder[0]) ? "locked" : "unlocked");
                holder[0].close();
            };
        };
        var authorization = connect(settings, launcher, countedFence, reentrantManager);
        assertThat(authorization).isNotNull();
        holder[0] = authorization;
        authorization.close();
        authorization.close();
        assertThat(closes).containsExactly(1, 1);
        assertThat(events).containsExactly("unlocked");
        assertThat(live(authorization)).isFalse();
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void closeDuringRegistrationReleasesLateHandlesOutsideMonitor() {
        var authorization = new CloneAuthorization(settings, launcher.verifiedInventory());
        assertThat(authorization.start((inventory, revoke) -> () -> {
            events.add(Thread.holdsLock(authorization) ? "locked" : "released");
            authorization.close();
        }, (binding, update, revoke) -> {
            update.accept(proof(1));
            authorization.close();
            update.accept(proof(2));
            return () -> events.add(Thread.holdsLock(authorization) ? "locked" : "unsubscribed");
        })).isFalse();
        authorization.close();
        assertThat(live(authorization)).isFalse();
        assertThat(events).containsExactly("unsubscribed", "released");
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void lossWhileAcquiringSkipsSubscriptionAndReleasesLateOwnership() {
        assertThat(connect(settings, launcher, (inventory, revoke) -> {
            revoke.run();
            return () -> events.add("release");
        }, manager)).isNull();
        assertThat(events).containsExactly("release");
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void incompleteSubscriptionCannotHotEnable() {
        assertThat(connect(settings, launcher, fence, (binding, update, revoke) -> {
            renew = update;
            return () -> events.add("unsubscribe");
        })).isNull();
        renew.accept(proof(1));
        assertThat(connect(settings, launcher, fence, (binding, update, revoke) -> {
            update.accept(proof(1));
            throw new IllegalStateException();
        })).isNull();
        assertThat(events).containsExactly("acquire", "unsubscribe", "release", "acquire", "release");
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void renewalCannotUndoEitherRevocation() {
        for (boolean managerLoss : List.of(true, false)) {
            try (var authorization = connect(settings, launcher, fence, manager)) {
                renew.accept(proof(2));
                assertThat(live(authorization)).isTrue();
                (managerLoss ? disconnect : loseOwnership).run();
                renew.accept(proof(3));
                assertThat(live(authorization)).isFalse();
            }
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void bindsSupervisorAndRechecksAfterCapacityRead() throws Exception {
        var supervisor = mock(LocalGitCloneSupervisor.class);
        var factory = mock(LocalGitCloneSupervisor.Factory.class);
        when(factory.createCloneSupervisor(settings)).thenReturn(supervisor);
        when(supervisor.available()).thenReturn(true);
        when(supervisor.bootId()).thenReturn(PIN.bootId());
        try (var disks = mockConstruction(LinuxExt4CloneCapacity.class, (disk, context) -> {
            assertThat(context.arguments().get(0)).isEqualTo(DISK);
            when(disk.hardLimit(ROOT, 1024)).thenReturn(true).thenAnswer(call -> {
                disconnect.run();
                return true;
            });
        }); var authorization = connect(settings, launcher, fence, manager)) {
            assertThat(disks.constructed()).hasSize(1);
            var grant = ManagedGitCloneConfiguration.grant(settings, authorization, authorization, factory);
            assertThat(authorization.matches(grant.supervisor())).isFalse();
            when(supervisor.hostId()).thenReturn(PIN.hostId());
            assertThat(authorization.matches(grant.supervisor())).isTrue();
            assertThat(grant.allows("t", "a")).isFalse();
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void lossDuringSupervisorCheckDeniesCurrentDecision() {
        try (var authorization = connect(settings, launcher, fence, manager)) {
            var supervisor = mock(LocalGitCloneSupervisor.class);
            when(supervisor.available()).thenReturn(true).thenAnswer(call -> {
                loseOwnership.run();
                return true;
            });
            var grant = new WorkspaceGitCloneJobs.Grant("t", "a", "v", supervisor, () -> live(authorization));
            assertThat(grant.allows("t", "a")).isTrue();
            assertThat(grant.allows("t", "a")).isFalse();
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void matchesRequiresLiveLeaseAndExactHostAndBoot() {
        var supervisor = mock(LocalGitCloneSupervisor.class);
        when(supervisor.hostId()).thenReturn("other-host");
        when(supervisor.bootId()).thenReturn(BOOT.toString());
        try (var authorization = connect(settings, launcher, fence, manager)) {
            assertThat(authorization.matches(supervisor)).isFalse();
            when(supervisor.hostId()).thenReturn(PIN.hostId());
            when(supervisor.bootId()).thenReturn(UUID.randomUUID().toString());
            assertThat(authorization.matches(supervisor)).isFalse();
            when(supervisor.bootId()).thenReturn(BOOT.toString());
            assertThat(authorization.matches(supervisor)).isTrue();
            loseOwnership.run();
            assertThat(authorization.matches(supervisor)).isFalse();
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void distinctCapacityWithRealEgressCannotAuthorize() {
        try (var authorization = connect(settings, launcher, fence, manager)) {
            assertThat(new ManagedGitCloneConfiguration().workspaceGitCloneGrant(settings, authorization,
                    (root, bytes) -> true)).isNull();
            assertThat(live(authorization)).isTrue();
        }
    }

    @Test
    void invalidGenerationBindingNeverStarts() {
        var bad = new Binding(PIN.tenant(), PIN.actor(), PIN.version(), PIN.workerSha256(), PIN.socket(),
                PIN.identity(), PIN.hostId(), PIN.bootId(), PIN.instanceId(), PIN.policySha256(), 0);
        var feed = mock(AuthenticatedManager.class);
        assertThat(connect(settings, () -> new Inventory(bad, DISK), fence, feed)).isNull();
        verifyNoInteractions(feed);
        assertThat(events).isEmpty();
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void failedGrantCreationClosesAuthorizationBeforeReturn() {
        brokerRootInvalid(settings);
        try (var disks = mockConstruction(LinuxExt4CloneCapacity.class, (disk, context) ->
                when(disk.hardLimit(Path.of("/nonexistent-d48-root"), 1024)).thenReturn(true));
                var authorization = connect(settings, launcher, fence, manager)) {
            assertThat(authorization).isNotNull();
            var config = new ManagedGitCloneConfiguration();
            assertThat(config.workspaceGitCloneGrant(settings, authorization, authorization)).isNull();
            assertThat(live(authorization)).isFalse();
            assertThat(events).containsExactly("acquire", "subscribe", "unsubscribe", "release");
        }
    }

    private static void brokerRootInvalid(ManagedAgentProperties properties) {
        var broker = properties.getRuntimeBroker();
        broker.setWorkspaceCreationRoot("/nonexistent-d48-root");
        broker.setNodeExecutable("/nonexistent-d48-node");
        broker.setWorkerEntry("/nonexistent-d48-worker");
        broker.setStateDirectory("/nonexistent-d48-state");
        broker.setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var options = new java.util.HashMap<String, String>(broker.getProviderOptions());
        options.put("private-rootfs", "/nonexistent-d48-image");
        options.put("git-cgroup-root", "/nonexistent-d48-git-cg");
        options.put("cgroup-root", "/nonexistent-d48-cg");
        options.put("git-clone-max-bytes", "1024");
        broker.setProviderOptions(options);
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void localFailuresNotifyCoordinatorOnceBeforeHandleRelease() {
        var coordinated = new CloneAuthorization.CoordinatedManager() {
            @Override
            public AutoCloseable subscribe(Binding binding, Consumer<Proof> update, Runnable revoke) {
                return manager.subscribe(binding, update, revoke);
            }

            @Override
            public void lost() {
                events.add("lost");
                disconnect.run();
            }
        };
        for (boolean capacity : List.of(true, false)) {
            events.clear();
            try (var authorization = connect(settings, launcher, fence, coordinated)) {
                if (capacity) {
                    assertThat(authorization.hardLimit(ROOT, 1025)).isFalse();
                } else {
                    renew.accept(new Proof(PIN, 2, System.nanoTime(), TimeUnit.SECONDS.toNanos(31)));
                }
                assertThat(events).containsExactly("acquire", "subscribe", "lost");
                renew.accept(proof(2));
                assertThat(live(authorization)).isFalse();
                assertThat(events).containsExactly("acquire", "subscribe", "lost");
            }
            assertThat(events).containsExactly("acquire", "subscribe", "lost", "unsubscribe", "release");
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void failedCapacityLocksOutRenewals() {
        try (var authorization = connect(settings, launcher, fence, manager)) {
            assertThat(live(authorization)).isTrue();
            assertThat(authorization.hardLimit(ROOT, 1025)).isFalse();
            renew.accept(proof(2));
            assertThat(live(authorization)).isFalse();
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void explicitSpringImportOwnsBothChecksAndRevokesBeforeRelease() {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.getBeanFactory().registerSingleton("settings", settings);
            context.registerBean(ProtectedLauncher.class, () -> launcher);
            context.registerBean(RestartFence.class, () -> fence);
            context.registerBean(AuthenticatedManager.class, () -> observedManager);
            context.register(CloneAuthorizationConfiguration.class);
            context.refresh();
            active = context.getBean(CloneAuthorization.class);
            assertThat(context.getBean(ManagedGitCloneConfiguration.CloneCapacity.class)).isSameAs(active);
            assertThat(context.getBean(ManagedGitCloneConfiguration.CloneEgress.class)).isSameAs(active);
            assertThat(live(active)).isTrue();
        }
        renew.accept(proof(2));
        assertThat(live(active)).isFalse();
        assertThat(events).containsExactly("acquire", "subscribe", "revoked", "unsubscribe", "release");
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void springChannelRefusalClosesAuthorizationBeforeContextShutdown() throws Exception {
        var supervisor = mock(LocalGitCloneSupervisor.class);
        var factory = mock(LocalGitCloneSupervisor.Factory.class);
        when(factory.createCloneSupervisor(settings)).thenReturn(supervisor);
        when(supervisor.available()).thenReturn(true, false);
        var store = mock(WorkspaceCreationStore.class);
        when(store.enabled()).thenReturn(true);
        try (var disks = mockConstruction(LinuxExt4CloneCapacity.class, (disk, context) ->
                when(disk.hardLimit(ROOT, 1024)).thenReturn(true));
                var context = new AnnotationConfigApplicationContext()) {
            active = connect(settings, launcher, fence, observedManager);
            var grant = ManagedGitCloneConfiguration.grant(settings, active, active, factory);
            assertThat(grant.allows("t", "a")).isTrue();
            context.registerBean(CloneAuthorization.class, () -> active);
            context.register(ManagedGitCloneConfiguration.class);
            // Register after Spring has processed the same-name @Bean definition.
            context.addBeanFactoryPostProcessor(beans -> {
                beans.registerSingleton("workspaceGitCloneGrant", grant);
                beans.registerSingleton("store", store);
                beans.registerSingleton("guard", mock(WorkspaceStorageGuard.class));
                beans.registerSingleton("journal", mock(WorkspaceGitJournal.class));
            });
            context.refresh();
            verify(supervisor, times(2)).available();
            assertThat(context.getBeansOfType(WorkspaceGitCloneChannel.class)).isEmpty();
            assertThat(context.getBeansOfType(WorkspaceGitCloneJobs.class)).isEmpty();
            assertThat(events).containsExactly("acquire", "subscribe", "revoked", "unsubscribe", "release");
            renew.accept(proof(2));
            assertThat(live(active)).isFalse();
        }
        assertThat(events).hasSize(5);
    }
}
