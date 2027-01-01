/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import type { ACPToolCall, Message } from '../../adapters/types';
import { getMessageProjectionDelta } from '../../utils/modelSwitchMessages';
import { isStreamingSettled } from './streaming-settlement';

// Mirrors core's canonical AUTOFIX_PR_PROMPT_TRIGGER so background-fix
// follow-up prompts and mid-sentence mentions gate the same way in the client.
const AUTOFIX_PR_USER_CMD_RE =
  /(?:^|[\s"'`([])\/autofix-pr(?=$|[\s"'`)\],.:;!?])/i;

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
  'index.js',
  'index.mjs',
  'index.cjs',
  'cli.js',
  'cli-entry.js',
  'qwen.js',
  'qwen-code',
  'qwen',
]);

const SHELL_INTERPRETER_BASENAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
]);

const SHELL_COMMAND_PREFIX_KEYWORDS = new Set([
  '!',
  '{',
  '}',
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
]);

const ENV_OPTIONS_WITH_VALUE = new Set(['-u', '--unset', '-C', '--chdir']);

const SUDO_OPTIONS_WITH_VALUE = new Set([
  '-u',
  '-g',
  '-h',
  '-p',
  '-C',
  '-T',
  '-U',
  '-r',
  '-t',
  '-D',
  '-R',
  '-a',
  '-c',
]);

const NODE_OPTIONS_WITH_VALUE = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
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

function pathBasenameLower(token: string): string {
  const slash = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return (slash >= 0 ? token.slice(slash + 1) : token).toLowerCase();
}

type ShellHeredocMode = 'plain' | 'stripTabs';

interface ShellHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

type ShellToken =
  | { type: 'word'; value: string }
  | {
      type: 'op';
      value: string;
      redir: boolean;
      heredoc?: ShellHeredocMode;
    }
  | { type: 'newline' };

interface ShellWorkBudget {
  remaining: number;
}

const SHELL_MAX_LEX_CHARS = 32_768;

interface ShellLexerState {
  depth: number;
  budget: ShellWorkBudget;
  matched: boolean;
  malformed: boolean;
}

function normalizeShellInput(command: string): string {
  const normalized = command.replace(/\r\n/g, '\n');
  let result = '';
  let quote: 'single' | 'double' | 'ansi' | null = null;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (quote === 'single') {
      result += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === 'ansi') {
      result += ch;
      if (ch === '\\' && i + 1 < normalized.length) {
        result += normalized[++i]!;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      const next = normalized[i + 1];
      if (next === '\n') {
        i++;
        continue;
      }
      result += ch;
      if (next !== undefined) {
        result += next;
        i++;
      }
      continue;
    }
    if (quote === 'double') {
      result += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '$' && normalized[i + 1] === "'") {
      result += "$'";
      i++;
      quote = 'ansi';
      continue;
    }
    if (ch === "'") {
      result += ch;
      quote = 'single';
      continue;
    }
    if (ch === '"') {
      result += ch;
      quote = 'double';
      continue;
    }
    result += ch;
  }
  return result;
}

function skipSingleQuoted(
  input: string,
  start: number,
): { end: number; value: string; closed: boolean } {
  const close = input.indexOf("'", start);
  if (close === -1) {
    return { end: input.length, value: input.slice(start), closed: false };
  }
  return {
    end: close + 1,
    value: input.slice(start, close),
    closed: true,
  };
}

function skipAnsiCQuoted(
  input: string,
  start: number,
): { end: number; value: string; closed: boolean } {
  let value = '';
  let i = start;
  const escapes: Record<string, string> = {
    n: '\n',
    t: '\t',
    r: '\r',
    '\\': '\\',
    "'": "'",
    '"': '"',
  };
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "'") {
      return { end: i + 1, value, closed: true };
    }
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]!;
      value += escapes[next] ?? next;
      i += 2;
      continue;
    }
    value += ch;
    i++;
  }
  return { end: input.length, value, closed: false };
}

