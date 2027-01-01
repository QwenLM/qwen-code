import type { ACPToolCall } from '../../adapters/types.js';
import { isActiveToolStatus } from '../../adapters/toolClassification.js';
import {
  isAskUserQuestionToolName,
  isSkillToolName,
} from '../../constants/toolNames.js';

export { isActiveToolStatus, isAskUserQuestionToolName, isSkillToolName };

/**
 * Internal-tool-name → display-name lookup. This is a standalone copy of
 * core's `ToolDisplayNames` (mapped to wire names, as the CLI's shared
 * `tool-display-map.ts` does): the web-shell is a browser bundle and
 * intentionally does not depend on `@qwen-code/qwen-code-core`, so the map
 * can't be imported. Keep the canonical tool entries in sync with core's
 * `ToolDisplayNames`; the extra lowercase ACP aliases below (bash, read,
 * write, …) are web-shell-only conveniences with no core equivalent.
 */
export const TOOL_DISPLAY_NAMES: Record<string, string> = {
  exec: 'Exec',
  edit: 'Edit',
  write_file: 'WriteFile',
  read_file: 'ReadFile',
  zoom_image: 'ZoomImage',
  grep: 'Grep',
  grep_search: 'Grep',
  glob: 'Glob',
  run_shell_command: 'Shell',
  todo_write: 'TodoList',
  get_goal: 'Goal',
  get_worker_info: 'WorkerInfo',
  update_goal: 'UpdateGoal',
  propose_goal: 'ProposeGoal',
  save_memory: 'SaveMemory',
  manage_memory: 'ManageMemory',
  search_memory: 'SearchMemory',
  agent: 'Agent',
  advisor: 'Advisor',
  skill: 'Skill',
  exit_plan_mode: 'ExitPlanMode',
  web_fetch: 'WebFetch',
  webfetch: 'WebFetch',
  fetch: 'WebFetch',
  list_directory: 'ListFiles',
  lsp: 'Lsp',
  ask_user_question: 'AskUserQuestion',
  ask_user_question_async: 'AskUserQuestionAsync',
  wait_for_user_input: 'WaitForUserInput',
  cron_create: 'CronCreate',
  cron_list: 'CronList',
  cron_delete: 'CronDelete',
  autofix_pr: 'AutofixPr',
  loop_wakeup: 'LoopWakeup',
  create_sub_session: 'CreateSubSession',
  list_sub_sessions: 'ListSubSessions',
  wait_sub_sessions: 'WaitSubSessions',
  task_stop: 'TaskStop',
  list_agents: 'ListAgents',
  get_context_remaining: 'GetContextRemaining',
  send_message: 'SendMessage',
  structured_output: 'StructuredOutput',
  monitor: 'Monitor',
  notebook_edit: 'NotebookEdit',
  tool_search: 'ToolSearch',
  tool_call: 'ToolCall',
  read_mcp_resource: 'ReadMcpResource',
  mcp_events: 'McpEvents',
  subscribe_mcp_event: 'SubscribeMcpEvent',
  enter_worktree: 'EnterWorktree',
  exit_worktree: 'ExitWorktree',
  enter_plan_mode: 'EnterPlanMode',
  task_create: 'TaskCreate',
  task_update: 'TaskUpdate',
  task_list: 'TaskList',
  team_create: 'TeamCreate',
  team_delete: 'TeamDelete',
  team_plan_approval: 'TeamPlanApproval',
  request_shutdown: 'RequestShutdown',
  workflow: 'Workflow',
  artifact: 'Artifact',
  record_artifact: 'RecordArtifact',
  record_source: 'RecordSource',
  report_findings: 'ReportFindings',
  web_search: 'WebSearch',
  video_gen: 'VideoGen',
  image_gen: 'ImageGen',
  omni_downsample_image: 'DownsampleImage',
  omni_downscale_video: 'DownscaleVideo',
  omni_downsample_audio: 'DownsampleAudio',
  omni_extract_keyframes: 'ExtractKeyframes',
  omni_extract_audio: 'ExtractAudio',
  omni_clip_video: 'ClipVideo',
  omni_convert_image: 'ConvertImage',
  omni_transcribe_audio: 'TranscribeAudio',
  omni_clip_image: 'ClipImage',
  omni_clip_audio: 'ClipAudio',
  omni_caption_image: 'CaptionImage',
  omni_caption_audio: 'CaptionAudio',
  omni_ocr_image: 'OcrImage',
  omni_understand_video_segments: 'UnderstandVideoSegments',
  omni_recall_media_memory: 'RecallMediaMemory',
  display_image: 'DisplayImage',
  prune_tool_result: 'PruneToolResult',
  bash: 'Shell',
  shell: 'Shell Command',
  read: 'ReadFile',
  write: 'WriteFile',
  search: 'Grep',
};

/**
 * Escape bare C0/C1 control characters (BEL, BS, CR, DEL, ESC, the 8-bit
 * CSI, …) to inert, visible text, mirroring the CLI's
 * `sanitizeMultilineForDisplay`. React escapes HTML but not control bytes,
 * so LLM-generated tool descriptions carrying a stray `\r`/BEL/ESC would
 * otherwise garble the rendered panel. `\n`/`\t` are excluded — callers
 * collapse whitespace before rendering single-line labels.
 */
// Matches bare C0/C1 control bytes but not `\n`/`\t` (mirrors the CLI's
// MULTILINE_CONTROL_CHARS_REGEX), plus the Unicode bidi embedding/isolate
// controls (U+202A–202E, U+2066–2069) so a crafted filename can't visually
// reorder or spoof its extension (bidi/"trojan source" style attacks).
/* eslint-disable no-control-regex */
const CONTROL_CHARS_REGEX =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/* eslint-enable no-control-regex */

