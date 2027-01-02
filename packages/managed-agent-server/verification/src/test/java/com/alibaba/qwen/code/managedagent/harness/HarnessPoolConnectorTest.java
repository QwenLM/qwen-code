package com.alibaba.qwen.code.managedagent.harness;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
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
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.HarnessContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.LifecycleClaim;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.SharedContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.LongSupplier;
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
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HarnessPoolConnectorTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void vanishedAdmissionReselectsPlacementAndPassesAFreshRecoveryCall(boolean bound) {
        var placements = placementStore();
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        String registration = bound ? "registered" : null;
        var first = new Placement("tenant", "session", registration, "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var fresh = new Placement("tenant", "session", registration, "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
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
            verify(leafA).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().registeredWorkspaceId()).isEqualTo(registration);
            verify(leafB).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().placement().getPlacementEpoch()).isEqualTo(2);
            assertThat(routed.getValue().placement().getInstanceId()).isEqualTo("b");
            assertThat(routed.getValue().recoveringAdmission()).isTrue();
            assertThat(routed.getValue().registeredWorkspaceId()).isEqualTo(registration);
            verify(leafA).runChannelOperation("tenant", "session", body);
            verify(leafB).runChannelOperation("tenant", "session", body);
        }
    }

    @ParameterizedTest
    @CsvSource({"other, session", "tenant, other"})
    void placementScopeMismatchIsRejectedBeforeOpeningAChannel(String placedTenant, String placedSession) {
        var placements = placementStore();
        var client = client("a");
        var placement = new Placement(placedTenant, placedSession, "workspace", "a",
                client.capabilities().getBootId(), 1, "ACTIVE");
        when(placements.holder("tenant", "session")).thenReturn(new Holder(placement, true, true));
        var leaf = leaf();
        try (var pool = pool(placements, mock(HarnessRequestStore.class), () -> leaf)) {
            assertThatThrownBy(() -> pool.runChannelOperation("tenant", "session",
                    Map.of("kind", "submit_input")))
                    .isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                        assertThat(failure.getStatus()).isEqualTo(503);
                        assertThat(failure.getCode()).isEqualTo("harness_pool_unavailable");
                    });
            verify(leaf, never()).withPlacement(any(), any());
        }
    }

    @Test
    void pullChannelDisablesPerSessionSdkHeartbeats() {
        var placements = placementStore();
        var clientA = client("a");
        var owner = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        when(placements.holder("tenant", "session")).thenReturn(new Holder(owner, true, true));
        var leafA = leaf();
        var body = Map.<String, Object>of("kind", "submit_input");
        when(leafA.runChannelOperation("tenant", "session", body)).thenReturn(Map.of("accepted", true));
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(clientA);
        var properties = settings();
        var created = new AtomicInteger();
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = new HarnessPoolConnector(properties, placements, mock(HarnessRequestStore.class),
                        () -> created.getAndIncrement() == 0 ? leaf() : leafA, null, false)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            assertThat(pool.runChannelOperation("tenant", "session", body)).containsEntry("accepted", true);
            verify(builder).heartbeatInterval(Duration.ZERO);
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

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void externalPackageChildrenRequireTheirOwnNegotiatedToken(boolean supported) {
        var features = new ArrayList<>(List.of("event-ingest/1", "approval-selection/1", "public-child-agents/1"));
        if (supported) {
            features.add("external-workspace-package-children/1");
        }
        String boot = UUID.randomUUID().toString();
        try (var pool = pool(placementStore())) {
            var boundary = new SdkHarnessBoundary(pool);
            assertThat(boundary.supportsExternalPackageChildAgents()).isFalse();
            pool.recordHolderPoller("a", boot,
                    capabilities("a", boot, features, List.of("hosted-workspace-shell/1")));
            assertThat(boundary.supportsExternalPackageChildAgents()).isEqualTo(supported);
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
            pool.submit("tenant", "session", "prompt", List.of(), DIGEST, "turn", () -> true);
            pool.cancelOriginalTurn("tenant", "session", "prompt");
            pool.runAutomationOperation("tenant", "session", Map.of("kind", "fire_run"));
            pool.runMessageOperation("tenant", "session", Map.of("kind", "receive"));
            pool.runChannelOperation("tenant", "session", Map.of("kind", "submit_input"));
            pool.runChildOperation("tenant", "session", Map.of("kind", "dispatch"));
            pool.readContextCompression("tenant", "session", "operation");
            assertThat(pool.attachedSessions()).containsExactly(attached);
            verify(channelLeaf).createOrLoad("tenant", "session", false);
            verify(channelLeaf).submit(eq("tenant"), eq("session"), eq("prompt"), eq(List.of()), eq(DIGEST),
                    eq("turn"), any());
            verify(channelLeaf).cancelOriginalTurn("tenant", "session", "prompt");
            verify(channelLeaf).runAutomationOperation("tenant", "session", Map.of("kind", "fire_run"));
            verify(channelLeaf).runMessageOperation("tenant", "session", Map.of("kind", "receive"));
            verify(channelLeaf).runChannelOperation("tenant", "session", Map.of("kind", "submit_input"));
            verify(channelLeaf).runChildOperation("tenant", "session", Map.of("kind", "dispatch"));
            verify(channelLeaf).readContextCompression("tenant", "session", "operation");
        }
    }

    @Test
    void anIngestSubmissionKeepsItsQueuedExchangesRenewedOnlyWhileTheDispatchLeaseHolds() throws Exception {
        var placements = placementStore();
        var requests = mock(HarnessRequestStore.class);
        var channelLeaf = leaf();
        var channelClient = client("a");
        String boot = channelClient.capabilities().getBootId();
        var placement = new Placement("tenant", "session", "workspace", "a", boot, 1, "ACTIVE");
        when(placements.holder("tenant", "session")).thenReturn(new Holder(placement, true, true));
        when(placements.placementOf("a", boot, "session")).thenReturn(placement);
        Set<String> renewed = ConcurrentHashMap.newKeySet();
        when(requests.extendQueued(eq("tenant"), anyString())).thenAnswer(call -> renewed.add(call.getArgument(1)));
        when(requests.find(eq("tenant"), anyString())).thenAnswer(call -> renewed.contains(call.<String>getArgument(1))
                ? new HarnessRequestStore.Outcome(HarnessRequestStore.State.ANSWERED, true,
                        new HarnessRequestStore.Reply(202, Map.of(), null))
                : new HarnessRequestStore.Outcome(HarnessRequestStore.State.PENDING, false, null));
        when(requests.close(eq("tenant"), anyString()))
                .thenReturn(new HarnessRequestStore.Outcome(HarnessRequestStore.State.EXPIRED, false, null));
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        var transport = ArgumentCaptor.forClass(HttpClient.class);
        var prompt = HttpRequest.newBuilder(URI.create("http://holder-channel.invalid/session/session/prompt"))
                .timeout(Duration.ofMillis(400)).POST(HttpRequest.BodyPublishers.noBody()).build();
        // The leaf sends its prompt through the holder's channel, as the SDK client does.
        when(channelLeaf.submit(eq("tenant"), eq("session"), eq("prompt"), any(), eq(DIGEST), eq("turn"),
                any(BooleanSupplier.class))).thenAnswer(call -> {
                    verify(builder, atLeastOnce()).httpClient(transport.capture());
                    try {
                        return new HarnessConnector.Admission(
                                transport.getValue().send(prompt, HttpResponse.BodyHandlers.discarding()).statusCode(),
                                "epoch");
                    } catch (HttpTimeoutException lapsed) {
                        return new HarnessConnector.Admission(-1, "epoch");
                    }
                });
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, requests, () -> channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);

            assertThat(pool.submit("tenant", "session", "prompt", List.of(), DIGEST, "turn", () -> true)
                    .lastEventId()).isEqualTo(202);
            assertThat(renewed).hasSize(1);
            assertThat(pool.submit("tenant", "session", "prompt", List.of(), DIGEST, "turn", () -> false)
                    .lastEventId()).isEqualTo(-1);
            verify(requests, times(1)).extendQueued(eq("tenant"), anyString());
        }
    }

    @Test
    void onlyARecoveryReadForAViewShortensItsWaitForTheHolder() {
        var placements = placementStore();
        var requests = mock(HarnessRequestStore.class);
        var channelLeaf = leaf();
        var channelClient = client("a");
        String boot = channelClient.capabilities().getBootId();
        var placement = new Placement("tenant", "session", "workspace", "a", boot, 1, "ACTIVE");
        when(placements.holder("tenant", "session")).thenReturn(new Holder(placement, true, true));
        when(placements.placementOf("a", boot, "session")).thenReturn(placement);
        when(requests.find(eq("tenant"), anyString())).thenReturn(new HarnessRequestStore.Outcome(
                HarnessRequestStore.State.ANSWERED, true, new HarnessRequestStore.Reply(200, Map.of(), null)));
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        var transport = ArgumentCaptor.forClass(HttpClient.class);
        var status = HttpRequest.newBuilder(URI.create("http://holder-channel.invalid/session/session/status"))
                .timeout(Duration.ofSeconds(30)).GET().build();
        var evidence = new HarnessConnector.RecoveryStatus("ready", null, "prompt", true, true, true);
        // The leaf reads the status through the holder's channel, as the SDK client does.
        when(channelLeaf.inspectRecovery("tenant", "session", "prompt")).thenAnswer(call -> {
            verify(builder, atLeastOnce()).httpClient(transport.capture());
            transport.getValue().send(status, HttpResponse.BodyHandlers.discarding());
            return evidence;
        });
        var waited = ArgumentCaptor.forClass(Long.class);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, requests, () -> channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);

            var connector = new SdkHarnessBoundary(pool);
            assertThat(connector.inspectRecovery("tenant", "session", "prompt")).isEqualTo(evidence);
            assertThat(connector.confirmRecovery("tenant", "session", "prompt")).isEqualTo(evidence);

            verify(requests, times(2)).enqueue(eq(placement), anyString(), any(), waited.capture());
            assertThat(waited.getAllValues().getFirst()).isBetween(1L, 2_000L);
            assertThat(waited.getAllValues().getLast()).isEqualTo(30_000L);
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
        var recorder = new SpanRecorder();
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, httpLeaf)) {
            pool.configureTracer(recorder.tracer);
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            HarnessClaimWait.awaiting(() -> {
                pool.recoverForWake("tenant", "fresh");
                return null;
            });
            verify(httpLeaf).recoverForWake("tenant", "fresh");
        }
        assertThat(recorder.spans("managed_agent.turn.claim_wait")).hasSize(1);
        var claimSpan = recorder.spans("managed_agent.turn.claim_wait").getFirst();
        assertThat(SpanRecorder.attribute(claimSpan, "managed_agent.harness.instance_id")).isEqualTo("b");
        assertThat(SpanRecorder.attribute(claimSpan, "managed_agent.harness_instance_id")).isNull();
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
            pool.pushEvents("tenant", "session", boot, "turn", "prompt", "epoch", 4, Long.MAX_VALUE);
            verify(channelLeaf).pushEvents("tenant", "session", boot, "turn", "prompt", "epoch", 4, Long.MAX_VALUE);
            pool.observeTerminal("tenant", "session", "former-boot", "prompt");
            verify(channelLeaf, never()).observeTerminal(anyString(), anyString(), anyString(), anyString());
            pool.observeTerminal("tenant", "session", boot, "prompt");
            verify(channelLeaf).observeTerminal("tenant", "session", boot, "prompt");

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
            List<String> queued = new ArrayList<>();
            pool.onRequestQueued(queued::add);

            pool.recoverForWake("tenant", "session");

            verify(store).enqueue(eq(held), anyString(), argThat(exchange -> "/session".equals(exchange.path())),
                    anyLong());
            assertThat(queued).containsExactly(boot);
            // By default a channel client schedules no heartbeat exchanges.
            verify(builder, atLeastOnce()).heartbeatInterval(Duration.ZERO);
            verify(builder, never()).heartbeatInterval(argThat(interval -> !interval.isZero()));
            assertThat(outcome.get()).isInstanceOf(HttpTimeoutException.class);
        }
    }

    @Test
    void takesContractFromTheFirstPollerRejectsWeakerOrUnnegotiatedPollersAndBuildsClaimLoad() {
        String bootA = UUID.randomUUID().toString();
        String bootB = UUID.randomUUID().toString();
        String bootC = UUID.randomUUID().toString();
        String bootD = UUID.randomUUID().toString();
        String bootE = UUID.randomUUID().toString();
        var channelLeaf = leaf();
        doReturn(Map.of("passiveManagedRuntimeRecovery", true)).when(channelLeaf).passiveWakeLoad("tenant", "session");
        try (var pool = pool(placementStore(), channelLeaf)) {
            assertThat(pool.awaitsContract()).isTrue();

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
            assertThat(built.getValue().registeredWorkspaceId()).isEqualTo("workspace");

            // A weaker poller receives no claims or reoffers and never degrades the active contract.
            pool.recordHolderPoller("b", bootB, capabilities("b", bootB, "event-ingest/1"));
            assertThat(pool.acceptsWorkPullClaims("b", bootB)).isFalse();
            assertThat(pool.acceptsWorkPullReoffers("b", bootB)).isFalse();
            assertThat(pool.supportsModelSelection()).isTrue();
            // A matching or forward-compatible superset poller claims under the active contract.
            pool.recordHolderPoller("b", bootD, capabilities("b", bootD, "model-selection/1", "event-ingest/1"));
            assertThat(pool.acceptsWorkPullClaims("b", bootD)).isTrue();
            pool.recordHolderPoller("e", bootE,
                    capabilities("e", bootE, "event-ingest/1", "model-selection/1", "plan-mode/1"));
            assertThat(pool.acceptsWorkPullClaims("e", bootE)).isTrue();
            assertThat(pool.supportsPlanMode()).isFalse();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void modelReasoningFollowsItsOwnFeature(boolean supported) {
        String boot = UUID.randomUUID().toString();
        String feature = supported ? "model-reasoning/1" : "reasoning-effort/1";
        try (var pool = pool(placementStore(), leaf())) {
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1", "model-selection/1",
                    feature));
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.supportsModelReasoning()).isEqualTo(supported);
        }
    }

    @Test
    void rejectsPollersMissingLifecycleProfileOrMatchingProtocolVersion() {
        String bootA = UUID.randomUUID().toString();
        String bootB = UUID.randomUUID().toString();
        String bootC = UUID.randomUUID().toString();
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

            // Incompatible protocol versions and a missing profile are refused without degrading the active contract.
            pool.recordHolderPoller("b", bootB, contractDocument("b", bootB,
                    "\"titleProtocolVersion\":2,\"lifecycleProtocolVersion\":2,\"lifecycleV2Profiles\":"
                            + "[\"hosted-workspace-files/1\"]",
                    "event-ingest/1", "hosted-workspace-external-files/1"));
            assertThat(pool.acceptsWorkPullClaims("b", bootB)).isFalse();
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.FILES)).isTrue();
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.SHELL)).isTrue();
            assertThat(pool.supportsFencedTitles()).isTrue();
            assertThat(pool.supportsSavedLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).isTrue();

            // Matching protocol versions with a superset of features and profiles are admitted.
            pool.recordHolderPoller("c", bootC, contractDocument("c", bootC,
                    "\"titleProtocolVersion\":1,\"lifecycleProtocolVersion\":1,\"lifecycleV2Profiles\":"
                            + "[\"hosted-workspace-files/1\",\"hosted-workspace-shell/1\"]",
                    "event-ingest/1", "hosted-workspace-external-files/1", "plan-mode/1"));
            assertThat(pool.acceptsWorkPullClaims("c", bootC)).isTrue();
            assertThat(pool.supportsPlanMode()).isFalse();
        }
    }

    @Test
    void reachesASessionHeldByASupersetVersionAndASilentHolderDelaysNoClaim() throws Throwable {
        var placements = placementStore();
        var channelLeaf = leaf();
        String oldBoot = UUID.randomUUID().toString();
        var newClient = client("new");
        String newBoot = newClient.capabilities().getBootId();
        when(newClient.capabilities().getFeatures()).thenReturn(List.of("event-ingest/1", "plan-mode/1"));
        var held = new Placement("tenant", "held", "workspace", "new", newBoot, 3, "ACTIVE");
        doReturn(new Holder(held, true, true)).when(placements).holder("tenant", "held");
        var next = new Placement("tenant", "fresh", "workspace", "old", oldBoot, 1, "ACTIVE");
        when(channelLeaf.serves("tenant", "fresh", null)).thenReturn(true);
        var negotiating = new CountDownLatch(1);
        var answers = new CountDownLatch(1);
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        // The upgraded holder, which polls another server, answers its negotiation only once it is allowed to.
        when(builder.build()).thenAnswer(call -> {
            negotiating.countDown();
            assertThat(answers.await(10, TimeUnit.SECONDS)).isTrue();
            return newClient;
        });
        try (var pool = pool(placements, channelLeaf)) {
            pool.recordHolderPoller("old", oldBoot, capabilities("old", oldBoot, "event-ingest/1"));
            var recovered = new AtomicReference<Throwable>();
            var caller = new Thread(() -> {
                try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS)) {
                    sdk.when(HostedHarnessClient::builder).thenReturn(builder);
                    pool.recoverForWake("tenant", "held");
                } catch (Throwable failure) {
                    recovered.set(failure);
                }
            });
            caller.start();
            assertThat(negotiating.await(10, TimeUnit.SECONDS)).isTrue();

            // This server knows only the older contract, and another poller's claim does not wait for the holder.
            assertThat(pool.supportsPlanMode()).isFalse();
            assertThat(pool.servesClaim(next, null)).isTrue();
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
    void aRenameWithoutALiveHolderLeavesTheClaimDemandAlone() {
        var h2 = h2PlacementStore();
        h2.jdbc().update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'fresh', 'qwen-code', 1, 1), ('tenant', 'waiting', 'qwen-code', 1, 1)");
        // A Turn already waits for the second Session.
        h2.jdbc().update("UPDATE ma_session SET harness_claim_requested_at = 5 WHERE session_id = 'waiting'");
        var leaf = leaf();
        try (var pool = pool(h2.placements(), leaf)) {
            pool.rename("tenant", "fresh", "title", 1);
            pool.rename("tenant", "waiting", "title", 1);

            verify(leaf, never()).rename(anyString(), anyString(), anyString(), anyLong());
            assertThat(h2.placements().findClaimCandidates(10))
                    .extracting(candidate -> candidate.placement().sessionId()).containsExactly("waiting");
            assertThat(h2.jdbc().queryForObject("SELECT harness_claim_requested_at FROM ma_session"
                    + " WHERE session_id = 'waiting'", Long.class)).isEqualTo(5);
        }
    }

    @Test
    void aRenameReachesTheLiveHolder() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        var held = new Placement("tenant", "session", "workspace", "b", channelClient.capabilities().getBootId(), 3,
                "ACTIVE");
        doReturn(new Holder(held, true, true)).when(placements).holder("tenant", "session");
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);

            pool.rename("tenant", "session", "title", 7);
            verify(channelLeaf).rename("tenant", "session", "title", 7);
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
            // A weaker poller without the link feature does not degrade the active contract.
            String olderBoot = UUID.randomUUID().toString();
            pool.recordHolderPoller("b", olderBoot, capabilities("b", olderBoot, "event-ingest/1"));
            assertThat(pool.acceptsPackagePreparation("b", olderBoot)).isFalse();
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
            assertThatThrownBy(() -> pool.preparePackage(Map.of("tenantId", "tenant"),
                    new ByteArrayInputStream(new byte[1]), Instant.now().minusSeconds(1)))
                    .isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                        assertThat(failure.getStatus()).isEqualTo(504);
                        assertThat(failure.getCode()).isEqualTo("extension_import_deadline_exceeded");
                    });
            verify(requests, times(1)).enqueueUnaddressed(anyString(), anyString(), any(), anyLong());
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
        String base = UUID.randomUUID().toString();
        String linkOnly = UUID.randomUUID().toString();
        String noLink = UUID.randomUUID().toString();
        String capable = UUID.randomUUID().toString();
        try (var pool = pool(placementStore())) {
            assertThat(pool.acceptsPackagePreparation("a", missing)).isFalse();
            pool.recordHolderPoller("a", invalid, "{\"v\":1}".getBytes(StandardCharsets.UTF_8));
            pool.recordHolderPoller("a", base, capabilities("a", base, "event-ingest/1"));
            pool.recordHolderPoller("a", linkOnly, capabilities("a", linkOnly, "event-ingest/1",
                    "managed-package-preparation-link/1"));
            pool.recordHolderPoller("a", noLink, capabilities("a", noLink, "event-ingest/1",
                    "managed-package-preparation/1"));
            pool.recordHolderPoller("a", capable, capabilities("a", capable, "event-ingest/1",
                    "managed-package-preparation/1", "managed-package-preparation-link/1"));

            assertThat(pool.acceptsWorkPullClaims("a", linkOnly)).isTrue();
            assertThat(pool.acceptsWorkPullClaims("a", noLink)).isTrue();
            assertThat(pool.acceptsWorkPullClaims("a", capable)).isTrue();
            assertThat(pool.acceptsPackagePreparation("a", invalid)).isFalse();
            assertThat(pool.acceptsPackagePreparation("a", base)).isFalse();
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
    void peerReplicaBecomesReadyWithoutDirectPoll() {
        var h2 = h2PlacementStore();
        String bootA = UUID.randomUUID().toString();
        try (var poolA = pool(h2.placements());
                var poolB = pool(h2.placements())) {
            assertThat(poolA.awaitsContract()).isTrue();
            assertThat(poolB.awaitsContract()).isTrue();

            poolA.recordHolderPoller("a", bootA, capabilities("a", bootA, "event-ingest/1", "model-selection/1"));
            assertThat(poolA.awaitsContract()).isFalse();
            assertThat(poolA.supportsModelSelection()).isTrue();

            // Peer replica learns the shared contract on maintenance sync without receiving any direct poll.
            poolB.cleanup();
            assertThat(poolB.awaitsContract()).isFalse();
            assertThat(poolB.supportsModelSelection()).isTrue();

            // A newly started replica loads the shared contract immediately at construction time.
            try (var poolC = pool(h2.placements())) {
                assertThat(poolC.awaitsContract()).isFalse();
                assertThat(poolC.supportsModelSelection()).isTrue();
            }
        }

        // An already-booted replica that has not yet called awaitsContract() also syncs on demand.
        var fresh = h2PlacementStore();
        try (var pollerReplica = pool(fresh.placements());
                var waitingReplica = pool(fresh.placements())) {
            pollerReplica.recordHolderPoller("a", bootA,
                    capabilities("a", bootA, "event-ingest/1", "model-selection/1"));
            assertThat(waitingReplica.awaitsContract()).isFalse();
            assertThat(waitingReplica.supportsModelSelection()).isTrue();
        }
    }

    @Test
    void forwardRollingUpgradeAdmitsSupersetWithZeroBrownoutAndPromotesAfterLeaseExpiry() {
        var h2 = h2PlacementStore();
        var clock = new AtomicLong(1_000_000_000L);
        String bootV1 = UUID.randomUUID().toString();
        String bootV2 = UUID.randomUUID().toString();
        String bootV0 = UUID.randomUUID().toString();
        h2.jdbc().update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'sess-v2', 'qwen-code', 1, 1),"
                + " ('tenant', 'sess-v0', 'qwen-code', 1, 1),"
                + " ('tenant', 'sess-v1', 'qwen-code', 1, 1)");
        h2.placements().recordDemand("tenant", "sess-v2");
        var claimV2 = h2.placements().claim("tenant", "sess-v2",
                new Placement("tenant", "sess-v2", null, null, null, 0, "UNASSIGNED"), "v2", bootV2);
        h2.placements().recordDemand("tenant", "sess-v0");
        var claimV0 = h2.placements().claim("tenant", "sess-v0",
                new Placement("tenant", "sess-v0", null, null, null, 0, "UNASSIGNED"), "v0", bootV0);
        h2.placements().recordDemand("tenant", "sess-v1");
        var claimV1 = h2.placements().claim("tenant", "sess-v1",
                new Placement("tenant", "sess-v1", null, null, null, 0, "UNASSIGNED"), "v1", bootV1);

        var leafA = leaf();
        var leafB = leaf();
        var clientV1 = client("v1", bootV1, List.of("event-ingest/1", "model-selection/1"));

        try (var poolA = pool(h2.placements(), mock(HarnessRequestStore.class), () -> leafA, clock::get);
                var poolB = pool(h2.placements(), mock(HarnessRequestStore.class), () -> leafB, clock::get)) {
            // Step 1: v1 establishes C1 (generation 1).
            poolA.recordHolderPoller("v1", bootV1, capabilities("v1", bootV1, "event-ingest/1", "model-selection/1"));
            poolB.cleanup();
            assertThat(poolA.supportsModelSelection()).isTrue();
            assertThat(poolA.supportsSideQueries()).isFalse();
            assertThat(poolB.supportsSideQueries()).isFalse();
            assertThat(h2.placements().findContract(DIGEST).generation()).isEqualTo(1);

            // Step 2: v2 (C2 superset of C1) joins during rollout overlap -> admitted immediately while C1 remains active.
            poolA.recordHolderPoller("v2", bootV2,
                    capabilities("v2", bootV2, "event-ingest/1", "model-selection/1", "side-query/1"));
            assertThat(poolA.acceptsWorkPullClaims("v2", bootV2)).isTrue();
            assertThat(poolA.acceptsWorkPullReoffers("v2", bootV2)).isTrue();
            assertThat(poolA.supportsSideQueries()).isFalse();
            assertThat(poolB.supportsSideQueries()).isFalse();
            poolA.recoverForWake("tenant", "sess-v2");
            verify(leafA).recoverForWake("tenant", "sess-v2");

            // Step 3: weaker poller v0 (missing model-selection/1) is rejected for claims, reoffers, and channels.
            poolA.recordHolderPoller("v0", bootV0, capabilities("v0", bootV0, "event-ingest/1"));
            assertThat(poolA.acceptsWorkPullClaims("v0", bootV0)).isFalse();
            assertThat(poolA.acceptsWorkPullReoffers("v0", bootV0)).isFalse();
            assertThat(poolA.supportsModelSelection()).isTrue();
            assertThatThrownBy(() -> poolA.recoverForWake("tenant", "sess-v0"))
                    .isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                        assertThat(failure.getStatus()).isEqualTo(503);
                        assertThat(failure.getCode()).isEqualTo("harness_pool_unavailable");
                    });

            // Step 4: v1 drains and C1 lease expires -> v2 promotes cluster to C2 (generation 2) across both replicas.
            h2.jdbc().update("UPDATE ma_harness_contract SET lease_until = 1 WHERE capability_digest = ?", DIGEST);
            clock.addAndGet(TimeUnit.SECONDS.toNanos(6));
            poolA.recordHolderPoller("v2", bootV2,
                    capabilities("v2", bootV2, "event-ingest/1", "model-selection/1", "side-query/1"));
            assertThat(h2.placements().findContract(DIGEST).generation()).isEqualTo(2);
            assertThat(poolA.supportsSideQueries()).isTrue();
            assertThat(poolA.acceptsWorkPullClaims("v1", bootV1)).isFalse();
            poolB.cleanup();
            assertThat(poolB.supportsSideQueries()).isTrue();

            // Step 5: rollback (C2 -> C1). While C2 is live, v1 is refused; once C2 expires, v1 promotes to gen 3.
            poolA.recordHolderPoller("v1", bootV1, capabilities("v1", bootV1, "event-ingest/1", "model-selection/1"));
            assertThat(poolA.acceptsWorkPullClaims("v1", bootV1)).isFalse();
            h2.jdbc().update("UPDATE ma_harness_contract SET lease_until = 1 WHERE capability_digest = ?", DIGEST);
            clock.addAndGet(TimeUnit.SECONDS.toNanos(6));
            poolA.recordHolderPoller("v1", bootV1, capabilities("v1", bootV1, "event-ingest/1", "model-selection/1"));
            assertThat(h2.placements().findContract(DIGEST).generation()).isEqualTo(3);
            assertThat(poolA.supportsSideQueries()).isFalse();
            assertThat(poolA.acceptsWorkPullClaims("v1", bootV1)).isTrue();

            // Peer replica still caching C2 performs an unthrottled sync on channel mismatch and opens v1 channel cleanly.
            assertThat(poolB.supportsSideQueries()).isTrue();
            var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
            when(builder.build()).thenReturn(clientV1);
            try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS)) {
                sdk.when(HostedHarnessClient::builder).thenReturn(builder);
                poolB.recoverForWake("tenant", "sess-v1");
            }
            verify(leafB).recoverForWake("tenant", "sess-v1");
            assertThat(poolB.supportsSideQueries()).isFalse();
            assertThat(claimV2.placement().epoch()).isEqualTo(1);
            assertThat(claimV0.placement().epoch()).isEqualTo(1);
            assertThat(claimV1.placement().epoch()).isEqualTo(1);
        }
    }

    @Test
    void transientAllPollerOutageAndTransientDbErrorRetainActiveContract() {
        var h2 = h2PlacementStore();
        String bootA = UUID.randomUUID().toString();
        try (var poolA = pool(h2.placements())) {
            poolA.recordHolderPoller("a", bootA, capabilities("a", bootA, "event-ingest/1", "model-selection/1"));
            assertThat(poolA.awaitsContract()).isFalse();

            // Even after the persisted lease expires during a transient all-poller outage, replicas stay ready.
            h2.jdbc().update("UPDATE ma_harness_contract SET lease_until = 1 WHERE capability_digest = ?", DIGEST);
            assertThat(h2.placements().findContract(DIGEST).live()).isFalse();
            poolA.cleanup();
            assertThat(poolA.awaitsContract()).isFalse();
            assertThat(poolA.supportsModelSelection()).isTrue();
            try (var poolB = pool(h2.placements())) {
                assertThat(poolB.awaitsContract()).isFalse();
                assertThat(poolB.supportsModelSelection()).isTrue();
            }
        }

        // A transient DB failure never clears an already-loaded in-memory contract.
        var flaky = placementStore();
        var clock = new AtomicLong(1_000_000_000L);
        try (var pool = pool(flaky, mock(HarnessRequestStore.class), HarnessPoolConnectorTest::leaf, clock::get)) {
            pool.recordHolderPoller("a", bootA, capabilities("a", bootA, "event-ingest/1", "model-selection/1"));
            assertThat(pool.awaitsContract()).isFalse();
            when(flaky.findContract(DIGEST)).thenThrow(new IllegalStateException("db hiccup"));
            when(flaky.observeContract(eq(DIGEST), any(), anyLong())).thenThrow(new IllegalStateException("db hiccup"));
            clock.addAndGet(TimeUnit.SECONDS.toNanos(20));
            pool.cleanup();
            pool.recordHolderPoller("a", bootA, capabilities("a", bootA, "event-ingest/1", "model-selection/1"));
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.supportsModelSelection()).isTrue();
        }
    }

    @Test
    void contractRenewalPromotionProbeAndAwaitsSyncAreThrottledPerReplica() {
        var placements = placementStore();
        var clock = new AtomicLong(1_000_000_000L);
        String bootA = UUID.randomUUID().toString();
        String bootB = UUID.randomUUID().toString();
        byte[] c1Bytes = capabilities("a", bootA, "event-ingest/1", "model-selection/1");
        byte[] c2Bytes = capabilities("b", bootB, "event-ingest/1", "model-selection/1", "side-query/1");

        try (var pool = pool(placements, mock(HarnessRequestStore.class), HarnessPoolConnectorTest::leaf, clock::get)) {
            // Constructor synced once; awaitsContract() throttles follow-up syncs to once per second.
            verify(placements, times(1)).findContract(DIGEST);
            assertThat(pool.awaitsContract()).isTrue();
            verify(placements, times(2)).findContract(DIGEST);
            clock.addAndGet(TimeUnit.MILLISECONDS.toNanos(500));
            assertThat(pool.awaitsContract()).isTrue();
            verify(placements, times(2)).findContract(DIGEST);
            clock.addAndGet(TimeUnit.MILLISECONDS.toNanos(600));
            assertThat(pool.awaitsContract()).isTrue();
            verify(placements, times(3)).findContract(DIGEST);

            // Exact-match renewal throttles to once per 15 seconds even when capabilities bytes stay identical.
            pool.recordHolderPoller("a", bootA, c1Bytes);
            verify(placements, times(1)).observeContract(eq(DIGEST), any(), eq(75_000L));
            clock.addAndGet(TimeUnit.SECONDS.toNanos(10));
            pool.recordHolderPoller("a", bootA, c1Bytes);
            verify(placements, times(1)).observeContract(eq(DIGEST), any(), eq(75_000L));
            clock.addAndGet(TimeUnit.SECONDS.toNanos(6));
            pool.recordHolderPoller("a", bootA, c1Bytes);
            verify(placements, times(2)).observeContract(eq(DIGEST), any(), eq(75_000L));

            // Mismatch promotion probe throttles to once per 5 seconds.
            pool.recordHolderPoller("b", bootB, c2Bytes);
            verify(placements, times(3)).observeContract(eq(DIGEST), any(), eq(75_000L));
            clock.addAndGet(TimeUnit.SECONDS.toNanos(3));
            pool.recordHolderPoller("b", bootB, c2Bytes);
            verify(placements, times(3)).observeContract(eq(DIGEST), any(), eq(75_000L));
            clock.addAndGet(TimeUnit.SECONDS.toNanos(3));
            pool.recordHolderPoller("b", bootB, c2Bytes);
            verify(placements, times(4)).observeContract(eq(DIGEST), any(), eq(75_000L));
        }
    }

    @Test
    void cachedChannelRevalidatesAgainstPromotedContractAndExtendsLeasePastWriterLease() {
        var customSettings = settings();
        customSettings.getSessionStore().setWriterLeaseDuration(Duration.ofSeconds(90));
        var mockPlacements = placementStore();
        String bootCustom = UUID.randomUUID().toString();
        try (var customPool = pool(customSettings, mockPlacements, leaf())) {
            customPool.recordHolderPoller("a", bootCustom, capabilities("a", bootCustom, "event-ingest/1"));
            verify(mockPlacements).observeContract(eq(DIGEST), any(), eq(105_000L));
        }

        var h2 = h2PlacementStore();
        var clock = new AtomicLong(1_000_000_000L);
        String bootV1 = UUID.randomUUID().toString();
        String bootV2 = UUID.randomUUID().toString();
        h2.jdbc().update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'sess-overlap', 'qwen-code', 1, 1)");
        h2.placements().recordDemand("tenant", "sess-overlap");
        h2.placements().claim("tenant", "sess-overlap",
                new Placement("tenant", "sess-overlap", null, null, null, 0, "UNASSIGNED"), "v1", bootV1);

        var leafV1 = leaf();
        try (var pool = pool(h2.placements(), mock(HarnessRequestStore.class), () -> leafV1, clock::get)) {
            pool.recordHolderPoller("v1", bootV1, capabilities("v1", bootV1, "event-ingest/1", "model-selection/1"));
            // Warm and cache v1's channel while C1 is active.
            pool.recoverForWake("tenant", "sess-overlap");
            verify(leafV1, times(1)).recoverForWake("tenant", "sess-overlap");

            // C1 expires and v2 promotes the cluster to C2 (adding side-query/1).
            h2.jdbc().update("UPDATE ma_harness_contract SET lease_until = 1 WHERE capability_digest = ?", DIGEST);
            clock.addAndGet(TimeUnit.SECONDS.toNanos(6));
            pool.recordHolderPoller("v2", bootV2,
                    capabilities("v2", bootV2, "event-ingest/1", "model-selection/1", "side-query/1"));
            assertThat(pool.supportsSideQueries()).isTrue();

            // Even though v1's channel is cached, reusing it after promotion fails closed.
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "sess-overlap"))
                    .isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                        assertThat(failure.getStatus()).isEqualTo(503);
                        assertThat(failure.getCode()).isEqualTo("harness_pool_unavailable");
                    });
            verify(leafV1, times(1)).recoverForWake("tenant", "sess-overlap");
        }
    }

    @Test
    void transientNegotiationFailureRetriesOnNextIdenticalPoll() {
        var h2 = h2PlacementStore();
        String boot = UUID.randomUUID().toString();
        byte[] caps = capabilities("a", boot, "event-ingest/1", "model-selection/1");
        try (var pool = pool(h2.placements())) {
            var failingBuilder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
            var failingClient = mock(HostedHarnessClient.class);
            when(failingBuilder.build()).thenReturn(failingClient);
            when(failingClient.capabilities()).thenThrow(new RuntimeException("transient negotiation error"));
            try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS)) {
                sdk.when(HostedHarnessClient::builder).thenReturn(failingBuilder);
                pool.recordHolderPoller("a", boot, caps);
            }
            assertThat(pool.acceptsWorkPullClaims("a", boot)).isFalse();
            assertThat(pool.awaitsContract()).isTrue();

            // Identical capabilities bytes retry negotiate() because previous.contract() was null.
            pool.recordHolderPoller("a", boot, caps);
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.acceptsWorkPullClaims("a", boot)).isTrue();
            assertThat(pool.supportsModelSelection()).isTrue();
        }
    }

    @Test
    void persistentContractSyncFailuresEscalateToWarnAndResetOnRecovery() {
        var placements = placementStore();
        var logger = (Logger) LoggerFactory.getLogger(HarnessPoolConnector.class);
        var appender = new ListAppender<ILoggingEvent>();
        appender.start();
        logger.addAppender(appender);
        try (var pool = pool(placements)) {
            appender.list.clear();
            doThrow(new RuntimeException("db timeout")).when(placements).findContract(DIGEST);

            pool.syncContract();
            pool.syncContract();
            assertThat(appender.list).noneMatch(event -> event.getLevel().isGreaterOrEqual(Level.WARN));

            // Third consecutive failure escalates to WARN.
            pool.syncContract();
            assertThat(appender.list).anyMatch(event -> event.getLevel() == Level.WARN
                    && event.getFormattedMessage().contains("consecutiveFailures=3"));

            // Recovery resets the failure counter; a subsequent single blip stays below WARN.
            appender.list.clear();
            doReturn(null).when(placements).findContract(DIGEST);
            pool.syncContract();
            doThrow(new RuntimeException("transient blip")).when(placements).findContract(DIGEST);
            pool.syncContract();
            assertThat(appender.list).noneMatch(event -> event.getLevel().isGreaterOrEqual(Level.WARN));

            // Corrupt contract row (IllegalStateException) escalates to WARN immediately.
            doThrow(new IllegalStateException("Harness contract is corrupt")).when(placements).findContract(DIGEST);
            pool.syncContract();
            assertThat(appender.list).anyMatch(event -> event.getLevel() == Level.WARN
                    && event.getFormattedMessage().contains("Harness contract is corrupt"));
        } finally {
            logger.detachAppender(appender);
            appender.stop();
        }
    }

    @Test
    void coldReplicaPushEventsFailsFastWithoutDemandWhenUnheldAndRoutesWhenHeld() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);

            // When no live pull holder exists, pushEvents fails fast and never records claim demand.
            assertThatThrownBy(() -> pool.pushEvents("tenant", "session", boot, "turn", "prompt", "epoch", 4,
                    Long.MAX_VALUE))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("placement is unavailable");
            verify(placements, never()).recordDemand(anyString(), anyString());

            // When a live pull holder exists, pushEvents routes to that holder's channel.
            var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
            doReturn(new Holder(held, true, true)).when(placements).holder("tenant", "session");
            assertThatThrownBy(() -> pool.pushEvents("tenant", "session", "former-boot", "turn", "prompt", "epoch", 4,
                    Long.MAX_VALUE))
                    .isInstanceOf(IllegalStateException.class).hasMessageContaining("placement is unavailable");
            verify(channelLeaf, never()).pushEvents(anyString(), anyString(), anyString(), anyString(), anyString(),
                    anyString(), anyLong(), anyLong());
            pool.pushEvents("tenant", "session", boot, "turn", "prompt", "epoch", 4, Long.MAX_VALUE);
            verify(channelLeaf).pushEvents("tenant", "session", boot, "turn", "prompt", "epoch", 4, Long.MAX_VALUE);
        }
    }

    @Test
    void cleanupEvictsStaleAttachmentsAndManagementRefsOnLiveChannelWithoutTouchingLiveOrConcurrentEntries() {
        var h2 = h2PlacementStore();
        String boot = UUID.randomUUID().toString();
        String sessLive = "11111111-1111-4111-8111-111111111111";
        String sessReleased = "22222222-2222-4222-8222-222222222222";
        String sessClosed = "33333333-3333-4333-8333-333333333333";
        String sessBumped = "44444444-4444-4444-8444-444444444444";
        String sessConcurrent = "55555555-5555-4555-8555-555555555555";
        for (String id : List.of(sessLive, sessReleased, sessClosed, sessBumped, sessConcurrent)) {
            h2.jdbc().update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                    + " VALUES ('tenant', ?, 'qwen-code', 1, 1)", id);
        }
        h2.placements().recordDemand("tenant", sessLive);
        h2.placements().claim("tenant", sessLive,
                new Placement("tenant", sessLive, null, null, null, 0, "UNASSIGNED"), "pod-a", boot);
        h2.placements().recordDemand("tenant", sessReleased);
        h2.placements().claim("tenant", sessReleased,
                new Placement("tenant", sessReleased, null, null, null, 0, "UNASSIGNED"), "pod-a", boot);
        h2.jdbc().update("UPDATE ma_session SET harness_placement_state = 'RELEASED'"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", sessReleased);
        h2.placements().recordDemand("tenant", sessClosed);
        h2.placements().claim("tenant", sessClosed,
                new Placement("tenant", sessClosed, null, null, null, 0, "UNASSIGNED"), "pod-a", boot);
        h2.jdbc().update("UPDATE ma_session SET status = 'CLOSED'"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", sessClosed);
        h2.placements().recordDemand("tenant", sessBumped);
        h2.placements().claim("tenant", sessBumped,
                new Placement("tenant", sessBumped, null, null, null, 0, "UNASSIGNED"), "pod-a", boot);
        h2.jdbc().update("UPDATE ma_session SET harness_placement_epoch = 2"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", sessBumped);

        var sessions = mock(com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore.class);
        var workspaceExecution = mock(com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.class);
        var leafSettings = settings();
        leafSettings.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        var realLeaf = new QwenHostedHarnessConnector(leafSettings, sessions, workspaceExecution);
        var channelClient = client("pod-a", boot, List.of(
                "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                "holder-channel/1", "event-ingest/1", "first-placement/1"));
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);

        @SuppressWarnings("unchecked")
        Map<QwenHostedHarnessConnector.AttachmentKey, com.alibaba.qwen.code.daemon.HarnessSessionRef> attachments =
                (Map<QwenHostedHarnessConnector.AttachmentKey, com.alibaba.qwen.code.daemon.HarnessSessionRef>)
                        ReflectionTestUtils.getField(realLeaf, "attachments");
        @SuppressWarnings("unchecked")
        Map<QwenHostedHarnessConnector.AttachmentKey, com.alibaba.qwen.code.daemon.HarnessSessionRef> management =
                (Map<QwenHostedHarnessConnector.AttachmentKey, com.alibaba.qwen.code.daemon.HarnessSessionRef>)
                        ReflectionTestUtils.getField(realLeaf, "mcpManagementAttachments");
        var refLive = mock(com.alibaba.qwen.code.daemon.HarnessSessionRef.class);
        var refReleased = mock(com.alibaba.qwen.code.daemon.HarnessSessionRef.class);
        var refReleasedMgmt = mock(com.alibaba.qwen.code.daemon.HarnessSessionRef.class);
        var refClosedMgmt = mock(com.alibaba.qwen.code.daemon.HarnessSessionRef.class);
        var refBumpedOld = mock(com.alibaba.qwen.code.daemon.HarnessSessionRef.class);
        var refBumpedNew = mock(com.alibaba.qwen.code.daemon.HarnessSessionRef.class);
        var refConcurrent = mock(com.alibaba.qwen.code.daemon.HarnessSessionRef.class);

        var keyLive = new QwenHostedHarnessConnector.AttachmentKey("tenant", null, sessLive, 1);
        var keyReleased = new QwenHostedHarnessConnector.AttachmentKey("tenant", null, sessReleased, 1);
        var keyClosed = new QwenHostedHarnessConnector.AttachmentKey("tenant", null, sessClosed, 1);
        var keyBumpedOld = new QwenHostedHarnessConnector.AttachmentKey("tenant", null, sessBumped, 1);
        var keyBumpedNew = new QwenHostedHarnessConnector.AttachmentKey("tenant", null, sessBumped, 2);
        var keyConcurrent = new QwenHostedHarnessConnector.AttachmentKey("tenant", null, sessConcurrent, 1);

        attachments.put(keyLive, refLive);
        attachments.put(keyReleased, refReleased);
        management.put(keyReleased, refReleasedMgmt);
        management.put(keyClosed, refClosedMgmt);
        attachments.put(keyBumpedOld, refBumpedOld);
        attachments.put(keyBumpedNew, refBumpedNew);

        var spyPlacements = org.mockito.Mockito.spy(h2.placements());
        // Simulate a concurrent attachment published after snapshotCachedAttachments() and during the SQL check.
        org.mockito.Mockito.doAnswer(invocation -> {
            Map<SessionKey, Long> result = (Map<SessionKey, Long>) invocation.callRealMethod();
            attachments.put(keyConcurrent, refConcurrent);
            return result;
        }).when(spyPlacements).findActivePlacementEpochs(eq("pod-a"), eq(boot), any());

        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pool(spyPlacements, realLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            pool.recordHolderPoller("pod-a", boot, capabilities("pod-a", boot, "event-ingest/1", "holder-channel/1"));
            // Open the channel for (pod-a, boot) via an active read-only observation.
            pool.cachedRecoveryAttachment("tenant", sessLive);

            pool.cleanup();

            assertThat(attachments).containsOnlyKeys(keyLive, keyBumpedNew, keyConcurrent);
            assertThat(management).isEmpty();
            verify(channelClient).retireAttachment(refReleased);
            verify(channelClient).retireAttachment(refReleasedMgmt);
            verify(channelClient).retireAttachment(refClosedMgmt);
            verify(channelClient).retireAttachment(refBumpedOld);
            verify(channelClient, never()).retireAttachment(refLive);
            verify(channelClient, never()).retireAttachment(refBumpedNew);
            verify(channelClient, never()).retireAttachment(refConcurrent);
        }
    }

    @Test
    void cancelSideQueryRoutesOnlyToMatchingLivePullHolder() {
        var placements = placementStore();
        String bootA = UUID.randomUUID().toString();
        String bootB = UUID.randomUUID().toString();
        var heldByA = new Placement("tenant", "sess", "ws", "a", bootA, 2, "ATTACHED");
        var heldByB = new Placement("tenant", "sess", "ws", "b", bootB, 3, "ATTACHED");
        var leaf = leaf();
        var claim = Map.<String, Object>of("instanceId", "a", "bootId", bootA, "generation", 1L, "token", "tok");

        try (var pool = pool(placements, leaf)) {
            pool.recordHolderPoller("a", bootA, capabilities("a", bootA, "event-ingest/1", "side-query/1"));

            // Matching live pull holder forwards the cancellation through its channel.
            when(placements.holder("tenant", "sess")).thenReturn(new Holder(heldByA, true, true));
            pool.cancelSideQuery("tenant", "sess", "q-1", "a", bootA, claim);
            verify(leaf).cancelSideQuery("tenant", "sess", "q-1", "a", bootA, claim);

            // Different holder, lapsed holder, or released placement must no-op without recording demand.
            when(placements.holder("tenant", "sess")).thenReturn(new Holder(heldByB, true, true));
            pool.cancelSideQuery("tenant", "sess", "q-2", "a", bootA, claim);
            when(placements.holder("tenant", "sess")).thenReturn(new Holder(heldByA, true, false));
            pool.cancelSideQuery("tenant", "sess", "q-3", "a", bootA, claim);
            when(placements.holder("tenant", "sess"))
                    .thenReturn(new Holder(new Placement("tenant", "sess", "ws", "a", bootA, 2, "RELEASED"), true, true));
            pool.cancelSideQuery("tenant", "sess", "q-4", "a", bootA, claim);

            verify(leaf, times(1)).cancelSideQuery(any(), any(), any(), any(), any(), any());
            verify(placements, never()).recordDemand(any(), any());
        }
    }

    private record H2Store(JdbcTemplate jdbc, JdbcHarnessPlacementStore placements) {
    }

    private static H2Store h2PlacementStore() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:pool-contract-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        return new H2Store(jdbc, new JdbcHarnessPlacementStore(jdbc));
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

    private static HarnessPoolConnector pool(JdbcHarnessPlacementStore placements, HarnessRequestStore requests,
            Supplier<QwenHostedHarnessConnector> factory, LongSupplier clock) {
        return new HarnessPoolConnector(settings(), placements, requests, factory, null, false, clock);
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
        return client(id, UUID.randomUUID().toString(), List.of(
                "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                "holder-channel/1", "event-ingest/1", "first-placement/1"));
    }

    private static HostedHarnessClient client(String id, String bootId, List<String> features) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(bootId);
        when(capabilities.getInstanceId()).thenReturn(id);
        when(capabilities.getFeatures()).thenReturn(features);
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
