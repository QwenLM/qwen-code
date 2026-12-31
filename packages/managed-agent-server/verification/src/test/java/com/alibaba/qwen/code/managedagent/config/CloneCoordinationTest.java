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

import java.nio.file.Path;
import java.nio.file.attribute.GroupPrincipal;
import java.nio.file.attribute.UserPrincipal;
import java.util.List;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockConstruction;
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
                p -> fresh(new Probe(PIN, p.role(), p.fact())),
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
    void blockingFreezeStarvesNoStopAndCloseIsSynchronous() throws Exception {
        var releaseFreeze = new CountDownLatch(1);
        var independent = new CountDownLatch(3);
        var blockingHost = new Supervisor() {
            @Override
            public Evidence observe(Probe probe) {
                return fresh(probe);
            }

            @Override
            public void freeze(Binding binding) {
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
            long start = System.nanoTime();
            client.close();
            assertThat(System.nanoTime() - start).isLessThan(TimeUnit.SECONDS.toNanos(2));
            assertThat(localRevokes.get()).isOne();
            assertThat(independent.await(2, TimeUnit.SECONDS)).isTrue();
            for (var channel : channels.constructed()) {
                verify(channel, atLeastOnce()).close();
            }
            client.close();
            assertThat(localRevokes.get()).isOne();
            releaseFreeze.countDown();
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
                if (adopted) {
                    assertThat(result).isSameAs(client);
                    assertThat(events).containsSubsequence("deliver", "SERVER:ADOPTED",
                            "RELAY:ADOPTED", "RELAY:LOOP_READY", "SERVER:ADMITTED");
                } else {
                    assertThat(result).isNull();
                    assertThat(events).doesNotContain("SERVER:ADMITTED");
                }
                client.close();
                int base = channels.constructed().size() - 2;
                verify(channels.constructed().get(base), atLeastOnce()).close();
                verify(channels.constructed().get(base + 1), atLeastOnce()).close();
            }
            assertThat(channels.constructed()).hasSize(4);
        }
    }
}
