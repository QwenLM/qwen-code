package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessPreparationFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.HarnessContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.SharedContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.session.ContextCompressionCoordinator;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayDeque;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Queue;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.RETURNS_SELF;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HarnessPoolContextCompressionTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);

    @Test
    void prepareContextCompressionRecordsDemandAndThrowsClaimWaitForReleasedSession() {
        var placements = placementStore();
        var released = new Placement("tenant", "session", "workspace", "pod-a", "boot-a", 1, "RELEASED");
        when(placements.holder("tenant", "session")).thenReturn(new Holder(released, true, false));
        when(placements.recordDemand("tenant", "session")).thenReturn(4_200L);

        try (var pool = pool(placements, leaf())) {
            assertThatThrownBy(() -> pool.prepareContextCompression("tenant", "session",
                    Map.of("operationId", "op-1", "expectedCompactionRevision", 0)))
                    .isInstanceOfSatisfying(HarnessClaimWait.class,
                            wait -> assertThat(wait.demandAgeMillis()).isGreaterThanOrEqualTo(4_200L));
            verify(placements).recordDemand("tenant", "session");
        }
    }

    @Test
    void prepareContextCompressionReSelectsAndRetriesPassivelyAfterAttachmentLoss() {
        var placements = placementStore();
        var clientA = client("pod-a");
        var clientB = client("pod-b");
        String bootA = clientA.capabilities().getBootId();
        String bootB = clientB.capabilities().getBootId();
        var first = new Placement("tenant", "session", "workspace", "pod-a", bootA, 1, "ACTIVE");
        var second = new Placement("tenant", "session", "workspace", "pod-b", bootB, 2, "ACTIVE");
        var calls = new AtomicInteger();
        when(placements.holder("tenant", "session")).thenAnswer(call ->
                calls.getAndIncrement() == 0 ? new Holder(first, true, true) : new Holder(second, true, true));

        var leafA = leaf();
        var leafB = leaf();
        var body = Map.<String, Object>of("operationId", "op-1", "expectedCompactionRevision", 0);
        when(leafA.prepareContextCompression("tenant", "session", body)).thenReturn(() -> {
            throw new HarnessAttachmentLostFailure(new RuntimeException("hosted_session_not_found"));
        });
        when(leafB.prepareContextCompression("tenant", "session", body))
                .thenReturn(() -> Map.of("status", "pending"));

        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(clientA, clientB);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, leafA, leafB)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            var submission = pool.prepareContextCompression("tenant", "session", body);
            assertThat(submission.submit()).containsEntry("status", "pending");

            var callsA = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafA, times(2)).withPlacement(callsA.capture(), any());
            assertThat(callsA.getAllValues()).allSatisfy(call -> {
                assertThat(call.recoveringAdmission()).isFalse();
                assertThat(call.placement().getInstanceId()).isEqualTo("pod-a");
                assertThat(call.placement().getBootId()).isEqualTo(bootA);
                assertThat(call.placement().getPlacementEpoch()).isEqualTo(1L);
            });

            var callsB = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafB, times(2)).withPlacement(callsB.capture(), any());
            assertThat(callsB.getAllValues()).allSatisfy(call -> {
                assertThat(call.recoveringAdmission()).isTrue();
                assertThat(call.placement().getInstanceId()).isEqualTo("pod-b");
                assertThat(call.placement().getBootId()).isEqualTo(bootB);
                assertThat(call.placement().getPlacementEpoch()).isEqualTo(2L);
            });
        }
    }

    @Test
    void prepareContextCompressionWrapsRePreparationFailureAsPreExecution() {
        var placements = placementStore();
        var clientA = client("pod-a");
        var clientB = client("pod-b");
        var first = new Placement("tenant", "session", "workspace", "pod-a",
                clientA.capabilities().getBootId(), 1, "ACTIVE");
        var second = new Placement("tenant", "session", "workspace", "pod-b",
                clientB.capabilities().getBootId(), 2, "ACTIVE");
        var calls = new AtomicInteger();
        when(placements.holder("tenant", "session")).thenAnswer(call ->
                calls.getAndIncrement() == 0 ? new Holder(first, true, true) : new Holder(second, true, true));

        var leafA = leaf();
        var leafB = leaf();
        var body = Map.<String, Object>of("operationId", "op-1", "expectedCompactionRevision", 0);
        when(leafA.prepareContextCompression("tenant", "session", body)).thenReturn(() -> {
            throw new HarnessAttachmentLostFailure(new RuntimeException("hosted_session_not_found"));
        });
        var unsupported = new ManagedAgentException(409, "unsupported_feature", "compression unavailable");
        when(leafB.prepareContextCompression("tenant", "session", body)).thenThrow(unsupported);

        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(clientA, clientB);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, leafA, leafB)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            var submission = pool.prepareContextCompression("tenant", "session", body);
            assertThatThrownBy(submission::submit)
                    .isInstanceOfSatisfying(HarnessPreparationFailure.class,
                            wrapped -> assertThat(wrapped.failure()).isSameAs(unsupported));
        }
    }

    @Test
    void prepareContextCompressionThroughSdkBoundaryPreservesRawSdk5xxRePrepareFailure() {
        var raw503 = rawSdkHttp(503, "unavailable");
        assertThat(HarnessSdkValues.runtime(new HarnessPreparationFailure(raw503)))
                .isInstanceOfSatisfying(HarnessPreparationFailure.class, wrapped ->
                        assertThat(wrapped.failure()).isInstanceOfSatisfying(HarnessHttpFailure.class,
                                http -> assertThat(http.getStatusCode()).isEqualTo(503)));

        var body = Map.<String, Object>of("operationId", "op-1", "expectedCompactionRevision", 0);
        Clock clock = Clock.fixed(Instant.ofEpochMilli(100_000L), ZoneOffset.UTC);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setClaimDeadline(Duration.ofSeconds(30));

        // 1. Before deadline: raw SDK 503 during re-prepare retries boundedly rather than parking RECOVERY_BLOCKED.
        var retryStore = runThroughSdkBoundary(body, clock, properties, 95_000L, raw503, null);
        verify(retryStore).retryContextCompressionPreparation(any(), anyString(), eq(101_000L));
        verify(retryStore, never()).awaitContextCompression(any(), anyString(), anyBoolean(), any(), anyLong());

        // 2. Past deadline: raw SDK 503 during re-prepare settles context_compression_unavailable.
        var settledStore = runThroughSdkBoundary(body, clock, properties, 60_000L, raw503, null);
        verify(settledStore).settleContextCompression(any(), anyString(), eq("failed"),
                eq(null), eq("context_compression_unavailable"));
        verify(settledStore, never()).awaitContextCompression(any(), anyString(), anyBoolean(), any(), anyLong());

        // 3. Control: raw SDK 503 thrown from the retried wire submit() itself stays RECOVERY_BLOCKED.
        var postWireStore = runThroughSdkBoundary(body, clock, properties, 95_000L, null,
                rawSdkHttp(503, "unavailable"));
        verify(postWireStore).awaitContextCompression(any(), anyString(), eq(false), eq(null), eq(101_000L));
        verify(postWireStore, never()).retryContextCompressionPreparation(any(), anyString(), anyLong());
        verify(postWireStore, never()).settleContextCompression(any(), anyString(), anyString(), any(), any());
    }

    private static DaemonHttpException rawSdkHttp(int status, String code) {
        var error = mock(DaemonHttpException.class);
        when(error.getMessage()).thenReturn("HTTP " + status + " " + code);
        when(error.getStatusCode()).thenReturn(status);
        when(error.getResponseBody()).thenReturn("{\"code\":\"" + code + "\"}");
        when(error.getBodyField("code")).thenReturn(code);
        when(error.getSuppressed()).thenReturn(new Throwable[0]);
        when(error.getStackTrace()).thenReturn(new StackTraceElement[0]);
        return error;
    }

    private static SessionLifecycleStore runThroughSdkBoundary(Map<String, Object> body, Clock clock,
            ManagedAgentProperties properties, long createdAt,
            RuntimeException rePrepareError, RuntimeException retriedSubmitError) {
        var placements = placementStore();
        var clientA = client("pod-a");
        var clientB = client("pod-b");
        var first = new Placement("tenant", "session", "workspace", "pod-a",
                clientA.capabilities().getBootId(), 1, "ACTIVE");
        var second = new Placement("tenant", "session", "workspace", "pod-b",
                clientB.capabilities().getBootId(), 2, "ACTIVE");
        var calls = new AtomicInteger();
        when(placements.holder("tenant", "session")).thenAnswer(call ->
                calls.getAndIncrement() == 0 ? new Holder(first, true, true) : new Holder(second, true, true));

        var leafA = leaf();
        var leafB = leaf();
        when(leafA.prepareContextCompression("tenant", "session", body)).thenReturn(() -> {
            throw new HarnessAttachmentLostFailure(new RuntimeException("hosted_session_not_found"));
        });
        if (rePrepareError != null) {
            when(leafB.prepareContextCompression("tenant", "session", body)).thenThrow(rePrepareError);
        } else {
            when(leafB.prepareContextCompression("tenant", "session", body)).thenReturn(() -> {
                throw retriedSubmitError;
            });
        }

        var store = mock(SessionLifecycleStore.class);
        var records = mock(ManagedExtensionRecordStore.class);
        var operation = new OperationRecord("tenant", "session", "op-1", OperationKind.CONTEXT_COMPRESSION,
                "digest", "RUNNING", "JAVA_DURABLE", "LEASED", "ACTIVE", null, "owner", 1, 1,
                null, null, null, null, 0, 0, null, null, null, createdAt);
        when(store.claimContextCompression(anyString(), anyString(), anyString(), anyString(), any()))
                .thenReturn(Optional.of(operation));
        when(store.contextCompressionRequest("tenant", "session", "op-1")).thenReturn(body);
        when(store.markContextCompressionSubmitted(eq(operation), anyString())).thenReturn(true);
        when(store.retryContextCompressionPreparation(eq(operation), anyString(), anyLong())).thenReturn(true);
        when(store.settleContextCompression(eq(operation), anyString(), anyString(), any(), any())).thenReturn(true);
        when(records.findRecord(anyString(), anyString(), anyString(), anyString())).thenReturn(Optional.empty());
        var executor = mock(ExecutorService.class);
        doAnswer(invocation -> {
            invocation.<Runnable>getArgument(0).run();
            return null;
        }).when(executor).execute(any());

        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(clientA, clientB);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, leafA, leafB)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            var coordinator = new ContextCompressionCoordinator(
                    store, records, new SdkHarnessBoundary(pool), executor, clock, properties);
            coordinator.dispatch("tenant", "session", "op-1");
        }
        return store;
    }

    @Test
    void prepareContextCompressionPropagatesSecondCodedNotFoundWithoutLooping() {
        var placements = placementStore();
        var clientA = client("pod-a");
        var clientB = client("pod-b");
        var first = new Placement("tenant", "session", "workspace", "pod-a",
                clientA.capabilities().getBootId(), 1, "ACTIVE");
        var second = new Placement("tenant", "session", "workspace", "pod-b",
                clientB.capabilities().getBootId(), 2, "ACTIVE");
        var calls = new AtomicInteger();
        when(placements.holder("tenant", "session")).thenAnswer(call ->
                calls.getAndIncrement() == 0 ? new Holder(first, true, true) : new Holder(second, true, true));

        var leafA = leaf();
        var leafB = leaf();
        var body = Map.<String, Object>of("operationId", "op-1", "expectedCompactionRevision", 0);
        var submissions = new AtomicInteger();
        when(leafA.prepareContextCompression("tenant", "session", body)).thenReturn(() -> {
            submissions.incrementAndGet();
            throw new HarnessAttachmentLostFailure(new RuntimeException("hosted_session_not_found"));
        });
        var secondNotFound = mock(HarnessHttpFailure.class);
        when(secondNotFound.getStatusCode()).thenReturn(404);
        when(secondNotFound.getErrorCode()).thenReturn("hosted_session_not_found");
        when(leafB.prepareContextCompression("tenant", "session", body)).thenReturn(() -> {
            submissions.incrementAndGet();
            throw secondNotFound;
        });

        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(clientA, clientB);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, leafA, leafB)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            var submission = pool.prepareContextCompression("tenant", "session", body);
            assertThatThrownBy(submission::submit).isSameAs(secondNotFound);
            assertThat(submissions).hasValue(2);
        }
    }

    @Test
    void readContextCompressionReSelectsAfterAttachmentLoss() {
        var placements = placementStore();
        var clientA = client("pod-a");
        var clientB = client("pod-b");
        String bootA = clientA.capabilities().getBootId();
        String bootB = clientB.capabilities().getBootId();
        var first = new Placement("tenant", "session", "workspace", "pod-a", bootA, 1, "ACTIVE");
        var second = new Placement("tenant", "session", "workspace", "pod-b", bootB, 2, "ACTIVE");
        var calls = new AtomicInteger();
        when(placements.holder("tenant", "session")).thenAnswer(call ->
                calls.getAndIncrement() == 0 ? new Holder(first, true, true) : new Holder(second, true, true));

        var leafA = leaf();
        var leafB = leaf();
        when(leafA.readContextCompression("tenant", "session", "op-1"))
                .thenThrow(new HarnessAttachmentLostFailure(new RuntimeException("hosted_session_not_found")));
        when(leafB.readContextCompression("tenant", "session", "op-1"))
                .thenReturn(Map.of("operationId", "op-1", "status", "running"));

        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(clientA, clientB);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, leafA, leafB)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            assertThat(pool.readContextCompression("tenant", "session", "op-1")).containsEntry("status", "running");
            var callA = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafA).withPlacement(callA.capture(), any());
            assertThat(callA.getValue().recoveringAdmission()).isFalse();
            assertThat(callA.getValue().placement().getPlacementEpoch()).isEqualTo(1L);

            var callB = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafB).withPlacement(callB.capture(), any());
            assertThat(callB.getValue().recoveringAdmission()).isTrue();
            assertThat(callB.getValue().placement().getInstanceId()).isEqualTo("pod-b");
            assertThat(callB.getValue().placement().getPlacementEpoch()).isEqualTo(2L);
        }
    }

    private static HarnessPoolConnector pool(JdbcHarnessPlacementStore placements,
            QwenHostedHarnessConnector... leaves) {
        Queue<QwenHostedHarnessConnector> queue = new ArrayDeque<>();
        queue.add(leaf()); // HarnessPoolConnector consumes one leaf up front for sessionProfiles.
        queue.addAll(List.of(leaves));
        return new HarnessPoolConnector(settings(), placements, mock(HarnessRequestStore.class),
                () -> queue.size() > 1 ? queue.remove() : queue.peek(), null, false);
    }

    private static QwenHostedHarnessConnector leaf() {
        var leaf = mock(QwenHostedHarnessConnector.class);
        doAnswer(call -> ((Supplier<?>) call.getArgument(1)).get()).when(leaf).withPlacement(any(), any());
        when(leaf.attachedSessions()).thenReturn(List.of());
        return leaf;
    }

    private static HostedHarnessClient client(String id) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(UUID.randomUUID().toString());
        when(capabilities.getInstanceId()).thenReturn(id);
        when(capabilities.getFeatures()).thenReturn(List.of(
                "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                "holder-channel/1", "event-ingest/1", "first-placement/1", "context-compression/1"));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of());
        return client;
    }

    private static ManagedAgentProperties settings() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        properties.getSessionStore().setBindingKey("binding-key-".repeat(4));
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setWorkspaceId("workspace");
        return properties;
    }

    private static JdbcHarnessPlacementStore placementStore() {
        var placements = mock(JdbcHarnessPlacementStore.class);
        when(placements.holder(anyString(), anyString())).thenReturn(new Holder(null, false, false));
        var stored = new AtomicReference<SharedContract>();
        when(placements.findContract(anyString())).thenAnswer(call -> stored.get());
        when(placements.observeContract(anyString(), any(HarnessContract.class), anyLong())).thenAnswer(call -> {
            HarnessContract offered = call.getArgument(1);
            return stored.updateAndGet(current -> current != null
                    ? current
                    : new SharedContract(offered, "h".repeat(64), 1L, true));
        });
        return placements;
    }
}
