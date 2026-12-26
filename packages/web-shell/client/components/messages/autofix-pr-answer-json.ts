/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall, Message } from '../../adapters/types';
import { getMessageProjectionDelta } from '../../utils/modelSwitchMessages';

const AUTOFIX_PR_USER_CMD_RE = /^\s*(?:Run[^\S\n]+)?\/autofix-pr(?:\s|$)/i;

const SHELL_TOOL_NAMES = new Set([
  'run_shell_command',
  'shell',
  'bash',
  'run_command',
  'execute_command',
]);

const AUTOFIX_PR_SUBCOMMANDS = new Set([
  'prepare',
  'snapshot',
  'ci-log',
  'push',
  'sync',
  'reply',
  'rerun',
  'round-begin',
  'round-finish',
  'schedule',
  'fix-start',
  'fix-end',
  'status',
  'cleanup',
]);

const QWEN_BASENAMES = new Set([
  'qwen',
  'qwen-code',
  'qwen.cmd',
  'qwen.exe',
  'qwen.js',
  'qwen.mjs',
  'qwen.cjs',
]);

const NODE_BASENAMES = new Set(['node', 'node.exe']);

const NODE_SCRIPT_BASENAMES = new Set([
  'cli.js',
  'cli-entry.js',
  'qwen.js',
  'qwen-code',
  'qwen',
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const ALLOWED_ANSWER_KEYS = new Set([
  'verified',
  'verification',
  'audit',
  'realEnv',
  'commits',
  'items',
]);

const ALLOWED_ITEM_KEYS = new Set(['ref', 'outcome', 'note']);

const VALID_ITEM_OUTCOMES = new Set([
  'fixed',
  'declined',
  'needs_human',
  'rerun',
]);

const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const LEADING_OPEN_BRACE_RE = /^ {0,3}\{/u;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAutofixPrAnswerItem(entry: unknown): boolean {
  if (!isPlainRecord(entry)) return false;
  for (const key of Object.keys(entry)) {
    if (!ALLOWED_ITEM_KEYS.has(key)) return false;
  }
  return (
    typeof entry['ref'] === 'string' &&
    typeof entry['outcome'] === 'string' &&
    VALID_ITEM_OUTCOMES.has(entry['outcome']) &&
    typeof entry['note'] === 'string'
  );
}

/**
 * True when `value` strictly matches the internal `autofix-pr` fix-subagent
 * `## Answer` handoff JSON schema (with zero extra top-level or item keys).
 */
export function isAutofixPrAnswerPayload(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (!ALLOWED_ANSWER_KEYS.has(key)) return false;
  }
  if (typeof value['verified'] !== 'boolean') return false;
  if (typeof value['verification'] !== 'string') return false;
  if ('audit' in value && typeof value['audit'] !== 'string') return false;
  if ('realEnv' in value && typeof value['realEnv'] !== 'string') return false;
  if (
    !Array.isArray(value['commits']) ||
    !value['commits'].every((sha) => typeof sha === 'string')
  ) {
    return false;
  }
  if (
    !Array.isArray(value['items']) ||
    !value['items'].every(isAutofixPrAnswerItem)
  ) {
    return false;
  }
  return true;
}

function stripSurroundingQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function pathBasenameLower(rawToken: string): string {
  const unquoted = stripSurroundingQuotes(rawToken);
  const slash = Math.max(unquoted.lastIndexOf('/'), unquoted.lastIndexOf('\\'));
  return (slash >= 0 ? unquoted.slice(slash + 1) : unquoted).toLowerCase();
}

function tokenizeCommandHead(segment: string, maxTokens = 12): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = segment.length;
  while (i < len && tokens.length < maxTokens) {
    while (i < len && (segment[i] === ' ' || segment[i] === '\t')) i++;
    if (i >= len) break;
    let token = '';
    let quote: '"' | "'" | null = null;
    while (i < len) {
      const ch = segment[i]!;
      if (quote) {
        token += ch;
        if (ch === '\\' && quote === '"' && i + 1 < len) {
          token += segment[i + 1]!;
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i++;
      } else if (ch === ' ' || ch === '\t') {
        break;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        token += ch;
        i++;
      } else {
        token += ch;
        i++;
      }
    }
    if (token) tokens.push(token);
  }
  return tokens;
}

interface PendingShellHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

function parseHeredocDelimiter(
  command: string,
  start: number,
): { delimiter: string; end: number } | null {
  let delimiter = '';
  let i = start;
  let quote: '"' | "'" | null = null;
  while (i < command.length) {
    const ch = command[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        delimiter += command[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
        i++;
        continue;
      }
      delimiter += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      delimiter += command[i + 1];
      i += 2;
      continue;
    }
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\r' ||
      ch === '\n' ||
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '<' ||
      ch === '>' ||
      ch === '(' ||
      ch === ')'
    ) {
      break;
    }
    delimiter += ch;
    i++;
  }
  return delimiter ? { delimiter, end: i } : null;
}

function skipHeredocBody(
  command: string,
  start: number,
  heredoc: PendingShellHeredoc,
): number | null {
  let lineStart = start;
  while (lineStart <= command.length) {
    const newlineIndex = command.indexOf('\n', lineStart);
    const lineEnd = newlineIndex === -1 ? command.length : newlineIndex;
    let line = command.slice(lineStart, lineEnd);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (heredoc.stripTabs) line = line.replace(/^\t+/, '');
    if (line === heredoc.delimiter) {
      return newlineIndex === -1 ? command.length : newlineIndex + 1;
    }
    if (newlineIndex === -1) return null;
    lineStart = newlineIndex + 1;
  }
  return null;
}

function isShellCommentStart(command: string, index: number): boolean {
  if (index === 0) return true;
  const prev = command[index - 1];
  return (
    prev === ' ' ||
    prev === '\t' ||
    prev === '\n' ||
    prev === ';' ||
    prev === '&' ||
    prev === '|' ||
    prev === '(' ||
    prev === ')'
  );
}

function splitShellSegments(command: string): string[] | null {
  const segments: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let pendingHeredocs: PendingShellHeredoc[] = [];
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '#' && isShellCommentStart(command, i)) {
      while (i < command.length && command[i] !== '\n') i++;
      continue;
    }
    if (ch === '<' && command[i + 1] === '<') {
      if (command[i + 2] === '<') {
        i += 3;
        continue;
      }
      let j = i + 2;
      let stripTabs = false;
      if (command[j] === '-') {
        stripTabs = true;
        j++;
      }
      while (command[j] === ' ' || command[j] === '\t') j++;
      const parsed = parseHeredocDelimiter(command, j);
      if (!parsed) return null;
      pendingHeredocs.push({ delimiter: parsed.delimiter, stripTabs });
      i = parsed.end;
      continue;
    }
    if (ch === '\n') {
      if (i > start) segments.push(command.slice(start, i));
      start = i + 1;
      i++;
      if (pendingHeredocs.length > 0) {
        let cursor = start;
        for (const heredoc of pendingHeredocs) {
          const nextCursor = skipHeredocBody(command, cursor, heredoc);
          if (nextCursor === null) return segments;
          cursor = nextCursor;
        }
        pendingHeredocs = [];
        start = cursor;
        i = cursor;
      }
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|') {
      if (i > start) segments.push(command.slice(start, i));
      start = i + 1;
      i++;
      continue;
    }
    i++;
  }
  if (start < command.length) segments.push(command.slice(start));
  return segments;
}

