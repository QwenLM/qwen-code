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
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Default fail-closed {@link ManagedExtensionPermissionPolicy} driven by flat
 * {@code qwen.managed-agent.extensions.skill-*} deployment properties.
 */
public final class DefaultManagedExtensionPermissionPolicy implements ManagedExtensionPermissionPolicy {
    /** Mirrors Core {@code TOOL_NAME_ALIASES} in {@code packages/core/src/permissions/rule-parser.ts}. */
    private static final Map<String, String> TOOL_NAME_ALIASES = Map.ofEntries(
            Map.entry("exec", "exec"),
            Map.entry("Exec", "exec"),
            Map.entry("ExecTool", "exec"),
            Map.entry("run_shell_command", "run_shell_command"),
            Map.entry("Shell", "run_shell_command"),
            Map.entry("ShellTool", "run_shell_command"),
            Map.entry("Bash", "run_shell_command"),
            Map.entry("monitor", "monitor"),
            Map.entry("Monitor", "monitor"),
            Map.entry("MonitorTool", "monitor"),
            Map.entry("edit", "edit"),
            Map.entry("Edit", "edit"),
            Map.entry("EditTool", "edit"),
            Map.entry("replace", "edit"),
            Map.entry("notebook_edit", "notebook_edit"),
            Map.entry("NotebookEdit", "notebook_edit"),
            Map.entry("NotebookEditTool", "notebook_edit"),
            Map.entry("write_file", "write_file"),
            Map.entry("WriteFile", "write_file"),
            Map.entry("WriteFileTool", "write_file"),
            Map.entry("Write", "write_file"),
            Map.entry("read_file", "read_file"),
            Map.entry("ReadFile", "read_file"),
            Map.entry("ReadFileTool", "read_file"),
            Map.entry("Read", "read_file"),
            Map.entry("zoom_image", "zoom_image"),
            Map.entry("ZoomImage", "zoom_image"),
            Map.entry("ZoomImageTool", "zoom_image"),
            Map.entry("grep_search", "grep_search"),
            Map.entry("Grep", "grep_search"),
            Map.entry("GrepTool", "grep_search"),
            Map.entry("search_file_content", "grep_search"),
            Map.entry("SearchFiles", "grep_search"),
            Map.entry("glob", "glob"),
            Map.entry("Glob", "glob"),
            Map.entry("GlobTool", "glob"),
            Map.entry("FindFiles", "glob"),
            Map.entry("list_directory", "list_directory"),
            Map.entry("ListFiles", "list_directory"),
            Map.entry("ListFilesTool", "list_directory"),
            Map.entry("ReadFolder", "list_directory"),
            Map.entry("todo_write", "todo_write"),
            Map.entry("TodoList", "todo_write"),
            Map.entry("TodoWrite", "todo_write"),
            Map.entry("TodoWriteTool", "todo_write"),
            Map.entry("web_fetch", "web_fetch"),
            Map.entry("WebFetch", "web_fetch"),
            Map.entry("WebFetchTool", "web_fetch"),
            Map.entry("web_search", "web_search"),
            Map.entry("WebSearch", "web_search"),
            Map.entry("WebSearchTool", "web_search"),
            Map.entry("read_mcp_resource", "read_mcp_resource"),
            Map.entry("ReadMcpResource", "read_mcp_resource"),
            Map.entry("ReadMcpResourceTool", "read_mcp_resource"),
            Map.entry("advisor", "advisor"),
            Map.entry("Advisor", "advisor"),
            Map.entry("agent", "agent"),
            Map.entry("Agent", "agent"),
            Map.entry("AgentTool", "agent"),
            Map.entry("task", "agent"),
            Map.entry("Task", "agent"),
            Map.entry("TaskTool", "agent"),
            Map.entry("skill", "skill"),
            Map.entry("Skill", "skill"),
            Map.entry("SkillTool", "skill"),
            Map.entry("exit_plan_mode", "exit_plan_mode"),
            Map.entry("ExitPlanMode", "exit_plan_mode"),
            Map.entry("ExitPlanModeTool", "exit_plan_mode"),
            Map.entry("enter_plan_mode", "enter_plan_mode"),
            Map.entry("EnterPlanMode", "enter_plan_mode"),
            Map.entry("EnterPlanModeTool", "enter_plan_mode"),
            Map.entry("lsp", "lsp"),
            Map.entry("Lsp", "lsp"),
            Map.entry("LspTool", "lsp"),
            Map.entry("send_message", "send_message"),
            Map.entry("SendMessage", "send_message"),
            Map.entry("SendMessageTool", "send_message"),
            Map.entry("get_goal", "get_goal"),
            Map.entry("Goal", "get_goal"),
            Map.entry("GetGoal", "get_goal"),
            Map.entry("update_goal", "update_goal"),
            Map.entry("UpdateGoal", "update_goal"),
            Map.entry("UpdateGoalTool", "update_goal"),
            Map.entry("propose_goal", "propose_goal"),
            Map.entry("ProposeGoal", "propose_goal"),
            Map.entry("ProposeGoalTool", "propose_goal"),
            Map.entry("save_memory", "save_memory"),
            Map.entry("SaveMemory", "save_memory"),
            Map.entry("SaveMemoryTool", "save_memory"),
            Map.entry("manage_memory", "manage_memory"),
            Map.entry("ManageMemory", "manage_memory"),
            Map.entry("ManageMemoryTool", "manage_memory"),
            Map.entry("search_memory", "search_memory"),
            Map.entry("SearchMemory", "search_memory"),
            Map.entry("SearchMemoryTool", "search_memory"),
            Map.entry("ask_user_question", "ask_user_question"),
            Map.entry("AskUserQuestion", "ask_user_question"),
            Map.entry("AskUserQuestionTool", "ask_user_question"),
            Map.entry("cron_create", "cron_create"),
            Map.entry("CronCreate", "cron_create"),
            Map.entry("cron_list", "cron_list"),
            Map.entry("CronList", "cron_list"),
            Map.entry("cron_delete", "cron_delete"),
            Map.entry("CronDelete", "cron_delete"),
            Map.entry("autofix_pr", "autofix_pr"),
            Map.entry("AutofixPr", "autofix_pr"),
            Map.entry("loop_wakeup", "loop_wakeup"),
            Map.entry("LoopWakeup", "loop_wakeup"),
            Map.entry("LoopWakeupTool", "loop_wakeup"),
            Map.entry("create_sub_session", "create_sub_session"),
            Map.entry("CreateSubSession", "create_sub_session"),
            Map.entry("CreateSubSessionTool", "create_sub_session"),
            Map.entry("list_agents", "list_agents"),
            Map.entry("ListAgents", "list_agents"),
            Map.entry("ListAgentsTool", "list_agents"),
            Map.entry("task_stop", "task_stop"),
            Map.entry("TaskStop", "task_stop"),
            Map.entry("task_create", "task_create"),
            Map.entry("TaskCreate", "task_create"),
            Map.entry("task_update", "task_update"),
            Map.entry("TaskUpdate", "task_update"),
            Map.entry("task_list", "task_list"),
            Map.entry("TaskList", "task_list"),
            Map.entry("team_create", "team_create"),
            Map.entry("TeamCreate", "team_create"),
            Map.entry("team_delete", "team_delete"),
            Map.entry("TeamDelete", "team_delete"),
            Map.entry("team_plan_approval", "team_plan_approval"),
            Map.entry("TeamPlanApproval", "team_plan_approval"),
            Map.entry("image_gen", "image_gen"),
            Map.entry("ImageGen", "image_gen"),
            Map.entry("ImageGenTool", "image_gen"),
            Map.entry("omni_downsample_image", "omni_downsample_image"),
            Map.entry("DownsampleImage", "omni_downsample_image"),
            Map.entry("omni_downscale_video", "omni_downscale_video"),
            Map.entry("DownscaleVideo", "omni_downscale_video"),
            Map.entry("omni_downsample_audio", "omni_downsample_audio"),
            Map.entry("DownsampleAudio", "omni_downsample_audio"),
            Map.entry("omni_extract_keyframes", "omni_extract_keyframes"),
            Map.entry("ExtractKeyframes", "omni_extract_keyframes"),
            Map.entry("omni_extract_audio", "omni_extract_audio"),
            Map.entry("ExtractAudio", "omni_extract_audio"),
            Map.entry("omni_clip_video", "omni_clip_video"),
            Map.entry("ClipVideo", "omni_clip_video"),
            Map.entry("omni_convert_image", "omni_convert_image"),
            Map.entry("ConvertImage", "omni_convert_image"),
            Map.entry("omni_transcribe_audio", "omni_transcribe_audio"),
            Map.entry("TranscribeAudio", "omni_transcribe_audio"),
            Map.entry("omni_clip_image", "omni_clip_image"),
            Map.entry("ClipImage", "omni_clip_image"),
            Map.entry("omni_clip_audio", "omni_clip_audio"),
            Map.entry("ClipAudio", "omni_clip_audio"),
            Map.entry("omni_caption_image", "omni_caption_image"),
            Map.entry("CaptionImage", "omni_caption_image"),
            Map.entry("omni_caption_audio", "omni_caption_audio"),
            Map.entry("CaptionAudio", "omni_caption_audio"),
            Map.entry("omni_ocr_image", "omni_ocr_image"),
            Map.entry("OcrImage", "omni_ocr_image"),
            Map.entry("omni_understand_video_segments", "omni_understand_video_segments"),
            Map.entry("UnderstandVideoSegments", "omni_understand_video_segments"),
            Map.entry("omni_recall_media_memory", "omni_recall_media_memory"),
            Map.entry("RecallMediaMemory", "omni_recall_media_memory"),
            Map.entry("tool_search", "tool_search"),
            Map.entry("ToolSearch", "tool_search"),
            Map.entry("ToolSearchTool", "tool_search"),
            Map.entry("tool_call", "tool_call"),
            Map.entry("ToolCall", "tool_call"),
            Map.entry("ToolCallTool", "tool_call"),
            Map.entry("structured_output", "structured_output"),
            Map.entry("StructuredOutput", "structured_output"),
            Map.entry("enter_worktree", "enter_worktree"),
            Map.entry("EnterWorktree", "enter_worktree"),
            Map.entry("exit_worktree", "exit_worktree"),
            Map.entry("ExitWorktree", "exit_worktree"),
            Map.entry("workflow", "workflow"),
            Map.entry("Workflow", "workflow"),
            Map.entry("artifact", "artifact"),
            Map.entry("Artifact", "artifact"),
            Map.entry("record_artifact", "record_artifact"),
            Map.entry("RecordArtifact", "record_artifact"),
            Map.entry("record_source", "record_source"),
            Map.entry("RecordSource", "record_source"),
            Map.entry("report_findings", "report_findings"),
            Map.entry("ReportFindings", "report_findings"),
            Map.entry("request_shutdown", "request_shutdown"),
            Map.entry("RequestShutdown", "request_shutdown"),
            Map.entry("display_image", "display_image"),
            Map.entry("DisplayImage", "display_image"));

