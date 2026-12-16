package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.PackagePreparationLinks;
import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.DemandMark;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// A request queued on another instance reaches a held poll only through this instance's tick, so the tick reads
// pending requests every time, and the costlier claim-demand and preparation reads far less often.
class HarnessWorkPollCadenceTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final List<String> FEATURES = List.of(
            "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
            "holder-channel/1", "event-ingest/1", "first-placement/1", PackagePreparationLinks.FEATURE);
    private static final JsonNode CAPABILITIES = new ObjectMapper().createObjectNode().put("v", 1);

    private final HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
    private final HarnessRequestStore requests = mock(HarnessRequestStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private HarnessWorkPoll work;

    @BeforeEach
    void setup() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        work = new HarnessWorkPoll(placements, requests, mock(HarnessBootLeaseStore.class), harness, properties);
        work.usePackagePreparationLinks(mock(ToolPublicationObjectStore.class));
        when(harness.acceptsPackagePreparation("pod-b", "boot-b")).thenReturn(true);
    }

    @AfterEach
    void stop() {
        work.shutdown();
    }

    @Test
    void aHeldPollReadsPendingRequestsEveryTickAndDemandAndPreparationsFarLessOften() throws Exception {
        var pendingReads = new AtomicInteger();
        var demandReads = new AtomicInteger();
        var preparationReads = new AtomicInteger();
        when(requests.findPendingBoots(Set.of("boot-b"), Set.of())).thenAnswer(call -> {
            pendingReads.incrementAndGet();
            return Set.of();
        });
        when(placements.unreservedDemand()).thenAnswer(call -> {
            demandReads.incrementAndGet();
            return new DemandMark(0, 0);
        });
        when(requests.hasPendingUnaddressed()).thenAnswer(call -> {
            preparationReads.incrementAndGet();
            return false;
        });
        var held = work.poll("test-token",
                new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, 0, 20_000, CAPABILITIES, 1));

        for (int waited = 0; pendingReads.get() < 50 && waited < 5_000; waited += 10) {
            Thread.sleep(10);
        }

        // A tick reads pending requests before either costlier read, so reading their counts first keeps the
        // comparison safe while ticks keep running.
        int demand = demandReads.get();
        int preparations = preparationReads.get();
        int pending = pendingReads.get();
        assertThat(pending).isGreaterThanOrEqualTo(50);
        assertThat(demand).isPositive().isLessThanOrEqualTo(pending / 10);
        assertThat(preparations).isPositive().isLessThanOrEqualTo(pending / 10);
        assertThat(held).isNotDone();
    }

    @Test
    void aCheckBlockedInTheStoreDoesNotHoldUpTheTick() throws Exception {
        when(harness.acceptsWorkPullReoffers("pod-b", "boot-b")).thenReturn(true);
        var release = new CountDownLatch(1);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenAnswer(call -> {
            if (!release.await(5, TimeUnit.SECONDS)) {
                throw new IllegalStateException("store release timed out");
            }
            return List.of();
        });
        work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, 1, 20_000, CAPABILITIES));

        try {
            verify(requests, timeout(2_000).atLeast(20)).findPendingBoots(Set.of("boot-b"), Set.of());
        } finally {
            release.countDown();
        }
    }
}
