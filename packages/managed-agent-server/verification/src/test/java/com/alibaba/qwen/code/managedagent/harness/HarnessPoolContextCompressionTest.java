package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.HarnessContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.SharedContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.RETURNS_SELF;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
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
        var channelClient = client("pod-a");
        String boot = channelClient.capabilities().getBootId();
        var first = new Placement("tenant", "session", "workspace", "pod-a", boot, 1, "ACTIVE");
        var second = new Placement("tenant", "session", "workspace", "pod-a", boot, 2, "ACTIVE");
        var calls = new AtomicInteger();
        when(placements.holder("tenant", "session")).thenAnswer(call ->
                calls.getAndIncrement() == 0 ? new Holder(first, true, true) : new Holder(second, true, true));

        var channelLeaf = leaf();
        var prepared = new AtomicInteger();
        var body = Map.<String, Object>of("operationId", "op-1", "expectedCompactionRevision", 0);
        when(channelLeaf.prepareContextCompression("tenant", "session", body)).thenAnswer(call -> {
            if (prepared.getAndIncrement() == 0) {
                return (HarnessConnector.ContextCompressionSubmission) () -> {
                    throw new HarnessAttachmentLostFailure(new RuntimeException("hosted_session_not_found"));
                };
            }
            return (HarnessConnector.ContextCompressionSubmission) () -> Map.of("status", "pending");
        });

        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            var submission = pool.prepareContextCompression("tenant", "session", body);
            assertThat(submission.submit()).containsEntry("status", "pending");
            var poolCalls = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(channelLeaf, times(4)).withPlacement(poolCalls.capture(), any());
            assertThat(poolCalls.getAllValues().get(0).recoveringAdmission()).isFalse();
            assertThat(poolCalls.getAllValues().get(2).recoveringAdmission()).isTrue();
            assertThat(poolCalls.getAllValues().get(2).placement().getPlacementEpoch()).isEqualTo(2L);
        }
    }

    @Test
    void readContextCompressionReSelectsAfterAttachmentLoss() {
        var placements = placementStore();
        var channelClient = client("pod-a");
        String boot = channelClient.capabilities().getBootId();
        var placement = new Placement("tenant", "session", "workspace", "pod-a", boot, 1, "ACTIVE");
        when(placements.holder("tenant", "session")).thenReturn(new Holder(placement, true, true));

        var channelLeaf = leaf();
        var reads = new AtomicInteger();
        when(channelLeaf.readContextCompression("tenant", "session", "op-1")).thenAnswer(call -> {
            if (reads.getAndIncrement() == 0) {
                throw new HarnessAttachmentLostFailure(new RuntimeException("hosted_session_not_found"));
            }
            return Map.of("operationId", "op-1", "status", "running");
        });

        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            assertThat(pool.readContextCompression("tenant", "session", "op-1")).containsEntry("status", "running");
            verify(channelLeaf, times(2)).readContextCompression("tenant", "session", "op-1");
        }
    }

    private static HarnessPoolConnector pool(JdbcHarnessPlacementStore placements, QwenHostedHarnessConnector leaf) {
        return new HarnessPoolConnector(settings(), placements, mock(HarnessRequestStore.class), () -> leaf, null,
                false);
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
