package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.apache.commons.codec.digest.DigestUtils;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TreeSet;

/**
 * Default fail-closed {@link ManagedExtensionPermissionPolicy} driven by flat
 * {@code qwen.managed-agent.extensions.skill-*} deployment properties.
 */
public final class DefaultManagedExtensionPermissionPolicy implements ManagedExtensionPermissionPolicy {
    private static final Set<String> SHELL_TOOLS = Set.of(
            "Bash", "Shell", "ShellTool", "run_shell_command", "monitor", "Monitor", "MonitorTool");
    private static final Set<String> ALWAYS_DANGEROUS_TOOLS = Set.of(
            "Agent", "AgentTool", "agent", "Task", "Skill", "SkillTool", "skill");
    private static final Set<String> DANGEROUS_INTERPRETERS = Set.of(
            "bash", "sh", "zsh", "fish", "csh", "tcsh", "dash", "ksh",
            "cmd", "pwsh", "powershell",
            "python", "python3", "python2", "node", "nodejs", "deno", "tsx", "bun",
            "ruby", "perl", "php", "lua", "julia", "r", "rscript", "groovy",
            "awk", "gawk", "mawk", "nawk", "sed", "osascript",
            "cargo", "npm", "pnpm", "yarn", "make", "gmake", "gradle", "mvn",
            "rake", "task", "just", "go",
            "npx", "bunx", "pnpx", "uvx", "pipx", "dlx",
            "ssh", "sudo", "su", "doas", "env", "xargs", "eval", "exec", "source");

    private final ManagedAgentSettings properties;
    private final HarnessRules harnessRules;

    public DefaultManagedExtensionPermissionPolicy(
            ManagedAgentSettings properties,
            HarnessRules harnessRules) {
        this.properties = properties;
        this.harnessRules = harnessRules;
    }

    @Override
    public boolean isSkillAllowedToolsEnabled() {
        return properties.getExtensions().isSkillAllowedToolsEnabled();
    }

    @Override
    public boolean isMcpTrustEnabled() {
        return properties.getExtensions().isMcpTrustEnabled();
    }

    @Override
    public boolean isSubagentApprovalModeEnabled() {
        return properties.getExtensions().isSubagentApprovalModeEnabled();
    }

    @Override
    public String version(String tenantId, String workspaceId) {
        var ext = properties.getExtensions();
        String canonical = ext.isSkillAllowedToolsEnabled()
                + "\0" + new TreeSet<>(ext.getSkillGrantAllowedActors())
                + "\0" + new TreeSet<>(ext.getSkillGrantAllowedSources())
                + "\0" + new TreeSet<>(ext.getSkillGrantAllowedRules())
                + "\0" + new TreeSet<>(ext.getSkillGrantDeniedRules())
                + "\0" + ext.isMcpTrustEnabled()
                + "\0" + new TreeSet<>(ext.getMcpTrustAllowedActors())
                + "\0" + new TreeSet<>(ext.getMcpTrustAllowedSources())
                + "\0" + new TreeSet<>(ext.getMcpTrustAllowedServers())
                + "\0" + ext.isSubagentApprovalModeEnabled()
                + "\0" + new TreeSet<>(ext.getSubagentApprovalModeAllowedActors())
                + "\0" + new TreeSet<>(ext.getSubagentApprovalModeAllowedSources())
                + "\0" + ext.getSubagentApprovalModeMax();
        return "v1:" + DigestUtils.sha256Hex(canonical.getBytes(StandardCharsets.UTF_8));
    }

