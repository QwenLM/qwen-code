package com.alibaba.qwen.code.managedagent.contracts.instructions;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;

/** The user and Workspace instruction layers a Session pins when the Harness first creates it. */
public interface ManagedSessionInstructions {
    /**
     * Pins the Session's layers once and answers the same refs afterwards; a
     * null ref is an empty layer. {@code resourceWorkspaceId} scopes the
     * published resources as the Session's other configuration resources.
     */
    Pinned pin(String tenantId, String sessionId, String resourceWorkspaceId);

    record Pinned(ToolResultResourceRef workspace, ToolResultResourceRef user) {
    }
}
