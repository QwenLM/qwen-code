package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics.HarnessSuspensionDelta;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.session.HarnessWorkPoll;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.binder.MeterBinder;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

class MicrometerActionParkingMetricsTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final List<String> FEATURES = List.of(
            "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
            "holder-channel/1", "event-ingest/1", "first-placement/1");
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final JsonNode CAPABILITIES = JSON.createObjectNode().put("v", 1);

    @Test
    void recordsParkUnparkDispatchSweepExpiryAndCasRefusals() {
        var metrics = new MicrometerActionParkingMetrics();
        var registry = new SimpleMeterRegistry();
        metrics.bindTo(registry);

        metrics.recordParkSucceeded("tenant", "session-1", "turn-1", 10_000L, 70_000L);
        metrics.recordUnparked("tenant", "session-1", "turn-1", "decision", 5_000L, 15_000L);
        metrics.recordTurnClaimed("tenant", "session-1", "turn-1", 15_450L, null);

        metrics.recordParkSucceeded("tenant", "session-2", "turn-2", 20_000L, 50_000L);
        metrics.recordTurnClaimed("tenant", "session-2", "turn-2", 50_800L, 50_000L);

        // Parked on this instance, unparked on a peer replica (retry_after cleared): must not emit expiry.
        metrics.recordParkSucceeded("tenant", "session-3", "turn-3", 30_000L, 90_000L);
        metrics.recordTurnClaimed("tenant", "session-3", "turn-3", 35_000L, null);

        metrics.recordParkCasRefused("delayed_delivery");
        metrics.recordParkCasRefused("delayed_delivery");
        metrics.recordParkCasRefused("race");

        assertThat(registry.get("managed.action_park.parks").counter().count()).isEqualTo(3.0);
        assertThat(registry.get("managed.action_park.cas_refusals").tag("reason", "delayed_delivery")
                .counter().count()).isEqualTo(2.0);
        assertThat(registry.get("managed.action_park.cas_refusals").tag("reason", "race")
                .counter().count()).isEqualTo(1.0);

        assertThat(registry.get("managed.action_park.unparks").tag("reason", "decision")
                .counter().count()).isEqualTo(1.0);
        assertThat(registry.get("managed.action_park.duration").tag("reason", "decision")
                .timer().totalTime(TimeUnit.MILLISECONDS)).isEqualTo(5_000.0);
        assertThat(registry.get("managed.action_park.reopen.dispatch_sweep").tag("reason", "decision")
                .timer().totalTime(TimeUnit.MILLISECONDS)).isEqualTo(450.0);

        assertThat(registry.get("managed.action_park.unparks").tag("reason", "expiry")
                .counter().count()).isEqualTo(1.0);
        assertThat(registry.get("managed.action_park.duration").tag("reason", "expiry")
                .timer().totalTime(TimeUnit.MILLISECONDS)).isEqualTo(30_800.0);
        assertThat(registry.get("managed.action_park.reopen.dispatch_sweep").tag("reason", "expiry")
                .timer().totalTime(TimeUnit.MILLISECONDS)).isEqualTo(800.0);
    }

    @Test
    void recordsHarnessSuspensionDeltasAndReopenLatencySamples() {
        var metrics = new MicrometerActionParkingMetrics();
        var registry = new SimpleMeterRegistry();
        metrics.bindTo(registry);

        metrics.recordHarnessSuspension(new HarnessSuspensionDelta(
                3, 1, 2, 1, 1, 4, 5,
                Map.of("team_lead_profile", 7L, "mcp_not_parkable", 2L),
                List.of(40L, 55L), List.of(110L, 130L), List.of(20L, 35L)));

        assertThat(registry.get("managed.harness.suspension.clean").counter().count()).isEqualTo(3.0);
        assertThat(registry.get("managed.harness.suspension.reverted").counter().count()).isEqualTo(1.0);
        assertThat(registry.get("managed.harness.suspension.eligibility_failures").counter().count()).isEqualTo(2.0);
        assertThat(registry.get("managed.harness.suspension.blocked_teardowns").counter().count()).isEqualTo(1.0);
        assertThat(registry.get("managed.harness.suspension.reconciled_gates").counter().count()).isEqualTo(1.0);
        assertThat(registry.get("managed.harness.suspension.open_busy_refusals").counter().count()).isEqualTo(4.0);
        assertThat(registry.get("managed.harness.cold_opens").counter().count()).isEqualTo(5.0);
        assertThat(registry.get("managed.harness.action_park.refusals").tag("reason", "team_lead_profile")
                .counter().count()).isEqualTo(7.0);
        assertThat(registry.get("managed.harness.action_park.refusals").tag("reason", "mcp_not_parkable")
                .counter().count()).isEqualTo(2.0);

        var coldStore = registry.get("managed.action_park.reopen.cold_open_store").timer();
        assertThat(coldStore.count()).isEqualTo(2L);
        assertThat(coldStore.totalTime(TimeUnit.MILLISECONDS)).isEqualTo(95.0);

        var coldTotal = registry.get("managed.action_park.reopen.cold_open_total").timer();
        assertThat(coldTotal.count()).isEqualTo(2L);
        assertThat(coldTotal.totalTime(TimeUnit.MILLISECONDS)).isEqualTo(240.0);

        var recoveryStart = registry.get("managed.action_park.reopen.recovery_driver_start").timer();
        assertThat(recoveryStart.count()).isEqualTo(2L);
        assertThat(recoveryStart.totalTime(TimeUnit.MILLISECONDS)).isEqualTo(55.0);
    }

    @Test
    void workPollForwardsValidSuspensionDeltasAndRefusesMalformedReports() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        var work = new HarnessWorkPoll(
                mock(HarnessPlacementStore.class),
                mock(HarnessRequestStore.class),
                mock(HarnessConnector.class),
                properties);
        try {
            var metrics = new MicrometerActionParkingMetrics();
            var registry = new SimpleMeterRegistry();
            metrics.bindTo(registry);
            work.configureActionParkingMetrics(metrics);

            var valid = new HarnessWorkPoll.SuspensionReport(
                    1, 0, 0, 0, 0, 0, 1,
                    Map.of("team_lead_profile", 2L), List.of(25L), List.of(80L), List.of(12L));
            work.poll("test-token", new HarnessWorkPoll.Poll(
                    "pod-a", "boot-a", DIGEST, FEATURES, 1, 0, CAPABILITIES, 0, null, null, valid));

            assertThat(registry.get("managed.harness.suspension.clean").counter().count()).isEqualTo(1.0);
            assertThat(registry.get("managed.harness.action_park.refusals").tag("reason", "team_lead_profile")
                    .counter().count()).isEqualTo(2.0);
            assertThat(registry.get("managed.action_park.reopen.cold_open_store").timer().count()).isEqualTo(1L);
            assertThat(registry.get("managed.action_park.reopen.recovery_driver_start").timer().count()).isEqualTo(1L);

            Map<String, Long> nullValueRefusals = new HashMap<>();
            nullValueRefusals.put("team_lead_profile", null);
            List<Long> nullSample = new ArrayList<>();
            nullSample.add(null);
            List<HarnessWorkPoll.SuspensionReport> malformed = List.of(
                    new HarnessWorkPoll.SuspensionReport(-1, 0, 0, 0, 0, 0, 0,
                            Map.of(), List.of(), List.of(), List.of()),
                    new HarnessWorkPoll.SuspensionReport(0, 0, 0, 0, 0, 0, 0,
                            Map.of(" ", 1L), List.of(), List.of(), List.of()),
                    new HarnessWorkPoll.SuspensionReport(0, 0, 0, 0, 0, 0, 0,
                            nullValueRefusals, List.of(), List.of(), List.of()),
                    new HarnessWorkPoll.SuspensionReport(0, 0, 0, 0, 0, 0, 0,
                            Map.of(), nullSample, List.of(), List.of()));
            for (var bad : malformed) {
                assertThatThrownBy(() -> work.poll("test-token", new HarnessWorkPoll.Poll(
                        "pod-a", "boot-a", DIGEST, FEATURES, 1, 0, CAPABILITIES, 0, null, null, bad)))
                        .isInstanceOf(ManagedAgentException.class)
                        .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                                .isEqualTo("harness_work_poller_refused"));
            }
            assertThat(registry.get("managed.harness.suspension.clean").counter().count()).isEqualTo(1.0);
        } finally {
            ReflectionTestUtils.invokeMethod(work, "shutdown");
        }
    }

    @Test
    void binderIsRegisteredOnlyWhenHarnessIsEnabled() {
        var runner = new ApplicationContextRunner()
                .withUserConfiguration(HarnessConfiguration.ActionParkingObservability.class);
        runner.run(context -> {
            assertThat(context).doesNotHaveBean(ActionParkingMetrics.class);
            assertThat(context).doesNotHaveBean(MeterBinder.class);
        });
        runner.withPropertyValues("qwen.managed-agent.harness.enabled=true")
                .run(context -> {
                    assertThat(context).hasSingleBean(ActionParkingMetrics.class);
                    assertThat(context).hasSingleBean(MeterBinder.class);
                });
    }
}
