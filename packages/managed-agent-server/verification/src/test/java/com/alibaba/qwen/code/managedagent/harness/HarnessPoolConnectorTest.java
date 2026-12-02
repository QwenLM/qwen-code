package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.DaemonTransportException;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.BeanUtils;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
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
import static org.mockito.Mockito.doThrow;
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
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var first = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var fresh = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        var current = new AtomicReference<>(first);
        when(placements.get("tenant", "session")).thenAnswer(call -> current.get());
        var body = Map.<String, Object>of("kind", "submit_input");
        when(leafA.runChannelOperation("tenant", "session", body)).thenAnswer(call -> {
            current.set(fresh);
            throw new HarnessAttachmentLostFailure(null);
        });
        when(leafB.runChannelOperation("tenant", "session", body)).thenReturn(Map.of("accepted", true));
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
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
    void publicChildAgentsUseTheNegotiatedPoolCapability(boolean supported) {
        // D5′: a pooled worker that advertises the feature admits children.
        var features = new java.util.ArrayList<>(List.of(
                "harness-pool-owner/1", "harness-instance-lifecycle/1", "approval-selection/1"));
        if (supported) {
            features.add("public-child-agents/1");
        }
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.capabilities().getFeatures()).thenReturn(features);
        when(clientA.capabilities().getLifecycleV2Profiles())
                .thenReturn(List.of("hosted-workspace-shell/1"));
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            assertThat(pool.supportsPublicChildAgents()).isFalse();
            pool.refresh();
            assertThat(pool.supportsPublicChildAgents()).isEqualTo(supported);
        }
    }

    @Test
    void publicChildAgentsRequireApprovalSelectionAndShellLifecycleV2() {
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.capabilities().getFeatures()).thenReturn(
                List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "public-child-agents/1"));
        when(clientA.capabilities().getLifecycleV2Profiles())
                .thenReturn(List.of("hosted-workspace-shell/1"));
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            pool.refresh();
            // The token builds on approval-selection/1.
            assertThat(pool.supportsPublicChildAgents()).isFalse();
        }
        when(clientA.capabilities().getFeatures()).thenReturn(
                List.of("harness-pool-owner/1", "harness-instance-lifecycle/1",
                        "public-child-agents/1", "approval-selection/1"));
        when(clientA.capabilities().getLifecycleV2Profiles()).thenReturn(List.of());
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            pool.refresh();
            // Without the negotiated Shell v2 profile the lifecycle gate refuses.
            assertThat(pool.supportsPublicChildAgents()).isFalse();
        }
    }

    @ParameterizedTest
    @MethodSource("filesLifecycleV2Cases")
    void filesLifecycleRidesTheNegotiatedV2ProfilesAndTheAvailabilityGate(
            List<String> profiles, boolean filesEnabled, boolean supported) {
        // D3: ordinary files settles on the negotiated lifecycle v2 profiles,
        // not the saved v1 protocol. Reverting the files arm to
        // contract.lifecycle()==1 or dropping the isWorkspaceFilesAvailable()
        // conjunct reds these cases.
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.capabilities().getLifecycleV2Profiles()).thenReturn(profiles);
        var settings = settings();
        settings.getHarness().setWorkspaceFilesEnabled(filesEnabled);
        try (var pool = new HarnessPoolConnector(settings, placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.FILES)).isFalse();
            pool.refresh();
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
    void personalMemoryUsesTheNegotiatedPoolCapability(boolean supported) {
        var features = new java.util.ArrayList<>(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1"));
        if (supported) {
            features.add("session-memory/1");
        }
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var clientA = client("a");
        var clientB = client("b");
        when(clientA.capabilities().getFeatures()).thenReturn(features);
        when(clientB.capabilities().getFeatures()).thenReturn(features);
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true), ignored -> leaf(), null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            assertThat(pool.supportsPersonalMemory()).isFalse();
            pool.refresh();
            assertThat(pool.supportsPersonalMemory()).isEqualTo(supported);
        }
    }

    @Test
    void sessionAwareClientFilesDelegatesToAReachableMember() {
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.capabilities().getFeatures()).thenReturn(
                List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "client-files/1"));
        var leafA = leaf();
        var session = new SessionRecord("tenant", "session", "qwen-code", "title", "ACTIVE",
                null, null, 0, 0, 1, 1, null, 1);
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leafA, null, null,
                ignored -> clientA)) {
            // No negotiated contract yet: the feature gate refuses before any
            // member is consulted.
            assertThat(pool.supportsClientFiles(session)).isFalse();
            pool.refresh();
            // The pool answers with the reachable member's session-aware verdict
            // (not the parameterless capability), so a foregroundOnly refusal on
            // the member is not masked by the pool.
            when(leafA.supportsClientFiles(session)).thenReturn(false);
            assertThat(pool.supportsClientFiles(session)).isFalse();
            when(leafA.supportsClientFiles(session)).thenReturn(true);
            assertThat(pool.supportsClientFiles(session)).isTrue();
            verify(leafA, times(2)).supportsClientFiles(session);
        }
    }

    @Test
    void extensionCommandsKeepTheSavedOwnerAndNegotiatedCapability() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var features = List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "session-extension-packages/1");
        when(clientA.capabilities().getFeatures()).thenReturn(features);
        when(clientB.capabilities().getFeatures()).thenReturn(features);
        String ownerBoot = clientB.capabilities().getBootId();
        when(placements.get("tenant", "held")).thenReturn(new Placement("tenant", "held", "workspace", "b",
                ownerBoot, 2, "ACTIVE"));
        Map<String, Object> command = Map.of("operationId", "original");
        Map<String, Object> result = Map.of("phase", "active");
        when(leafB.applyExtensions("tenant", "held", command)).thenReturn(result);
        when(leafB.continueExtensionOperation("tenant", "held", "original", true)).thenReturn(result);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            assertThat(pool.supportsSessionExtensions()).isFalse();
            pool.refresh();
            assertThat(pool.supportsSessionExtensions()).isTrue();
            assertThat(pool.applyExtensions("tenant", "held", command)).isEqualTo(result);
            assertThat(pool.continueExtensionOperation("tenant", "held", "original", true)).isEqualTo(result);
            verify(leafA, never()).applyExtensions(anyString(), anyString(), any());
            verify(leafA, never()).continueExtensionOperation(anyString(), anyString(), anyString(), eq(true));
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
        }
    }

    @Test
    void everyVerbKeepsItsPlacementAndObservationNeverCreatesOne() {
        var settings = settings();
        var placements = placementStore();
        var saved = new AtomicReference<Placement>();
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        when(placements.assign(eq("tenant"), eq("session"), anyString(), anyString())).thenAnswer(call -> {
            var placement = new Placement("tenant", "session", "workspace", call.getArgument(2), call.getArgument(3), 1, "ACTIVE");
            saved.set(placement);
            return placement;
        });
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        HarnessDiscovery discovery = () -> new HarnessDiscovery.Snapshot(List.of(a, b), true);
        try (var pool = new HarnessPoolConnector(settings, placements, discovery,
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            assertThat(pool.inspectRecovery("tenant", "session", "prompt")).isNull();
            assertThat(pool.cachedRecoveryAttachment("tenant", "session")).isNull();
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            pool.createOrLoad("tenant", "session", false);
            pool.submit("tenant", "session", "prompt", List.of(), DIGEST);
            pool.cancelOriginalTurn("tenant", "session", "prompt");
            pool.runAutomationOperation("tenant", "session", Map.of("kind", "fire_run"));
            pool.runMessageOperation("tenant", "session", Map.of("kind", "receive"));
            pool.runChannelOperation("tenant", "session", Map.of("kind", "submit_input"));
            pool.runChildOperation("tenant", "session", Map.of("kind", "dispatch"));
            pool.readContextCompression("tenant", "session", "operation");
            verify(leafA).createOrLoad("tenant", "session", false);
            verify(leafA).submit("tenant", "session", "prompt", List.of(), DIGEST);
            verify(leafA).cancelOriginalTurn("tenant", "session", "prompt");
            verify(leafA).runAutomationOperation("tenant", "session", Map.of("kind", "fire_run"));
            verify(leafA).runMessageOperation("tenant", "session", Map.of("kind", "receive"));
            verify(leafA).runChannelOperation("tenant", "session", Map.of("kind", "submit_input"));
            verify(leafA).runChildOperation("tenant", "session", Map.of("kind", "dispatch"));
            verify(leafA).readContextCompression("tenant", "session", "operation");
            verify(leafB, never()).createOrLoad(anyString(), anyString(), eq(false));
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
        }
    }

    @Test
    void unattachedRecoveryReadsOnlyTheActiveOwnerAndRejectsAChangedPlacement() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var session = new SessionRecord("tenant", "session", "qwen-code", null, "ACTIVE",
                null, null, 0, 0, 1, 1, null, 1);
        var original = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 2, "ACTIVE");
        var saved = new AtomicReference<Placement>();
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            assertThat(pool.inspectUnattachedRecovery(session, "prompt")).isNull();
            saved.set(original);
            when(leafB.inspectUnattachedRecovery(session, "prompt")).thenAnswer(call -> {
                saved.set(successor);
                return null;
            });
            assertThatThrownBy(() -> pool.inspectUnattachedRecovery(session, "prompt"))
                    .hasMessageContaining("No compatible Harness owner");
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafB).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().placement().getPlacementEpoch()).isEqualTo(original.epoch());
            verify(leafB).inspectUnattachedRecovery(session, "prompt");
            verify(leafA, never()).inspectUnattachedRecovery(any(), anyString());
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
        }
    }

    @Test
    void discoveryUncertaintyPausesPlacementWhileOriginalCachedOwnerRemainsUsable() {
        var placements = placementStore();
        var endpoint = endpoint("a", 4101);
        var leaf = leaf();
        var client = client("a");
        var snapshot = new AtomicReference<>(new HarnessDiscovery.Snapshot(List.of(endpoint), true));
        String boot = client.capabilities().getBootId();
        when(placements.get("tenant", "held")).thenReturn(new Placement("tenant", "held", "workspace", "a", boot, 2, "ACTIVE"));
        try (var pool = new HarnessPoolConnector(settings(), placements, snapshot::get, ignored -> leaf,
                null, null, ignored -> client)) {
            pool.refresh();
            snapshot.set(new HarnessDiscovery.Snapshot(List.of(endpoint), false));
            pool.refresh();
            pool.cancel("tenant", "held");
            verify(leaf).cancel("tenant", "held");
            assertThatThrownBy(() -> pool.createOrLoad("tenant", "new", false))
                    .hasMessageContaining("No compatible Harness owner");
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        }
    }

    @Test
    void refreshReapsDepartedPlacementWithoutOpeningAnAttachment() {
        var placements = placementStore();
        var b = endpoint("b", 4102);
        var leafB = leaf();
        var clientB = client("b");
        var expected = new Placement("tenant", "session", "workspace", "a", "old-boot", 3, "QUIESCING");
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 4, "ACTIVE");
        when(placements.findExpiredSuspensions(Set.of("b"), 32)).thenReturn(List.of(expected));
        when(placements.takeover("tenant", "session", expected, "b", successor.bootId())).thenReturn(successor);
        when(placements.get("tenant", "session")).thenReturn(successor);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(b), true), ignored -> leafB, null, null,
                ignored -> clientB)) {
            pool.refresh();
            verify(placements).takeover("tenant", "session", expected, "b", successor.bootId());
            verify(leafB, never()).createOrLoad(anyString(), anyString(), eq(true));

            pool.createOrLoad("tenant", "session", true);
            verify(leafB).createOrLoad("tenant", "session", true);
        }
    }

    @Test
    void knownUnreachableOwnerIsOfferedOnlyWithTheStoreProof() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var expected = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        when(clientA.readInstance()).thenThrow(new RuntimeException("temporary outage"));
        when(placements.findExpiredSuspensions(Set.of("b"), 32)).thenReturn(List.of(expected));
        when(placements.takeover("tenant", "session", expected, "b", successor.bootId())).thenReturn(successor);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            verify(placements).findExpiredSuspensions(Set.of("b"), 32);
            verify(placements).takeover("tenant", "session", expected, "b", successor.bootId());
        }
    }

    @Test
    void healthyConfiguredOwnerStaysExcludedFromTheReaper() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            verify(placements).findExpiredSuspensions(Set.of("a", "b"), 32);
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
        }
    }

    @Test
    void uncertainDiscoveryDoesNotInvokeTheReaper() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), false), ignored -> leaf(), null, null,
                ignored -> client("a"))) {
            pool.refresh();
            verify(placements, never()).findExpiredSuspensions(any(), eq(32));
        }
    }

    @Test
    void noAcceptingSuccessorSkipsTheReaper() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.readInstance()).thenReturn(Map.of("state", "QUIESCING"));
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            pool.refresh();
            verify(placements, never()).findExpiredSuspensions(any(), eq(32));
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"QUIESCING", "DRAINED"})
    void observedDrainMovesANeverAcquiredPlacementThroughTheStore(String state) {
        var settings = settings();
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var first = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        var saved = new AtomicReference<>(first);
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        when(placements.hasUnreleasedOwnership(first.instanceId(), first.bootId())).thenReturn(true);
        when(placements.takeover("tenant", "session", first, "b", successor.bootId())).thenAnswer(call -> {
            saved.set(successor);
            return successor;
        });
        var quiescing = mock(DaemonHttpException.class);
        when(quiescing.getStatusCode()).thenReturn(409);
        when(quiescing.getErrorCode()).thenReturn("hosted_harness_quiescing");
        when(leafA.createOrLoad("tenant", "session", false)).thenThrow(quiescing);
        try (var pool = new HarnessPoolConnector(settings, placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            assertThatThrownBy(() -> pool.createOrLoad("tenant", "session", false)).isSameAs(quiescing);
            when(clientA.readInstance()).thenReturn(Map.of("state", state));
            pool.refresh();
            for (int retry = 0; retry < 6; retry++) {
                pool.createOrLoad("tenant", "session", false);
            }
            assertThat(saved.get()).isEqualTo(successor);
            verify(placements).takeover("tenant", "session", first, "b", successor.bootId());
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(leafA).createOrLoad("tenant", "session", false);
            verify(leafB, times(6)).createOrLoad("tenant", "session", false);
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafB, times(6)).withPlacement(routed.capture(), any());
            assertThat(routed.getAllValues()).allSatisfy(call -> {
                assertThat(call.placement().getInstanceId()).isEqualTo("b");
                assertThat(call.placement().getBootId()).isEqualTo(successor.bootId());
                assertThat(call.placement().getPlacementEpoch()).isEqualTo(2);
                new WriterCredentialPolicy(settings).requirePlacement("tenant", "workspace", "session",
                        "b", successor.bootId(), 2, call.writerToken());
            });
        }
    }

    @Test
    void explicitDrainChangesPlacementEligibilityBeforeTheNextRefresh() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var first = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        when(placements.get("tenant", "session")).thenReturn(first);
        when(placements.takeover("tenant", "session", first, "b", successor.bootId())).thenReturn(successor);
        String operation = UUID.randomUUID().toString();
        when(clientA.drainInstance(operation)).thenReturn(Map.of("state", "DRAINED"));
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            pool.drainInstance("a", operation);
            pool.createOrLoad("tenant", "session", false);
            verify(placements).takeover("tenant", "session", first, "b", successor.bootId());
            verify(leafA, never()).createOrLoad(anyString(), anyString(), eq(false));
            verify(leafB).createOrLoad("tenant", "session", false);
        }
    }

    @ParameterizedTest
    @CsvSource({"ACTIVE,true,harness_owner_still_live,true", "ACTIVE,true,harness_placement_changed,false",
            "QUIESCING,true,harness_owner_still_live,false", "ACTIVE,false,harness_owner_still_live,false"})
    void onlyAReachableActiveLiveOwnerKeepsItsCompletionCallsDuringDrain(
            String state, boolean reachable, String code, boolean keepsOwner) {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var owner = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, state);
        when(placements.get("tenant", "session")).thenReturn(owner);
        when(placements.hasUnreleasedOwnership(owner.instanceId(), owner.bootId())).thenReturn(true);
        var refusal = new ManagedAgentException(409, code, "Writer fence refused takeover");
        when(placements.takeover("tenant", "session", owner, "b", clientB.capabilities().getBootId())).thenThrow(refusal);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            if (reachable) {
                when(clientA.readInstance()).thenReturn(Map.of("state", "QUIESCING"));
            } else {
                when(clientA.readInstance()).thenThrow(mock(DaemonTransportException.class));
            }
            pool.refresh();
            if (keepsOwner) {
                var response = JsonNodeFactory.instance.objectNode();
                pool.stream("tenant", "session", 0, "cursor");
                pool.resolveAction("tenant", "session", "action", response);
                pool.cancel("tenant", "session");
                verify(leafA).stream("tenant", "session", 0, "cursor");
                verify(leafA).resolveAction("tenant", "session", "action", response);
                verify(leafA).cancel("tenant", "session");
                var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
                verify(leafA, times(3)).withPlacement(routed.capture(), any());
                assertThat(routed.getAllValues()).allSatisfy(call -> {
                    assertThat(call.placement().getInstanceId()).isEqualTo("a");
                    assertThat(call.placement().getBootId()).isEqualTo(owner.bootId());
                    assertThat(call.placement().getPlacementEpoch()).isEqualTo(owner.epoch());
                });
            } else {
                assertThatThrownBy(() -> pool.stream("tenant", "session", 0, "cursor")).isSameAs(refusal);
                verify(leafA, never()).stream(anyString(), anyString(), eq(0L), anyString());
            }
            verify(leafB, never()).stream(anyString(), anyString(), eq(0L), anyString());
            verify(leafB, never()).resolveAction(anyString(), anyString(), anyString(), any());
            verify(leafB, never()).cancel(anyString(), anyString());
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        }
    }

    @ParameterizedTest
    @CsvSource({"RELEASED,false", "QUIESCING,true", "ACTIVE,true"})
    void aDrainingOwnerWithNoSuccessorServesOnlyThePlacementsItStillHolds(String state, boolean keepsOwner) {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var owner = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 2, state);
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 3, "ACTIVE");
        var saved = new AtomicReference<>(owner);
        var snapshot = new AtomicReference<>(new HarnessDiscovery.Snapshot(List.of(a), true));
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        // Another Session still on the draining owner keeps it a member.
        when(placements.hasUnreleasedOwnership(owner.instanceId(), owner.bootId())).thenReturn(true);
        when(placements.takeover("tenant", "session", owner, "b", successor.bootId())).thenAnswer(call -> {
            saved.set(successor);
            return successor;
        });
        Map<String, Object> body = Map.of("kind", "fire_run");
        try (var pool = new HarnessPoolConnector(settings(), placements, snapshot::get,
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            when(clientA.readInstance()).thenReturn(Map.of("state", "DRAINED"));
            pool.refresh();
            if (keepsOwner) {
                pool.runAutomationOperation("tenant", "session", body);
                verify(leafA).runAutomationOperation("tenant", "session", body);
                var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
                verify(leafA).withPlacement(routed.capture(), any());
                assertThat(routed.getValue().placement().getInstanceId()).isEqualTo("a");
                assertThat(routed.getValue().placement().getPlacementEpoch()).isEqualTo(2);
            } else {
                // Nothing holds a released Session: the caller meets the
                // pool's 503, not the drained owner's not-found (#15795).
                assertThatThrownBy(() -> pool.runAutomationOperation("tenant", "session", body))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus()).isEqualTo(503);
                            assertThat(error.getCode()).isEqualTo("harness_pool_unavailable");
                        });
                verify(leafA, never()).withPlacement(any(), any());
                verify(leafA, never()).runAutomationOperation(anyString(), anyString(), any());
                snapshot.set(new HarnessDiscovery.Snapshot(List.of(a, b), true));
                pool.refresh();
                pool.runAutomationOperation("tenant", "session", body);
                verify(placements).takeover("tenant", "session", owner, "b", successor.bootId());
                verify(leafB).runAutomationOperation("tenant", "session", body);
            }
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void aKnownUnreachableOwnerWaitsForCapacityWithoutFurtherRpcs(boolean refreshFailure) {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var first = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        var saved = new AtomicReference<>(first);
        var snapshot = new AtomicReference<>(new HarnessDiscovery.Snapshot(List.of(a), true));
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        when(placements.hasUnreleasedOwnership(first.instanceId(), first.bootId())).thenReturn(true);
        when(placements.takeover("tenant", "session", first, "b", successor.bootId())).thenAnswer(call -> {
            saved.set(successor);
            return successor;
        });
        var transport = mock(DaemonTransportException.class);
        try (var pool = new HarnessPoolConnector(settings(), placements, snapshot::get,
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            if (refreshFailure) {
                when(clientA.readInstance()).thenThrow(transport);
                pool.refresh();
            } else {
                when(leafA.createOrLoad("tenant", "session", false)).thenThrow(transport);
                assertThatThrownBy(() -> pool.createOrLoad("tenant", "session", false)).isSameAs(transport);
            }
            for (int retry = 0; retry < 6; retry++) {
                assertThatThrownBy(() -> pool.createOrLoad("tenant", "session", false))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus()).isEqualTo(503);
                            assertThat(error.getCode()).isEqualTo("harness_pool_unavailable");
                        });
            }
            assertThat(saved.get()).isEqualTo(first);
            verify(leafA, times(refreshFailure ? 0 : 1)).createOrLoad("tenant", "session", false);
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
            doThrow(transport).when(clientA).readInstance();
            snapshot.set(new HarnessDiscovery.Snapshot(List.of(a, b), true));
            pool.refresh();
            pool.createOrLoad("tenant", "session", false);
            assertThat(saved.get()).isEqualTo(successor);
            verify(placements).takeover("tenant", "session", first, "b", successor.bootId());
            verify(leafB).createOrLoad("tenant", "session", false);
        }
    }

    @Test
    void ownershipReleaseNeverReassignsOrTargetsASuccessorEpoch() {
        var placements = placementStore();
        var endpoint = endpoint("a", 4101);
        var leaf = leaf();
        var client = client("a");
        String boot = client.capabilities().getBootId();
        var saved = new AtomicReference<>(new Placement("tenant", "session", "workspace", "a", boot, 2, "QUIESCING"));
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        when(placements.releaseReceipt("tenant", "session", 2, "operation")).thenReturn(null);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint), true), ignored -> leaf,
                null, null, ignored -> client)) {
            pool.refresh();
            pool.releaseOwnership("tenant", "session", "operation", 2);
            verify(leaf).releaseOwnership("tenant", "session", "operation", 2);
            saved.set(new Placement("tenant", "session", "workspace", "a", boot, 3, "ACTIVE"));
            assertThatThrownBy(() -> pool.releaseOwnership("tenant", "session", "operation", 2))
                    .hasMessageContaining("Original Harness placement");
            var receipt = Map.<String, Object>of("operationId", "operation", "placementEpoch", 2L, "state", "RELEASED");
            when(placements.releaseReceipt("tenant", "session", 2, "operation")).thenReturn(receipt);
            assertThat(pool.releaseOwnership("tenant", "session", "operation", 2)).isEqualTo(receipt);
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
            verify(leaf, never()).releaseOwnership("tenant", "session", "operation", 3);
        }
    }

    @Test
    void releasedPlacementRequiresStoreCasBeforeSameBootReuse() {
        var placements = placementStore();
        var endpoint = endpoint("a", 4101);
        var leaf = leaf();
        var client = client("a");
        String boot = client.capabilities().getBootId();
        var released = new Placement("tenant", "session", "workspace", "a", boot, 2, "RELEASED");
        var successor = new Placement("tenant", "session", "workspace", "a", boot, 3, "ACTIVE");
        when(placements.get("tenant", "session")).thenReturn(released);
        when(placements.takeover("tenant", "session", released, "a", boot)).thenReturn(successor);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint), true), ignored -> leaf,
                null, null, ignored -> client)) {
            pool.refresh();
            pool.createOrLoad("tenant", "session", true);
            verify(placements).takeover("tenant", "session", released, "a", boot);
            verify(leaf).createOrLoad("tenant", "session", true);
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        }
    }

    @Test
    void lifecycleHandoffUsesCanonicalOperationInsteadOfOrdinaryPlacementAdmission() {
        var placements = placementStore();
        var endpoint = endpoint("a", 4101);
        var leaf = leaf();
        var client = client("a");
        String boot = client.capabilities().getBootId();
        var released = new Placement("tenant", "session", "workspace", "a", boot, 2, "RELEASED");
        var successor = new Placement("tenant", "session", "workspace", "a", boot, 3, "ACTIVE");
        var operation = new OperationRecord("tenant", "session", "close", OperationKind.CLOSE, "request", "PENDING",
                "ADMITTED", "LEASED", "ACTIVE", null, "worker", 7, 0, null, 1);
        when(placements.get("tenant", "session")).thenReturn(released);
        when(placements.takeoverForLifecycle(operation, released, "a", boot)).thenReturn(successor);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint), true), ignored -> leaf,
                null, null, ignored -> client)) {
            pool.refresh();
            pool.settleLifecycle(operation);
            verify(placements).takeoverForLifecycle(operation, released, "a", boot);
            verify(leaf).settleLifecycle(operation);
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        }
    }

    @Test
    void shutdownClosesAClientRegisteredAfterItsInitialClosedCheck() throws Exception {
        var placements = placementStore();
        var endpoint = endpoint("a", 4101);
        var leaf = leaf();
        var entered = new CountDownLatch(1);
        var continueRegistration = new CountDownLatch(1);
        var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint), true), ignored -> {
                    entered.countDown();
                    try {
                        if (!continueRegistration.await(5, TimeUnit.SECONDS)) {
                            throw new IllegalStateException("Timed out waiting for shutdown");
                        }
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException(interrupted);
                    }
                    return leaf;
                }, null, null, ignored -> client("a"));
        var refresh = new Thread(pool::refresh);
        refresh.start();
        try {
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            pool.close();
            continueRegistration.countDown();
            refresh.join(5_000);
            assertThat(refresh.isAlive()).isFalse();
            verify(leaf).close();
            assertThatThrownBy(() -> pool.createOrLoad("tenant", "session", false))
                    .hasMessageContaining("No compatible Harness owner");
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        } finally {
            continueRegistration.countDown();
            pool.close();
        }
    }

    @Test
    void rejectsUnboundPoolAndRemotePlaintextEvenWhenLegacyOverrideIsAllowed() {
        var settings = settings();
        settings.getSessionStore().setBindingKey("");
        assertThatThrownBy(() -> new HarnessPoolConnector(settings, placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(), true), ignored -> leaf(), null, null, ignored -> client("a")))
                .hasMessageContaining("binding key");
        settings.getSessionStore().setBindingKey("binding-key-".repeat(4));
        settings.getSessionStore().setEnabled(false);
        assertThatThrownBy(() -> new HarnessPoolConnector(settings, placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(), true), ignored -> leaf(), null, null, ignored -> client("a")))
                .hasMessageContaining("enabled Session Store");
        assertThatThrownBy(() -> HarnessPoolConnector.validateEndpoint(
                new HarnessDiscovery.Endpoint("remote", URI.create("http://10.0.0.2:4170"), true), null))
                .hasMessageContaining("mTLS");
        assertThatThrownBy(() -> HarnessPoolConnector.validateEndpoint(
                new HarnessDiscovery.Endpoint("remote", URI.create("https://10.0.0.2:4170"), true), null))
                .hasMessageContaining("mTLS");
    }

    @ParameterizedTest
    @CsvSource({"true,true,true", "false,true,false", "true,false,false"})
    void releasedPlacementWaitsForAClaimOnlyWithPullOnAndAWorkPullPool(boolean enabled, boolean advertised,
            boolean gated) {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var leafA = leaf();
        var clientA = client("a");
        if (advertised) {
            when(clientA.capabilities().getFeatures())
                    .thenReturn(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "work-pull/1"));
        }
        String boot = clientA.capabilities().getBootId();
        var released = new Placement("tenant", "session", "workspace", "a", boot, 1, "RELEASED");
        when(placements.get("tenant", "session")).thenReturn(released);
        when(placements.recordDemand("tenant", "session")).thenReturn(1_000L);
        when(placements.takeover(eq("tenant"), eq("session"), eq(released), eq("a"), anyString()))
                .thenReturn(new Placement("tenant", "session", "workspace", "a", boot, 2, "ACTIVE"));
        when(placements.assign(eq("tenant"), eq("fresh"), eq("a"), anyString()))
                .thenReturn(new Placement("tenant", "fresh", "workspace", "a", boot, 1, "ACTIVE"));
        var demands = new AtomicInteger();
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leafA, null, null,
                ignored -> clientA)) {
            if (enabled) {
                pool.enableWorkPull(false);
            }
            pool.onClaimDemand(demands::incrementAndGet);
            pool.refresh();
            pool.recoverForWake("tenant", "fresh");
            verify(placements, never()).recordDemand("tenant", "fresh");
            if (gated) {
                assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                        .isInstanceOf(ManagedAgentException.class).extracting("code")
                        .isEqualTo("harness_placement_released");
                assertThat(demands).hasValue(1);
                verify(placements, never()).takeover(any(), any(), any(), any(), any());
                when(placements.recordDemand("tenant", "session")).thenReturn(30_000L);
            }
            pool.recoverForWake("tenant", "session");
            verify(placements).takeover(eq("tenant"), eq("session"), eq(released), eq("a"), anyString());
            verify(leafA).recoverForWake("tenant", "session");
            if (!gated) {
                verify(placements, never()).recordDemand(anyString(), anyString());
            }
        }
    }

    @Test
    void claimDemandIsRecordedEvenWithoutAnAcceptingPushMember() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.capabilities().getFeatures())
                .thenReturn(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "work-pull/1"));
        when(clientA.readInstance()).thenReturn(Map.of("state", "QUIESCING"));
        var released = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1,
                "RELEASED");
        when(placements.get("tenant", "session")).thenReturn(released);
        when(placements.hasUnreleasedOwnership("a", released.bootId())).thenReturn(true);
        when(placements.recordDemand("tenant", "session")).thenReturn(0L);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            pool.enableWorkPull(false);
            pool.refresh();
            assertThat(pool.acceptsWorkPullClaims("a", released.bootId())).isFalse();
            assertThat(pool.acceptsWorkPullReoffers("a", released.bootId())).isTrue();
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_placement_released");
            verify(placements).recordDemand("tenant", "session");
            when(placements.recordDemand("tenant", "session")).thenReturn(30_000L);
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_pool_unavailable");
        }
    }

    @Test
    void workPullClaimsComeFromNegotiatedMembersAndCarryTheClaimedPlacement() {
        var a = endpoint("a", 4101);
        var leafA = leaf();
        var clientA = client("a");
        when(clientA.capabilities().getFeatures())
                .thenReturn(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "work-pull/1"));
        String boot = clientA.capabilities().getBootId();
        when(leafA.passiveWakeLoad("tenant", "session")).thenReturn(Map.of("sessionId", "session"));
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leafA, null, null,
                ignored -> clientA)) {
            pool.refresh();
            assertThat(pool.acceptsWorkPullClaims("a", boot)).isFalse();
            assertThat(pool.acceptsWorkPullReoffers("a", boot)).isFalse();
            pool.enableWorkPull(false);
            assertThat(pool.acceptsWorkPullClaims("a", boot)).isTrue();
            assertThat(pool.acceptsWorkPullReoffers("a", boot)).isTrue();
            assertThat(pool.acceptsWorkPullClaims("a", "other-boot")).isFalse();
            assertThat(pool.acceptsWorkPullReoffers("a", "other-boot")).isFalse();
            assertThat(pool.acceptsWorkPullClaims("z", boot)).isFalse();
            assertThat(pool.acceptsWorkPullReoffers("z", boot)).isFalse();
            var claimed = new Placement("tenant", "session", "workspace", "a", boot, 3, "ACTIVE");
            assertThat(pool.claimLoad("tenant", "session", claimed)).containsEntry("sessionId", "session");
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafA).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().placement().getPlacementEpoch()).isEqualTo(3);
            assertThat(routed.getValue().placement().getInstanceId()).isEqualTo("a");
            assertThat(routed.getValue().writerToken()).isNotBlank();
        }
    }

    @Test
    void aLapsedPullHolderIsUnreachableAndItsSessionWaitsForAClaim() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var leafA = leaf();
        var clientA = client("a");
        when(clientA.capabilities().getFeatures())
                .thenReturn(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "work-pull/1"));
        var held = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 3,
                "ACTIVE");
        doReturn(new HarnessPlacementStore.Holder(held, true, false)).when(placements).holder("tenant", "session");
        when(placements.recordDemand("tenant", "session")).thenReturn(1_000L);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leafA, null, null,
                ignored -> clientA)) {
            pool.enableWorkPull(false);
            pool.refresh();
            // A lapsed holder is no Turn's hand-off target; its Session waits for a claim instead.
            assertThat(pool.pullHolderBoot("tenant", "session")).isNull();
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_placement_released");
            verify(placements).recordDemand("tenant", "session");
            verify(leafA, never()).recoverForWake(anyString(), anyString());
            verify(placements, never()).takeover(any(), any(), any(), any(), any());
        }
    }

    @Test
    void aNewSessionWaitsForAClaimOnlyWhileAFirstPlacementPollerLastPolledWithASlot() throws Exception {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var clientA = client("a");
        String boot = clientA.capabilities().getBootId();
        when(placements.assign(eq("tenant"), anyString(), eq("a"), eq(boot))).thenAnswer(call ->
                new Placement("tenant", call.getArgument(1), "workspace", "a", boot, 1, "ACTIVE"));
        when(placements.recordDemand(eq("tenant"), anyString())).thenReturn(1_000L);
        byte[] document = "{\"v\":1}".getBytes(StandardCharsets.UTF_8);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            pool.refresh();
            pool.enableWorkPull(true);
            pool.recordHolderPoller("b", "boot-b", document, true);
            pool.recoverForWake("tenant", "flag-off");
            pool.enableFirstPlacement();
            pool.recordHolderPoller("b", "boot-b", document, false);
            pool.recoverForWake("tenant", "poller-full");
            verify(placements, never()).recordDemand(anyString(), anyString());
            verify(placements).assign("tenant", "flag-off", "a", boot);
            verify(placements).assign("tenant", "poller-full", "a", boot);

            pool.recordHolderPoller("b", "boot-b", document, true);
            long started = System.nanoTime();
            // Only pull-only mode bounds the wait, so a pool with members answers the plain wait code.
            assertThatThrownBy(() -> virtually(() -> pool.recoverForWake("tenant", "fresh")))
                    .isExactlyInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_placement_released");
            assertThat(System.nanoTime() - started).isGreaterThanOrEqualTo(TimeUnit.MILLISECONDS.toNanos(1_900));
            verify(placements).recordDemand("tenant", "fresh");
            verify(placements, never()).assign(eq("tenant"), eq("fresh"), anyString(), anyString());
            // A sweep on a platform thread gets the wait code at once.
            started = System.nanoTime();
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "swept"))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_placement_released");
            assertThat(System.nanoTime() - started).isLessThan(TimeUnit.MILLISECONDS.toNanos(1_000));

            when(placements.recordDemand("tenant", "fresh")).thenReturn(30_000L);
            pool.recoverForWake("tenant", "fresh");
            verify(placements).assign("tenant", "fresh", "a", boot);
        }
    }

    @Test
    void aCallerThatSeesTheClaimWithinItsWaitProceedsThroughTheClaimersChannel() throws Throwable {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var leafA = leaf();
        var clientA = client("a");
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        var claimed = new Placement("tenant", "fresh", "workspace", "b", boot, 1, "ACTIVE");
        var committed = new AtomicBoolean();
        doAnswer(call -> committed.get() ? new HarnessPlacementStore.Holder(claimed, true, true)
                : new HarnessPlacementStore.Holder(null, false, true)).when(placements).holder("tenant", "fresh");
        // The poller claims as soon as the demand is recorded.
        when(placements.recordDemand("tenant", "fresh")).thenAnswer(call -> {
            committed.set(true);
            return 0L;
        });
        doAnswer(call -> committed.get() ? Set.of(new SessionKey("tenant", "fresh")) : Set.of())
                .when(placements).findLivePullHeld(any());
        // Mockito's static stub is thread-local, so the whole case runs on a virtual thread, where callers wait.
        virtually(() -> {
            var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
            when(builder.build()).thenReturn(channelClient);
            try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                    var pool = new HarnessPoolConnector(settings(), placements,
                            () -> new HarnessDiscovery.Snapshot(List.of(a), true),
                            endpoint -> "holder-channel.invalid".equals(endpoint.baseUri().getHost())
                                    ? channelLeaf : leafA,
                            null, null, ignored -> clientA)) {
                sdk.when(HostedHarnessClient::builder).thenReturn(builder);
                pool.refresh();
                pool.useHolderChannel(mock(HarnessRequestStore.class));
                pool.enableWorkPull(true);
                pool.enableFirstPlacement();
                pool.recordHolderPoller("b", boot, "{\"v\":1}".getBytes(StandardCharsets.UTF_8), true);
                long started = System.nanoTime();

                pool.recoverForWake("tenant", "fresh");

                // The tick sees the claim long before the 2 s wait would end.
                assertThat(System.nanoTime() - started).isLessThan(TimeUnit.MILLISECONDS.toNanos(1_000));
                verify(channelLeaf).recoverForWake("tenant", "fresh");
                verify(leafA, never()).recoverForWake(anyString(), anyString());
                verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            }
        });
    }

    @Test
    void aLivePullHolderIsReachedOnlyThroughOneChannelClientPerProcess() {
        var placements = placementStore();
        var b = endpoint("b", 4102);
        var leafB = leaf();
        var clientB = client("b");
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = clientB.capabilities().getBootId();
        when(channelClient.capabilities().getBootId()).thenReturn(boot);
        var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
        doReturn(new HarnessPlacementStore.Holder(held, true, true)).when(placements).holder("tenant", "session");
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = new HarnessPoolConnector(settings(), placements,
                        () -> new HarnessDiscovery.Snapshot(List.of(b), true),
                        endpoint -> "holder-channel.invalid".equals(endpoint.baseUri().getHost())
                                ? channelLeaf : leafB,
                        null, null, ignored -> clientB)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            pool.refresh();
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_pool_unavailable");

            pool.useHolderChannel(mock(HarnessRequestStore.class));
            pool.recoverForWake("tenant", "session");
            pool.recoverForWake("tenant", "session");
            verify(channelLeaf, times(2)).recoverForWake("tenant", "session");
            verify(leafB, never()).recoverForWake(anyString(), anyString());
            verify(builder).httpClient(any(HarnessRequestChannel.class));
            verify(builder, times(1)).build();
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(channelLeaf, atLeastOnce()).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().sessionId()).isEqualTo("session");
            // The channel restores a registration's token at delivery, so client files reach the holder too.
            pool.clientFilesOperation("tenant", "session", Map.of("action", "unregister"));
            verify(channelLeaf).clientFilesOperation("tenant", "session", Map.of("action", "unregister"));
            verify(leafB, never()).clientFilesOperation(anyString(), anyString(), any());
            // Its Turns push their events through the same channel instead of streaming.
            assertThat(pool.pullHolderBoot("tenant", "session")).isEqualTo(boot);
            pool.pushEvents("tenant", "session", "turn", "prompt", "epoch", 4);
            verify(channelLeaf).pushEvents("tenant", "session", "turn", "prompt", "epoch", 4);
            verify(leafB, never()).pushEvents(anyString(), anyString(), anyString(), anyString(), anyString(),
                    anyLong());

            // A holder that no longer owns anything gives its channel client back.
            pool.refresh();
            verify(channelLeaf).close();
        }
    }

    @Test
    void aCallThroughAChannelQueuesAnExchangeWhosePathNamesNoSessionOnTheCallsSession() {
        var placements = placementStore();
        var b = endpoint("b", 4102);
        var clientB = client("b");
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = clientB.capabilities().getBootId();
        when(channelClient.capabilities().getBootId()).thenReturn(boot);
        var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
        doReturn(new HarnessPlacementStore.Holder(held, true, true)).when(placements).holder("tenant", "session");
        doReturn(held).when(placements).placementOf("b", boot, "session");
        var store = mock(HarnessRequestStore.class);
        var transport = new AtomicReference<HarnessRequestChannel>();
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.httpClient(any())).thenAnswer(call -> {
            transport.set(call.getArgument(0));
            return builder;
        });
        when(builder.build()).thenReturn(channelClient);
        // A create names its Session only in its body.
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
                var pool = new HarnessPoolConnector(settings(), placements,
                        () -> new HarnessDiscovery.Snapshot(List.of(b), true),
                        endpoint -> "holder-channel.invalid".equals(endpoint.baseUri().getHost())
                                ? channelLeaf : leaf(),
                        null, null, ignored -> clientB)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            pool.refresh();
            pool.useHolderChannel(store);

            pool.recoverForWake("tenant", "session");

            verify(store).enqueue(eq(held), anyString(), argThat(exchange -> "/session".equals(exchange.path())),
                    anyLong());
            // The mocked store loses the item, so the outcome is unknown rather than refused.
            assertThat(outcome.get()).isInstanceOf(HttpTimeoutException.class);
        }
    }

    @Test
    void aRecordedHolderPollerClaimsOutsideThePoolAndItsOwnChannelBuildsTheLoad() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var leafA = leaf();
        var clientA = client("a");
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        var next = new Placement("tenant", "session", "workspace", "b", boot, 4, "ACTIVE");
        doReturn(Map.of("passiveManagedRuntimeRecovery", true)).when(channelLeaf).passiveWakeLoad("tenant", "session");
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = new HarnessPoolConnector(settings(), placements,
                        () -> new HarnessDiscovery.Snapshot(List.of(a), true),
                        endpoint -> "holder-channel.invalid".equals(endpoint.baseUri().getHost())
                                ? channelLeaf : leafA,
                        null, null, ignored -> clientA)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            pool.refresh();
            pool.useHolderChannel(mock(HarnessRequestStore.class));
            pool.enableWorkPull(true);
            // The pool advertises no work-pull/1, yet the gate is on: pollers need not be members.
            assertThat(pool.acceptsWorkPullClaims("b", boot)).isFalse();
            assertThatThrownBy(() -> pool.claimLoad("tenant", "session", next))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_pool_unavailable");

            pool.recordHolderPoller("b", boot, "{\"v\":1}".getBytes(StandardCharsets.UTF_8), false);
            assertThat(pool.acceptsWorkPullClaims("b", boot)).isTrue();
            assertThat(pool.acceptsWorkPullReoffers("b", boot)).isTrue();
            assertThat(pool.claimLoad("tenant", "session", next))
                    .isEqualTo(Map.of("passiveManagedRuntimeRecovery", true));
            verify(builder).httpClient(any(HarnessRequestChannel.class));
            var built = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(channelLeaf).withPlacement(built.capture(), any());
            assertThat(built.getValue().placement().getInstanceId()).isEqualTo("b");
            assertThat(built.getValue().placement().getPlacementEpoch()).isEqualTo(4);
            verify(leafA, never()).passiveWakeLoad(anyString(), anyString());

            // Without ingest the channel is off, so only the member rule applies again.
            pool.enableWorkPull(false);
            assertThat(pool.acceptsWorkPullClaims("b", boot)).isFalse();
        }
    }

    @Test
    void pullOnlyOffersWhatItsPollersHaveInCommonAndEachOfThemClaims() {
        String bootA = UUID.randomUUID().toString();
        String bootB = UUID.randomUUID().toString();
        String bootC = UUID.randomUUID().toString();
        String bootD = UUID.randomUUID().toString();
        try (var pool = pullOnly(placementStore())) {
            assertThat(pool.awaitsContract()).isTrue();
            assertThat(pool.supportsEventIngest()).isFalse();

            // A document the SDK does not negotiate sets nothing and gets no claims.
            pool.recordHolderPoller("c", bootC, "{\"v\":1}".getBytes(StandardCharsets.UTF_8), true);
            assertThat(pool.awaitsContract()).isTrue();
            assertThat(pool.acceptsWorkPullClaims("c", bootC)).isFalse();
            // Nor does one that names another process.
            pool.recordHolderPoller("c", bootD, capabilities("c", bootC, "event-ingest/1"), true);
            assertThat(pool.awaitsContract()).isTrue();
            // Nor does one without the event ingest that a pull-held Turn requires.
            pool.recordHolderPoller("c", bootC, capabilities("c", bootC, "model-selection/1"), true);
            assertThat(pool.awaitsContract()).isTrue();
            assertThat(pool.acceptsWorkPullClaims("c", bootC)).isFalse();

            pool.recordHolderPoller("a", bootA, capabilities("a", bootA, "event-ingest/1", "model-selection/1"), true);
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.supportsEventIngest()).isTrue();
            assertThat(pool.supportsModelSelection()).isTrue();
            assertThat(pool.acceptsWorkPullClaims("a", bootA)).isTrue();

            pool.recordHolderPoller("b", bootB, capabilities("b", bootB, "event-ingest/1"), true);
            assertThat(pool.acceptsWorkPullClaims("b", bootB)).isTrue();
            assertThat(pool.acceptsWorkPullReoffers("b", bootB)).isTrue();
            assertThat(pool.acceptsWorkPullClaims("a", bootA)).isTrue();
            // A Session may land on either, so it is offered only what both can do.
            assertThat(pool.supportsModelSelection()).isFalse();
            assertThat(pool.supportsEventIngest()).isTrue();

            // The poller without it stops, and what the others have in common is offered again.
            stopsPolling(pool, bootB);
            pool.refresh();
            assertThat(pool.acceptsWorkPullClaims("b", bootB)).isFalse();
            assertThat(pool.supportsModelSelection()).isTrue();
            // With no poller left, what they last offered stays.
            stopsPolling(pool, bootA);
            pool.refresh();
            assertThat(pool.acceptsWorkPullClaims("a", bootA)).isFalse();
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.supportsModelSelection()).isTrue();
        }
    }

    @Test
    void twoPullOnlyServersThatSawDifferentVersionsFirstBothAcceptBoth() {
        String oldBoot = UUID.randomUUID().toString();
        String newBoot = UUID.randomUUID().toString();
        byte[] older = capabilities("old", oldBoot, "event-ingest/1", "model-selection/1");
        byte[] newer = capabilities("new", newBoot, "event-ingest/1", "model-selection/1", "plan-mode/1");
        try (var sawOldFirst = pullOnly(placementStore()); var sawNewFirst = pullOnly(placementStore())) {
            sawOldFirst.recordHolderPoller("old", oldBoot, older, true);
            sawNewFirst.recordHolderPoller("new", newBoot, newer, true);
            assertThat(sawOldFirst.supportsPlanMode()).isFalse();
            assertThat(sawNewFirst.supportsPlanMode()).isTrue();

            sawOldFirst.recordHolderPoller("new", newBoot, newer, true);
            sawNewFirst.recordHolderPoller("old", oldBoot, older, true);
            for (var pool : List.of(sawOldFirst, sawNewFirst)) {
                assertThat(pool.acceptsWorkPullClaims("old", oldBoot)).isTrue();
                assertThat(pool.acceptsWorkPullClaims("new", newBoot)).isTrue();
                assertThat(pool.supportsModelSelection()).isTrue();
                assertThat(pool.supportsPlanMode()).isFalse();
            }

            // The rollout ends: every poller is new, with no restart of either server.
            for (var pool : List.of(sawOldFirst, sawNewFirst)) {
                stopsPolling(pool, oldBoot);
                pool.refresh();
                assertThat(pool.acceptsWorkPullClaims("new", newBoot)).isTrue();
                assertThat(pool.supportsPlanMode()).isTrue();
            }
        }
    }

    @Test
    void pullOnlyOffersALifecycleProfileAndProtocolOnlyWhereEveryPollerHasThem() {
        String bootA = UUID.randomUUID().toString();
        String bootB = UUID.randomUUID().toString();
        var settings = settings();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        try (var pool = pullOnly(settings, placementStore(), leaf())) {
            pool.recordHolderPoller("a", bootA, contractDocument("a", bootA,
                    "\"titleProtocolVersion\":1,\"lifecycleProtocolVersion\":1,\"lifecycleV2Profiles\":"
                            + "[\"hosted-workspace-files/1\",\"hosted-workspace-shell/1\"]",
                    "event-ingest/1", "hosted-workspace-external-files/1"), true);
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.SHELL)).isTrue();
            assertThat(pool.supportsFencedTitles()).isTrue();
            assertThat(pool.supportsSavedLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).isTrue();

            pool.recordHolderPoller("b", bootB, contractDocument("b", bootB,
                    "\"titleProtocolVersion\":2,\"lifecycleProtocolVersion\":2,\"lifecycleV2Profiles\":"
                            + "[\"hosted-workspace-files/1\"]",
                    "event-ingest/1", "hosted-workspace-external-files/1"), true);
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.FILES)).isTrue();
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.SHELL)).isFalse();
            assertThat(pool.supportsFencedTitles()).isFalse();
            assertThat(pool.supportsSavedLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).isFalse();
        }
    }

    @Test
    void pullOnlyReachesASessionHeldByAnotherVersionAndASilentHolderDelaysNoClaim() throws Throwable {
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
        doReturn(new HarnessPlacementStore.Holder(held, true, true)).when(placements).holder("tenant", "held");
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
        try (var pool = pullOnly(placements, channelLeaf)) {
            var recovered = new AtomicReference<Throwable>();
            var caller = new Thread(() -> {
                try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS)) {
                    sdk.when(HostedHarnessClient::builder).thenReturn(builder);
                    pool.recordHolderPoller("new", newBoot, "{\"v\":1}".getBytes(StandardCharsets.UTF_8), true);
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
    void pullOnlyClaimsOnlyWhatThePollersOwnLeafServes() {
        var channelLeaf = leaf();
        String boot = UUID.randomUUID().toString();
        var next = new Placement("tenant", "session", "workspace", "a", boot, 1, "ACTIVE");
        var lifecycle = new HarnessPlacementStore.LifecycleClaim("close", "CLOSE", 7, "worker", 2);
        when(channelLeaf.serves("tenant", "session", null)).thenReturn(true);
        try (var pool = pullOnly(placementStore(), channelLeaf)) {
            // No poll, so nothing tells what it serves.
            assertThat(pool.servesClaim(next, null)).isFalse();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1"), true);
            assertThat(pool.servesClaim(next, null)).isTrue();
            assertThat(pool.servesClaim(next, lifecycle)).isFalse();
            verify(channelLeaf).serves("tenant", "session", lifecycle);
        }
        // With members, their shared contract already decided.
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint("a", 4101)), true), ignored -> channelLeaf, null,
                null, ignored -> client("a"))) {
            assertThat(pool.servesClaim(next, lifecycle)).isTrue();
        }
    }

    @Test
    void pullOnlyRecordsDemandForEverySessionWithoutALiveHolderAndNeverFallsBack() throws Throwable {
        var placements = placementStore();
        // Not pull-held, and its owner is no member: an unreachable holder.
        when(placements.get("tenant", "unreachable"))
                .thenReturn(new Placement("tenant", "unreachable", "workspace", "gone", "boot", 2, "ACTIVE"));
        when(placements.recordDemand(eq("tenant"), anyString())).thenReturn(90_000L);
        try (var pool = pullOnly(placements)) {
            // No poller has polled, and the demand is past the 30 s fallback, yet every Session waits for a claim.
            for (String session : List.of("fresh", "unreachable")) {
                assertThatThrownBy(() -> pool.recoverForWake("tenant", session))
                        .isInstanceOfSatisfying(HarnessClaimWait.class,
                                wait -> assertThat(wait.demandAgeMillis()).isGreaterThanOrEqualTo(90_000L));
                verify(placements).recordDemand("tenant", session);
            }
            // A dispatcher's wait counts toward the demand's age.
            assertThatThrownBy(() -> virtually(() -> pool.recoverForWake("tenant", "fresh")))
                    .isInstanceOfSatisfying(HarnessClaimWait.class,
                            wait -> assertThat(wait.demandAgeMillis()).isGreaterThanOrEqualTo(91_900L));
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(placements, never()).takeover(any(), any(), any(), any(), any());
        }
    }

    @Test
    void pullOnlyLifecycleWaitsForAClaimAndItsCloseReachesOnlyALiveHolder() {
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
                var pool = pullOnly(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);

            assertThatThrownBy(() -> pool.settleLifecycle(operation)).isInstanceOf(HarnessClaimWait.class);
            verify(placements).recordDemand("tenant", "session");
            // A close opens nothing: without a live holder it asks no Harness and records no demand.
            assertThat(pool.closeSession(operation)).isNull();
            verify(placements).recordDemand(anyString(), anyString());

            var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
            doReturn(new HarnessPlacementStore.Holder(held, true, true)).when(placements).holder("tenant", "session");
            assertThat(pool.closeSession(operation)).isEqualTo(boot);
            verify(placements).recordDemand(anyString(), anyString());
            verify(channelLeaf, never()).settleLifecycle(any());
            verify(placements, never()).takeoverForLifecycle(any(), any(), any(), any());
            verify(placements, never()).assignForLifecycle(any(), any(), any());
        }
    }

    @Test
    void aHoldersChannelSetsThePullOnlyContractWhereNoPollerArrived() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        when(channelClient.capabilities().getFeatures()).thenReturn(List.of("event-ingest/1"));
        var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
        doReturn(new HarnessPlacementStore.Holder(held, true, true)).when(placements).holder("tenant", "session");
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pullOnly(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);

            pool.recoverForWake("tenant", "session");

            verify(channelLeaf).recoverForWake("tenant", "session");
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.supportsEventIngest()).isTrue();
        }
    }

    @Test
    void pullOnlySideQueriesRunOnTheSessionsHolderThroughItsChannel() {
        var placements = placementStore();
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        when(channelClient.capabilities().getFeatures()).thenReturn(List.of("event-ingest/1", "side-query/1"));
        var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
        doReturn(new HarnessPlacementStore.Holder(held, true, true)).when(placements).holder("tenant", "session");
        var leafTarget = mock(HarnessConnector.SideQueryTarget.class);
        when(leafTarget.instanceId()).thenReturn("b");
        when(leafTarget.bootId()).thenReturn(boot);
        when(leafTarget.submit(Map.of("queryId", "q"))).thenReturn(Map.of("queryId", "q", "active", true));
        when(channelLeaf.prepareSideQuery("tenant", "session")).thenReturn(leafTarget);
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = pullOnly(placements, channelLeaf)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            assertThat(pool.supportsSideQueries()).isFalse();
            pool.recordHolderPoller("b", boot, "{\"v\":1}".getBytes(StandardCharsets.UTF_8), true);
            // No member is configured, yet the contract the holder negotiated offers side queries.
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
    void pullOnlyClaimsASessionForARegistrationButNotForAnUnregistration() {
        var placements = placementStore();
        try (var pool = pullOnly(placements)) {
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
    void pullOnlyClientFilesCapabilityFollowsTheSessionsProfileWithoutAMember() {
        var leaf = leaf();
        var session = new SessionRecord("tenant", "session", "qwen-code", "title", "ACTIVE",
                null, null, 0, 0, 1, 1, null, 1);
        try (var pool = pullOnly(placementStore(), leaf)) {
            when(leaf.clientFilesProfile(session)).thenReturn(true);
            assertThat(pool.supportsClientFiles(session)).isFalse();
            String boot = UUID.randomUUID().toString();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1", "client-files/1"), true);
            assertThat(pool.supportsClientFiles(session)).isTrue();
            when(leaf.clientFilesProfile(session)).thenReturn(false);
            assertThat(pool.supportsClientFiles(session)).isFalse();
            verify(leaf, never()).supportsClientFiles(any(SessionRecord.class));
        }
    }

    @Test
    void pullOnlyPreparesPackagesOnlyThroughLinksAPollerAdvertises() {
        var requests = mock(HarnessRequestStore.class);
        var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(), true), ignored -> leaf(), null, null, ignored -> {
                    throw new AssertionError("pull-only mode has no member to connect");
                });
        try (pool) {
            pool.useHolderChannel(requests);
            pool.enableWorkPull(true);
            pool.enableFirstPlacement();
            pool.enablePullOnly();
            String boot = UUID.randomUUID().toString();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1",
                    "managed-package-preparation/1", "managed-package-preparation-link/1"), true);
            // One capable poller is enough: the work poll gives the item to no other.
            String olderBoot = UUID.randomUUID().toString();
            pool.recordHolderPoller("b", olderBoot, capabilities("b", olderBoot, "event-ingest/1"), true);
            // Without object storage there are no links, so nothing can prepare.
            assertThat(pool.supportsPackagePreparation()).isFalse();
            assertThatThrownBy(() -> pool.previewPackage(Map.of("tenantId", "tenant"),
                    new ByteArrayInputStream(new byte[1])))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            failure -> assertThat(failure.getCode()).isEqualTo("package_preparation_unavailable"));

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
    void pullOnlyWithoutTheLinkFeatureDoesNotPrepareEvenWithLinks() {
        try (var pool = pullOnly(placementStore())) {
            pool.usePackagePreparationLinks(mock(ToolPublicationObjectStore.class), 1);
            String boot = UUID.randomUUID().toString();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1",
                    "managed-package-preparation/1"), true);
            assertThat(pool.awaitsContract()).isFalse();
            assertThat(pool.supportsPackagePreparation()).isFalse();
        }
    }

    @Test
    void pullOnlyAcceptsPackagePreparationOnlyFromNegotiatedLinkPollers() {
        String missing = UUID.randomUUID().toString();
        String invalid = UUID.randomUUID().toString();
        String linkOnly = UUID.randomUUID().toString();
        String noLink = UUID.randomUUID().toString();
        String capable = UUID.randomUUID().toString();
        try (var pool = pullOnly(placementStore())) {
            assertThat(pool.acceptsPackagePreparation("a", missing)).isFalse();
            pool.recordHolderPoller("a", invalid, "{\"v\":1}".getBytes(StandardCharsets.UTF_8), true);
            pool.recordHolderPoller("a", linkOnly, capabilities("a", linkOnly, "event-ingest/1",
                    "managed-package-preparation-link/1"), true);
            pool.recordHolderPoller("a", noLink, capabilities("a", noLink, "event-ingest/1",
                    "managed-package-preparation/1"), true);
            pool.recordHolderPoller("a", capable, capabilities("a", capable, "event-ingest/1",
                    "managed-package-preparation/1", "managed-package-preparation-link/1"), true);

            assertThat(pool.acceptsPackagePreparation("a", invalid)).isFalse();
            assertThat(pool.acceptsPackagePreparation("a", linkOnly)).isFalse();
            assertThat(pool.acceptsPackagePreparation("a", noLink)).isFalse();
            assertThat(pool.acceptsPackagePreparation("a", capable)).isTrue();
        }
        try (var pushPool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint("a", 8081)), true),
                ignored -> leaf(), null, null, ignored -> client("a"))) {
            assertThat(pushPool.acceptsPackagePreparation("a", missing)).isTrue();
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
        var channelLeaves = new AtomicInteger();
        var placement = new Placement("tenant", "session", "workspace", "a", boot, 1, "ACTIVE");
        var executor = Executors.newFixedThreadPool(2);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                        () -> new HarnessDiscovery.Snapshot(List.of(), true),
                        endpoint -> {
                            if ("session-profiles".equals(endpoint.instanceId())) {
                                return profileLeaf;
                            }
                            if (channelLeaves.getAndIncrement() == 0) {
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
                        }, null, null, ignored -> {
                            throw new AssertionError("pull-only mode has no member to connect");
                        })) {
            pool.useHolderChannel(mock(HarnessRequestStore.class));
            pool.enableWorkPull(true);
            pool.enableFirstPlacement();
            pool.enablePullOnly();
            pool.recordHolderPoller("a", boot, capabilities("a", boot, "event-ingest/1"), true);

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
    void unclaimedDemandAgeDelegatesOnlyInPullOnlyModeWhileOpen() {
        var placements = placementStore();
        when(placements.unclaimedDemandAgeMillis("tenant", "session")).thenReturn(4_200L);
        try (var pushPool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint("a", 8081)), true),
                ignored -> leaf(), null, null, ignored -> client("a"))) {
            assertThat(pushPool.unclaimedDemandAgeMillis("tenant", "session")).isNull();
            verify(placements, never()).unclaimedDemandAgeMillis(anyString(), anyString());
        }
        var pullPool = pullOnly(placements);
        try (pullPool) {
            assertThat(pullPool.unclaimedDemandAgeMillis("tenant", "session")).isEqualTo(4_200L);
            verify(placements).unclaimedDemandAgeMillis("tenant", "session");
        }
        assertThat(pullPool.unclaimedDemandAgeMillis("tenant", "session")).isNull();
        verify(placements, times(1)).unclaimedDemandAgeMillis("tenant", "session");
    }

    private static HarnessPoolConnector pullOnly(JdbcHarnessPlacementStore placements) {
        return pullOnly(placements, leaf());
    }

    /** A pull-only pool: enabled, with no instance, and every pull flag on. */
    private static HarnessPoolConnector pullOnly(JdbcHarnessPlacementStore placements,
            QwenHostedHarnessConnector leaf) {
        return pullOnly(settings(), placements, leaf);
    }

    private static HarnessPoolConnector pullOnly(ManagedAgentProperties settings, JdbcHarnessPlacementStore placements,
            QwenHostedHarnessConnector leaf) {
        var pool = new HarnessPoolConnector(settings, placements,
                () -> new HarnessDiscovery.Snapshot(List.of(), true), ignored -> leaf, null, null, ignored -> {
                    throw new AssertionError("pull-only mode has no member to connect");
                });
        pool.useHolderChannel(mock(HarnessRequestStore.class));
        pool.enableWorkPull(true);
        pool.enableFirstPlacement();
        pool.enablePullOnly();
        return pool;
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
                    System.nanoTime() - TimeUnit.SECONDS.toNanos(61), true,
                    ReflectionTestUtils.invokeMethod(polled, "contract"));
        });
    }

    /** A capabilities document a Harness sends with its poll. */
    private static byte[] capabilities(String instance, String boot, String... features) {
        return contractDocument(instance, boot, "\"lifecycleV2Profiles\":[]", features);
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

    /** Runs the call on a virtual thread, as the dispatcher does, rethrowing its failure. */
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

    private static HarnessDiscovery.Endpoint endpoint(String id, int port) {
        return new HarnessDiscovery.Endpoint(id, URI.create("http://127.0.0.1:" + port), true);
    }

    private static HostedHarnessClient client(String id) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(UUID.randomUUID().toString());
        when(capabilities.getInstanceId()).thenReturn(id);
        when(capabilities.getFeatures()).thenReturn(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1"));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of());
        when(client.readInstance()).thenReturn(Map.of("state", "ACCEPTING"));
        return client;
    }

    @Test
    void refusesNonStaticPoolDiscovery() {
        var properties = settings();
        properties.getHarness().getPool().setDiscovery("kubernetes");
        assertThatThrownBy(() -> new HarnessPoolConnector(properties, placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(), true), ignored -> leaf(), null))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Harness pool discovery must be static");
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

    /** A placement store whose holder read follows its stubbed get and is never pull-held. */
    private static JdbcHarnessPlacementStore placementStore() {
        var placements = mock(JdbcHarnessPlacementStore.class);
        when(placements.holder(anyString(), anyString())).thenAnswer(call -> new HarnessPlacementStore.Holder(
                placements.get(call.getArgument(0), call.getArgument(1)), false, true));
        return placements;
    }
}