export function sanitizeControlChars(text: string): string {
  return text.replace(CONTROL_CHARS_REGEX, (ch) => {
    switch (ch) {
      case '\b':
        return '\\b';
      case '\f':
        return '\\f';
      case '\r':
        return '\\r';
      default:
        return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  });
}

export function formatToolDisplayName(toolName: string): string {
  if (!toolName.trim()) return 'Tool';
  const exact = TOOL_DISPLAY_NAMES[toolName];
  if (exact) return exact;
  const lower = toolName.toLowerCase();
  if (lower === 'web_fetch' || lower === 'webfetch' || lower === 'fetch') {
    return 'WebFetch';
  }
  return toolName;
}

/**
 * Locale-aware tool display name for chat-stream badges. Looks up the
 * `toolName.<wire_name>` i18n key; when the active language has no entry the
 * translator returns the key verbatim, in which case we fall back to the
 * English {@link formatToolDisplayName}. Pass the `t` from `useI18n()`.
 */
export function localizeToolDisplayName(
  toolName: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const displayName = formatToolDisplayName(toolName);
  const keys = [
    `toolName.${toolName}`,
    `toolName.${toolName.toLowerCase()}`,
    `toolName.${displayName.toLowerCase()}`,
  ];
  for (const key of keys) {
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return displayName;
}

export function isAdvisorToolName(toolName: string): boolean {
  return toolName.toLowerCase() === 'advisor';
}

export function isCompletedAskUserQuestion(tool: ACPToolCall): boolean {
  return (
    tool.status === 'completed' && isAskUserQuestionToolName(tool.toolName)
  );
}

export function getQuestionAnswerResult(tool: ACPToolCall): {
  text: string;
  answers: Array<{ question: string; answer: string }>;
} | null {
  const output = tool.rawOutput;
  if (
    !output ||
    typeof output !== 'object' ||
    !('type' in output) ||
    output.type !== 'ask_user_question_answers' ||
    !('text' in output) ||
    typeof output.text !== 'string' ||
    !('answers' in output) ||
    !Array.isArray(output.answers) ||
    !output.answers.every(
      (entry: unknown): entry is { question: string; answer: string } =>
        !!entry &&
        typeof entry === 'object' &&
        'question' in entry &&
        typeof entry.question === 'string' &&
        'answer' in entry &&
        typeof entry.answer === 'string',
    )
  ) {
    return null;
  }
  return { text: output.text, answers: output.answers };
}

export function truncateText(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max).join('') + '...';
}

/**
 * Caps text that has already been control-character escaped. Escapes can grow
 * a payload up to six characters per input character, so the cap has to be
 * applied to the escaped form; a cut that lands inside a \uXXXX escape is
 * backed off to the last complete escape so the rendered text never shows half
 * an escape.
 */
export function capEscapedText(text: string, limit: number): string {
  const escaped = sanitizeControlChars(truncateText(text, limit));
  if (escaped.length <= limit) return escaped;
  const head = escaped.slice(0, limit);
  const partial = /\\u[0-9a-f]{0,3}$|\\$|[\uD800-\uDBFF]$/.exec(head);
  return `${partial ? head.slice(0, partial.index) : head}...`;
}

/** Longest payload stretch a transcript card renders before "Show more". */
export const MAX_TOOL_PAYLOAD_LENGTH = 4000;

/** Ceiling after "Show more", matching the trajectory inspector. */
export const EXPANDED_TOOL_PAYLOAD_LENGTH = 40_000;

export function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : safeJson(value);
  return text.trim();
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return '';
  }
}

/**
 * Re-indents a canonical JSON object or array for display. The input must be
 * exactly its compact JSON form or its two-space form; anything else — plain
 * text, a primitive, a truncated document, JSON Lines, a mixed JSON/text log
 * or non-canonical JSON — is returned as recorded so the caller can fall back
 * to plain text. Formatting therefore never rewrites literals, duplicate
 * keys, key order or string escapes.
 *
 * These rules are scoped to the transcript tool card. The sibling
 * ToolCallDetail used by the turn-calls / trajectory panes still fences via a
 * bare JSON.parse, so identical bytes can render differently per surface;
 * lifting one shared Arguments/Result renderer is tracked as a follow-up
 * rather than widened into this change.
 */
export function formatJsonPayload(
  text: string,
  maxFormattedLength = EXPANDED_TOOL_PAYLOAD_LENGTH,
  maxInputLength = EXPANDED_TOOL_PAYLOAD_LENGTH,
): {
  text: string;
  json: boolean;
} {
  // Pretty-printing can expand a compact payload well past the render cap, and
  // parsing a multi-megabyte string is not worth it for output the card will
  // never show in full.
  if (text.length > maxInputLength) {
    return { text, json: false };
  }
  const trimmed = text.trim();
  if (!trimmed) return { text, json: false };

  const document = formatJsonDocument(trimmed, maxFormattedLength);
  if (document !== undefined) return { text: document, json: true };

  return { text, json: false };
}

const MAX_JSON_FORMAT_DEPTH = 32;

