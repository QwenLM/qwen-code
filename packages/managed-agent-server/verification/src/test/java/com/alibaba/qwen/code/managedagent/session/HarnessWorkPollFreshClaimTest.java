package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Claim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.after;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// A held poll may belong to a process that crashed after polling. Only a poll's first check, or a check
// within 2 s of its arrival, reserves claims; an older poll hands the claim back to its process.
class HarnessWorkPollFreshClaimTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final List<String> FEATURES = List.of(
            "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
            "holder-channel/1", "event-ingest/1", "first-placement/1");
    private static final JsonNode CAPABILITIES = new ObjectMapper().createObjectNode().put("v", 1);
    private static final long OLD = TimeUnit.SECONDS.toNanos(3);

    private final HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
    private final HarnessRequestStore requests = mock(HarnessRequestStore.class);
    private final HarnessBootLeaseStore boots = mock(HarnessBootLeaseStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final AtomicLong clock = new AtomicLong();
    private final Placement released = new Placement("t", "released", "ws", "pod-a", "boot-a", 2, "RELEASED");
    private HarnessWorkPoll work;
    private Runnable demand;

    @BeforeEach
    void setup() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        work = new HarnessWorkPoll(placements, requests, boots, harness, properties, clock::get);
        var listener = ArgumentCaptor.forClass(Runnable.class);
        verify(harness).onClaimDemand(listener.capture());
        demand = listener.getValue();
        when(harness.acceptsWorkPullClaims("pod-b", "boot-b")).thenReturn(true);
        when(harness.acceptsWorkPullReoffers("pod-b", "boot-b")).thenReturn(true);
        when(harness.servesClaim(any(), any())).thenReturn(true);
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.claim("t", "released", released, "pod-b", "boot-b")).thenReturn(
                new Claim(new Placement("t", "released", "ws", "pod-b", "boot-b", 3, "ACTIVE"), 99, true));
    }

    @AfterEach
    void stop() {
        work.shutdown();
    }

    @Test
    void anOlderPollHandsTheClaimBackAndTheProcessesNextPollClaims() throws Exception {
        when(placements.findClaimCandidates(100)).thenReturn(List.of())
                .thenReturn(List.of(new Candidate(released, true)));
        var held = work.poll("test-token", poll(1));
        verify(placements, timeout(1_000)).findClaimCandidates(100);

        clock.addAndGet(OLD);
        demand.run();

        assertThat(held.get(1, TimeUnit.SECONDS).claims()).isEmpty();
        verify(placements, never()).claim(any(), any(), any(), any(), any());
        verify(harness, never()).claimLoad(any(), any(), any());

        var next = work.poll("test-token", poll(1)).get(1, TimeUnit.SECONDS);
        assertThat(next.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("released");
    }

    @Test
    void aPollsFirstCheckClaimsWhateverItsAge() throws Exception {
        // Every read after the poll's arrival is 3 s later, as when the worker threads are backed up.
        work.shutdown();
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        work = new HarnessWorkPoll(placements, requests, boots, harness, properties, () -> clock.getAndAdd(OLD));
        when(placements.findClaimCandidates(100)).thenReturn(List.of(new Candidate(released, true)));

        var reply = work.poll("test-token", poll(1)).get(1, TimeUnit.SECONDS);

        assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("released");
    }

    @Test
    void anOlderPollKeepsWaitingWhenItServesNoCandidate() throws Exception {
        when(harness.servesClaim(any(), any())).thenReturn(false);
        when(placements.findClaimCandidates(100)).thenReturn(List.of())
                .thenReturn(List.of(new Candidate(released, true)));
        var held = work.poll("test-token", poll(1));
        verify(placements, timeout(1_000)).findClaimCandidates(100);

        clock.addAndGet(OLD);
        demand.run();

        verify(harness, timeout(1_000)).servesClaim(any(), any());
        verify(placements, after(300).never()).claim(any(), any(), any(), any(), any());
        assertThat(held).isNotDone();
    }

    @Test
    void anOlderPollStillReceivesItsReoffer() throws Exception {
        var reserved = new Claim(new Placement("t", "held", "ws", "pod-b", "boot-b", 4, "ACTIVE"), 99, true);
        when(placements.findClaimCandidates(100)).thenReturn(List.of());
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of())
                .thenReturn(List.of(reserved));
        // A second slot takes the check past the re-offer to the (empty) candidates.
        var held = work.poll("test-token", poll(2));
        verify(placements, timeout(1_000)).findReservedClaims("pod-b", "boot-b", 100);

        clock.addAndGet(OLD);
        demand.run();

        assertThat(held.get(1, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("held");
    }

    @Test
    void waitingTenantsTakeTurnsEvenWhenSlotsFreeOneAtATime() throws Exception {
        var waiting = new ArrayList<>(List.of(unplaced("busy", "a1"), unplaced("busy", "a2"), unplaced("busy", "a3"),
                unplaced("small", "b1")));
        when(placements.findClaimCandidates(100)).thenAnswer(call -> List.copyOf(waiting));
        when(placements.claim(any(), any(), any(), any(), any())).thenAnswer(call -> {
            waiting.removeIf(candidate -> candidate.placement().sessionId().equals(call.getArgument(1)));
            return new Claim(new Placement(call.getArgument(0), call.getArgument(1), "ws", "pod-b", "boot-b", 1,
                    "ACTIVE"), 99, false);
        });

        assertThat(claimed(1)).containsExactly("a1");
        assertThat(claimed(1)).containsExactly("b1");
        // A lone tenant takes every slot, and one that starts waiting again joins behind it.
        assertThat(claimed(1)).containsExactly("a2");
        waiting.add(unplaced("small", "b2"));
        assertThat(claimed(2)).containsExactly("a3", "b2");
    }

    @Test
    void aRefusedClaimKeepsTheTenantsTurn() throws Exception {
        when(placements.findClaimCandidates(100)).thenReturn(List.of(unplaced("busy", "a1"), unplaced("busy", "a2"),
                unplaced("small", "b1")));
        when(placements.claim(any(), any(), any(), any(), any())).thenAnswer(call -> {
            if ("a1".equals(call.getArgument(1))) {
                throw new ManagedAgentException(409, "harness_owner_still_live", "live");
            }
            return new Claim(new Placement(call.getArgument(0), call.getArgument(1), "ws", "pod-b", "boot-b", 1,
                    "ACTIVE"), 99, false);
        });

        assertThat(claimed(1)).containsExactly("a2");
    }

    @Test
    void demandDroppedInsteadOfClaimedLeavesTheSlotToTheNextCandidate() throws Exception {
        when(placements.findClaimCandidates(100)).thenReturn(List.of(unplaced("t", "left"), unplaced("t", "next")));
        when(placements.claim(eq("t"), eq("next"), any(), any(), any())).thenReturn(
                new Claim(new Placement("t", "next", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false));

        assertThat(claimed(1)).containsExactly("next");
        verify(placements).claim(eq("t"), eq("left"), any(), any(), any());
    }

    private List<String> claimed(int freeSlots) throws Exception {
        return work.poll("test-token", poll(freeSlots)).get(1, TimeUnit.SECONDS).claims().stream()
                .map(HarnessWorkPoll.ClaimOffer::sessionId).toList();
    }

    private static Candidate unplaced(String tenant, String session) {
        return new Candidate(new Placement(tenant, session, "ws", null, null, 0, "UNASSIGNED"), false);
    }

    private static HarnessWorkPoll.Poll poll(int freeSlots) {
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, freeSlots, 20_000, CAPABILITIES);
    }
}
