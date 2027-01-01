package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.PackagePreparationLinks;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsAuditPort;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Claim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.DemandMark;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.LifecycleClaim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.boot.web.context.WebServerGracefulShutdownLifecycle;
import org.springframework.context.SmartLifecycle;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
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
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.after;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class HarnessWorkPollTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final List<String> FEATURES = List.of(
            "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
            "holder-channel/1", "event-ingest/1", "first-placement/1");
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final JsonNode CAPABILITIES = JSON.createObjectNode().put("v", 1);

    private final HarnessPlacementStore placements = mock(HarnessPlacementStore.class);
    private final HarnessRequestStore requests = mock(HarnessRequestStore.class);
    private final HarnessBootLeaseStore boots = mock(HarnessBootLeaseStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final ManagedAgentProperties properties = new ManagedAgentProperties();
    private HarnessWorkPoll work;
    private Runnable demand;

    @BeforeEach
    void setup() {
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        work = new HarnessWorkPoll(placements, requests, boots, harness, properties);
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
        List<Runnable> refusedCalls = new ArrayList<>(List.of(
                () -> work.poll("wrong-token", poll(1, 0)),
                () -> work.poll(null, poll(1, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b",
                        "sha256:" + "b".repeat(64), FEATURES, 1, 0, CAPABILITIES)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod b", "boot-b",
                        DIGEST, FEATURES, 1, 0, CAPABILITIES)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", null,
                        DIGEST, FEATURES, 1, 0, CAPABILITIES)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b",
                        DIGEST, FEATURES, 101, 0, CAPABILITIES)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b",
                        DIGEST, FEATURES, 1, 0, CAPABILITIES, -1)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b",
                        DIGEST, FEATURES, 1, 0, CAPABILITIES, 101)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b",
                        DIGEST, FEATURES, 1, 0, CAPABILITIES, 0, Collections.nCopies(101,
                                new HarnessWorkPoll.StartedClaim("t", "held", 4)))),
                () -> work.poll("test-token", turnPoll(-1, 0)),
                () -> work.poll("test-token", turnPoll(101, 0)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b",
                        DIGEST, FEATURES, 1, 0, null)),
                () -> work.poll("test-token", new HarnessWorkPoll.Poll("pod-b", "boot-b",
                        DIGEST, FEATURES, 1, 0, JSON.createArrayNode()))));
        for (String required : FEATURES) {
            List<String> missingOne = FEATURES.stream().filter(f -> !f.equals(required)).toList();
            refusedCalls.add(() -> work.poll("test-token", new HarnessWorkPoll.Poll(
                    "pod-b", "boot-b", DIGEST, missingOne, 1, 0, CAPABILITIES)));
        }
        for (Runnable refused : refusedCalls) {
            assertThatThrownBy(refused::run).isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("harness_work_poller_refused");
        }
        verifyNoInteractions(placements);
    }

    @Test
    void aPollerReceivesItsRequestsWithinTheReplyCaps() throws Exception {
        var request = new Request("t", "held", "request-1", 7, 99,
                new Exchange("POST", "/session/held/decision", Map.of("Content-Type", "application/json"), new byte[3]));
        when(requests.deliver("boot-b", 32, 16L << 20, null)).thenReturn(List.of(request));

        var reply = work.poll("test-token", poll(0, 20_000)).get(5, TimeUnit.SECONDS);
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
    void aQueuedRequestWakesOnlyThePollOfItsHolder() throws Exception {
        ArgumentCaptor<Consumer<String>> queued = ArgumentCaptor.forClass(Consumer.class);
        verify(harness).onRequestQueued(queued.capture());
        var request = new Request("t", "held", "request-1", 7, 99,
                new Exchange("POST", "/session/held/decision", Map.of(), new byte[3]));
        when(requests.deliver("boot-b", 32, 16L << 20, null)).thenReturn(List.of(), List.of(request));
        var held = work.poll("test-token", poll(0, 20_000));
        var other = work.poll("test-token", new HarnessWorkPoll.Poll("pod-c", "boot-c", DIGEST, FEATURES, 0,
                20_000, CAPABILITIES));
        verify(requests, timeout(1_000)).deliver("boot-b", 32, 16L << 20, null);
        verify(requests, timeout(1_000)).deliver("boot-c", 32, 16L << 20, null);

        queued.getValue().accept("boot-b");

        assertThat(held.get(1, TimeUnit.SECONDS).requests())
                .extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("request-1");
        // The other boot's open poll could not deliver the item, so it is not checked again.
        verify(requests, after(200).times(1)).deliver("boot-c", 32, 16L << 20, null);
        assertThat(other).isNotDone();
    }

    @Test
    void aPollWithTurnSlotsReceivesNoMorePromptsThanItReported() throws Exception {
        var prompt = new Request("t", "held", "request-1", 7, 99,
                new Exchange("POST", "/session/held/prompt", Map.of(), new byte[3]));
        when(requests.deliver("boot-b", 32, 16L << 20, 3)).thenReturn(List.of(prompt));

        assertThat(work.poll("test-token", turnPoll(3, 20_000)).get(5, TimeUnit.SECONDS).requests())
                .extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("request-1");
    }

    @Test
    void aPollWithoutFreeTurnSlotsIsWokenForOtherWorkOnly() throws Exception {
        var cancel = new Request("t", "held", "request-1", 7, 99,
                new Exchange("POST", "/session/held/cancel", Map.of(), new byte[3]));
        var arrived = new AtomicBoolean();
        when(requests.deliver("boot-b", 32, 16L << 20, 0))
                .thenAnswer(call -> arrived.get() ? List.of(cancel) : List.of());
        // Only a query that leaves this boot's Turn starts out reports it, so a held prompt alone wakes nothing.
        when(requests.findPendingBoots(Set.of("boot-b"), Set.of("boot-b")))
                .thenAnswer(call -> arrived.get() ? Set.of("boot-b") : Set.of());

        var pending = work.poll("test-token", turnPoll(0, 20_000));
        Thread.sleep(700);
        assertThat(pending).isNotDone();
        arrived.set(true);

        assertThat(pending.get(1, TimeUnit.SECONDS).requests())
                .extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("request-1");
    }

    @Test
    void aPollWithFreeTurnSlotsIsWokenForItsPrompts() throws Exception {
        var prompt = new Request("t", "held", "request-1", 7, 99,
                new Exchange("POST", "/session/held/prompt", Map.of(), new byte[3]));
        var arrived = new AtomicBoolean();
        when(requests.deliver("boot-b", 32, 16L << 20, 2))
                .thenAnswer(call -> arrived.get() ? List.of(prompt) : List.of());
        // Only a boot that reported no free slot is left out for its Turn starts.
        when(requests.findPendingBoots(Set.of("boot-b"), Set.of()))
                .thenAnswer(call -> arrived.get() ? Set.of("boot-b") : Set.of());

        var pending = work.poll("test-token", turnPoll(2, 20_000));
        Thread.sleep(700);
        assertThat(pending).isNotDone();
        arrived.set(true);

        assertThat(pending.get(1, TimeUnit.SECONDS).requests())
                .extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("request-1");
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
        when(requests.deliver("boot-b", 32, 16L << 20, null)).thenReturn(List.of(held));
        when(requests.deliverUnaddressed("boot-b", 1)).thenReturn(List.of(preparation("prep-3")));
        var features = new ArrayList<>(FEATURES);
        features.add(PackagePreparationLinks.FEATURE);
        var poll = new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 0, 0, CAPABILITIES, 1);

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
        assertThat(json.readValue(poll + ",\"turnSlots\":2}", HarnessWorkPoll.Poll.class).turnSlots()).isEqualTo(2);
        // An earlier Harness, or one without a Turn limit, sends none.
        assertThat(json.readValue(poll + "}", HarnessWorkPoll.Poll.class).turnSlots()).isNull();
        assertThat(json.readValue(poll + "}", HarnessWorkPoll.Poll.class).preparationSlots()).isZero();
        assertThat(json.readValue(poll + "}", HarnessWorkPoll.Poll.class).startedClaims()).isNull();
        assertThat(json.readValue(poll + ",\"startedClaims\":[{\"tenantId\":\"t\",\"sessionId\":\"held\","
                + "\"placementEpoch\":4}]}", HarnessWorkPoll.Poll.class).startedClaims())
                .containsExactly(new HarnessWorkPoll.StartedClaim("t", "held", 4));
        var item = new HarnessWorkPoll.RequestItem("prep-1", "t", null, 0, "POST", "/p", Map.of(), null, 1);
        assertThat(json.readTree(json.writeValueAsBytes(item)).get("sessionId").isNull()).isTrue();
    }

    @Test
    void theTickWakesAPreparationPollerOnceSessionFreeWorkIsQueued() throws Exception {
        var objects = mock(ToolPublicationObjectStore.class);
        when(objects.presign(anyString(), anyString(), any())).thenReturn(URI.create("https://bucket.example/object"));
        work.usePackagePreparationLinks(objects);
        var request = preparation("prep-2");
        var arrived = new AtomicBoolean();
        when(requests.hasPendingUnaddressed()).thenAnswer(call -> arrived.get());
        when(requests.deliverUnaddressed("boot-b", 1)).thenReturn(List.of(), List.of(request));

        var pending = work.poll("test-token", preparationPoll(1, 20_000));
        verify(requests, timeout(5_000)).deliverUnaddressed("boot-b", 1);
        arrived.set(true);
        // Well before the waiter's own 5-second recheck.
        assertThat(pending.get(3, TimeUnit.SECONDS).requests()).extracting(HarnessWorkPoll.RequestItem::requestId)
                .containsExactly("prep-2");
    }

    @Test
    void aPollerWithoutNegotiatedPackagePreparationReceivesNoSessionFreeWork() throws Exception {
        var objects = mock(ToolPublicationObjectStore.class);
        when(objects.presign(anyString(), anyString(), any())).thenReturn(URI.create("https://bucket.example/object"));
        work.usePackagePreparationLinks(objects);
        when(harness.acceptsPackagePreparation("pod-b", "boot-b")).thenReturn(false);
        when(requests.deliverUnaddressed("boot-b", 2)).thenReturn(List.of(preparation("prep-4")));

        assertThat(work.poll("test-token", preparationPoll(2, 0)).get(5, TimeUnit.SECONDS).requests()).isEmpty();
        verify(requests, never()).deliverUnaddressed(anyString(), anyInt());

        when(harness.acceptsPackagePreparation("pod-b", "boot-b")).thenReturn(true);
        assertThat(work.poll("test-token", preparationPoll(2, 0)).get(5, TimeUnit.SECONDS).requests())
                .extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("prep-4");
    }

    @Test
    void replyingToARequestRefreshesAParkedZeroPreparationSlotPoller() throws Exception {
        var objects = mock(ToolPublicationObjectStore.class);
        work.usePackagePreparationLinks(objects);
        when(requests.reply(eq("t"), eq("prep-1"), eq("boot-b"), any())).thenReturn(true);

        var parked = work.poll("test-token", preparationPoll(0, 20_000));
        work.reply("test-token", "prep-1", new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 201, null, null));

        assertThat(parked.get(3, TimeUnit.SECONDS)).isEqualTo(HarnessWorkPoll.Reply.EMPTY);
    }

    @Test
    void replyingLeavesNonZeroSlotNonPreparationOtherProcessAndDisabledLinksPollersParked() throws Exception {
        when(requests.reply(eq("t"), anyString(), anyString(), any())).thenReturn(true);

        // Package preparation links disabled: zero-slot preparation poller stays parked.
        var disabledLinks = work.poll("test-token", preparationPoll(0, 20_000));
        work.reply("test-token", "prep-0", new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 201, null, null));
        Thread.sleep(250);
        assertThat(disabledLinks).isNotDone();

        work.usePackagePreparationLinks(mock(ToolPublicationObjectStore.class));

        // Non-zero preparation slots already advertise capacity: stays parked.
        var nonZeroSlots = work.poll("test-token", preparationPoll(2, 20_000));
        work.reply("test-token", "prep-1", new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 201, null, null));
        Thread.sleep(250);
        assertThat(nonZeroSlots).isNotDone();

        // Poller without package-preparation feature: stays parked.
        var withoutFeature = work.poll("test-token", poll(0, 20_000));
        work.reply("test-token", "prep-2", new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 201, null, null));
        Thread.sleep(250);
        assertThat(withoutFeature).isNotDone();

        // Reply from a different process does not wake another process's parked zero-slot waiter.
        var zeroSlot = work.poll("test-token", preparationPoll(0, 20_000));
        work.reply("test-token", "prep-3", new HarnessWorkPoll.RequestReply("t", "pod-c", "boot-c", 201, null, null));
        Thread.sleep(250);
        assertThat(zeroSlot).isNotDone();

        // Same process reply wakes the parked zero-slot waiter promptly.
        work.reply("test-token", "prep-4", new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 201, null, null));
        assertThat(zeroSlot.get(3, TimeUnit.SECONDS)).isEqualTo(HarnessWorkPoll.Reply.EMPTY);
    }

    @Test
    void requestsDeliveredForAPollThatEndedFirstReturnToTheQueue() throws Exception {
        var request = new Request("t", "held", "request-1", 7, 99, new Exchange("GET", "/x", Map.of(), null));
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var calls = new AtomicInteger();
        when(requests.deliver("boot-b", 32, 16L << 20, null)).thenAnswer(call -> {
            if (calls.getAndIncrement() > 0) {
                return List.of();
            }
            entered.countDown();
            assertThat(release.await(5, TimeUnit.SECONDS)).isTrue();
            return List.of(request);
        });
        var first = work.poll("test-token", poll(0, 20_000));
        assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
        var second = work.poll("test-token", poll(0, 20_000));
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
        var bound = new HarnessWorkPoll(placements, requests, boots, harness, properties);
        try {
            byte[] stored = "{\"sessionId\":\"held\",\"managedSessionStore\":{\"tenantId\":\"t\"}}"
                    .getBytes(StandardCharsets.UTF_8);
            byte[] decision = "{\"decision\":\"approve\"}".getBytes(StandardCharsets.UTF_8);
            byte[] sideQuery = ("{\"queryId\":\"q\",\"claim\":{\"instanceId\":\"pod-b\",\"bootId\":\"boot-b\","
                    + "\"generation\":1},\"store\":{\"tenantId\":\"t\"}}").getBytes(StandardCharsets.UTF_8);
            byte[] register = "{\"action\":\"register\",\"serverId\":\"local-files\",\"tokenNonce\":\"n\"}"
                    .getBytes(StandardCharsets.UTF_8);
            when(requests.deliver("boot-b", 32, 16L << 20, null)).thenReturn(List.of(
                    new Request("t", "held", "load", 7, 99, new Exchange("POST", "/session/held/load", Map.of(), stored)),
                    new Request("t", "held", "decide", 7, 99, new Exchange("POST", "/x", Map.of(), decision)),
                    new Request("t", "held", "query", 7, 99, new Exchange("POST", "/side-queries", Map.of(), sideQuery)),
                    new Request("t", "held", "files", 7, 99,
                            new Exchange("POST", "/session/held/client-files", Map.of(), register))));
            when(placements.findPlacedWorkspaces(Set.of(new SessionKey("t", "held"))))
                    .thenReturn(Map.of(new SessionKey("t", "held"), "ws"));

            var items = bound.poll("test-token", poll(0, 0)).get(5, TimeUnit.SECONDS).requests();

            var policy = new WriterCredentialPolicy(properties);
            var load = JSON.readTree(items.get(0).body());
            assertThat(load.path("managedSessionStore").path("writerToken").asText()).isEqualTo(
                    policy.issue("t", "ws", "held", "pod-b", "boot-b", 7));
            assertThat(load.path("sessionId").asText()).isEqualTo("held");
            assertThat(items.get(1).body()).isSameAs(decision);
            var query = JSON.readTree(items.get(2).body());
            assertThat(query.path("claim").path("token").asText())
                    .isEqualTo(policy.sideQueryClaim("t", "q", "pod-b", "boot-b", 1));
            assertThat(query.path("store").path("token").asText()).isEqualTo("test-token");
            assertThat(JSON.readTree(items.get(3).body()).path("token").asText())
                    .isEqualTo(policy.clientFilesToken("t", "held", "local-files", "n"));
            verify(placements, times(1)).findPlacedWorkspaces(Set.of(new SessionKey("t", "held")));
            verify(placements, never()).get(anyString(), anyString());
        } finally {
            bound.shutdown();
        }
    }

    @Test
    void aDeliveredBatchResolvesWorkspacesOnceAndSkipsLookupWhenNoWriterTokenIsNeeded() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        properties.getSessionStore().setBindingKey("binding-key-".repeat(4));
        properties.getSessionStore().setWorkspaceId("default-workspace");
        var bound = new HarnessWorkPoll(placements, requests, boots, harness, properties);
        try {
            byte[] decision = "{\"decision\":\"approve\"}".getBytes(StandardCharsets.UTF_8);
            byte[] prompt = "{\"managedSessionStore\":{\"tenantId\":\"t\"}}".getBytes(StandardCharsets.UTF_8);
            when(requests.deliver("boot-b", 32, 16L << 20, null)).thenReturn(List.of(
                    new Request("t", "s0", "r0", 1, 99, new Exchange("POST", "/session/s0/decision", Map.of(), decision)),
                    new Request("t", "s1", "r1", 2, 99, new Exchange("POST", "/session/s1/prompt", Map.of(), prompt)),
                    new Request("t", "s2", "r2", 3, 99, new Exchange("POST", "/session/s2/prompt", Map.of(), prompt)),
                    new Request("t", "s1", "r3", 2, 99, new Exchange("POST", "/session/s1/prompt", Map.of(), prompt))));
            Set<SessionKey> expected = Set.of(new SessionKey("t", "s1"), new SessionKey("t", "s2"));
            when(placements.findPlacedWorkspaces(expected)).thenReturn(Map.of(new SessionKey("t", "s1"), "ws-1"));

            var items = bound.poll("test-token", poll(0, 0)).get(5, TimeUnit.SECONDS).requests();

            var policy = new WriterCredentialPolicy(properties);
            assertThat(items.get(0).body()).isSameAs(decision);
            assertThat(JSON.readTree(items.get(1).body()).path("managedSessionStore").path("writerToken").asText())
                    .isEqualTo(policy.issue("t", "ws-1", "s1", "pod-b", "boot-b", 2));
            assertThat(JSON.readTree(items.get(2).body()).path("managedSessionStore").path("writerToken").asText())
                    .isEqualTo(policy.issue("t", "default-workspace", "s2", "pod-b", "boot-b", 3));
            assertThat(JSON.readTree(items.get(3).body()).path("managedSessionStore").path("writerToken").asText())
                    .isEqualTo(policy.issue("t", "ws-1", "s1", "pod-b", "boot-b", 2));
            verify(placements, times(1)).findPlacedWorkspaces(expected);
            verify(placements, never()).get(anyString(), anyString());

            // A batch without any managedSessionStore block performs zero placement workspace lookups.
            when(requests.deliver("boot-b", 32, 16L << 20, null)).thenReturn(List.of(
                    new Request("t", "s0", "r4", 1, 99, new Exchange("POST", "/session/s0/cancel", Map.of(), decision))));
            var withoutStore = bound.poll("test-token", poll(0, 0)).get(5, TimeUnit.SECONDS).requests();
            assertThat(withoutStore).singleElement().satisfies(item -> assertThat(item.body()).isSameAs(decision));
            verify(placements, times(1)).findPlacedWorkspaces(any());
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
    void aReplyBodyMustFitItsColumn() {
        when(requests.reply(eq("t"), eq("request-1"), eq("boot-b"), any())).thenReturn(true);
        assertThatThrownBy(() -> work.reply("test-token", "request-1",
                new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 200, Map.of(), new byte[0xFFFFFF + 1])))
                .isInstanceOf(ManagedAgentException.class).extracting("status", "code")
                .containsExactly(400, "harness_request_reply_invalid");
        verifyNoInteractions(requests);
        verify(harness, never()).requestAnswered(any(), any());

        work.reply("test-token", "request-1",
                new HarnessWorkPoll.RequestReply("t", "pod-b", "boot-b", 200, Map.of(), new byte[0xFFFFFF]));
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
    void lifecycleReoffersOccupySlotsUntilAReservationLeaves() throws Exception {
        var held = new ArrayList<Claim>();
        for (int i = 0; i < 8; i++) {
            held.add(new Claim(claim("held-" + i, 1).placement(), 99, false));
        }
        var next = placement("ninth", 1);
        var lifecycle = new LifecycleClaim("close", "CLOSE", 1, "worker", 2);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(held);
        when(placements.findClaimCandidates(100)).thenReturn(List.of(new Candidate(next, false, lifecycle)));
        when(placements.claimForLifecycle(next, lifecycle, "pod-b", "boot-b"))
                .thenReturn(new Claim(claim("ninth", 2).placement(), 99, false));

        var full = work.poll("test-token", poll(8, 0)).get(5, TimeUnit.SECONDS);
        assertThat(full.claims()).hasSize(8).extracting(HarnessWorkPoll.ClaimOffer::sessionId).doesNotContain("ninth");
        verify(placements, never()).findClaimCandidates(anyInt());

        held.removeFirst();
        var available = work.poll("test-token", poll(8, 0)).get(5, TimeUnit.SECONDS);
        assertThat(available.claims()).hasSize(8).extracting(HarnessWorkPoll.ClaimOffer::sessionId).contains("ninth");
        verify(placements).claimForLifecycle(next, lifecycle, "pod-b", "boot-b");
    }

    @Test
    void reoffersLiveClaimsThenClaimsOldestDemandWithinFreeSlots() throws Exception {
        var held = claim("held", 4);
        var live = placement("live", 2);
        var released = placement("released", 5);
        var taken = claim("released", 6);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(placements.findClaimCandidates(100))
                .thenReturn(List.of(new Candidate(live, true), new Candidate(released, true)));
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
        verify(harness).recordHolderPoller("pod-b", "boot-b", "{\"v\":1}".getBytes(StandardCharsets.UTF_8));
    }

    @Test
    void anUnacceptedPollerClaimsNothing() throws Exception {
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
    void operatorDrainOverrideStopsNewClaimOffersWhileKeepingHeldReoffers() throws Exception {
        ManagedOpsAuditPort audit = mock(ManagedOpsAuditPort.class);
        work.configureOpsAuditPort(audit);
        var held = claim("held-drain", 4);
        var fresh = placement("fresh-after-resume", 2);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(harness.claimLoad("t", "held-drain", held.placement()))
                .thenReturn(Map.of("sessionId", "held-drain"));

        // Operator marks pod-b draining while harness itself still reports capacity and acceptsWorkPullClaims=true.
        when(audit.isHarnessDraining("pod-b")).thenReturn(true);
        var drainingReply = work.poll("test-token", poll(2, 0)).get(5, TimeUnit.SECONDS);
        assertThat(drainingReply.claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("held-drain");
        verify(placements, never()).findClaimCandidates(anyInt());

        // Lifting operator drain resumes new claim admission.
        when(audit.isHarnessDraining("pod-b")).thenReturn(false);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of(new Candidate(fresh, true)));
        when(placements.claim("t", "fresh-after-resume", fresh, "pod-b", "boot-b"))
                .thenReturn(claim("fresh-after-resume", 3));
        when(harness.claimLoad("t", "fresh-after-resume", claim("fresh-after-resume", 3).placement()))
                .thenReturn(Map.of("sessionId", "fresh-after-resume"));

        var resumedReply = work.poll("test-token", poll(2, 0)).get(5, TimeUnit.SECONDS);
        assertThat(resumedReply.claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("fresh-after-resume");
    }

    @Test
    void aHeldClaimWhoseLoadFailsDoesNotConsumeANewClaimSlot() throws Exception {
        var held = claim("held", 4);
        var live = placement("live", 2);
        var released = placement("released", 5);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(placements.findClaimCandidates(100))
                .thenReturn(List.of(new Candidate(live, true), new Candidate(released, true)));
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
        var woken = placement("woken", 2);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of()).thenReturn(List.of(new Candidate(woken, true)));
        when(placements.claim("t", "woken", woken, "pod-b", "boot-b")).thenReturn(claim("woken", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());

        var pending = work.poll("test-token", poll(1, 20_000));
        verify(placements, timeout(1_000)).findClaimCandidates(100);
        demand.run();

        assertThat(pending.get(400, TimeUnit.MILLISECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("woken");
    }

    @Test
    void aPollerClaimsANeverPlacedSessionWithoutALoadAndLendsItsCapabilities() throws Exception {
        var unplaced = new Placement("t", "fresh", "ws", null, null, 0, "UNASSIGNED");
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of(new Candidate(unplaced, false)));
        when(placements.claim("t", "fresh", unplaced, "pod-b", "boot-b")).thenReturn(
                new Claim(new Placement("t", "fresh", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false));
        var capabilities = JSON.readTree("{\"v\":1,\"features\":[\"x\"]}");

        var reply = work.poll("test-token", new HarnessWorkPoll.Poll(
                "pod-b", "boot-b", DIGEST, FEATURES, 1, 0, capabilities)).get(5, TimeUnit.SECONDS);

        assertThat(reply.claims()).containsExactly(new HarnessWorkPoll.ClaimOffer("t", "fresh", 1, 99, null));
        verify(harness, never()).claimLoad(any(), any(), any());
        verify(harness).recordHolderPoller("pod-b", "boot-b",
                "{\"v\":1,\"features\":[\"x\"]}".getBytes(StandardCharsets.UTF_8));
    }

    @Test
    void claimsASessionPendingCloseWithoutALoadAndSkipsAFencedOrContendedOne() throws Exception {
        var lifecycle = new LifecycleClaim("close", "CLOSE", 7, "worker", 1);
        var fenced = placement("fenced", 2);
        var contended = placement("contended", 2);
        var closing = placement("closing", 2);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of(
                new Candidate(fenced, false, lifecycle), new Candidate(contended, false, lifecycle),
                new Candidate(closing, false, lifecycle)));
        when(placements.claimForLifecycle(fenced, lifecycle, "pod-b", "boot-b")).thenThrow(
                new ManagedAgentException(409, "workspace_lifecycle_claim_fenced", "The claim moved."));
        when(placements.claimForLifecycle(contended, lifecycle, "pod-b", "boot-b")).thenThrow(
                new ManagedAgentException(503, "tenant_guard_contended", "A tenant guard is held."));
        when(placements.claimForLifecycle(closing, lifecycle, "pod-b", "boot-b")).thenReturn(
                new Claim(new Placement("t", "closing", "ws", "pod-b", "boot-b", 3, "ACTIVE"), 99, false));

        var reply = work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS);

        assertThat(reply.claims()).containsExactly(new HarnessWorkPoll.ClaimOffer("t", "closing", 3, 99, null));
        verify(harness, never()).claimLoad(any(), any(), any());
        verify(placements, never()).claim(any(), any(), any(), any(), any());
    }

    @Test
    void anotherPollClaimsOnlyAfterTheClaimingOneEndsAndIsWokenThen() throws Exception {
        // Keep the second poll fresh regardless of scheduling; stale-poll hand-back is tested separately.
        work.shutdown();
        work = new HarnessWorkPoll(placements, requests, boots, harness, properties, () -> 0L);
        when(harness.acceptsWorkPullClaims("pod-c", "boot-c")).thenReturn(true);
        when(harness.acceptsWorkPullReoffers("pod-c", "boot-c")).thenReturn(true);
        var one = placement("one", 2);
        var two = placement("two", 5);
        var claimedOne = new AtomicBoolean();
        when(placements.findClaimCandidates(100)).thenAnswer(call -> claimedOne.get()
                ? List.of(new Candidate(two, true))
                : List.of(new Candidate(one, true), new Candidate(two, true)));
        when(harness.claimLoad(eq("t"), anyString(), any()))
                .thenAnswer(call -> Map.of("sessionId", call.getArgument(1)));
        var claiming = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        when(placements.claim("t", "one", one, "pod-b", "boot-b")).thenAnswer(call -> {
            claiming.countDown();
            assertThat(release.await(5, TimeUnit.SECONDS)).isTrue();
            claimedOne.set(true);
            return claim("one", 3);
        });
        when(placements.claim("t", "one", one, "pod-c", "boot-c"))
                .thenThrow(new ManagedAgentException(409, "harness_owner_still_live", "live"));
        when(placements.claim("t", "two", two, "pod-c", "boot-c")).thenReturn(
                new Claim(new Placement("t", "two", "ws", "pod-c", "boot-c", 6, "ACTIVE"), 99, true));

        var first = work.poll("test-token", poll(1, 20_000));
        CompletableFuture<HarnessWorkPoll.Reply> second;
        try {
            assertThat(claiming.await(5, TimeUnit.SECONDS)).isTrue();
            second = work.poll("test-token",
                    new HarnessWorkPoll.Poll("pod-c", "boot-c", DIGEST, FEATURES, 1, 20_000, CAPABILITIES));
            // Delivery follows the claim attempt; the second poll has now skipped the busy claimer.
            verify(requests, timeout(2_000)).deliver("boot-c", 32, 16L << 20, null);
            assertThat(second).isNotDone();
        } finally {
            release.countDown();
        }

        assertThat(first.get(2, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("one");
        // Well before its own five-second recheck.
        assertThat(second.get(2, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("two");
        verify(placements, never()).claim(eq("t"), eq("one"), any(), eq("pod-c"), eq("boot-c"));
    }

    @Test
    void aPollerSkipsEachSessionItDoesNotServeAndClaimsTheNext() throws Exception {
        var fresh = new Placement("t", "fresh", "ws", null, null, 0, "UNASSIGNED");
        var released = placement("released", 2);
        var closing = placement("closing", 2);
        var unchecked = placement("unchecked", 2);
        var served = new Placement("t", "served", "ws", null, null, 0, "UNASSIGNED");
        var lifecycle = new LifecycleClaim("close", "CLOSE", 7, "worker", 2);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of(new Candidate(fresh, false),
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
        when(placements.claim("t", "served", served, "pod-b", "boot-b")).thenReturn(
                new Claim(new Placement("t", "served", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false));

        var reply = work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS);

        assertThat(reply.claims()).containsExactly(new HarnessWorkPoll.ClaimOffer("t", "served", 1, 99, null));
        verify(placements).claim(any(), any(), any(), any(), any());
        verify(placements, never()).claimForLifecycle(any(), any(), any(), any());
        verify(harness, never()).claimLoad(any(), any(), any());
    }

    @Test
    void aChangedDemandMarkWakesAWaitingPollAndAnUnchangedOneNeverAgain() throws Exception {
        var woken = placement("woken", 2);
        var attempts = new AtomicInteger();
        var claimable = new AtomicBoolean();
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenAnswer(call -> {
            attempts.incrementAndGet();
            return claimable.get() ? List.of(new Candidate(woken, true)) : List.of();
        });
        when(placements.claim("t", "woken", woken, "pod-b", "boot-b")).thenReturn(claim("woken", 3));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        // Demand that no claim can satisfy keeps the mark, so it costs the waiting poll nothing after one look.
        var mark = new AtomicReference<>(new DemandMark(1, 10));
        var reads = new AtomicInteger();
        when(placements.unreservedDemand()).thenAnswer(call -> {
            reads.incrementAndGet();
            return mark.get();
        });

        var pending = work.poll("test-token", poll(1, 20_000));
        // Demand is read every 250 ms; its first read wakes the poll once.
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> assertThat(attempts).hasValue(2));
        int settledReads = reads.get();
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> {
            assertThat(reads.get()).isGreaterThanOrEqualTo(settledReads + 2);
            assertThat(attempts).hasValue(2);
        });
        assertThat(pending).isNotDone();

        // Demand recorded on another instance changes the mark.
        claimable.set(true);
        mark.set(new DemandMark(2, 20));
        assertThat(pending.get(5, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("woken");
    }

    @Test
    void aPlacementOnlyReofferWaitsForTheCallersCreate() throws Exception {
        var placed = new Claim(new Placement("t", "fresh", "ws", "pod-b", "boot-b", 1, "ACTIVE"), 99, false);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(placed));
        when(placements.findClaimCandidates(100)).thenReturn(List.of());
        var create = new Request("t", "fresh", "request-1", 1, 99,
                new Exchange("POST", "/session", Map.of("Content-Type", "application/json"), new byte[3]));
        var arrived = new AtomicBoolean();
        when(requests.deliver("boot-b", 32, 16L << 20, null))
                .thenAnswer(call -> arrived.get() ? List.of(create) : List.of());
        // The caller queued the create on another instance, so only the tick finds it here.
        when(requests.findPendingBoots(Set.of("boot-b"), Set.of()))
                .thenAnswer(call -> arrived.get() ? Set.of("boot-b") : Set.of());

        var pending = work.poll("test-token", poll(1, 20_000));
        Thread.sleep(700);
        assertThat(pending).isNotDone();
        arrived.set(true);

        var reply = pending.get(1, TimeUnit.SECONDS);
        assertThat(reply.claims()).containsExactly(new HarnessWorkPoll.ClaimOffer("t", "fresh", 1, 99, null));
        assertThat(reply.requests()).extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("request-1");
        verify(harness, never()).claimLoad(any(), any(), any());
    }

    @Test
    void aReofferWhoseLoadThePollerStartedWaitsForTheNextRequest() throws Exception {
        var held = claim("held", 4);
        when(placements.findReservedClaims("pod-b", "boot-b", 100)).thenReturn(List.of(held));
        when(harness.claimLoad("t", "held", held.placement())).thenReturn(Map.of("sessionId", "held"));
        var decision = new Request("t", "other", "request-1", 2, 99,
                new Exchange("POST", "/session/other/decision", Map.of(), new byte[3]));
        var arrived = new AtomicBoolean();
        when(requests.deliver("boot-b", 32, 16L << 20, null))
                .thenAnswer(call -> arrived.get() ? List.of(decision) : List.of());
        when(requests.findPendingBoots(Set.of("boot-b"), Set.of()))
                .thenAnswer(call -> arrived.get() ? Set.of("boot-b") : Set.of());

        // A claim at another epoch is not the one whose load started, so it answers at once.
        assertThat(work.poll("test-token", startedPoll(new HarnessWorkPoll.StartedClaim("t", "held", 3)))
                .get(1, TimeUnit.SECONDS).claims())
                .extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("held");

        var pending = work.poll("test-token", startedPoll(new HarnessWorkPoll.StartedClaim("t", "held", 4)));
        Thread.sleep(700);
        assertThat(pending).isNotDone();
        arrived.set(true);

        var reply = pending.get(1, TimeUnit.SECONDS);
        assertThat(reply.claims()).extracting(HarnessWorkPoll.ClaimOffer::sessionId).containsExactly("held");
        assertThat(reply.claims().getFirst().load()).containsEntry("sessionId", "held");
        assertThat(reply.requests()).extracting(HarnessWorkPoll.RequestItem::requestId).containsExactly("request-1");
    }

    @Test
    void aSessionWhoseLoadCannotBeBuiltIsNeverClaimed() throws Exception {
        var released = placement("released", 2);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(100)).thenReturn(List.of(new Candidate(released, true)));
        when(harness.claimLoad(any(), any(), any())).thenThrow(new IllegalStateException("not loadable"));

        assertThat(work.poll("test-token", poll(1, 0)).get(5, TimeUnit.SECONDS).claims()).isEmpty();
        verify(harness).claimLoad("t", "released",
                new Placement("t", "released", "ws", "pod-b", "boot-b", 3, "ACTIVE"));
        verify(placements, never()).claim(any(), any(), any(), any(), any());
    }

    @Test
    void anUnloadableCandidateDoesNotConsumeTheCandidateBatch() throws Exception {
        var unloadable = placement("unloadable", 2);
        var claimable = placement("claimable", 5);
        var unneeded = placement("unneeded", 8);
        when(placements.findClaimCandidates(100)).thenReturn(List.of(
                new Candidate(unloadable, true), new Candidate(claimable, true), new Candidate(unneeded, true)));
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
        var blocked = placement("blocked", 2);
        var queries = new AtomicInteger();
        var claimEntered = new CountDownLatch(1);
        var releaseClaim = new CountDownLatch(1);
        when(placements.findClaimCandidates(100))
                .thenAnswer(call -> queries.getAndIncrement() == 0 ? List.of(new Candidate(blocked, true)) : List.of());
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
                "pod-c", "boot-c", DIGEST, FEATURES, 1, 100, CAPABILITIES));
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
        // Claims run one at a time, so blocked re-offer reads are what can saturate the pool.
        var queries = new AtomicInteger();
        var claimsEntered = new CountDownLatch(4);
        var releaseClaims = new CountDownLatch(1);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenAnswer(call -> {
            claimsEntered.countDown();
            if (!releaseClaims.await(2, TimeUnit.SECONDS)) {
                throw new IllegalStateException("store release timed out");
            }
            return List.of();
        });
        when(placements.findClaimCandidates(100))
                .thenAnswer(call -> List.of(new Candidate(placement("blocked-" + queries.incrementAndGet(), 2), true)));
        when(harness.claimLoad(any(), any(), any())).thenReturn(Map.of());
        when(placements.claim(eq("t"), anyString(), any(), anyString(), anyString())).thenAnswer(call ->
                new Claim(new Placement("t", call.getArgument(1), "ws", call.getArgument(3), call.getArgument(4),
                        3, "ACTIVE"), 99, true));
        List<CompletableFuture<HarnessWorkPoll.Reply>> blockedPolls = new ArrayList<>();
        for (int process = 0; process < 5; process++) {
            blockedPolls.add(work.poll("test-token", new HarnessWorkPoll.Poll(
                    "pod-" + process, "boot-" + process, DIGEST, FEATURES, 1, 20_000, CAPABILITIES)));
        }
        assertThat(claimsEntered.await(1, TimeUnit.SECONDS)).isTrue();

        var sixth = work.poll("test-token", new HarnessWorkPoll.Poll(
                "pod-c", "boot-c", DIGEST, FEATURES, 1, 100, CAPABILITIES));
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
        var blocked = placement("blocked", 2);
        var queries = new AtomicInteger();
        var claimEntered = new CountDownLatch(1);
        var releaseClaim = new CountDownLatch(1);
        when(placements.findClaimCandidates(100))
                .thenAnswer(call -> queries.getAndIncrement() == 0 ? List.of(new Candidate(blocked, true)) : List.of());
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
    void aWakeRacingATickAttemptDoesNotRunConcurrentOffers() throws Exception {
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        // The first tick that reads the demand mark wakes the waiting poll.
        when(placements.unreservedDemand()).thenReturn(new DemandMark(1, 1));
        var woken = placement("woken", 2);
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
            return query == 1 ? List.of() : List.of(new Candidate(woken, true));
        });
        when(placements.claim("t", "woken", woken, "pod-b", "boot-b")).thenReturn(claim("woken", 3));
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
        var taken = placement("taken", 2);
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
            return committed.get() ? List.of() : List.of(new Candidate(taken, true));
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
        var pool = Executors.newFixedThreadPool(2);
        try {
            for (int round = 0; round < 2_000; round++) {
                var start = new CountDownLatch(1);
                var poll = new HarnessWorkPoll.Poll("pod-b", "boot-" + round, DIGEST, FEATURES, 1, 20_000, CAPABILITIES);
                var first = pool.submit(() -> {
                    start.await();
                    return work.poll("test-token", poll);
                });
                var second = pool.submit(() -> {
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
            pool.shutdownNow();
        }
    }

    @Test
    void stopReleasesOpenLongPollsBeforeWebServerGracefulShutdown() throws Exception {
        assertThat(work.getPhase()).isEqualTo(SmartLifecycle.DEFAULT_PHASE);
        assertThat(work.getPhase()).isGreaterThan(WebServerGracefulShutdownLifecycle.SMART_LIFECYCLE_PHASE);
        assertThat(work.isRunning()).isTrue();
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(anyInt())).thenReturn(List.of());

        var held = work.poll("test-token", poll(1, 20_000));
        assertThat(held).isNotDone();

        work.stop();

        assertThat(work.isRunning()).isFalse();
        assertThat(held.get(1, TimeUnit.SECONDS)).isEqualTo(HarnessWorkPoll.Reply.EMPTY);

        var afterStop = work.poll("test-token", poll(1, 20_000));
        assertThat(afterStop).isDone();
        assertThat(afterStop.get(1, TimeUnit.SECONDS)).isEqualTo(HarnessWorkPoll.Reply.EMPTY);
        assertThatThrownBy(() -> work.poll("wrong-token", poll(1, 0)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code").isEqualTo("harness_work_poller_refused");
    }

    @Test
    void pollsFromDifferentProcessesStayIndependent() {
        when(harness.acceptsWorkPullClaims(anyString(), anyString())).thenReturn(true);
        when(harness.acceptsWorkPullReoffers(anyString(), anyString())).thenReturn(true);
        when(placements.findReservedClaims(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(placements.findClaimCandidates(anyInt())).thenReturn(List.of());
        var first = work.poll("test-token", new HarnessWorkPoll.Poll(
                "pod-b", "boot-a", DIGEST, FEATURES, 1, 20_000, CAPABILITIES));
        var second = work.poll("test-token", poll(1, 20_000));

        assertThat(first).isNotDone();
        assertThat(second).isNotDone();
    }

    @Test
    void inboundWireRecordsIgnoreUnknownPropertiesUnderStrictObjectMapper() throws Exception {
        ObjectMapper strict = new ObjectMapper().enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES);

        String minimalPollJson = "{\"instanceId\":\"pod-b\",\"bootId\":\"boot-b\","
                + "\"capabilityDigest\":\"" + DIGEST + "\","
                + "\"features\":[\"work-pull/1\"],\"freeSlots\":2,\"freeImportSlots\":3,"
                + "\"waitMillis\":5000,\"capabilities\":{\"v\":1}}";
        HarnessWorkPoll.Poll minimalPoll = strict.readValue(minimalPollJson, HarnessWorkPoll.Poll.class);
        assertThat(minimalPoll.instanceId()).isEqualTo("pod-b");
        assertThat(minimalPoll.freeSlots()).isEqualTo(2);

        String pollJson = "{\"instanceId\":\"pod-b\",\"bootId\":\"boot-b\","
                + "\"capabilityDigest\":\"" + DIGEST + "\","
                + "\"features\":[\"work-pull/1\"],\"freeSlots\":2,\"waitMillis\":5000,"
                + "\"capabilities\":{\"v\":1},\"preparationSlots\":1,\"freeImportSlots\":3,"
                + "\"startedClaims\":[{\"tenantId\":\"t\",\"sessionId\":\"s\","
                + "\"placementEpoch\":4,\"futureClaimField\":true}],"
                + "\"turnSlots\":2,"
                + "\"suspension\":{\"cleanSuspensions\":1,\"futureMetric\":9},"
                + "\"futurePollField\":\"ignored\"}";
        HarnessWorkPoll.Poll decodedPoll = strict.readValue(pollJson, HarnessWorkPoll.Poll.class);
        assertThat(decodedPoll.instanceId()).isEqualTo("pod-b");
        assertThat(decodedPoll.bootId()).isEqualTo("boot-b");
        assertThat(decodedPoll.freeSlots()).isEqualTo(2);
        assertThat(decodedPoll.preparationSlots()).isEqualTo(1);
        assertThat(decodedPoll.turnSlots()).isEqualTo(2);
        assertThat(decodedPoll.startedClaims()).containsExactly(
                new HarnessWorkPoll.StartedClaim("t", "s", 4L));
        assertThat(decodedPoll.suspension().cleanSuspensions()).isEqualTo(1L);

        String replyJson = "{\"tenantId\":\"t\",\"instanceId\":\"pod-b\",\"bootId\":\"boot-b\","
                + "\"status\":200,\"headers\":{\"x-test\":\"1\"},\"body\":\"aGk=\","
                + "\"futureReplyField\":true}";
        HarnessWorkPoll.RequestReply decodedReply = strict.readValue(replyJson, HarnessWorkPoll.RequestReply.class);
        assertThat(decodedReply.tenantId()).isEqualTo("t");
        assertThat(decodedReply.status()).isEqualTo(200);
        assertThat(decodedReply.body()).isEqualTo("hi".getBytes(StandardCharsets.UTF_8));

        String refusalJson = "{\"tenantId\":\"t\",\"sessionId\":\"s\",\"placementEpoch\":7,"
                + "\"instanceId\":\"pod-b\",\"bootId\":\"boot-b\",\"futureReason\":\"skew\"}";
        HarnessWorkPoll.ClaimRefusal decodedRefusal = strict.readValue(refusalJson, HarnessWorkPoll.ClaimRefusal.class);
        assertThat(decodedRefusal.sessionId()).isEqualTo("s");
        assertThat(decodedRefusal.placementEpoch()).isEqualTo(7L);
    }

    private static HarnessWorkPoll.Poll preparationPoll(int preparationSlots, long waitMillis) {
        var features = new ArrayList<>(FEATURES);
        features.add(PackagePreparationLinks.FEATURE);
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, features, 0, waitMillis, CAPABILITIES,
                preparationSlots);
    }

    private static Request preparation(String requestId) {
        return new Request("t", null, requestId, 0, 99_000, new Exchange("POST", PackagePreparationLinks.PATH + "prepare",
                Map.of("content-type", "application/json", "x-qwen-harness-protocol-version", "1"),
                "{\"metadata\":{},\"source\":{\"byteLength\":3,\"sha256\":\"ab\"}}".getBytes(StandardCharsets.UTF_8)));
    }

    private static HarnessWorkPoll.Poll poll(int freeSlots, long waitMillis) {
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, freeSlots, waitMillis, CAPABILITIES);
    }

    private static HarnessWorkPoll.Poll turnPoll(int turnSlots, long waitMillis) {
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, 0, waitMillis, CAPABILITIES, 0, null,
                turnSlots);
    }

    private static HarnessWorkPoll.Poll startedPoll(HarnessWorkPoll.StartedClaim started) {
        return new HarnessWorkPoll.Poll("pod-b", "boot-b", DIGEST, FEATURES, 1, 20_000, CAPABILITIES, 0,
                List.of(started));
    }

    private static Placement placement(String session, long epoch) {
        return new Placement("t", session, "ws", "pod-a", "boot-a", epoch, "RELEASED");
    }

    private static Claim claim(String session, long epoch) {
        return new Claim(new Placement("t", session, "ws", "pod-b", "boot-b", epoch, "ACTIVE"), 99, true);
    }
}
