/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import picomatch from 'picomatch';
import { parse } from 'shell-quote';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  generateLegacyMcpToolName,
  normalizeMcpToolName,
} from '../utils/tool-name-utils.js';
import { isNodeError } from '../utils/errors.js';
import {
  detectCommandSubstitution,
  getShellConfiguration,
  hasUnmodeledShellCommandString,
  stripShellCommandNegation,
  stripShellCommandPrefixes,
  stripShellWrapper,
} from '../utils/shell-utils.js';
import {
  getMapfileCallback,
  MAX_SHELL_UNWRAP_DEPTH,
  SHELL_ASSIGNMENT_PREFIX,
  SHELL_EXECUTION_ENV_VARIABLE,
} from '../utils/shell-command-prefixes.js';
import { tokenizeShellWords } from '../utils/shell-word-tokenizer.js';
import { ShellCommentContext } from '../utils/shell-comment-context.js';

import {
  maskConstantArithmetic,
  removeShellLineContinuations,
  staticShellCommand,
} from './shell-command-syntax.js';

const debugLogger = createDebugLogger('PERMISSIONS');

/**
 * Normalize a filesystem path to use POSIX-style forward slashes.
 *
 * On Windows, `path.join()` produces backslash-separated paths, but the
 * permission rule system and picomatch both work with forward slashes.
 * This helper ensures consistent path separators across all platforms.
 *
 * Examples:
 *   toPosixPath('C:\\Users\\foo\\bar') → 'C:/Users/foo/bar'
 *   toPosixPath('/home/user/project') → '/home/user/project' (no-op on POSIX)
 */
function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * A Windows absolute path in rule-specifier spelling: a drive letter
 * (`D:/dir`, `D:\dir`) or a UNC root (`\\server\share`).
 *
 * Detected lexically rather than through `path.isAbsolute`, whose verdict
 * follows the host platform: the same settings.json must resolve identically
 * on Windows and POSIX.
 */
function isWindowsAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p);
}

/**
 * No Windows file path starts with `/D:/` — drive paths begin at the drive
 * letter — so the separator the `//` grammar prefix leaves in front of one has
 * to go as well. POSIX roots (`/Users/alice`) are returned unchanged.
 */
function dropSlashBeforeDriveLetter(absolute: string): string {
  const drive = absolute.match(/^\/+([A-Za-z]:\/.*)$/);
  return drive ? drive[1] : absolute;
}
import type {
  PermissionCheckContext,
  PermissionRule,
  SpecifierKind,
} from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Tool name aliases & categories
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Map of known tool name aliases to their canonical names.
 * Covers all built-in tools plus common aliases (including Claude Code's "Bash").
 */
export const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  // Context tools
  get_context_remaining: 'get_context_remaining',
  GetContextRemaining: 'get_context_remaining',

  // Exec tool
  exec: 'exec',
  Exec: 'exec',
  ExecTool: 'exec',

  // Shell tool
  run_shell_command: 'run_shell_command',
  Shell: 'run_shell_command',
  ShellTool: 'run_shell_command',
  Bash: 'run_shell_command', // Claude Code compatibility

  // Edit tool — "Edit" is also a meta-category covering edit + write_file
  edit: 'edit',
  Edit: 'edit',
  EditFile: 'edit',
  EditTool: 'edit',

  // Notebook Edit tool — also matched by "Edit" meta-category rules
  notebook_edit: 'notebook_edit',
  NotebookEdit: 'notebook_edit',
  NotebookEditTool: 'notebook_edit',

  // Write File tool — also matched by "Edit" meta-category rules
  write_file: 'write_file',
  WriteFile: 'write_file',
  WriteFileTool: 'write_file',
  Write: 'write_file',

  // Read File tool — "Read" is also a meta-category covering read_file + grep + glob + list_directory
  read_file: 'read_file',
  ReadFile: 'read_file',
  ReadFileTool: 'read_file',
  Read: 'read_file',

  // Zoom Image tool — also matched by "Read" meta-category rules
  zoom_image: 'zoom_image',
  ZoomImage: 'zoom_image',
  ZoomImageTool: 'zoom_image',

  // Grep tool — also matched by "Read" meta-category rules
  grep_search: 'grep_search',
  Grep: 'grep_search',
  GrepTool: 'grep_search',
  search_file_content: 'grep_search', // legacy
  SearchFiles: 'grep_search', // legacy display name

  // Glob tool — also matched by "Read" meta-category rules
  glob: 'glob',
  Glob: 'glob',
  GlobTool: 'glob',
  FindFiles: 'glob', // legacy display name

  // List Directory tool — also matched by "Read" meta-category rules
  list_directory: 'list_directory',
  ListFiles: 'list_directory',
  ListFilesTool: 'list_directory',
  ReadFolder: 'list_directory', // legacy display name

  // TodoList tool (wire name todo_write; class TodoWriteTool)
  todo_write: 'todo_write',
  TodoList: 'todo_write',
  // Legacy display name (renamed from "TodoWrite")
  TodoWrite: 'todo_write',
  TodoWriteTool: 'todo_write',

  // WebFetch tool
  web_fetch: 'web_fetch',
  WebFetch: 'web_fetch',
  WebFetchTool: 'web_fetch',

  // WebSearch tool
  web_search: 'web_search',
  WebSearch: 'web_search',
  WebSearchTool: 'web_search',

  // ReadMcpResource tool
  read_mcp_resource: 'read_mcp_resource',
  ReadMcpResource: 'read_mcp_resource',
  ReadMcpResourceTool: 'read_mcp_resource',

  // MCP Events tools
  mcp_events: 'mcp_events',
  McpEvents: 'mcp_events',
  McpEventsTool: 'mcp_events',
  subscribe_mcp_event: 'subscribe_mcp_event',
  SubscribeMcpEvent: 'subscribe_mcp_event',
  SubscribeMcpEventTool: 'subscribe_mcp_event',

  // Advisor tool
  advisor: 'advisor',
  Advisor: 'advisor',

  // Agent (subagent) tool
  agent: 'agent',
  Agent: 'agent',
  AgentTool: 'agent',

  // Legacy aliases for the agent tool (renamed from "task")
  task: 'agent',
  Task: 'agent',
  TaskTool: 'agent',

  // Skill tool
  skill: 'skill',
  Skill: 'skill',
  SkillTool: 'skill',

  // ExitPlanMode tool
  exit_plan_mode: 'exit_plan_mode',
  ExitPlanMode: 'exit_plan_mode',
  ExitPlanModeTool: 'exit_plan_mode',

  // EnterPlanMode tool
  enter_plan_mode: 'enter_plan_mode',
  EnterPlanMode: 'enter_plan_mode',
  EnterPlanModeTool: 'enter_plan_mode',

  // LSP tool
  lsp: 'lsp',
  Lsp: 'lsp',
  LspTool: 'lsp',

  // Monitor tool
  monitor: 'monitor',
  Monitor: 'monitor',
  MonitorTool: 'monitor',

  // Send Message tool (teams)
  send_message: 'send_message',
  SendMessage: 'send_message',
  SendMessageTool: 'send_message',

  // Goal tools — the display name of get_goal is "Goal" (see ToolDisplayNames)
  get_goal: 'get_goal',
  Goal: 'get_goal',
  GetGoal: 'get_goal',
  update_goal: 'update_goal',
  UpdateGoal: 'update_goal',
  UpdateGoalTool: 'update_goal',
  propose_goal: 'propose_goal',
  ProposeGoal: 'propose_goal',
  ProposeGoalTool: 'propose_goal',

  // Save Memory tool
  save_memory: 'save_memory',
  SaveMemory: 'save_memory',
  SaveMemoryTool: 'save_memory',

  // Managed memory tools
  manage_memory: 'manage_memory',
  ManageMemory: 'manage_memory',
  ManageMemoryTool: 'manage_memory',
  search_memory: 'search_memory',
  SearchMemory: 'search_memory',
  SearchMemoryTool: 'search_memory',

  // Ask User Question tool
  ask_user_question: 'ask_user_question',
  AskUserQuestion: 'ask_user_question',
  AskUserQuestionTool: 'ask_user_question',
  ask_user_question_async: 'ask_user_question_async',
  AskUserQuestionAsync: 'ask_user_question_async',
  AskUserQuestionAsyncTool: 'ask_user_question_async',
  wait_for_user_input: 'wait_for_user_input',
  WaitForUserInput: 'wait_for_user_input',
  WaitForUserInputTool: 'wait_for_user_input',

  // Cron tools
  cron_create: 'cron_create',
  CronCreate: 'cron_create',
  cron_list: 'cron_list',
  CronList: 'cron_list',
  cron_delete: 'cron_delete',
  CronDelete: 'cron_delete',

  // /autofix-pr helper tool
  autofix_pr: 'autofix_pr',
  AutofixPr: 'autofix_pr',

  // Loop wakeup tool
  loop_wakeup: 'loop_wakeup',
  LoopWakeup: 'loop_wakeup',
  LoopWakeupTool: 'loop_wakeup',

  // Create Sub Session tool
  create_sub_session: 'create_sub_session',
  CreateSubSession: 'create_sub_session',
  CreateSubSessionTool: 'create_sub_session',
  list_sub_sessions: 'list_sub_sessions',
  ListSubSessions: 'list_sub_sessions',
  ListSubSessionsTool: 'list_sub_sessions',
  wait_sub_sessions: 'wait_sub_sessions',
  WaitSubSessions: 'wait_sub_sessions',
  WaitSubSessionsTool: 'wait_sub_sessions',

  // List Agents tool
  list_agents: 'list_agents',
  ListAgents: 'list_agents',
  ListAgentsTool: 'list_agents',

  // Task lifecycle tools (teams)
  task_stop: 'task_stop',
  TaskStop: 'task_stop',
  task_create: 'task_create',
  TaskCreate: 'task_create',
  task_update: 'task_update',
  TaskUpdate: 'task_update',
  task_list: 'task_list',
  TaskList: 'task_list',

  // Team tools
  team_create: 'team_create',
  TeamCreate: 'team_create',
  team_delete: 'team_delete',
  TeamDelete: 'team_delete',
  team_plan_approval: 'team_plan_approval',
  TeamPlanApproval: 'team_plan_approval',

  // Image generation tool
  image_gen: 'image_gen',
  ImageGen: 'image_gen',
  ImageGenTool: 'image_gen',
  video_gen: 'video_gen',
  VideoGen: 'video_gen',
  VideoGenTool: 'video_gen',

  // Omni media tools
  omni_downsample_image: 'omni_downsample_image',
  DownsampleImage: 'omni_downsample_image',
  omni_downscale_video: 'omni_downscale_video',
  DownscaleVideo: 'omni_downscale_video',
  omni_downsample_audio: 'omni_downsample_audio',
  DownsampleAudio: 'omni_downsample_audio',
  omni_extract_keyframes: 'omni_extract_keyframes',
  ExtractKeyframes: 'omni_extract_keyframes',
  omni_extract_audio: 'omni_extract_audio',
  ExtractAudio: 'omni_extract_audio',
  omni_clip_video: 'omni_clip_video',
  ClipVideo: 'omni_clip_video',
  omni_convert_image: 'omni_convert_image',
  ConvertImage: 'omni_convert_image',
  omni_transcribe_audio: 'omni_transcribe_audio',
  TranscribeAudio: 'omni_transcribe_audio',
  omni_clip_image: 'omni_clip_image',
  ClipImage: 'omni_clip_image',
  omni_clip_audio: 'omni_clip_audio',
  ClipAudio: 'omni_clip_audio',
  omni_caption_image: 'omni_caption_image',
  CaptionImage: 'omni_caption_image',
  omni_caption_audio: 'omni_caption_audio',
  CaptionAudio: 'omni_caption_audio',
  omni_ocr_image: 'omni_ocr_image',
  OcrImage: 'omni_ocr_image',
  omni_understand_video_segments: 'omni_understand_video_segments',
  UnderstandVideoSegments: 'omni_understand_video_segments',
  omni_recall_media_memory: 'omni_recall_media_memory',
  RecallMediaMemory: 'omni_recall_media_memory',

  // Tool search tool
  tool_search: 'tool_search',
  ToolSearch: 'tool_search',
  ToolSearchTool: 'tool_search',

  // Deferred-tool invocation bridge
  tool_call: 'tool_call',
  ToolCall: 'tool_call',
  ToolCallTool: 'tool_call',

  // Structured output (synthetic --json-schema contract)
  structured_output: 'structured_output',
  StructuredOutput: 'structured_output',

  // Worktree tools
  enter_worktree: 'enter_worktree',
  EnterWorktree: 'enter_worktree',
  exit_worktree: 'exit_worktree',
  ExitWorktree: 'exit_worktree',

  // Workflow / artifact tools
  workflow: 'workflow',
  Workflow: 'workflow',
  artifact: 'artifact',
  Artifact: 'artifact',
  record_artifact: 'record_artifact',
  record_source: 'record_source',
  RecordSource: 'record_source',
  RecordArtifact: 'record_artifact',

  // Report Findings tool
  report_findings: 'report_findings',
  ReportFindings: 'report_findings',

  request_shutdown: 'request_shutdown',
  RequestShutdown: 'request_shutdown',

  // Display image tool
  display_image: 'display_image',
  DisplayImage: 'display_image',

  // Model-initiated tool-result pruning
  prune_tool_result: 'prune_tool_result',
  PruneToolResult: 'prune_tool_result',

  // Legacy edit tool name
  replace: 'edit',
};

