/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 0.28 tool names (and display names) that match nothing on this CLI, with
// the new name where one exists. Only used to explain the rejection: a stale
// name would silently loosen deny lists and hooks, so it must fail loudly.
const LEGACY_TOOL_NAMES: ReadonlyMap<string, string | undefined> = new Map([
  ['run_shell_command', 'Bash'],
  ['Shell', 'Bash'],
  ['read_file', 'Read'],
  ['ReadFile', 'Read'],
  ['write_file', 'Write'],
  ['WriteFile', 'Write'],
  ['edit', 'Edit'],
  ['replace', 'Edit'],
  ['grep_search', 'Grep'],
  ['search_file_content', 'Grep'],
  ['SearchFiles', 'Grep'],
  ['glob', 'Glob'],
  ['FindFiles', 'Glob'],
  ['todo_write', 'TodoWrite'],
  ['TodoList', 'TodoWrite'],
  ['web_fetch', 'WebFetch'],
  ['web_search', 'WebSearch'],
  ['agent', 'Agent'],
  ['task', 'Agent'],
  ['Task', 'Agent'],
  ['skill', 'Skill'],
  ['exit_plan_mode', 'ExitPlanMode'],
  ['enter_plan_mode', 'EnterPlanMode'],
  ['ask_user_question', 'AskUserQuestion'],
  ['notebook_edit', 'NotebookEdit'],
  ['image_gen', 'ImageGen'],
  ['cron_create', 'CronCreate'],
  ['cron_list', 'CronList'],
  ['cron_delete', 'CronDelete'],
  ['monitor', 'Monitor'],
  ['task_stop', 'TaskStop'],
  ['task_create', 'TaskCreate'],
  ['task_update', 'TaskUpdate'],
  ['task_list', 'TaskList'],
  ['send_message', 'SendMessage'],
  ['list_agents', 'ListAgents'],
  ['structured_output', 'StructuredOutput'],
  ['workflow', 'Workflow'],
  ['enter_worktree', 'EnterWorktree'],
  ['exit_worktree', 'ExitWorktree'],
  ['list_directory', undefined],
  ['ListFiles', undefined],
  ['ReadFolder', undefined],
  ['save_memory', undefined],
  ['SaveMemory', undefined],
]);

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