function skipDoubleParenExpression(input: string, startParen: number): number {
  let depth = 2;
  let i = startParen + 2;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = input.indexOf("'", i + 1);
      if (close === -1) return input.length;
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < input.length) {
        if (input[i] === '\\' && i + 1 < input.length) {
          i += 2;
          continue;
        }
        if (input[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return input.length;
}

function readCommandSubstitution(
  input: string,
  start: number,
  depth: number,
  budget: ShellWorkBudget,
): { end: number; matched: boolean; raw: string } {
  let i = start + 2;
  let parens = 1;
  let quote: 'single' | 'double' | 'ansi' | null = null;
  while (i < input.length) {
    const ch = input[i]!;
    if (quote === 'single') {
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === 'ansi') {
      if (ch === '\\' && i + 1 < input.length) {
        i += 2;
        continue;
      }
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === 'double') {
      if (ch === '\\' && i + 1 < input.length) {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === '$' && input[i + 1] === "'") {
      quote = 'ansi';
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch === "'" ? 'single' : 'double';
      i++;
      continue;
    }
    if (ch === '(') {
      parens++;
      i++;
      continue;
    }
    if (ch === ')') {
      parens--;
      i++;
      if (parens === 0) {
        const inner = input.slice(start + 2, i - 1);
        return {
          end: i,
          matched: isAutofixPrCliCommandInternal(inner, depth + 1, budget),
          raw: input.slice(start, i),
        };
      }
      continue;
    }
    i++;
  }
  return { end: input.length, matched: false, raw: input.slice(start) };
}

function readBacktickSubstitution(
  input: string,
  start: number,
  depth: number,
  budget: ShellWorkBudget,
): { end: number; matched: boolean; raw: string } {
  let i = start + 1;
  let inner = '';
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]!;
      inner +=
        next === '`' || next === '$' || next === '\\' ? next : '\\' + next;
      i += 2;
      continue;
    }
    if (ch === '`') {
      i++;
      return {
        end: i,
        matched: isAutofixPrCliCommandInternal(inner, depth + 1, budget),
        raw: input.slice(start, i),
      };
    }
    inner += ch;
    i++;
  }
  return { end: input.length, matched: false, raw: input.slice(start) };
}

function skipParameterExpansion(
  input: string,
  start: number,
  depth: number,
  budget: ShellWorkBudget,
): { end: number; matched: boolean; raw: string } {
  let depthBraces = 1;
  let i = start + 2;
  let matched = false;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = input.indexOf("'", i + 1);
      i = close === -1 ? input.length : close + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < input.length) {
        const c = input[i]!;
        if (c === '\\' && i + 1 < input.length) {
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          break;
        }
        if (c === '$' && input[i + 1] === '(' && input[i + 2] !== '(') {
          const sub = readCommandSubstitution(input, i, depth, budget);
          matched ||= sub.matched;
          i = sub.end;
          continue;
        }
        if (c === '`') {
          const bt = readBacktickSubstitution(input, i, depth, budget);
          matched ||= bt.matched;
          i = bt.end;
          continue;
        }
        i++;
      }
      continue;
    }
    if (ch === '$' && input[i + 1] === '(' && input[i + 2] !== '(') {
      const sub = readCommandSubstitution(input, i, depth, budget);
      matched ||= sub.matched;
      i = sub.end;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(' && input[i + 2] === '(') {
      i = skipDoubleParenExpression(input, i + 1);
      continue;
    }
    if (ch === '`') {
      const bt = readBacktickSubstitution(input, i, depth, budget);
      matched ||= bt.matched;
      i = bt.end;
      continue;
    }
    if (ch === '$' && input[i + 1] === '{') {
      depthBraces++;
      i += 2;
      continue;
    }
    if (ch === '}') {
      depthBraces--;
      i++;
      if (depthBraces === 0) {
        return { end: i, matched, raw: input.slice(start, i) };
      }
      continue;
    }
    i++;
  }
  return { end: input.length, matched, raw: input.slice(start) };
}

function readRedirection(
  input: string,
  start: number,
): { end: number; op: string } | null {
  let i = start;
  while (i < input.length && input[i]! >= '0' && input[i]! <= '9') i++;
  const ch = input[i];
  if (ch !== '<' && ch !== '>') return null;
  const rest = input.slice(i);
  let op = ch;
  if (rest.startsWith('<<<')) op = '<<<';
  else if (rest.startsWith('<<-')) op = '<<-';
  else if (rest.startsWith('<<')) op = '<<';
  else if (rest.startsWith('>>')) op = '>>';
  else if (rest.startsWith('>&')) op = '>&';
  else if (rest.startsWith('<&')) op = '<&';
  else if (rest.startsWith('<>')) op = '<>';
  else if (rest.startsWith('>|')) op = '>|';
  return { end: i + op.length, op };
}

function readControlOperator(
  input: string,
  start: number,
): { end: number; op: string } | null {
  const rest = input.slice(start);
  for (const op of [';;&', ';;', ';&', '&&', '||', ';', '&', '|', '(', ')']) {
    if (rest.startsWith(op)) return { end: start + op.length, op };
  }
  return null;
}