    @Override
    public SkillGrantDecision evaluateSkillAllowedTools(
            Context context,
            Pin pin,
            Publisher publisher,
            String skillName,
            List<String> requestedRules) {
        String policyVersion = version(context.tenantId(), context.workspaceId());
        if (requestedRules == null || requestedRules.isEmpty()) {
            return new SkillGrantDecision(policyVersion, List.of(), List.of());
        }
        var ext = properties.getExtensions();
        boolean enabled = ext.isSkillAllowedToolsEnabled();
        boolean publisherAllowed = enabled && isPublisherAuthorized(ext, publisher);
        List<String> allowedRules = ext.getSkillGrantAllowedRules();
        List<String> deniedRules = ext.getSkillGrantDeniedRules();
        boolean allowWildcard = allowedRules.contains("*");

        List<String> permitted = new ArrayList<>();
        List<RefusedGrant> refused = new ArrayList<>();
        for (String rule : requestedRules) {
            if (!harnessRules.validPermissionRule(rule)) {
                refused.add(new RefusedGrant(rule, REASON_RULE_UNSUPPORTED));
                continue;
            }
            if (!enabled) {
                refused.add(new RefusedGrant(rule, REASON_POLICY_DISABLED));
                continue;
            }
            if (!publisherAllowed) {
                refused.add(new RefusedGrant(rule, REASON_PUBLISHER_UNAUTHORIZED));
                continue;
            }
            if (deniedRules.contains(rule)) {
                refused.add(new RefusedGrant(rule, REASON_RULE_NOT_PERMITTED));
                continue;
            }
            if (allowedRules.contains(rule)) {
                permitted.add(rule);
                continue;
            }
            if (allowWildcard) {
                if (isDangerousRule(rule)) {
                    refused.add(new RefusedGrant(rule, REASON_DANGEROUS_RULE_REFUSED));
                } else {
                    permitted.add(rule);
                }
                continue;
            }
            refused.add(new RefusedGrant(rule, REASON_RULE_NOT_PERMITTED));
        }
        return new SkillGrantDecision(policyVersion, List.copyOf(permitted), List.copyOf(refused));
    }

    @Override
    public McpTrustDecision evaluateMcpTrust(
            Context context,
            Pin pin,
            Publisher publisher,
            String serverName) {
        String policyVersion = version(context.tenantId(), context.workspaceId());
        var ext = properties.getExtensions();
        if (!ext.isMcpTrustEnabled()) {
            return new McpTrustDecision(policyVersion, false, REASON_POLICY_DISABLED);
        }
        if (!isPublisherAuthorized(ext.getMcpTrustAllowedActors(), ext.getMcpTrustAllowedSources(), publisher)) {
            return new McpTrustDecision(policyVersion, false, REASON_PUBLISHER_UNAUTHORIZED);
        }
        List<String> allowedServers = ext.getMcpTrustAllowedServers();
        boolean validBareName = serverName != null && !serverName.isBlank() && !serverName.contains(":");
        String qualified = validBareName && pin != null && pin.extensionId() != null
                ? pin.extensionId() + ":" + serverName
                : null;
        if (allowedServers.contains("*")
                || (validBareName && allowedServers.contains(serverName))
                || (qualified != null && allowedServers.contains(qualified))) {
            return new McpTrustDecision(policyVersion, true, null);
        }
        return new McpTrustDecision(policyVersion, false, REASON_SERVER_NOT_PERMITTED);
    }

    @Override
    public SubagentApprovalDecision evaluateSubagentApprovalMode(
            Context context,
            Pin pin,
            Publisher publisher,
            String agentName,
            String declaredMode) {
        String policyVersion = version(context.tenantId(), context.workspaceId());
        int requestedRank = subagentModeRank(declaredMode);
        if (requestedRank == 0) {
            return new SubagentApprovalDecision(policyVersion, "default", null);
        }
        var ext = properties.getExtensions();
        if (!ext.isSubagentApprovalModeEnabled()) {
            return new SubagentApprovalDecision(policyVersion, "default", REASON_POLICY_DISABLED);
        }
        if (!isPublisherAuthorized(
                ext.getSubagentApprovalModeAllowedActors(),
                ext.getSubagentApprovalModeAllowedSources(),
                publisher)) {
            return new SubagentApprovalDecision(policyVersion, "default", REASON_PUBLISHER_UNAUTHORIZED);
        }
        String maxMode = ext.getSubagentApprovalModeMax();
        if (maxMode == null || !Set.of("default", "auto-edit", "yolo").contains(maxMode)) {
            maxMode = "default";
        }
        String refusedReason = requestedRank > subagentModeRank(maxMode) ? REASON_MODE_NOT_PERMITTED : null;
        return new SubagentApprovalDecision(policyVersion, maxMode, refusedReason);
    }

    private static int subagentModeRank(String mode) {
        if ("yolo".equals(mode)) {
            return 2;
        }
        if ("auto-edit".equals(mode)) {
            return 1;
        }
        return 0;
    }

