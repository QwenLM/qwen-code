package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics.HarnessSuspensionDelta;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.persistence.JdbcRuntimeStageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedExtensionCommandVerifier;
import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.alibaba.qwen.code.managedagent.session.HarnessWorkPoll;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceTerminalRelayService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.binder.MeterBinder;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.FilteredClassLoader;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;

import javax.sql.DataSource;

import java.time.Clock;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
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
                3, 7, 2, 9, 11, 4, 5,
                Map.of("team_lead_profile", 7L, "mcp_not_parkable", 2L),
                List.of(40L, 55L), List.of(110L, 130L), List.of(20L, 35L)));

        assertThat(registry.get("managed.harness.suspension.clean").counter().count()).isEqualTo(3.0);
        assertThat(registry.get("managed.harness.suspension.reverted").counter().count()).isEqualTo(7.0);
        assertThat(registry.get("managed.harness.suspension.eligibility_failures").counter().count()).isEqualTo(2.0);
        assertThat(registry.get("managed.harness.suspension.blocked_teardowns").counter().count()).isEqualTo(9.0);
        assertThat(registry.get("managed.harness.suspension.reconciled_gates").counter().count()).isEqualTo(11.0);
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
    void workPollForwardsValidSuspensionDeltasAndRefusesMalformedReports() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        var work = new HarnessWorkPoll(
                mock(HarnessPlacementStore.class),
                mock(HarnessRequestStore.class),
                mock(HarnessBootLeaseStore.class),
                mock(HarnessConnector.class),
                properties);
        try {
            var metrics = new MicrometerActionParkingMetrics();
            var registry = new SimpleMeterRegistry();
            metrics.bindTo(registry);
            work.configureActionParkingMetrics(metrics);

            // Deserialize a CLI-shaped wire JSON payload to pin field-name parity across TS and Java.
            String cliPollJson = JSON.writeValueAsString(Map.of(
                    "instanceId", "pod-a",
                    "bootId", "boot-a",
                    "capabilityDigest", DIGEST,
                    "features", FEATURES,
                    "freeSlots", 1,
                    "waitMillis", 0,
                    "capabilities", Map.of("v", 1),
                    "preparationSlots", 0,
                    "suspension", Map.ofEntries(
                            Map.entry("cleanSuspensions", 1),
                            Map.entry("revertedAttempts", 2),
                            Map.entry("eligibilityFailures", 3),
                            Map.entry("blockedTeardowns", 4),
                            Map.entry("reconciledGates", 5),
                            Map.entry("openBusyRefusals", 6),
                            Map.entry("coldOpens", 7),
                            Map.entry("parkRefusals", Map.of("team_lead_profile", 2)),
                            Map.entry("approvalColdOpenStoreSamplesMs", List.of(25)),
                            Map.entry("approvalColdOpenTotalSamplesMs", List.of(80)),
                            Map.entry("approvalRecoveryStartSamplesMs", List.of(12)))));
            HarnessWorkPoll.Poll deserialized = JSON.readValue(cliPollJson, HarnessWorkPoll.Poll.class);
            assertThat(deserialized.suspension()).isNotNull();
            assertThat(deserialized.suspension().approvalColdOpenStoreSamplesMs()).containsExactly(25L);
            assertThat(deserialized.suspension().approvalColdOpenTotalSamplesMs()).containsExactly(80L);
            assertThat(deserialized.suspension().approvalRecoveryStartSamplesMs()).containsExactly(12L);

            work.poll("test-token", deserialized);

            assertThat(registry.get("managed.harness.suspension.clean").counter().count()).isEqualTo(1.0);
            assertThat(registry.get("managed.harness.suspension.reverted").counter().count()).isEqualTo(2.0);
            assertThat(registry.get("managed.harness.suspension.eligibility_failures").counter().count())
                    .isEqualTo(3.0);
            assertThat(registry.get("managed.harness.suspension.blocked_teardowns").counter().count()).isEqualTo(4.0);
            assertThat(registry.get("managed.harness.suspension.reconciled_gates").counter().count()).isEqualTo(5.0);
            assertThat(registry.get("managed.harness.suspension.open_busy_refusals").counter().count())
                    .isEqualTo(6.0);
            assertThat(registry.get("managed.harness.cold_opens").counter().count()).isEqualTo(7.0);
            assertThat(registry.get("managed.harness.action_park.refusals").tag("reason", "team_lead_profile")
                    .counter().count()).isEqualTo(2.0);
            assertThat(registry.get("managed.action_park.reopen.cold_open_store").timer()
                    .totalTime(TimeUnit.MILLISECONDS)).isEqualTo(25.0);
            assertThat(registry.get("managed.action_park.reopen.cold_open_total").timer()
                    .totalTime(TimeUnit.MILLISECONDS)).isEqualTo(80.0);
            assertThat(registry.get("managed.action_park.reopen.recovery_driver_start").timer()
                    .totalTime(TimeUnit.MILLISECONDS)).isEqualTo(12.0);

            Map<String, Long> nullValueRefusals = new HashMap<>();
            nullValueRefusals.put("team_lead_profile", null);
            List<Long> nullSample = new ArrayList<>();
            nullSample.add(null);
            Map<String, Long> tooManyRefusals = new LinkedHashMap<>();
            for (int i = 0; i < 65; i++) {
                tooManyRefusals.put("reason_" + i, 1L);
            }
            List<Long> tooManySamples = Collections.nCopies(65, 10L);
            List<HarnessWorkPoll.SuspensionReport> malformed = List.of(
                    new HarnessWorkPoll.SuspensionReport(-1, 0, 0, 0, 0, 0, 0,
                            Map.of(), List.of(), List.of(), List.of()),
                    new HarnessWorkPoll.SuspensionReport(0, 0, 0, 0, 0, 0, 0,
                            Map.of(" ", 1L), List.of(), List.of(), List.of()),
                    new HarnessWorkPoll.SuspensionReport(0, 0, 0, 0, 0, 0, 0,
                            Map.of("x".repeat(65), 1L), List.of(), List.of(), List.of()),
                    new HarnessWorkPoll.SuspensionReport(0, 0, 0, 0, 0, 0, 0,
                            tooManyRefusals, List.of(), List.of(), List.of()),
                    new HarnessWorkPoll.SuspensionReport(0, 0, 0, 0, 0, 0, 0,
                            nullValueRefusals, List.of(), List.of(), List.of()),
                    new HarnessWorkPoll.SuspensionReport(0, 0, 0, 0, 0, 0, 0,
                            Map.of(), nullSample, List.of(), List.of()),
                    new HarnessWorkPoll.SuspensionReport(0, 0, 0, 0, 0, 0, 0,
                            Map.of(), tooManySamples, List.of(), List.of()),
                    new HarnessWorkPoll.SuspensionReport(0, 0, 0, 0, 0, 0, 0,
                            Map.of(), List.of(-1L), List.of(), List.of()));
            for (var bad : malformed) {
                assertThatThrownBy(() -> work.poll("test-token", new HarnessWorkPoll.Poll(
                        "pod-a", "boot-a", DIGEST, FEATURES, 1, 0, CAPABILITIES, 0, null, null, bad)))
                        .isInstanceOf(ManagedAgentException.class)
                        .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                                .isEqualTo("harness_work_poller_refused"));
            }
            assertThat(registry.get("managed.harness.suspension.clean").counter().count()).isEqualTo(1.0);

            // A throwing metrics sink must not break work-poll acceptance.
            work.configureActionParkingMetrics(new ActionParkingMetrics() {
                @Override
                public void recordHarnessSuspension(HarnessSuspensionDelta delta) {
                    throw new IllegalStateException("registry closed");
                }
            });
            assertThat(work.poll("test-token", deserialized)).isNotNull();
        } finally {
            ReflectionTestUtils.invokeMethod(work, "shutdown");
        }
    }

    @Test
    void binderIsRegisteredOnlyWhenHarnessIsEnabledAndWiresIntoProducers() {
        var runner = new ApplicationContextRunner()
                .withUserConfiguration(HarnessConfiguration.ActionParkingObservability.class);
        runner.run(context -> {
            assertThat(context).doesNotHaveBean(ActionParkingMetrics.class);
            assertThat(context).doesNotHaveBean(MeterBinder.class);
        });
        runner.withPropertyValues("qwen.managed-agent.harness.enabled=true")
                .withClassLoader(new FilteredClassLoader(MeterBinder.class))
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context).doesNotHaveBean(ActionParkingMetrics.class);
                });
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            ManagedAgentProperties props = new ManagedAgentProperties();
            props.getHarness().setCapabilityDigest(DIGEST);
            var brokerProps = props.getRuntimeBroker();
            brokerProps.setEnabled(true);
            brokerProps.setToken("broker-token");
            brokerProps.setCredentialKeyId("test-key");
            brokerProps.setCredentialKey("AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=");
            brokerProps.setProvisioner("static");
            brokerProps.setTrustedLocalRebootRecovery(false);
            brokerProps.setWorkspaceId("workspace");
            brokerProps.setWorkspaceCwd("workspace");
            brokerProps.setIsolationClass("workspace");
            brokerProps.setStaticEndpoint("http://127.0.0.1:9");
            brokerProps.setStaticToken("runtime-token");
            DataSource dataSource = mock(DataSource.class);

            runner.withUserConfiguration(RuntimeBrokerConfiguration.class)
                    .withPropertyValues(
                            "qwen.managed-agent.harness.enabled=true",
                            "qwen.managed-agent.session-store.enabled=true",
                            "qwen.managed-agent.runtime-broker.enabled=true")
                    .withInitializer(ctx -> {
                        var beans = ctx.getBeanFactory();
                        beans.registerSingleton("managedAgentDataSource", dataSource);
                        beans.registerSingleton("managedJdbcTemplate", new JdbcTemplate(dataSource));
                        beans.registerSingleton("managedAgentTransactionManager",
                                mock(PlatformTransactionManager.class));
                        beans.registerSingleton("managedAgentObjectMapper", new ObjectMapper());
                        beans.registerSingleton("jdbcWorkspaceExecutionStore",
                                mock(JdbcWorkspaceExecutionStore.class));
                        beans.registerSingleton("sshWorkspaceService", mock(SshWorkspaceService.class));
                        beans.registerSingleton("managedExtensionPackageService",
                                mock(ManagedExtensionPackageService.class));
                        beans.registerSingleton("managedExtensionCommandVerifier",
                                mock(ManagedExtensionCommandVerifier.class));
                        beans.registerSingleton("managedAgentService", mock(ManagedAgentService.class));
                        beans.registerSingleton("workspaceTerminalRelayService",
                                mock(WorkspaceTerminalRelayService.class));
                        beans.registerSingleton("harnessPlacementStore", mock(HarnessPlacementStore.class));
                        beans.registerSingleton("harnessRequestStore", mock(HarnessRequestStore.class));
                        beans.registerSingleton("harnessBootLeaseStore", mock(HarnessBootLeaseStore.class));
                        beans.registerSingleton("harnessConnector", mock(HarnessConnector.class));
                        beans.registerSingleton("managedAgentProperties", props);
                        beans.registerSingleton("agentStateStore", mock(AgentStateStore.class));
                        beans.registerSingleton("harnessEventProjector", new HarnessEventProjector());
                        beans.registerSingleton("managedAgentExecutor", executor);
                        beans.registerSingleton("managedAgentClock", Clock.systemUTC());
                    })
                    .withBean(HarnessWorkPoll.class)
                    .withBean(HarnessCoordinator.class)
                    .run(context -> {
                        assertThat(context).hasNotFailed();
                        assertThat(context).hasSingleBean(ActionParkingMetrics.class);
                        assertThat(context).hasSingleBean(MeterBinder.class);
                        ActionParkingMetrics bean = context.getBean(ActionParkingMetrics.class);
                        EmbeddedRuntimeBroker broker = context.getBean(EmbeddedRuntimeBroker.class);
                        Object observationCoordinator = ReflectionTestUtils.getField(
                                broker.service(), "observationCoordinator");
                        Object brokerStageStore = ReflectionTestUtils.getField(observationCoordinator, "stageStore");
                        assertThat(brokerStageStore).isInstanceOf(JdbcRuntimeStageStore.class);
                        assertThat(ReflectionTestUtils.getField(brokerStageStore, "actionParkingMetrics"))
                                .isSameAs(bean);
                        assertThat(ReflectionTestUtils.getField(
                                context.getBean(HarnessWorkPoll.class), "actionParkingMetrics"))
                                .isSameAs(bean);
                        assertThat(ReflectionTestUtils.getField(
                                context.getBean(HarnessCoordinator.class), "actionParkingMetrics"))
                                .isSameAs(bean);
                    });
        } finally {
            executor.shutdownNow();
        }
    }
}