function readShellWord(
  input: string,
  start: number,
  state: ShellLexerState,
): { end: number; value: string } {
  let i = start;
  let value = '';
  while (i < input.length) {
    const ch = input[i]!;
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\r' ||
      ch === '\n' ||
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '(' ||
      ch === ')' ||
      ch === '<' ||
      ch === '>'
    ) {
      break;
    }
    if (ch === '\\') {
      if (i + 1 < input.length) {
        value += input[i + 1]!;
        i += 2;
      } else {
        value += '\\';
        i++;
      }
      continue;
    }
    if (ch === "'") {
      const quoted = skipSingleQuoted(input, i + 1);
      value += quoted.value;
      if (!quoted.closed) state.malformed = true;
      i = quoted.end;
      continue;
    }
    if (ch === '$' && input[i + 1] === "'") {
      const quoted = skipAnsiCQuoted(input, i + 2);
      value += quoted.value;
      if (!quoted.closed) state.malformed = true;
      i = quoted.end;
      continue;
    }
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < input.length) {
        const c = input[i]!;
        if (c === '\\' && i + 1 < input.length) {
          const next = input[i + 1]!;
          if (next === '"' || next === '\\' || next === '$' || next === '`') {
            value += next;
            i += 2;
            continue;
          }
          if (next === '\n') {
            i += 2;
            continue;
          }
          value += '\\' + next;
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        if (c === '$' && input[i + 1] === '(' && input[i + 2] === '(') {
          const end = skipDoubleParenExpression(input, i + 1);
          value += input.slice(i, end);
          i = end;
          continue;
        }
        if (c === '$' && input[i + 1] === '(') {
          const sub = readCommandSubstitution(
            input,
            i,
            state.depth,
            state.budget,
          );
          if (sub.matched) state.matched = true;
          value += sub.raw;
          i = sub.end;
          continue;
        }
        if (c === '$' && input[i + 1] === '{') {
          const param = skipParameterExpansion(
            input,
            i,
            state.depth,
            state.budget,
          );
          if (param.matched) state.matched = true;
          value += param.raw;
          i = param.end;
          continue;
        }
        if (c === '`') {
          const bt = readBacktickSubstitution(
            input,
            i,
            state.depth,
            state.budget,
          );
          if (bt.matched) state.matched = true;
          value += bt.raw;
          i = bt.end;
          continue;
        }
        value += c;
        i++;
      }
      if (!closed) state.malformed = true;
      continue;
    }
    if (ch === '`') {
      const bt = readBacktickSubstitution(input, i, state.depth, state.budget);
      if (bt.matched) state.matched = true;
      value += bt.raw;
      i = bt.end;
      continue;
    }
    if (ch === '$') {
      if (input[i + 1] === '(' && input[i + 2] === '(') {
        const end = skipDoubleParenExpression(input, i + 1);
        value += input.slice(i, end);
        i = end;
        continue;
      }
      if (input[i + 1] === '(') {
        const sub = readCommandSubstitution(
          input,
          i,
          state.depth,
          state.budget,
        );
        if (sub.matched) state.matched = true;
        value += sub.raw;
        i = sub.end;
        continue;
      }
      if (input[i + 1] === '{') {
        const param = skipParameterExpansion(
          input,
          i,
          state.depth,
          state.budget,
        );
        if (param.matched) state.matched = true;
        value += param.raw;
        i = param.end;
        continue;
      }
      let j = i + 1;
      while (j < input.length && /[A-Za-z0-9_@*#?$!-]/.test(input[j]!)) {
        j++;
      }
      value += input.slice(i, j);
      i = j;
      continue;
    }
    value += ch;
    i++;
  }
  return { end: i, value };
}

function skipHeredocBody(
  command: string,
  start: number,
  heredoc: ShellHeredoc,
): number | null {
  let lineStart = start;
  while (lineStart <= command.length) {
    const newlineIndex = command.indexOf('\n', lineStart);
    const lineEnd = newlineIndex === -1 ? command.length : newlineIndex;
    let line = command.slice(lineStart, lineEnd);
    if (heredoc.stripTabs) line = line.replace(/^\t+/, '');
    if (line === heredoc.delimiter) {
      return newlineIndex === -1 ? command.length : newlineIndex + 1;
    }
    if (newlineIndex === -1) return null;
    lineStart = newlineIndex + 1;
  }
  return null;
}