    private static boolean isPublisherAuthorized(
            ManagedAgentSettings.Extensions ext,
            Publisher publisher) {
        return isPublisherAuthorized(ext.getSkillGrantAllowedActors(), ext.getSkillGrantAllowedSources(), publisher);
    }

    private static boolean isPublisherAuthorized(
            List<String> allowedActors,
            List<String> allowedSources,
            Publisher publisher) {
        if (publisher == null) {
            return false;
        }
        if (publisher.sourceProviderId() != null) {
            return allowedSources.contains("*") || allowedSources.contains(publisher.sourceProviderId());
        }
        if (publisher.actorId() == null || !publisher.actorHasOperatorAccess()) {
            return false;
        }
        return allowedActors.contains("*") || allowedActors.contains(publisher.actorId());
    }

    /**
     * Conservative check mirroring Core {@code isDangerousAllowRule} so wildcard
     * {@code allowed-rules: "*"} never grants unrestricted shell, interpreter,
     * Agent, or Skill bypasses.
     */
    static boolean isDangerousRule(String rule) {
        int open = rule.indexOf('(');
        if (open < 0) {
            return SHELL_TOOLS.contains(rule) || ALWAYS_DANGEROUS_TOOLS.contains(rule);
        }
        String tool = rule.substring(0, open);
        if (ALWAYS_DANGEROUS_TOOLS.contains(tool)) {
            return true;
        }
        if (!SHELL_TOOLS.contains(tool) || !rule.endsWith(")")) {
            return false;
        }
        String content = rule.substring(open + 1, rule.length() - 1).trim().toLowerCase(Locale.ROOT);
        if (content.isEmpty() || "*".equals(content)) {
            return true;
        }
        String firstToken = leadingCommandToken(content);
        if (firstToken.startsWith("*")) {
            return true;
        }
        if (!isInterpreterToken(firstToken)) {
            return false;
        }
        int colonIndex = matcherColonIndex(content);
        boolean hasMatcherColon = colonIndex >= 0;
        if (firstToken.equals(content) && !hasMatcherColon) {
            return true;
        }
        if (content.contains("*")) {
            return true;
        }
        if (hasMatcherColon) {
            return content.substring(colonIndex + 1).trim().isEmpty();
        }
        return false;
    }

    private static boolean isWindowsDrivePrefix(String content) {
        return content.length() >= 3
                && content.charAt(0) >= 'a' && content.charAt(0) <= 'z'
                && content.charAt(1) == ':'
                && (content.charAt(2) == '/' || content.charAt(2) == '\\');
    }

    private static int matcherColonIndex(String content) {
        int firstColon = content.indexOf(':');
        if (firstColon < 0) {
            return -1;
        }
        return isWindowsDrivePrefix(content) ? content.indexOf(':', 2) : firstColon;
    }

    private static String leadingCommandToken(String content) {
        if (isWindowsDrivePrefix(content)) {
            int exeIndex = content.indexOf(".exe");
            if (exeIndex >= 0) {
                return content.substring(0, exeIndex + 4);
            }
        }
        for (int i = 0; i < content.length(); i++) {
            if (Character.isWhitespace(content.charAt(i))) {
                return content.substring(0, i);
            }
        }
        return content;
    }

    private static boolean isInterpreterToken(String rawToken) {
        if (rawToken.isEmpty()) {
            return false;
        }
        int end = rawToken.length();
        while (end > 0 && rawToken.charAt(end - 1) == '*') {
            end--;
        }
        String noWildcard = rawToken.substring(0, end);
        int colonIndex = matcherColonIndex(noWildcard);
        String beforeColon = colonIndex >= 0 ? noWildcard.substring(0, colonIndex) : noWildcard;
        int slash = Math.max(beforeColon.lastIndexOf('/'), beforeColon.lastIndexOf('\\'));
        String lastSegment = slash >= 0 ? beforeColon.substring(slash + 1) : beforeColon;
        String normalized = lastSegment.endsWith(".exe")
                ? lastSegment.substring(0, lastSegment.length() - 4)
                : lastSegment;
        return DANGEROUS_INTERPRETERS.contains(normalized);
    }
}
