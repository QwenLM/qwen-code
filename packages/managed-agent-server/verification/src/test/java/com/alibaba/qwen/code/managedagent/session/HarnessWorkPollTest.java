package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapabilities;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Claim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class HarnessWorkPollTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final String HOLDER_BOOT = "11111111-1111-4111-8111-111111111111";
    private static final String OTHER_BOOT = "55555555-5555-4555-8555-555555555555";
    private static final List<String> FEATURES =
            List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1");
    private final HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final HarnessRequestStore requests = mock(HarnessRequestStore.class);
    private final ManagedAgentProperties properties = new ManagedAgentProperties();
    private HarnessWorkPoll work;
    private Runnable demand;

    @BeforeEach
    void setup() {
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        work = new HarnessWorkPoll(placements, harness, properties, requests, true, true);
        when(requests.deliver(anyString(), anyString())).thenReturn(List.of());
        var listener = ArgumentCaptor.forClass(Runnable.class);
        verify(harness).onClaimDemand(listener.capture());
        demand = listener.getValue();
        when(harness.acceptsWorkPullClaims("pod-b", "boot-b")).thenReturn(true);
        when(harness.acceptsWorkPullReoffers("pod-b", "boot-b")).thenReturn(true);
    }

    @AfterEach
    void stop() {
        work.shutdown();
    }

    @Test
    void refusesAPollerOutsideTheHarnessContract() {
        for (Runnable refused : List.<Runnable>of(
                () -> work.poll("wrong-token", poll(1, 0)),
                () -> work.poll(null, poll(1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b",
                        "sha256:" + "b".repeat(64), FEATURES, 1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST,
                        List.of("harness-pool-owner/1", "harness-instance-lifecycle/1"), 1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod b", "boot-b", DIGEST, FEATURES, 1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", null, DIGEST, FEATURES, 1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, 101, 0)))) {
            assertThatThrownBy(refused::run).isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("harness_work_poller_refused");
        }
        verifyNoInteractions(placements);
    }

    @Test
    void reoffersLiveClaimsThenClaimsOldestDemandWithinFreeSlots() throws Exception {
        var held = claim("held", 4);
        var live = candidate("live", 2);
        var released = candidate("released", 5);
        var taken = claim("released", 6);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(placements.findClaimCandidates(100)).thenReturn(List.of(live, released));
        when(placements.claim("t", "live", live, "pod-b", "boot-b"))
                .thenThrow(new ManagedAgentException(409, "harness_owner_still_live", "live"));
        when(placements.claim("t", "released", released, "pod-b", "boot-b")).thenReturn(taken);
        when(harness.claimLoad(eq("t"), anyString(), any()))
                .thenAnswer(call -> Map.of("sessionId", call.getArgument(1)));

        var reply = work.poll("test-token", poll(3, 20_000)).get(5, TimeUnit.SECONDS);

        assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId)
                .containsExactly("held", "released");
        var offer = reply.claims().get(1);
        assertThat(offer.placementEpoch()).isEqualTo(6);
        assertThat(offer.reservedUntil()).isEqualTo(99);
        assertThat(offer.load()).containsEntry("sessionId", "released");
        assertThat(offer.pullHeld()).isFalse();
        assertThat(new ObjectMapper().writeValueAsString(offer)).contains("\"pullHeld\":false");
    }

    @Test
    void aNonMemberClaimsNothing() throws Exception {
        when(harness.acceptsWorkPullClaims("pod-b", "boot-b")).thenReturn(false);
        when(harness.acceptsWorkPullReoffers("pod-b", "boot-b")).thenReturn(false);
        assertThat(work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS).claims()).isEmpty();
        verifyNoInteractions(placements);
    }

    @Test
    void aZeroSlotOrDrainingPollerStillReceivesItsHeldClaim() throws Exception {
        var held = claim("held", 4);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(harness.claimLoad("t", "held", held.placement())).thenReturn(Map.of("sessionId", "held"));

        assertThat(work.poll("test-token", poll(0, 0)).get(5, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("held");

        when(harness.acceptsWorkPullClaims("pod-b", "boot-b")).thenReturn(false);
        assertThat(work.poll("test-token", poll(0, 0)).get(5, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("held");
        verify(placements, never()).findClaimCandidates(anyInt());
    }

    @Test
    void aHeldClaimWhoseLoadFailsDoesNotConsumeANewClaimSlot() throws Exception {
        var held = claim("held", 4);
        var live = candidate("live", 2);
        var released = candidate("released", 5);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(placements.findClaimCandidates(100)).thenReturn(List.of(live, released));
        when(placements.claim("t", "live", live, "pod-b", "boot-b")).thenReturn(claim("live", 3));
        when(placements.claim("t", "released", released, "pod-b", "boot-b")).thenReturn(claim("released", 6));
        when(harness.claimLoad(eq("t"), anyString(), any())).thenAnswer(call -> {
            if (call.getArgument(1).equals("held")) {
                throw new IllegalStateException("not loadable");
            }
            return Map.of("sessionId", call.getArgument(1));
        });

        var reply = work.poll("test-token", poll(2, 0)).get(5, TimeUnit.SECONDS);

        assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId)
                .containsExactly("live", "released");
    }

    @Test
    void demandOnThisInstanceWakesAWaitingPoll() throws Exception {
        var woken = candidate("woken", 2);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of()).thenReturn(List.of(woken));
        when(placements.claim("t", "woken", woken, "pod-b", "boot-b")).thenReturn(claim("woken", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());

        var pending = work.poll("test-token", poll(1, 20_000));
        verify(placements, timeout(1_000)).findClaimCandidates(100);
        demand.run();

        assertThat(pending.get(400, TimeUnit.MILLISECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("woken");
    }

    @Test
    void aSessionWhoseLoadCannotBeBuiltIsNeverClaimed() throws Exception {
        var released = candidate("released", 2);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of(released));
        when(harness.claimLoad(any(), any(), any())).thenThrow(new IllegalStateException("not loadable"));

        assertThat(work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS).claims()).isEmpty();
        verify(harness).claimLoad("t", "released",
                new Placement("t", "released", "ws", "pod-b", "boot-b", 3, "ACTIVE"));
        verify(placements, never()).claim(any(), any(), any(), any(), any());
    }

    @Test
    void anUnloadableCandidateDoesNotConsumeTheCandidateBatch() throws Exception {
        var unloadable = candidate("unloadable", 2);
        var claimable = candidate("claimable", 5);
        var unneeded = candidate("unneeded", 8);
        when(placements.findClaimCandidates(100)).thenReturn(List.of(unloadable, claimable, unneeded));
        when(placements.claim("t", "claimable", claimable, "pod-b", "boot-b")).thenReturn(claim("claimable", 6));
        when(harness.claimLoad(eq("t"), anyString(), any())).thenAnswer(call -> {
            if (call.getArgument(1).equals("unloadable")) {
                throw new IllegalStateException("not loadable");
            }
            return Map.of("sessionId", call.getArgument(1));
        });

        var reply = work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS);

        assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("claimable");
        verify(harness, never()).claimLoad(eq("t"), eq("unneeded"), any());
    }

    @Test
    void aBlockedClaimDoesNotDelayAnUnrelatedWaiterPastItsDeadline() throws Exception {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        var blocked = candidate("blocked", 2);
        var queries = new AtomicInteger();
        var claimEntered = new CountDownLatch(1);
        var releaseClaim = new CountDownLatch(1);
        when(placements.findClaimCandidates(100))
                .thenAnswer(call -> queries.getAndIncrement() == 0 ? List.of(blocked) : List.of());
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        when(placements.claim("t", "blocked", blocked, "pod-b", "boot-b")).thenAnswer(call -> {
            claimEntered.countDown();
            if (!releaseClaim.await(2, TimeUnit.SECONDS)) {
                throw new IllegalStateException("claim release timed out");
            }
            return claim("blocked", 3);
        });
        var first = work.poll("test-token", poll(1, 20_000));
        assertThat(claimEntered.await(1, TimeUnit.SECONDS)).isTrue();

        var second = work.poll("test-token", new HarnessWorkPoll.Poll(
                "pod-c", "boot-c", DIGEST, FEATURES, 1, 100));
        HarnessWorkPoll.Reply secondReply;
        try {
            secondReply = second.get(1, TimeUnit.SECONDS);
        } finally {
            releaseClaim.countDown();
        }
        first.get(1, TimeUnit.SECONDS);

        assertThat(secondReply.claims()).isEmpty();
    }

    @Test
    void aSaturatedAttemptPoolDoesNotDelayAnUnrelatedWaiterDeadline() throws Exception {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        var queries = new AtomicInteger();
        var claimsEntered = new CountDownLatch(4);
        var releaseClaims = new CountDownLatch(1);
        when(placements.findClaimCandidates(100))
                .thenAnswer(call -> List.of(candidate("blocked-" + queries.incrementAndGet(), 2)));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        when(placements.claim(eq("t"), anyString(), any(), anyString(), anyString())).thenAnswer(call -> {
            claimsEntered.countDown();
            if (!releaseClaims.await(2, TimeUnit.SECONDS)) {
                throw new IllegalStateException("claim release timed out");
            }
            return new Claim(new Placement("t", call.getArgument(1), "ws", call.getArgument(3), call.getArgument(4),
                    3, "ACTIVE"), 99);
        });
        List<CompletableFuture<HarnessWorkPoll.Reply>> blockedPolls = new ArrayList<>();
        for (int process = 0; process < 5; process++) {
            blockedPolls.add(work.poll("test-token", new HarnessWorkPoll.Poll(
                    "pod-" + process, "boot-" + process, DIGEST, FEATURES, 1, 20_000)));
        }
        assertThat(claimsEntered.await(1, TimeUnit.SECONDS)).isTrue();

        var sixth = work.poll("test-token", new HarnessWorkPoll.Poll(
                "pod-c", "boot-c", DIGEST, FEATURES, 1, 100));
        try {
            assertThat(sixth.get(500, TimeUnit.MILLISECONDS).claims()).isEmpty();
        } finally {
            releaseClaims.countDown();
        }
        for (var pending : blockedPolls) {
            assertThat(pending.get(2, TimeUnit.SECONDS).claims()).hasSize(1);
        }
    }

    @Test
    void anExpiredReplacementDoesNotWaitForTheInFlightAttempt() throws Exception {
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        var blocked = candidate("blocked", 2);
        var queries = new AtomicInteger();
        var claimEntered = new CountDownLatch(1);
        var releaseClaim = new CountDownLatch(1);
        when(placements.findClaimCandidates(100))
                .thenAnswer(call -> queries.getAndIncrement() == 0 ? List.of(blocked) : List.of());
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        when(placements.claim("t", "blocked", blocked, "pod-b", "boot-b")).thenAnswer(call -> {
            claimEntered.countDown();
            if (!releaseClaim.await(2, TimeUnit.SECONDS)) {
                throw new IllegalStateException("claim release timed out");
            }
            return claim("blocked", 3);
        });
        var older = work.poll("test-token", poll(1, 20_000));
        assertThat(claimEntered.await(1, TimeUnit.SECONDS)).isTrue();

        var newer = work.poll("test-token", poll(1, 100));
        try {
            assertThat(older.get(100, TimeUnit.MILLISECONDS).claims()).isEmpty();
            assertThat(newer.get(200, TimeUnit.MILLISECONDS).claims()).isEmpty();
        } finally {
            releaseClaim.countDown();
        }
    }

    @Test
    void aWakeRacingAPeriodicAttemptDoesNotRunConcurrentOffers() throws Exception {
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        var woken = candidate("woken", 2);
        var queries = new AtomicInteger();
        var periodicEntered = new CountDownLatch(1);
        var releasePeriodic = new CountDownLatch(1);
        var wakeQuery = new CountDownLatch(1);
        when(placements.findClaimCandidates(100)).thenAnswer(call -> {
            int query = queries.incrementAndGet();
            if (query == 2) {
                periodicEntered.countDown();
                if (!releasePeriodic.await(2, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("periodic attempt release timed out");
                }
            } else if (query == 3) {
                wakeQuery.countDown();
            }
            return query == 1 ? List.of() : List.of(woken);
        });
        when(placements.claim("t", "woken", woken, "pod-b", "boot-b")).thenReturn(claim("woken", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        var pending = work.poll("test-token", poll(1, 20_000));
        assertThat(periodicEntered.await(2, TimeUnit.SECONDS)).isTrue();

        demand.run();
        try {
            assertThat(wakeQuery.await(200, TimeUnit.MILLISECONDS))
                    .as("the wake waits for the periodic process attempt").isFalse();
        } finally {
            releasePeriodic.countDown();
        }

        assertThat(pending.get(2, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("woken");
        assertThat(queries).hasValue(2);
    }

    @Test
    void supersessionMidOfferKeepsOneClaimAndReoffersTheCommittedReservation() throws Exception {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        var taken = candidate("taken", 2);
        var held = claim("taken", 3);
        var committed = new AtomicBoolean();
        var claimEntered = new CountDownLatch(1);
        var releaseClaim = new CountDownLatch(1);
        var secondCandidateQuery = new CountDownLatch(1);
        var candidateQueries = new AtomicInteger();
        when(placements.findReservedClaims(anyString(), anyString(), anyInt()))
                .thenAnswer(call -> committed.get() ? List.of(held) : List.of());
        when(placements.findClaimCandidates(100)).thenAnswer(call -> {
            if (candidateQueries.incrementAndGet() == 2) {
                secondCandidateQuery.countDown();
            }
            return committed.get() ? List.of() : List.of(taken);
        });
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        when(placements.claim("t", "taken", taken, "pod-b", "boot-b")).thenAnswer(call -> {
            claimEntered.countDown();
            if (!releaseClaim.await(2, TimeUnit.SECONDS)) {
                throw new IllegalStateException("claim release timed out");
            }
            committed.set(true);
            return held;
        });
        var older = work.poll("test-token", poll(1, 20_000));
        assertThat(claimEntered.await(1, TimeUnit.SECONDS)).isTrue();

        var newer = work.poll("test-token", poll(1, 20_000));
        try {
            assertThat(older.get(1, TimeUnit.SECONDS).claims()).isEmpty();
            assertThat(secondCandidateQuery.await(200, TimeUnit.MILLISECONDS))
                    .as("the replacement waits for the superseded process attempt").isFalse();
        } finally {
            releaseClaim.countDown();
        }

        assertThat(newer.get(2, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("taken");
        assertThat(candidateQueries).hasValue(1);
        verify(placements).claim("t", "taken", taken, "pod-b", "boot-b");
    }

    @Test
    void aNewerPollFromTheSameProcessSupersedesTheOlderOne() throws Exception {
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(anyInt())).thenReturn(List.of());
        var older = work.poll("test-token", poll(1, 20_000));
        var newer = work.poll("test-token", poll(1, 20_000));

        assertThat(older.get(1, TimeUnit.SECONDS).claims()).isEmpty();
        assertThat(newer).isNotDone();
    }

    @Test
    void concurrentPollsKeepOneWaiterPerProcess() throws Exception {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(anyInt())).thenReturn(List.of());
        var requests = Executors.newFixedThreadPool(2);
        try {
            for (int round = 0; round < 2_000; round++) {
                var start = new CountDownLatch(1);
                var poll = new HarnessWorkPoll.Poll("pod-b", "boot-" + round, DIGEST, FEATURES, 1, 20_000);
                var first = requests.submit(() -> {
                    start.await();
                    return work.poll("test-token", poll);
                });
                var second = requests.submit(() -> {
                    start.await();
                    return work.poll("test-token", poll);
                });
                start.countDown();
                var firstReply = first.get(5, TimeUnit.SECONDS);
                var secondReply = second.get(5, TimeUnit.SECONDS);
                assertThat(firstReply.isDone() ^ secondReply.isDone()).as("round %s", round).isTrue();
                var superseded = firstReply.isDone() ? firstReply : secondReply;
                assertThat(superseded.get(1, TimeUnit.SECONDS).claims()).isEmpty();
            }
        } finally {
            requests.shutdownNow();
        }
    }

    @Test
    void pollsFromDifferentProcessesStayIndependent() {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(anyInt())).thenReturn(List.of());
        var first = work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-a", DIGEST, FEATURES, 1, 20_000));
        var second = work.poll("test-token", poll(1, 20_000));

        assertThat(first).isNotDone();
        assertThat(second).isNotDone();
    }

    @Test
    void fullCapabilitiesMustMatchThePollAndConfiguredContract() throws Exception {
        var valid = holderPoll(List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                "holder-channel/1", "event-ingest/1"), 1);
        var contract = capabilities(valid);
        String otherDigest = "sha256:" + "b".repeat(64);
        List<HarnessWorkPoll.Poll> refused = List.of(
                withCapabilities(valid, null),
                withCapabilities(valid, capabilities(otherDigest, valid.instanceId(), valid.bootId(),
                        valid.features())),
                withCapabilities(valid, capabilities(DIGEST, "other", valid.bootId(), valid.features())),
                withCapabilities(valid, capabilities(DIGEST, valid.instanceId(), OTHER_BOOT, valid.features())),
                withCapabilities(valid, capabilities(DIGEST, valid.instanceId(), valid.bootId(),
                        List.of("work-pull/1"))),
                withCapabilities(valid, new HarnessWorkPoll.HostedCapabilities(
                        new HarnessWorkPoll.ProtocolVersions(2, List.of(1, 2)), contract.bootId(),
                        contract.instanceId(), contract.capabilityDigest(), contract.lifecycleProtocolVersion(),
                        contract.features(), contract.titleProtocolVersion(), contract.lifecycleV2Profiles())),
                withCapabilities(valid, new HarnessWorkPoll.HostedCapabilities(
                        new HarnessWorkPoll.ProtocolVersions(1, List.of(2)), contract.bootId(),
                        contract.instanceId(), contract.capabilityDigest(), contract.lifecycleProtocolVersion(),
                        contract.features(), contract.titleProtocolVersion(), contract.lifecycleV2Profiles())));
        for (var poll : refused) {
            assertThatThrownBy(() -> work.poll("test-token", poll)).isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("harness_work_poller_refused");
        }

        var reordered = new HarnessWorkPoll.Poll(valid.instanceId(), valid.bootId(), DIGEST,
                valid.features().reversed(), 0, 0, contract);
        assertThat(work.poll("test-token", reordered).get(1, TimeUnit.SECONDS).claims()).isEmpty();
    }

    @Test
    void directCapabilitiesObjectDeserializesFromTheWire() throws Exception {
        var original = holderPoll(List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                "holder-channel/1", "event-ingest/1"), 0);
        var mapper = new ObjectMapper();
        var wire = mapper.valueToTree(original);
        assertThat(wire.at("/capabilities/protocolVersions/current").intValue()).isEqualTo(1);
        assertThat(mapper.treeToValue(wire, HarnessWorkPoll.Poll.class)).isEqualTo(original);
    }

    @Test
    void validatedNonMemberHolderClaimsUseTheLocalContractWithoutSynchronousNegotiation() throws Exception {
        var poll = holderPoll(List.of("event-ingest/1", "holder-channel/1", "harness-instance-lifecycle/1",
                "harness-pool-owner/1", "work-pull/1"), 1);
        var candidate = candidate("held", 2);
        var claimed = new Claim(new Placement("t", "held", "ws", "holder", HOLDER_BOOT, 3, "ACTIVE", true), 99);
        when(placements.findReservedClaims("holder", HOLDER_BOOT, 100)).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of(candidate));
        when(placements.claim("t", "held", candidate, "holder", HOLDER_BOOT, true)).thenReturn(claimed);
        when(harness.claimLoad(eq("t"), eq("held"), any(), any(HarnessCapabilities.class)))
                .thenReturn(Map.of("sessionId", "held"));

        var reply = work.poll("test-token", poll).get(1, TimeUnit.SECONDS);

        assertThat(reply.claims()).singleElement().satisfies(offer -> {
            assertThat(offer.pullHeld()).isTrue();
            assertThat(offer.load()).containsEntry("sessionId", "held");
        });
        verify(harness, never()).acceptsWorkPullClaims(anyString(), anyString());
        verify(harness).claimLoad("t", "held", claimed.placement(), pollCapabilities(poll));
    }

    @Test
    void validatedNonMemberHolderWithoutEventIngestCannotClaim() throws Exception {
        var poll = holderPoll(List.of("holder-channel/1", "harness-instance-lifecycle/1",
                "harness-pool-owner/1", "work-pull/1"), 1);

        assertThat(work.poll("test-token", poll).get(1, TimeUnit.SECONDS).claims()).isEmpty();
        verify(placements, never()).findClaimCandidates(anyInt());
        verify(harness, never()).claimLoad(anyString(), anyString(), any(), any(HarnessCapabilities.class));
    }

    @Test
    void ingestDisabledKeepsValidatedPollersOnMemberClaims() throws Exception {
        work.shutdown();
        work = new HarnessWorkPoll(placements, harness, properties, requests, true, false);
        var poll = holderPoll(List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                "holder-channel/1", "event-ingest/1"), 1);
        assertThat(work.poll("test-token", poll).get(1, TimeUnit.SECONDS).claims()).isEmpty();

        var candidate = candidate("push", 2);
        var claimed = new Claim(new Placement("t", "push", "ws", "holder", HOLDER_BOOT, 3, "ACTIVE"), 99);
        when(harness.acceptsWorkPullClaims("holder", HOLDER_BOOT)).thenReturn(true);
        when(placements.findClaimCandidates(100)).thenReturn(List.of(candidate));
        when(placements.claim("t", "push", candidate, "holder", HOLDER_BOOT)).thenReturn(claimed);
        when(harness.claimLoad(eq("t"), eq("push"), any(), any(HarnessCapabilities.class)))
                .thenReturn(Map.of("sessionId", "push"));

        assertThat(work.poll("test-token", poll).get(1, TimeUnit.SECONDS).claims())
                .singleElement().extracting(HarnessWorkPoll.ClaimOffer::pullHeld).isEqualTo(false);
    }

    @Test
    void holderReofferReadsTheStoredMarkerInsteadOfCurrentEligibility() throws Exception {
        var poll = holderPoll(List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                "holder-channel/1"), 0);
        var held = new Claim(new Placement("t", "held", "ws", "holder", HOLDER_BOOT, 4, "ACTIVE", true), 99);
        when(placements.findReservedClaims("holder", HOLDER_BOOT, 100)).thenReturn(List.of(held));
        when(harness.claimLoad(eq("t"), eq("held"), any(), any(HarnessCapabilities.class)))
                .thenReturn(Map.of("sessionId", "held"));

        var reply = work.poll("test-token", poll).get(1, TimeUnit.SECONDS);

        assertThat(reply.claims()).singleElement().extracting(HarnessWorkPoll.ClaimOffer::pullHeld).isEqualTo(true);
        verify(placements, never()).findClaimCandidates(anyInt());
    }

    @Test
    void requestDeliveryDoesNotConsumeAFreeClaimSlot() throws Exception {
        var poll = holderPoll(List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                "holder-channel/1", "event-ingest/1"), 0);
        when(requests.deliver("holder", HOLDER_BOOT)).thenReturn(List.of(deliveredRequest()));

        var reply = work.poll("test-token", poll).get(1, TimeUnit.SECONDS);

        assertThat(reply.claims()).isEmpty();
        assertThat(reply.requests()).singleElement().satisfies(offer -> {
            assertThat(offer.requestId()).isEqualTo("request");
            assertThat(offer.body()).isEqualTo("e30=");
        });
        verify(placements, never()).findClaimCandidates(anyInt());
    }

    @Test
    void disablingPullPreservesDeliveryOnlyForExistingHolders() throws Exception {
        work.shutdown();
        work = new HarnessWorkPoll(placements, harness, properties, requests, false, false);
        var poll = holderPoll(List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                "holder-channel/1", "event-ingest/1"), 1);
        assertThatThrownBy(() -> work.poll("test-token", poll)).isInstanceOf(ManagedAgentException.class)
                .extracting("status").isEqualTo(404);
        assertThatThrownBy(() -> work.poll("test-token", poll(1, 0))).isInstanceOf(ManagedAgentException.class)
                .extracting("status").isEqualTo(404);
        verifyNoInteractions(requests);

        when(placements.hasPullHeldPlacement("holder", HOLDER_BOOT)).thenReturn(true);
        when(requests.deliver("holder", HOLDER_BOOT)).thenReturn(List.of(deliveredRequest()));
        var reply = work.poll("test-token", poll).get(1, TimeUnit.SECONDS);
        assertThat(reply.claims()).isEmpty();
        assertThat(reply.requests()).extracting(HarnessWorkPoll.RequestOffer::requestId).containsExactly("request");
        verify(placements, never()).findReservedClaims(anyString(), anyString(), anyInt());
        verify(placements, never()).findClaimCandidates(anyInt());
    }

    @Test
    void claimLookupFailureDoesNotDropCommittedDeliveries() throws Exception {
        var poll = holderPoll(List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                "holder-channel/1", "event-ingest/1"), 1);
        when(requests.deliver("holder", HOLDER_BOOT)).thenReturn(List.of(deliveredRequest()));
        when(placements.findReservedClaims("holder", HOLDER_BOOT, 100)).thenThrow(new IllegalStateException("test"));

        assertThat(work.poll("test-token", poll).get(1, TimeUnit.SECONDS).requests())
                .extracting(HarnessWorkPoll.RequestOffer::requestId).containsExactly("request");
    }

    private static HarnessRequestStore.Request deliveredRequest() {
        return new HarnessRequestStore.Request(1, "request", "t", "held", 4, HOLDER_BOOT,
                "POST", "/session/held/status", Map.of("content-type", "application/json"),
                new byte[] {'{', '}'}, 100, HarnessRequestStore.DELIVERED, null, null, null, 1L, null, 1L, 1L);
    }

    private static HarnessWorkPoll.Poll poll(int freeSlots, long waitMillis) {
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, freeSlots, waitMillis);
    }

    private static HarnessWorkPoll.Poll holderPoll(List<String> features, int freeSlots) {
        return new HarnessWorkPoll.Poll("holder", HOLDER_BOOT, DIGEST, features, freeSlots, 0,
                capabilities("holder", HOLDER_BOOT, features));
    }

    private static HarnessWorkPoll.HostedCapabilities capabilities(HarnessWorkPoll.Poll poll) {
        return capabilities(poll.instanceId(), poll.bootId(), poll.features());
    }

    private static HarnessWorkPoll.HostedCapabilities capabilities(String instance, String boot,
            List<String> features) {
        return capabilities(DIGEST, instance, boot, features);
    }

    private static HarnessWorkPoll.HostedCapabilities capabilities(String digest,
            String instance, String boot, List<String> features) {
        return new HarnessWorkPoll.HostedCapabilities(new HarnessWorkPoll.ProtocolVersions(1, List.of(1)),
                boot, instance, digest, 0, features, 0, List.of());
    }

    private static HarnessWorkPoll.Poll withCapabilities(HarnessWorkPoll.Poll poll,
            HarnessWorkPoll.HostedCapabilities capabilities) {
        return new HarnessWorkPoll.Poll(poll.instanceId(), poll.bootId(), poll.capabilityDigest(), poll.features(),
                poll.freeSlots(), poll.waitMillis(), capabilities);
    }

    private static HarnessCapabilities pollCapabilities(HarnessWorkPoll.Poll poll) {
        var capabilities = poll.capabilities();
        return new HarnessCapabilities(1, List.of(1), capabilities.bootId(), capabilities.instanceId(),
                capabilities.capabilityDigest(), capabilities.lifecycleProtocolVersion(), capabilities.features(),
                capabilities.titleProtocolVersion(), capabilities.lifecycleV2Profiles());
    }

    private static Placement candidate(String session, long epoch) {
        return new Placement("t", session, "ws", "pod-a", "boot-a", epoch, "RELEASED");
    }

    private static Claim claim(String session, long epoch) {
        return new Claim(new Placement("t", session, "ws", "pod-b", "boot-b", epoch, "ACTIVE"), 99);
    }
}
