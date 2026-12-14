package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ManagedMcpManagementCommand;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ManagedMcpServerPin;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.validation.Validation;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedMcpManagementServiceTest {
    private final AgentStateStore store = mock(AgentStateStore.class);
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final ManagedMcpManagementService service = new ManagedMcpManagementService(sessions, store, harness, new ObjectMapper());
    private final SessionRecord session = mock(SessionRecord.class);

    @BeforeEach
    void setUp() {
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(store.requireMcpManagement(eq("tenant"), anyString(), eq("session"), any())).thenReturn(session);
        when(harness.supportsMcpManagement()).thenReturn(true);
        when(harness.supportsLifecycle("hosted-workspace-shell/1")).thenReturn(true);
        when(harness.manageMcp(eq("tenant"), eq("session"), any())).thenReturn(snapshot());
    }

    @Test
    void keysOneCommandByActorSessionAndIdempotencyKeyWithoutCopyingRecipes() {
        var command = new ManagedMcpManagementCommand("add", "docs", 0L,
                new ManagedMcpServerPin("docs", 2, "a".repeat(64)));
        service.submit("tenant", "actor", "session", "key", command);
        service.submit("tenant", "actor", "session", "key", command);
        service.submit("tenant", "second", "session", "key", command);
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Map<String, Object>> requests = ArgumentCaptor.forClass(Map.class);
        verify(harness, org.mockito.Mockito.times(3)).manageMcp(eq("tenant"), eq("session"), requests.capture());
        var values = requests.getAllValues();
        assertThat(values.get(0)).isEqualTo(values.get(1));
        assertThat(values.get(2).get("operationId")).isNotEqualTo(values.get(0).get("operationId"));
        assertThat(values.get(0)).containsOnlyKeys("operationId", "actorKey", "action", "serverId", "expectedRevision", "server");
        assertThat(((Map<?, ?>) values.get(0).get("server")).keySet()).isEqualTo(Set.of("serverId", "serverRevision", "definitionDigest"));
    }

    @Test
    void oldHarnessAnswersUnsupportedWithoutCreatingOrLoadingASession() {
        when(harness.supportsMcpManagement()).thenReturn(false);
        assertThat(service.get("tenant", "actor", "session").path("supported").asBoolean()).isFalse();
        verify(harness, never()).mcpManagement(anyString(), anyString());
        assertThatThrownBy(() -> service.submit("tenant", "actor", "session", "key",
                new ManagedMcpManagementCommand("restart", "docs", 0L, null)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("unsupported_feature"));
    }

    @Test
    void operatorAdmissionPrecedesInventoryAndAStatusReadNeverSubmits() {
        when(store.requireMcpManagement("tenant", "reader", "session", null)).thenThrow(
                new ManagedAgentException(403, "session_operation_forbidden", "Forbidden"));
        assertThatThrownBy(() -> service.get("tenant", "reader", "session")).isInstanceOf(ManagedAgentException.class);
        verify(harness, never()).mcpManagement(anyString(), anyString());
        String operation = "11111111-1111-4111-8111-111111111111";
        when(harness.mcpManagementOperation("tenant", "session", operation)).thenReturn(snapshot());
        assertThat(service.operation("tenant", "actor", "session", operation).path("sessionId").asText()).isEqualTo("session");
        verify(harness, never()).manageMcp(anyString(), anyString(), any());
    }

    @Test
    void reportsTheRequiredExplicitLoadWithoutRetryingTheOriginalOperation() {
        var refusal = mock(HarnessHttpFailure.class);
        when(refusal.getStatusCode()).thenReturn(409);
        when(refusal.getErrorCode()).thenReturn("hosted_mcp_session_load_required");
        when(harness.mcpManagement("tenant", "session")).thenThrow(refusal);
        assertThatThrownBy(() -> service.get("tenant", "actor", "session"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("hosted_mcp_session_load_required");
                    assertThat(error.getMessage()).isEqualTo("Continue or recover the Session before managing MCP servers.");
                });
        verify(harness).mcpManagement("tenant", "session");
        verify(harness, never()).createOrLoad(anyString(), anyString(), anyBoolean());
        verify(harness, never()).manageMcp(anyString(), anyString(), any());
    }

    @Test
    void boundsTheHarnessReportedRevisionAtTheSharedCounterCeiling() {
        var operation = "11111111-1111-4111-8111-111111111111";
        // The accepted side first: without this stub the mock returns an empty
        // body, `requireSnapshot` rejects it, and the assertion below never
        // runs — the refusal half would be green for the wrong reason.
        when(harness.mcpManagementOperation("tenant", "session", operation))
                .thenReturn(snapshot(9_007_199_254_740_990L));
        assertThat(service.operation("tenant", "actor", "session", operation)
                .path("revision").asLong()).isEqualTo(9_007_199_254_740_990L);
        // The final committed revision is valid to read even though no
        // subsequent command can increment it.
        when(harness.mcpManagementOperation("tenant", "session", operation)).thenReturn(snapshot(9_007_199_254_740_991L));
        assertThat(service.operation("tenant", "actor", "session", operation)
                .path("revision").asLong()).isEqualTo(9_007_199_254_740_991L);
    }

    @Test
    void readsBackTheFinalRevisionCommittedByTheHighestAdmissibleCommand() {
        var command = new ManagedMcpManagementCommand("add", "docs", 9_007_199_254_740_990L,
                new ManagedMcpServerPin("docs", 2, "a".repeat(64)));
        when(harness.manageMcp(eq("tenant"), eq("session"), any()))
                .thenReturn(snapshot(9_007_199_254_740_991L));
        assertThat(service.submit("tenant", "actor", "session", "key", command)
                .path("revision").asLong()).isEqualTo(9_007_199_254_740_991L);
    }

    @Test
    void letsLegacyCommandIdentitiesReachTheHarnessForReplayValidation() {
        var legacy = new ManagedMcpManagementCommand("add", "docs", 0L,
                new ManagedMcpServerPin("docs", 9_007_199_254_740_991L, "a".repeat(64)));
        var unsafe = new ManagedMcpManagementCommand("add", "docs", 0L,
                new ManagedMcpServerPin("docs", 9_007_199_254_740_992L, "a".repeat(64)));
        try (var factory = Validation.buildDefaultValidatorFactory()) {
            assertThat(factory.getValidator().validate(legacy)).isEmpty();
            assertThat(factory.getValidator().validate(unsafe)).isNotEmpty();
        }
        service.submit("tenant", "actor", "session", "original-key", legacy);
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Map<String, Object>> request = ArgumentCaptor.forClass(Map.class);
        verify(harness).manageMcp(eq("tenant"), eq("session"), request.capture());
        assertThat(((Map<?, ?>) request.getValue().get("server")).get("serverRevision"))
                .isEqualTo(9_007_199_254_740_991L);
    }

    @Test
    void refusesAnExpectedRevisionThatCannotBeIncremented() {
        var command = new ManagedMcpManagementCommand("add", "docs", 9_007_199_254_740_991L,
                new ManagedMcpServerPin("docs", 2, "a".repeat(64)));
        assertThatThrownBy(() -> service.submit("tenant", "actor", "session", "key", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                    assertThat(failure.getStatus()).isEqualTo(400);
                    assertThat(failure.getCode()).isEqualTo("invalid_request");
                });
        verify(harness, never()).manageMcp(any(), any(), any());
    }

    private static Map<String, Object> snapshot() {
        return snapshot(0L);
    }

    private static Map<String, Object> snapshot(long revision) {
        return Map.of("sessionId", "session", "revision", revision, "supported", true,
                "servers", List.of(), "availableServers", List.of());
    }
}