function isAutofixPrCliCommand(command: string): boolean {
  if (!command.includes('autofix-pr')) return false;
  const segments = splitShellSegments(command);
  if (segments === null) return false;
  for (const rawSegment of segments) {
    const trimmed = rawSegment.trim().replace(/^\(+\s*/, '');
    if (!trimmed || !trimmed.includes('autofix-pr')) continue;
    const tokens = tokenizeCommandHead(trimmed);
    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok === 'env' || ENV_ASSIGNMENT_RE.test(tok)) {
        idx++;
        continue;
      }
      break;
    }
    const exeRaw = tokens[idx];
    if (!exeRaw) continue;
    const exeUnquoted = stripSurroundingQuotes(exeRaw);
    const exeBase = pathBasenameLower(exeRaw);
    if (
      QWEN_BASENAMES.has(exeBase) ||
      exeUnquoted.startsWith('${QWEN_CODE_CLI') ||
      exeUnquoted === '$QWEN_CODE_CLI'
    ) {
      if (
        tokens[idx + 1] === 'autofix-pr' &&
        AUTOFIX_PR_SUBCOMMANDS.has(tokens[idx + 2] ?? '')
      ) {
        return true;
      }
      continue;
    }
    if (NODE_BASENAMES.has(exeBase)) {
      let scriptIdx = idx + 1;
      while (scriptIdx < tokens.length && tokens[scriptIdx]!.startsWith('-')) {
        scriptIdx++;
      }
      const scriptToken = tokens[scriptIdx];
      if (
        scriptToken &&
        NODE_SCRIPT_BASENAMES.has(pathBasenameLower(scriptToken)) &&
        tokens[scriptIdx + 1] === 'autofix-pr' &&
        AUTOFIX_PR_SUBCOMMANDS.has(tokens[scriptIdx + 2] ?? '')
      ) {
        return true;
      }
    }
  }
  return false;
}

