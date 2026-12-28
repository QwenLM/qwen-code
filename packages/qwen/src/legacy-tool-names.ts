/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 0.28 tool names (and display names and `*Tool` rule aliases) that match
// nothing on this CLI, with the new name where one exists. Names this CLI
// still registers, such as `Edit` or `UpdateGoal`, are deliberately absent.
// Only used to explain the rejection: a stale name would silently loosen deny
// lists and hooks, so it must fail loudly.
const LEGACY_TOOL_NAMES: ReadonlyMap<string, string | undefined> = new Map([
  ['run_shell_command', 'Bash'],
  ['Shell', 'Bash'],
  ['ShellTool', 'Bash'],
  ['read_file', 'Read'],
  ['ReadFile', 'Read'],
  ['ReadFileTool', 'Read'],
  ['write_file', 'Write'],
  ['WriteFile', 'Write'],
  ['WriteFileTool', 'Write'],
  ['edit', 'Edit'],
  ['replace', 'Edit'],
  ['EditTool', 'Edit'],
  ['grep_search', 'Grep'],
  ['search_file_content', 'Grep'],
  ['SearchFiles', 'Grep'],
  ['GrepTool', 'Grep'],
  ['glob', 'Glob'],
  ['FindFiles', 'Glob'],
  ['GlobTool', 'Glob'],
  ['todo_write', 'TodoWrite'],
  ['TodoList', 'TodoWrite'],
  ['TodoWriteTool', 'TodoWrite'],
  ['web_fetch', 'WebFetch'],
  ['WebFetchTool', 'WebFetch'],
  ['web_search', 'WebSearch'],
  ['WebSearchTool', 'WebSearch'],
  ['agent', 'Agent'],
  ['AgentTool', 'Agent'],
  ['task', 'Agent'],
  ['Task', 'Agent'],
  ['TaskTool', 'Agent'],
  ['skill', 'Skill'],
  ['SkillTool', 'Skill'],
  ['exit_plan_mode', 'ExitPlanMode'],
  ['ExitPlanModeTool', 'ExitPlanMode'],
  ['enter_plan_mode', 'EnterPlanMode'],
  ['EnterPlanModeTool', 'EnterPlanMode'],
  ['ask_user_question', 'AskUserQuestion'],
  ['AskUserQuestionTool', 'AskUserQuestion'],
  ['notebook_edit', 'NotebookEdit'],
  ['NotebookEditTool', 'NotebookEdit'],
  ['image_gen', 'ImageGen'],
  ['ImageGenTool', 'ImageGen'],
  ['cron_create', 'CronCreate'],
  ['cron_list', 'CronList'],
  ['cron_delete', 'CronDelete'],
  ['monitor', 'Monitor'],
  ['MonitorTool', 'Monitor'],
  ['task_stop', 'TaskStop'],
  ['task_create', 'TaskCreate'],
  ['task_update', 'TaskUpdate'],
  ['task_list', 'TaskList'],
  ['send_message', 'SendMessage'],
  ['SendMessageTool', 'SendMessage'],
  ['list_agents', 'ListAgents'],
  ['ListAgentsTool', 'ListAgents'],
  ['structured_output', 'StructuredOutput'],
  ['workflow', 'Workflow'],
  ['enter_worktree', 'EnterWorktree'],
  ['exit_worktree', 'ExitWorktree'],
  ['get_goal', 'GetGoal'],
  ['Goal', 'GetGoal'],
  ['update_goal', 'UpdateGoal'],
  ['UpdateGoalTool', 'UpdateGoal'],
  ['loop_wakeup', 'ScheduleWakeup'],
  ['LoopWakeup', 'ScheduleWakeup'],
  ['LoopWakeupTool', 'ScheduleWakeup'],
  ['exec', 'CodeMode'],
  ['Exec', 'CodeMode'],
  ['ExecTool', 'CodeMode'],
  ['list_directory', undefined],
  ['ListFiles', undefined],
  ['ReadFolder', undefined],
  ['ListFilesTool', undefined],
  ['save_memory', undefined],
  ['SaveMemory', undefined],
  ['SaveMemoryTool', undefined],
  ['manage_memory', undefined],
  ['ManageMemory', undefined],
  ['ManageMemoryTool', undefined],
  ['search_memory', undefined],
  ['SearchMemory', undefined],
  ['SearchMemoryTool', undefined],
  ['zoom_image', undefined],
  ['ZoomImage', undefined],
  ['ZoomImageTool', undefined],
  ['lsp', undefined],
  ['Lsp', undefined],
  ['LspTool', undefined],
  ['autofix_pr', undefined],
  ['AutofixPr', undefined],
  ['create_sub_session', undefined],
  ['CreateSubSession', undefined],
  ['CreateSubSessionTool', undefined],
  ['team_create', undefined],
  ['TeamCreate', undefined],
  ['team_delete', undefined],
  ['TeamDelete', undefined],
  ['team_plan_approval', undefined],
  ['TeamPlanApproval', undefined],
  ['request_shutdown', undefined],
  ['RequestShutdown', undefined],
  ['tool_call', undefined],
  ['ToolCall', undefined],
  ['ToolCallTool', undefined],
  ['tool_search', undefined],
  ['ToolSearch', undefined],
  ['ToolSearchTool', undefined],
  ['read_mcp_resource', undefined],
  ['ReadMcpResource', undefined],
  ['ReadMcpResourceTool', undefined],
  ['advisor', undefined],
  ['Advisor', undefined],
  ['artifact', undefined],
  ['Artifact', undefined],
  ['record_artifact', undefined],
  ['RecordArtifact', undefined],
  ['record_source', undefined],
  ['RecordSource', undefined],
  ['report_findings', undefined],
  ['ReportFindings', undefined],
  ['propose_goal', undefined],
  ['ProposeGoal', undefined],
  ['ProposeGoalTool', undefined],
  ['display_image', undefined],
  ['DisplayImage', undefined],
  ['prune_tool_result', undefined],
  ['PruneToolResult', undefined],
  ['omni_downsample_image', undefined],
  ['DownsampleImage', undefined],
  ['omni_downscale_video', undefined],
  ['DownscaleVideo', undefined],
  ['omni_downsample_audio', undefined],
  ['DownsampleAudio', undefined],
  ['omni_extract_keyframes', undefined],
  ['ExtractKeyframes', undefined],
  ['omni_extract_audio', undefined],
  ['ExtractAudio', undefined],
  ['omni_clip_video', undefined],
  ['ClipVideo', undefined],
  ['omni_convert_image', undefined],
  ['ConvertImage', undefined],
  ['omni_transcribe_audio', undefined],
  ['TranscribeAudio', undefined],
  ['omni_clip_image', undefined],
  ['ClipImage', undefined],
  ['omni_clip_audio', undefined],
  ['ClipAudio', undefined],
  ['omni_caption_image', undefined],
  ['CaptionImage', undefined],
  ['omni_caption_audio', undefined],
  ['CaptionAudio', undefined],
  ['omni_ocr_image', undefined],
  ['OcrImage', undefined],
  ['omni_understand_video_segments', undefined],
  ['UnderstandVideoSegments', undefined],
  ['omni_recall_media_memory', undefined],
  ['RecallMediaMemory', undefined],
]);