function tokenizeShellInput(
  input: string,
  state: ShellLexerState,
): ShellToken[] {
  const tokens: ShellToken[] = [];
  const pendingHeredocs: ShellHeredoc[] = [];
  let heredocWait: ShellHeredocMode | null = null;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      tokens.push({ type: 'newline' });
      i++;
      if (heredocWait !== null) {
        state.malformed = true;
        break;
      }
      if (pendingHeredocs.length > 0) {
        let cursor = i;
        let complete = true;
        for (const heredoc of pendingHeredocs) {
          const next = skipHeredocBody(input, cursor, heredoc);
          if (next === null) {
            complete = false;
            break;
          }
          cursor = next;
        }
        pendingHeredocs.length = 0;
        if (!complete) {
          state.malformed = true;
          i = input.length;
          break;
        }
        i = cursor;
      }
      continue;
    }
    if (ch === '#') {
      while (i < input.length && input[i] !== '\n') i++;
      continue;
    }
    if (heredocWait !== null) {
      if (
        ch === ';' ||
        ch === '&' ||
        ch === '|' ||
        ch === '(' ||
        ch === ')' ||
        ch === '<' ||
        ch === '>'
      ) {
        state.malformed = true;
        break;
      }
    }
    if (input.startsWith('((', i)) {
      const end = skipDoubleParenExpression(input, i);
      tokens.push({ type: 'word', value: input.slice(i, end) });
      i = end;
      continue;
    }
    const redirection = readRedirection(input, i);
    if (redirection) {
      const heredoc: ShellHeredocMode | undefined =
        redirection.op === '<<'
          ? 'plain'
          : redirection.op === '<<-'
            ? 'stripTabs'
            : undefined;
      tokens.push({
        type: 'op',
        value: redirection.op,
        redir: true,
        ...(heredoc ? { heredoc } : {}),
      });
      if (heredoc) heredocWait = heredoc;
      i = redirection.end;
      continue;
    }
    const control = readControlOperator(input, i);
    if (control) {
      if (heredocWait !== null) {
        state.malformed = true;
        break;
      }
      tokens.push({ type: 'op', value: control.op, redir: false });
      i = control.end;
      continue;
    }
    const word = readShellWord(input, i, state);
    if (word.end === i) {
      i++;
      continue;
    }
    i = word.end;
    tokens.push({ type: 'word', value: word.value });
    if (heredocWait !== null) {
      pendingHeredocs.push({
        delimiter: word.value,
        stripTabs: heredocWait === 'stripTabs',
      });
      heredocWait = null;
    }
    if (state.malformed) break;
  }
  if (heredocWait !== null || pendingHeredocs.length > 0) {
    state.malformed = true;
  }
  return tokens;
}

function isCombinedShellCFlag(word: string): boolean {
  if (word.length < 2 || word[0] !== '-') return false;
  let hasC = false;
  for (let i = 1; i < word.length; i++) {
    const code = word.charCodeAt(i);
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!isLetter) return false;
    if (code === 99) hasC = true;
  }
  return hasC;
}

function envCombinedSplitString(word: string): string | null {
  if (word.length < 3 || word[0] !== '-' || word[1] === '-') return null;
  for (let i = 1; i < word.length; i++) {
    const ch = word[i]!;
    if (ch === 'S') {
      const value = word.slice(i + 1);
      return value.startsWith('=') ? value.slice(1) : value;
    }
    if (ch === 'u' || ch === 'C') return null;
    const code = word.charCodeAt(i);
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!isLetter && code !== 48) return null;
  }
  return null;
}

interface EnvTrailingWordsInfo {
  safeFrom: boolean[];
  autofixFrom: boolean[];
  lengthFrom: number[];
}

function isSafeEnvTrailingWord(word: string): boolean {
  if (word.length === 0 || word[0] === '#') return false;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i]!;
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\r' ||
      ch === '\n' ||
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '(' ||
      ch === ')' ||
      ch === '<' ||
      ch === '>' ||
      ch === '\\' ||
      ch === "'" ||
      ch === '"' ||
      ch === '$' ||
      ch === '`'
    ) {
      return false;
    }
  }
  return true;
}

function buildEnvTrailingWordsInfo(
  words: readonly string[],
): EnvTrailingWordsInfo {
  const safeFrom = new Array<boolean>(words.length + 1).fill(true);
  const autofixFrom = new Array<boolean>(words.length + 1).fill(false);
  const lengthFrom = new Array<number>(words.length + 1).fill(0);
  for (let i = words.length - 1; i >= 0; i--) {
    const word = words[i]!;
    safeFrom[i] = safeFrom[i + 1]! && isSafeEnvTrailingWord(word);
    autofixFrom[i] = autofixFrom[i + 1]! || word.includes('autofix-pr');
    lengthFrom[i] =
      word.length + (i + 1 < words.length ? 1 + lengthFrom[i + 1]! : 0);
  }
  return { safeFrom, autofixFrom, lengthFrom };
}