/**
 * Shell tool canonical names. These use command-style rule specifiers.
 */
export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'run_shell_command',
  'monitor',
]);

/**
 * File-reading tools — "Read" rules apply to all of these (best-effort).
 *
 * Per Claude Code docs: "Claude makes a best-effort attempt to apply Read rules
 * to all built-in tools that read files like Grep and Glob."
 */
const READ_TOOLS = new Set([
  'read_file',
  'zoom_image',
  'grep_search',
  'glob',
  'list_directory',
]);

/**
 * File-editing tools — "Edit" rules apply to all of these.
 *
 * Per Claude Code docs: "Edit rules apply to all built-in tools that edit files."
 */
const EDIT_TOOLS = new Set(['edit', 'write_file', 'notebook_edit']);

/**
 * WebFetch tools.
 */
const WEBFETCH_TOOLS = new Set(['web_fetch']);

// ─────────────────────────────────────────────────────────────────────────────
// Tool name resolution & categorization
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve a raw tool name or alias to its canonical name.
 * Returns the input unchanged if it is not in the alias map
 * (e.g. MCP tool names are kept as-is).
 */
export function resolveToolName(rawName: string): string {
  return Object.hasOwn(TOOL_NAME_ALIASES, rawName)
    ? TOOL_NAME_ALIASES[rawName]!
    : rawName;
}

const TOOL_NAME_ALIASES_BY_CANONICAL: ReadonlyMap<string, readonly string[]> =
  (() => {
    const byCanonical = new Map<string, string[]>();
    for (const [alias, canonical] of Object.entries(TOOL_NAME_ALIASES)) {
      const aliases = byCanonical.get(canonical);
      if (aliases) {
        aliases.push(alias);
      } else {
        byCanonical.set(canonical, [alias]);
      }
    }
    return byCanonical;
  })();

/**
 * Every name that {@link resolveToolName} resolves to the given canonical tool
 * name, including Claude Code's names (`Bash`, `Read`, `Write`). Exact names
 * only: the meta-categories applied by {@link toolMatchesRuleToolName} (a
 * `Read` rule also covering `grep_search`, a `Bash` rule also covering
 * `monitor`) are not expanded here. Empty for a name the table does not know,
 * such as an MCP tool.
 */
export function getToolNameAliases(canonicalName: string): readonly string[] {
  return TOOL_NAME_ALIASES_BY_CANONICAL.get(canonicalName) ?? [];
}

/**
 * Determine the specifier kind for a given canonical tool name.
 * This tells the matching engine which algorithm to use for the specifier.
 */
export function getSpecifierKind(canonicalToolName: string): SpecifierKind {
  if (SHELL_TOOL_NAMES.has(canonicalToolName)) {
    return 'command';
  }
  if (READ_TOOLS.has(canonicalToolName) || EDIT_TOOLS.has(canonicalToolName)) {
    return 'path';
  }
  if (WEBFETCH_TOOLS.has(canonicalToolName)) {
    return 'domain';
  }
  return 'literal';
}

/**
 * Check whether a given tool (by canonical name) is covered by a rule's tool name,
 * taking meta-categories into account.
 *
 * "Read" → resolves to "read_file", but also covers zoom_image, grep_search,
 * glob, and list_directory
 * "Edit" → resolves to "edit", but also covers write_file
 * "Bash" → resolves to "run_shell_command", but also covers monitor
 * "Monitor" → resolves to "monitor" only; it does not cover shell
 */