    private static final Set<String> SHELL_CANONICAL_TOOLS = Set.of("run_shell_command", "monitor");
    private static final Set<String> READ_TOOLS = Set.of(
            "read_file", "zoom_image", "grep_search", "glob", "list_directory");
    private static final Set<String> EDIT_TOOLS = Set.of("edit", "write_file", "notebook_edit");
    private static final Set<String> ALWAYS_DANGEROUS_TOOLS = Set.of("agent", "skill", "exec");

    /** Curated command wrappers/launchers that execute a subordinate command and are refused under wildcard "*". */
    private static final Set<String> COMMAND_WRAPPERS = Set.of(
            "command", "builtin", "exec", "eval", "source", ".",
            "env", "sudo", "su", "doas", "runuser", "pkexec",
            "time", "nohup", "nice", "ionice", "timeout", "stdbuf", "setsid",
            "script", "chroot", "unshare", "nsenter", "flock", "watch", "xargs",
            "busybox", "strace", "ltrace", "taskset", "chrt", "numactl",
            "caffeinate", "firejail", "bwrap", "ssh");

    /** Curated shells, script interpreters, and package/build runners refused under wildcard "*". */
    private static final Set<String> DANGEROUS_INTERPRETERS = Set.of(
            "bash", "sh", "zsh", "fish", "csh", "tcsh", "dash", "ksh", "ash",
            "cmd", "pwsh", "powershell",
            "python", "pypy", "jython", "node", "nodejs", "deno", "tsx", "bun",
            "ruby", "jruby", "irb", "pry", "perl", "php", "lua", "luajit",
            "julia", "r", "rscript", "groovy", "tclsh", "wish", "expect",
            "elixir", "iex", "erl", "escript",
            "awk", "gawk", "mawk", "nawk", "sed", "osascript",
            "cargo", "npm", "pnpm", "yarn", "make", "gmake", "gradle", "mvn",
            "rake", "task", "just", "go",
            "npx", "bunx", "pnpx", "uvx", "pipx", "dlx");