function unwrapTool(tool: ACPToolCall): {
  toolName: string;
  args: Record<string, unknown> | undefined;
} {
  if (
    tool.toolName.toLowerCase() === 'tool_call' &&
    isPlainRecord(tool.args) &&
    typeof tool.args['name'] === 'string'
  ) {
    return {
      toolName: tool.args['name'],
      args: isPlainRecord(tool.args['arguments'])
        ? tool.args['arguments']
        : undefined,
    };
  }
  return {
    toolName: tool.toolName,
    args: isPlainRecord(tool.args) ? tool.args : undefined,
  };
}

function toolInvokesAutofixPr(tool: ACPToolCall): boolean {
  if (tool.status !== 'completed' || tool.wasCancelled) return false;
  const { toolName, args } = unwrapTool(tool);
  const name = toolName.toLowerCase();
  if (name === 'autofix_pr') return true;
  if (name === 'skill') {
    const skill = args?.['skill'];
    if (
      typeof skill === 'string' &&
      skill.trim().toLowerCase() === 'autofix-pr'
    ) {
      return true;
    }
  }
  if (SHELL_TOOL_NAMES.has(name) || tool.kind === 'execute') {
    const cmd = args?.['command'] ?? args?.['cmd'];
    if (typeof cmd === 'string') return isAutofixPrCliCommand(cmd);
    if (typeof tool.title === 'string' && isAutofixPrCliCommand(tool.title)) {
      return true;
    }
  }
  return false;
}

function messageUsesAutofixPr(message: Message): boolean {
  if (message.role === 'user') {
    return AUTOFIX_PR_USER_CMD_RE.test(message.content);
  }
  if (message.role === 'user_shell') {
    return (
      message.status === 'completed' && isAutofixPrCliCommand(message.command)
    );
  }
  return (
    message.role === 'tool_group' && message.tools.some(toolInvokesAutofixPr)
  );
}

const sessionGates = new WeakMap<readonly Message[], boolean>();

export function sessionUsesAutofixPr(messages: readonly Message[]): boolean {
  const cached = sessionGates.get(messages);
  if (cached !== undefined) return cached;
  // Streaming assistant and thinking updates cannot change the session gate.
  const delta = getMessageProjectionDelta(messages);
  let result: boolean | undefined;
  if (delta?.kind === 'replace-one') {
    const role = messages[delta.index]?.role;
    if (
      (role === 'assistant' || role === 'thinking') &&
      delta.previous[delta.index]?.role === role
    ) {
      result = sessionGates.get(delta.previous);
    }
  }
  result ??= messages.some(messageUsesAutofixPr);
  sessionGates.set(messages, result);
  return result;
}

interface LineSpan {
  start: number;
  end: number;
  text: string;
}

function splitLineSpans(content: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let start = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') {
      const end = i > start && content[i - 1] === '\r' ? i - 1 : i;
      spans.push({ start, end, text: content.slice(start, end) });
      start = i + 1;
    }
  }
  spans.push({
    start,
    end: content.length,
    text: content.slice(start),
  });
  return spans;
}

/**
 * Counts `{` and `}` outside JSON strings on a single line. Valid JSON strings
 * cannot span lines (RFC 8259 forbids raw newlines inside strings), so an
 * unclosed quote on a line means this line cannot belong to a valid JSON block.
 */
function jsonLineBraceCounts(
  line: string,
): { opens: number; closes: number } | null {
  let opens = 0;
  let closes = 0;
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inString) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      opens++;
    } else if (ch === '}') {
      closes++;
    }
  }
  if (inString) return null;
  return { opens, closes };
}