function envSplitStringInvokesAutofixPr(
  splitValue: string,
  words: readonly string[],
  trailingStart: number,
  trailingInfo: EnvTrailingWordsInfo,
  depth: number,
  budget: ShellWorkBudget,
): boolean {
  if (budget.remaining <= 0) return false;
  if (isAutofixPrCliCommandInternal(splitValue, depth + 1, budget)) {
    return true;
  }
  if (budget.remaining <= 0 || trailingStart >= words.length) return false;
  if (
    !trailingInfo.safeFrom[trailingStart] ||
    (!splitValue.includes('autofix-pr') &&
      !trailingInfo.autofixFrom[trailingStart])
  ) {
    return false;
  }
  const combinedLength =
    splitValue.length + 1 + trailingInfo.lengthFrom[trailingStart]!;
  if (combinedLength > budget.remaining) {
    budget.remaining = -1;
    return false;
  }
  return isAutofixPrCliCommandInternal(
    `${splitValue} ${words.slice(trailingStart).join(' ')}`,
    depth + 1,
    budget,
  );
}

function commandWordsInvokeAutofixPr(
  words: readonly string[],
  depth: number,
  budget: ShellWorkBudget,
): boolean {
  let idx = 0;
  let envTrailingInfo: EnvTrailingWordsInfo | undefined;
  const getEnvTrailingInfo = () =>
    (envTrailingInfo ??= buildEnvTrailingWordsInfo(words));
  while (idx < words.length) {
    const current = words[idx]!;
    if (SHELL_COMMAND_PREFIX_KEYWORDS.has(current)) {
      idx++;
      continue;
    }
    if (ENV_ASSIGNMENT_RE.test(current)) {
      idx++;
      continue;
    }
    const exeBase = pathBasenameLower(current);
    if (exeBase === 'env') {
      idx++;
      while (idx < words.length) {
        const word = words[idx]!;
        if (word === '--') {
          idx++;
          break;
        }
        if (ENV_ASSIGNMENT_RE.test(word)) {
          idx++;
          continue;
        }
        if (word === '-S' || word === '--split-string') {
          idx++;
          if (idx < words.length) {
            const splitValue = words[idx]!;
            idx++;
            if (
              envSplitStringInvokesAutofixPr(
                splitValue,
                words,
                idx,
                getEnvTrailingInfo(),
                depth,
                budget,
              )
            ) {
              return true;
            }
          }
          continue;
        }
        if (word.startsWith('--split-string=')) {
          const splitValue = word.slice('--split-string='.length);
          idx++;
          if (
            envSplitStringInvokesAutofixPr(
              splitValue,
              words,
              idx,
              getEnvTrailingInfo(),
              depth,
              budget,
            )
          ) {
            return true;
          }
          continue;
        }
        if (word.startsWith('-S') && word.length > 2) {
          let splitValue = word.slice(2);
          if (splitValue.startsWith('=')) splitValue = splitValue.slice(1);
          idx++;
          if (
            envSplitStringInvokesAutofixPr(
              splitValue,
              words,
              idx,
              getEnvTrailingInfo(),
              depth,
              budget,
            )
          ) {
            return true;
          }
          continue;
        }
        const combinedSplit = envCombinedSplitString(word);
        if (combinedSplit !== null) {
          let splitValue = combinedSplit;
          idx++;
          if (splitValue === '' && idx < words.length) {
            splitValue = words[idx]!;
            idx++;
          }
          if (
            envSplitStringInvokesAutofixPr(
              splitValue,
              words,
              idx,
              getEnvTrailingInfo(),
              depth,
              budget,
            )
          ) {
            return true;
          }
          continue;
        }
        if (word.startsWith('-')) {
          idx++;
          if (ENV_OPTIONS_WITH_VALUE.has(word) && idx < words.length) idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (exeBase === 'sudo') {
      idx++;
      while (idx < words.length) {
        const word = words[idx]!;
        if (word === '--') {
          idx++;
          break;
        }
        if (ENV_ASSIGNMENT_RE.test(word)) {
          idx++;
          continue;
        }
        if (word.startsWith('-')) {
          idx++;
          if (SUDO_OPTIONS_WITH_VALUE.has(word) && idx < words.length) idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (
      exeBase === 'command' ||
      exeBase === 'builtin' ||
      exeBase === 'exec' ||
      exeBase === 'nohup' ||
      exeBase === 'time'
    ) {
      if (
        exeBase === 'command' &&
        (words[idx + 1] === '-v' || words[idx + 1] === '-V')
      ) {
        return false;
      }
      idx++;
      while (idx < words.length && words[idx]!.startsWith('-')) idx++;
      continue;
    }
    if (exeBase === 'nice') {
      idx++;
      while (idx < words.length && words[idx]!.startsWith('-')) {
        if (
          (words[idx] === '-n' || words[idx] === '--adjustment') &&
          idx + 1 < words.length
        ) {
          idx += 2;
          continue;
        }
        idx++;
      }
      continue;
    }
    if (exeBase === 'xargs') {
      idx++;
      while (idx < words.length && words[idx]!.startsWith('-')) {
        if (
          (words[idx] === '-I' ||
            words[idx] === '-L' ||
            words[idx] === '-n' ||
            words[idx] === '-P') &&
          idx + 1 < words.length
        ) {
          idx += 2;
          continue;
        }
        idx++;
      }
      continue;
    }
    if (exeBase === 'eval') {
      const rest = words.slice(idx + 1).join(' ');
      return (
        rest.length > 0 &&
        isAutofixPrCliCommandInternal(rest, depth + 1, budget)
      );
    }
    if (SHELL_INTERPRETER_BASENAMES.has(exeBase)) {
      for (let j = idx + 1; j < words.length; j++) {
        const word = words[j]!;
        if (word === '--') break;
        if (!word.startsWith('-')) continue;
        if (isCombinedShellCFlag(word)) {
          const script = words[j + 1];
          return (
            typeof script === 'string' &&
            isAutofixPrCliCommandInternal(script, depth + 1, budget)
          );
        }
      }
      return false;
    }
    if (
      QWEN_BASENAMES.has(exeBase) ||
      current.startsWith('${QWEN_CODE_CLI') ||
      current === '$QWEN_CODE_CLI'
    ) {
      return (
        words[idx + 1] === 'autofix-pr' &&
        AUTOFIX_PR_SUBCOMMANDS.has(words[idx + 2] ?? '')
      );
    }
    if (NODE_BASENAMES.has(exeBase)) {
      let scriptIdx = idx + 1;
      while (scriptIdx < words.length && words[scriptIdx]!.startsWith('-')) {
        const flag = words[scriptIdx]!;
        scriptIdx++;
        if (NODE_OPTIONS_WITH_VALUE.has(flag) && scriptIdx < words.length) {
          scriptIdx++;
        }
      }
      const script = words[scriptIdx];
      return Boolean(
        script &&
          NODE_SCRIPT_BASENAMES.has(pathBasenameLower(script)) &&
          words[scriptIdx + 1] === 'autofix-pr' &&
          AUTOFIX_PR_SUBCOMMANDS.has(words[scriptIdx + 2] ?? ''),
      );
    }
    return false;
  }
  return false;
}

function analyzeShellTokens(
  tokens: readonly ShellToken[],
  depth: number,
  budget: ShellWorkBudget,
): boolean {
  let words: string[] = [];
  let skipNextWord = false;
  const flush = (): boolean => {
    const matched =
      words.length > 0 && commandWordsInvokeAutofixPr(words, depth, budget);
    words = [];
    return matched;
  };
  for (const token of tokens) {
    if (token.type === 'op') {
      if (token.redir) {
        skipNextWord = true;
        continue;
      }
      if (flush()) return true;
      skipNextWord = false;
      continue;
    }
    if (token.type === 'newline') {
      if (flush()) return true;
      skipNextWord = false;
      continue;
    }
    if (skipNextWord) {
      skipNextWord = false;
      continue;
    }
    words.push(token.value);
  }
  return flush();
}

function isAutofixPrCliCommandInternal(
  command: string,
  depth: number,
  budget: ShellWorkBudget,
): boolean {
  if (depth > 16 || !command.includes('autofix-pr')) return false;
  // Only recursive re-entry is budgeted; a single flat command lexes linearly.
  if (depth > 0) {
    budget.remaining -= command.length;
    if (budget.remaining < 0) return false;
  }
  const normalized = normalizeShellInput(command);
  const state: ShellLexerState = {
    depth,
    budget,
    matched: false,
    malformed: false,
  };
  const tokens = tokenizeShellInput(normalized, state);
  return state.matched || analyzeShellTokens(tokens, depth, budget);
}

function isAutofixPrCliCommand(command: string): boolean {
  return isAutofixPrCliCommandInternal(command, 0, {
    remaining: SHELL_MAX_LEX_CHARS,
  });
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

function toolReachedExecution(tool: ACPToolCall): boolean {
  if (tool.wasCancelled) return false;
  const status = tool.status as string | undefined;
  // Legacy persisted records may omit status; older projections only stored
  // the call itself.
  if (status === undefined) return true;
  if (status === 'completed') return true;
  if (status === 'failed') {
    // Rejections and cancelled permission prompts never produce a result;
    // a command that actually ran and exited non-zero carries output.
    return (
      tool.rawOutput !== undefined ||
      tool.toolResult !== undefined ||
      (tool.content?.length ?? 0) > 0
    );
  }
  return false;
}

function toolInvokesAutofixPr(tool: ACPToolCall): boolean {
  if (!toolReachedExecution(tool)) return false;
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
    if (typeof cmd === 'string' && isAutofixPrCliCommand(cmd)) return true;
    if (typeof tool.title === 'string' && isAutofixPrCliCommand(tool.title)) {
      return true;
    }
  }
  return false;
}

function userShellReachedExecution(message: Message): boolean {
  if (message.role !== 'user_shell') return false;
  const status = message.status as string | undefined;
  // Legacy persisted shell blocks predate the status field; terminal
  // execution statuses (including failure/timed-out) still ran the command.
  return (
    status === undefined ||
    status === 'completed' ||
    status === 'failed' ||
    status === 'timed_out'
  );
}

function computeMessageUsesAutofixPr(message: Message): boolean {
  if (message.role === 'user') {
    return AUTOFIX_PR_USER_CMD_RE.test(message.content);
  }
  if (message.role === 'user_shell') {
    return (
      userShellReachedExecution(message) &&
      isAutofixPrCliCommand(message.command)
    );
  }
  return (
    message.role === 'tool_group' && message.tools.some(toolInvokesAutofixPr)
  );
}

const messageGates = new WeakMap<Message, boolean>();

function messageUsesAutofixPr(message: Message): boolean {
  const cached = messageGates.get(message);
  if (cached !== undefined) return cached;
  const result = computeMessageUsesAutofixPr(message);
  messageGates.set(message, result);
  return result;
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

interface MarkdownPoint {
  offset?: number | null;
}

interface MarkdownPosition {
  start?: MarkdownPoint;
  end?: MarkdownPoint;
}

interface MarkdownNode {
  type: string;
  lang?: string | null;
  value?: string;
  position?: MarkdownPosition;
  children?: MarkdownNode[];
}

// Parse with the same remark syntax extensions the transcript renderer uses so
// code fences, lists, math blocks, and raw HTML blocks line up with what is
// actually displayed.
const markdownParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkCjkFriendly);

function parseMarkdownTree(content: string): MarkdownNode | undefined {
  try {
    return markdownParser.parse(content) as unknown as MarkdownNode;
  } catch {
    return undefined;
  }
}

function findTrailingCodeNode(
  container: MarkdownNode,
): { code: MarkdownNode; cutOffset: number } | null {
  const children = container.children;
  if (!children?.length) return null;
  const last = children[children.length - 1]!;
  if (last.type === 'code') {
    const codeStart = last.position?.start?.offset;
    if (codeStart == null) return null;
    if (
      (container.type === 'listItem' || container.type === 'blockquote') &&
      children.length === 1
    ) {
      const itemStart = container.position?.start?.offset;
      return { code: last, cutOffset: itemStart ?? codeStart };
    }
    return { code: last, cutOffset: codeStart };
  }
  if (
    last.type === 'list' ||
    last.type === 'listItem' ||
    last.type === 'blockquote'
  ) {
    return findTrailingCodeNode(last);
  }
  return null;
}

function parseAutofixAnswerJson(raw: string): boolean {
  if (!raw.startsWith('{') || !raw.endsWith('}')) return false;
  try {
    return isAutofixPrAnswerPayload(JSON.parse(raw));
  } catch {
    return false;
  }
}

const STRIPPED_CONTENT_CACHE_LIMIT = 64;
const STRIPPED_CONTENT_CACHE_MAX_CHARS = 16_384;
const strippedContentCache = new Map<string, string>();

/**
 * Strips an accidentally leaked trailing `autofix-pr` subagent `## Answer` JSON
 * block from a main-session assistant reply while preserving preceding prose.
 * Uses the renderer's Markdown AST so fences nested in lists match what is
 * displayed and raw HTML blocks are never truncated.
 */
function computeStrippedAutofixPrAnswerJson(content: string): string {
  const tree = parseMarkdownTree(content);
  if (!tree?.children?.length) return content;
  const lastNode = tree.children[tree.children.length - 1]!;

  const codeCandidate = findTrailingCodeNode(tree);
  if (codeCandidate) {
    const { code, cutOffset } = codeCandidate;
    const lang = (code.lang ?? '').toLowerCase();
    if (lang !== '' && lang !== 'json') return content;
    const codeStart = code.position?.start?.offset ?? cutOffset;
    const codeEnd = code.position?.end?.offset ?? content.length;
    if (content.slice(codeEnd).trim().length > 0) return content;
    const rawValue = (code.value ?? content.slice(codeStart, codeEnd)).trim();
    if (!parseAutofixAnswerJson(rawValue)) return content;
    const lineStart =
      cutOffset > 0 ? content.lastIndexOf('\n', cutOffset - 1) + 1 : 0;
    const prefix = content.slice(0, lineStart).trimEnd();
    return prefix.length > 0 ? prefix : content;
  }

  if (lastNode.type === 'paragraph') {
    const start = lastNode.position?.start?.offset;
    const end = lastNode.position?.end?.offset;
    if (start == null || end == null) return content;
    if (content.slice(end).trim().length > 0) return content;
    const raw = content.slice(start, end).trim();
    if (parseAutofixAnswerJson(raw)) {
      const prefix = content.slice(0, start).trimEnd();
      if (prefix.length > 0) return prefix;
    }
  }
  return content;
}

/**
 * Cached public entry point for stripping a leaked trailing Answer JSON block.
 * A strippable block always ends in a fence terminator (`` ` `` / `~`) or `}`
 * for an unfenced JSON paragraph, so the trimmed-last-char fast path is safe.
 */
export function stripLeakedAutofixPrAnswerJson(content: string): string {
  const trimmedEnd = content.trimEnd();
  if (!trimmedEnd) return content;
  const lastChar = trimmedEnd[trimmedEnd.length - 1];
  if (lastChar !== '`' && lastChar !== '~' && lastChar !== '}') {
    return content;
  }
  const cacheable = content.length <= STRIPPED_CONTENT_CACHE_MAX_CHARS;
  if (cacheable) {
    const cached = strippedContentCache.get(content);
    if (cached !== undefined) return cached;
  }
  const stripped = computeStrippedAutofixPrAnswerJson(content);
  if (cacheable) {
    if (strippedContentCache.size >= STRIPPED_CONTENT_CACHE_LIMIT) {
      const oldestKey = strippedContentCache.keys().next().value;
      if (oldestKey !== undefined) strippedContentCache.delete(oldestKey);
    }
    strippedContentCache.set(content, stripped);
  }
  return stripped;
}

export interface AutofixAssistantDisplayMessage {
  readonly content: string;
  readonly isStreaming?: boolean;
  readonly parentToolCallId?: string;
  readonly agentMessage?: unknown;
}

const settledAssistantDisplayCache = new WeakMap<object, string>();
const idleStreamingAssistantDisplayCache = new WeakMap<object, string>();

/**
 * Single display decision for assistant reply text across transcript bubbles,
 * conversation search snippets, timeline snippets, and turn footers.
 */
export function displayAssistantContent(
  message: AutofixAssistantDisplayMessage,
  options: { stripAutofix: boolean; isResponding?: boolean },
): string {
  if (
    !options.stripAutofix ||
    message.parentToolCallId !== undefined ||
    message.agentMessage !== undefined ||
    !isStreamingSettled(message, options.isResponding ?? true)
  ) {
    return message.content;
  }
  if (message.isStreaming === true) {
    const cached = idleStreamingAssistantDisplayCache.get(message);
    if (cached !== undefined) return cached;
    const stripped = stripLeakedAutofixPrAnswerJson(message.content);
    idleStreamingAssistantDisplayCache.set(message, stripped);
    return stripped;
  }
  const cached = settledAssistantDisplayCache.get(message);
  if (cached !== undefined) return cached;
  const stripped = stripLeakedAutofixPrAnswerJson(message.content);
  settledAssistantDisplayCache.set(message, stripped);
  return stripped;
}

const displayedTranscriptCache = new WeakMap<
  readonly Message[],
  readonly Message[]
>();
const displayedAssistantRowCache = new WeakMap<Message, Message>();

export function displayAutofixTranscriptMessages(
  messages: readonly Message[],
): readonly Message[] {
  const cachedTranscript = displayedTranscriptCache.get(messages);
  if (cachedTranscript !== undefined) return cachedTranscript;
  const stripAutofix = sessionUsesAutofixPr(messages);
  if (!stripAutofix) {
    displayedTranscriptCache.set(messages, messages);
    return messages;
  }
  let changed = false;
  const displayed = messages.map((message) => {
    if (message.role !== 'assistant') return message;
    let next = displayedAssistantRowCache.get(message);
    if (next === undefined) {
      const content = displayAssistantContent(message, { stripAutofix: true });
      next = content === message.content ? message : { ...message, content };
      displayedAssistantRowCache.set(message, next);
    }
    if (next !== message) changed = true;
    return next;
  });
  const result = changed ? displayed : messages;
  displayedTranscriptCache.set(messages, result);
  return result;
}
