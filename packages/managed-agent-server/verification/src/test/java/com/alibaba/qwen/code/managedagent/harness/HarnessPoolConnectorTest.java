package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.LifecycleClaim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.BeanUtils;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.RETURNS_SELF;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HarnessPoolConnectorTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);

    @Test
    void vanishedAdmissionReselectsPlacementAndPassesAFreshRecoveryCall() {
        var placements = placementStore();
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var first = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var fresh = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        var current = new AtomicReference<>(first);
        when(placements.holder("tenant", "session")).thenAnswer(call -> new Holder(current.get(), true, true));
        var body = Map.<String, Object>of("kind", "submit_input");
        when(leafA.runChannelOperation("tenant", "session", body)).thenAnswer(call -> {
            current.set(fresh);
            throw new HarnessAttachmentLostFailure(null);
        });
        when(leafB.runChannelOperation("tenant", "session", body)).thenReturn(Map.of("accepted", true));
        var created = new AtomicInteger();
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(clientA, clientB);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, mock(HarnessRequestStore.class), () -> switch (created.getAndIncrement()) {
                    case 0 -> leaf();
                    case 1 -> leafA;
                    default -> leafB;
                })) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            assertThat(pool.runChannelOperation("tenant", "session", body)).containsEntry("accepted", true);
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafB).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().placement().getPlacementEpoch()).isEqualTo(2);
            assertThat(routed.getValue().placement().getInstanceId()).isEqualTo("b");
            assertThat(routed.getValue().recoveringAdmission()).isTrue();
            verify(leafA).runChannelOperation("tenant", "session", body);
            verify(leafB).runChannelOperation("tenant", "session", body);
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void publicChildAgentsUseTheNegotiatedContract(boolean supported) {
        var features = new ArrayList<>(List.of("event-ingest/1", "approval-selection/1"));
        if (supported) {
            features.add("public-child-agents/1");
        }
        String boot = UUID.randomUUID().toString();
        try (var pool = pool(placementStore())) {
            assertThat(pool.supportsPublicChildAgents()).isFalse();
            pool.recordHolderPoller("a", boot,
                    capabilities("a", boot, features, List.of("hosted-workspace-shell/1")));
            assertThat(pool.supportsPublicChildAgents()).isEqualTo(supported);
        }
    }

    @Test
    void publicChildAgentsRequireApprovalSelectionAndShellLifecycleV2() {
        String boot = UUID.randomUUID().toString();
        try (var pool = pool(placementStore())) {
            pool.recordHolderPoller("a", boot,
                    capabilities("a", boot, List.of("event-ingest/1", "public-child-agents/1"),
                            List.of("hosted-workspace-shell/1")));
            assertThat(pool.supportsPublicChildAgents()).isFalse();
        }
        try (var pool = pool(placementStore())) {
            pool.recordHolderPoller("a", boot,
                    capabilities("a", boot, List.of("event-ingest/1", "public-child-agents/1", "approval-selection/1"),
                            List.of()));
            assertThat(pool.supportsPublicChildAgents()).isFalse();
        }
    }

    @ParameterizedTest
    @MethodSource("filesLifecycleV2Cases")
    void filesLifecycleRidesTheNegotiatedV2ProfilesAndTheAvailabilityGate(
            List<String> profiles, boolean filesEnabled, boolean supported) {
        var settings = settings();
        settings.getHarness().setWorkspaceFilesEnabled(filesEnabled);
        String boot = UUID.randomUUID().toString();
        try (var pool = new HarnessPoolConnector(settings, placementStore(), mock(HarnessRequestStore.class),
                HarnessPoolConnectorTest::leaf, null, false)) {
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.FILES)).isFalse();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, List.of("event-ingest/1"), profiles));
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.FILES)).isEqualTo(supported);
            assertThat(pool.supportsLifecycle()).isEqualTo(supported);
        }
    }

    private static Stream<Arguments> filesLifecycleV2Cases() {
        return Stream.of(
                Arguments.of(List.of("hosted-workspace-files/1", "hosted-workspace-shell/1"), true, true),
                Arguments.of(List.of(), true, false),
                Arguments.of(List.of("hosted-workspace-files/1"), false, false));
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void personalMemoryUsesTheNegotiatedContract(boolean supported) {
        var features = new ArrayList<>(List.of("event-ingest/1"));
        if (supported) {
            features.add("session-memory/1");
        }
        String boot = UUID.randomUUID().toString();
        try (var pool = pool(placementStore())) {
            assertThat(pool.supportsPersonalMemory()).isFalse();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, features, List.of()));
            assertThat(pool.supportsPersonalMemory()).isEqualTo(supported);
        }
    }

    @Test
    void extensionCommandsKeepTheSavedHolderAndNegotiatedCapability() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        String ownerBoot = channelClient.capabilities().getBootId();
        when(channelClient.capabilities().getFeatures()).thenReturn(
                List.of("event-ingest/1", "session-extension-packages/1"));
        when(placements.holder("tenant", "held")).thenReturn(new Holder(
                new Placement("tenant", "held", "workspace", "b", ownerBoot, 2, "ACTIVE"), true, true));
        Map<String, Object> command = Map.of("operationId", "original");
        Map<String, Object> result = Map.of("phase", "active");
        when(channelLeaf.applyExtensions("tenant", "held", command)).thenReturn(result);
        when(channelLeaf.continueExtensionOperation("tenant", "held", "original", true)).thenReturn(result);
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            assertThat(pool.supportsSessionExtensions()).isFalse();
            pool.recordHolderPoller("b", ownerBoot,
                    capabilities("b", ownerBoot, "event-ingest/1", "session-extension-packages/1"));
            assertThat(pool.supportsSessionExtensions()).isTrue();
            assertThat(pool.applyExtensions("tenant", "held", command)).isEqualTo(result);
            assertThat(pool.continueExtensionOperation("tenant", "held", "original", true)).isEqualTo(result);
            verify(channelLeaf).applyExtensions("tenant", "held", command);
            verify(channelLeaf).continueExtensionOperation("tenant", "held", "original", true);
        }
    }

    @Test
    void mcpManagementForwardsToTheSessionsHolderAndChecksNegotiatedCapability() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        when(channelClient.capabilities().getFeatures()).thenReturn(
                List.of("event-ingest/1", "session-mcp-management/1"));
        when(placements.holder("tenant", "held")).thenReturn(new Holder(
                new Placement("tenant", "held", "workspace", "b", boot, 2, "ACTIVE"), true, true));
        var snapshot = Map.<String, Object>of("servers", List.of());
        var command = Map.<String, Object>of("action", "reload");
        var opResult = Map.<String, Object>of("operationId", "op-1", "state", "COMPLETED");
        when(channelLeaf.mcpManagement("tenant", "held")).thenReturn(snapshot);
        when(channelLeaf.manageMcp("tenant", "held", command)).thenReturn(opResult);
        when(channelLeaf.mcpManagementOperation("tenant", "held", "op-1")).thenReturn(opResult);
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            assertThat(pool.supportsMcpManagement()).isFalse();
            pool.recordHolderPoller("b", boot,
                    capabilities("b", boot, "event-ingest/1", "session-mcp-management/1"));
            assertThat(pool.supportsMcpManagement()).isTrue();
            assertThat(pool.mcpManagement("tenant", "held")).isEqualTo(snapshot);
            assertThat(pool.manageMcp("tenant", "held", command)).isEqualTo(opResult);
            assertThat(pool.mcpManagementOperation("tenant", "held", "op-1")).isEqualTo(opResult);
            verify(channelLeaf).mcpManagement("tenant", "held");
            verify(channelLeaf).manageMcp("tenant", "held", command);
            verify(channelLeaf).mcpManagementOperation("tenant", "held", "op-1");
        }
    }

    @Test
    void everyVerbRoutesThroughTheActiveHolderAndObservationNeverRecordsDemand() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("a");
        String boot = channelClient.capabilities().getBootId();
        var placement = new Placement("tenant", "session", "workspace", "a", boot, 1, "ACTIVE");
        var held = new AtomicReference<Holder>(new Holder(null, false, false));
        when(placements.holder("tenant", "session")).thenAnswer(call -> held.get());
        when(placements.get("tenant", "session")).thenAnswer(call -> held.get().placement());
        var attached = new HarnessConnector.AttachedSession("tenant", "session", "client-1", 1L);
        when(channelLeaf.attachedSessions()).thenReturn(List.of(attached));
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            assertThat(pool.inspectRecovery("tenant", "session", "prompt")).isNull();
            assertThat(pool.cachedRecoveryAttachment("tenant", "session")).isNull();
            assertThat(pool.attachedSessions()).isEmpty();
            verify(placements, never()).recordDemand(anyString(), anyString());

            held.set(new Holder(placement, true, true));
            pool.createOrLoad("tenant", "session", false);
            pool.submit("tenant", "session", "prompt", List.of(), DIGEST);
            pool.cancelOriginalTurn("tenant", "session", "prompt");
            pool.runAutomationOperation("tenant", "session", Map.of("kind", "fire_run"));
            pool.runMessageOperation("tenant", "session", Map.of("kind", "receive"));
            pool.runChannelOperation("tenant", "session", Map.of("kind", "submit_input"));
            pool.runChildOperation("tenant", "session", Map.of("kind", "dispatch"));
            pool.readContextCompression("tenant", "session", "operation");
            assertThat(pool.attachedSessions()).containsExactly(attached);
            verify(channelLeaf).createOrLoad("tenant", "session", false);
            verify(channelLeaf).submit("tenant", "session", "prompt", List.of(), DIGEST);
            verify(channelLeaf).cancelOriginalTurn("tenant", "session", "prompt");
            verify(channelLeaf).runAutomationOperation("tenant", "session", Map.of("kind", "fire_run"));
            verify(channelLeaf).runMessageOperation("tenant", "session", Map.of("kind", "receive"));
            verify(channelLeaf).runChannelOperation("tenant", "session", Map.of("kind", "submit_input"));
            verify(channelLeaf).runChildOperation("tenant", "session", Map.of("kind", "dispatch"));
            verify(channelLeaf).readContextCompression("tenant", "session", "operation");
        }
    }

    @Test
    void unattachedRecoveryReadsOnlyTheActiveOwnerAndRejectsAChangedPlacement() {
        var placements = placementStore();
        var leafB = leaf();
        var clientB = client("b");
        var session = new SessionRecord("tenant", "session", "qwen-code", null, "ACTIVE",
                null, null, 0, 0, 1, 1, null, 1);
        var original = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "a", UUID.randomUUID().toString(), 2, "ACTIVE");
        var saved = new AtomicReference<Holder>(new Holder(null, false, false));
        when(placements.holder("tenant", "session")).thenAnswer(call -> saved.get());
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get().placement());
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(clientB);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, leafB)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            assertThat(pool.inspectUnattachedRecovery(session, "prompt")).isNull();
            saved.set(new Holder(original, true, true));
            when(leafB.inspectUnattachedRecovery(session, "prompt")).thenAnswer(call -> {
                saved.set(new Holder(successor, true, true));
                return null;
            });
            assertThatThrownBy(() -> pool.inspectUnattachedRecovery(session, "prompt"))
                    .hasMessageContaining("No compatible Harness owner");
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafB).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().placement().getPlacementEpoch()).isEqualTo(original.epoch());
            verify(leafB).inspectUnattachedRecovery(session, "prompt");
        }
    }

    @Test
    void ownershipReleaseNeverTargetsASuccessorEpochAndReplaysReceipt() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("a");
        String boot = channelClient.capabilities().getBootId();
        var saved = new AtomicReference<>(new Placement("tenant", "session", "workspace", "a", boot, 2, "QUIESCING"));
        when(placements.holder("tenant", "session")).thenAnswer(call -> new Holder(saved.get(), true, true));
        when(placements.releaseReceipt("tenant", "session", 2, "operation")).thenReturn(null);
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            pool.releaseOwnership("tenant", "session", "operation", 2);
            verify(channelLeaf).releaseOwnership("tenant", "session", "operation", 2);
            saved.set(new Placement("tenant", "session", "workspace", "a", boot, 3, "ACTIVE"));
            assertThatThrownBy(() -> pool.releaseOwnership("tenant", "session", "operation", 2))
                    .hasMessageContaining("Original Harness placement");
            var receipt = Map.<String, Object>of("operationId", "operation", "placementEpoch", 2L, "state", "RELEASED");
            when(placements.releaseReceipt("tenant", "session", 2, "operation")).thenReturn(receipt);
            assertThat(pool.releaseOwnership("tenant", "session", "operation", 2)).isEqualTo(receipt);
            verify(channelLeaf, never()).releaseOwnership("tenant", "session", "operation", 3);
        }
    }

    @Test
    void rejectsUnboundConnectorAndDisabledSessionStore() {
        var settings = settings();
        settings.getSessionStore().setBindingKey("");
        assertThatThrownBy(() -> new HarnessPoolConnector(settings, placementStore(), mock(HarnessRequestStore.class),
                HarnessPoolConnectorTest::leaf, null, false))
                .hasMessageContaining("binding key");
        settings.getSessionStore().setBindingKey("binding-key-".repeat(4));
        settings.getSessionStore().setEnabled(false);
        assertThatThrownBy(() -> new HarnessPoolConnector(settings, placementStore(), mock(HarnessRequestStore.class),
                HarnessPoolConnectorTest::leaf, null, false))
                .hasMessageContaining("enabled Session Store");
    }

    @Test
    void aLapsedPullHolderIsUnreachableAndItsSessionWaitsForAClaim() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var held = new Placement("tenant", "session", "workspace", "a", UUID.randomUUID().toString(), 3, "ACTIVE");
        doReturn(new Holder(held, true, false)).when(placements).holder("tenant", "session");
        when(placements.recordDemand("tenant", "session")).thenReturn(1_000L);
        try (var pool = pool(placements, channelLeaf)) {
            assertThat(pool.pullHolderBoot("tenant", "session")).isNull();
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                    .isInstanceOf(HarnessClaimWait.class);
            verify(placements).recordDemand("tenant", "session");
            verify(channelLeaf, never()).recoverForWake(anyString(), anyString());
        }
    }

    @Test
    void aCallerThatSeesTheClaimWithinItsWaitProceedsThroughTheClaimersChannel() throws Throwable {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        var claimed = new Placement("tenant", "fresh", "workspace", "b", boot, 1, "ACTIVE");
        var committed = new AtomicBoolean();
        doAnswer(call -> committed.get() ? new Holder(claimed, true, true)
                : new Holder(null, false, false)).when(placements).holder("tenant", "fresh");
        when(placements.recordDemand("tenant", "fresh")).thenAnswer(call -> {
            committed.set(true);
            return 0L;
        });
        doAnswer(call -> committed.get() ? Set.of(new SessionKey("tenant", "fresh")) : Set.of())
                .when(placements).findLivePullHeld(any());
        // Virtual thread waits for the claim and proceeds through the holder channel.
        virtually(() -> {
            var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
            when(builder.build()).thenReturn(channelClient);
            try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                    var pool = pool(placements, channelLeaf)) {
                sdk.when(HostedHarnessClient::builder).thenReturn(builder);
                long started = System.nanoTime();
                pool.recoverForWake("tenant", "fresh");
                assertThat(System.nanoTime() - started).isLessThan(TimeUnit.MILLISECONDS.toNanos(1_000));
                verify(channelLeaf).recoverForWake("tenant", "fresh");
            }
        });

        // Platform thread wrapped in HarnessClaimWait.awaiting(...) also waits and proceeds.
        committed.set(false);
        var httpLeaf = leaf();
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, httpLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            HarnessClaimWait.awaiting(() -> {
                pool.recoverForWake("tenant", "fresh");
                return null;
            });
            verify(httpLeaf).recoverForWake("tenant", "fresh");
        }
    }

    @Test
    void aLivePullHolderIsReachedOnlyThroughOneChannelClientPerProcess() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
        doReturn(new Holder(held, true, true)).when(placements).holder("tenant", "session");
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);

            pool.recoverForWake("tenant", "session");
            pool.recoverForWake("tenant", "session");
            verify(channelLeaf, times(2)).recoverForWake("tenant", "session");
            verify(builder).httpClient(any(HarnessRequestChannel.class));
            verify(builder, times(1)).build();
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(channelLeaf, atLeastOnce()).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().sessionId()).isEqualTo("session");
            pool.clientFilesOperation("tenant", "session", Map.of("action", "unregister"));
            verify(channelLeaf).clientFilesOperation("tenant", "session", Map.of("action", "unregister"));
            assertThat(pool.pullHolderBoot("tenant", "session")).isEqualTo(boot);
            pool.pushEvents("tenant", "session", "turn", "prompt", "epoch", 4);
            verify(channelLeaf).pushEvents("tenant", "session", "turn", "prompt", "epoch", 4);

            // A holder that no longer owns anything gives its channel client back on cleanup.
            pool.cleanup();
            verify(channelLeaf).close();
        }
    }

    @Test
    void aCallThroughAChannelQueuesAnExchangeWhosePathNamesNoSessionOnTheCallsSession() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
        doReturn(new Holder(held, true, true)).when(placements).holder("tenant", "session");
        doReturn(held).when(placements).placementOf("b", boot, "session");
        var store = mock(HarnessRequestStore.class);
        var transport = new AtomicReference<HarnessRequestChannel>();
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.httpClient(any())).thenAnswer(call -> {
            transport.set(call.getArgument(0));
            return builder;
        });
        when(builder.build()).thenReturn(channelClient);
        var create = HttpRequest.newBuilder(URI.create("http://holder-channel.invalid/session"))
                .timeout(Duration.ofSeconds(1)).POST(HttpRequest.BodyPublishers.ofString("{\"sessionId\":\"session\"}"))
                .build();
        var outcome = new AtomicReference<Throwable>();
        doAnswer(call -> {
            try {
                transport.get().send(create, HttpResponse.BodyHandlers.discarding());
            } catch (IOException | InterruptedException | RuntimeException failure) {
                outcome.set(failure);
            }
            return null;
        }).when(channelLeaf).recoverForWake("tenant", "session");
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, store, () -> channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);

            pool.recoverForWake("tenant", "session");

            verify(store).enqueue(eq(held), anyString(), argThat(exchange -> "/session".equals(exchange.path())),
                    anyLong());
            assertThat(outcome.get()).isInstanceOf(HttpTimeoutException.class);
        }
    }

    @Test
    void offersWhatItsPollersHaveInCommonEachClaimsAndBuildsClaimLoad() {
        String bootA = UUID.randomUUID().toString();
        String bootB = UUID.randomUUID().toString();
        String bootC = UUID.randomUUID().toString();
        String bootD = UUID.randomUUID().toString();
        var channelLeaf = leaf();
        doReturn(Map.of("passiveManagedRuntimeRecovery", true)).when(channelLeaf).passiveWakeLoad("tenant", "session");
        try (var pool = pool(placementStore(), channelLeaf)) {
            assertThat(pool.awaitsContract()).isTrue();
            assertThat(pool.supportsEventIngest()).isFalse();

            // A document the SDK does not negotiate sets nothing and gets no claims.
            pool.recordHolderPoller("c", bootC, "{\"v\":1}".getBytes(StandardCharsets.UTF_8));
            assertThat(pool.awaitsContract()).isTrue();
            assertThat(pool.acceptsWorkPullClaims("c", bootC)).isFalse();
            // Nor does one that names another process.
            pool.recordHolderPoller("c", bootD, capabilities("c", bootC, "event-ingest/1"));
            assertThat(pool.awaitsContract()).isTrue();
            // Nor does one without the event ingest that a pull-held Turn requires.
            pool.recordHolderPoller("c", bootC, capabilities("c", bootC, "model-selection/1"));
            assertThat(pool.awaitsContract()).isTrue();
            assertThat(pool.acceptsWorkPullClaims("c", bootC)).isFalse();

            pool.recordHolderPoller("a", bootA, capabilities("a", bootA, "event-ingest/1", "model-selection/1"));
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.supportsEventIngest()).isTrue();
            assertThat(pool.supportsModelSelection()).isTrue();
            assertThat(pool.acceptsWorkPullClaims("a", bootA)).isTrue();
            assertThat(pool.acceptsWorkPullReoffers("a", bootA)).isTrue();

            var next = new Placement("tenant", "session", "workspace", "a", bootA, 4, "ACTIVE");
            assertThat(pool.claimLoad("tenant", "session", next))
                    .isEqualTo(Map.of("passiveManagedRuntimeRecovery", true));
            var built = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(channelLeaf).withPlacement(built.capture(), any());
            assertThat(built.getValue().placement().getInstanceId()).isEqualTo("a");
            assertThat(built.getValue().placement().getPlacementEpoch()).isEqualTo(4);

            pool.recordHolderPoller("b", bootB, capabilities("b", bootB, "event-ingest/1"));
            assertThat(pool.acceptsWorkPullClaims("b", bootB)).isTrue();
            assertThat(pool.acceptsWorkPullReoffers("b", bootB)).isTrue();
            assertThat(pool.acceptsWorkPullClaims("a", bootA)).isTrue();
            // A Session may land on either, so it is offered only what both can do.
            assertThat(pool.supportsModelSelection()).isFalse();
            assertThat(pool.supportsEventIngest()).isTrue();

            // The poller without it stops, and what the others have in common is offered again.
            stopsPolling(pool, bootB);
            pool.cleanup();
            assertThat(pool.acceptsWorkPullClaims("b", bootB)).isFalse();
            assertThat(pool.supportsModelSelection()).isTrue();
            // With no poller left, what they last offered stays.
            stopsPolling(pool, bootA);
            pool.cleanup();
            assertThat(pool.acceptsWorkPullClaims("a", bootA)).isFalse();
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.supportsModelSelection()).isTrue();
        }
    }

    @Test
    void twoServersThatSawDifferentVersionsFirstBothAcceptBoth() {
        String oldBoot = UUID.randomUUID().toString();
        String newBoot = UUID.randomUUID().toString();
        byte[] older = capabilities("old", oldBoot, "event-ingest/1", "model-selection/1");
        byte[] newer = capabilities("new", newBoot, "event-ingest/1", "model-selection/1", "plan-mode/1");
        try (var sawOldFirst = pool(placementStore()); var sawNewFirst = pool(placementStore())) {
            sawOldFirst.recordHolderPoller("old", oldBoot, older);
            sawNewFirst.recordHolderPoller("new", newBoot, newer);
            assertThat(sawOldFirst.supportsPlanMode()).isFalse();
            assertThat(sawNewFirst.supportsPlanMode()).isTrue();

            sawOldFirst.recordHolderPoller("new", newBoot, newer);
            sawNewFirst.recordHolderPoller("old", oldBoot, older);
            for (var pool : List.of(sawOldFirst, sawNewFirst)) {
                assertThat(pool.acceptsWorkPullClaims("old", oldBoot)).isTrue();
                assertThat(pool.acceptsWorkPullClaims("new", newBoot)).isTrue();
                assertThat(pool.supportsModelSelection()).isTrue();
                assertThat(pool.supportsPlanMode()).isFalse();
            }

            // The rollout ends: every poller is new, with no restart of either server.
            for (var pool : List.of(sawOldFirst, sawNewFirst)) {
                stopsPolling(pool, oldBoot);
                pool.cleanup();
                assertThat(pool.acceptsWorkPullClaims("new", newBoot)).isTrue();
                assertThat(pool.supportsPlanMode()).isTrue();
            }
        }
    }

    @Test
    void offersALifecycleProfileAndProtocolOnlyWhereEveryPollerHasThem() {
        String bootA = UUID.randomUUID().toString();
        String bootB = UUID.randomUUID().toString();
        var settings = settings();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        try (var pool = pool(settings, placementStore(), leaf())) {
            pool.recordHolderPoller("a", bootA, contractDocument("a", bootA,
                    "\"titleProtocolVersion\":1,\"lifecycleProtocolVersion\":1,\"lifecycleV2Profiles\":"
                            + "[\"hosted-workspace-files/1\",\"hosted-workspace-shell/1\"]",
                    "event-ingest/1", "hosted-workspace-external-files/1"));
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.SHELL)).isTrue();
            assertThat(pool.supportsFencedTitles()).isTrue();
            assertThat(pool.supportsSavedLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).isTrue();

            pool.recordHolderPoller("b", bootB, contractDocument("b", bootB,
                    "\"titleProtocolVersion\":2,\"lifecycleProtocolVersion\":2,\"lifecycleV2Profiles\":"
                            + "[\"hosted-workspace-files/1\"]",
                    "event-ingest/1", "hosted-workspace-external-files/1"));
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.FILES)).isTrue();
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.SHELL)).isFalse();
            assertThat(pool.supportsFencedTitles()).isFalse();
            assertThat(pool.supportsSavedLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).isFalse();
        }
    }

    @Test
    void reachesASessionHeldByAnotherVersionAndASilentHolderDelaysNoClaim() throws Throwable {
        var placements = placementStore();
        var channelLeaf = leaf();
        String newBoot = UUID.randomUUID().toString();
        var oldClient = client("old");
        String oldBoot = oldClient.capabilities().getBootId();
        when(oldClient.capabilities().getFeatures()).thenReturn(List.of("event-ingest/1"));
        var newClient = client("new");
        when(newClient.capabilities().getBootId()).thenReturn(newBoot);
        when(newClient.capabilities().getFeatures()).thenReturn(List.of("event-ingest/1", "plan-mode/1"));
        var held = new Placement("tenant", "held", "workspace", "old", oldBoot, 3, "ACTIVE");
        doReturn(new Holder(held, true, true)).when(placements).holder("tenant", "held");
        var next = new Placement("tenant", "fresh", "workspace", "new", newBoot, 1, "ACTIVE");
        when(channelLeaf.serves("tenant", "fresh", null)).thenReturn(true);
        var negotiating = new CountDownLatch(1);
        var answers = new CountDownLatch(1);
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        // The old holder, which polls another server, answers its negotiation only once it is allowed to.
        when(builder.build()).thenReturn(newClient).thenAnswer(call -> {
            negotiating.countDown();
            assertThat(answers.await(10, TimeUnit.SECONDS)).isTrue();
            return oldClient;
        }).thenReturn(newClient);
        try (var pool = pool(placements, channelLeaf)) {
            var recovered = new AtomicReference<Throwable>();
            var caller = new Thread(() -> {
                try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS)) {
                    sdk.when(HostedHarnessClient::builder).thenReturn(builder);
                    pool.recordHolderPoller("new", newBoot, "{\"v\":1}".getBytes(StandardCharsets.UTF_8));
                    pool.recoverForWake("tenant", "held");
                } catch (Throwable failure) {
                    recovered.set(failure);
                }
            });
            caller.start();
            assertThat(negotiating.await(10, TimeUnit.SECONDS)).isTrue();

            // This server knows only the new version, and the claim of another poller does not wait for the holder.
            assertThat(pool.supportsPlanMode()).isTrue();
            try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS)) {
                sdk.when(HostedHarnessClient::builder).thenReturn(builder);
                assertThat(pool.servesClaim(next, null)).isTrue();
            }
            answers.countDown();
            caller.join(10_000);
            assertThat(recovered.get()).isNull();
            verify(channelLeaf).recoverForWake("tenant", "held");
        }
    }

    @Test
    void claimsOnlyWhatThePollersOwnLeafServes() {
        var channelLeaf = leaf();
        String boot = UUID.randomUUID().toString();
        var next = new Placement("tenant", "session", "workspace", "a", boot, 1, "ACTIVE");
        var lifecycle = new LifecycleClaim("close", "CLOSE", 7, "worker", 2);
        when(channelLeaf.serves("tenant", "session", null)).thenReturn(true);
        try (var pool = pool(placementStore(), channelLeaf)) {
            // No poll, so nothing tells what it serves.
            assertThat(pool.servesClaim(next, null)).isFalse();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1"));
            assertThat(pool.servesClaim(next, null)).isTrue();
            assertThat(pool.servesClaim(next, lifecycle)).isFalse();
            verify(channelLeaf).serves("tenant", "session", lifecycle);
        }
    }

    @Test
    void recordsDemandForEverySessionWithoutALiveHolderAndNeverFallsBack() throws Throwable {
        var placements = placementStore();
        when(placements.get("tenant", "unreachable"))
                .thenReturn(new Placement("tenant", "unreachable", "workspace", "gone", "boot", 2, "ACTIVE"));
        when(placements.recordDemand(eq("tenant"), anyString())).thenReturn(90_000L);
        var demands = new AtomicInteger();
        try (var pool = pool(placements)) {
            pool.onClaimDemand(demands::incrementAndGet);
            for (String session : List.of("fresh", "unreachable")) {
                long started = System.nanoTime();
                assertThatThrownBy(() -> pool.recoverForWake("tenant", session))
                        .isInstanceOfSatisfying(HarnessClaimWait.class,
                                wait -> assertThat(wait.demandAgeMillis()).isGreaterThanOrEqualTo(90_000L));
                assertThat(System.nanoTime() - started).isLessThan(TimeUnit.MILLISECONDS.toNanos(1_000));
                verify(placements).recordDemand("tenant", session);
            }
            assertThat(demands).hasValue(2);
            // A virtual thread or awaiting caller waits up to 2s and adds elapsed wait to demand age.
            assertThatThrownBy(() -> virtually(() -> pool.recoverForWake("tenant", "fresh")))
                    .isInstanceOfSatisfying(HarnessClaimWait.class,
                            wait -> assertThat(wait.demandAgeMillis()).isGreaterThanOrEqualTo(91_900L));
            assertThatThrownBy(() -> HarnessClaimWait.awaiting(() -> {
                pool.recoverForWake("tenant", "fresh");
                return null;
            })).isInstanceOfSatisfying(HarnessClaimWait.class,
                    wait -> assertThat(wait.demandAgeMillis()).isGreaterThanOrEqualTo(91_900L));
        }
    }

    @Test
    void lifecycleWaitsForAClaimAndCloseReachesOnlyALiveHolder() {
        var placements = placementStore();
        var operation = new OperationRecord("tenant", "session", "close", OperationKind.CLOSE, "request", "PENDING",
                "ADMITTED", "LEASED", "ACTIVE", null, "worker", 7, 0, null, 1);
        when(placements.get("tenant", "session"))
                .thenReturn(new Placement("tenant", "session", "workspace", "gone", "boot", 2, "RELEASED"));
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        when(channelLeaf.closeSession("tenant", "session")).thenReturn(boot);
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);

            assertThatThrownBy(() -> pool.settleLifecycle(operation)).isInstanceOf(HarnessClaimWait.class);
            verify(placements).recordDemand("tenant", "session");
            // A close opens nothing: without a live holder it asks no Harness and records no demand.
            assertThat(pool.closeSession(operation)).isNull();
            verify(placements).recordDemand(anyString(), anyString());

            var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
            doReturn(new Holder(held, true, true)).when(placements).holder("tenant", "session");
            assertThat(pool.closeSession(operation)).isEqualTo(boot);
            verify(placements).recordDemand(anyString(), anyString());
            verify(channelLeaf, never()).settleLifecycle(any());
        }
    }

    @Test
    void aHoldersChannelSetsTheContractWhereNoPollerArrived() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        when(channelClient.capabilities().getFeatures()).thenReturn(List.of("event-ingest/1"));
        var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
        doReturn(new Holder(held, true, true)).when(placements).holder("tenant", "session");
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);

            pool.recoverForWake("tenant", "session");

            verify(channelLeaf).recoverForWake("tenant", "session");
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.supportsEventIngest()).isTrue();
        }
    }

    @Test
    void sideQueriesRunOnTheSessionsHolderThroughItsChannel() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        when(channelClient.capabilities().getFeatures()).thenReturn(List.of("event-ingest/1", "side-query/1"));
        var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
        doReturn(new Holder(held, true, true)).when(placements).holder("tenant", "session");
        var leafTarget = mock(HarnessConnector.SideQueryTarget.class);
        when(leafTarget.instanceId()).thenReturn("b");
        when(leafTarget.bootId()).thenReturn(boot);
        when(leafTarget.submit(Map.of("queryId", "q"))).thenReturn(Map.of("queryId", "q", "active", true));
        when(channelLeaf.prepareSideQuery("tenant", "session")).thenReturn(leafTarget);
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            assertThat(pool.supportsSideQueries()).isFalse();
            pool.recordHolderPoller("b", boot, capabilities("b", boot, "event-ingest/1", "side-query/1"));
            assertThat(pool.supportsSideQueries()).isTrue();

            var target = pool.prepareSideQuery("tenant", "session");
            assertThat(target.instanceId()).isEqualTo("b");
            assertThat(target.bootId()).isEqualTo(boot);
            assertThat(target.submit(Map.of("queryId", "q"))).containsEntry("active", true);
            target.status("q", Map.of());
            target.cancel("q", Map.of());
            verify(leafTarget).status("q", Map.of());
            verify(leafTarget).cancel("q", Map.of());
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(channelLeaf, times(3)).withPlacement(routed.capture(), any());
            assertThat(routed.getAllValues()).allSatisfy(call -> {
                assertThat(call.sessionId()).isEqualTo("session");
                assertThat(call.placement().getPlacementEpoch()).isEqualTo(3);
            });
            verify(placements, never()).recordDemand(anyString(), anyString());
        }
    }

    @Test
    void claimsASessionForARegistrationButNotForAnUnregistration() {
        var placements = placementStore();
        try (var pool = pool(placements)) {
            assertThatThrownBy(() -> pool.clientFilesOperation("tenant", "released", Map.of("action", "unregister")))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("client_files_relay_unavailable");
            verify(placements, never()).recordDemand(anyString(), anyString());

            assertThatThrownBy(() -> pool.clientFilesOperation("tenant", "released", Map.of("action", "register")))
                    .isInstanceOf(HarnessClaimWait.class);
            verify(placements).recordDemand("tenant", "released");
        }
    }

    @Test
    void clientFilesCapabilityFollowsTheSessionsProfile() {
        var leaf = leaf();
        var session = new SessionRecord("tenant", "session", "qwen-code", "title", "ACTIVE",
                null, null, 0, 0, 1, 1, null, 1);
        try (var pool = pool(placementStore(), leaf)) {
            when(leaf.clientFilesProfile(session)).thenReturn(true);
            assertThat(pool.supportsClientFiles(session)).isFalse();
            String boot = UUID.randomUUID().toString();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1", "client-files/1"));
            assertThat(pool.supportsClientFiles(session)).isTrue();
            when(leaf.clientFilesProfile(session)).thenReturn(false);
            assertThat(pool.supportsClientFiles(session)).isFalse();
            verify(leaf, never()).supportsClientFiles(any(SessionRecord.class));
        }
    }

    @Test
    void preparesPackagesOnlyThroughLinksAPollerAdvertises() {
        var requests = mock(HarnessRequestStore.class);
        var pool = pool(placementStore(), requests, HarnessPoolConnectorTest::leaf);
        try (pool) {
            String boot = UUID.randomUUID().toString();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1",
                    "managed-package-preparation/1", "managed-package-preparation-link/1"));
            // One capable poller is enough: the work poll gives the item to no other.
            String olderBoot = UUID.randomUUID().toString();
            pool.recordHolderPoller("b", olderBoot, capabilities("b", olderBoot, "event-ingest/1"));
            // Without object storage there are no links, so nothing can prepare.
            assertThat(pool.supportsPackagePreparation()).isFalse();
            for (Runnable call : List.<Runnable>of(
                    () -> pool.preparePackage(Map.of("tenantId", "tenant"), InputStream.nullInputStream()),
                    () -> pool.inspectPackage(Map.of("tenantId", "tenant"), InputStream.nullInputStream()),
                    () -> pool.previewPackage(Map.of("tenantId", "tenant"),
                            new ByteArrayInputStream(new byte[1])))) {
                assertThatThrownBy(call::run).isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                    assertThat(failure.getStatus()).isEqualTo(503);
                    assertThat(failure.getCode()).isEqualTo("package_preparation_unavailable");
                });
            }

            pool.usePackagePreparationLinks(mock(ToolPublicationObjectStore.class), 1);
            assertThat(pool.supportsPackagePreparation()).isTrue();
            // The item goes to the shared queue; no poller takes it here, so it fails as unavailable.
            assertThatThrownBy(() -> pool.previewPackage(Map.of("tenantId", "tenant"),
                    new ByteArrayInputStream(new byte[1])))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            failure -> assertThat(failure.getStatus()).isEqualTo(503));
            verify(requests).enqueueUnaddressed(eq("tenant"), anyString(), any(), anyLong());
        }
        assertThatThrownBy(() -> pool.previewPackage(Map.of("tenantId", "tenant"),
                new ByteArrayInputStream(new byte[1])))
                .isInstanceOf(ManagedAgentException.class);
        verify(requests, times(1)).enqueueUnaddressed(anyString(), anyString(), any(), anyLong());
    }

    @Test
    void withoutTheLinkFeatureDoesNotPrepareEvenWithLinks() {
        try (var pool = pool(placementStore())) {
            pool.usePackagePreparationLinks(mock(ToolPublicationObjectStore.class), 1);
            String boot = UUID.randomUUID().toString();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1",
                    "managed-package-preparation/1"));
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.supportsPackagePreparation()).isFalse();
        }
    }

    @Test
    void acceptsPackagePreparationOnlyFromNegotiatedLinkPollers() {
        String missing = UUID.randomUUID().toString();
        String invalid = UUID.randomUUID().toString();
        String linkOnly = UUID.randomUUID().toString();
        String noLink = UUID.randomUUID().toString();
        String capable = UUID.randomUUID().toString();
        try (var pool = pool(placementStore())) {
            assertThat(pool.acceptsPackagePreparation("a", missing)).isFalse();
            pool.recordHolderPoller("a", invalid, "{\"v\":1}".getBytes(StandardCharsets.UTF_8));
            pool.recordHolderPoller("a", linkOnly, capabilities("a", linkOnly, "event-ingest/1",
                    "managed-package-preparation-link/1"));
            pool.recordHolderPoller("a", noLink, capabilities("a", noLink, "event-ingest/1",
                    "managed-package-preparation/1"));
            pool.recordHolderPoller("a", capable, capabilities("a", capable, "event-ingest/1",
                    "managed-package-preparation/1", "managed-package-preparation-link/1"));

            assertThat(pool.acceptsPackagePreparation("a", invalid)).isFalse();
            assertThat(pool.acceptsPackagePreparation("a", linkOnly)).isFalse();
            assertThat(pool.acceptsPackagePreparation("a", noLink)).isFalse();
            assertThat(pool.acceptsPackagePreparation("a", capable)).isTrue();
        }
    }

    @Test
    void concurrentChannelCreationAfterLockEvictionClosesTheRedundantChannel() throws Exception {
        var placements = placementStore();
        var profileLeaf = leaf();
        var firstLeaf = leaf();
        var secondLeaf = leaf();
        when(firstLeaf.serves("tenant", "session", null)).thenReturn(true);
        when(secondLeaf.serves("tenant", "session", null)).thenReturn(true);
        String boot = UUID.randomUUID().toString();
        var firstEntered = new CountDownLatch(1);
        var releaseFirst = new CountDownLatch(1);
        var createdLeaves = new AtomicInteger();
        var placement = new Placement("tenant", "session", "workspace", "a", boot, 1, "ACTIVE");
        var executor = Executors.newFixedThreadPool(2);
        try (var pool = new HarnessPoolConnector(settings(), placements, mock(HarnessRequestStore.class),
                () -> {
                    int call = createdLeaves.getAndIncrement();
                    if (call == 0) {
                        return profileLeaf;
                    }
                    if (call == 1) {
                        firstEntered.countDown();
                        try {
                            assertThat(releaseFirst.await(5, TimeUnit.SECONDS)).isTrue();
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                            throw new AssertionError(interrupted);
                        }
                        return firstLeaf;
                    }
                    return secondLeaf;
                }, null, false)) {
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1"));

            var first = executor.submit(() -> pool.servesClaim(placement, null));
            assertThat(firstEntered.await(5, TimeUnit.SECONDS)).isTrue();
            ((Map<?, ?>) ReflectionTestUtils.getField(pool, "channelLocks")).clear();
            var second = executor.submit(() -> pool.servesClaim(placement, null));
            assertThat(second.get(5, TimeUnit.SECONDS)).isTrue();
            releaseFirst.countDown();
            assertThat(first.get(5, TimeUnit.SECONDS)).isTrue();

            verify(firstLeaf).close();
            verify(firstLeaf, never()).serves(any(), any(), any());
            verify(secondLeaf, never()).close();
            verify(secondLeaf, times(2)).serves("tenant", "session", null);
        } finally {
            executor.shutdownNow();
        }
    }

    @Test
    void unclaimedDemandAgeDelegatesWhileOpenAndReturnsNullAfterClose() {
        var placements = placementStore();
        when(placements.unclaimedDemandAgeMillis("tenant", "session")).thenReturn(4_200L);
        var pullPool = pool(placements);
        try (pullPool) {
            assertThat(pullPool.unclaimedDemandAgeMillis("tenant", "session")).isEqualTo(4_200L);
            verify(placements).unclaimedDemandAgeMillis("tenant", "session");
        }
        assertThat(pullPool.unclaimedDemandAgeMillis("tenant", "session")).isNull();
        verify(placements, times(1)).unclaimedDemandAgeMillis("tenant", "session");
    }

    @Test
    void streamsAreUnsupported() {
        try (var pool = pool(placementStore())) {
            assertThatThrownBy(() -> pool.stream("tenant", "session", 0, "epoch"))
                    .isInstanceOf(UnsupportedOperationException.class);
            assertThatThrownBy(() -> pool.observeStream("tenant", "session", "boot", 0L, "epoch"))
                    .isInstanceOf(UnsupportedOperationException.class);
        }
    }

    private static HarnessPoolConnector pool(JdbcHarnessPlacementStore placements) {
        return pool(placements, leaf());
    }

    private static HarnessPoolConnector pool(JdbcHarnessPlacementStore placements, QwenHostedHarnessConnector leaf) {
        return pool(settings(), placements, leaf);
    }

    private static HarnessPoolConnector pool(ManagedAgentProperties settings, JdbcHarnessPlacementStore placements,
            QwenHostedHarnessConnector leaf) {
        return new HarnessPoolConnector(settings, placements, mock(HarnessRequestStore.class), () -> leaf, null, false);
    }

    private static HarnessPoolConnector pool(JdbcHarnessPlacementStore placements, HarnessRequestStore requests,
            Supplier<QwenHostedHarnessConnector> factory) {
        return new HarnessPoolConnector(settings(), placements, requests, factory, null, false);
    }

    /** Ages this boot's last poll past the window in which its document counts. */
    private static void stopsPolling(HarnessPoolConnector pool, String boot) {
        @SuppressWarnings("unchecked")
        var pollers = (Map<Object, Object>) ReflectionTestUtils.getField(pool, "holderPollers");
        pollers.replaceAll((owner, polled) -> {
            if (!owner.toString().contains(boot)) {
                return polled;
            }
            var constructor = polled.getClass().getDeclaredConstructors()[0];
            constructor.setAccessible(true);
            return BeanUtils.instantiateClass(constructor, ReflectionTestUtils.invokeMethod(polled, "document"),
                    System.nanoTime() - TimeUnit.SECONDS.toNanos(61),
                    ReflectionTestUtils.invokeMethod(polled, "contract"));
        });
    }

    private static byte[] capabilities(String instance, String boot, String... features) {
        return capabilities(instance, boot, List.of(features), List.of());
    }

    private static byte[] capabilities(String instance, String boot, List<String> features, List<String> profiles) {
        String featureJson = features.isEmpty() ? "" : "\"" + String.join("\",\"", features) + "\"";
        String profileJson = profiles.isEmpty() ? "" : "\"" + String.join("\",\"", profiles) + "\"";
        return ("{\"v\":1,\"features\":[\"hosted_harness_private_v1\",\"managed_session_journal_delta_v1\"],"
                + "\"transports\":[\"rest\"],\"hostedHarness\":{\"protocolVersions\":{\"current\":1,"
                + "\"supported\":[1]},\"bootId\":\"" + boot + "\",\"instanceId\":\"" + instance + "\","
                + "\"capabilityDigest\":\"" + DIGEST + "\",\"lifecycleV2Profiles\":[" + profileJson + "],"
                + "\"features\":[" + featureJson + "]}}").getBytes(StandardCharsets.UTF_8);
    }

    private static byte[] contractDocument(String instance, String boot, String versions, String... features) {
        return ("{\"v\":1,\"features\":[\"hosted_harness_private_v1\",\"managed_session_journal_delta_v1\"],"
                + "\"transports\":[\"rest\"],\"hostedHarness\":{\"protocolVersions\":{\"current\":1,"
                + "\"supported\":[1]},\"bootId\":\"" + boot + "\",\"instanceId\":\"" + instance + "\","
                + "\"capabilityDigest\":\"" + DIGEST + "\"," + versions + ",\"features\":[\""
                + String.join("\",\"", features)
                + "\"]}}").getBytes(StandardCharsets.UTF_8);
    }

    private interface Call {
        void run() throws Exception;
    }

    private static void virtually(Call call) throws Throwable {
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            executor.submit(() -> {
                call.run();
                return null;
            }).get();
        } catch (ExecutionException failure) {
            throw failure.getCause();
        }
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
                "holder-channel/1", "event-ingest/1", "first-placement/1"));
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
        return placements;
    }
}
