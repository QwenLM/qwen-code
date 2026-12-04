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
import java.util.regex.Pattern;

/**
 * Default fail-closed {@link ManagedExtensionPermissionPolicy} driven by flat
 * {@code qwen.managed-agent.extensions.skill-*} deployment properties.
 */
public final class DefaultManagedExtensionPermissionPolicy implements ManagedExtensionPermissionPolicy {
    private static final Set<String> SHELL_EXEC_TOOLS = Set.of(
            "Bash", "Shell", "ShellTool", "run_shell_command");
    private static final Set<String> MONITOR_TOOLS = Set.of(
            "monitor", "Monitor", "MonitorTool");
    private static final Set<String> SHELL_TOOLS = Set.of(
            "Bash", "Shell", "ShellTool", "run_shell_command", "monitor", "Monitor", "MonitorTool");
    private static final Set<String> WEB_TOOLS = Set.of(
            "WebFetch", "WebFetchTool", "web_fetch");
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
            "ssh", "sudo", "su", "doas", "env", "xargs", "eval", "exec", "source",
            "command", "timeout", "nohup", "nice", "stdbuf", "busybox", "setsid");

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
            if (isRuleDenied(rule, deniedRules)) {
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
     * Conservative check under wildcard {@code allowed-rules: "*"} so unrestricted
     * shell, wildcard command heads, wrapper/interpreter invocations, Agent, or Skill
     * rules are never granted via wildcard. Explicit {@code allowed-rules} entries
     * take precedence before this check runs.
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
        int colonIndex = matcherColonIndex(firstToken);
        String commandToken = colonIndex >= 0 ? firstToken.substring(0, colonIndex) : firstToken;
        if (commandToken.isEmpty() || commandToken.contains("*")) {
            return true;
        }
        return isInterpreterToken(commandToken);
    }

    static boolean isRuleDenied(String requestedRule, List<String> deniedRules) {
        for (String denied : deniedRules) {
            if (denied == null) {
                continue;
            }
            if (denied.equals(requestedRule) || rulesOverlapSemantically(denied, requestedRule)) {
                return true;
            }
        }
        return false;
    }

    private static boolean rulesOverlapSemantically(String denied, String requested) {
        if (denied.startsWith("mcp__") && requested.startsWith("mcp__")) {
            return mcpRuleMatches(denied, requested) || mcpRuleMatches(requested, denied);
        }
        String deniedTool = canonicalToolName(ruleToolName(denied));
        String requestedTool = canonicalToolName(ruleToolName(requested));
        if (!deniedTool.equals(requestedTool)) {
            return false;
        }
        String deniedSpec = ruleSpecifier(denied);
        String requestedSpec = ruleSpecifier(requested);
        if (deniedSpec == null || requestedSpec == null) {
            return true;
        }
        if (SHELL_TOOLS.contains(ruleToolName(denied))) {
            String dNorm = normalizeShellSpecifier(deniedSpec);
            String rNorm = normalizeShellSpecifier(requestedSpec);
            return dNorm.equals(rNorm) || shellPatternMatches(dNorm, rNorm) || shellPatternMatches(rNorm, dNorm);
        }
        if (WEB_TOOLS.contains(ruleToolName(denied))) {
            return domainRuleMatches(deniedSpec, requestedSpec) || domainRuleMatches(requestedSpec, deniedSpec);
        }
        return deniedSpec.equals(requestedSpec);
    }

    private static String ruleToolName(String rule) {
        int open = rule.indexOf('(');
        return open < 0 ? rule : rule.substring(0, open);
    }

    private static String ruleSpecifier(String rule) {
        int open = rule.indexOf('(');
        if (open < 0 || !rule.endsWith(")")) {
            return null;
        }
        return rule.substring(open + 1, rule.length() - 1).trim();
    }

    private static String canonicalToolName(String tool) {
        if (SHELL_EXEC_TOOLS.contains(tool)) {
            return "run_shell_command";
        }
        if (MONITOR_TOOLS.contains(tool)) {
            return "monitor";
        }
        if (WEB_TOOLS.contains(tool)) {
            return "web_fetch";
        }
        return tool;
    }

    private static String normalizeShellSpecifier(String specifier) {
        String collapsed = specifier.trim().replaceAll("\\s+", " ");
        int colonIndex = matcherColonIndex(collapsed);
        if (colonIndex >= 0) {
            String suffix = collapsed.substring(colonIndex + 1).trim();
            if (suffix.isEmpty() || "*".equals(suffix)) {
                String prefix = collapsed.substring(0, colonIndex).trim();
                return prefix.isEmpty() ? "*" : prefix + " *";
            }
        }
        return collapsed;
    }

    private static boolean shellPatternMatches(String pattern, String candidate) {
        if ("*".equals(pattern)) {
            return true;
        }
        if (!pattern.contains("*")) {
            return candidate.equals(pattern) || candidate.startsWith(pattern + " ");
        }
        StringBuilder regex = new StringBuilder("^");
        String body = pattern;
        boolean trailingWordWildcard = body.endsWith(" *");
        if (trailingWordWildcard) {
            body = body.substring(0, body.length() - 2);
        }
        int segmentStart = 0;
        for (int i = 0; i < body.length(); i++) {
            if (body.charAt(i) == '*') {
                if (i > segmentStart) {
                    regex.append(Pattern.quote(body.substring(segmentStart, i)));
                }
                regex.append(".*");
                segmentStart = i + 1;
            }
        }
        if (segmentStart < body.length()) {
            regex.append(Pattern.quote(body.substring(segmentStart)));
        }
        if (trailingWordWildcard) {
            regex.append("(?: .*)?");
        }
        regex.append("$");
        return Pattern.compile(regex.toString()).matcher(candidate).matches();
    }

    private static boolean domainRuleMatches(String patternSpec, String candidateSpec) {
        String p = patternSpec.toLowerCase(Locale.ROOT);
        String c = candidateSpec.toLowerCase(Locale.ROOT);
        if (p.equals(c)) {
            return true;
        }
        if (p.startsWith("domain:*.") && c.startsWith("domain:")) {
            String suffix = p.substring("domain:*".length());
            String domain = c.substring("domain:".length());
            return domain.endsWith(suffix) && domain.length() > suffix.length();
        }
        return false;
    }

    private static boolean mcpRuleMatches(String pattern, String candidate) {
        if (pattern.equals(candidate)) {
            return true;
        }
        if (pattern.endsWith("*")) {
            return candidate.startsWith(pattern.substring(0, pattern.length() - 1));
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

    private static boolean isInterpreterToken(String token) {
        if (token.isEmpty()) {
            return false;
        }
        int slash = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
        String lastSegment = slash >= 0 ? token.substring(slash + 1) : token;
        String normalized = lastSegment.endsWith(".exe")
                ? lastSegment.substring(0, lastSegment.length() - 4)
                : lastSegment;
        return DANGEROUS_INTERPRETERS.contains(normalized);
    }
}