/** Settings paths that name tools by rule (`Name` or `Name(specifier)`). */
export const LEGACY_TOOL_RULE_LISTS = [
  ['permissions', 'allow'],
  ['permissions', 'ask'],
  ['permissions', 'deny'],
  ['tools', 'core'],
  ['tools', 'exclude'],
] as const;

/** Hook events whose matcher is tested against a tool name. */
export const LEGACY_TOOL_HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
] as const;

/** Each 0.28 name with its new name, if any. */
export const LEGACY_TOOL_ENTRIES: ReadonlyArray<
  readonly [string, string | undefined]
> = [...LEGACY_TOOL_NAMES];

/**
 * Explains why a tool rule names a 0.28 tool, or returns undefined when it
 * does not. A rule is `Name` or `Name(specifier)`.
 */
export function describeLegacyToolName(rule: string): string | undefined {
  const name = rule.trim().split('(', 1)[0]!.trim();
  if (!LEGACY_TOOL_NAMES.has(name)) return undefined;
  const replacement = LEGACY_TOOL_NAMES.get(name);
  return replacement
    ? `\`${name}\` is a 0.28 tool name; use \`${replacement}\` instead.`
    : `\`${name}\` is a 0.28 tool name and is not supported in this version.`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The kernel tests a matcher as an unanchored regular expression against tool
// names, or by exact name when it is not one. A 0.28 name is reported when the
// matcher matches all of it but not the tool that replaced it, or, for a
// removed tool, no current tool at all. So `search` (an MCP tool) passes, as it
// matches only part of `grep_search`, and `^(run_shell_command|Bash)$` passes,
// as it still fires on Bash.
function describeLegacyMatcherWithBuiltins(
  matcher: string,
  builtinToolNames: readonly string[],
): string[] {
  let regex: RegExp;
  let whole: RegExp;
  try {
    regex = new RegExp(matcher);
    whole = new RegExp(`^(?:${matcher})$`);
  } catch {
    const problem = describeLegacyToolName(matcher);
    return problem ? [problem] : [];
  }
  const matchesCurrent = builtinToolNames.some((tool) => regex.test(tool));
  return LEGACY_TOOL_ENTRIES.filter(
    ([name, replacement]) =>
      whole.test(name) &&
      (replacement ? !regex.test(replacement) : !matchesCurrent),
  ).map(([name]) => {
    const problem = describeLegacyToolName(name)!;
    // `Task`, `Shell` and `Goal` also match current tools, which a new
    // matcher may mean.
    const sharing = builtinToolNames.filter((tool) => tool.includes(name));
    return sharing.length > 0
      ? `${problem} To match ${sharing.map((tool) => `\`${tool}\``).join(', ')}, name ${sharing.length > 1 ? 'them' : 'it'} instead.`
      : problem;
  });
}

/**
 * Lists every place in one settings layer that names a 0.28 tool, given the
 * current builtin tool names (or a strict subset for a core-free superset gate).
 */
export function findLegacyToolNamesInSettingsWithBuiltins(
  settings: unknown,
  builtinToolNames: readonly string[],
): string[] {
  const problems: string[] = [];
  if (!isPlainRecord(settings)) return problems;

  for (const [section, key] of LEGACY_TOOL_RULE_LISTS) {
    const parent = settings[section];
    const rules = isPlainRecord(parent) ? parent[key] : undefined;
    if (!Array.isArray(rules)) continue;
    rules.forEach((rule, index) => {
      if (typeof rule !== 'string') return;
      const problem = describeLegacyToolName(rule);
      if (problem) problems.push(`${section}.${key}[${index}]: ${problem}`);
    });
  }

  const hooks = settings['hooks'];
  if (!isPlainRecord(hooks)) return problems;
  for (const event of LEGACY_TOOL_HOOK_EVENTS) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) continue;
    entries.forEach((entry, index) => {
      if (!isPlainRecord(entry) || typeof entry['matcher'] !== 'string') return;
      for (const problem of describeLegacyMatcherWithBuiltins(
        entry['matcher'],
        builtinToolNames,
      )) {
        problems.push(`hooks.${event}[${index}].matcher: ${problem}`);
      }
    });
  }
  return problems;
}
