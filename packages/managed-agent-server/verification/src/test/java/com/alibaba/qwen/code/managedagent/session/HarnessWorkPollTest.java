package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.PackagePreparationLinks;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Claim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.DemandMark;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.LifecycleClaim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class HarnessWorkPollTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final List<String> FEATURES =
            List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1");
    private final HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
    private final HarnessRequestStore requests = mock(HarnessRequestStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private HarnessWorkPoll work;
    private Runnable demand;

    @BeforeEach
    void setup() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        work = new HarnessWorkPoll(placements, requests, harness, properties, true, false);
        var listener = ArgumentCaptor.forClass(Runnable.class);
        verify(harness).onClaimDemand(listener.capture());
        demand = listener.getValue();
        when(harness.acceptsWorkPullClaims("pod-b", "boot-b")).thenReturn(true);
        when(harness.acceptsWorkPullReoffers("pod-b", "boot-b")).thenReturn(true);
        when(harness.servesClaim(any(), any())).thenReturn(true);
        when(harness.acceptsPackagePreparation("pod-b", "boot-b")).thenReturn(true);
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
    void aHolderChannelPollerReceivesItsRequestsWithinTheReplyCaps() throws Exception {
        var request = new Request("t", "held", "request-1", 7, 99,
                new Exchange("POST", "/session/held/decision", Map.of("Content-Type", "application/json"), new byte[3]));
        when(requests.deliver("boot-b", 32, 16L << 20)).thenReturn(List.of(request));

        assertThat(work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS).requests()).isEmpty();
        verify(requests, never()).deliver(anyString(), anyInt(), anyLong());

        var reply = work.poll("test-token", holderPoll(20_000)).get(5, TimeUnit.SECONDS);
        assertThat(reply.claims()).isEmpty();
        assertThat(reply.requests()).singleElement().satisfies(item -> {
            assertThat(item.requestId()).isEqualTo("request-1");
            assertThat(item.tenantId()).isEqualTo("t");
            assertThat(item.sessionId()).isEqualTo("held");
            assertThat(item.placementEpoch()).isEqualTo(7);
            assertThat(item.method()).isEqualTo("POST");
            assertThat(item.path()).isEqualTo("/session/held/decision");
            assertThat(item.headers()).containsEntry("Content-Type", "application/json");
            assertThat(item.body()).hasSize(3);
            assertThat(item.deadline()).isEqualTo(99);
        });
        verify(requests, never()).undeliver(anyString(), any());
    }

    @Test
    void aPreparationPollerReceivesSessionFreeWorkWithLinksToItsObjects() throws Exception {
        var objects = mock(ToolPublicationObjectStore.class);
        when(objects.presign(anyString(), anyString(), any())).thenAnswer(call ->
                URI.create("https://bucket.example/" + call.getArgument(0) + "?" + call.getArgument(1)));
        var request = preparation("prep-1");
        when(requests.deliverUnaddressed("boot-b", 8)).thenReturn(List.of(request));

        // Without links, or without the feature or a slot, no poller receives Session-free work.
        assertThat(work.poll("test-token", preparationPoll(2, 0)).get(5, TimeUnit.SECONDS).requests()).isEmpty();
        work.usePackagePreparationLinks(objects);
        assertThat(work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS).requests()).isEmpty();
        assertThat(work.poll("test-token", preparationPoll(0, 0)).get(5, TimeUnit.SECONDS).requests()).isEmpty();
        verify(requests, never()).deliverUnaddressed(anyString(), anyInt());

        var reply = work.poll("test-token", preparationPoll(20, 0)).get(5, TimeUnit.SECONDS);
        assertThat(reply.requests()).singleElement().satisfies(item -> {
            assertThat(item.sessionId()).isNull();
            assertThat(item.requestId()).isEqualTo("prep-1");
            assertThat(item.path()).isEqualTo(PackagePreparationLinks.PATH + "prepare");
            assertThat(item.headers()).containsEntry("content-type", "application/json")
                    .containsEntry("X-Qwen-Harness-Boot-Id", "boot-b");
            var body = new ObjectMapper().readTree(item.body());
            assertThat(body.at("/source/sha256").asText()).isEqualTo("ab");
            assertThat(body.at("/source/url").asText())
                    .isEqualTo("https://bucket.example/" + PackagePreparationLinks.sourceKey("prep-1") + "?GET");
            assertThat(body.at("/archive/url").asText())
                    .isEqualTo("https://bucket.example/" + PackagePreparationLinks.archiveKey("prep-1") + "?PUT");
        });
        // The links last as long as the item does.
        verify(objects).presign(PackagePreparationLinks.sourceKey("prep-1"), "GET", Instant.ofEpochMilli(99_000));
        verify(objects).presign(PackagePreparationLinks.archiveKey("prep-1"), "PUT", Instant.ofEpochMilli(99_000));
    }

    @Test
    void aPreparationWhoseLinksCannotBeSignedFailsAloneAndTheHoldersOwnItemsStillLeave() throws Exception {
        var objects = mock(ToolPublicationObjectStore.class);
        when(objects.presign(anyString(), anyString(), any())).thenThrow(new IllegalStateException("no credentials"));
        work.usePackagePreparationLinks(objects);
        var held = new Request("t", "held", "request-1", 7, 99, new Exchange("GET", "/x", Map.of(), null));
        when(requests.deliver("boot-b", 32, 16L << 20)).thenReturn(List.of(held));
        when(requests.deliverUnaddressed("boot-b", 1)).thenReturn(List.of(preparation("prep-3")));
        var features = new ArrayList<>(FEATURES);
        features.addAll(List.of("holder-channel/1", PackagePreparationLinks.FEATURE));
        var poll = new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 0, 0, null, 1);

        var reply = work.poll("test-token", poll).get(5, TimeUnit.SECONDS);

        assertThat(reply.requests()).extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("request-1");
        verify(requests).close("t", "prep-3");
        verify(requests, never()).undeliver(anyString(), any());
    }

    @Test
    void theWireCarriesPreparationSlotsAndANullSessionForSessionFreeWork() throws Exception {
        var json = new ObjectMapper();
        String poll = "{\"instanceId\":\"pod-b\",\"bootId\":\"boot-b\",\"capabilityDigest\":\"" + DIGEST
                + "\",\"features\":[],\"freeSlots\":0,\"waitMillis\":0";
        assertThat(json.readValue(poll + ",\"preparationSlots\":2}", HarnessWorkPoll.Poll.class).preparationSlots())
                .isEqualTo(2);
        // An earlier Harness sends none.
        assertThat(json.readValue(poll + "}", HarnessWorkPoll.Poll.class).preparationSlots()).isZero();
        var item = new HarnessWorkPoll.RequestItem("prep-1", "t", null, 0, "POST", "/p", Map.of(), null, 1);
        assertThat(json.readTree(json.writeValueAsBytes(item)).get("sessionId").isNull()).isTrue();
    }

    @Test
    void theTickWakesAPreparationPollerOnceSessionFreeWorkIsQueued() throws Exception {
        var objects = mock(ToolPublicationObjectStore.class);
        when(objects.presign(anyString(), anyString(), any())).thenReturn(URI.create("https://bucket.example/object"));
        work.usePackagePreparationLinks(objects);
        var request = preparation("prep-2");
        when(requests.deliverUnaddressed("boot-b", 1)).thenReturn(List.of(), List.of(request));
        var pending = work.poll("test-token", preparationPoll(1, 20_000));
        verify(requests, timeout(5_000)).deliverUnaddressed("boot-b", 1);
        when(requests.hasPendingUnaddressed()).thenReturn(true);
        // Well before the waiter's own 5-second recheck.
        assertThat(pending.get(3, TimeUnit.SECONDS).requests()).extracting(HarnessWorkPoll.RequestItem::requestId)
                .containsExactly("prep-2");
    }

    @Test
    void aPullOnlyPollerWithoutNegotiatedPackagePreparationReceivesNoSessionFreeWork() throws Exception {
        var objects = mock(ToolPublicationObjectStore.class);
        when(objects.presign(anyString(), anyString(), any())).thenReturn(URI.create("https://bucket.example/object"));
        work.usePackagePreparationLinks(objects);
        when(harness.pullOnly()).thenReturn(true);
        when(harness.acceptsPackagePreparation("pod-b", "boot-b")).thenReturn(false);
        when(requests.deliverUnaddressed("boot-b", 2)).thenReturn(List.of(preparation("prep-4")));

        assertThat(work.poll("test-token", preparationPoll(2, 0)).get(5, TimeUnit.SECONDS).requests()).isEmpty();
        verify(requests, never()).deliverUnaddressed(anyString(), anyInt());

        when(harness.acceptsPackagePreparation("pod-b", "boot-b")).thenReturn(true);
        assertThat(work.poll("test-token", preparationPoll(2, 0)).get(5, TimeUnit.SECONDS).requests())
                .extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("prep-4");
    }

    @Test
    void requestsDeliveredForAPollThatEndedFirstReturnToTheQueue() throws Exception {
        var request = new Request("t", "held", "request-1", 7, 99, new Exchange("GET", "/x", Map.of(), null));
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var calls = new AtomicInteger();
        when(requests.deliver("boot-b", 32, 16L << 20)).thenAnswer(call -> {
            if (calls.getAndIncrement() > 0) {
                return List.of();
            }
            entered.countDown();
            assertThat(release.await(5, TimeUnit.SECONDS)).isTrue();
            return List.of(request);
        });
        var first = work.poll("test-token", holderPoll(20_000));
        assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
        var second = work.poll("test-token", holderPoll(20_000));
        assertThat(first.get(5, TimeUnit.SECONDS)).isEqualTo(HarnessWorkPoll.Reply.EMPTY);

        release.countDown();
        verify(requests, timeout(5_000)).undeliver("boot-b", List.of(request));
        assertThat(second).isNotDone();
    }

    @Test
    void aDeliveredBodyGetsItsWriterTokenIssuedAgainForTheDeliveringPlacement() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        properties.getSessionStore().setBindingKey("binding-key-".repeat(4));
        properties.getSessionStore().setWorkspaceId("default-workspace");
        var bound = new HarnessWorkPoll(placements, requests, harness, properties, true, false);
        try {
            byte[] stored = "{\"sessionId\":\"held\",\"managedSessionStore\":{\"tenantId\":\"t\"}}"
                    .getBytes(StandardCharsets.UTF_8);
            byte[] decision = "{\"decision\":\"approve\"}".getBytes(StandardCharsets.UTF_8);
            byte[] sideQuery = ("{\"queryId\":\"q\",\"claim\":{\"instanceId\":\"pod-b\",\"bootId\":\"boot-b\","
                    + "\"generation\":1},\"store\":{\"tenantId\":\"t\"}}").getBytes(StandardCharsets.UTF_8);
            byte[] register = "{\"action\":\"register\",\"serverId\":\"local-files\",\"tokenNonce\":\"n\"}"
                    .getBytes(StandardCharsets.UTF_8);
            when(requests.deliver("boot-b", 32, 16L << 20)).thenReturn(List.of(
                    new Request("t", "held", "load", 7, 99, new Exchange("POST", "/session/held/load", Map.of(), stored)),
                    new Request("t", "held", "decide", 7, 99, new Exchange("POST", "/x", Map.of(), decision)),
                    new Request("t", "held", "query", 7, 99, new Exchange("POST", "/side-queries", Map.of(), sideQuery)),
                    new Request("t", "held", "files", 7, 99,
                            new Exchange("POST", "/session/held/client-files", Map.of(), register))));
            when(placements.get("t", "held")).thenReturn(new Placement("t", "held", "ws", "pod-b", "boot-b", 7, "ACTIVE"));

            var items = bound.poll("test-token", holderPoll(0)).get(5, TimeUnit.SECONDS).requests();

            var policy = new WriterCredentialPolicy(properties);
            var load = new ObjectMapper().readTree(items.get(0).body());
            assertThat(load.path("managedSessionStore").path("writerToken").asText()).isEqualTo(
                    policy.issue("t", "ws", "held", "pod-b", "boot-b", 7));
            assertThat(load.path("sessionId").asText()).isEqualTo("held");
            assertThat(items.get(1).body()).isSameAs(decision);
            var query = new ObjectMapper().readTree(items.get(2).body());
            assertThat(query.path("claim").path("token").asText())
                    .isEqualTo(policy.sideQueryClaim("t", "q", "pod-b", "boot-b", 1));
            assertThat(query.path("store").path("token").asText()).isEqualTo("test-token");
            assertThat(new ObjectMapper().readTree(items.get(3).body()).path("token").asText())
                    .isEqualTo(policy.clientFilesToken("t", "held", "local-files", "n"));
        } finally {
            bound.shutdown();
        }
    }

    @Test
    void aReplyNeedsTheHarnessTokenAValidStatusAndAnOpenRequest() {
        var reply = new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 200, null, new byte[] {1});
        for (Runnable refused : List.<Runnable>of(
                () -> work.reply("wrong-token", "request-1", reply),
                () -> work.reply(null, "request-1", reply),
                () -> work.reply("test-token", "request-1",
                        new HarnessWorkPoll.RequestReply("t", "pod-b", null, 200, Map.of(), null)))) {
            assertThatThrownBy(refused::run).isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("harness_work_poller_refused");
        }
        assertThatThrownBy(() -> work.reply("test-token", "request-1",
                new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 99, Map.of(), null)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_request_reply_invalid");
        verifyNoInteractions(requests);

        assertThatThrownBy(() -> work.reply("test-token", "request-1", reply))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_request_not_open");
        when(requests.reply(eq("t"), eq("request-1"), eq("boot-b"), any())).thenReturn(true);
        work.reply("test-token", "request-1", reply);
        var answer = ArgumentCaptor.forClass(HarnessRequestStore.Reply.class);
        verify(requests, times(2)).reply(eq("t"), eq("request-1"), eq("boot-b"), answer.capture());
        assertThat(answer.getValue().status()).isEqualTo(200);
        assertThat(answer.getValue().headers()).isEmpty();
        assertThat(answer.getValue().body()).containsExactly(1);
        // Only the recorded reply wakes a caller waiting for it on this instance.
        verify(harness).requestAnswered("t", "request-1");
    }

    @Test
    void aRefusedClaimIsAbandonedOnlyWithTheHarnessTokenAndForTheReportingProcess() {
        var refusal = new HarnessWorkPoll.ClaimRefusal("t", "s", 3, "pod-b", "boot-b");
        for (Runnable refused : List.<Runnable>of(
                () -> work.abandon("wrong-token", refusal),
                () -> work.abandon(null, refusal),
                () -> work.abandon("test-token", new HarnessWorkPoll.ClaimRefusal("t", "s", 3, "pod-b", null)))) {
            assertThatThrownBy(refused::run).isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("harness_work_poller_refused");
        }
        verify(placements, never()).abandonClaim(anyString(), anyString(), anyString(), anyString(), anyLong());

        // A refusal of a claim already consumed or superseded is answered the same way.
        work.abandon("test-token", refusal);
        when(placements.abandonClaim("t", "s", "pod-b", "boot-b", 3)).thenReturn(true);
        work.abandon("test-token", refusal);
        verify(placements, times(2)).abandonClaim("t", "s", "pod-b", "boot-b", 3);
    }

    @Test
    void reoffersLiveClaimsThenClaimsOldestDemandWithinFreeSlots() throws Exception {
        var held = claim("held", 4);
        var live = candidate("live", 2);
        var released = candidate("released", 5);
        var taken = claim("released", 6);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(placements.findClaimCandidates(100)).thenReturn(List.of(live, released));
        when(placements.claim("t", "live", live, "pod-b", "boot-b", false))
                .thenThrow(new ManagedAgentException(409, "harness_owner_still_live", "live"));
        when(placements.claim("t", "released", released, "pod-b", "boot-b", false)).thenReturn(taken);
        when(harness.claimLoad(eq("t"), anyString(), any()))
                .thenAnswer(call -> Map.of("sessionId", call.getArgument(1)));

        var reply = work.poll("test-token", poll(3, 20_000)).get(5, TimeUnit.SECONDS);

        assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId)
                .containsExactly("held", "released");
        var offer = reply.claims().get(1);
        assertThat(offer.placementEpoch()).isEqualTo(6);
        assertThat(offer.reservedUntil()).isEqualTo(99);
        assertThat(offer.load()).containsEntry("sessionId", "released");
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
        when(placements.claim("t", "live", live, "pod-b", "boot-b", false)).thenReturn(claim("live", 3));
        when(placements.claim("t", "released", released, "pod-b", "boot-b", false)).thenReturn(claim("released", 6));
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
        when(placements.claim("t", "woken", woken, "pod-b", "boot-b", false)).thenReturn(claim("woken", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());

        var pending = work.poll("test-token", poll(1, 20_000));
        verify(placements, timeout(1_000)).findClaimCandidates(100);
        demand.run();

        assertThat(pending.get(400, TimeUnit.MILLISECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("woken");
    }

    @Test
    void aPollerThatServesTheChannelClaimsPullHeldAndLendsItsCapabilities() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        var ingesting = new HarnessWorkPoll(placements, requests, harness, properties, true, true);
        try {
            var released = candidate("released", 2);
            when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
            when(placements.findClaimCandidates(100)).thenReturn(List.of(released));
            when(placements.claim("t", "released", released, "pod-b", "boot-b", true)).thenReturn(claim("released", 3));
            when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
            var capabilities = new ObjectMapper().readTree("{\"v\":1,\"features\":[\"x\"]}");

            var reply = ingesting.poll("test-token", channelPoll(capabilities)).get(5, TimeUnit.SECONDS);

            assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("released");
            verify(harness).recordHolderPoller("pod-b", "boot-b",
                    "{\"v\":1,\"features\":[\"x\"]}".getBytes(StandardCharsets.UTF_8), false);
            verify(placements).claim("t", "released", released, "pod-b", "boot-b", true);
        } finally {
            ingesting.shutdown();
        }
    }

    @Test
    void aFirstPlacementPollerClaimsANeverPlacedSessionWithoutALoad() throws Exception {
        var ingesting = ingestingWork();
        try {
            var unplaced = new Placement("t", "fresh", "ws", null, null, 0, "UNASSIGNED");
            when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
            when(placements.findFirstPlacementCandidates(100, false)).thenReturn(List.of(new Candidate(unplaced, false)));
            when(placements.claim("t", "fresh", unplaced, "pod-b", "boot-b", true)).thenReturn(
                    new Claim(new Placement("t", "fresh", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false));

            var reply = ingesting.poll("test-token", firstPlacementPoll(0)).get(5, TimeUnit.SECONDS);

            assertThat(reply.claims()).containsExactly(new HarnessWorkPoll.ClaimOffer("t", "fresh", 1, 99, null));
            verify(harness, never()).claimLoad(any(), any(), any());
            verify(placements, never()).findClaimCandidates(anyInt());
            verify(harness).recordHolderPoller(eq("pod-b"), eq("boot-b"), any(), eq(true));
        } finally {
            ingesting.shutdown();
        }
    }

    @Test
    void aPullOnlyPollerClaimsASessionPendingCloseWithoutALoadAndSkipsAFencedOne() throws Exception {
        var ingesting = ingestingWork();
        try {
            when(harness.pullOnly()).thenReturn(true);
            var lifecycle = new LifecycleClaim("close", "CLOSE", 7, "worker", 1);
            var fenced = candidate("fenced", 2);
            var closing = candidate("closing", 2);
            when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
            when(placements.findFirstPlacementCandidates(100, true)).thenReturn(List.of(
                    new Candidate(fenced, false, lifecycle), new Candidate(closing, false, lifecycle)));
            when(placements.claimForLifecycle(fenced, lifecycle, "pod-b", "boot-b")).thenThrow(
                    new ManagedAgentException(409, "workspace_lifecycle_claim_fenced", "The claim moved."));
            when(placements.claimForLifecycle(closing, lifecycle, "pod-b", "boot-b")).thenReturn(
                    new Claim(new Placement("t", "closing", "ws", "pod-b", "boot-b", 3, "ACTIVE"), 99, false));

            var reply = ingesting.poll("test-token", firstPlacementPoll(0)).get(5, TimeUnit.SECONDS);

            assertThat(reply.claims()).containsExactly(new HarnessWorkPoll.ClaimOffer("t", "closing", 3, 99, null));
            verify(harness, never()).claimLoad(any(), any(), any());
            verify(placements, never()).claim(any(), any(), any(), any(), any(), anyBoolean());
        } finally {
            ingesting.shutdown();
        }
    }

    @Test
    void aPollerSkipsEachSessionItDoesNotServeAndClaimsTheNext() throws Exception {
        var ingesting = ingestingWork();
        try {
            when(harness.pullOnly()).thenReturn(true);
            var fresh = new Placement("t", "fresh", "ws", null, null, 0, "UNASSIGNED");
            var released = candidate("released", 2);
            var closing = candidate("closing", 2);
            var unchecked = candidate("unchecked", 2);
            var served = new Placement("t", "served", "ws", null, null, 0, "UNASSIGNED");
            var lifecycle = new LifecycleClaim("close", "CLOSE", 7, "worker", 2);
            when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
            when(placements.findFirstPlacementCandidates(100, true)).thenReturn(List.of(new Candidate(fresh, false),
                    new Candidate(released, true), new Candidate(closing, false, lifecycle),
                    new Candidate(unchecked, false), new Candidate(served, false)));
            when(harness.servesClaim(new Placement("t", "fresh", "ws", "pod-b", "boot-b", 1, "ACTIVE"), null))
                    .thenReturn(false);
            when(harness.servesClaim(new Placement("t", "released", "ws", "pod-b", "boot-b", 3, "ACTIVE"), null))
                    .thenReturn(false);
            when(harness.servesClaim(new Placement("t", "closing", "ws", "pod-b", "boot-b", 3, "ACTIVE"), lifecycle))
                    .thenReturn(false);
            when(harness.servesClaim(new Placement("t", "unchecked", "ws", "pod-b", "boot-b", 3, "ACTIVE"), null))
                    .thenThrow(new IllegalStateException("store unavailable"));
            when(placements.claim("t", "served", served, "pod-b", "boot-b", true)).thenReturn(
                    new Claim(new Placement("t", "served", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false));

            var reply = ingesting.poll("test-token", firstPlacementPoll(0)).get(5, TimeUnit.SECONDS);

            assertThat(reply.claims()).containsExactly(new HarnessWorkPoll.ClaimOffer("t", "served", 1, 99, null));
            verify(placements).claim(any(), any(), any(), any(), any(), anyBoolean());
            verify(placements, never()).claimForLifecycle(any(), any(), any(), any());
            verify(harness, never()).claimLoad(any(), any(), any());
        } finally {
            ingesting.shutdown();
        }
    }

    @Test
    void aChangedDemandMarkWakesAWaitingPollAndAnUnchangedOneNeverAgain() throws Exception {
        var woken = candidate("woken", 2);
        var attempts = new AtomicInteger();
        var claimable = new AtomicBoolean();
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenAnswer(call -> {
            attempts.incrementAndGet();
            return claimable.get() ? List.of(woken) : List.of();
        });
        when(placements.claim("t", "woken", woken, "pod-b", "boot-b", false)).thenReturn(claim("woken", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        // Demand that no claim can satisfy keeps the mark, so it costs the waiting poll nothing after one look.
        var mark = new AtomicReference<>(new DemandMark(1, 10));
        when(placements.unreservedDemand()).thenAnswer(call -> mark.get());

        var pending = work.poll("test-token", poll(1, 20_000));
        Thread.sleep(300);
        int settled = attempts.get();
        Thread.sleep(500);
        assertThat(attempts).hasValue(settled);
        assertThat(pending).isNotDone();

        // Demand recorded on another instance changes the mark.
        claimable.set(true);
        mark.set(new DemandMark(2, 20));
        assertThat(pending.get(1, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("woken");
    }

    @Test
    void aPlacementOnlyReofferWaitsForTheCallersCreate() throws Exception {
        var ingesting = ingestingWork();
        try {
            var placed = new Claim(new Placement("t", "fresh", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false);
            when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(placed));
            when(placements.findFirstPlacementCandidates(100, false)).thenReturn(List.of());
            var create = new Request("t", "fresh", "request-1", 1, 99,
                    new Exchange("POST", "/session", Map.of("Content-Type", "application/json"), new byte[3]));
            var arrived = new AtomicBoolean();
            when(requests.deliver("boot-b", 32, 16L << 20))
                    .thenAnswer(call -> arrived.get() ? List.of(create) : List.of());
            // The caller queued the create on another instance, so only the tick finds it here.
            when(requests.findPendingBoots(Set.of("boot-b")))
                    .thenAnswer(call -> arrived.get() ? Set.of("boot-b") : Set.of());

            var pending = ingesting.poll("test-token", firstPlacementPoll(20_000));
            Thread.sleep(700);
            assertThat(pending).isNotDone();
            arrived.set(true);

            var reply = pending.get(1, TimeUnit.SECONDS);
            assertThat(reply.claims()).containsExactly(new HarnessWorkPoll.ClaimOffer("t", "fresh", 1, 99, null));
            assertThat(reply.requests()).extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("request-1");
            verify(harness, never()).claimLoad(any(), any(), any());
        } finally {
            ingesting.shutdown();
        }
    }

    @Test
    void aPollerWithoutFirstPlacementGetsNoPlacementOnlyClaim() throws Exception {
        var ingesting = ingestingWork();
        try {
            var placed = new Claim(new Placement("t", "fresh", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false);
            when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(placed));
            when(placements.findClaimCandidates(100)).thenReturn(List.of());

            var reply = ingesting.poll("test-token", channelPoll(new ObjectMapper().readTree("{\"v\":1}")))
                    .get(5, TimeUnit.SECONDS);

            assertThat(reply.claims()).isEmpty();
            verify(placements, never()).findFirstPlacementCandidates(anyInt(), anyBoolean());
            verify(harness, never()).claimLoad(any(), any(), any());
            verify(harness).recordHolderPoller(eq("pod-b"), eq("boot-b"), any(), eq(false));
        } finally {
            ingesting.shutdown();
        }
    }

    @Test
    void aClaimStaysPushServedWithoutIngestOrThePollersCapabilities() throws Exception {
        var released = candidate("released", 2);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of(released));
        when(placements.claim("t", "released", released, "pod-b", "boot-b", false)).thenReturn(claim("released", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());

        // Ingest is off on this instance, so even a full channel poll claims as P1.1 does.
        work.poll("test-token", channelPoll(new ObjectMapper().readTree("{\"v\":1}"))).get(5, TimeUnit.SECONDS);

        verify(placements).claim("t", "released", released, "pod-b", "boot-b", false);
        verify(harness, never()).recordHolderPoller(any(), any(), any(), anyBoolean());
    }

    @Test
    void withWorkPullOffOnlyAHolderOfPullHeldSessionsIsServed() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        var off = new HarnessWorkPoll(placements, requests, harness, properties, false, true);
        try {
            assertThatThrownBy(() -> off.poll("test-token", poll(1, 0)))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(error -> assertThat(((ManagedAgentException) error).getStatus()).isEqualTo(404))
                    .extracting("code").isEqualTo("harness_work_pull_disabled");
            when(placements.holdsPullHeld("pod-b", "boot-b")).thenReturn(true);
            when(requests.deliver(eq("boot-b"), anyInt(), anyLong())).thenReturn(List.of());

            assertThat(off.poll("test-token", holderPoll(0)).get(5, TimeUnit.SECONDS))
                    .isEqualTo(HarnessWorkPoll.Reply.EMPTY);
            verify(requests).deliver(eq("boot-b"), anyInt(), anyLong());
            verify(placements, never()).findReservedClaims(anyString(), anyString(), anyInt());
            verify(placements, never()).findClaimCandidates(anyInt());
        } finally {
            off.shutdown();
        }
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
        verify(placements, never()).claim(any(), any(), any(), any(), any(), anyBoolean());
    }

    @Test
    void anUnloadableCandidateDoesNotConsumeTheCandidateBatch() throws Exception {
        var unloadable = candidate("unloadable", 2);
        var claimable = candidate("claimable", 5);
        var unneeded = candidate("unneeded", 8);
        when(placements.findClaimCandidates(100)).thenReturn(List.of(unloadable, claimable, unneeded));
        when(placements.claim("t", "claimable", claimable, "pod-b", "boot-b", false)).thenReturn(claim("claimable", 6));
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
        when(placements.claim("t", "blocked", blocked, "pod-b", "boot-b", false)).thenAnswer(call -> {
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
        when(placements.claim(eq("t"), anyString(), any(), anyString(), anyString(), anyBoolean())).thenAnswer(call -> {
            claimsEntered.countDown();
            if (!releaseClaims.await(2, TimeUnit.SECONDS)) {
                throw new IllegalStateException("claim release timed out");
            }
            return new Claim(new Placement("t", call.getArgument(1), "ws", call.getArgument(3), call.getArgument(4),
                    3, "ACTIVE"), 99, true);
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
        when(placements.claim("t", "blocked", blocked, "pod-b", "boot-b", false)).thenAnswer(call -> {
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
    void aWakeRacingATickAttemptDoesNotRunConcurrentOffers() throws Exception {
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        // The first tick that reads the demand mark wakes the waiting poll.
        when(placements.unreservedDemand()).thenReturn(new DemandMark(1, 1));
        var woken = candidate("woken", 2);
        var queries = new AtomicInteger();
        var tickEntered = new CountDownLatch(1);
        var releaseTick = new CountDownLatch(1);
        var wakeQuery = new CountDownLatch(1);
        when(placements.findClaimCandidates(100)).thenAnswer(call -> {
            int query = queries.incrementAndGet();
            if (query == 2) {
                tickEntered.countDown();
                if (!releaseTick.await(2, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("tick attempt release timed out");
                }
            } else if (query == 3) {
                wakeQuery.countDown();
            }
            return query == 1 ? List.of() : List.of(woken);
        });
        when(placements.claim("t", "woken", woken, "pod-b", "boot-b", false)).thenReturn(claim("woken", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        var pending = work.poll("test-token", poll(1, 20_000));
        assertThat(tickEntered.await(2, TimeUnit.SECONDS)).isTrue();

        demand.run();
        try {
            assertThat(wakeQuery.await(200, TimeUnit.MILLISECONDS))
                    .as("the wake waits for the tick's process attempt").isFalse();
        } finally {
            releaseTick.countDown();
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
        when(placements.claim("t", "taken", taken, "pod-b", "boot-b", false)).thenAnswer(call -> {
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
        verify(placements).claim("t", "taken", taken, "pod-b", "boot-b", false);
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

    private static HarnessWorkPoll.Poll holderPoll(long waitMillis) {
        var features = new ArrayList<>(FEATURES);
        features.add("holder-channel/1");
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 0, waitMillis);
    }

    private static HarnessWorkPoll.Poll channelPoll(com.fasterxml.jackson.databind.JsonNode capabilities) {
        var features = new ArrayList<>(FEATURES);
        features.addAll(List.of("holder-channel/1", "event-ingest/1"));
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 1, 0, capabilities);
    }

    private HarnessWorkPoll ingestingWork() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        return new HarnessWorkPoll(placements, requests, harness, properties, true, true);
    }

    private static HarnessWorkPoll.Poll firstPlacementPoll(long waitMillis) throws Exception {
        var features = new ArrayList<>(FEATURES);
        features.addAll(List.of("holder-channel/1", "event-ingest/1", "first-placement/1"));
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 1, waitMillis,
                new ObjectMapper().readTree("{\"v\":1}"));
    }

    private static HarnessWorkPoll.Poll preparationPoll(int preparationSlots, long waitMillis) {
        var features = new ArrayList<>(FEATURES);
        features.add(PackagePreparationLinks.FEATURE);
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 0, waitMillis, null, preparationSlots);
    }

    private static Request preparation(String requestId) {
        return new Request("t", null, requestId, 0, 99_000, new Exchange("POST", PackagePreparationLinks.PATH + "prepare",
                Map.of("content-type", "application/json", "x-qwen-harness-protocol-version", "1"),
                "{\"metadata\":{},\"source\":{\"byteLength\":3,\"sha256\":\"ab\"}}".getBytes(StandardCharsets.UTF_8)));
    }

    private static HarnessWorkPoll.Poll poll(int freeSlots, long waitMillis) {
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, freeSlots, waitMillis);
    }

    private static Placement candidate(String session, long epoch) {
        return new Placement("t", session, "ws", "pod-a", "boot-a", epoch, "RELEASED");
    }

    private static Claim claim(String session, long epoch) {
        return new Claim(new Placement("t", session, "ws", "pod-b", "boot-b", epoch, "ACTIVE"), 99, true);
    }
}
