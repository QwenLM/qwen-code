package com.alibaba.qwen.code.managedagent.contracts.instructions;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;

/** The user and Workspace instruction layers and the Workspace rules a Session pins when the Harness first creates it. */
public interface ManagedSessionInstructions {
    /**
     * Pins the Session's layers once and answers the same refs afterwards; a
     * null ref is an empty layer. {@code resourceWorkspaceId} scopes the
     * published resources as the Session's other configuration resources.
     * A first pin without {@code rulesSupported} leaves the rules out.
     */
    Pinned pin(String tenantId, String sessionId, String resourceWorkspaceId, boolean rulesSupported);

    /** Whether the Session pinned Workspace rules, so that only a Harness that knows them may hold it. */
    boolean hasRules(String tenantId, String sessionId);

    record Pinned(ToolResultResourceRef workspace, ToolResultResourceRef user, ToolResultResourceRef rules) {
    }
}
