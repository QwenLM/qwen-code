package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimingCollector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Verifies {@link HarnessRequestChannel} feeds real observed queue/execution durations
 * (both DB-clock outcomes and monotonic-clock fallbacks) into {@link TurnPhaseTimingCollector}.
 */
class HarnessRequestChannelPhaseTimingsTest {
    @Test
    void recordsDatabaseClockQueueWaitAndExecutionTimingsIntoActiveScope() throws Exception {
        HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
        HarnessRequestStore requests = mock(HarnessRequestStore.class);
        Placement placement = new Placement(
                "tenant-1", "sess-1", "ws-1", "inst-1", "boot-1", 3L, "ACTIVE");
        when(placements.holder("tenant-1", "sess-1"))
                .thenReturn(new Holder(placement, true, true));
        when(placements.placementOf("inst-1", "boot-1", "sess-1")).thenReturn(placement);
        when(requests.enqueue(any(), anyString(), any(), anyLong())).thenAnswer(invocation ->
                new Request("tenant-1", "sess-1", invocation.getArgument(1),
                        3L, System.currentTimeMillis() + 30_000L, invocation.getArgument(2)));
        when(requests.find(anyString(), anyString())).thenReturn(new Outcome(
                State.ANSWERED, true,
                new Reply(202, Map.of("content-type", "application/json"),
                        "{\"promptId\":\"p-1\"}".getBytes(StandardCharsets.UTF_8)),
                18L, 47L));

        HolderWaits waits = new HolderWaits(placements, () -> requests);
        HarnessRequestChannel channel = new HarnessRequestChannel(
                "inst-1", "boot-1", placements, requests, waits, () -> {}, () -> null, ManagedTracer.NOOP);
        try (TurnPhaseTimingCollector.Scope scope = TurnPhaseTimingCollector.open()) {
            HttpRequest request = HttpRequest.newBuilder(
                            URI.create("http://harness.local/session/sess-1/prompt"))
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
            assertThat(response.statusCode()).isEqualTo(202);
            TurnPhaseTimings snapshot = scope.snapshot();
            assertThat(snapshot.harnessQueueWaitMs()).isEqualTo(18L);
            assertThat(snapshot.harnessExecutionMs()).isEqualTo(47L);
            assertThat(snapshot.claimWaitMs()).isNull();
        } finally {
            channel.close();
        }
    }

    @Test
    void fallsBackToMonotonicClockWhenDatabaseTimingsAreAbsent() throws Exception {
        HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
        HarnessRequestStore requests = mock(HarnessRequestStore.class);
        Placement placement = new Placement(
                "tenant-1", "sess-1", "ws-1", "inst-1", "boot-1", 3L, "ACTIVE");
        when(placements.holder("tenant-1", "sess-1"))
                .thenReturn(new Holder(placement, true, true));
        when(placements.placementOf("inst-1", "boot-1", "sess-1")).thenReturn(placement);
        when(requests.enqueue(any(), anyString(), any(), anyLong())).thenAnswer(invocation -> {
            Exchange exchange = invocation.getArgument(2);
            return new Request("tenant-1", "sess-1", invocation.getArgument(1),
                    3L, System.currentTimeMillis() + 30_000L, exchange);
        });
        when(requests.find(anyString(), anyString())).thenReturn(new Outcome(
                State.ANSWERED, true,
                new Reply(200, Map.of("content-type", "application/json"),
                        "{}".getBytes(StandardCharsets.UTF_8))));

        HolderWaits waits = new HolderWaits(placements, () -> requests);
        HarnessRequestChannel channel = new HarnessRequestChannel(
                "inst-1", "boot-1", placements, requests, waits, () -> {}, () -> null, ManagedTracer.NOOP);
        try (TurnPhaseTimingCollector.Scope scope = TurnPhaseTimingCollector.open()) {
            HttpRequest request = HttpRequest.newBuilder(
                            URI.create("http://harness.local/session/sess-1/prompt"))
                    .timeout(Duration.ofSeconds(5))
                    .POST(HttpRequest.BodyPublishers.ofString("{}"))
                    .build();
            HttpResponse<String> response = channel.forSession("sess-1", () -> {
                try {
                    return channel.send(request, HttpResponse.BodyHandlers.ofString());
                } catch (Exception error) {
                    throw new IllegalStateException(error);
                }
            });
            assertThat(response.statusCode()).isEqualTo(200);
            TurnPhaseTimings snapshot = scope.snapshot();
            assertThat(snapshot.harnessQueueWaitMs()).isNull();
            assertThat(snapshot.harnessExecutionMs()).isNotNull().isGreaterThanOrEqualTo(0L);
        } finally {
            channel.close();
        }
    }
}
