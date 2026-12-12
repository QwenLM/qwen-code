package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.hostaction.HostTurnActionStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionInstructions;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.HarnessContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.SharedContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.actuate.health.Status;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HarnessConfigurationTest {
    @Test
    void pullConnectorPublishesSkillsAndInheritedExtensions() throws Exception {
        String sessionId = "33333333-3333-4333-8333-333333333333";
        String parentId = "22222222-2222-4222-8222-222222222222";
        String bootId = "11111111-1111-4111-8111-111111111111";
        var properties = pullProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant", sessionId)).thenReturn(new SessionRecord(
                "tenant", sessionId, "qwen-code", null, null, "ACTIVE", null, null,
                0, 0, 0, 1, 1, null, 1, new ContextBinding("tenant", "workspace", 1,
                        "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1),
                "default", "hosted-workspace-shell/1", null, 1));
        when(sessions.findChildLineage("tenant", sessionId))
                .thenReturn(new SessionLineage(parentId, parentId, "child-run", 1));
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant", sessionId)).thenReturn("default");
        var skills = mock(JdbcManagedSessionSkills.class);
        when(skills.snapshot("tenant", sessionId)).thenReturn(List.of());
        var extensions = mock(JdbcManagedExtensionRecordStore.class);
        var resources = mock(JdbcManagedSessionStore.class);
        var json = new ObjectMapper();
        var run = json.readTree("{\"inputRef\":{\"resourceId\":\"launch\"}}");
        var launch = json.readTree("""
                {"publicLaunch":{"version":2,
                  "modelRoute":{"authType":"api-key","endpointDigest":"endpoint","providerPin":"provider"},
                  "extensionAgent":{"bundleRef":{"resourceId":"bundle"}}}}
                """);
        var extensionAgent = launch.path("publicLaunch").path("extensionAgent");
        var bundleRef = extensionAgent.path("bundleRef");
        var bundle = mock(StoredResource.class);
        when(extensions.findRecord("tenant", parentId, "child_run", "child-run")).thenReturn(Optional.of(run));
        when(extensions.readRecordResource("tenant", parentId, run.path("inputRef"))).thenReturn(launch);
        when(extensions.readRecordResource("tenant", parentId, bundleRef)).thenReturn(json.readTree("{\"packages\":[]}"));
        when(extensions.readCommittedResource("tenant", parentId, bundleRef)).thenReturn(bundle);
        when(resources.publishInheritedExtensionResource("tenant", "workspace", sessionId, bundle))
                .thenReturn(new ToolResultResourceRef("copied-bundle", "extension-bundle", 1, 2, "digest"));
        var placement = new Placement("tenant", sessionId, "workspace", "h1", bootId, 1, "ACTIVE");
        var placements = placementStore();
        when(placements.get("tenant", sessionId)).thenReturn(placement);
        when(placements.holder("tenant", sessionId)).thenReturn(new Holder(placement, true, true));
        when(placements.placementOf("h1", bootId, sessionId)).thenReturn(placement);
        var requests = mock(HarnessRequestStore.class);
        when(requests.enqueue(any(), anyString(), any(), anyLong())).thenAnswer(invocation ->
                new Request("tenant", sessionId, invocation.getArgument(1), 1, Long.MAX_VALUE, invocation.getArgument(2)));
        when(requests.findOpen(any())).thenReturn(Set.of());
        byte[] replyBody = json.writeValueAsBytes(Map.of(
                "sessionId", sessionId,
                "clientId", "client-1",
                "lastEventId", 0,
                "eventEpoch", "epoch-1",
                "workspaceCwd", "/workspace",
                "approvalMode", "default"));
        when(requests.find(anyString(), anyString())).thenReturn(new Outcome(State.ANSWERED, true, new Reply(
                200,
                Map.of("content-type", "application/json", "x-qwen-harness-boot-id", bootId),
                replyBody)));
        byte[] capabilities = json.writeValueAsBytes(Map.of(
                "v", 1,
                "features", List.of("hosted_harness_private_v1", "managed_session_journal_delta_v1"),
                "transports", List.of("rest"),
                "hostedHarness", Map.of(
                        "instanceId", "h1",
                        "bootId", bootId,
                        "capabilityDigest", properties.getHarness().getCapabilityDigest(),
                        "protocolVersions", Map.of("current", 1, "supported", List.of(1)),
                        "features", List.of(
                                "work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1",
                                "holder-channel/1", "event-ingest/1", "first-placement/1",
                                "public-child-agents/1", "approval-selection/1", "session-skills/2"),
                        "lifecycleV2Profiles", List.of("hosted-workspace-shell/1"))));
        try (var connector = new HarnessConfiguration().hostedHarnessConnector(properties,
                sessions, mock(JdbcWorkspaceExecutionStore.class), actions, mock(JdbcManagedAgentDefinitionStore.class),
                resources, mock(JdbcSshWorkspaceStore.class), placements, requests, skills, mock(JdbcManagedSessionInstructions.class), json, extensions,
                noObjects(), noHostActions(), noTracer(), noMetrics())) {
            assertThat(connector.awaitsContract()).isTrue();
            connector.recordHolderPoller("h1", bootId, capabilities);
            assertThat(connector.awaitsContract()).isFalse();
            assertThat(connector.createOrLoad("tenant", sessionId, false).bootId()).isEqualTo(bootId);
            var exchange = ArgumentCaptor.forClass(Exchange.class);
            verify(requests).enqueue(any(), anyString(), exchange.capture(), anyLong());
            assertThat(exchange.getValue().method()).isEqualTo("POST");
            assertThat(exchange.getValue().path()).isEqualTo("/session");
            Map<String, Object> wire = json.readValue(
                    new String(exchange.getValue().body(), StandardCharsets.UTF_8),
                    new com.fasterxml.jackson.core.type.TypeReference<>() { });
            assertThat(wire).containsEntry("sessionId", sessionId).containsKey("sessionSkillsRef");
            assertThat(wire.get("publicChildExtensionAgent")).isEqualTo(Map.of(
                    "extensionAgent", Map.of("bundleRef", Map.of("resourceId", "bundle")),
                    "effectiveConfigRef", Map.of("resourceId", "copied-bundle", "kind", "extension-bundle",
                            "schemaVersion", 1, "byteLength", 2, "digest", "digest")));
            verify(resources).publishAgentSkills("tenant", "workspace", sessionId, List.of());
            verify(resources).publishInheritedExtensionResource("tenant", "workspace", sessionId, bundle);
        }
    }

    @Test
    void startsAwaitingPollerContractAndRequiresSessionStoreBindingKey() throws Exception {
        var properties = pullProperties();
        try (var connector = new HarnessConfiguration().hostedHarnessConnector(properties,
                mock(AgentStateStore.class), mock(JdbcWorkspaceExecutionStore.class),
                mock(JdbcManagedActionStore.class), mock(JdbcManagedAgentDefinitionStore.class),
                mock(JdbcManagedSessionStore.class), mock(JdbcSshWorkspaceStore.class),
                mock(JdbcHarnessPlacementStore.class), mock(HarnessRequestStore.class),
                mock(JdbcManagedSessionSkills.class), mock(JdbcManagedSessionInstructions.class), new ObjectMapper(),
                mock(JdbcManagedExtensionRecordStore.class),
                noObjects(), noHostActions(), noTracer(), noMetrics())) {
            assertThat(connector.awaitsContract()).isTrue();
            assertThat(connector.supportsPackagePreparation()).isFalse();
        }

        ObjectProvider<ToolPublicationObjectStore> withObjects = noObjects();
        when(withObjects.getIfAvailable()).thenReturn(mock(ToolPublicationObjectStore.class));
        String bootId = "11111111-1111-4111-8111-111111111111";
        byte[] capabilities = new ObjectMapper().writeValueAsBytes(Map.of(
                "v", 1,
                "features", List.of("hosted_harness_private_v1", "managed_session_journal_delta_v1"),
                "transports", List.of("rest"),
                "hostedHarness", Map.of(
                        "instanceId", "h1",
                        "bootId", bootId,
                        "capabilityDigest", properties.getHarness().getCapabilityDigest(),
                        "protocolVersions", Map.of("current", 1, "supported", List.of(1)),
                        "features", List.of("event-ingest/1", "managed-package-preparation/1",
                                "managed-package-preparation-link/1"),
                        "lifecycleV2Profiles", List.of())));
        try (var connector = new HarnessConfiguration().hostedHarnessConnector(properties,
                mock(AgentStateStore.class), mock(JdbcWorkspaceExecutionStore.class),
                mock(JdbcManagedActionStore.class), mock(JdbcManagedAgentDefinitionStore.class),
                mock(JdbcManagedSessionStore.class), mock(JdbcSshWorkspaceStore.class),
                placementStore(), mock(HarnessRequestStore.class),
                mock(JdbcManagedSessionSkills.class), mock(JdbcManagedSessionInstructions.class), new ObjectMapper(),
                mock(JdbcManagedExtensionRecordStore.class),
                withObjects, noHostActions(), noTracer(), noMetrics())) {
            connector.recordHolderPoller("h1", bootId, capabilities);
            assertThat(connector.supportsPackagePreparation()).isTrue();
        }

        properties.getSessionStore().setBindingKey("");
        assertThatThrownBy(() -> new HarnessConfiguration().hostedHarnessConnector(properties,
                mock(AgentStateStore.class), mock(JdbcWorkspaceExecutionStore.class),
                mock(JdbcManagedActionStore.class), mock(JdbcManagedAgentDefinitionStore.class),
                mock(JdbcManagedSessionStore.class), mock(JdbcSshWorkspaceStore.class),
                mock(JdbcHarnessPlacementStore.class), mock(HarnessRequestStore.class),
                mock(JdbcManagedSessionSkills.class), mock(JdbcManagedSessionInstructions.class), new ObjectMapper(),
                mock(JdbcManagedExtensionRecordStore.class),
                noObjects(), noHostActions(), noTracer(), noMetrics()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Hosted Harness requires an enabled Session Store and binding key");
    }

    @Test
    void harnessContractHealthIndicatorReportsDownUntilContractArrives() {
        var harness = mock(HarnessConnector.class);
        when(harness.awaitsContract()).thenReturn(true, false);
        var indicator = new HarnessConfiguration.ContractHealth().harnessContractHealthIndicator(harness);
        assertThat(indicator.health().getStatus()).isEqualTo(Status.DOWN);
        assertThat(indicator.health().getStatus()).isEqualTo(Status.UP);
    }

    private static ManagedAgentProperties pullProperties() {
        var properties = new ManagedAgentProperties();
        var harness = properties.getHarness();
        harness.setEnabled(true);
        harness.setToken("test-harness-token");
        harness.setCapabilityDigest("sha256:" + "a".repeat(64));
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        properties.getSessionStore().setWorkspaceId("workspace");
        properties.getSessionStore().setBindingKey("b".repeat(64));
        return properties;
    }

    private static JdbcHarnessPlacementStore placementStore() {
        var placements = mock(JdbcHarnessPlacementStore.class);
        when(placements.observeContract(anyString(), any(HarnessContract.class), anyLong())).thenAnswer(invocation ->
                new SharedContract(invocation.getArgument(1), "h".repeat(64), 1L, true));
        return placements;
    }

    @SuppressWarnings("unchecked")
    private static ObjectProvider<ToolPublicationObjectStore> noObjects() {
        return mock(ObjectProvider.class);
    }

    @SuppressWarnings("unchecked")
    private static ObjectProvider<HostTurnActionStore> noHostActions() {
        return mock(ObjectProvider.class);
    }

    @SuppressWarnings("unchecked")
    private static ObjectProvider<ManagedTracer> noTracer() {
        ObjectProvider<ManagedTracer> provider = mock(ObjectProvider.class);
        when(provider.getIfAvailable(any())).thenReturn(ManagedTracer.NOOP);
        return provider;
    }

    @SuppressWarnings("unchecked")
    private static ObjectProvider<ManagedMetrics> noMetrics() {
        ObjectProvider<ManagedMetrics> provider = mock(ObjectProvider.class);
        when(provider.getIfAvailable(any())).thenReturn(ManagedMetrics.NOOP);
        return provider;
    }
}
