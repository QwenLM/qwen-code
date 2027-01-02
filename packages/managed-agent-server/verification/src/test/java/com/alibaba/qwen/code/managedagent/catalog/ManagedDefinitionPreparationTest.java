package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.contracts.definitions.ManagedAgentDefinitionPreparation.Command;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinition;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinitionRequest;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcDefinitionPreparationStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedDefinitionPreparationTest {
    private static final String TENANT = "tenant";
    private static final Instant DEADLINE = Instant.now().plusSeconds(60);
    private final ObjectMapper json = new ObjectMapper();
    private JdbcTemplate jdbc;
    private ManagedAgentDefinitionService definitions;
    private ManagedWorkspaceRegistry workspaces;
    private ManagedDefinitionPreparationService service;

    @BeforeEach
    void setUp() {
        var dataSource = new DriverManagerDataSource("jdbc:h2:mem:definition-preparation-"
                + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(dataSource);
        jdbc = new JdbcTemplate(dataSource);
        definitions = new ManagedAgentDefinitionService(
                new JdbcManagedAgentDefinitionStore(jdbc, new RequestDigests()),
                new RequestDigests(), json);
        workspaces = mock(ManagedWorkspaceRegistry.class);
        when(workspaces.accessOf(TENANT, "actor", "workspace")).thenReturn(WorkspaceAccess.OPERATOR);
        service = new ManagedDefinitionPreparationService(definitions,
                new JdbcDefinitionPreparationStore(jdbc, json), workspaces, new RequestDigests(), json);
    }

    @Test
    void preparesDefinitionAndReplaysWithoutCreatingAnotherRevision() throws Exception {
        var request = definitionRequest("qwen-test", "Review.", "default");

        var first = service.prepare(command("operation-1", request));
        var replay = service.prepare(command("operation-1", request));

        assertThat(first.operation().operationKey()).isEqualTo("operation-1");
        assertThat(first.operation().replayed()).isFalse();
        assertThat(first.definition().id()).matches("agent_[0-9a-f]{32}");
        assertThat(replay.definition()).isEqualTo(first.definition());
        assertThat(replay.operation().replayed()).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_agent_definition", Integer.class)).isOne();
        var saved = json.readTree(jdbc.queryForObject("SELECT result_json FROM ma_request_receipt"
                + " WHERE namespace = 'SOURCE_DEFINITION_PREPARATION'", String.class));
        assertThat(saved.at("/definition/id").asText()).isEqualTo(first.definition().id());
    }

    @Test
    void preparesADefinitionWithoutAModelOrApprovalMode() throws Exception {
        var request = definitionRequest(null, "Review.", null);

        var first = service.prepare(command("operation-1", request));
        var replay = service.prepare(command("operation-1", request));

        assertThat(replay.definition()).isEqualTo(first.definition());
        var definition = json.readTree(jdbc.queryForObject("SELECT definition_json FROM ma_agent_definition",
                String.class));
        assertThat(definition.has("model")).isFalse();
        assertThat(definition.at("/permission_policy/approval_mode").isMissingNode()).isTrue();
    }

    @Test
    void sameOperationKeyCannotChangeTheDefinitionPayload() {
        service.prepare(command("operation-1", definitionRequest("qwen-test", "Review.", "default")));

        assertThatThrownBy(() -> service.prepare(
                command("operation-1", definitionRequest("qwen-test", "Changed.", "default"))))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_agent_definition", Integer.class)).isOne();
    }

    @Test
    void isolatesSameOperationKeyAcrossDifferentActorsInOneTenant() {
        when(workspaces.accessOf(TENANT, "actor-2", "workspace")).thenReturn(WorkspaceAccess.OPERATOR);
        var first = service.prepare(command("operation-1",
                definitionRequest("qwen-test", "Actor 1 prompt.", "default")));
        var second = service.prepare(new Command(TENANT, "actor-2", "workspace", "workspace", "operation-1",
                definitionRequest("qwen-test", "Actor 2 prompt.", "default"), DEADLINE));

        assertThat(second.operation().replayed()).isFalse();
        assertThat(second.definition().id()).isNotEqualTo(first.definition().id());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_agent_definition", Integer.class)).isEqualTo(2);
    }

    @Test
    void requiresWorkspaceOperatorAccess() {
        when(workspaces.accessOf(TENANT, "actor", "workspace")).thenReturn(WorkspaceAccess.READER);

        assertThatThrownBy(() -> service.prepare(
                command("operation-1", definitionRequest("qwen-test", "Review.", "default"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(403);
                    assertThat(error.getCode()).isEqualTo("definition_scope_forbidden");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_agent_definition", Integer.class)).isZero();
    }

    @Test
    void refusesExpiredDeadlineBeforeCreatingDefinition() {
        var expired = new Command(TENANT, "actor", "workspace", "workspace", "operation-1",
                definitionRequest("qwen-test", "Review.", "default"), Instant.now().minusSeconds(1));

        assertThatThrownBy(() -> service.prepare(expired))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("definition_preparation_deadline_exceeded"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_agent_definition", Integer.class)).isZero();
    }

    @Test
    void readsSettledDefinitionAfterLosingTheCompletionResponse() {
        var store = org.mockito.Mockito.spy(new JdbcDefinitionPreparationStore(jdbc, json));
        org.mockito.Mockito.doAnswer(invocation -> {
            invocation.callRealMethod();
            throw new ManagedAgentException(503, "result_unavailable", "Connection lost.");
        }).when(store).complete(anyString(), anyString(), anyString(),
                any(AgentDefinition.class), anyString(), anyLong());
        service = new ManagedDefinitionPreparationService(definitions, store, workspaces,
                new RequestDigests(), json);

        var result = service.prepare(command("operation-1", definitionRequest("qwen-test", "Review.", "default")));

        assertThat(result.operation().replayed()).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_agent_definition", Integer.class)).isOne();
    }

    @Test
    void rejectsMalformedIdentifiersAndNullCommand() {
        assertThatThrownBy(() -> service.prepare(null)).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new Command(TENANT, "actor", "workspace", "workspace", "bad key",
                definitionRequest("qwen-test", "Review.", "default"), DEADLINE))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> new Command(TENANT, "actor", "workspace", "workspace", "operation-1",
                null, DEADLINE))
                .isInstanceOf(IllegalArgumentException.class);
    }

    private static Command command(String operationKey, AgentDefinitionRequest request) {
        return new Command(TENANT, "actor", "workspace", "workspace", operationKey, request, DEADLINE);
    }

    private static AgentDefinitionRequest definitionRequest(String modelId, String instructions, String approvalMode) {
        return new AgentDefinitionRequest(
                modelId == null ? null : Map.of("id", modelId),
                instructions,
                List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-files/1")),
                null,
                null,
                null,
                approvalMode == null ? Map.of() : Map.of("approval_mode", approvalMode),
                null,
                null);
    }
}
