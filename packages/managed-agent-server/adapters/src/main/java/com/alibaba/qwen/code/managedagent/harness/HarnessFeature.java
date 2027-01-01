package com.alibaba.qwen.code.managedagent.harness;

import java.util.Collection;

/**
 * The Hosted Harness feature tokens behind the connectors' capability checks,
 * each with the feature it builds on, so the single and pooled connectors read
 * one definition.
 */
enum HarnessFeature {
    APPROVAL_SELECTION("approval-selection/1", null),
    ASK_USER_QUESTION_CONTROL("ask-user-question-control/1", null),
    LIVE_APPROVAL_SELECTION("live-approval-selection/1", APPROVAL_SELECTION),
    AUTO_APPROVAL("auto-approval/1", APPROVAL_SELECTION),
    PERMISSION_RULES("permission-rules/1", APPROVAL_SELECTION),
    AGENT_DEFINITION_APPROVAL_SELECTION("agent-definition-approval-selection/1", APPROVAL_SELECTION),
    EXTERNAL_SHELL_APPROVAL_SELECTION("external-shell-approval-selection/1", APPROVAL_SELECTION),
    PUBLIC_CHILD_AGENTS("public-child-agents/1", APPROVAL_SELECTION),
    EXTERNAL_PACKAGE_CHILDREN("external-workspace-package-children/1", PUBLIC_CHILD_AGENTS),
    PLAN_MODE("plan-mode/1", null),
    MODEL_SELECTION("model-selection/1", null),
    MODEL_CONFIGURATION("session-model-config/1", null),
    REASONING_EFFORT("reasoning-effort/1", null),
    HOST_MODEL_CATALOG("host-model-catalog/1", MODEL_SELECTION),
    MODEL_REASONING("model-reasoning/1", MODEL_SELECTION),
    SHELL_ENVIRONMENT("shell-environment/1", null),
    HOST_INSTRUCTIONS("host-instructions/1", null),
    DISABLED_SKILLS("disabled-skills/1", null),
    PERSONAL_MEMORY("session-memory/1", null),
    USER_MESSAGE_QUEUE("user-message-queue/1", null),
    USER_MESSAGE_SEND_NOW("user-message-send-now/1", USER_MESSAGE_QUEUE),
    CONTEXT_COMPRESSION("context-compression/1", null),
    INPUT_ATTACHMENTS("input-attachments/1", null),
    SESSION_SKILLS("session-skills/2", null),
    MANAGED_INSTRUCTIONS("managed-instructions/1", null),
    WORKSPACE_RULES("workspace-rules/1", MANAGED_INSTRUCTIONS),
    MCP_MANAGEMENT("session-mcp-management/1", null),
    CLIENT_FILES("client-files/1", null),
    SESSION_EXTENSIONS("session-extension-packages/1", null),
    SKILL_ALLOWED_TOOLS("skill-allowed-tools/1", SESSION_EXTENSIONS),
    MCP_TRUST("mcp-trust/1", SESSION_EXTENSIONS),
    SUBAGENT_APPROVAL_MODE("subagent-approval-mode/1", SESSION_EXTENSIONS),
    PACKAGE_PREPARATION("managed-package-preparation/1", null),
    PACKAGE_PREPARATION_LINK("managed-package-preparation-link/1", PACKAGE_PREPARATION),
    RUNTIME_SKILL_IMPORT("managed-runtime-skill-import/1", null),
    SIDE_QUERY("side-query/1", null),
    EVENT_INGEST("event-ingest/1", null),
    CROSS_WORKSPACE_DELEGATION("cross-workspace-delegation/1", null),
    SAME_WORKSPACE_WORKTREE_DELEGATION("same-workspace-worktree-delegation/1", null);

    private final String token;
    private final HarnessFeature requires;

    HarnessFeature(String token, HarnessFeature requires) {
        this.token = token;
        this.requires = requires;
    }

    boolean in(Collection<String> advertised) {
        return advertised.contains(token) && (requires == null || requires.in(advertised));
    }
}
