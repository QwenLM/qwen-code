package com.alibaba.qwen.code.managedagent.contracts.extensions;

import java.util.List;

/**
 * Policy SPI for authorizing extension-declared permissions (starting with Skill
 * {@code allowedTools}, extensible to MCP trust and subagent approvalMode).
 */
public interface ManagedExtensionPermissionPolicy {
    public static final String REASON_POLICY_DISABLED = "policy_disabled";
    public static final String REASON_PUBLISHER_UNAUTHORIZED = "publisher_unauthorized";
    public static final String REASON_RULE_UNSUPPORTED = "rule_unsupported";
    public static final String REASON_DANGEROUS_RULE_REFUSED = "dangerous_rule_refused";
    public static final String REASON_RULE_NOT_PERMITTED = "rule_not_permitted";
    public static final String REASON_SERVER_NOT_PERMITTED = "server_not_permitted";
    public static final String REASON_MODE_NOT_PERMITTED = "mode_not_permitted";

    public record Context(String tenantId, String workspaceId, String sessionId) { }

    public record Publisher(String actorId, boolean actorHasOperatorAccess, String sourceProviderId) { }

    public record RefusedGrant(String rule, String reason) { }

    public record SkillGrantDecision(
            String policyVersion,
            List<String> permittedRules,
            List<RefusedGrant> refusedGrants) { }

    public record McpTrustDecision(
            String policyVersion,
            boolean trusted,
            String refusedReason) {
        public McpTrustDecision {
            if (trusted) {
                refusedReason = null;
            } else if (refusedReason == null || refusedReason.isBlank()) {
                refusedReason = REASON_SERVER_NOT_PERMITTED;
            }
        }
    }

    public record SubagentApprovalDecision(
            String policyVersion,
            String maxApprovalMode,
            String refusedReason) { }

    /** Whether this policy may grant Skill {@code allowedTools} rules (shared with capability gates). */
    public default boolean isSkillAllowedToolsEnabled() {
        return false;
    }

    /** Whether this policy may grant extension MCP {@code trust: true} (shared with capability gates). */
    public default boolean isMcpTrustEnabled() {
        return false;
    }

    /** Whether this policy may elevate extension subagent {@code approvalMode} above {@code default}. */
    public default boolean isSubagentApprovalModeEnabled() {
        return false;
    }

    /** A stable configuration fingerprint that changes whenever a policy decision changes. */
    public String version(String tenantId, String workspaceId);

    /** Evaluates which Skill {@code allowedTools} rules may be granted under current policy. */
    public SkillGrantDecision evaluateSkillAllowedTools(
            Context context,
            ManagedExtensionPackages.Pin pin,
            Publisher publisher,
            String skillName,
            List<String> requestedRules);

    /** Evaluates whether an extension MCP server declaring {@code trust: true} may be trusted. */
    public default McpTrustDecision evaluateMcpTrust(
            Context context,
            ManagedExtensionPackages.Pin pin,
            Publisher publisher,
            String serverName) {
        return new McpTrustDecision(
                version(context.tenantId(), context.workspaceId()),
                false,
                REASON_POLICY_DISABLED);
    }

    /** Evaluates the maximum child approval mode an extension subagent declaration may acquire. */
    public default SubagentApprovalDecision evaluateSubagentApprovalMode(
            Context context,
            ManagedExtensionPackages.Pin pin,
            Publisher publisher,
            String agentName,
            String declaredMode) {
        return new SubagentApprovalDecision(
                version(context.tenantId(), context.workspaceId()),
                "default",
                REASON_POLICY_DISABLED);
    }
}