function parseAutofixAnswerJson(raw: string): boolean {
  if (!raw.startsWith('{') || !raw.endsWith('}')) return false;
  try {
    return isAutofixPrAnswerPayload(JSON.parse(raw));
  } catch {
    return false;
  }
}

/**
 * Strips an accidentally leaked trailing `autofix-pr` subagent `## Answer` JSON
 * block from a main-session assistant reply while preserving preceding prose.
 * Never strips a pure-JSON reply with no preceding prose, mid-message examples,
 * or blocks inside unclosed/outer code fences.
 */
export function stripLeakedAutofixPrAnswerJson(content: string): string {
  const trimmedEnd = content.trimEnd();
  if (!trimmedEnd) return content;
  const lastChar = trimmedEnd[trimmedEnd.length - 1];
  if (lastChar !== '`' && lastChar !== '~' && lastChar !== '}') {
    return content;
  }

  const lines = splitLineSpans(content);
  let openFence: {
    char: '`' | '~';
    len: number;
    startOffset: number;
    bodyStartOffset: number;
    info: string;
  } | null = null;
  let lastClosedFence: {
    startOffset: number;
    bodyStartOffset: number;
    bodyEndOffset: number;
    endOffset: number;
    info: string;
  } | null = null;
  let trailingTextAfterFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (openFence) {
      const closeMatch = CLOSE_FENCE_RE.exec(line.text);
      if (
        closeMatch &&
        closeMatch[1]![0] === openFence.char &&
        closeMatch[1]!.length >= openFence.len
      ) {
        lastClosedFence = {
          startOffset: openFence.startOffset,
          bodyStartOffset: openFence.bodyStartOffset,
          bodyEndOffset: line.start,
          endOffset: line.end,
          info: openFence.info,
        };
        openFence = null;
        trailingTextAfterFence = false;
      }
      continue;
    }
    const openMatch = OPEN_FENCE_RE.exec(line.text);
    if (openMatch) {
      const fenceSeq = openMatch[1]!;
      const infoRaw = openMatch[2] ?? '';
      if (fenceSeq[0] === '~' || !infoRaw.includes('`')) {
        const nextStart =
          i + 1 < lines.length ? lines[i + 1]!.start : content.length;
        openFence = {
          char: fenceSeq[0] as '`' | '~',
          len: fenceSeq.length,
          startOffset: line.start,
          bodyStartOffset: nextStart,
          info: infoRaw.trim(),
        };
        continue;
      }
    }
    if (line.text.trim().length > 0) {
      trailingTextAfterFence = true;
    }
  }

  if (openFence !== null) return content;

  // Case A: trailing closed fenced block (```json ... ``` / ``` ... ``` / ~~~json).
  if (lastClosedFence !== null && !trailingTextAfterFence) {
    const lang = lastClosedFence.info.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (lang === '' || lang === 'json') {
      const body = content
        .slice(lastClosedFence.bodyStartOffset, lastClosedFence.bodyEndOffset)
        .trim();
      if (parseAutofixAnswerJson(body)) {
        const prefix = content.slice(0, lastClosedFence.startOffset).trimEnd();
        if (prefix.length > 0) return prefix;
      }
    }
    return content;
  }

  // Case B: trailing standalone bare JSON object paragraph after prose.
  if (lastChar === '}') {
    const minStartOffset = lastClosedFence ? lastClosedFence.endOffset : 0;
    let lastNonEmptyIdx = lines.length - 1;
    while (
      lastNonEmptyIdx >= 0 &&
      lines[lastNonEmptyIdx]!.text.trim().length === 0
    ) {
      lastNonEmptyIdx--;
    }
    let balance = 0;
    for (let i = lastNonEmptyIdx; i >= 0; i--) {
      const line = lines[i]!;
      if (line.start < minStartOffset) break;
      const counts = jsonLineBraceCounts(line.text);
      if (counts === null) break;
      balance += counts.closes - counts.opens;
      if (balance < 0) break;
      if (balance === 0) {
        if (i === 0 || !LEADING_OPEN_BRACE_RE.test(line.text)) break;
        const candidate = trimmedEnd.slice(line.start).trim();
        if (parseAutofixAnswerJson(candidate)) {
          const prefix = content.slice(0, line.start).trimEnd();
          if (prefix.length > 0) return prefix;
        }
        break;
      }
    }
  }

  return content;
}
