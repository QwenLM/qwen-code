package com.alibaba.qwen.code.managedagent.contracts.definitions;

import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinition;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinitionRequest;

import java.time.Instant;
import java.util.regex.Pattern;

public interface ManagedAgentDefinitionPreparation {
    PrepareReceipt prepare(Command command);

    record Command(String tenantId, String actorId, String workspaceId,
            String executionScope, String operationKey,
            AgentDefinitionRequest definition, Instant deadline) {
        private static final Pattern IDENTIFIER = Pattern.compile("[A-Za-z0-9._:-]{1,128}");

        public Command {
            requireId("tenantId", tenantId);
            requireId("actorId", actorId);
            requireId("workspaceId", workspaceId);
            requireId("executionScope", executionScope);
            requireId("operationKey", operationKey);
            if (definition == null || deadline == null) {
                throw new IllegalArgumentException("Incomplete definition preparation command");
            }
        }

        private static void requireId(String field, String value) {
            if (value == null || !IDENTIFIER.matcher(value).matches()) {
                throw new IllegalArgumentException(field + " must be a bounded nonblank identifier");
            }
        }
    }

    record OperationRef(String operationKey, boolean replayed) {
        public OperationRef {
            if (operationKey == null || operationKey.isBlank()) {
                throw new IllegalArgumentException("operationKey is required");
            }
        }
    }

    record PrepareReceipt(OperationRef operation, AgentDefinition definition) {
        public PrepareReceipt {
            if (operation == null || definition == null) {
                throw new IllegalArgumentException("PrepareReceipt is incomplete");
            }
        }
    }
}