function formatJsonDocument(
  text: string,
  maxFormattedLength: number,
): string | undefined {
  if (!/^[[{]/.test(text)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object') return undefined;
  if (exceedsJsonDepth(value, MAX_JSON_FORMAT_DEPTH)) return undefined;

  // Compare against both canonical forms; only an exact match is safe to
  // reformat, because anything else would rewrite recorded literals or keys.
  const pretty = JSON.stringify(value, null, 2);
  if (text === pretty) return text;

  const compact = JSON.stringify(value);
  if (text !== compact || pretty.length > maxFormattedLength) return undefined;
  return pretty;
}

function exceedsJsonDepth(root: unknown, maxDepth: number): boolean {
  const stack: Array<[unknown, number]> = [[root, 1]];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    const [value, depth] = current;
    if (depth > maxDepth) return true;
    if (Array.isArray(value)) {
      for (const entry of value) stack.push([entry, depth + 1]);
    } else if (value !== null && typeof value === 'object') {
      for (const entry of Object.values(value)) {
        stack.push([entry, depth + 1]);
      }
    }
  }
  return false;
}

// The tool-header description is shown single-line (CSS-ellipsised) when the
// row is collapsed and fully wrapped when it is expanded, so we keep the whole
// string rather than hard-capping it at a line's worth of characters. A
// generous ceiling still guards against a pathological multi-megabyte command
// bloating the DOM.
const MAX_DESCRIPTION_LENGTH = 2000;

const GENERATED_UI_TOOL_NAME = 'mcp__generated-ui__generated_ui_show';

export type McpToolPhase = 'running' | 'completed' | 'failed' | 'cancelled';

export interface McpToolSummary {
  text: string;
  phase: McpToolPhase;
}

const MCP_SERVER_TITLE_PATTERN =
  /^([^()]+) \(([^()]+) MCP Server\)(?::\s*(?:\{[\s\S]*\}|\[[\s\S]*\])?)?$/;

function matchesMcpIdentity(toolName: string, match: RegExpExecArray): boolean {
  const rawName = `mcp__${match[2]}__${match[1]}`;
  return (
    toolName === rawName || toolName === normalizeToolNameForProvider(rawName)
  );
}

const BROWSER_SERVER = /^(browser|chrome-devtools)$/i;

const BROWSER_OPEN_ACTIONS = new Set([
  'new_page',
  'navigate_page',
  'open_page',
  'goto',
]);

const BROWSER_ACTION_KEYS: Record<string, string> = {
  evaluate_script: 'toolSummary.browser.script',
  execute_script: 'toolSummary.browser.script',
  run_script: 'toolSummary.browser.script',
  click: 'toolSummary.browser.click',
  click_element: 'toolSummary.browser.click',
  fill: 'toolSummary.browser.fill',
  fill_form: 'toolSummary.browser.fill',
  type_text: 'toolSummary.browser.fill',
  take_screenshot: 'toolSummary.browser.screenshot',
  screenshot: 'toolSummary.browser.screenshot',
  take_snapshot: 'toolSummary.browser.snapshot',
  snapshot: 'toolSummary.browser.snapshot',
  wait_for: 'toolSummary.browser.wait',
  close_page: 'toolSummary.browser.close',
  list_pages: 'toolSummary.browser.listPages',
  select_page: 'toolSummary.browser.selectPage',
};

export function parseMcpToolName(
  toolName: string,
): { server: string; tool: string } | null {
  if (!toolName.startsWith('mcp__')) return null;
  const rest = toolName.slice('mcp__'.length);
  const sep = rest.indexOf('__');
  if (sep <= 0) return null;
  const server = rest.slice(0, sep);
  const tool = rest.slice(sep + 2);
  if (!tool) return null;
  return { server, tool };
}

export function isBrowserMcpTool(toolName: string): boolean {
  const parsed = parseMcpToolName(toolName);
  return parsed !== null && BROWSER_SERVER.test(parsed.server);
}

export function isAutoGeneratedMcpTitle(
  toolName: string,
  title: string | undefined,
): boolean {
  if (toolName === GENERATED_UI_TOOL_NAME || !toolName.startsWith('mcp__')) {
    return false;
  }
  const trimmed = title?.trim() ?? '';
  if (!trimmed) return true;
  if (trimmed === toolName) return true;
  if (/^[[{]/.test(trimmed)) return true;
  const match = MCP_SERVER_TITLE_PATTERN.exec(trimmed);
  if (match) return matchesMcpIdentity(toolName, match);
  if (trimmed.startsWith(toolName)) {
    const suffix = trimmed.slice(toolName.length).replace(/^:\s*|\s+/, '');
    if (!suffix || /^[[{]/.test(suffix)) return true;
  }
  return false;
}

function normalizeSingleLine(text: string): string {
  const limit = 120;
  const prefix = sanitizeControlChars(text.trimStart().slice(0, limit * 4));
  return capEscapedText(prefix.replace(/\s+/g, ' ').trimEnd(), limit);
}

function extractUrlHostname(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function extractStructuredPageTitle(tool: ACPToolCall): string {
  const output = tool.rawOutput;
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    return '';
  }
  const record = output as Record<string, unknown>;
  for (const key of ['pageTitle', 'title'] as const) {
    const value = record[key];
    if (typeof value === 'string') {
      const normalized = normalizeSingleLine(value);
      if (normalized) return normalized;
    }
  }
  return '';
}

function extractServerAndToolLabel(
  tool: ACPToolCall,
  parsed: { server: string; tool: string },
): string {
  const match = MCP_SERVER_TITLE_PATTERN.exec(tool.title?.trim() ?? '');
  if (match) {
    return `${normalizeSingleLine(match[2])}.${normalizeSingleLine(match[1])}`;
  }
  return `${normalizeSingleLine(parsed.server)}.${normalizeSingleLine(parsed.tool)}`;
}

function getMcpToolPhase(tool: ACPToolCall): McpToolPhase {
  if (tool.wasCancelled === true) return 'cancelled';
  if (tool.status === 'failed') return 'failed';
  if (isActiveToolStatus(tool.status)) return 'running';
  return 'completed';
}

export function formatMcpToolSummary(
  tool: ACPToolCall,
  t: (key: string, vars?: Record<string, string | number>) => string,
): McpToolSummary | null {
  if (tool.toolName === GENERATED_UI_TOOL_NAME) return null;
  const parsed = parseMcpToolName(tool.toolName);
  if (!parsed) return null;
  const phase = getMcpToolPhase(tool);

  const { title, description } = tool.args ?? {};
  const explicit =
    (typeof title === 'string' && normalizeSingleLine(title)) ||
    (typeof description === 'string' && normalizeSingleLine(description));
  if (explicit) {
    if (phase === 'failed') {
      return {
        text: t('toolSummary.explicitFailed', { action: explicit }),
        phase,
      };
    }
    if (phase === 'cancelled') {
      return {
        text: t('toolSummary.explicitCancelled', { action: explicit }),
        phase,
      };
    }
    return { text: explicit, phase };
  }

  if (BROWSER_SERVER.test(parsed.server)) {
    const action = parsed.tool.toLowerCase();
    if (BROWSER_OPEN_ACTIONS.has(action)) {
      const target =
        extractStructuredPageTitle(tool) ||
        extractUrlHostname(getStringArg(tool.args, 'url'));
      return {
        text: t(
          `toolSummary.browser.open.${phase}`,
          target ? { target } : undefined,
        ),
        phase,
      };
    }
    const browserKey = BROWSER_ACTION_KEYS[action];
    if (Object.hasOwn(BROWSER_ACTION_KEYS, action)) {
      return { text: t(`${browserKey}.${phase}`), phase };
    }
  }

  if (!isAutoGeneratedMcpTitle(tool.toolName, tool.title)) return null;
  const label = extractServerAndToolLabel(tool, parsed);
  return { text: t(`toolSummary.mcp.${phase}`, { tool: label }), phase };
}

export function getToolDescription(
  tool: ACPToolCall,
  workspaceCwd?: string,
): string {
  if (isSkillToolName(tool.toolName)) {
    const name = tool.args?.skill;
    if (typeof name !== 'string') return '';
    const normalized = name.normalize('NFKC');
    return normalized.trim() === normalized &&
      normalized.length > 0 &&
      /^[\p{L}\p{M}\p{N}_:.+ /-]+$/u.test(normalized) &&
      !normalized.startsWith('/') &&
      !normalized.includes('..') &&
      !normalized.includes('//') &&
      !hasSensitiveSkillText(normalized)
      ? truncateText(name, 128)
      : '';
  }
  if (tool.toolName === GENERATED_UI_TOOL_NAME) {
    // The card title says what the view shows; the tool title only repeats
    // the protocol name.
    const title = getStringArg(tool.args, 'title');
    if (title) return truncateText(title, MAX_DESCRIPTION_LENGTH);
  }
  const fromTitle = getDescriptionFromTitle(tool, workspaceCwd);
  if (fromTitle) return truncateText(fromTitle, MAX_DESCRIPTION_LENGTH);
  const fromArgs = getDescriptionFromArgs(tool, workspaceCwd);
  return truncateText(fromArgs.text, MAX_DESCRIPTION_LENGTH);
}

// The producer reports whether it emitted machine text, so a decorated
// command (` [background]`, ` [timeout: …ms]`, ` [in …]`) stays isolated.
// Shell rows render the summary variant, which omits the timeout suffix.
export function isMachineToolDescription(
  tool: ACPToolCall,
  description: string,
  workspaceCwd?: string,
): boolean {
  if (!description) return false;
  if (tool.titleIsMachine !== undefined) return tool.titleIsMachine;
  const explicit = tool.args?.description;
  // ACP can use explicit prose as the title when an invocation cannot be
  // built; it is not machine text even when it matches the machine framing.
  if (
    typeof explicit === 'string' &&
    explicit.trim() &&
    getDescriptionFromTitle(tool, workspaceCwd) ===
      formatDescriptionPaths(explicit, workspaceCwd)
  ) {
    return false;
  }
  const produced = getDescriptionFromArgs(
    tool,
    workspaceCwd,
    isShellToolName(tool.toolName) ? { includeTimeout: false } : {},
  );
  if (!produced.machine || !produced.text) return false;

  // core resolves the parameter (makeRelative) and frames it per tool, so the
  // daemon title carries a prefix and a resolved path this browser's formatter
  // does not reproduce. Accept the payload under a producer framing only:
  // prose that merely ends with the same path is not machine text.
  // The producer always frames the title as `${displayName}: ${description}`.
  const comparable =
    stripToolTitlePrefix(tool.toolName, description.trim()) ?? description;
  const shown = collapseDotSegments(comparable);
  const matches = (candidate: string) => {
    const text = truncateText(candidate, MAX_DESCRIPTION_LENGTH);
    const target = collapseDotSegments(text);
    return (
      shown === target ||
      comparable === truncateText(text, 120) ||
      MACHINE_PATH_FRAMINGS.some((framing) => shown.endsWith(framing + target))
    );
  };
  if (matches(produced.text)) return true;
  // A legacy shell title carries core's decorations verbatim — the raw
  // directory, ` [background]` and ` [timeout: …ms]` — while the browser
  // rebuilds a friendly directory and drops the timeout from the summary.
  if (
    isShellToolName(tool.toolName) &&
    tool.args?.command &&
    matches(getDaemonShellDescription(tool))
  ) {
    return true;
  }
  const name = tool.toolName.toLowerCase();
  const suffix =
    name === 'read_file' || name === 'readfile' || name === 'read'
      ? readFileTitleSuffix(tool.args)
      : '';
  const decorate = (path: string) => (suffix ? `${path} ${suffix}` : path);
  const path = shortenReadFilePath(produced.text);
  if (matches(decorate(produced.text)) || matches(decorate(path))) return true;
  // core keeps an absolute path that sits outside the workspace; the browser
  // display form basenames it, so the raw argument is the comparable text.
  const rawPath = absoluteToolPath(tool.args);
  if (rawPath && matches(decorate(rawPath))) return true;
  // A Windows-relative daemon title keeps its native separators.
  if (
    String(tool.args?.file_path ?? '').includes('\\') &&
    matches(decorate(path.replaceAll('/', '\\')))
  ) {
    return true;
  }

  // Legacy search titles have no provenance flag. Recognize the daemon's
  // pattern and filter framing without reimplementing its path formatting.
  const searchTitle = getDaemonSearchDescription(tool, workspaceCwd);
  return searchTitle !== null && matches(searchTitle);
}

// core's write-file/edit framings for a resolved path. A legacy title is
// machine text only under one of these, never under arbitrary prose.
const MACHINE_PATH_FRAMINGS = ['Writing to ', 'Create ', 'No file changes to '];

// Match only a decoration supported by the original arguments or by a
// replayed file_read preview's 1-based inclusive range.
function readFileTitleSuffix(args: ACPToolCall['args']): string {
  const pages = getStringArg(args, 'pages');
  if (pages) return `(pages ${pages})`;
  const { offset, limit, range } = args ?? {};
  if (typeof offset === 'number') {
    return typeof limit === 'number'
      ? `(lines ${offset + 1}-${offset + limit})`
      : `(from line ${offset + 1})`;
  }
  if (typeof limit === 'number') return `(first ${limit} lines)`;
  if (
    Array.isArray(range) &&
    range.length === 2 &&
    range.every(Number.isInteger)
  ) {
    return `(lines ${range[0]}-${range[1]})`;
  }
  return '';
}

// Mirror core's 80-character ReadFile path budget without importing Node
// path utilities into the browser. Keep the first and as many trailing
// segments as fit, or keep exactly 38 characters from each end.
function shortenReadFilePath(path: string): string {
  if (path.length <= 80) return path;
  const first = path.indexOf('/');
  const prefix = path.slice(0, first) + '/.../';
  const last = path.indexOf(
    '/',
    Math.max(first + 1, path.length + prefix.length - 81),
  );
  return first >= 0 && last >= 0
    ? prefix + path.slice(last + 1)
    : `${path.slice(0, 38)}...${path.slice(-38)}`;
}

// core collapses dot segments before rendering a path; pathForDisplay only
// normalizes separators, so the comparison collapses them on both sides.
function collapseDotSegments(text: string): string {
  const kept: string[] = [];
  for (const segment of text.split('/')) {
    if (segment === '.') continue;
    if (segment === '..' && kept.length > 0) {
      kept.pop();
      continue;
    }
    kept.push(segment);
  }
  return kept.join('/');
}

// core interpolates the shell directory raw and keeps every decoration it
// appends; the browser's own variant displays a friendly directory and omits
// the timeout, so a legacy title needs the producer's framing to compare.
function getDaemonShellDescription(tool: ACPToolCall): string {
  const args = tool.args ?? {};
  let description = String(args.command);
  if (args.directory) description += ` [in ${String(args.directory)}]`;
  if (args.is_background) description += ' [background]';
  else if (args.timeout) description += ` [timeout: ${String(args.timeout)}ms]`;
  return description;
}

function getDaemonSearchDescription(
  tool: ACPToolCall,
  workspaceCwd?: string,
): string | null {
  const name = tool.toolName.toLowerCase();
  const grep = name === 'grep' || name === 'grep_search';
  const args = tool.args;
  if (!grep && (name !== 'glob' || !args?.path)) return null;
  const pattern = args?.pattern ?? (grep ? args?.query : undefined);
  if (typeof pattern !== 'string' || !pattern) return null;

  const title = getDescriptionFromTitle(tool, workspaceCwd);
  if (!title) return null;

  const prefix = formatDescriptionPaths(`'${pattern}'`, workspaceCwd);
  const filter =
    grep && typeof args?.glob === 'string' && args.glob
      ? ' ' + formatDescriptionPaths(`(filter: '${args.glob}')`, workspaceCwd)
      : '';
  // RipGrep can omit an unset path; the JS grep implementation uses ".".
  if (!args?.path && title === prefix + filter) return title;
  const pathPrefix = `${prefix} in `;
  if (!title.startsWith(pathPrefix) || !title.endsWith(filter)) return null;

  // core's formatDisplayPath renders the path (relative, home-elided or
  // middle-compressed) and the browser cannot reproduce it. The verbatim
  // pattern/filter and explicit-description guard identify the wire framing.
  const path = title.slice(pathPrefix.length, title.length - filter.length);
  return path ? title : null;
}

export function getToolSummaryDescription(
  tool: ACPToolCall,
  workspaceCwd?: string,
): string {
  if (isSkillToolName(tool.toolName)) {
    return [getToolDescription(tool), getToolResultSummary(tool)]
      .filter(Boolean)
      .join(' · ');
  }
  if (!isShellToolName(tool.toolName)) {
    return getToolDescription(tool, workspaceCwd);
  }

  const description = getStringArg(tool.args, 'description');
  if (description) return truncateText(description, MAX_DESCRIPTION_LENGTH);

  const fromArgs = getDescriptionFromArgs(tool, workspaceCwd, {
    includeTimeout: false,
  });
  return truncateText(fromArgs.text, MAX_DESCRIPTION_LENGTH);
}

export function getShellToolSemanticDescription(tool: ACPToolCall): string {
  if (!isShellToolName(tool.toolName)) return '';
  return getStringArg(tool.args, 'description');
}

// describeCommand has already matched a literal lowercase sleep command.
export function getWaitReason(tool: ACPToolCall): string | undefined {
  const description = getShellToolSemanticDescription(tool).replace(
    /\s+/g,
    ' ',
  );
  const command = getStringArg(tool.args, 'command').replace(/\s+/g, ' ');
  if (!command || !/[^\s\p{Default_Ignorable_Code_Point}]/u.test(description))
    return undefined;
  const core = command.split(' #', 1)[0];
  const normalizeEcho = (text: string) =>
    text.replaceAll('`', '').replace(/\s+/g, ' ').trim().toLowerCase();
  const candidate = normalizeEcho(description).replace(
    /^(?:shell(?: command| 命令)?|bash|run_shell_command|execute_command|运行命令|執行命令)(?: ?[:：] ?| )/,
    '',
  );
  if (!candidate.startsWith(core)) return description;
  let suffix = candidate.slice(core.length);
  const directory = getStringArg(tool.args, 'directory');
  const marker = ` ${normalizeEcho(`[in ${directory}]`)}`;
  if (directory && suffix.startsWith(marker)) {
    suffix = suffix.slice(marker.length);
  } else {
    suffix = suffix.replace(/^ \[in (?:[a-z]:|\.{1,2}|~)?[/\\][^\]]*\]/, '');
  }
  return /^(?: \[(?:background|timeout: \d+ms)\])?(?: #.*)?$/.test(suffix)
    ? undefined
    : description;
}

/**
 * The exec tool's JavaScript source, kept verbatim: it is the call's whole
 * payload, so newlines and indentation must survive (getStringArg would
 * collapse them into a single-line label).
 */
export function getExecSource(tool: ACPToolCall): string | undefined {
  if (tool.toolName.toLowerCase() !== 'exec') return undefined;
  const source = tool.args?.['source'];
  return typeof source === 'string' && source.length > 0 ? source : undefined;
}

export function extractText(tool: ACPToolCall): string | null {
  for (const b of tool.content ?? []) {
    if (b.type === 'content' && b.content?.text) return b.content.text;
  }
  return extractRawOutputText(tool.rawOutput);
}

export function hasRecordedOutput(tool: ACPToolCall): boolean {
  return (
    tool.rawOutput != null ||
    (tool.content?.some(
      (block) =>
        block.type === 'content' && typeof block.content?.text === 'string',
    ) ??
      false)
  );
}

export function getAdvisorDisplayText(tool: ACPToolCall): string | null {
  return extractRawOutputText(tool.rawOutput) ?? extractText(tool);
}

// Also screen short sk-/AIza values and single JWT segments before clipping.
const SKILL_CREDENTIAL =
  /(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Za-z0-9]{16}|AIza[A-Za-z0-9_-]{20,}|[A-Za-z]{2,10}_(?:live|test)_[A-Za-z0-9_]{16,}|sk-(?:proj-|ant-)[A-Za-z0-9_-]{4,}|(?<![\p{L}\p{N}])sk-[A-Za-z0-9_-]{4,}|eyJ[A-Za-z0-9_-]{10,})/iu;

const SKILL_SENSITIVE =
  /password|passwd|passphrase|passcode|secret|(?<![\p{L}\p{N}])tokens?(?!-)|bearer|credential|authorization|cookie|private[ _-]?key|api[ _-]?key|skill\.md|\bauth\s*[:=]\s*\S+|\bpass\s*[:=]\s*(?=[^\s,;]*[A-Za-z])[^\s,;]+|\bp4ssw0rd\b|\b(?:auth|authentication|authenticator)\s+codes?\b|\b(?:auth|authentication|authenticator)[ _-]?codes?\b[^.\n]*?\d{3,}\b|\b(?:one[ _-]?time|verification|confirmation|security|access)\s+(?:pass)?codes?\b|\b(?:one[ _-]?time|verification|confirmation|security|access)[ _-]?(?:pass)?codes?\b[^.\n]*?\d{3,}\b|\b(?:recovery|backup|seed|mnemonic)[ _-]?(?:codes?|phrases?|words?)\b|\b(?:recovery\s+)?seed\s*[:=]|\byour\s+code\s+(?:is\s+)?\d{3,}\b|(?:密码|口令|令牌|密钥|凭证)\s*[:=]\s*\S+|\bssn\b\s*\d{3}[\s.-]?\d{2}[\s.-]?\d{4}\b|验证码|动态码|\b\d{3}-\d{2}-\d{4}\b|\b(?:\d{4}[ .-]?){3}\d{4}\b|\b\d(?:[ \t]+\d){7,}\b|\b\d{12,}\b|[\p{C}\p{Zl}\p{Zp}]/iu;

function hasSensitiveOtp(text: string): boolean {
  if (
    /\b(?:totp|otp|2fa|mfa)\b[^.\n]{0,80}\b(?:is|are|was|were)\s+\d{3,}\b/iu.test(
      text,
    )
  ) {
    return true;
  }
  const policyBefore =
    /\b(?:policy|enrollment|release|guide|roadmap|rollout|plans?|budget|reports?|updates?|notes|strategy|schedule|checklist|review)(?:\s+notes?)?(?:\s+for)?(?:\s*(?:19|20)\d{2})?(?:\s*(?:,|and|&|[-/–—])\s*(?:19|20)\d{2})*\s*(?:,|and|&|[-/–—])?\s*$/i;
  const policyAfter =
    /^\s*(?:(?:,|and|&|[-/–—])\s*(?:19|20)\d{2}\b|(?:annual\s+reports?|policy|enrollment|release|guide|roadmap|rollout|plans?|budget|reports?|updates?|notes|strategy|schedule|checklist|review)\b)/i;
  for (const keyword of text.matchAll(/\b(?:totp|otp|2fa|mfa)\b/giu)) {
    const start = (keyword.index ?? 0) + keyword[0].length;
    const window = text.slice(start, start + 96).split(/[.\n]/, 1)[0];
    for (const digit of window.matchAll(/\b(\d{3,})\b/g)) {
      if ((digit.index ?? 0) > 25) break;
      if (!/^(?:19|20)\d{2}$/.test(digit[1])) return true;
      const before = text.slice(keyword.index ?? 0, start + (digit.index ?? 0));
      const after = text
        .slice(start + (digit.index ?? 0) + digit[0].length)
        .split(/[.\n]/, 1)[0];
      if (
        !/[:=]/.test(before) &&
        !/\b(?:code|is|pin|pass|password|token|secret)\b/i.test(before) &&
        (policyBefore.test(before) || policyAfter.test(after))
      ) {
        continue;
      }
      return true;
    }
  }
  return false;
}

function hasSensitivePin(text: string): boolean {
  for (const match of text.matchAll(
    /\bpin\b\s*(?:(?:is|was|are|were)\b|[:=])?\s*(\d{3,})\b/giu,
  )) {
    if (!/^(?:19|20)\d{2}$/.test(match[1])) return true;
    const tail = text
      .slice((match.index ?? 0) + match[0].length)
      .split(/[.\n]/, 1)[0];
    const nextWord = /^\s+([\p{L}][\p{L}-]*)/u.exec(tail)?.[1] ?? '';
    if (
      /\bPIN\b/.test(match[0]) ||
      /\b(?:is|was|are|were)\b|[:=]/i.test(match[0]) ||
      !/^(?:roadmap|policy|policies|plans?|budget|release|notes?|guide|schedule|review|rollout|enrollment)$/i.test(
        nextWord,
      )
    ) {
      return true;
    }
  }
  return false;
}

function hasSensitiveSkillText(text: string, prose = false): boolean {
  if (
    SKILL_CREDENTIAL.test(text) ||
    SKILL_SENSITIVE.test(text) ||
    hasSensitiveOtp(text) ||
    hasSensitivePin(text) ||
    (prose && /[a-z0-9]{32}/i.test(text))
  ) {
    return true;
  }
  for (const match of text.matchAll(
    /\b(?:basic|ntlm|negotiate)\s+([A-Za-z0-9._~+/=-]{4,})/gi,
  )) {
    if (
      match[1].length >= 20 ||
      /[\d+/=]/.test(match[1]) ||
      /[A-Z]/.test(match[1].slice(1))
    ) {
      return true;
    }
  }
  return /\bdigest\s+(?:username|uri|realm|nonce|response)\b/i.test(text);
}

declare const __QWEN_HTML_EXPORT__: true | undefined;

function foldSkillEcho(text: string) {
  return text
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replaceAll('i\u0307', 'i')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ACP rawOutput carries resultDisplay, not a guarantee of shareability.
// Never fall back to model content or include free-form output in portable HTML.
function skillDisplay(tool: ACPToolCall): string {
  if (typeof __QWEN_HTML_EXPORT__ !== 'undefined') return '';
  const raw = tool.rawOutput;
  if (
    tool.status !== 'completed' ||
    tool.wasCancelled ||
    typeof raw !== 'string' ||
    raw.length > 1024
  )
    return '';
  const text = raw.normalize('NFKC');
  if (
    hasSensitiveSkillText(text, true) ||
    // Even when replay omits args, quoted output may contain a truncated query.
    /["“‘]|(?:^|[\s([{:])['’][^'’]+['’]/u.test(text)
  )
    return '';
  const normalized = foldSkillEcho(text);
  for (const value of [tool.args?.args, tool.args?.query]) {
    if (typeof value !== 'string') continue;
    const needle = foldSkillEcho(value);
    if (!needle) continue;
    if (
      normalized === needle ||
      (needle.length >= 4 && normalized.includes(needle))
    )
      return '';
  }
  const preview = truncateText(raw.trim(), 64);
  return /^[\p{L}\p{M}\p{N} .,，。、！？()（）!?:;'’_—–…-]+$/u.test(preview)
    ? preview
    : '';
}

export function getToolResultSummary(tool: ACPToolCall): string {
  if (isSkillToolName(tool.toolName)) return skillDisplay(tool);
  if (tool.status !== 'completed' && tool.status !== 'failed') return '';

  const name = tool.toolName.toLowerCase();
  if (name === 'grep_search' || name === 'grep' || name === 'search') {
    const rawSummary = parseGrepSummary(
      (extractRawOutputText(tool.rawOutput) ?? '').trim(),
    );
    if (rawSummary) return rawSummary;

    const text = extractText(tool);
    if (!text) return '';
    return (
      parseGrepSummary(text.trim()) ??
      `${text.split('\n').filter((line) => line.trim()).length} result(s)`
    );
  }

  if (isAdvisorToolName(name)) {
    const raw = getAdvisorReview(tool.rawOutput);
    if (raw) return truncateText(raw.verdict.trim().replace(/\s+/g, ' '), 80);
    const fallback = getAdvisorDisplayText(tool);
    return fallback ? truncateText(fallback.split('\n')[0] ?? '', 80) : '';
  }

  const text = extractText(tool);
  if (!text) return '';

  const lines = text.split('\n');
  const lineCount = lines.length;

  if (name === 'read' || name === 'read_file' || name === 'readfile') {
    return `${lineCount} line(s)`;
  }

  if (name === 'glob') {
    const itemCount = lines.filter((l) => l.trim()).length;
    return `Found ${itemCount} matching file(s)`;
  }

  if (name === 'list_directory' || name === 'listfiles') {
    const itemCount = lines.filter((l) => l.trim()).length;
    return `${itemCount} item(s)`;
  }

  if (isShellToolName(name)) {
    if (lineCount > 3) return `${lineCount} lines of output`;
    const firstLine = lines[0] || '';
    return truncateText(firstLine, 80);
  }

  if (
    name === 'edit' ||
    name === 'write' ||
    name === 'write_file' ||
    name === 'editfile'
  ) {
    return '';
  }

  if (name === 'webfetch' || name === 'web_fetch' || name === 'fetch') {
    const firstLine = lines[0] || '';
    return truncateText(firstLine, 80);
  }

  if (name === 'websearch' || name === 'web_search') {
    const matchCount = lines.filter((l) => l.trim()).length;
    if (matchCount > 1) return `${matchCount} result(s)`;
    return lines[0] || '';
  }

  if (isAskUserQuestionToolName(name)) return '';

  const firstLine = lines[0] || '';
  return truncateText(firstLine, 80);
}

export function getEmptyMcpToolTitleDescription(
  toolName: string | undefined,
  title: string | undefined,
  input: Record<string, unknown> | undefined,
): string | undefined {
  if (
    !toolName?.startsWith('mcp__') ||
    !input ||
    Object.keys(input).length > 0
  ) {
    return undefined;
  }
  // core's mcp-tool.ts getDescription serializes arguments as JSON; the CLI
  // tool-call-emitter may prefix the MCP display name. Require confirmed-empty
  // input so missing or nonempty arguments keep their original title.
  const trimmed = title?.trim() ?? '';
  if (trimmed === '{}') return '';
  const match = /^(.+) \((.+) MCP Server\): \{\}$/.exec(trimmed);
  // Preserve prose or aliased names when the prefix cannot be confirmed.
  if (match === null) return undefined;
  if (!matchesMcpIdentity(toolName, match)) return undefined;
  return `${match[1]} (${match[2]} MCP Server)`;
}

export function isEmptyMcpToolTitle(
  toolName: string | undefined,
  title: string | undefined,
  input: Record<string, unknown> | undefined,
): boolean {
  return getEmptyMcpToolTitleDescription(toolName, title, input) !== undefined;
}

// The web-shell bundle cannot import core, so keep this provider-name mirror
// aligned with packages/core/src/utils/tool-name-utils.ts.
const MAX_TOOL_NAME_LENGTH = 63;
const PROVIDER_SAFE_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

function normalizeToolNameForProvider(name: string): string {
  if (
    name.length <= MAX_TOOL_NAME_LENGTH &&
    PROVIDER_SAFE_TOOL_NAME.test(name)
  ) {
    return name;
  }

  const sanitized = name.replace(/[^A-Za-z0-9_-]/g, '_');
  const normalized = /^[A-Za-z]/.test(sanitized)
    ? sanitized
    : `tool_${sanitized}`;
  const suffix = `_${stableToolNameHash(name)}`;
  return `${normalized.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length)}${suffix}`;
}

function stableToolNameHash(name: string): string {
  let hash = 2166136261;
  for (let index = 0; index < name.length; index += 1) {
    hash = Math.imul(hash ^ name.charCodeAt(index), 16777619);
  }
  return (hash >>> 0).toString(36).padStart(7, '0');
}

export function isPlanTitlePlaceholder(toolName?: string, title?: string) {
  return (
    toolName === 'exit_plan_mode' && (title === 'Plan:' || title === toolName)
  );
}

function getDescriptionFromTitle(
  tool: ACPToolCall,
  workspaceCwd?: string,
): string | null {
  if (!tool.title) return null;

  const displayName = formatToolDisplayName(tool.toolName);
  const title = tool.title.trim();
  const emptyMcpDescription = getEmptyMcpToolTitleDescription(
    tool.toolName,
    title,
    tool.args,
  );
  if (emptyMcpDescription !== undefined) {
    return emptyMcpDescription
      ? formatDescriptionPaths(emptyMcpDescription, workspaceCwd)
      : null;
  }
  if (title === tool.toolName || title === displayName) return null;

  const description = stripToolTitlePrefix(tool.toolName, title) ?? title;
  if (isPlanTitlePlaceholder(tool.toolName, description)) return null;
  return formatDescriptionPaths(description, workspaceCwd);
}

function stripToolTitlePrefix(toolName: string, title: string): string | null {
  const prefixes = [formatToolDisplayName(toolName), toolName];
  for (const prefix of prefixes) {
    if (!title.startsWith(prefix)) continue;
    const suffix = title.slice(prefix.length);
    if (/^(:\s*|\s+)/.test(suffix)) {
      return suffix.replace(/^:\s*|\s+/, '');
    }
  }
  return null;
}

function parseGrepSummary(text: string): string | null {
  return /^(?:No matches found|(?:Error: )?Search incomplete|Found \d+ match(?:es)?(?: \((?:truncated(?:, incomplete)?|incomplete)\))?)$/.test(
    text,
  )
    ? text
    : null;
}

function getDescriptionFromArgs(
  tool: ACPToolCall,
  workspaceCwd?: string,
  options: { includeTimeout?: boolean } = {},
): { text: string; machine: boolean } {
  const args = tool.args || {};
  const name = tool.toolName.toLowerCase();
  const includeTimeout = options.includeTimeout ?? true;

  if (args.command) {
    let description = String(args.command);
    if (args.directory && name !== 'shell') {
      description += ` [in ${pathForDisplay(String(args.directory), workspaceCwd)}]`;
    }
    if (args.is_background) {
      description += ' [background]';
    } else if (includeTimeout && args.timeout) {
      description += ` [timeout: ${String(args.timeout)}ms]`;
    }
    const argDescription = getStringArg(args, 'description');
    if (argDescription) {
      description += ` (${argDescription})`;
    }
    return {
      text: truncateText(description, MAX_DESCRIPTION_LENGTH),
      machine: !argDescription,
    };
  }
  if (name === 'grep_search' || name === 'grep' || name === 'search') {
    const pattern = args.pattern ?? args.query;
    if (pattern) {
      let description = `'${String(pattern)}'`;
      if (args.path) {
        description += ` in path '${String(args.path)}'`;
      } else if (name === 'grep_search' || name === 'grep') {
        description += ` in path './'`;
      }
      if (args.glob) description += ` (filter: '${String(args.glob)}')`;
      return { text: description, machine: true };
    }
  }
  if (name === 'glob' && args.pattern) {
    let description = `'${String(args.pattern)}'`;
    if (args.path) {
      description += ` in path '${String(args.path)}'`;
    }
    return { text: description, machine: true };
  }
  if (args.file_path) {
    const description = getStringArg(args, 'description');
    if (description) return { text: description, machine: false };
    return {
      text: pathForDisplay(String(args.file_path), workspaceCwd),
      machine: true,
    };
  }
  if (args.url) {
    const url = String(args.url);
    const prompt =
      typeof args.prompt === 'string' ? (args.prompt as string) : undefined;
    const desc = prompt ? `${url} — "${truncateText(prompt, 40)}"` : url;
    return { text: truncateText(desc, 80), machine: !prompt };
  }
  if (args.path) {
    return {
      text: pathForDisplay(String(args.path), workspaceCwd),
      machine: true,
    };
  }
  if (args.query) {
    return { text: truncateText(String(args.query), 60), machine: false };
  }
  if (name === 'list_directory' || name === 'listfiles') {
    const candidate = args.path || args.directory || '';
    return {
      text: pathForDisplay(String(candidate), workspaceCwd),
      machine: true,
    };
  }
  return { text: getStringArg(args, 'description'), machine: false };
}

function getStringArg(
  args: Record<string, unknown> | undefined,
  key: string,
): string {
  const value = args?.[key];
  return typeof value === 'string' ? value.trim().replace(/\n/g, ' ') : '';
}

/**
 * Like every other is*ToolName helper, normalizes case so callers can pass
 * the raw wire name. One predicate on purpose: ToolGroup gates the detail
 * view, the ToolLine route and the collapsed keep-mounted behaviour on
 * this, and three hand-inlined copies could diverge on a rename with no
 * compile error — routing would then disagree with mounting.
 */
export function isWorkflowToolName(name: string): boolean {
  return name.toLowerCase() === 'workflow';
}

export function isShellToolName(name: string): boolean {
  const normalized = name.toLowerCase();
  return (
    normalized === 'run_shell_command' ||
    normalized === 'bash' ||
    normalized === 'shell' ||
    normalized === 'execute_command'
  );
}

export function toolContainsCallId(
  tool: ACPToolCall,
  toolCallId: string,
): boolean {
  if (tool.callId === toolCallId) return true;
  return (
    tool.subTools?.some((sub) => toolContainsCallId(sub, toolCallId)) ?? false
  );
}

function formatDescriptionPaths(
  description: string,
  workspaceCwd?: string,
): string {
  const trimmed = description.trim();
  if (isAbsoluteLikePath(normalizeSeparators(trimmed))) {
    return pathForDisplay(trimmed, workspaceCwd);
  }

  return trimmed.replace(
    /(^|[\s'"(])((?:[A-Za-z]:)?\/[^\s'")]+)/g,
    (_match, prefix: string, filePath: string) =>
      prefix + pathForDisplay(filePath, workspaceCwd),
  );
}

function pathForDisplay(filePath: string, workspaceCwd?: string): string {
  const normalizedPath = normalizeSeparators(filePath);
  const normalizedCwd = workspaceCwd
    ? normalizeSeparators(workspaceCwd).replace(/\/+$/, '')
    : '';

  if (
    normalizedCwd &&
    (normalizedPath === normalizedCwd ||
      normalizedPath.startsWith(`${normalizedCwd}/`))
  ) {
    const relativePath = normalizedPath.slice(normalizedCwd.length + 1);
    return relativePath || '.';
  }

  if (isAbsoluteLikePath(normalizedPath)) {
    return basename(normalizedPath);
  }

  return normalizedPath;
}

function normalizeSeparators(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function isAbsoluteLikePath(filePath: string): boolean {
  return filePath.startsWith('/') || /^[A-Za-z]:\//.test(filePath);
}

function basename(filePath: string): string {
  const trimmed = filePath.replace(/\/+$/, '');
  return trimmed.split('/').pop() || filePath;
}

function absoluteToolPath(
  args: ACPToolCall['args'] | undefined,
): string | null {
  const candidate = args?.file_path ?? args?.path;
  if (typeof candidate !== 'string') return null;
  const normalized = normalizeSeparators(candidate);
  return isAbsoluteLikePath(normalized) ? normalized : null;
}

// ── Shared agent helpers (used by ParallelAgentsGroup & SubAgentPanel) ──

export function getTaskExecutionRecord(
  rawOutput: unknown,
): Record<string, unknown> | undefined {
  if (!rawOutput || typeof rawOutput !== 'object') return undefined;
  const record = rawOutput as Record<string, unknown>;
  return record['type'] === 'task_execution' ? record : undefined;
}

export function getAgentCancellationReason(agent: ACPToolCall): string {
  if (!agent.rawOutput || typeof agent.rawOutput !== 'object') return '';
  const raw = agent.rawOutput as Record<string, unknown>;
  const terminateReason =
    typeof raw.terminateReason === 'string' ? raw.terminateReason : '';
  return (
    (typeof raw.reason === 'string' && raw.reason) ||
    (terminateReason && terminateReason !== 'GOAL' && terminateReason) ||
    (typeof raw.error === 'string' && raw.error) ||
    ''
  );
}

export function isAgentCancelled(agent: ACPToolCall): boolean {
  if (!agent.rawOutput || typeof agent.rawOutput !== 'object') return false;
  const raw = agent.rawOutput as Record<string, unknown>;
  const status = typeof raw.status === 'string' ? raw.status.toLowerCase() : '';
  const reason = getAgentCancellationReason(agent);
  return (
    status === 'cancelled' ||
    status === 'canceled' ||
    reason.toLowerCase().includes('cancel')
  );
}

export function getSubagentDetailsUnavailableReason(
  agent: ACPToolCall,
): string | undefined {
  if (agent.subagentSessionReady !== false) return undefined;
  const rawStatus =
    agent.rawOutput && typeof agent.rawOutput === 'object'
      ? (agent.rawOutput as Record<string, unknown>)['status']
      : undefined;
  // Safe projections can map cancellation to failed while retaining this flag.
  if (
    agent.wasCancelled ||
    (typeof rawStatus === 'string' &&
      ['cancelled', 'canceled'].includes(rawStatus.toLowerCase()))
  )
    return 'subagent.cancelled';
  if (
    agent.status === 'failed' ||
    getTaskExecutionRecord(agent.rawOutput)?.['status'] === 'failed'
  )
    return 'subagent.failed';
  if (isAgentCancelled(agent)) return 'subagent.cancelled';
  // Successful teammate launches use a different session mechanism and may
  // complete without publishing readiness.
  if (agent.status === 'completed') return undefined;
  return 'subagent.creating';
}

export function getAgentDisplayStatus(
  agent: ACPToolCall,
): ACPToolCall['status'] {
  if (agent.status === 'failed') return 'failed';
  if (isAgentCancelled(agent)) return 'failed';
  return agent.status;
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1000000) return `${(tokens / 1000000).toFixed(1)}M tokens`;
  if (tokens >= 1000)
    return (tokens / 1000).toFixed(1).replace(/\.0$/, '') + 'k tokens';
  return `${tokens} tokens`;
}

const DEFAULT_SUBAGENT_TYPE = 'general-purpose';

export function getAgentType(agent: ACPToolCall): string {
  const taskExec = getTaskExecutionRecord(agent.rawOutput);
  if (taskExec) {
    const name = taskExec['subagentName'];
    if (typeof name === 'string' && name) return name;
  }
  const subagentType = agent.args?.subagent_type;
  if (typeof subagentType === 'string' && subagentType) return subagentType;
  return agent.toolName === 'task' ? 'task' : DEFAULT_SUBAGENT_TYPE;
}

// 'task' is getAgentType's other untyped-agent fallback and has no i18n key.
export function isDefaultAgentType(agentType: string): boolean {
  return (
    agentType.toLowerCase() === DEFAULT_SUBAGENT_TYPE || agentType === 'task'
  );
}

/**
 * Locale-aware agent type display name. Looks up `agentType.<name>`
 * (case-insensitive) via the translator; falls back to the raw name
 * for user-defined agents that have no i18n entry.
 */
export function localizeAgentTypeName(
  agentType: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const keys = [
    `agentType.${agentType}`,
    `agentType.${agentType.toLowerCase()}`,
  ];
  for (const key of keys) {
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return agentType;
}

export function getAgentDescription(agent: ACPToolCall): string {
  if (agent.title) {
    const colonIdx = agent.title.indexOf(': ');
    if (colonIdx > 0) return agent.title.slice(colonIdx + 2);
  }
  const desc = agent.args?.description;
  if (typeof desc === 'string' && desc.trim()) return desc.trim();
  const taskExec = getTaskExecutionRecord(agent.rawOutput);
  const taskDesc = taskExec?.['taskDescription'];
  if (typeof taskDesc === 'string' && taskDesc.trim()) return taskDesc.trim();
  const prompt = agent.args?.prompt;
  if (typeof prompt === 'string' && prompt.trim()) {
    return prompt.trim().split('\n')[0] ?? '';
  }
  return '';
}

export function getAgentCurrentToolHint(
  agent: ACPToolCall,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (agent.status !== 'in_progress') return '';
  const subs = agent.subTools;
  if (!subs || subs.length === 0) return '';
  const last = subs[subs.length - 1];
  if (last.status !== 'in_progress' && last.status !== 'pending') return '';
  let hint = localizeToolDisplayName(last.toolName ?? '', t);
  if (last.title) {
    const colonIdx = last.title.indexOf(': ');
    hint += ' ' + (colonIdx > 0 ? last.title.slice(colonIdx + 2) : last.title);
  } else if (last.args?.command) {
    hint += ' ' + String(last.args.command);
  } else if (last.args?.file_path) {
    hint += ' ' + String(last.args.file_path);
  }
  return truncateText(hint, 50);
}

interface AdvisorReviewOutput {
  verdict: string;
  risks: string;
  missingEvidence: string;
  recommendation: string;
}

function getAdvisorReview(rawOutput: unknown): AdvisorReviewOutput | undefined {
  if (!rawOutput || typeof rawOutput !== 'object') return undefined;
  const raw = rawOutput as Record<string, unknown>;
  if (raw.type !== 'advisor_review') return undefined;
  if (
    typeof raw.verdict !== 'string' ||
    typeof raw.risks !== 'string' ||
    typeof raw.missingEvidence !== 'string' ||
    typeof raw.recommendation !== 'string'
  ) {
    return undefined;
  }
  return raw as unknown as AdvisorReviewOutput;
}

export function extractRawOutputText(rawOutput: unknown): string | null {
  if (!rawOutput) return null;
  if (typeof rawOutput === 'string') return rawOutput;
  if (typeof rawOutput !== 'object') return null;

  const raw = rawOutput as Record<string, unknown>;
  const advisorReview = getAdvisorReview(raw);
  if (advisorReview) {
    const fields = [
      ['Verdict', advisorReview.verdict],
      ['Risks', advisorReview.risks],
      ['Missing evidence', advisorReview.missingEvidence],
      ['Recommendation', advisorReview.recommendation],
    ] as const;
    return fields.map(([label, value]) => `## ${label}\n${value}`).join('\n\n');
  }
  if (typeof raw.output === 'string') return raw.output;
  if (typeof raw.stdout === 'string') return raw.stdout;
  if (typeof raw.content === 'string') return raw.content;
  if (typeof raw.reason === 'string') return raw.reason;
  if (typeof raw.terminateReason === 'string') return raw.terminateReason;
  if (typeof raw.error === 'string') return raw.error;
  if (typeof raw.text === 'string') return raw.text;
  return null;
}
