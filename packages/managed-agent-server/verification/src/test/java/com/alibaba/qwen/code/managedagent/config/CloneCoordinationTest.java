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
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockConstruction;
import static org.mockito.Mockito.when;

class CloneCoordinationTest {
    private static final Binding PIN = binding(3);
    private final UnixDomainPrincipal manager = principal();
    private final Endpoint relay = new Endpoint(Role.RELAY, PIN, Path.of("/relay"), 1, 2, manager, principal());
    private final Endpoint server = new Endpoint(Role.SERVER, PIN, Path.of("/server"), 1, 3, manager, principal());
    private final List<String> events = new ArrayList<>();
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

    @Test
    void serverFirstAndLossDuringAuthoritySealBothRoles() {
        var early = new CloneCoordination(relay, server, host);
        assertThat(early.issue(server, pin -> 10)).isZero();
        assertThat(early.issue(relay, pin -> 10)).isZero();
        early.close();
        assertThat(events).containsExactly("freeze", "revoke:RELAY", "revoke:SERVER", "cut");
        var racing = new CloneCoordination(relay, server, host);
        assertThat(racing.issue(relay, pin -> 10)).isEqualTo(10);
        assertThat(racing.issue(server, pin -> {
            racing.lost();
            return 10;
        })).isZero();
        assertThat(racing.issue(server, pin -> 10)).isZero();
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
        assertThat(events).containsExactly("RELAY:ADOPTED", "RELAY:LOOP_READY");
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
    void synchronousDeliveryDoesNotReplaceAdoption() {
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
                var result = client.subscribe(PIN, proof -> events.add("deliver"), () -> events.add("lost"));
                assertThat(events).startsWith("RELAY:ADOPTED", "RELAY:LOOP_READY", "deliver", "SERVER:ADOPTED");
                if (adopted) {
                    assertThat(result).isSameAs(client);
                    assertThat(events).endsWith("RELAY:ADOPTED", "RELAY:LOOP_READY", "SERVER:ADMITTED");
                } else {
                    assertThat(result).isNull();
                    assertThat(events).doesNotContain("SERVER:ADMITTED");
                }
                client.close();
                assertThat(events).containsOnlyOnce("lost");
            }
            assertThat(channels.constructed()).hasSize(4);
        }
    }
}
