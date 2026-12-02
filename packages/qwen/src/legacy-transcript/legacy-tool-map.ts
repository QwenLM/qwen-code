/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Built-in tool name mapping from Legacy Qwen Code (`packages/core/src/tools/tool-names.ts`)
 * — including historical `ToolNamesMigration` aliases (`replace`, `search_file_content`,
 * `task`) — to Harness (`packages/harness/core/src/tools/definitions/base-declarations.ts`).
 *
 * MCP tools and legacy-only tools (e.g. `list_directory`, `lsp`, `save_memory`,
 * `omni_*`) are intentionally preserved verbatim so model context remains
 * accurate and Harness UI falls back to generic tool cards.
 */
const LEGACY_TO_HARNESS_TOOL_NAMES: Readonly<Record<string, string>> = {
  read_file: 'Read',
  write_file: 'Write',
  edit: 'Edit',
  replace: 'Edit',
  notebook_edit: 'NotebookEdit',
  run_shell_command: 'Bash',
  exec: 'CodeMode',
  glob: 'Glob',
  grep_search: 'Grep',
  search_file_content: 'Grep',
  web_fetch: 'WebFetch',
  web_search: 'WebSearch',
  todo_write: 'TodoWrite',
  skill: 'Skill',
  agent: 'Agent',
  task: 'Agent',
  send_message: 'SendMessage',
  list_agents: 'ListAgents',
  ask_user_question: 'AskUserQuestion',
  enter_plan_mode: 'EnterPlanMode',
  exit_plan_mode: 'ExitPlanMode',
  enter_worktree: 'EnterWorktree',
  exit_worktree: 'ExitWorktree',
  task_create: 'TaskCreate',
  task_update: 'TaskUpdate',
  task_list: 'TaskList',
  task_stop: 'TaskStop',
  monitor: 'Monitor',
  cron_create: 'CronCreate',
  cron_list: 'CronList',
  cron_delete: 'CronDelete',
  loop_wakeup: 'ScheduleWakeup',
  image_gen: 'ImageGen',
  workflow: 'Workflow',
  structured_output: 'StructuredOutput',
  get_goal: 'GetGoal',
  update_goal: 'UpdateGoal',
};

export function mapLegacyToolName(name: string): string {
  return LEGACY_TO_HARNESS_TOOL_NAMES[name] ?? name;
}

/**
 * Normalizes legacy tool input arguments when the target Harness tool uses a
 * different parameter key (e.g. legacy `exec({ source })` -> `CodeMode({ code })`).
 */
export function mapLegacyToolInput(
  legacyName: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (
    legacyName === 'exec' &&
    typeof input['source'] === 'string' &&
    input['code'] === undefined
  ) {
    const { source, ...rest } = input;
    return { ...rest, code: source };
  }
  return input;
}