    private static final Pattern SHELL_METACHAR = Pattern.compile("[;|&`\\r\\n]|\\$\\(|<\\(|>\\(");
    private static final Pattern ENV_ASSIGNMENT = Pattern.compile("^[a-z_][a-z0-9_]*=.*");
    private static final Pattern VERSIONED_BINARY = Pattern.compile(
            "^([a-z][a-z0-9_+]*?)(?:-?v?\\d+(?:\\.\\d+)*[a-z]?)$");
    private static final List<String> WINDOWS_EXEC_EXTENSIONS = List.of(".exe", ".cmd", ".bat", ".ps1", ".com");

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
    public String version(String tenantId, String workspaceId) {
        var ext = properties.getExtensions();
        String canonical = ext.isSkillAllowedToolsEnabled()
                + "\0" + new TreeSet<>(ext.getSkillGrantAllowedActors())
                + "\0" + new TreeSet<>(ext.getSkillGrantAllowedSources())
                + "\0" + new TreeSet<>(ext.getSkillGrantAllowedRules())
                + "\0" + new TreeSet<>(ext.getSkillGrantDeniedRules());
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

    private static boolean isPublisherAuthorized(
            ManagedAgentSettings.Extensions ext,
            Publisher publisher) {
        if (publisher == null) {
            return false;
        }
        if (publisher.sourceProviderId() != null) {
            List<String> allowedSources = ext.getSkillGrantAllowedSources();
            return allowedSources.contains("*") || allowedSources.contains(publisher.sourceProviderId());
        }
        if (publisher.actorId() == null || !publisher.actorHasOperatorAccess()) {
            return false;
        }
        List<String> allowedActors = ext.getSkillGrantAllowedActors();
        return allowedActors.contains("*") || allowedActors.contains(publisher.actorId());
    }

    /**
     * Curated defense-in-depth guard under wildcard {@code allowed-rules: "*"} that
     * refuses bare or wildcard shell rules, shell metacharacters, wildcard or quoted
     * command heads, leading environment assignments or command wrappers, versioned or
     * unversioned shells and interpreters, and {@code Agent}/{@code Skill}/{@code Exec}
     * tools. Explicit {@code allowed-rules} entries take precedence before this guard
     * runs; deployments requiring strict least privilege should configure explicit
     * {@code skill-grant-allowed-rules} entries instead of {@code "*"}.
     */
    static boolean isDangerousRule(String rule) {
        int open = rule.indexOf('(');
        String tool = canonicalToolName(ruleToolName(rule));
        if (open < 0) {
            return SHELL_CANONICAL_TOOLS.contains(tool) || ALWAYS_DANGEROUS_TOOLS.contains(tool);
        }
        if (ALWAYS_DANGEROUS_TOOLS.contains(tool)) {
            return true;
        }
        if (!SHELL_CANONICAL_TOOLS.contains(tool) || !rule.endsWith(")")) {
            return false;
        }
        String content = rule.substring(open + 1, rule.length() - 1).trim();
        if (content.isEmpty() || "*".equals(content) || SHELL_METACHAR.matcher(content).find()) {
            return true;
        }
        String lower = content.toLowerCase(Locale.ROOT);
        String firstToken = leadingCommandToken(lower);
        if ("!".equals(firstToken) || ENV_ASSIGNMENT.matcher(firstToken).matches()) {
            return true;
        }
        int colonIndex = matcherColonIndex(firstToken);
        String commandToken = colonIndex >= 0 ? firstToken.substring(0, colonIndex) : firstToken;
        if (commandToken.isEmpty()
                || commandToken.contains("*")
                || commandToken.contains("?")
                || commandToken.indexOf('\'') >= 0
                || commandToken.indexOf('"') >= 0
                || (!isWindowsDrivePrefix(commandToken) && commandToken.indexOf('\\') >= 0)) {
            return true;
        }
        return isDangerousExecutable(commandToken);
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
            return mcpPatternsOverlap(denied, requested);
        }
        String deniedTool = canonicalToolName(ruleToolName(denied));
        String requestedTool = canonicalToolName(ruleToolName(requested));
        if (!toolsOverlap(deniedTool, requestedTool)) {
            return false;
        }
        String deniedSpec = ruleSpecifier(denied);
        String requestedSpec = ruleSpecifier(requested);
        if (deniedSpec == null || requestedSpec == null) {
            return true;
        }
        if (SHELL_CANONICAL_TOOLS.contains(deniedTool) || SHELL_CANONICAL_TOOLS.contains(requestedTool)) {
            String dNorm = normalizeShellSpecifier(deniedSpec);
            String rNorm = normalizeShellSpecifier(requestedSpec);
            return shellPatternsIntersect(dNorm, rNorm);
        }
        if ("web_fetch".equals(deniedTool)) {
            return domainRulesOverlap(deniedSpec, requestedSpec);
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
        return TOOL_NAME_ALIASES.getOrDefault(tool, tool);
    }

    private static boolean toolsOverlap(String a, String b) {
        return toolCovers(a, b) || toolCovers(b, a);
    }

    private static boolean toolCovers(String ruleTool, String contextTool) {
        if (ruleTool.equals(contextTool)) {
            return true;
        }
        if ("read_file".equals(ruleTool) && READ_TOOLS.contains(contextTool)) {
            return true;
        }
        if ("edit".equals(ruleTool) && EDIT_TOOLS.contains(contextTool)) {
            return true;
        }
        return "run_shell_command".equals(ruleTool) && "monitor".equals(contextTool);
    }

    private static String normalizeShellSpecifier(String specifier) {
        String normalized = specifier.trim().replace(":*", " *").trim().replaceAll("\\s+", " ");
        int colonIndex = matcherColonIndex(normalized);
        if (colonIndex >= 0 && normalized.substring(colonIndex + 1).trim().isEmpty()) {
            String prefix = normalized.substring(0, colonIndex).trim();
            return prefix.isEmpty() ? "*" : prefix + " *";
        }
        return normalized;
    }

    /** Exact non-emptiness of the intersection of two {@code matchesCommandPattern} globs. */
    private static boolean shellPatternsIntersect(String a, String b) {
        if ("*".equals(a) || "*".equals(b)) {
            return true;
        }
        String pa = a.contains("*") ? a : a + " *";
        String pb = b.contains("*") ? b : b + " *";
        int n = pa.length();
        int m = pb.length();
        boolean[][] dp = new boolean[n + 1][m + 1];
        dp[n][m] = true;
        for (int i = n; i >= 0; i--) {
            for (int j = m; j >= 0; j--) {
                if (i == n && j == m) {
                    continue;
                }
                boolean match = false;
                if (i + 1 < n && pa.charAt(i) == ' ' && pa.charAt(i + 1) == '*') {
                    match |= dp[i + 2][j];
                }
                if (j + 1 < m && pb.charAt(j) == ' ' && pb.charAt(j + 1) == '*') {
                    match |= dp[i][j + 2];
                }
                if (i < n && pa.charAt(i) == '*') {
                    match |= dp[i + 1][j];
                    if (j < m) {
                        match |= dp[i][j + 1];
                    }
                }
                if (j < m && pb.charAt(j) == '*') {
                    match |= dp[i][j + 1];
                    if (i < n) {
                        match |= dp[i + 1][j];
                    }
                }
                if (i < n && j < m && pa.charAt(i) == pb.charAt(j)) {
                    match |= dp[i + 1][j + 1];
                }
                dp[i][j] = match;
            }
        }
        return dp[0][0];
    }

    private static boolean domainRulesOverlap(String specA, String specB) {
        String da = extractDomain(specA);
        String db = extractDomain(specB);
        if (da.isEmpty() || db.isEmpty()) {
            return specA.equalsIgnoreCase(specB);
        }
        return da.equals(db) || da.endsWith("." + db) || db.endsWith("." + da);
    }

    private static String extractDomain(String specifier) {
        String s = specifier.trim().toLowerCase(Locale.ROOT);
        if (s.startsWith("domain:")) {
            s = s.substring("domain:".length()).trim();
        }
        if (s.startsWith("*.")) {
            s = s.substring(2);
        }
        return s;
    }

    private static boolean mcpPatternsOverlap(String a, String b) {
        String na = canonicalMcpPattern(a);
        String nb = canonicalMcpPattern(b);
        boolean aWild = na.endsWith("*");
        boolean bWild = nb.endsWith("*");
        if (!aWild && !bWild) {
            return na.equals(nb);
        }
        String pa = aWild ? na.substring(0, na.length() - 1) : na;
        String pb = bWild ? nb.substring(0, nb.length() - 1) : nb;
        if (aWild && bWild) {
            return pa.startsWith(pb) || pb.startsWith(pa);
        }
        return aWild ? nb.startsWith(pa) : na.startsWith(pb);
    }

    private static String canonicalMcpPattern(String rule) {
        if (rule.startsWith("mcp__") && !rule.endsWith("*")
                && rule.length() > "mcp__".length() && rule.indexOf("__", "mcp__".length()) < 0) {
            return rule + "__*";
        }
        return rule;
    }

    private static boolean isWindowsDrivePrefix(String content) {
        if (content.length() < 3) {
            return false;
        }
        char drive = content.charAt(0);
        return ((drive >= 'a' && drive <= 'z') || (drive >= 'A' && drive <= 'Z'))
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
            for (String ext : WINDOWS_EXEC_EXTENSIONS) {
                int extIndex = content.indexOf(ext);
                if (extIndex >= 0) {
                    int extEnd = extIndex + ext.length();
                    if (extEnd == content.length()
                            || Character.isWhitespace(content.charAt(extEnd))
                            || content.charAt(extEnd) == ':') {
                        return content.substring(0, extEnd);
                    }
                }
            }
        }
        for (int i = 0; i < content.length(); i++) {
            if (Character.isWhitespace(content.charAt(i))) {
                return content.substring(0, i);
            }
        }
        return content;
    }

    private static boolean isDangerousExecutable(String token) {
        if (token.isEmpty()) {
            return false;
        }
        int slash = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
        String base = slash >= 0 ? token.substring(slash + 1) : token;
        for (String ext : WINDOWS_EXEC_EXTENSIONS) {
            if (base.endsWith(ext)) {
                base = base.substring(0, base.length() - ext.length());
                break;
            }
        }
        if (COMMAND_WRAPPERS.contains(base) || DANGEROUS_INTERPRETERS.contains(base)) {
            return true;
        }
        Matcher versioned = VERSIONED_BINARY.matcher(base);
        if (versioned.matches()) {
            String stem = versioned.group(1);
            return COMMAND_WRAPPERS.contains(stem) || DANGEROUS_INTERPRETERS.contains(stem);
        }
        return false;
    }
}
