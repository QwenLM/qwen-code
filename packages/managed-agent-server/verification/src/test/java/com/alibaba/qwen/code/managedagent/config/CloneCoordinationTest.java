package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneCoordination.Evidence;
import com.alibaba.qwen.code.managedagent.config.CloneCoordination.Fact;
import com.alibaba.qwen.code.managedagent.config.CloneCoordination.Probe;
import com.alibaba.qwen.code.managedagent.config.CloneCoordination.Supervisor;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import com.alibaba.qwen.code.managedagent.config.CloneManagement.Endpoint;
import com.alibaba.qwen.code.managedagent.config.CloneManagement.Role;
import jdk.net.UnixDomainPrincipal;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.net.StandardProtocolFamily;
import java.net.UnixDomainSocketAddress;
import java.nio.channels.ServerSocketChannel;
import java.nio.channels.spi.AbstractInterruptibleChannel;
import java.nio.file.Path;
import java.nio.file.attribute.GroupPrincipal;
import java.nio.file.attribute.UserPrincipal;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockConstruction;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class CloneCoordinationTest {
    private static final Binding PIN = binding(3);
    private final UnixDomainPrincipal manager = principal();
    private final Endpoint relay = new Endpoint(Role.RELAY, PIN, Path.of("/relay"), 1, 2, manager, principal());
    private final Endpoint server = new Endpoint(Role.SERVER, PIN, Path.of("/server"), 1, 3, manager, principal());
    private final ConcurrentLinkedQueue<String> events = new ConcurrentLinkedQueue<>();
    private Function<Probe, Evidence> sample = CloneCoordinationTest::fresh;
    private final Supervisor host = new Supervisor() {
        @Override
        public Evidence observe(Probe probe) {
            events.add(probe.role() + ":" + probe.fact());
            return sample.apply(probe);
        }

        @Override
        public void freeze(Binding binding) {
            events.add("freeze");
        }

        @Override
        public void revoke(Binding binding, Role role) {
            events.add("revoke:" + role);
            if (role == Role.RELAY) {
                throw new IllegalStateException();
            }
        }

        @Override
        public void cutOff(Binding binding) {
            events.add("cut");
        }
    };

    private static Binding binding(long generation) {
        return new Binding("t", "a", "v", "a".repeat(64), Path.of("/data"), "1:2",
                "host", "boot", "instance", "b".repeat(64), generation);
    }

    private static UnixDomainPrincipal principal() {
        return new UnixDomainPrincipal(mock(UserPrincipal.class), mock(GroupPrincipal.class));
    }

    private static Evidence fresh(Probe probe) {
        return new Evidence(probe, PIN, probe.role(), probe.fact(), System.nanoTime());
    }

    private static void awaitEvents(ConcurrentLinkedQueue<String> events, String... expected) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        while (!events.containsAll(List.of(expected)) && System.nanoTime() < deadline) {
            Thread.sleep(10);
        }
        assertThat(events).contains(expected);
    }

    @Test
    void serverFirstAndLossSealBothRoles() throws Exception {
        var early = new CloneCoordination(relay, server, host);
        assertThat(early.issue(server, pin -> 10)).isZero();
        assertThat(early.issue(relay, pin -> 10)).isZero();
        early.close();
        awaitEvents(events, "freeze", "revoke:RELAY", "revoke:SERVER", "cut");
        var racing = new CloneCoordination(relay, server, host);
        events.clear();
        assertThat(racing.issue(relay, pin -> 10)).isEqualTo(10);
        assertThat(racing.issue(server, pin -> {
            racing.lost();
            return 10;
        })).isZero();
        assertThat(racing.issue(server, pin -> 10)).isZero();
        racing.close();
        awaitEvents(events, "freeze", "revoke:RELAY", "revoke:SERVER", "cut");
        assertThat(events.stream().filter(e -> e.startsWith("revoke:")).toList()).hasSize(2);
    }

    @Test
    void relayRenewalDoesNotWaitForLoopReadyBeforeServerIssue() {
        var managerSide = new CloneCoordination(relay, server, host);
        assertThat(managerSide.issue(relay, pin -> 10)).isEqualTo(10);
        sample = p -> p.fact() == Fact.LOOP_READY ? null : fresh(p);
        assertThat(managerSide.issue(relay, pin -> 10)).isEqualTo(10);
        sample = CloneCoordinationTest::fresh;
        assertThat(managerSide.issue(server, pin -> 10)).isEqualTo(10);
    }

    @Test
    void noStaleOrPartialReadiness() {
        for (var invalid : List.<Function<Probe, Evidence>>of(p -> null,
                p -> new Evidence(p, binding(2), p.role(), p.fact(), System.nanoTime()),
                p -> new Evidence(p, PIN, Role.SERVER, p.fact(), System.nanoTime()),
                p -> new Evidence(p, PIN, p.role(), Fact.EXITED, System.nanoTime()),
                p -> new Evidence(p, PIN, p.role(), p.fact(), System.nanoTime() - 60_000_000_000L),
                p -> new Evidence(p, PIN, p.role(), p.fact(), System.nanoTime() + 60_000_000_000L),
                p -> fresh(new Probe(PIN, p.role(), p.fact(), p.deadlineNanos())),
                p -> p.fact() == Fact.LOOP_READY ? null : fresh(p),
                p -> { throw new IllegalStateException(); })) {
            sample = invalid;
            var managerSide = new CloneCoordination(relay, server, host);
            assertThat(managerSide.issue(relay, pin -> 10)).isEqualTo(10);
            assertThat(managerSide.issue(server, pin -> 10)).isZero();
            sample = CloneCoordinationTest::fresh;
            assertThat(managerSide.issue(relay, pin -> 10)).isZero();
        }
    }

    @Test
    void cutoffAndExitAreIndependentAndNeverReopen() {
        var managerSide = new CloneCoordination(relay, server, host);
        assertThat(managerSide.issue(relay, pin -> 10)).isEqualTo(10);
        assertThat(managerSide.issue(server, pin -> 10)).isEqualTo(10);
        assertThat(events.stream().filter(e -> e.contains(":")).toList())
                .containsExactly("RELAY:ADOPTED", "RELAY:LOOP_READY");
        assertThat(managerSide.hostStopped()).isFalse();
        managerSide.close();
        for (Role role : Role.values()) {
            for (Fact fact : List.of(Fact.CUT_OFF, Fact.EXITED)) {
                sample = p -> p.role() == role && p.fact() == fact ? null : fresh(p);
                assertThat(managerSide.hostStopped()).isFalse();
            }
        }
        sample = CloneCoordinationTest::fresh;
        assertThat(managerSide.hostStopped()).isTrue();
        assertThat(managerSide.issue(relay, pin -> 10)).isZero();
    }

    @Test
    void blockedReadinessSealsBeforeProbeReturns() throws Exception {
        var release = new CompletableFuture<Void>();
        var entered = new CountDownLatch(1);
        var closing = new CountDownLatch(1);
        var channel = new AbstractInterruptibleChannel() {
            Evidence observe(Probe probe) {
                begin();
                entered.countDown();
                release.join();
                try {
                    end(true);
                    return fresh(probe);
                } catch (IOException interrupted) {
                    return null;
                }
            }

            @Override
            protected void implCloseChannel() {
                closing.countDown();
                release.join();
            }
        };
        sample = channel::observe;
        var client = new CloneCoordination(relay, server, host);
        var revokes = new AtomicInteger();
        var subscription = new FutureTask<>(() -> client.subscribe(PIN, proof -> {}, revokes::incrementAndGet));
        try {
            Thread.ofVirtual().start(subscription);
            assertThat(entered.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(subscription.get(3, TimeUnit.SECONDS)).isNull();
            assertThat(revokes.get()).isOne();
            assertThat(closing.await(2, TimeUnit.SECONDS)).isTrue();
            awaitEvents(events, "freeze", "cut");
        } finally {
            release.complete(null);
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void blockedAdmissionRevokesLeaseAndReleasesOwnershipBeforeProbeReturns() throws Exception {
        var release = new CompletableFuture<Void>();
        var adopted = new CompletableFuture<Probe>();
        var admitting = new CompletableFuture<Probe>();
        sample = p -> {
            if (p.role() == Role.SERVER && p.fact() == Fact.ADOPTED) {
                adopted.complete(p);
            }
            if (p.fact() == Fact.ADMITTED) {
                admitting.complete(p);
                release.join();
            }
            return fresh(p);
        };
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setProviderOptions(Map.of("git-clone-sha256", PIN.workerSha256()));
        var inventory = new CloneAuthorizationConfiguration.Inventory(PIN, null);
        var releases = new AtomicInteger();
        try (var channels = mockConstruction(CloneManagement.class, (channel, context) ->
                when(channel.subscribe(eq(PIN), any(), any())).thenAnswer(call -> {
                    call.<Consumer<Proof>>getArgument(1).accept(new Proof(PIN, 1, System.nanoTime(), 30_000_000_000L));
                    return channel;
                })); var authorization = new CloneAuthorization(settings, inventory)) {
            var client = new CloneCoordination(relay, server, host);
            var started = new FutureTask<>(() -> authorization.start((pin, revoke) -> releases::incrementAndGet, client));
            Thread.ofVirtual().start(started);
            long deadline = admitting.get(2, TimeUnit.SECONDS).deadlineNanos();
            assertThat(deadline).isEqualTo(adopted.get(1, TimeUnit.SECONDS).deadlineNanos());
            assertThat(started.get(4, TimeUnit.SECONDS)).isFalse();
            assertThat(System.nanoTime() - deadline).isNotNegative();
            assertThat(releases.get()).isOne();
            awaitEvents(events, "freeze", "cut", "revoke:RELAY", "revoke:SERVER");
            verify(channels.constructed().get(1), timeout(2000)).close();
            assertThat(authorization.githubOnly("t", "a", "v", PIN.socket(), PIN.identity())).isFalse();
        } finally {
            release.complete(null);
        }
    }

    @Test
    void blockedStopProbeCannotConfirmShutdownOrAccumulateOnRetry() throws Exception {
        var release = new CompletableFuture<Void>();
        var entered = new CountDownLatch(1);
        sample = p -> {
            entered.countDown();
            release.join();
            return fresh(p);
        };
        var client = new CloneCoordination(relay, server, host);
        client.close();
        var stopped = new FutureTask<>(client::hostStopped);
        try {
            Thread.ofVirtual().start(stopped);
            assertThat(entered.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(stopped.get(6, TimeUnit.SECONDS)).isFalse();
            var retry = new FutureTask<>(client::hostStopped);
            Thread.ofVirtual().start(retry);
            assertThat(retry.get(1, TimeUnit.SECONDS)).isFalse();
            assertThat(events).containsOnlyOnce("RELAY:CUT_OFF");
        } finally {
            release.complete(null);
        }
    }

    @Test
    void blockingFreezeStarvesNoStopAndCloseIsSynchronous() throws Exception {
        var enteredFreeze = new CountDownLatch(1);
        var releaseFreeze = new CountDownLatch(1);
        var independent = new CountDownLatch(3);
        var blockingHost = new Supervisor() {
            @Override
            public Evidence observe(Probe probe) {
                return fresh(probe);
            }

            @Override
            public void freeze(Binding binding) {
                enteredFreeze.countDown();
                try {
                    releaseFreeze.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }

            @Override
            public void revoke(Binding binding, Role role) {
                independent.countDown();
            }

            @Override
            public void cutOff(Binding binding) {
                independent.countDown();
            }
        };
        try (var channels = mockConstruction(CloneManagement.class, (channel, context) ->
                when(channel.subscribe(eq(PIN), any(), any())).thenAnswer(call -> {
                    call.<Consumer<Proof>>getArgument(1).accept(new Proof(PIN, 1, System.nanoTime(), 30_000_000_000L));
                    return channel;
                }))) {
            var localRevokes = new AtomicInteger();
            var client = new CloneCoordination(relay, server, blockingHost);
            assertThat(client.subscribe(PIN, proof -> {}, localRevokes::incrementAndGet)).isSameAs(client);
            var context = new InheritableThreadLocal<String>() {
                @Override
                protected String childValue(String value) {
                    throw new IllegalStateException("Cannot copy caller context");
                }
            };
            context.set("caller");
            try {
                long start = System.nanoTime();
                client.close();
                assertThat(System.nanoTime() - start).isLessThan(TimeUnit.SECONDS.toNanos(2));
                assertThat(localRevokes.get()).isOne();
                assertThat(enteredFreeze.await(2, TimeUnit.SECONDS)).isTrue();
                assertThat(independent.await(2, TimeUnit.SECONDS)).isTrue();
            } finally {
                context.remove();
                releaseFreeze.countDown();
            }
            for (var channel : channels.constructed()) {
                verify(channel, timeout(2000).atLeastOnce()).close();
            }
            client.close();
            assertThat(localRevokes.get()).isOne();
        }
    }

    @Test
    void explicitCloseDoesNotBlockOnStuckChannelCloseLatch() throws Exception {
        var stuckClose = new CountDownLatch(1);
        var localRevokes = new AtomicInteger();
        try (var ignored = mockConstruction(CloneManagement.class, (channel, context) -> {
            when(channel.subscribe(eq(PIN), any(), any())).thenAnswer(call -> {
                call.<Consumer<Proof>>getArgument(1).accept(new Proof(PIN, 1, System.nanoTime(), 30_000_000_000L));
                return channel;
            });
            doAnswer(call -> {
                stuckClose.await(5, TimeUnit.SECONDS);
                return null;
            }).when(channel).close();
        })) {
            var client = new CloneCoordination(relay, server, host);
            assertThat(client.subscribe(PIN, proof -> {}, localRevokes::incrementAndGet)).isSameAs(client);
            long start = System.nanoTime();
            client.close();
            assertThat(System.nanoTime() - start).isLessThan(TimeUnit.SECONDS.toNanos(2));
            assertThat(localRevokes.get()).isOne();
            stuckClose.countDown();
        }
    }

    @Test
    void explicitCloseWaitsForOtherThreadsLocalRevoke() throws Exception {
        var revokeStarted = new CountDownLatch(1);
        var finishRevoke = new CountDownLatch(1);
        var closeReturned = new CountDownLatch(1);
        var localRevokes = new AtomicInteger();
        try (var ignored = mockConstruction(CloneManagement.class, (channel, context) ->
                when(channel.subscribe(eq(PIN), any(), any())).thenAnswer(call -> {
                    call.<Consumer<Proof>>getArgument(1).accept(new Proof(PIN, 1, System.nanoTime(), 30_000_000_000L));
                    return channel;
                }))) {
            var client = new CloneCoordination(relay, server, host);
            assertThat(client.subscribe(PIN, proof -> {}, () -> {
                localRevokes.incrementAndGet();
                revokeStarted.countDown();
                try {
                    finishRevoke.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            })).isSameAs(client);
            var loser = Thread.ofVirtual().start(client::lost);
            assertThat(revokeStarted.await(2, TimeUnit.SECONDS)).isTrue();
            var closer = Thread.ofVirtual().start(() -> {
                client.close();
                closeReturned.countDown();
            });
            assertThat(closeReturned.await(200, TimeUnit.MILLISECONDS)).isFalse();
            finishRevoke.countDown();
            loser.join(2000);
            closer.join(2000);
            assertThat(closeReturned.await(1, TimeUnit.SECONDS)).isTrue();
            assertThat(localRevokes.get()).isOne();
        }
    }

    @Test
    void attachCompletedBeforeSealAlwaysRunsLocalRevoke() throws Exception {
        for (int i = 0; i < 20; i++) {
            var inObserve = new CountDownLatch(1);
            var continueObserve = new CountDownLatch(1);
            var racingHost = new Supervisor() {
                @Override
                public Evidence observe(Probe probe) {
                    if (probe.fact() == Fact.ADOPTED) {
                        inObserve.countDown();
                        try {
                            continueObserve.await(3, TimeUnit.SECONDS);
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                        }
                    }
                    return fresh(probe);
                }

                @Override public void freeze(Binding binding) {}
                @Override public void revoke(Binding binding, Role role) {}
                @Override public void cutOff(Binding binding) {}
            };
            try (var ignored = mockConstruction(CloneManagement.class, (channel, context) ->
                    when(channel.subscribe(eq(PIN), any(), any())).thenReturn(channel))) {
                var client = new CloneCoordination(relay, server, racingHost);
                var localRevokes = new AtomicInteger();
                var caller = Thread.ofVirtual().start(() ->
                        client.subscribe(PIN, proof -> {}, localRevokes::incrementAndGet));
                assertThat(inObserve.await(2, TimeUnit.SECONDS)).isTrue();
                client.close();
                continueObserve.countDown();
                caller.join(3000);
                assertThat(caller.isAlive()).isFalse();
                assertThat(localRevokes.get()).isOne();
            }
        }
    }

    @Test
    void serveRoutesEachRoleAndSealsWhenServeReturns() throws Exception {
        var relayListener = mock(ServerSocketChannel.class);
        var serverListener = mock(ServerSocketChannel.class);
        try (var channels = mockConstruction(CloneManagement.class)) {
            var managerSide = new CloneCoordination(relay, server, host);
            managerSide.serve(Role.RELAY, relayListener, pin -> 10);
            verify(channels.constructed().get(0)).serve(eq(relayListener), any(), any());
            verify(channels.constructed().get(1), never()).serve(any(), any(), any());
            assertThat(managerSide.issue(relay, pin -> 10)).isZero();

            var second = new CloneCoordination(relay, server, host);
            second.serve(Role.SERVER, serverListener, pin -> 10);
            verify(channels.constructed().get(3)).serve(eq(serverListener), any(), any());
            assertThat(second.issue(relay, pin -> 10)).isZero();
        }
    }

    @Test
    void runRelayOnlyRunsListenerAfterFirstLeaseAndRevokesOnExit() throws Exception {
        var dataListener = mock(ServerSocketChannel.class);
        var target = mock(CloneRelay.class);
        when(target.live()).thenReturn(true);
        try (var channels = mockConstruction(CloneManagement.class, (channel, context) ->
                when(channel.subscribe(eq(PIN), any(), any())).thenAnswer(call -> {
                    call.<Consumer<Proof>>getArgument(1).accept(new Proof(PIN, 1, System.nanoTime(), 30_000_000_000L));
                    return channel;
                }))) {
            var relaySide = new CloneCoordination(relay, server, host);
            relaySide.runRelay(target, dataListener);
            verify(target).renew(any());
            verify(target).run(dataListener);
            verify(target, atLeastOnce()).revoke();
            verify(dataListener).close();
            assertThat(relaySide.issue(relay, pin -> 10)).isZero();
        }
        var target2 = mock(CloneRelay.class);
        try (var channels = mockConstruction(CloneManagement.class, (channel, context) ->
                when(channel.subscribe(eq(PIN), any(), any())).thenReturn(null))) {
            var refused = new CloneCoordination(relay, server, host);
            refused.runRelay(target2, dataListener);
            verify(target2, never()).run(dataListener);
            verify(target2, atLeastOnce()).revoke();
        }
    }

    @Test
    void synchronousDeliveryDoesNotReplaceAdoptionAndClosesUnderlyingChannel() {
        try (var channels = mockConstruction(CloneManagement.class, (channel, context) ->
                when(channel.subscribe(eq(PIN), any(), any())).thenAnswer(call -> {
                    Consumer<Proof> renew = call.getArgument(1);
                    renew.accept(new Proof(PIN, 1, System.nanoTime(), 30_000_000_000L));
                    return channel;
                }))) {
            for (boolean adopted : List.of(false, true)) {
                events.clear();
                sample = p -> !adopted && p.role() == Role.SERVER && p.fact() == Fact.ADOPTED ? null : fresh(p);
                var client = new CloneCoordination(relay, server, host);
                var result = client.subscribe(PIN, proof -> events.add("deliver"), () -> {});
                assertThat(events).containsSubsequence("RELAY:ADOPTED", "RELAY:LOOP_READY", "deliver", "SERVER:ADOPTED");
                int base = channels.constructed().size() - 2;
                if (adopted) {
                    assertThat(result).isSameAs(client);
                    assertThat(events).containsSubsequence("deliver", "SERVER:ADOPTED",
                            "RELAY:ADOPTED", "RELAY:LOOP_READY", "SERVER:ADMITTED");
                    verify(channels.constructed().get(base), never()).close();
                } else {
                    assertThat(result).isNull();
                    assertThat(events).doesNotContain("SERVER:ADMITTED");
                    verify(channels.constructed().get(base), timeout(2000).atLeastOnce()).close();
                    verify(channels.constructed().get(base + 1), timeout(2000).atLeastOnce()).close();
                }
                client.close();
                verify(channels.constructed().get(base), timeout(2000).atLeastOnce()).close();
                verify(channels.constructed().get(base + 1), timeout(2000).atLeastOnce()).close();
            }
            assertThat(channels.constructed()).hasSize(4);
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void realUdsChannelsRenewBothRolesAndSealOnManagerLoss(@TempDir Path dir) throws Exception {
        UnixDomainPrincipal relayClient = principal();
        UnixDomainPrincipal serverClient = principal();
        Endpoint relayManager = openEndpoint(Role.RELAY, dir.resolve("m-r.sock"), relayClient, 11);
        Endpoint serverManager = openEndpoint(Role.SERVER, dir.resolve("m-s.sock"), serverClient, 12);
        Endpoint relayPeer = openEndpoint(Role.RELAY, dir.resolve("m-r.sock"), relayClient, 11);
        Endpoint serverPeer = openEndpoint(Role.SERVER, dir.resolve("m-s.sock"), serverClient, 12);
        var relayProofs = new LinkedBlockingQueue<Proof>();
        var serverProofs = new LinkedBlockingQueue<Proof>();
        var lost = new CountDownLatch(1);
        try (var relayListener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var serverListener = ServerSocketChannel.open(StandardProtocolFamily.UNIX)) {
            relayListener.bind(UnixDomainSocketAddress.of(relayManager.path()), 1);
            serverListener.bind(UnixDomainSocketAddress.of(serverManager.path()), 1);
            var managerSide = new CloneCoordination(relayManager, serverManager, host);
            var relayFeed = Thread.ofVirtual().start(() ->
                    managerSide.serve(Role.RELAY, relayListener, pin -> TimeUnit.SECONDS.toNanos(30)));
            var serverFeed = Thread.ofVirtual().start(() ->
                    managerSide.serve(Role.SERVER, serverListener, pin -> TimeUnit.SECONDS.toNanos(30)));
            try (var relayMgmt = new CloneManagement(relayPeer)) {
                assertThat(relayMgmt.subscribe(PIN, relayProofs::add, () -> {})).isNotNull();
                var serverSide = new CloneCoordination(relayPeer, serverPeer, host);
                assertThat(serverSide.subscribe(PIN, serverProofs::add, lost::countDown)).isSameAs(serverSide);
                assertThat(serverProofs.poll(4, TimeUnit.SECONDS).sequence()).isEqualTo(1L);
                assertThat(serverProofs.poll(4, TimeUnit.SECONDS).sequence()).isEqualTo(2L);
                assertThat(relayProofs.poll(4, TimeUnit.SECONDS).sequence()).isEqualTo(1L);
                assertThat(relayProofs.poll(4, TimeUnit.SECONDS).sequence()).isEqualTo(2L);
                managerSide.close();
                assertThat(lost.await(3, TimeUnit.SECONDS)).isTrue();
                serverSide.close();
                assertThat(serverSide.subscribe(PIN, p -> {}, () -> {})).isNull();
            } finally {
                relayFeed.join(3000);
                serverFeed.join(3000);
            }
            assertThat(relayFeed.isAlive()).isFalse();
            assertThat(serverFeed.isAlive()).isFalse();
        }
    }

    private static Endpoint openEndpoint(Role role, Path path, UnixDomainPrincipal client, long inode) throws Exception {
        var pin = spy(new Endpoint(role, PIN, path, 7, inode, managerPrincipal(), client));
        doNothing().when(pin).check();
        doNothing().when(pin).authenticate(any(), anyBoolean());
        return pin;
    }

    private static UnixDomainPrincipal managerPrincipal() {
        return new UnixDomainPrincipal(new NamedPrincipal("root"), new NamedPrincipal("root"));
    }

    private record NamedPrincipal(String name) implements UserPrincipal, GroupPrincipal {
        @Override
        public String getName() {
            return name;
        }
    }
}
