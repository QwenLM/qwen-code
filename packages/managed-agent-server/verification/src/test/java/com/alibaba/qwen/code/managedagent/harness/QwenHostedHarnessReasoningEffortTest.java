package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.PromptReceipt;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.ReasoningDeclaration;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnModelSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class QwenHostedHarnessReasoningEffortTest {
    private static final String TENANT = "tenant-a";
    private static final String SESSION_ID = "33333333-3333-4333-8333-333333333333";
    private static final String BOOT_ID = "11111111-1111-4111-8111-111111111111";
    private static final String PROMPT_ID = "66666666-6666-4666-8666-666666666666";
    private static final List<Map<String, Object>> CONTENT = List.of(Map.of("type", "text", "text", "hi"));
    private static final String DIGEST = SubmitHarnessTurn.computePayloadDigest(CONTENT);

    @Test
    void advertisesCapabilityOnlyWhenHostedHarnessPublishesReasoningEffortFeature() {
        var connectorWith = connector(mock(AgentStateStore.class), List.of("model-selection/1", "reasoning-effort/1"));
        assertThat(connectorWith.supportsReasoningEffort()).isTrue();
        var connectorWithout = connector(mock(AgentStateStore.class), List.of("model-selection/1"));
        assertThat(connectorWithout.supportsReasoningEffort()).isFalse();
    }

    @Test
    void servesRefusesOlderHarnessWhenSessionOrActiveTurnRequiresReasoningEffort() {
        var sessions = mock(AgentStateStore.class);
        var connector = connector(sessions, List.of("model-selection/1", "session-model-config/1"));

        var plain = sessionRecord(null, false);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(plain);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(plain));
        when(sessions.findSessionModelSnapshot(TENANT, SESSION_ID))
                .thenReturn(new TurnModelSelection("gpt-5.4", 1, null, null, null, false));
        when(sessions.findActiveTurns(TENANT, List.of(SESSION_ID))).thenReturn(Map.of());
        assertThat(connector.serves(TENANT, SESSION_ID, null)).isTrue();

        // Unselected workspace Session skips activeTurn/turnSnapshot reads when attachments are supported (R1-33).
        var attachmentsConnector = connector(sessions, List.of(
                "model-selection/1", "session-model-config/1", "input-attachments/1", "shell-environment/1"));
        when(sessions.findSessionModelSnapshot(TENANT, SESSION_ID)).thenReturn(null);
        clearInvocations(sessions);
        assertThat(attachmentsConnector.serves(TENANT, SESSION_ID, null)).isTrue();
        verify(sessions, never()).findActiveTurns(any(), any());
        verify(sessions, never()).findTurnModelSnapshot(any(), any(), any());

        var withConfigEffort = sessionRecord("sha256:" + "a".repeat(64), true);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(withConfigEffort);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(withConfigEffort));
        assertThat(connector.serves(TENANT, SESSION_ID, null)).isFalse();

        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(plain);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(plain));
        when(sessions.findSessionModelSnapshot(TENANT, SESSION_ID))
                .thenReturn(new TurnModelSelection("gpt-5.4", 2, "high", null, null, false));
        assertThat(connector.serves(TENANT, SESSION_ID, null)).isFalse();

        when(sessions.findSessionModelSnapshot(TENANT, SESSION_ID))
                .thenReturn(new TurnModelSelection("qwen3.5-plus", 3, null, null, null, false));
        var activeTurn = mock(TurnSummary.class);
        when(activeTurn.turnId()).thenReturn("turn-1");
        var activeRecord = mock(TurnRecord.class);
        when(activeRecord.promptId()).thenReturn(PROMPT_ID);
        when(sessions.findActiveTurns(TENANT, List.of(SESSION_ID))).thenReturn(Map.of(SESSION_ID, activeTurn));
        when(sessions.findTurn(TENANT, SESSION_ID, "turn-1")).thenReturn(Optional.of(activeRecord));
        when(sessions.findTurnModelSnapshot(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(new TurnModelSelection("gpt-5.4", 2, "high", null, null, false));
        assertThat(connector.serves(TENANT, SESSION_ID, null)).isFalse();

        // Attachment-capable connector still lazily reads active Turn when Session snapshot is non-null (R2-22).
        clearInvocations(sessions);
        assertThat(attachmentsConnector.serves(TENANT, SESSION_ID, null)).isFalse();
        verify(sessions).findActiveTurns(TENANT, List.of(SESSION_ID));
    }

    @Test
    void submitForwardsReasoningEffortAndRefusesOlderHarnessBeforeSending() {
        var sessions = mock(AgentStateStore.class);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(null, false));
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(null, false)));
        var turnModel = new TurnModelSelection("gpt-5.4", 2, "xhigh", null, List.of("low", "xhigh"), false);
        when(sessions.findTurnModelSnapshot(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(turnModel);
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(new TurnSelection(turnModel, null));
        when(sessions.findTurnModelSelection(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(new WebShellModelSelection("gpt-5.4", 2, "xhigh"));
        when(sessions.findTurnApprovalSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(null);

        var oldClient = client(List.of("model-selection/1", "context-compression/1"));
        var oldConnector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(oldConnector, "client", oldClient);
        assertThatThrownBy(() -> oldConnector.submit(TENANT, SESSION_ID, PROMPT_ID, CONTENT, DIGEST, "turn-1", () -> true))
                .hasMessageContaining("reasoning effort");
        verify(oldClient, never()).submitTurn(any());

        assertThatThrownBy(() -> oldConnector.prepareContextCompression(TENANT, SESSION_ID, Map.of(
                "operationId", "op-1", "expectedCompactionRevision", 0,
                "modelSelection", Map.of("modelId", "gpt-5.4", "revision", 2, "reasoningEffort", "high"))))
                .hasMessageContaining("reasoning effort");
        when(sessions.findSessionModelSnapshot(TENANT, SESSION_ID))
                .thenReturn(new TurnModelSelection("gpt-5.4", 2, "high", null, null, false));
        assertThatThrownBy(() -> oldConnector.prepareContextCompression(TENANT, SESSION_ID, Map.of(
                "operationId", "op-session-effort", "expectedCompactionRevision", 0)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("unsupported_feature");
                });
        when(sessions.findSessionModelSnapshot(TENANT, SESSION_ID)).thenReturn(null);

        var newClient = client(List.of("model-selection/1", "reasoning-effort/1"));
        var plainNoWorkspace = sessionRecord(null, false, null);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(plainNoWorkspace);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(plainNoWorkspace));
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessSessionId()).thenReturn(SESSION_ID);
        when(ref.getHarnessClientId()).thenReturn("client-1");
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(newClient.createSession(any())).thenReturn(ref);
        when(newClient.loadSession(any())).thenReturn(ref);
        when(newClient.submitTurn(any())).thenReturn(mock(PromptReceipt.class));

        var newConnector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(newConnector, "client", newClient);
        newConnector.submit(TENANT, SESSION_ID, PROMPT_ID, CONTENT, DIGEST, "turn-1", () -> true);
        var captor = ArgumentCaptor.forClass(SubmitHarnessTurn.class);
        verify(newClient).submitTurn(captor.capture());
        Map<String, Object> body = ReflectionTestUtils.invokeMethod(captor.getValue(), "toJson");
        assertThat(body).isNotNull();
        assertThat(body.get("modelSelection"))
                .isEqualTo(Map.of("modelId", "gpt-5.4", "revision", 2L, "reasoningEffort", "xhigh"));
        verify(sessions, never()).findTurnModelSelection(any(), any(), any());
    }

    @Test
    void submitAndServesRequireHostModelCatalogFeatureWhenCatalogMetadataIsPresent() {
        var sessions = mock(AgentStateStore.class);
        var plain = sessionRecord(null, false);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(plain);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(plain));
        when(sessions.findSessionModelSnapshot(TENANT, SESSION_ID))
                .thenReturn(new TurnModelSelection("qwen-dynamic-32k", 1, null, 32_768L, List.of("low", "high"), true));
        var dynamicTurnModel = new TurnModelSelection(
                "qwen-dynamic-32k", 1, "high", 32_768L, List.of("low", "high"), true);
        when(sessions.findTurnModelSnapshot(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(dynamicTurnModel);
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(new TurnSelection(dynamicTurnModel, null));
        when(sessions.findTurnApprovalSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(null);

        var oldConnector = connector(sessions, List.of("model-selection/1", "reasoning-effort/1", "context-compression/1"));
        assertThat(oldConnector.supportsHostModelCatalog()).isFalse();
        assertThat(oldConnector.serves(TENANT, SESSION_ID, null)).isFalse();
        // R1-27: prepareContextCompression on a host-catalog session fails closed with 409 ManagedAgentException, not bare IllegalStateException.
        assertThatThrownBy(() -> oldConnector.prepareContextCompression(TENANT, SESSION_ID, Map.of(
                "operationId", "op-session", "expectedCompactionRevision", 0)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("unsupported_feature");
                });

        // R1-12: Re-stub findSessionModelSnapshot to catalog-free so active-Turn, doSubmit, and compression body guards are independently pinned.
        when(sessions.findSessionModelSnapshot(TENANT, SESSION_ID))
                .thenReturn(new TurnModelSelection("qwen-static", 2, null, null, null, false));
        var activeTurn = mock(TurnSummary.class);
        when(activeTurn.turnId()).thenReturn("turn-1");
        var activeRecord = mock(TurnRecord.class);
        when(activeRecord.promptId()).thenReturn(PROMPT_ID);
        when(sessions.findActiveTurns(TENANT, List.of(SESSION_ID))).thenReturn(Map.of(SESSION_ID, activeTurn));
        when(sessions.findTurn(TENANT, SESSION_ID, "turn-1")).thenReturn(Optional.of(activeRecord));
        assertThat(oldConnector.serves(TENANT, SESSION_ID, null)).isFalse();

        when(sessions.findActiveTurns(TENANT, List.of(SESSION_ID))).thenReturn(Map.of());
        assertThatThrownBy(() -> oldConnector.submit(TENANT, SESSION_ID, PROMPT_ID, CONTENT, DIGEST, "turn-1", () -> true))
                .hasMessageContaining("host model catalog");
        assertThatThrownBy(() -> oldConnector.prepareContextCompression(TENANT, SESSION_ID, Map.of(
                "operationId", "op-1", "expectedCompactionRevision", 0,
                "modelSelection", Map.of("modelId", "qwen-dynamic-32k", "revision", 1,
                        "contextWindowSize", 32_768L, "hostCatalog", true))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("unsupported_feature");
                    assertThat(error.getMessage()).contains("host model catalog");
                });
        assertThatThrownBy(() -> oldConnector.prepareContextCompression(TENANT, SESSION_ID, Map.of(
                "operationId", "op-efforts-only", "expectedCompactionRevision", 0,
                "modelSelection", Map.of("modelId", "qwen-dynamic-32k", "revision", 1,
                        "reasoningEfforts", List.of("low")))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("unsupported_feature");
                });

        var newClient = client(List.of("model-selection/1", "reasoning-effort/1", "host-model-catalog/1"));
        var noWorkspace = sessionRecord(null, false, null);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(noWorkspace);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(noWorkspace));
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessSessionId()).thenReturn(SESSION_ID);
        when(ref.getHarnessClientId()).thenReturn("client-1");
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(newClient.createSession(any())).thenReturn(ref);
        when(newClient.loadSession(any())).thenReturn(ref);
        when(newClient.submitTurn(any())).thenReturn(mock(PromptReceipt.class));

        var newConnector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(newConnector, "client", newClient);
        assertThat(newConnector.supportsHostModelCatalog()).isTrue();
        newConnector.submit(TENANT, SESSION_ID, PROMPT_ID, CONTENT, DIGEST, "turn-1", () -> true);
        var captor = ArgumentCaptor.forClass(SubmitHarnessTurn.class);
        verify(newClient).submitTurn(captor.capture());
        Map<String, Object> body = ReflectionTestUtils.invokeMethod(captor.getValue(), "toJson");
        assertThat(body).isNotNull();
        assertThat(body.get("modelSelection")).isEqualTo(Map.of(
                "modelId", "qwen-dynamic-32k",
                "revision", 1L,
                "reasoningEffort", "high",
                "contextWindowSize", 32_768L,
                "reasoningEfforts", List.of("low", "high"),
                "hostCatalog", true));
    }

    @Test
    void aReasoningDeclarationNeedsItsOwnFeatureAndIsSentWithTheTurn() {
        var declaration = new ReasoningDeclaration("openai-effort", List.of("low", "high"), "low", null);
        var declared = new TurnModelSelection("direct", 1, "none", null, List.of("low", "high"), true, declaration);
        var undeclared = new TurnModelSelection("plain", 2, null, null, null, true);
        var catalogFeatures = List.of("model-selection/1", "reasoning-effort/1", "host-model-catalog/1",
                "context-compression/1");
        var sessions = mock(AgentStateStore.class);
        var plain = sessionRecord(null, false);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(plain);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(plain));
        when(sessions.findTurnModelSnapshot(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(declared);
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(declared, null));

        var oldClient = client(catalogFeatures);
        var oldConnector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(oldConnector, "client", oldClient);
        assertThat(oldConnector.supportsModelReasoning()).isFalse();
        when(sessions.findSessionModelSnapshot(TENANT, SESSION_ID)).thenReturn(declared);
        assertThat(oldConnector.serves(TENANT, SESSION_ID, null)).isFalse();
        assertReasoningUnavailable(() -> oldConnector.prepareContextCompression(TENANT, SESSION_ID, Map.of(
                "operationId", "op-session", "expectedCompactionRevision", 0)));

        // The active Turn, the submitted Turn and the compression body are each checked on their own.
        when(sessions.findSessionModelSnapshot(TENANT, SESSION_ID)).thenReturn(undeclared);
        when(sessions.findActiveTurns(TENANT, List.of(SESSION_ID))).thenReturn(Map.of());
        assertThat(oldConnector.serves(TENANT, SESSION_ID, null)).isTrue();
        var activeTurn = mock(TurnSummary.class);
        when(activeTurn.turnId()).thenReturn("turn-1");
        var activeRecord = mock(TurnRecord.class);
        when(activeRecord.promptId()).thenReturn(PROMPT_ID);
        when(sessions.findActiveTurns(TENANT, List.of(SESSION_ID))).thenReturn(Map.of(SESSION_ID, activeTurn));
        when(sessions.findTurn(TENANT, SESSION_ID, "turn-1")).thenReturn(Optional.of(activeRecord));
        assertThat(oldConnector.serves(TENANT, SESSION_ID, null)).isFalse();
        when(sessions.findActiveTurns(TENANT, List.of(SESSION_ID))).thenReturn(Map.of());
        assertThatThrownBy(() -> oldConnector.submit(TENANT, SESSION_ID, PROMPT_ID, CONTENT, DIGEST, "turn-1", () -> true))
                .hasMessageContaining("model reasoning");
        verify(oldClient, never()).submitTurn(any());
        assertReasoningUnavailable(() -> oldConnector.prepareContextCompression(TENANT, SESSION_ID, Map.of(
                "operationId", "op-body", "expectedCompactionRevision", 0, "modelSelection", Map.of(
                        "modelId", "direct", "revision", 1, "hostCatalog", true, "reasoning", declaration.wireValue()))));

        var noWorkspace = sessionRecord(null, false, null);
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(noWorkspace);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(noWorkspace));
        var newClient = client(List.of("model-selection/1", "reasoning-effort/1", "host-model-catalog/1",
                "model-reasoning/1"));
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessSessionId()).thenReturn(SESSION_ID);
        when(ref.getHarnessClientId()).thenReturn("client-1");
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(newClient.createSession(any())).thenReturn(ref);
        when(newClient.loadSession(any())).thenReturn(ref);
        when(newClient.submitTurn(any())).thenReturn(mock(PromptReceipt.class));
        var newConnector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(newConnector, "client", newClient);
        newConnector.submit(TENANT, SESSION_ID, PROMPT_ID, CONTENT, DIGEST, "turn-1", () -> true);
        var captor = ArgumentCaptor.forClass(SubmitHarnessTurn.class);
        verify(newClient).submitTurn(captor.capture());
        Map<String, Object> body = ReflectionTestUtils.invokeMethod(captor.getValue(), "toJson");
        assertThat(body).isNotNull();
        assertThat(body.get("modelSelection")).isEqualTo(Map.of(
                "modelId", "direct", "revision", 1L, "reasoningEffort", "none",
                "reasoningEfforts", List.of("low", "high"), "hostCatalog", true,
                "reasoning", Map.of("profile", "openai-effort", "efforts", List.of("low", "high"),
                        "defaultEffort", "low")));
    }

    private static void assertReasoningUnavailable(ThrowingCallable action) {
        assertThatThrownBy(action).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("unsupported_feature");
            assertThat(error.getMessage()).contains("model reasoning");
        });
    }

    private static QwenHostedHarnessConnector connector(AgentStateStore sessions, List<String> features) {
        var connector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client(features));
        return connector;
    }

    private static HostedHarnessClient client(List<String> features) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(features);
        return client;
    }

    private static ManagedAgentProperties properties() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        return properties;
    }

    private static SessionRecord sessionRecord(String modelConfigDigest, boolean modelConfigReasoningEffort) {
        return sessionRecord(modelConfigDigest, modelConfigReasoningEffort, mock(ContextBinding.class));
    }

    private static SessionRecord sessionRecord(String modelConfigDigest, boolean modelConfigReasoningEffort,
            ContextBinding workspace) {
        return new SessionRecord(
                TENANT, SESSION_ID, "qwen-code", null, null, "ACTIVE", null, null,
                0L, 0L, 0L, 0L, 0L, null, 0L, workspace, "default", null, null, 0,
                modelConfigDigest, null, false, null, null, modelConfigReasoningEffort);
    }
}