export function toolMatchesRuleToolName(
  ruleToolName: string,
  contextToolName: string,
): boolean {
  if (ruleToolName === contextToolName) {
    return true;
  }
  // "Read" → covers all READ_TOOLS
  if (ruleToolName === 'read_file' && READ_TOOLS.has(contextToolName)) {
    return true;
  }
  // "Edit" → covers all EDIT_TOOLS
  if (ruleToolName === 'edit' && EDIT_TOOLS.has(contextToolName)) {
    return true;
  }
  // "Bash" (run_shell_command) → also covers monitor so that existing
  // `Bash(...)` allow rules are not silently bypassed by switching to
  // the monitor tool.  Monitor-only rules do NOT cover shell.
  if (ruleToolName === 'run_shell_command' && contextToolName === 'monitor') {
    return true;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule parsing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Parse a raw permission rule string into a PermissionRule object.
 *
 * Supported formats:
 *   "ToolName"            → matches all invocations of the tool
 *   "ToolName(specifier)" → fine-grained matching via specifier
 *
 * Tool-specific specifier semantics:
 *   "Bash(git *)"               → shell command glob
 *   "Read(./secrets/**)"        → gitignore-style path match
 *   "Edit(/src/**\/*.ts)"        → gitignore-style path match
 *   "WebFetch(domain:x.com)"    → domain match
 *   "Agent(Explore)"            → subagent type literal match (alias for Task)
 *   "mcp__server__tool"         → MCP tool (no specifier needed)
 */
export function parseRule(raw: string): PermissionRule {
  const trimmed = raw.trim();

  const openParen = trimmed.indexOf('(');

  if (openParen === -1) {
    // Simple tool name rule (no specifier)
    const canonicalName = resolveToolName(trimmed);
    return {
      raw: trimmed,
      toolName: canonicalName,
    };
  }

  const toolPart = trimmed.substring(0, openParen).trim();

  if (!trimmed.endsWith(')')) {
    // Malformed: unbalanced parentheses — mark as invalid so it never matches.
    return { raw: trimmed, toolName: resolveToolName(toolPart), invalid: true };
  }

  let rawSpecifier = trimmed.substring(openParen + 1, trimmed.length - 1);
  const canonicalName = resolveToolName(toolPart);

  // Handle legacy `:*` suffix for command specifiers (deprecated, equivalent to ` *`)
  // e.g. "Bash(git:*)" → specifier becomes "git *"
  // Only applies to command-type specifiers to avoid interfering with key:value syntax
  const specifierKind = rawSpecifier
    ? getSpecifierKind(canonicalName)
    : undefined;
  if (specifierKind === 'command') {
    rawSpecifier = rawSpecifier.replace(/:(\*)/g, ' $1');
  }

  // For literal specifier kind, extract `key:value` param matchers.
  // Comma-separated: `Agent(coder,model:opus,type:*)` →
  //   specifier = "coder", toolParamMatchers = [{model,opus},{type,*}]
  let specifier: string | undefined = rawSpecifier;
  let toolParamMatchers:
    Array<{ key: string; valuePattern: string }> | undefined;

  if (
    specifierKind === 'literal' &&
    !canonicalName.startsWith('mcp__') &&
    rawSpecifier.includes(':')
  ) {
    const parts = rawSpecifier.split(',').map((p) => p.trim());
    const plainParts: string[] = [];
    const matchers: Array<{ key: string; valuePattern: string }> = [];

    for (const part of parts) {
      const colonIdx = part.indexOf(':');
      if (colonIdx > 0) {
        const key = part.substring(0, colonIdx).trim();
        const valuePattern = part.substring(colonIdx + 1).trim();
        if (key && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
          if (valuePattern === '') {
            debugLogger.warn(
              `Empty valuePattern in rule "${trimmed}": key="${key}" will only match empty strings. Use "*" to match any value.`,
            );
          }
          matchers.push({ key, valuePattern });
          continue;
        } else if (key && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
          debugLogger.warn(
            `Invalid key "${key}" in rule "${trimmed}": keys must match /^[a-zA-Z_][a-zA-Z0-9_]*$/. Hyphens and dots are not supported.`,
          );
        }
      }
      plainParts.push(part);
    }

    if (matchers.length > 0) {
      toolParamMatchers = matchers;
      specifier = plainParts.join(',').trim() || undefined;
    }
  } else if (
    specifierKind !== 'literal' &&
    rawSpecifier.includes(':') &&
    !rawSpecifier.startsWith('domain:')
  ) {
    debugLogger.warn(
      `key:value syntax is only supported for literal-specifier tools (got ${specifierKind} for "${canonicalName}")`,
    );
  }

  return {
    raw: trimmed,
    toolName: canonicalName,
    specifier,
    specifierKind,
    toolParamMatchers,
  };
}

/**
 * Report a rule that parsed but will never match.
 *
 * Every consumer drops `invalid` rules, so a malformed `deny` or `ask` entry
 * protects nothing: the control the operator believes exists is absent. The
 * asymmetry is what makes this worth a terminal warning — a malformed `allow`
 * rule merely fails closed. `debugLogger.warn` reaches a file that is off in
 * default runs, so the same reason `tools.eager` reports its unusable entries
 * applies here.
 */
export function warnDroppedPermissionRule(raw: string, kind?: string): void {
  // eslint-disable-next-line no-console -- operator-facing breadcrumb; the debug log file is off in default runs, where a dropped rule would otherwise be invisible
  console.warn(
    `[permissions] ignoring malformed ${kind ? `${kind} ` : ''}rule ` +
      `(unbalanced parentheses): ${raw} — it matches nothing, so it ` +
      `protects nothing. Balance the parentheses to make it take effect.`,
  );
}

/**
 * Parse an array of raw rule strings into PermissionRule objects,
 * silently skipping any empty entries.
 */
export function parseRules(raws: string[]): PermissionRule[] {
  return raws
    .filter((r) => r && r.trim())
    .map(parseRule)
    .map((r) => {
      if (r.invalid) {
        debugLogger.warn(
          `Ignoring malformed rule (unbalanced parentheses): ${r.raw}`,
        );
        warnDroppedPermissionRule(r.raw);
      }
      return r;
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// Minimum-scope rule generation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Map from canonical tool names to the preferred display names used in
 * permission rule strings.
 *
 * Read tools all map to "Read" (meta-category) so a single rule covers the
 * entire family (read_file, zoom_image, grep_search, glob, list_directory).
 * Edit tools map to "Edit" (meta-category) covering edit + write_file.
 * Other tools use their individual display alias.
 */
const CANONICAL_TO_RULE_DISPLAY: Readonly<Record<string, string>> = {
  // Read meta-category
  read_file: 'Read',
  zoom_image: 'Read',
  grep_search: 'Read',
  glob: 'Read',
  list_directory: 'Read',
  // Edit meta-category
  edit: 'Edit',
  write_file: 'Edit',
  notebook_edit: 'Edit',
  // Shell
  run_shell_command: 'Bash',
  // Monitor
  monitor: 'Monitor',
  // Web
  web_fetch: 'WebFetch',
  web_search: 'WebSearch',
  read_mcp_resource: 'ReadMcpResource',
  // Agent / Skill
  agent: 'Agent',
  skill: 'Skill',
  // Others
  save_memory: 'SaveMemory',
  todo_write: 'TodoList',
  lsp: 'Lsp',
  exit_plan_mode: 'ExitPlanMode',
  enter_plan_mode: 'EnterPlanMode',
};

/**
 * Get the human-friendly display name to use in a permission rule string
 * for a given canonical tool name.
 *
 * Falls back to the canonical name itself for unknown tools (e.g. MCP tools).
 */
export function getRuleDisplayName(canonicalToolName: string): string {
  return CANONICAL_TO_RULE_DISPLAY[canonicalToolName] ?? canonicalToolName;
}

/**
 * Tools whose parameter path points to a **file** (as opposed to a directory).
 *
 * For these tools the minimum-scope rule uses `path.dirname()` so the rule
 * covers the containing directory rather than a single file — e.g.
 *   zoom_image("/Users/alice/chart.png") → `Read(//Users/alice)`
 *
 * Directory-targeted tools (list_directory, grep_search, glob) already receive
 * a directory path, so they use it as-is.
 */
const FILE_TARGETED_TOOLS = new Set([
  'read_file',
  'zoom_image',
  'edit',
  'write_file',
  'notebook_edit',
]);

/**
 * Build minimum-scope permission rule strings from a permission check context.
 *
 * This is the **single, centralised** function for generating rules to be
 * persisted when a user selects "Always Allow".  Rules follow the format
 * `DisplayName(specifier)` where the specifier narrows the rule to the
 * minimum scope required by the current invocation.
 *
 * Specifier selection by tool category:
 *   - **path** tools (Read/Edit):
 *       File-targeted tools (read_file, zoom_image, edit, write_file) use the
 *       **parent directory** so the rule covers the whole directory, not a
 *       single file.
 *       Directory-targeted tools (grep, glob, ls) use the directory as-is.
 *       The `//` prefix denotes an absolute filesystem path in the rule grammar.
 *   - **domain** tools (WebFetch): `WebFetch(example.com)`
 *   - **command** tools (Bash): `Bash(command)` — note: Shell already generates
 *     its own fine-grained rules via `extractCommandRules`; this is a fallback.
 *   - **literal** tools (Skill/Task): `Skill(name)` / `Task(type)`
 *
 * If no specifier is available the rule falls back to the bare display name
 * (e.g. `WebFetch`), which matches **all** invocations of that tool. Path
 * tools are the exception: their display names are meta-categories covering
 * several tools, so without a concrete path they persist no rule at all and
 * the confirmation stays a one-time prompt.
 *
 * @param ctx - The permission check context (built in coreToolScheduler L4).
 * @returns Rule strings, or an empty list for a one-time root approval.
 */
export function buildPermissionRules(ctx: PermissionCheckContext): string[] {
  const canonicalName = resolveToolName(ctx.toolName);
  const displayName = getRuleDisplayName(canonicalName);
  const kind = getSpecifierKind(canonicalName);

  switch (kind) {
    case 'command':
      // Shell commands — fallback only; shell.ts provides its own rules via
      // extractCommandRules which are more granular (per-simple-command).
      if (ctx.command) {
        return [`${displayName}(${ctx.command})`];
      }
      return [displayName];

    case 'path':
      if (ctx.filePath) {
        // For file-targeted tools, scope to the containing directory;
        // for directory-targeted tools the path is already a directory.
        const paths = isWindowsAbsolutePath(ctx.filePath) ? path.win32 : path;
        const dirPath = FILE_TARGETED_TOOLS.has(canonicalName)
          ? paths.dirname(ctx.filePath)
          : ctx.filePath;
        const normalized = paths.normalize(dirPath);
        if (normalized === paths.parse(normalized).root) return [];
        // Use the `//` prefix for absolute filesystem paths in rule grammar.
        // Append `/**` so the gitignore-style glob matches all files in the
        // directory recursively (picomatch uses `**` for recursive descent).
        // resolvePathPattern("//foo/**") → "/foo/**" — round-trips correctly.
        // A Windows dirPath carries no leading separator, so it needs both
        // slashes: persisting the bare `D:\proj/**` form left every "Always
        // Allow" rule unmatchable and re-prompted for the same directory
        // forever (#17802).
        const posixDir = toPosixPath(dirPath);
        const specifier =
          posixDir.startsWith('/') || isWindowsAbsolutePath(dirPath)
            ? `//${posixDir.replace(/^\/+/, '')}/**`
            : `${posixDir}/**`;
        return [`${displayName}(${specifier})`];
      }
      // No concrete path: a bare `Read` / `Edit` would grant the whole
      // meta-category, external paths included, so nothing is persisted.
      return [];

    case 'domain':
      if (ctx.domain) {
        return [`${displayName}(${ctx.domain})`];
      }
      return [displayName];

    case 'literal':
    default: {
      // MCP tool names already encode server + tool identity.
      // Don't add specifiers or params — matchesRule rejects MCP rules
      // with specifiers, and existing MCP rules in user configs should
      // remain backward compatible.
      if (canonicalName.startsWith('mcp__')) {
        return [displayName];
      }

      const parts: string[] = [];
      if (ctx.specifier) parts.push(ctx.specifier);
      // Only serialize stable, identity-bearing params — not volatile content
      // like `prompt` or `query`, which would make rules invocation-specific
      // and could leak sensitive data into settings.json.
      const stableParamKeys = new Set(['model', 'subagent_type', 'skill']);
      if (ctx.toolParams) {
        for (const key of stableParamKeys) {
          const v = ctx.toolParams[key];
          if (typeof v === 'string' || typeof v === 'number') {
            // Skip values already represented by ctx.specifier
            if (ctx.specifier && String(v) === ctx.specifier) continue;
            parts.push(`${key}:${v}`);
          }
        }
      }
      if (parts.length > 0) return [`${displayName}(${parts.join(',')})`];
      return [displayName];
    }
  }
}

/**
 * Human-readable display names for permission rule categories.
 * Maps display name → verb phrase for use in "Always allow [verb phrase] in this project".
 */
const DISPLAY_NAME_TO_VERB: Readonly<Record<string, string>> = {
  Read: 'read files',
  Edit: 'edit files',
  Bash: 'run commands',
  Monitor: 'monitor commands',
  WebFetch: 'fetch from',
  WebSearch: 'search the web',
  Agent: 'use agent',
  Skill: 'use skill',
  SaveMemory: 'save memory',
  TodoList: 'write todos',
  Lsp: 'use LSP',
  ExitPlanMode: 'exit plan mode',
  EnterPlanMode: 'enter plan mode',
};

/**
 * Strip the glob suffix (e.g. `/**`) and the leading `//` from an absolute
 * path specifier so it reads cleanly in a UI label.
 *
 * `//Users/mochi/.qwen/**` → `/Users/mochi/.qwen/`
 * `/src/**`                → `src/`
 */
function cleanPathSpecifier(specifier: string): string {
  let cleaned = specifier;
  // Remove trailing glob patterns like /** or /*
  cleaned = cleaned.replace(/\/\*\*$/, '/').replace(/\/\*$/, '/');
  // Convert rule grammar `//absolute` → `/absolute`
  if (cleaned.startsWith('//')) {
    cleaned = cleaned.substring(1);
  }
  // Ensure trailing slash for directories
  if (!cleaned.endsWith('/')) {
    cleaned += '/';
  }
  return cleaned;
}

/**
 * Build a human-readable label describing what a set of permission rules allow.
 *
 * Used in "Always Allow" UI options to give users a clear, natural-language
 * description instead of raw rule syntax.
 *
 * Examples:
 *   `["Read(//Users/mochi/.qwen/**)"]`  → `"read files in /Users/mochi/.qwen/"`
 *   `["Bash(git *)"]`                    → `"run 'git *' commands"`
 *   `["WebFetch(github.com)"]`            → `"fetch from github.com"`
 *   `["Read"]`                            → `"read files"`
 *
 * @param rules - Array of rule strings from buildPermissionRules()
 * @returns A human-readable description string
 */
export function buildHumanReadableRuleLabel(rules: string[]): string {
  if (!rules.length) return '';

  const parts: string[] = [];
  for (const rule of rules) {
    // Parse "DisplayName(specifier)" or bare "DisplayName"
    const parenIdx = rule.indexOf('(');
    if (parenIdx === -1) {
      // Bare rule like "Read" or "Bash"
      const verb = DISPLAY_NAME_TO_VERB[rule] ?? rule.toLowerCase();
      parts.push(verb);
      continue;
    }

    const displayName = rule.substring(0, parenIdx);
    const specifier = rule.substring(parenIdx + 1, rule.length - 1); // strip parens
    const verb = DISPLAY_NAME_TO_VERB[displayName] ?? displayName.toLowerCase();

    const canonicalName = Object.entries(CANONICAL_TO_RULE_DISPLAY).find(
      ([, v]) => v === displayName,
    )?.[0];
    const kind = canonicalName ? getSpecifierKind(canonicalName) : 'literal';

    switch (kind) {
      case 'path': {
        const cleanPath = cleanPathSpecifier(specifier);
        parts.push(`${verb} in ${cleanPath}`);
        break;
      }
      case 'command': {
        const cmdVerb = DISPLAY_NAME_TO_VERB[displayName] ?? 'run';
        // Extract just the verb word (e.g. "run commands" → "run", "monitor commands" → "monitor")
        const verbWord = cmdVerb.split(' ')[0]!;
        parts.push(`${verbWord} '${specifier}' commands`);
        break;
      }
      case 'domain':
        parts.push(`${verb} ${specifier}`);
        break;
      case 'literal':
      default:
        parts.push(`${verb} "${specifier}"`);
        break;
    }
  }

  return parts.join(', ');
}

// ─────────────────────────────────────────────────────────────────────────────
// Shell command matching
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Shell operator tokens that act as command boundaries.
 * Ordered by length (longest first) for correct multi-char operator detection.
 */
const SHELL_OPERATORS = ['&&', '||', ';;', '|&', '|', ';', '&', '\n'];

/**
 * The characters bash's lexer treats as whitespace (space, tab and newline —
 * `whitespace(c)` in bash's `parse.y`). These coincide with bash's default
 * `IFS`, but `IFS` is not what matters here: operator adjacency is decided by
 * the lexer, so this list must not be widened to follow a custom `IFS` —
 * doing so re-joins `>\r&`-style payloads into one segment.
 *
 * JavaScript's `\s` also matches `\r`, `\v`, `\f`, `\u00a0` and other
 * Unicode whitespace, none of which bash treats as separators — bash takes
 * such a character as part of the neighbouring word instead.
 */
const BASH_WORD_SEPARATORS = [' ', '\t', '\n'];

/**
 * Trim only the whitespace bash's lexer discards, leaving characters bash
 * treats as ordinary word characters in place.
 *
 * `String.prototype.trim` also strips `\r`, `\v`, `\f` and `\u00a0`, so
 * trimming a segment with it deletes a redirection target (or the tail of one)
 * made of those characters, and the virtual write op disappears from a verdict
 * that was a `deny` (#11865).
 */
function trimBashWordSeparators(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && BASH_WORD_SEPARATORS.includes(text[start]!)) {
    start++;
  }
  while (end > start && BASH_WORD_SEPARATORS.includes(text[end - 1]!)) {
    end--;
  }
  return text.slice(start, end);
}

/**
 * Count the consecutive backslashes immediately before `index`.
 *
 * An odd count means the character at `index` is itself escaped, so it is a
 * literal rather than a shell metacharacter.
 */
function precedingBackslashCount(command: string, index: number): number {
  let count = 0;
  for (let k = index - 1; k >= 0 && command[k] === '\\'; k--) {
    count++;
  }
  return count;
}

/**
 * Whether the `&` at `index` is the async (background) operator rather than
 * part of a redirection.
 *
 * `&&` and `|&` never reach here — they are longer, so they match first — which
 * leaves three forms to exclude: `&>` and `&>>` redirect both streams, and
 * `>&` / `<&` duplicate a descriptor (`2>&1`, `>&2`). Confirmed against bash:
 * `echo hi &> out` writes the file and backgrounds nothing, while
 * `echo one & echo two` really does run two commands.
 *
 * The backward scan is escape-aware, and has to be: `\>` is a literal `>`
 * argument, not a redirection, so `echo a \> & rm -rf /` really does background
 * the `echo` and then run the `rm`. Reading that `\>` as a redirection would
 * keep both halves in one segment and let the `echo`'s allow rule cover the
 * `rm`.
 *
 * The scan skips only {@link BASH_WORD_SEPARATORS}: with `\s` it also skipped
 * `\r`/`\v`/`\f`/`\u00a0`, which bash treats as ordinary word characters, so
 * `echo x >\r& rm -rf /` collapsed into one segment whose `echo x` allow rule
 * covered the `rm` (#11851).
 */
function isAsyncOperator(command: string, index: number): boolean {
  if (command[index + 1] === '>') {
    return false;
  }
  for (let j = index - 1; j >= 0; j--) {
    const ch = command[j]!;
    if (BASH_WORD_SEPARATORS.includes(ch)) {
      continue;
    }
    if (ch === '>' || ch === '<') {
      // Escaped, so a literal argument and the `&` still backgrounds.
      return precedingBackslashCount(command, j) % 2 === 1;
    }
    return true;
  }
  return true;
}

/**
 * A trailing CR that is the *whole* redirection target of the segment, as in
 * the `>\r` of `cat >\r\necho hi`. The operator list mirrors the one the op
 * extractor uses (`shell-semantics.ts`).
 *
 * Such a CR is not a line-ending artefact: bash names the file `\r`, so
 * dropping it with the CRLF loses the write and leaves the bare operator in the
 * positional args, where `looksLikePath('>')` turns it into a spurious
 * `read_file '<cwd>/>'`. A CR after a real word (`echo x >out\r\n`) is not this
 * shape and is still dropped as a line ending.
 */
const CR_IS_WHOLE_REDIRECT_TARGET =
  // `>|` / `N>|` before the bare `>` alternatives: `cat >|\r\necho hi` names the
  // file `\r` exactly as `>` does, and missing it dropped the target while
  // leaving `>|` behind as a positional, which became a pseudo-operation.
  /(^|[ \t])(?:<<-?|[12]?>\||1>>|1>|>>|>|2>>|2>|&>>|&>|<)\r$/;

/**
 * One segment of a compound command, together with the operator that ended it.
 */
export interface CompoundCommandSegment {
  /** The trimmed simple command. */
  command: string;
  /**
   * The operator that terminated this segment, or `''` when the segment ran to
   * the end of the input. Lets callers tell a foreground segment from one the
   * shell runs in a subshell (`&`).
   */
  terminator: string;
}

/**
 * Split a compound shell command into its individual simple commands, keeping
 * the operator that terminated each one.
 *
 * See {@link splitCompoundCommand} for the string-only form and for examples;
 * this is the same split, and that function is a projection of this one.
 *
 * Scanned twice and split wherever either scan finds an operator: backtick
 * bodies and heredocs are not modelled, and quotes inside them can
 * fool bash's backslash reading where the pre-fix reading still splits.
 * Comment removal is opt-in: reconstructed Monitor commands and non-Bash
 * invocations must keep the conservative default.
 */
export function splitCompoundCommandSegments(
  command: string,
  respectComments = false,
): CompoundCommandSegment[] {
  // The two readings differ only at a backslash, so one scan is enough without.
  const boundaries = command.includes('\\')
    ? [
        ...findOperatorBoundaries(command, 'bash', respectComments),
        ...findOperatorBoundaries(command, 'escape-everywhere', false),
      ].sort((a, b) => a.start - b.start)
    : findOperatorBoundaries(command, 'bash', respectComments);

  const segments: CompoundCommandSegment[] = [];
  let lastSplit = 0;
  for (const { start, end, operator } of boundaries) {
    if (start < lastSplit) {
      continue;
    }
    // bash reads a CRLF's `\r` as part of the last word, but it is dropped here
    // as a line ending unless it is the whole redirection target of the line.
    // A lone `\r` is a bash word character and stays.
    const raw = command.substring(lastSplit, start);
    const dropsLineEndingCR =
      operator === '\n' && !CR_IS_WHOLE_REDIRECT_TARGET.test(raw);
    const segment = trimBashWordSeparators(
      dropsLineEndingCR ? raw.replace(/\r$/, '') : raw,
    );
    if (segment) {
      segments.push({ command: segment, terminator: operator });
    }
    lastSplit = end;
  }

  // Add the last segment
  const lastSegment = trimBashWordSeparators(command.substring(lastSplit));
  if (lastSegment) {
    segments.push({ command: lastSegment, terminator: '' });
  }

  return segments;
}

interface OperatorBoundary {
  start: number;
  end: number;
  operator: string;
}

type BackslashReading = 'bash' | 'escape-everywhere';

function findOperatorBoundaries(
  command: string,
  reading: BackslashReading,
  respectComments: boolean,
): OperatorBoundary[] {
  const boundaries: OperatorBoundary[] = [];
  let inSingle = false;
  let inDouble = false;
  let inAnsiC = false;
  let dollarPending = false;
  let escaped = false;
  const comments = new ShellCommentContext();
  let retainedCommentEnd = -1;
  // Nesting depth of `$(( … ))` / `(( … ))`. Inside arithmetic a bare `&` is
  // bitwise AND, not the async operator, so `$(( FLAGS & MASK ))` is one word.
  let arithmeticDepth = 0;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const ansiCIntroducer: boolean = dollarPending;
    dollarPending = false;

    if (i === retainedCommentEnd) {
      boundaries.push({ start: i, end: i + 1, operator: '\n' });
      inSingle = false;
      inDouble = false;
      inAnsiC = false;
      escaped = false;
      arithmeticDepth = 0;
      retainedCommentEnd = -1;
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    const comment = comments.read(
      command,
      i,
      inSingle,
      inDouble || arithmeticDepth > 0,
    );
    if (comment && i === comment.start) {
      if (respectComments) {
        boundaries.push({
          start: i,
          end: Math.min(comment.end + 1, command.length),
          operator: comment.end < command.length ? '\n' : '',
        });
        i = comment.end;
        continue;
      }
      // Retain the conservative reading of comment text, but its backslashes
      // and quotes cannot consume the next executable physical line.
      retainedCommentEnd = comment.end;
    }
    // In bash a backslash is literal inside a plain `'…'` (so `'a\'` closes)
    // but escapes inside ANSI-C `$'…'` (so `$'a\''` closes at the third quote).
    if (
      ch === '\\' &&
      (reading === 'escape-everywhere' || !(inSingle && !inAnsiC))
    ) {
      // `$\⏎'…'` is still ANSI-C, so the pending `$` survives a continuation.
      if (command[i + 1] === '\n' && i + 1 !== retainedCommentEnd) {
        dollarPending = ansiCIntroducer;
        i++;
        continue;
      }
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inAnsiC = inSingle ? false : ansiCIntroducer;
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) {
      continue;
    }
    if (ch === '$') {
      // The second `$` of `$$` (the PID) cannot open `$'…'`.
      dollarPending = !ansiCIntroducer;
      continue;
    }

    if (ch === '(' && command[i + 1] === '(') {
      arithmeticDepth++;
      i++;
      continue;
    }
    if (arithmeticDepth > 0 && ch === ')' && command[i + 1] === ')') {
      arithmeticDepth--;
      i++;
      continue;
    }

    // Check for shell operators (longest match first)
    for (const op of SHELL_OPERATORS) {
      if (command.substring(i, i + op.length) !== op) {
        continue;
      }
      // A bare `&` bounds a command only when it is the async operator; its
      // other spellings belong to a redirection or to arithmetic, and stay in
      // the segment.
      if (op === '&' && (arithmeticDepth > 0 || !isAsyncOperator(command, i))) {
        continue;
      }
      // `>|` is the clobber override, not a pipe: bash runs
      // `echo '{}' >| .qwen/settings.json` as ONE command that writes the
      // file. Splitting it here handed the permission path two segments and
      // neither carried the write, so a protected-path write went unseen.
      // An escaped `\>` is a literal argument, so the `|` after it still pipes.
      if (
        (op === '|' || op === '|&') &&
        command[i - 1] === '>' &&
        precedingBackslashCount(command, i - 1) % 2 === 0
      ) {
        continue;
      }
      boundaries.push({ start: i, end: i + op.length, operator: op });
      i += op.length - 1; // -1 because the loop will i++
      break;
    }
  }

  return boundaries;
}

/**
 * Split a compound shell command into its individual simple commands
 * by splitting on unquoted shell operators (&&, ||, ;, |, etc.).
 *
 * Returns an array of trimmed simple command strings.
 * For simple commands (no operators), returns a single-element array.
 *
 * Examples:
 *   "git status && rm -rf /"  → ["git status", "rm -rf /"]
 *   "ls -la | grep foo"      → ["ls -la", "grep foo"]
 *   "echo 'a && b'"          → ["echo 'a && b'"]  (inside quotes)
 *   "a && b || c"            → ["a", "b", "c"]
 *   "git status & rm -rf /"  → ["git status", "rm -rf /"]  (async operator)
 *   "build &> log.txt"       → ["build &> log.txt"]  (redirection, not async)
 *   "x=$(( a & b ))"         → ["x=$(( a & b ))"]  (arithmetic, not async)
 */
export function splitCompoundCommand(
  command: string,
  respectComments = false,
): string[] {
  const commands = splitCompoundCommandSegments(command, respectComments).map(
    (segment) => segment.command,
  );
  return commands.length > 0 ? commands : [command];
}

/**
 * Match a shell command against a glob pattern.
 *
 * Key semantics (from Claude Code docs):
 *
 * 1. `*` wildcard can appear at any position (head, middle, tail).
 *
 * 2. **Word boundary rule**: A space before `*` enforces a word boundary.
 *    - `Bash(ls *)` matches `ls -la` but NOT `lsof`
 *    - `Bash(ls*)` matches both `ls -la` and `lsof`
 *
 * 3. **Shell operator awareness**: Patterns don't match across operator
 *    boundaries. We extract only the first simple command before matching.
 *
 * 4. Without `*`, uses prefix matching for backward compatibility.
 *    `Bash(git commit)` matches `git commit -m "test"`.
 *
 * 5. `Bash(*)` is equivalent to `Bash` and matches any command.
 */
export function matchesCommandPattern(
  pattern: string,
  command: string,
): boolean {
  if (getShellConfiguration().shell === 'bash') {
    pattern = removeShellLineContinuations(pattern);
    command = removeShellLineContinuations(command);
  }
  // A full-command fallback must remain usable even when shell-quote
  // reconstructs its operators differently (e.g. <&- or <>).
  if (pattern === command || pattern === trimCommandPadding(command)) {
    return true;
  }
  // This function matches a single pattern against a single simple command.
  // Compound command splitting is handled by the caller (PermissionManager).
  return matchesCommandText(pattern, stripLeadingVariableAssignments(command));
}

function trimCommandPadding(command: string): string {
  // A final unpaired backslash makes the trailing whitespace an argument.
  return /(?:^|[^\\])(?:\\\\)*\\[ \t]*$/.test(command)
    ? command.replace(/^[ \t]+/, '')
    : trimBashWordSeparators(command);
}

/** Keep persistent grants within syntax the file-operation tracker can see. */
export function hasUnsupportedShellSyntax(
  command: string,
  depth = 0,
  restrictFileEffects = false,
  homeUnknown = false,
): boolean {
  command = removeShellLineContinuations(command);
  const substitutionView = maskConstantArithmetic(command);
  if (detectCommandSubstitution(substitutionView)) return true;
  // Match the tracker's per-segment shell unwrapping, including its depth cap.
  for (const segment of splitCompoundCommand(command, true)) {
    // CDPATH can send a relative cd outside the tracked cwd. A shell-local
    // assignment persists for later segments, so this is not transparent.
    for (const word of tokenizeShellWords(segment)) {
      if (!SHELL_ASSIGNMENT_PREFIX.test(word)) break;
      if (SHELL_EXECUTION_ENV_VARIABLE.test(word)) return true;
    }
    const environment = { homeUnknown };
    const unprefixed = stripShellCommandPrefixes(segment, false, environment);
    if (unprefixed === undefined) return true;
    const expansions = new Set<number>();
    const bares: string[] = [];
    const literalWords = tokenizeShellWords(
      unprefixed,
      undefined,
      undefined,
      bares,
      true,
      expansions,
    );
    const simpleVariable =
      /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
    // Echo's simple variable arguments are data. Complex expansions can mutate
    // shell state, and other builtins can interpret an expanded option.
    const echoArgumentsAreData =
      literalWords[0] === 'echo' &&
      [...expansions].every((index) =>
        simpleVariable.test(literalWords[index]!),
      );
    if (
      literalWords.includes('') ||
      (homeUnknown &&
        literalWords.some((word, index) =>
          word
            .split('')
            .some(
              (char, offset) => char === '~' && bares[index]![offset] === '1',
            ),
        )) ||
      (restrictFileEffects &&
        ((expansions.size > 0 && !echoArgumentsAreData) ||
          literalWords.some((word, index) => {
            const bare = bares[index]!;
            return (
              (word[0] === '~' &&
                bare[0] === '1' &&
                word !== '~' &&
                !word.startsWith('~/')) ||
              word
                .split('')
                .some(
                  (char, offset) =>
                    bare[offset] === '1' && '*?[]{}'.includes(char),
                )
            );
          })))
    )
      return true;
    const words = tokenizeShellWords(unprefixed);
    const firstWord = words[0];
    if (
      ['eval', 'source', '.', 'trap'].includes(firstWord ?? '') ||
      // Enabling shopt options (notably lastpipe) changes pipeline scope.
      // Queries remain ordinary commands; dynamic enabling flags are unknown.
      (firstWord === 'shopt' &&
        words
          .slice(1)
          .some((word) => /^-[^-]*s/.test(word) || word.includes('$'))) ||
      // printf -v can assign CDPATH or a nameref; its output is shell state.
      (firstWord === 'printf' && words[1]?.startsWith('-v')) ||
      // mapfile/readarray callbacks are shell code, not ordinary input data.
      getMapfileCallback(words) !== undefined ||
      ([
        'export',
        'declare',
        'typeset',
        'local',
        'readonly',
        'unset',
        'read',
        'mapfile',
        'readarray',
      ].includes(firstWord ?? '') &&
        words
          .slice(1)
          .some((word) => SHELL_EXECUTION_ENV_VARIABLE.test(word))) ||
      hasUnmodeledShellCommandString(unprefixed) ||
      ['xargs', 'parallel'].includes(firstWord?.split('/').at(-1) ?? '') ||
      // find callbacks share the tracker's recursion bound. Known operations
      // still enforce denies; an unexpanded callback must not become a grant.
      (firstWord?.split('/').at(-1) === 'find' &&
        words
          .slice(1)
          .some((word) =>
            ['-exec', '-execdir', '-ok', '-okdir'].includes(word),
          )) ||
      /^[^\s()]+\s*\(\s*\)/.test(unprefixed) ||
      /^(?:[({]|(?:if|then|elif|else|fi|while|until|for|select|case|esac|do|done|function)(?:\s|$))/.test(
        unprefixed,
      ) ||
      (unprefixed !== stripShellCommandNegation(segment).trim() &&
        (firstWord === 'cd' || firstWord === 'pushd' || firstWord === 'popd'))
    ) {
      return true;
    }
    const inner = stripShellWrapper(unprefixed);
    if (inner === unprefixed && /[<>]/.test(segment)) {
      const staticView = staticShellCommand(segment);
      if (staticView) {
        // The restrictive view can locate a payload behind redirections that
        // the raw tracker cannot unwrap. Use it only to veto that mismatch.
        const redirectFree = staticView.words
          .split(' ')
          .map((word) => {
            const decoded = word.replace(/%([0-9a-f]{4})/g, (_, unit: string) =>
              String.fromCharCode(Number.parseInt(unit, 16)),
            );
            return `'${decoded.replaceAll("'", "'\\''")}'`;
          })
          .join(' ');
        const execution = stripShellCommandPrefixes(redirectFree);
        if (
          redirectFree !== segment &&
          (execution === undefined ||
            stripShellWrapper(execution) !== execution ||
            hasUnsupportedShellSyntax(
              redirectFree,
              depth,
              restrictFileEffects,
              environment.homeUnknown,
            ))
        ) {
          return true;
        }
      }
    }
    if (
      inner !== unprefixed &&
      (depth >= MAX_SHELL_UNWRAP_DEPTH ||
        hasUnsupportedShellSyntax(
          inner,
          depth + 1,
          restrictFileEffects,
          environment.homeUnknown,
        ))
    ) {
      return true;
    }
  }
  let quote = '';
  // A bare number is an IO descriptor; an ordinary word ends at the operator.
  let token: '' | '1' | '2' | 'descriptor' | undefined = '';
  let tokenStart = 0;
  let tokenHasExpansion = false;
  let redirectTarget: 'pending' | 'word' | undefined;
  let redirectStart: number | undefined;
  let retainedFrom = 0;
  const executableParts: string[] = [];
  const finishRedirect = (end: number) => {
    if (redirectStart === undefined) return;
    executableParts.push(command.slice(retainedFrom, redirectStart));
    retainedFrom = end;
    redirectStart = undefined;
  };
  const comments = new ShellCommentContext();
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    const ansiCQuote =
      character === '$' ? /^\$(?:\\\n)*'/.exec(command.slice(index)) : null;
    const comment = comments.read(
      command,
      index,
      quote === "'" || quote === "$'",
      quote === '"',
    );
    if (comment) {
      if (redirectTarget === 'word') finishRedirect(index);
      index = comment.end;
      token = '';
      tokenStart = index + 1;
      tokenHasExpansion = false;
      if (redirectTarget === 'word') redirectTarget = undefined;
      continue;
    }
    if (redirectTarget === 'pending' && !/[ \t\n]/.test(character)) {
      if (
        /^~[^/ \t\n'"\\;&|<>(){}]+(?=\/|[ \t\n;&|<>(){}]|$)/.test(
          command.slice(index),
        )
      ) {
        return true;
      }
      redirectTarget = 'word';
    }
    if (
      redirectTarget === 'word' &&
      quote !== "'" &&
      quote !== "$'" &&
      ((character === '$' && !ansiCQuote) ||
        character === '`' ||
        (!quote && /[*?[\]{}]/.test(character)))
    ) {
      return true;
    }
    if (character === '$' && !ansiCQuote && quote !== "'" && quote !== "$'") {
      tokenHasExpansion = true;
    }
    if (character === '\\' && quote !== "'") {
      token = undefined;
      index++;
    } else if (
      quote !== "'" &&
      quote !== "$'" &&
      (character === '`' ||
        (character === '$' &&
          substitutionView[index] === '$' &&
          /^(?:\\\n)*\(/.test(command.slice(index + 1))) ||
        (character === '$' &&
          /^\$\{[A-Za-z_][A-Za-z0-9_]*@P\}/.test(command.slice(index))) ||
        (!quote &&
          (character === '<' || character === '>') &&
          command[index + 1] === '('))
    ) {
      // Keep escaped whitespace from turning a later substitution into a
      // comment in the legacy detector's raw-character boundary check.
      return true;
    } else if (quote) {
      if (character === quote || (quote === "$'" && character === "'")) {
        quote = '';
      }
    } else if (ansiCQuote) {
      quote = "$'";
      token = undefined;
      index += ansiCQuote[0].length - 1;
    } else if (character === "'" || character === '"') {
      quote = character;
      token = undefined;
    } else if (
      /[ \t\n;|()]/.test(character) ||
      (character === '&' && command[index + 1] !== '>')
    ) {
      token = '';
      tokenStart = index + 1;
      tokenHasExpansion = false;
      if (redirectTarget === 'word') {
        finishRedirect(index);
        redirectTarget = undefined;
      }
    } else if (
      character === '<' ||
      character === '>' ||
      (character === '&' && command[index + 1] === '>')
    ) {
      const supportedDescriptor =
        redirectTarget !== 'word' &&
        character === '>' &&
        (token === '1' || token === '2');
      if (
        (token !== '' &&
          token !== undefined &&
          !supportedDescriptor &&
          redirectTarget !== 'word') ||
        tokenHasExpansion ||
        /^\{[^}]+\}$/.test(command.slice(tokenStart, index)) ||
        command.startsWith('<<', index) ||
        command.startsWith('<>', index) ||
        // The operation tracker does not model every adjacent-word spelling.
        // Keep explicit file restrictions conservative until it can do so.
        (restrictFileEffects &&
          (token === undefined || redirectTarget === 'word'))
      )
        return true;
      finishRedirect(index);
      redirectStart = index - (supportedDescriptor ? 1 : 0);
      const operator = /^(?:&>>?|>>|>\||[<>]&-|>&|>|<&|<)/.exec(
        command.slice(index),
      )![0];
      index += operator.length - 1;
      token = '';
      tokenStart = index + 1;
      tokenHasExpansion = false;
      if (operator.endsWith('&-')) {
        finishRedirect(index + 1);
        redirectTarget = undefined;
      } else {
        redirectTarget = 'pending';
      }
    } else {
      token =
        token !== undefined && /[0-9]/.test(character)
          ? token === '' && (character === '1' || character === '2')
            ? character
            : 'descriptor'
          : undefined;
    }
  }
  finishRedirect(command.length);
  if (executableParts.length === 0) return false;
  executableParts.push(command.slice(retainedFrom));
  // Keep raw argument syntax: an unrelated `{}` or expansion must not hide
  // the executable behind a leading redirect from the unsupported-form veto.
  return hasUnsupportedShellSyntax(
    executableParts.join(' '),
    depth,
    restrictFileEffects,
    homeUnknown,
  );
}

function matchesCommandText(pattern: string, command: string): boolean {
  // Special case: lone `*` matches any single command
  if (pattern === '*') {
    return true;
  }

  if (!pattern.includes('*')) {
    // No wildcards: prefix matching (backward compat).
    // "git commit" matches "git commit" and "git commit -m test"
    // but NOT "gitcommit".
    return command === pattern || command.startsWith(pattern + ' ');
  }

  // Each `*` matches anything; a `*` after a space matches nothing or a space
  // followed by anything, so `ls *` matches `ls` and `ls -la` but not `lsof`.
  // The command is walked once per pattern piece, keeping the set of
  // positions the pattern so far can end at, so the time stays linear in the
  // command length whatever the number of wildcards (#19641).
  const n = command.length;
  let reachable: Uint8Array = new Uint8Array(n + 1);
  reachable[0] = 1;
  let pos = 0;
  for (;;) {
    const starIdx = pattern.indexOf('*', pos);
    const literal = pattern.substring(
      pos,
      starIdx === -1 ? undefined : starIdx,
    );
    const wordBoundary = starIdx > 0 && pattern[starIdx - 1] === ' ';
    reachable = advancePastLiteral(
      reachable,
      command,
      wordBoundary ? literal.slice(0, -1) : literal,
    );
    if (starIdx === -1) return reachable[n] === 1;
    let from = reachable.indexOf(1);
    if (from === -1) return false;
    if (wordBoundary) {
      while (from < n && !(reachable[from] === 1 && command[from] === ' ')) {
        from++;
      }
      from++;
    }
    reachable.fill(1, from);
    pos = starIdx + 1;
  }
}

/** Positions reachable after `literal`, given those reachable before it. */
function advancePastLiteral(
  reachable: Uint8Array,
  command: string,
  literal: string,
): Uint8Array {
  if (literal === '') return reachable;
  const next = new Uint8Array(reachable.length);
  for (let p = 0; p + literal.length <= command.length; p++) {
    if (reachable[p] === 1 && command.startsWith(literal, p)) {
      next[p + literal.length] = 1;
    }
  }
  return next;
}

/** Normalize only unquoted operator padding, retaining glob word boundaries. */
function normalizeRedirectSpacing(command: string, pattern = false): string {
  let result = '';
  let quote = '';
  let escaped = false;
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    if (escaped) {
      result += character;
      escaped = false;
    } else if (character === '\\' && quote !== "'") {
      result += character;
      escaped = true;
    } else if (quote) {
      result += character;
      if (character === quote) quote = '';
    } else if (character === "'" || character === '"') {
      result += character;
      quote = character;
    } else if ('<>&|'.includes(character)) {
      let end = index + 1;
      while (end < command.length && '<>&|'.includes(command[end]!)) end++;
      // An adjacent numeric descriptor is not a command argument. Keep it
      // distinct from the spaced numeric word in `git 2 > file`.
      const descriptor =
        index > 0 &&
        !/[ \t]/.test(command[index - 1]!) &&
        /(?:^|[ \t])\d+$/.test(result);
      result = result.replace(/[ \t]+$/, '');
      if (result && !descriptor) result += ' ';
      result += command.slice(index, end);
      const adjacentStar = pattern && command[end] === '*';
      while (command[end] === ' ' || command[end] === '\t') end++;
      if (end < command.length && !adjacentStar) result += ' ';
      index = end - 1;
    } else {
      result += character;
    }
  }
  return result;
}

/** Compare command words and required file effects, only for deny/ask rules. */
function matchesStaticShellCommand(
  pattern: string,
  command: string,
  cwd?: string,
): boolean {
  const expected = staticShellCommand(pattern, true, cwd);
  const actual = staticShellCommand(command, false, cwd);
  if (
    !expected ||
    !actual ||
    !matchesCommandText(
      expected.words,
      // Empty argument words cannot erase a restrictive command pattern.
      // Keep an empty first word: it must never promote argv[1] to executable.
      actual.words
        .split(' ')
        .filter((word, index) => index === 0 || word !== '')
        .join(' '),
    )
  ) {
    return false;
  }
  return expected.redirects.every((redirect) =>
    actual.redirects.some(
      (candidate) =>
        (candidate.kind === redirect.kind || candidate.kind === 'readwrite') &&
        matchesCommandText(redirect.target, candidate.target),
    ),
  );
}

/** Preserve inner restrictions when Monitor must retain the outer wrapper. */
function matchesRestrictiveShellPayload(
  pattern: string,
  command: string,
  depth = 0,
): boolean {
  if (depth >= MAX_SHELL_UNWRAP_DEPTH) return false;
  const inner = stripShellWrapper(command);
  if (inner === command || inner === command.trim()) return false;
  const literal = stripShellWrapper(command, true) === inner;
  // Keep the old textual restriction view of an expanded payload, but never
  // descend into it as a known program. Positional arguments are not payloads.
  return splitCompoundCommand(inner, literal).some(
    (segment) =>
      matchesCommandPattern(pattern, segment) ||
      matchesCommandText(pattern, trimCommandPadding(segment)) ||
      matchesCommandText(
        normalizeRedirectSpacing(pattern, true),
        normalizeRedirectSpacing(segment),
      ) ||
      // Startup files and earlier segments can change cwd. Compare explicit
      // paths without resolving a relative target against the invocation cwd.
      matchesStaticShellCommand(pattern, segment) ||
      (literal && matchesRestrictiveShellPayload(pattern, segment, depth + 1)),
  );
}

/**
 * Match a glob pattern against a value using linear-time greedy matching.
 * `*` matches any substring (including empty). Case-insensitive to match
 * the convention used by matchesDomainPattern. No regex involved — avoids
 * ReDoS risk from catastrophic backtracking on multi-wildcard patterns.
 */
function matchesParamValuePattern(pattern: string, value: string): boolean {
  const normalizedPattern = pattern.toLowerCase();
  const normalizedValue = value.toLowerCase();

  if (normalizedPattern === '*') {
    return true;
  }
  if (!normalizedPattern.includes('*')) {
    return normalizedValue === normalizedPattern;
  }

  const segments = normalizedPattern.split('*');
  let pos = 0;

  // First segment must match at the start
  if (segments[0]!.length > 0) {
    if (!normalizedValue.startsWith(segments[0]!)) {
      return false;
    }
    pos = segments[0]!.length;
  }

  // Middle segments: find next occurrence greedily
  for (let i = 1; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (seg.length === 0) continue;
    const idx = normalizedValue.indexOf(seg, pos);
    if (idx === -1) {
      return false;
    }
    pos = idx + seg.length;
  }

  // Last segment must match at the end
  const last = segments[segments.length - 1]!;
  if (last.length > 0) {
    if (normalizedValue.length - pos < last.length) {
      return false;
    }
    return normalizedValue.endsWith(last);
  }

  return true;
}

/**
 * Evaluate all param matchers against the given toolParams.
 * Returns true if all matchers pass, false otherwise.
 * Shared between MCP and standard matching branches.
 */
function evaluateParamMatchers(
  matchers: Array<{ key: string; valuePattern: string }>,
  toolParams: Record<string, unknown> | undefined,
  ruleRaw: string,
): boolean {
  if (!toolParams) {
    debugLogger.debug(`Param matcher rule "${ruleRaw}" skipped: no toolParams`);
    return false;
  }
  for (const matcher of matchers) {
    if (!Object.hasOwn(toolParams, matcher.key)) {
      debugLogger.debug(
        `Param matcher failed: rule="${ruleRaw}" key=${matcher.key} expected="${matcher.valuePattern}" actual=missing`,
      );
      return false;
    }
    const actualValue = toolParams[matcher.key];
    if (actualValue === undefined || actualValue === null) {
      debugLogger.debug(
        `Param matcher failed: rule="${ruleRaw}" key=${matcher.key} expected="${matcher.valuePattern}" actual=null/undefined`,
      );
      return false;
    }
    if (typeof actualValue !== 'string' && typeof actualValue !== 'number') {
      debugLogger.debug(
        `Param matcher skipped: rule="${ruleRaw}" key=${matcher.key} value is ${typeof actualValue}`,
      );
      return false;
    }
    const actualStr = String(actualValue);
    if (!matchesParamValuePattern(matcher.valuePattern, actualStr)) {
      debugLogger.debug(
        `Param matcher failed: rule="${ruleRaw}" key=${matcher.key} expected="${matcher.valuePattern}" actual="${actualStr}"`,
      );
      return false;
    }
  }
  return true;
}

const ENV_ASSIGNMENT_REGEX = /^[A-Za-z_][A-Za-z0-9_]*=/;

function stripLeadingVariableAssignments(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) {
    return trimmed;
  }

  try {
    const tokens: string[] = [];

    for (const token of parse(trimmed)) {
      if (typeof token === 'string') {
        tokens.push(token);
      } else if (
        token &&
        typeof token === 'object' &&
        'op' in token &&
        typeof token.op === 'string'
      ) {
        tokens.push(token.op);
      }
    }

    let firstCommandToken = 0;
    while (
      firstCommandToken < tokens.length &&
      ENV_ASSIGNMENT_REGEX.test(tokens[firstCommandToken]!)
    ) {
      firstCommandToken++;
    }

    return tokens.slice(firstCommandToken).join(' ');
  } catch {
    return trimmed;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// File path matching (gitignore-style)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve a path pattern from a permission rule specifier to an absolute
 * glob pattern for matching.
 *
 * Path pattern prefixes (from Claude Code docs):
 *
 * | Prefix    | Meaning                           | Example                      |
 * |-----------|-----------------------------------|------------------------------|
 * | `//path`  | Absolute from filesystem root      | `//Users/alice/secrets/**`   |
 * | `~/path`  | Relative to home directory         | `~/Documents/*.pdf`          |
 * | `/path`   | Relative to project root           | `/src/**\/*.ts`               |
 * | `./path`  | Relative to current working dir    | `./secrets/**`               |
 * | `path`    | Relative to current working dir    | `*.env`                      |
 *
 * WARNING: `/Users/alice/file` is NOT an absolute path — it's relative to
 * the project root. Use `//Users/alice/file` for absolute paths.
 *
 * On Windows an absolute path keeps its drive letter: `D:/dir/**`,
 * `D:\dir/**` and `//D:/dir/**` all resolve to `D:/dir/**`.
 */
export function resolvePathPattern(
  specifier: string,
  projectRoot: string,
  cwd: string,
): string {
  if (specifier.startsWith('//')) {
    // Absolute path from filesystem root: `//path` → `/path`
    // `//D:/dir/**` → `D:/dir/**`, not `/D:/dir/**` (#17802).
    return dropSlashBeforeDriveLetter(toPosixPath(specifier.substring(1)));
  }

  if (specifier.startsWith('~/')) {
    // Relative to home directory
    // Normalize homedir to forward slashes for cross-platform picomatch compatibility
    return toPosixPath(path.join(os.homedir(), specifier.substring(2)));
  }

  if (specifier.startsWith('/')) {
    // Relative to project root (NOT absolute!)
    return toPosixPath(path.join(projectRoot, specifier.substring(1)));
  }

  if (specifier.startsWith('./')) {
    // Relative to current working directory
    return toPosixPath(path.join(cwd, specifier.substring(2)));
  }

  // Already rooted: joining it onto cwd would yield `<cwd>/D:/dir/**`, which
  // matches no file (#17802).
  if (isWindowsAbsolutePath(specifier)) {
    return toPosixPath(specifier);
  }

  // No prefix: relative to current working directory
  return toPosixPath(path.join(cwd, specifier));
}

/**
 * Placeholder for the characters JavaScript's `.` does not match, substituted
 * before a string reaches picomatch. See {@link neutralizeLineTerminators}.
 */
const LINE_TERMINATOR_PLACEHOLDER = '\u0001';

/**
 * Substitute the four JS line terminators — `\r`, `\n`, `\u2028` and `\u2029` —
 * with a length-preserving placeholder before handing a string to picomatch.
 *
 * picomatch compiles `**` to a `.`-based body, so without this a path ending in
 * a line terminator misses every `**` pattern: `/project/out\r` does not match
 * `/project/**`. Bash keeps a lone CR as an ordinary word character, so a
 * redirection target can legitimately end in one (`printf 'echo x >out\r' >
 * s.sh && bash s.sh` creates a file named `out\r`), and the miss silently
 * turned a `deny` into an `allow` (#11865).
 *
 * It is applied to the pattern and to the candidate alike, so the matcher stays
 * symmetric: `matchesPathPattern` has exactly one non-test caller,
 * `matchesRule`, which the permission manager consults for deny, ask and allow
 * rules alike, and a one-sided substitution would turn every allow rule into a
 * grant for line-terminator-bearing paths. The placeholder is not `/`, so `*`
 * still cannot cross a directory boundary.
 */
function neutralizeLineTerminators(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]/g, LINE_TERMINATOR_PLACEHOLDER);
}

/**
 * Match a file path against a gitignore-style path pattern.
 *
 * Uses picomatch for the actual glob matching, following gitignore semantics:
 *   - `*` matches files in a single directory (does not cross `/`)
 *   - `**` matches recursively across directories
 * When `matchMode` is `'canonical'`, both the lexical absolute path and its
 * canonical filesystem destination are considered. For new files, the closest
 * existing ancestor is canonicalized.
 *
 * @param specifier - The raw specifier from the rule (e.g. "./secrets/**")
 * @param filePath - The absolute path of the file being accessed
 * @param projectRoot - The project root directory (absolute)
 * @param cwd - The current working directory (absolute)
 * @param matchMode - Whether to also match the canonical filesystem destination
 * @returns True if the file path matches the pattern
 */
export function matchesPathPattern(
  specifier: string,
  filePath: string,
  projectRoot: string,
  cwd: string,
  matchMode: 'lexical' | 'canonical' = 'lexical',
): boolean {
  const resolvedPattern = resolvePathPattern(specifier, projectRoot, cwd);
  // Old auto-generated root grants have a doubled separator before **.
  // Ignore only these allow patterns. Deny and ask use canonical matching.
  if (
    matchMode === 'lexical' &&
    (resolvedPattern === '//**' || /^[a-z]:\/\/\*\*$/i.test(resolvedPattern))
  ) {
    return false;
  }
  const patterns =
    matchMode === 'canonical'
      ? getCanonicalPatternCandidates(resolvedPattern)
      : [resolvedPattern];
  const matchers = patterns.map((pattern) =>
    picomatch(neutralizeLineTerminators(pattern), {
      dot: true,
      nocase: false,
    }),
  );
  const paths =
    matchMode === 'canonical'
      ? getCanonicalPathMatchCandidates(filePath, cwd)
      : [toPosixPath(filePath)];

  return paths.some((candidate) =>
    matchers.some((isMatch) => isMatch(neutralizeLineTerminators(candidate))),
  );
}

function getCanonicalPatternCandidates(resolvedPattern: string): string[] {
  const candidates = new Set([resolvedPattern]);
  const { base } = picomatch.scan(resolvedPattern);
  const canonicalBase = realpathNearestExisting(base);
  if (canonicalBase !== undefined) {
    candidates.add(
      `${toPosixPath(canonicalBase)}${resolvedPattern.slice(base.length)}`,
    );
  }
  return [...candidates];
}

function getCanonicalPathMatchCandidates(
  filePath: string,
  cwd: string,
): string[] {
  const candidates = new Set([toPosixPath(filePath)]);
  const absolutePath = resolveWithoutNormalizing(cwd, filePath);
  const canonicalPath = realpathNearestExisting(absolutePath);
  if (canonicalPath !== undefined) {
    candidates.add(toPosixPath(canonicalPath));
  }
  return [...candidates];
}

function resolveWithoutNormalizing(base: string, filePath: string): string {
  // Preserve `..` until realpathNearestExisting resolves symlinks on disk.
  return path.isAbsolute(filePath)
    ? filePath
    : `${base}${/[\\/]$/.test(base) ? '' : path.sep}${filePath}`;
}

function realpathNearestExisting(filePath: string): string | undefined {
  let current = filePath;
  const missingSegments: string[] = [];
  let symlinkHops = 0;
  const maxSymlinkHops = 40;

  while (true) {
    try {
      // Joining deliberately normalizes traversal in the unresolved suffix.
      return path.join(fs.realpathSync.native(current), ...missingSegments);
    } catch (error: unknown) {
      if (
        !isNodeError(error) ||
        (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')
      ) {
        return undefined;
      }
    }

    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        if (symlinkHops++ >= maxSymlinkHops) {
          return undefined;
        }
        const target = fs.readlinkSync(current);
        const parent = fs.realpathSync.native(path.dirname(current));
        current = resolveWithoutNormalizing(parent, target);
        continue;
      }
    } catch (error: unknown) {
      if (
        !isNodeError(error) ||
        (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')
      ) {
        return undefined;
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    missingSegments.unshift(path.basename(current));
    current = parent;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Domain matching (for WebFetch)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Normalize a DNS hostname for permission matching by lowercasing and
 * stripping a trailing DNS root dot (e.g. "Example.COM." → "example.com").
 */
export function normalizeDomainHostname(hostname: string): string {
  const normalized = hostname.trim().toLowerCase();
  return normalized.endsWith('.') ? normalized.slice(0, -1) : normalized;
}

/**
 * Match a domain against a WebFetch domain specifier.
 *
 * Specifier format: `domain:example.com`
 * Matches the exact domain or any subdomain.
 *
 * Examples:
 *   matchesDomainPattern("domain:example.com", "example.com")      → true
 *   matchesDomainPattern("domain:example.com", "sub.example.com")  → true
 *   matchesDomainPattern("domain:example.com", "notexample.com")   → false
 */
export function matchesDomainPattern(
  specifier: string,
  domain: string,
): boolean {
  // Strip the "domain:" prefix if present
  const pattern = specifier.startsWith('domain:')
    ? specifier.substring(7).trim()
    : specifier.trim();

  const normalizedDomain = normalizeDomainHostname(domain);
  const normalizedPattern = normalizeDomainHostname(pattern);

  if (!normalizedPattern || !normalizedDomain) {
    return false;
  }

  // Exact match
  if (normalizedDomain === normalizedPattern) {
    return true;
  }

  // Subdomain match: "sub.example.com" matches "example.com"
  if (normalizedDomain.endsWith('.' + normalizedPattern)) {
    return true;
  }

  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP tool wildcard matching
// ─────────────────────────────────────────────────────────────────────────────

/** Preserve producer boundaries that flattened underscore spellings lose. */
export interface McpToolIdentity {
  serverName: string;
  serverToolName: string;
}

/** Raw, provider-safe and legacy character spellings of a producer segment. */
function mcpSegmentSpellings(serverName: string): string[] {
  return [
    serverName,
    serverName.replace(/[^A-Za-z0-9_-]/g, '_'),
    serverName.replace(/[^A-Za-z0-9_.-]/g, '_'),
  ];
}

/**
 * Match an MCP tool name against a pattern that may contain wildcards.
 *
 * Per Claude Code docs:
 *   "mcp__puppeteer" matches any tool provided by the puppeteer server
 *   "mcp__puppeteer__*" wildcard syntax, also matches all tools from the server
 *   "mcp__puppeteer__puppeteer_navigate" matches only that exact tool
 *
 * Compare registered/raw spellings literally; do not normalize the rule.
 * Published legacy spellings preserve saved restrictions. Grants also require
 * the live registry ambiguity guard; producer identity pins server boundaries.
 */
export function matchesMcpPattern(
  pattern: string,
  toolName: string,
  rawToolName?: string,
  toolAliases?: readonly string[],
  mcpIdentity?: McpToolIdentity,
): boolean {
  if (pattern === toolName) {
    return true;
  }

  // Raw exact identities retain pre-normalization rules.
  if (
    !pattern.endsWith('*') &&
    pattern.split('__').length >= 3 &&
    rawToolName !== undefined &&
    pattern === rawToolName
  ) {
    return true;
  }

  // Keep raw and published legacy spellings for saved-rule compatibility.
  const spellings =
    rawToolName === undefined || rawToolName === toolName
      ? [toolName]
      : [toolName, rawToolName];
  const legacySpelling = resolveLegacyMcpSpelling(rawToolName, toolAliases);
  if (legacySpelling !== undefined && !spellings.includes(legacySpelling)) {
    spellings.push(legacySpelling);
  }
  // The untruncated legacy rendering already contains the faithful head of
  // a truncated alias, without treating its injected `___` as a separator.
  const prefixSpellings =
    legacySpelling === undefined || rawToolName === undefined
      ? spellings
      : [toolName, rawToolName, rawToolName.replace(/[^A-Za-z0-9_.-]/g, '_')];
  const matchesPrefixLiterally = (prefix: string): boolean =>
    prefixSpellings.some((spelling) => spelling.startsWith(prefix));

  // Wildcard: patterns ending with "*" match by prefix.
  // e.g. "mcp__server__*" matches all tools from that server,
  //      "mcp__chrome__use_*" matches all "use_*" tools from chrome.
  if (pattern.endsWith('*')) {
    const prefix = pattern.slice(0, -1);
    // An empty prefix must not turn a bare `*` into an MCP grant.
    if (prefix === '') {
      return false;
    }
    if (mcpIdentity !== undefined) {
      // Leading tool underscores can imitate a sibling server separator.
      // Read boundaries from the producer rather than splitting the tool name.
      const serverSpellings = mcpSegmentSpellings(mcpIdentity.serverName);
      const boundary = serverSpellings
        .map((spelling) => `mcp__${spelling}__`)
        .find((serverPrefix) => prefix.startsWith(serverPrefix));
      if (boundary === undefined) {
        // Coarse prefixes may stop inside this key; an overrun names a sibling.
        const namesThisKey = serverSpellings.some((spelling) =>
          `mcp__${spelling}`.startsWith(prefix),
        );
        return namesThisKey ? matchesPrefixLiterally(prefix) : false;
      }
      const toolPrefix = prefix.slice(boundary.length);
      // Use the registered server boundary to retain hash/truncation suffixes.
      const registeredBoundary = `mcp__${mcpIdentity.serverName.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
      const registeredToolSegment = toolName.startsWith(registeredBoundary)
        ? toolName.slice(registeredBoundary.length)
        : toolName.startsWith(boundary)
          ? toolName.slice(boundary.length)
          : undefined;
      return (
        toolPrefix === '' ||
        (registeredToolSegment !== undefined &&
          registeredToolSegment.startsWith(toolPrefix)) ||
        mcpSegmentSpellings(mcpIdentity.serverToolName).some((spelling) =>
          spelling.startsWith(toolPrefix),
        )
      );
    }
    return matchesPrefixLiterally(prefix);
  }

  // Server-level match: "mcp__puppeteer" matches "mcp__puppeteer__anything"
  if (mcpIdentity !== undefined) {
    return mcpSegmentSpellings(mcpIdentity.serverName).some(
      (server) => pattern === `mcp__${server}`,
    );
  }
  // Without producer identity, only MCP names may use the split fallback.
  const patternParts = pattern.split('__');
  if (patternParts.length === 2 && patternParts[0] === 'mcp') {
    return spellings.some((spelling) => {
      const spellingParts = spelling.split('__');
      return (
        spellingParts.length >= 3 &&
        spellingParts[0] === 'mcp' &&
        spellingParts[1] === patternParts[1]
      );
    });
  }

  return false;
}

/** A lossy spelling may restrict every claimant, but must not grant to them. */
export function hasAmbiguousMcpGrant(
  pattern: string,
  identity: McpToolIdentity,
  registeredIdentities: readonly McpToolIdentity[],
): boolean {
  const rawName = `mcp__${identity.serverName}__${identity.serverToolName}`;
  const registeredName = normalizeMcpToolName(rawName);
  const others = registeredIdentities.filter(
    (other) =>
      other.serverName !== identity.serverName ||
      other.serverToolName !== identity.serverToolName,
  );
  const spellings = (other: McpToolIdentity): string[] => {
    const raw = `mcp__${other.serverName}__${other.serverToolName}`;
    return [raw, normalizeMcpToolName(raw), generateLegacyMcpToolName(raw)];
  };
  // Exact registered and raw names retain their own authority.
  if (pattern === registeredName) {
    return others.some((other) => spellings(other)[1] === pattern);
  }
  if (pattern === rawName) return false;
  if (pattern === `mcp__${identity.serverName}`) {
    return others.some((other) => spellings(other).includes(pattern));
  }
  if (!pattern.endsWith('*')) {
    return others.some(
      (other) =>
        spellings(other).includes(pattern) ||
        (other.serverName !== identity.serverName &&
          mcpSegmentSpellings(other.serverName).some(
            (server) => pattern === `mcp__${server}`,
          )),
    );
  }

  const prefix = pattern.slice(0, -1);
  const claims = registeredIdentities.flatMap((other) =>
    mcpSegmentSpellings(other.serverName)
      .map((server) => `mcp__${server}__`)
      .filter((boundary) => prefix.startsWith(boundary))
      .map((boundary) => ({ serverName: other.serverName, boundary })),
  );
  const wholeServer = registeredIdentities.find(
    (other) => prefix === `mcp__${other.serverName}__`,
  );
  if (wholeServer !== undefined) {
    return wholeServer.serverName !== identity.serverName;
  }
  // Offsets within one underscore run share a separator; distinct runs
  // leave the rule ambiguous between a server key and a tool-name prefix.
  if (
    new Set(claims.map(({ boundary }) => boundary.replace(/_+$/, ''))).size > 1
  ) {
    return true;
  }
  const rawOwner = claims.find(
    ({ serverName }) => serverName === prefix.split('__')[1],
  );
  if (
    rawOwner !== undefined
      ? rawOwner.serverName !== identity.serverName
      : claims.some(({ serverName }) => serverName !== identity.serverName)
  ) {
    return true;
  }
  // Deliberate coarse raw prefixes remain broad. A cut or lossy head must
  // instead have a unique live claimant, including App-only registrations.
  if (rawName.startsWith(prefix)) return false;
  const ownSpellings = spellings(identity);
  return others.some((other) =>
    spellings(other).some(
      (spelling) =>
        spelling.startsWith(prefix) &&
        (other.serverName !== identity.serverName ||
          claims.length === 0 ||
          ownSpellings.includes(spelling)),
    ),
  );
}

/**
 * Raw aliases must normalize to the registered name. A truncated or foreign
 * legacy spelling cannot supply the producer identity.
 */
function resolveRawMcpIdentity(
  canonicalCtxToolName: string,
  toolAliases: readonly string[] | undefined,
): string | undefined {
  return toolAliases?.find(
    (alias) => normalizeMcpToolName(alias) === canonicalCtxToolName,
  );
}

/**
 * Read only the producer's published legacy spelling: a flattened reduction
 * cannot establish its own server boundary. Grants also need the registry guard.
 */
function resolveLegacyMcpSpelling(
  rawToolName: string | undefined,
  toolAliases: readonly string[] | undefined,
): string | undefined {
  if (rawToolName === undefined || !rawToolName.startsWith('mcp__')) {
    return undefined;
  }
  const legacy = generateLegacyMcpToolName(rawToolName);
  if (legacy === rawToolName) {
    return undefined;
  }
  return toolAliases?.includes(legacy) ? legacy : undefined;
}

/** Match published spellings; restrictive-only fallback stays at the caller. */
function matchesMcpName(
  pattern: string,
  toolName: string,
  toolAliases: readonly string[] | undefined,
  identity: McpToolIdentity | undefined,
): boolean {
  const rawName = resolveRawMcpIdentity(toolName, toolAliases);
  return (
    matchesMcpPattern(pattern, toolName, rawName, toolAliases, identity) ||
    (!pattern.endsWith('*') &&
      pattern.split('__').length >= 3 &&
      pattern === resolveLegacyMcpSpelling(rawName, toolAliases))
  );
}

// Producer-owned legacy spellings and registered cuts retain restrictions.
// This fallback belongs only to deny/ask/blocklist matching, never grants.
function matchesRestrictiveMcpName(
  pattern: string,
  toolName: string,
  identity: McpToolIdentity | undefined,
): boolean {
  if (identity === undefined) return false;
  const rawName = `mcp__${identity.serverName}__${identity.serverToolName}`;
  if (
    matchesMcpName(
      pattern,
      toolName,
      [rawName, generateLegacyMcpToolName(rawName)],
      identity,
    )
  ) {
    return true;
  }
  if (!pattern.startsWith('mcp__') || !pattern.endsWith('*')) return false;
  const prefix = pattern.slice(0, -1);
  const registeredServerPrefix = `mcp__${identity.serverName.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
  return (
    (toolName.startsWith(prefix) &&
      (!toolName.startsWith(registeredServerPrefix) ||
        prefix.startsWith(registeredServerPrefix))) ||
    // A prefix that stops at or inside this key's own separator names the
    // key in that spelling, whatever the tool segment starts with.
    mcpSegmentSpellings(identity.serverName).some((server) =>
      `mcp__${server}__`.startsWith(prefix),
    )
  );
}

/**
 * Whether a deny entry covers a tool name, as a subagent's tool filter judges
 * it: an MCP tool matches server-level, wildcard and exact MCP patterns (see
 * {@link matchesMcpPattern}); every other tool matches only its exact name.
 * One predicate for every place that applies a deny list to a tool pool, so the
 * declaration filter and the callers that predict it cannot disagree.
 *
 * `toolAliases` is the tool's own advertised `permissionAliases`; deny lists
 * are fail-open on a lost match, so every enforcement gate resolves them from
 * the registry rather than matching on the registered name alone. The one
 * caller that cannot is `narrowAgentTools`: it is synchronous and receives
 * only already-resolved name lists, so a legacy-spelled entry it cannot match
 * loses the up-front "every requested tool is denied" message, not
 * enforcement — the declaration filter, the invocation re-check and the
 * scheduler's enablement gate all thread the channel.
 */
export function matchesToolPattern(
  pattern: string,
  toolName: string,
  toolAliases?: readonly string[],
  mcpIdentity?: McpToolIdentity,
): boolean {
  if (!toolName.startsWith('mcp__')) {
    return pattern === toolName;
  }
  return (
    matchesMcpName(pattern, toolName, toolAliases, mcpIdentity) ||
    matchesRestrictiveMcpName(pattern, toolName, mcpIdentity)
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Unified rule matching
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Options for path-based matching, providing the directory context needed
 * to resolve relative path patterns.
 */
export interface PathMatchContext {
  /** The project root directory (absolute path). */
  projectRoot: string;
  /** The current working directory (absolute path). */
  cwd: string;
}

/**
 * Check whether a parsed PermissionRule matches a given context.
 *
 * Matching logic depends on the tool and specifier type:
 *
 * 1. **Tool name matching**:
 *    - "Read" rules also match grep_search, glob, list_directory (meta-category).
 *    - "Edit" rules also match write_file (meta-category).
 *    - MCP tools support wildcard patterns (e.g. "mcp__server__*").
 *
 * 2. **No specifier**: matches any invocation of the tool.
 *
 * 3. **With specifier** (depends on specifierKind):
 *    - `command`: Shell glob matching with word boundary & operator awareness
 *    - `path`: Gitignore-style file path matching (*, **)
 *    - `domain`: Domain matching for WebFetch
 *    - `literal`: Exact string match (case-insensitive for Agent subagent names)
 *
 * @param rule - The parsed permission rule
 * @param toolName - The canonical tool name being checked
 * @param command - Shell command (for Bash rules)
 * @param filePath - Absolute file path (for Read/Edit rules)
 * @param domain - Domain (for WebFetch rules)
 * @param pathContext - Project root and cwd for resolving relative path patterns
 * @param pathMatchMode - Whether path rules also match canonical destinations
 */
export function matchesRule(
  rule: PermissionRule,
  toolName: string,
  command?: string,
  filePath?: string,
  domain?: string,
  pathContext?: PathMatchContext,
  specifier?: string,
  toolParams?: Record<string, unknown>,
  toolAliases?: readonly string[],
  pathMatchMode: 'lexical' | 'canonical' = 'lexical',
  mcpIdentity?: McpToolIdentity,
  restrictive = false,
): boolean {
  const canonicalCtxToolName = resolveToolName(toolName);

  // ── Invalid (malformed) rules never match anything ──────────────────
  if (rule.invalid) {
    return false;
  }

  // ── MCP tool matching ────────────────────────────────────────────────
  if (
    rule.toolName.startsWith('mcp__') ||
    canonicalCtxToolName.startsWith('mcp__')
  ) {
    const matchedMcpName =
      restrictive && canonicalCtxToolName.startsWith('mcp__')
        ? matchesToolPattern(
            rule.toolName,
            canonicalCtxToolName,
            toolAliases,
            mcpIdentity,
          )
        : matchesMcpName(
            rule.toolName,
            canonicalCtxToolName,
            toolAliases,
            mcpIdentity,
          );
    if (!matchedMcpName) {
      return false;
    }

    // MCP rules should not carry an unexpected specifier — the tool name
    // already encodes server + tool identity. If a specifier was somehow
    // parsed (e.g. user wrote `mcp__srv__tool(XXX)`), reject the match
    // rather than silently ignoring the constraint.
    if (rule.specifier) {
      debugLogger.debug(
        `MCP rule "${rule.raw}" has specifier "${rule.specifier}" — MCP tool names already encode server identity; specifier not supported`,
      );
      return false;
    }

    // MCP tools matched by name; now check param matchers if present
    if (rule.toolParamMatchers?.length) {
      if (
        !evaluateParamMatchers(rule.toolParamMatchers, toolParams, rule.raw)
      ) {
        return false;
      }
    }
    return true;
  }

  // ── Standard tool name matching (with meta-category support) ─────────
  if (!toolMatchesRuleToolName(rule.toolName, canonicalCtxToolName)) {
    return false;
  }

  // Prefix/glob rules can also match additional redirect arguments. Such
  // writes must not inherit approval when virtual file checks cannot see them.
  if (
    !restrictive &&
    SHELL_TOOL_NAMES.has(canonicalCtxToolName) &&
    command !== undefined &&
    getShellConfiguration().shell === 'bash' &&
    hasUnsupportedShellSyntax(command) &&
    // Honor an exact grant for a literal command cd, never a prefix or glob.
    // Subsequent reads still need their own directory-aware checks.
    !(
      rule.specifier === command &&
      /^command[ \t]+cd[ \t]+(?:(?:-[LP]|--)[ \t]+)?[\w./-]+(?:[ \t]+<[ \t]+\/dev\/null)?$/.test(
        command,
      )
    )
  ) {
    return false;
  }

  // ── No specifier and no param matchers → match any invocation ────────
  if (!rule.specifier && !rule.toolParamMatchers?.length) {
    return true;
  }

  // ── Specifier matching (kind-dependent) ──────────────────────────────
  const kind = rule.specifierKind ?? getSpecifierKind(rule.toolName);

  let specifierMatched = true;

  if (rule.specifier) {
    switch (kind) {
      case 'command': {
        if (command === undefined) {
          return false;
        }
        specifierMatched =
          matchesCommandPattern(rule.specifier, command) ||
          // Restrictive rules must also recognize the original redirect
          // spelling. Do not add raw glob matching to allow rules: a quoted
          // wildcard redirect target could otherwise cover a substitution.
          (restrictive &&
            (matchesCommandText(rule.specifier, command) ||
              matchesCommandText(rule.specifier, trimCommandPadding(command))));
        if (
          !specifierMatched &&
          restrictive &&
          getShellConfiguration().shell === 'bash'
        ) {
          specifierMatched = matchesCommandText(
            normalizeRedirectSpacing(rule.specifier, true),
            normalizeRedirectSpacing(trimCommandPadding(command)),
          );
          specifierMatched ||= matchesStaticShellCommand(
            rule.specifier,
            command,
            pathContext?.cwd,
          );
          specifierMatched ||=
            SHELL_TOOL_NAMES.has(canonicalCtxToolName) &&
            matchesRestrictiveShellPayload(rule.specifier, command);
        }
        break;
      }

      case 'path': {
        if (filePath === undefined) {
          return false;
        }
        const ctx = pathContext ?? {
          projectRoot: process.cwd(),
          cwd: process.cwd(),
        };
        specifierMatched = matchesPathPattern(
          rule.specifier,
          filePath,
          ctx.projectRoot,
          ctx.cwd,
          pathMatchMode,
        );
        break;
      }

      case 'domain': {
        if (domain === undefined) {
          return false;
        }
        specifierMatched = matchesDomainPattern(rule.specifier, domain);
        break;
      }

      case 'literal':
      default: {
        const value = command ?? specifier;
        specifierMatched =
          value !== undefined &&
          (canonicalCtxToolName === 'agent'
            ? value.toLowerCase() === rule.specifier.toLowerCase()
            : value === rule.specifier);
        break;
      }
    }
  }

  if (!specifierMatched) {
    return false;
  }

  // ── Tool param matching (key:value syntax) ───────────────────────────
  if (rule.toolParamMatchers?.length) {
    if (!evaluateParamMatchers(rule.toolParamMatchers, toolParams, rule.raw)) {
      return false;
    }
  }

  return true;
}
