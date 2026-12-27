package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessRequestStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class HarnessExchangeMetricsTest {
    private static final String DIGEST = "sha256:" + "b".repeat(64);

    @Test
    @Timeout(15)
    void jdbcRequestStoreAndChannelRecordDbClockQueueWaitAndExecutionLatencies() throws Exception {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:exchange_metrics_" + UUID.randomUUID().toString().replace("-", "")
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(dataSource);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES ('tenant-1', 'sess-1', 'qwen-code', 1, 1)");
        JdbcHarnessPlacementStore placements = new JdbcHarnessPlacementStore(jdbc);
        JdbcHarnessRequestStore store = new JdbcHarnessRequestStore(jdbc);
        placements.recordDemand("tenant-1", "sess-1");
        Placement placement = placements.claim("tenant-1", "sess-1",
                new Placement("tenant-1", "sess-1", null, null, null, 0L, "ACTIVE"),
                "inst-1", "boot-1").placement();
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = NULL"
                + " WHERE tenant_id = 'tenant-1' AND session_id = 'sess-1'");
        assertThat(placement).isNotNull();

        RecordingMetrics metrics = new RecordingMetrics();
        HolderWaits waits = new HolderWaits(placements, () -> store);
        HarnessRequestChannel channel = new HarnessRequestChannel(
                "inst-1", "boot-1", placements, store, waits, () -> {}, () -> null, ManagedTracer.NOOP, metrics);

        try (var poller = Executors.newSingleThreadExecutor()) {
            Future<?> worker = poller.submit(() -> {
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
                while (System.nanoTime() < deadline) {
                    List<Request> batch = store.deliver("boot-1", 4, 1_000_000L, null);
                    if (!batch.isEmpty()) {
                        Request req = batch.getFirst();
                        try {
                            Thread.sleep(20);
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                        }
                        store.reply(req.tenantId(), req.requestId(), "boot-1", new Reply(
                                202, Map.of("content-type", "application/json"),
                                "{\"promptId\":\"p-1\"}".getBytes(StandardCharsets.UTF_8)));
                        waits.answered(req.tenantId(), req.requestId());
                        return;
                    }
                    try {
                        Thread.sleep(10);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
            });

            HttpRequest request = HttpRequest.newBuilder(URI.create("http://harness.local/session/sess-1/prompt"))
                    .timeout(Duration.ofSeconds(5))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString("{\"text\":\"hi\"}"))
                    .build();
            HttpResponse<String> response = channel.forSession("sess-1", () -> {
                try {
                    return channel.send(request, HttpResponse.BodyHandlers.ofString());
                } catch (Exception error) {
                    throw new IllegalStateException(error);
                }
            });
            worker.get(5, TimeUnit.SECONDS);
            assertThat(response.statusCode()).isEqualTo(202);
        } finally {
            channel.close();
            waits.close();
        }

        assertThat(metrics.queueWaits).hasSize(1);
        assertThat(metrics.queueWaits.getFirst().route()).isEqualTo("/session/:id/prompt");
        assertThat(metrics.queueWaits.getFirst().outcome()).isEqualTo("delivered");
        assertThat(metrics.queueWaits.getFirst().durationNanos()).isGreaterThanOrEqualTo(0L);

        assertThat(metrics.executions).hasSize(1);
        assertThat(metrics.executions.getFirst().route()).isEqualTo("/session/:id/prompt");
        assertThat(metrics.executions.getFirst().outcome()).isEqualTo("ok");
        assertThat(metrics.executions.getFirst().durationNanos())
                .isGreaterThanOrEqualTo(TimeUnit.MILLISECONDS.toNanos(15));
    }

    @Test
    void channelClassifiesServerErrorHolderChangeAndTimeoutOutcomes() throws Exception {
        Placement placement = new Placement("tenant-1", "sess-1", "ws-1", "inst-1", "boot-1", 2L, "ACTIVE");
        HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
        HarnessRequestStore requests = mock(HarnessRequestStore.class);
        when(placements.holder("tenant-1", "sess-1")).thenReturn(new Holder(placement, true, true));
        when(placements.placementOf("inst-1", "boot-1", "sess-1")).thenReturn(placement);
        when(requests.enqueue(any(), anyString(), any(), anyLong())).thenAnswer(invocation ->
                new Request("tenant-1", "sess-1", invocation.getArgument(1),
                        2L, System.currentTimeMillis() + 5_000L, invocation.getArgument(2)));

        RecordingMetrics metrics = new RecordingMetrics();
        HolderWaits waits = new HolderWaits(placements, () -> requests);
        HarnessRequestChannel channel = new HarnessRequestChannel(
                "inst-1", "boot-1", placements, requests, waits, () -> {}, () -> null, ManagedTracer.NOOP, metrics);
        try {
            when(requests.find(anyString(), anyString())).thenReturn(new Outcome(
                    State.ANSWERED, true, new Reply(503, Map.of(), new byte[0]), 12L, 85L));
            HttpRequest statusReq = HttpRequest.newBuilder(URI.create("http://harness.local/session/sess-1/status"))
                    .timeout(Duration.ofSeconds(2)).GET().build();
            HttpResponse<String> errResp = channel.forSession("sess-1", () -> {
                try {
                    return channel.send(statusReq, HttpResponse.BodyHandlers.ofString());
                } catch (Exception error) {
                    throw new IllegalStateException(error);
                }
            });
            assertThat(errResp.statusCode()).isEqualTo(503);

            when(requests.find(anyString(), anyString())).thenReturn(new Outcome(
                    State.EXPIRED, false, null, 20L, null));
            assertThatThrownBy(() -> channel.send(statusReq, HttpResponse.BodyHandlers.ofString()))
                    .hasMessageContaining("Harness");

            when(requests.find(anyString(), anyString())).thenReturn(new Outcome(
                    State.EXPIRED, true, null, 15L, 200L));
            assertThatThrownBy(() -> channel.send(statusReq, HttpResponse.BodyHandlers.ofString()))
                    .isInstanceOf(HttpTimeoutException.class);
        } finally {
            channel.close();
            waits.close();
        }

        assertThat(metrics.queueWaits).extracting(ExchangeSample::route, ExchangeSample::outcome)
                .containsExactly(
                        org.assertj.core.groups.Tuple.tuple("/session/:id/status", "delivered"),
                        org.assertj.core.groups.Tuple.tuple("/session/:id/status", "holder_changed"),
                        org.assertj.core.groups.Tuple.tuple("/session/:id/status", "delivered"));
        assertThat(metrics.executions).extracting(ExchangeSample::route, ExchangeSample::outcome)
                .containsExactly(
                        org.assertj.core.groups.Tuple.tuple("/session/:id/status", "server_error"),
                        org.assertj.core.groups.Tuple.tuple("/session/:id/status", "expired"));
    }

    @Test
    @Timeout(15)
    void poolConnectorRecordsTurnClaimWaitWhenVirtualThreadTimesOutWaitingForClaim() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        properties.getSessionStore().setWorkspaceId("ws-1");
        properties.getSessionStore().setBindingKey("b".repeat(64));
        properties.getHarness().setEnabled(true);
        properties.getHarness().setToken("harness-token");
        properties.getHarness().setCapabilityDigest(DIGEST);

        HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
        HarnessRequestStore requests = mock(HarnessRequestStore.class);
        when(placements.holder("tenant-1", "sess-1")).thenReturn(new Holder(null, false, false));
        when(placements.recordDemand("tenant-1", "sess-1")).thenReturn(0L);

        RecordingMetrics metrics = new RecordingMetrics();
        HarnessPoolConnector connector = new HarnessPoolConnector(
                properties, placements, requests, () -> mock(QwenHostedHarnessConnector.class), null, false);
        connector.configureMetrics(metrics);

        try (var vthreads = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> attempt = vthreads.submit(() -> assertThatThrownBy(
                    () -> connector.createOrLoad("tenant-1", "sess-1", false))
                    .isInstanceOf(HarnessClaimWait.class));
            attempt.get(10, TimeUnit.SECONDS);
        } finally {
            connector.close();
        }

        assertThat(metrics.claimWaits).hasSize(1);
        assertThat(metrics.claimWaits.getFirst().outcome()).isEqualTo("timed_out");
        assertThat(metrics.claimWaits.getFirst().durationNanos()).isPositive();
    }

    private record ClaimSample(String outcome, long durationNanos) {
    }

    private record ExchangeSample(String route, String outcome, long durationNanos) {
    }

    private static final class RecordingMetrics implements ManagedMetrics {
        private final List<ClaimSample> claimWaits = new CopyOnWriteArrayList<>();
        private final List<ExchangeSample> queueWaits = new CopyOnWriteArrayList<>();
        private final List<ExchangeSample> executions = new CopyOnWriteArrayList<>();

        @Override
        public void recordTurnClaimWait(String outcome, long durationNanos) {
            claimWaits.add(new ClaimSample(outcome, durationNanos));
        }

        @Override
        public void recordHarnessExchangeQueueWait(String route, String outcome, long durationNanos) {
            queueWaits.add(new ExchangeSample(route, outcome, durationNanos));
        }

        @Override
        public void recordHarnessExchangeExecution(String route, String outcome, long durationNanos) {
            executions.add(new ExchangeSample(route, outcome, durationNanos));
        }
    }
}
