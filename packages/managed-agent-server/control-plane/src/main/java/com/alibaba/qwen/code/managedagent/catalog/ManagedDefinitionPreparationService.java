package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.contracts.definitions.ManagedAgentDefinitionPreparation;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinition;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.repository.ManagedDefinitionPreparationStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.util.Map;

@Service
public final class ManagedDefinitionPreparationService implements ManagedAgentDefinitionPreparation {
    private final ManagedAgentDefinitionService definitions;
    private final ManagedDefinitionPreparationStore preparations;
    private final ManagedWorkspaceRegistry workspaces;
    private final RequestDigests digests;
    private final ObjectMapper json;

    public ManagedDefinitionPreparationService(ManagedAgentDefinitionService definitions,
            ManagedDefinitionPreparationStore preparations,
            ManagedWorkspaceRegistry workspaces, RequestDigests digests,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.definitions = definitions;
        this.preparations = preparations;
        this.workspaces = workspaces;
        this.digests = digests;
        this.json = json;
    }

    @Override
    public PrepareReceipt prepare(Command command) {
        if (command == null) {
            throw new IllegalArgumentException("command is required");
        }
        var access = workspaces.accessOf(command.tenantId(), command.actorId(), command.workspaceId());
        if (!access.atLeast(WorkspaceAccess.OPERATOR)) {
            throw new ManagedAgentException(403, "definition_scope_forbidden",
                    "The caller cannot prepare a definition in this Workspace.");
        }
        byte[] actor = ManagedSchemaKeys.identity(command.actorId());
        String scope = preparations.actorScope(actor);
        String commandDigest = commandDigest(command);
        var previous = preparations.begin(command.tenantId(), scope, command.operationKey(),
                commandDigest, actor, System.currentTimeMillis());
        if (previous.state() == ManagedDefinitionPreparationStore.State.PREPARED) {
            return new PrepareReceipt(new OperationRef(command.operationKey(), true),
                    previous.definition());
        }
        requireDeadline(command.deadline());
        String definitionKey = "prep-" + ManagedSchemaKeys.key(
                "definition-preparation", command.tenantId(), scope, command.operationKey());
        var result = definitions.create(command.tenantId(), definitionKey,
                command.definition());
        return complete(command, scope, commandDigest, result.definition());
    }

    private PrepareReceipt complete(Command command, String scope, String commandDigest,
            AgentDefinition definition) {
        try {
            preparations.complete(command.tenantId(), scope, command.operationKey(), definition,
                    json.writeValueAsString(Map.of("definition", definition)), System.currentTimeMillis());
            return new PrepareReceipt(new OperationRef(command.operationKey(), false), definition);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("The preparation result cannot be saved", error);
        } catch (ManagedAgentException conflict) {
            var saved = preparations.find(command.tenantId(), scope, command.operationKey(), commandDigest)
                    .orElseThrow(() -> conflict);
            if (saved.state() != ManagedDefinitionPreparationStore.State.PREPARED
                    || !saved.definition().equals(definition)) {
                throw conflict;
            }
            return new PrepareReceipt(new OperationRef(command.operationKey(), true),
                    saved.definition());
        }
    }

    private String commandDigest(Command command) {
        return digests.digest(Map.of(
                "tenantId", command.tenantId(),
                "actorId", command.actorId(),
                "workspaceId", command.workspaceId(),
                "executionScope", command.executionScope(),
                "definition", command.definition()));
    }

    private static void requireDeadline(Instant deadline) {
        if (!Instant.now().isBefore(deadline) || Thread.currentThread().isInterrupted()) {
            throw new ManagedAgentException(409, "definition_preparation_deadline_exceeded",
                    "The definition preparation deadline has passed.");
        }
    }
}
