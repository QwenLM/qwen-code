package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinition;

import java.util.Base64;
import java.util.Optional;

public interface ManagedDefinitionPreparationStore {
    enum State {
        PENDING,
        PREPARED
    }

    record Preparation(State state, AgentDefinition definition) {
        public Preparation {
            if (state == null || state == State.PREPARED && definition == null) {
                throw new IllegalArgumentException("Preparation is incomplete");
            }
        }
    }

    Preparation begin(String tenantId, String scopeId, String operationKey,
            String requestDigest, byte[] actorKey, long now);

    void complete(String tenantId, String scopeId, String operationKey,
            AgentDefinition definition, String resultJson, long now);

    Optional<Preparation> find(String tenantId, String scopeId, String operationKey,
            String requestDigest);

    default String actorScope(byte[] actorKey) {
        return Base64.getEncoder().encodeToString(actorKey);
    }
}
