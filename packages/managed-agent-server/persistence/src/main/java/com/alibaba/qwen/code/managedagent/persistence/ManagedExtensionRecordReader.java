package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.Optional;

/**
 * Interface boundary for {@link JdbcManagedExtensionRecordStore} reads consumed by
 * {@link ManagedAgentStore} and {@link JdbcManagedSessionSkills}. Keeping {@code @Lazy}
 * cycle-breaking references on this interface ensures Spring uses a JDK dynamic proxy
 * instead of colliding with the pre-generated CGLIB repository proxy in AOT mode.
 */
public interface ManagedExtensionRecordReader {
    StoredResource readCommittedResource(String tenantId, String sessionId, JsonNode reference);

    JsonNode readRecordResource(String tenantId, String sessionId, JsonNode reference);

    Optional<JsonNode> findRecord(String tenantId, String sessionId, String domain, String recordId);
}
