/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { openNoFollowWithParentIdentity } from '@qwen-code/qwen-code-core/noFollowOpen';

export const DEFAULT_FORK_HANDOFF_MAX_BYTES = 16 * 1024;
export const MIN_FORK_HANDOFF_BYTES = 512;
export const MAX_FORK_HANDOFF_BYTES = 32 * 1024;
export const MAX_FORK_SOURCE_READ_BYTES = 2 * 1024 * 1024;
export const MAX_FORK_SOURCE_LINE_BYTES = 256 * 1024;

const HEAD_METADATA_READ_BYTES = 32 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_EXCERPT_TURNS = 20;

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Intentional control-character patterns for input validation and ANSI/Bidi stripping.
/* eslint-disable no-control-regex */
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const UNSAFE_CONTROL_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
/* eslint-enable no-control-regex */
const REDACTED_MARKER = '[REDACTED]';

const SKIPPED_USER_SUBTYPES = new Set([
  'notification',
  'cron',
  'agent_mention',
  'agent_message',
  'slash_command',
  'user_text_elements',
]);

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

function redactPemPrivateKeyBlocks(text: string): {
  text: string;
  count: number;
} {
  let cursor = 0;
  let out = '';
  let count = 0;
  for (;;) {
    PEM_BEGIN_RE.lastIndex = cursor;
    const begin = PEM_BEGIN_RE.exec(text);
    if (!begin) break;
    PEM_END_RE.lastIndex = begin.index + begin[0].length;
    const end = PEM_END_RE.exec(text);
    if (!end) break;
    out += text.slice(cursor, begin.index) + REDACTED_MARKER;
    cursor = end.index + end[0].length;
    count += 1;
  }
  if (count === 0) return { text, count: 0 };
  return { text: out + text.slice(cursor), count };
}

const BENIGN_QUOTED_PROSE_LEAD_WORDS = new Set([
  'must',
  'should',
  'need',
  'needs',
  'can',
  'cannot',
  'may',
  'might',
  'will',
  'would',
  'could',
  'is',
  'are',
  'was',
  'were',
  'do',
  'does',
  'did',
  'has',
  'have',
  'had',
  'minimum',
  'maximum',
  'example',
  'please',
  'never',
  'always',
  'only',
  'use',
  'avoid',
  'ensure',
  'keep',
  'note',
]);

function isBenignQuotedProse(value: string): boolean {
  if (value.length > 16 || /[^A-Za-z\s]/.test(value)) {
    return false;
  }
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (words.length < 3) {
    return false;
  }
  return BENIGN_QUOTED_PROSE_LEAD_WORDS.has((words[0] ?? '').toLowerCase());
}

const HANDOFF_SECRET_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  replace: (...args: string[]) => string;
}> = [
  {
    pattern:
      /\b((?:proxy-)?authorization[ \t]*[:=][ \t]*)(["'`])((?:\\.|(?!\2)[^\\\n])*)\2/gi,
    replace: (fullMatch, prefix, quote, value) =>
      value === REDACTED_MARKER
        ? fullMatch
        : `${prefix}${quote}${REDACTED_MARKER}${quote}`,
  },
  {
    pattern:
      /\b((?:proxy-)?authorization[ \t]*[:=][ \t]*(?:bearer|basic|token)[ \t]+)([^\s'",;]+)/gi,
    replace: (_m, prefix) => `${prefix}${REDACTED_MARKER}`,
  },
  {
    pattern: /\b(bearer[ \t]+)([A-Za-z0-9._~+/=-]{8,})/gi,
    replace: (_m, prefix) => `${prefix}${REDACTED_MARKER}`,
  },
  {
    pattern: /([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s:@?#]+):([^/\s@?#]+)@/gi,
    replace: (_m, scheme) => `${scheme}${REDACTED_MARKER}:${REDACTED_MARKER}@`,
  },
  {
    pattern:
      /\b(?:sk-(?:proj-|ant-[a-z0-9-]+-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
    replace: () => REDACTED_MARKER,
  },
  {
    pattern:
      /(\b[A-Z0-9_]*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD|COOKIE|SESSION_TOKEN)\b[ \t]*[:=][ \t]*)(["'`])((?:\\.|(?!\2)[^\\\n])*)\2/gi,
    replace: (fullMatch, prefix, quote, value) =>
      value === REDACTED_MARKER || isBenignQuotedProse(value)
        ? fullMatch
        : `${prefix}${quote}${REDACTED_MARKER}${quote}`,
  },
  {
    pattern:
      /(\b[A-Z0-9_]*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD|COOKIE|SESSION_TOKEN)\b[ \t]*[:=][ \t]*)(?!["'`])([^\s"'`;,\n]{6,})/gi,
    replace: (fullMatch, prefix, value) =>
      value === REDACTED_MARKER ? fullMatch : `${prefix}${REDACTED_MARKER}`,
  },
];

const SPLIT_KEY_SUFFIX_RE =
  /(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|session[_-]?token|password|passwd|pwd|secret|token|cookie)$/i;
const AUTH_KEY_RE = /^(?:proxy-)?authorization$/i;
const AUTH_SCHEME_ONLY_RE = /^(?:bearer|basic|token)$/i;
const VALUE_LINE_RE =
  /^([ \t]*)(["']?)([^\s"',;]{6,})(["']?)([ \t]*[,;\]}]*[ \t]*(?:#.*|\/\/.*)?[ \t]*)$/;
const AUTH_VALUE_LINE_RE =
  /^([ \t]*)(?:(?:bearer|basic|token)[ \t]+)?(["']?)([^\s"',;]{6,})(["']?)([ \t]*[,;\]}]*[ \t]*(?:#.*|\/\/.*)?[ \t]*)$/i;
const AUTH_MASK_TOKEN_RE = /\uE000(\d+)\uE001/g;

interface SplitValueKeyLine {
  auth: boolean;
  rest: string;
  prefix: string;
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizeSplitKey(raw: string): string | null {
  let key = raw.trim();
  let changed = true;
  while (changed) {
    changed = false;
    if (key.startsWith('-') && (key.length === 1 || /\s/.test(key[1] ?? ''))) {
      key = key.slice(1).trimStart();
      changed = true;
      continue;
    }
    const prefix = key.match(/^(?:export|set|env)[ \t]+/i);
    if (prefix) {
      key = key.slice(prefix[0].length).trimStart();
      changed = true;
      continue;
    }
    const heading = key.match(/^#{1,6}[ \t]+/);
    if (heading) {
      key = key.slice(heading[0].length).trimStart();
      changed = true;
      continue;
    }
    const quotePrefix = key.match(/^>+[ \t]*/);
    if (quotePrefix) {
      key = key.slice(quotePrefix[0].length).trimStart();
      changed = true;
      continue;
    }
    const bullet = key.match(/^(?:\*|\+|\d+[.)])[ \t]+/);
    if (bullet) {
      key = key.slice(bullet[0].length).trimStart();
      changed = true;
      continue;
    }
    for (const marker of ['**', '__', '*', '_']) {
      if (
        key.length > marker.length * 2 &&
        key.startsWith(marker) &&
        key.endsWith(marker)
      ) {
        key = key.slice(marker.length, key.length - marker.length).trim();
        changed = true;
      }
    }
    if (changed) continue;
  }
  key = key.trim();
  if (!key) return null;
  const bracket = key.match(/\[[ \t]*(["']?)([^\]"']+)\1[ \t]*\]$/);
  if (bracket) {
    const bracketPrefix = key
      .slice(0, key.length - bracket[0].length)
      .trimEnd();
    if (/[ \t]/.test(bracketPrefix)) return null;
    key = bracket[2]!.trim();
  } else {
    if (/[ \t]/.test(key)) return null;
    key = stripWrappingQuotes(key);
    const dot = key.lastIndexOf('.');
    if (dot >= 0) key = key.slice(dot + 1);
    key = stripWrappingQuotes(key.trim());
  }
  if (!/^[A-Za-z0-9_-]+$/.test(key)) return null;
  return key;
}

function isAuthSchemeOnlyLine(line: string): boolean {
  const withoutComment = line
    .trim()
    .replace(/[ \t]+(?:#.*|\/\/.*)$/, '')
    .trim();
  return AUTH_SCHEME_ONLY_RE.test(stripWrappingQuotes(withoutComment));
}

function parseSplitValueKeyLine(line: string): SplitValueKeyLine | null {
  if (!line.includes(':') && !line.includes('=')) return null;
  const leadLen = line.match(/^[ \t]*/)?.[0].length ?? 0;
  if (leadLen >= line.length) return null;
  const sepAbs = Math.max(line.lastIndexOf(':'), line.lastIndexOf('='));
  if (sepAbs <= leadLen) return null;
  const key = normalizeSplitKey(line.slice(leadLen, sepAbs));
  if (!key) return null;
  const auth = AUTH_KEY_RE.test(key);
  if (!auth && !SPLIT_KEY_SUFFIX_RE.test(key)) return null;
  const rest = line.slice(sepAbs + 1).trim();
  if (auth) {
    const restWithoutComment = rest.replace(/[ \t]+(?:#.*|\/\/.*)$/, '').trim();
    if (
      rest !== '' &&
      !AUTH_SCHEME_ONLY_RE.test(stripWrappingQuotes(restWithoutComment))
    ) {
      return null;
    }
  } else if (rest !== '') {
    return null;
  }
  return { auth, rest, prefix: `${line.slice(0, sepAbs + 1)} ` };
}

function nextNonBlankLineIndex(lines: string[], start: number): number {
  for (let i = start; i < lines.length; i += 1) {
    if ((lines[i] ?? '').trim() !== '') return i;
  }
  return -1;
}

function redactSplitValueCredentials(text: string): {
  text: string;
  count: number;
} {
  const input = text.split('\n');
  const output: string[] = [];
  let count = 0;
  let i = 0;

  while (i < input.length) {
    const line = input[i] ?? '';
    const keyLine = parseSplitValueKeyLine(line);
    if (!keyLine) {
      output.push(line);
      i += 1;
      continue;
    }

    if (keyLine.auth) {
      let valueIndex = nextNonBlankLineIndex(input, i + 1);
      while (valueIndex >= 0 && isAuthSchemeOnlyLine(input[valueIndex] ?? '')) {
        valueIndex = nextNonBlankLineIndex(input, valueIndex + 1);
      }
      if (valueIndex < 0) {
        output.push(line);
        i += 1;
        continue;
      }
      const valueMatch = (input[valueIndex] ?? '').match(AUTH_VALUE_LINE_RE);
      if (!valueMatch) {
        output.push(line);
        i += 1;
        continue;
      }
      const value = valueMatch[3] ?? '';
      output.push(`${keyLine.prefix}${REDACTED_MARKER}`);
      if (value !== REDACTED_MARKER) count += 1;
      i = valueIndex + 1;
      continue;
    }

    const valueIndex = nextNonBlankLineIndex(input, i + 1);
    if (valueIndex < 0) {
      output.push(line);
      i += 1;
      continue;
    }
    const valueMatch = (input[valueIndex] ?? '').match(VALUE_LINE_RE);
    const value = valueMatch?.[3] ?? '';
    if (!valueMatch || value === REDACTED_MARKER) {
      output.push(line);
      i += 1;
      continue;
    }
    for (let k = i; k < valueIndex; k += 1) {
      output.push(input[k] ?? '');
    }
    const [, indent = '', openQuote = '', , closeQuote = '', trailing = ''] =
      valueMatch;
    output.push(
      `${indent}${openQuote}${REDACTED_MARKER}${closeQuote}${trailing}`,
    );
    count += 1;
    i = valueIndex + 1;
  }

  return count > 0 ? { text: output.join('\n'), count } : { text, count: 0 };
}

function redactLogLinePreservingMarkers(line: string): string {
  const masked: string[] = [];
  const maskedLine = line.replace(
    /((?:proxy-)?authorization)(?=[ \t]*[:=][ \t]*\[REDACTED\])/gi,
    (match) => {
      const token = `\uE000${masked.length}\uE001`;
      masked.push(match);
      return token;
    },
  );
  let redacted = redactLogCredentials(maskedLine);
  if (masked.length > 0) {
    redacted = redacted.replace(
      AUTH_MASK_TOKEN_RE,
      (match, index: string) => masked[Number(index)] ?? match,
    );
  }
  return redacted;
}

export type ManagedForkDeliveryMode = 'draft' | 'submit';

export type ManagedTargetWorkspaceMatchReason =
  | 'exact_path'
  | 'display_name'
  | 'default'
  | 'none';

export interface ManagedForkWorkspaceOption {
  workspaceId: string;
  displayName: string;
  state: string;
  canCreateSession: boolean;
  defaultCwdRelative: string;
  canSelectDirectory: boolean;
  localPath?: string;
}

export interface LocalSessionForkStats {
  sourceFileBytes: number;
  scannedBytes: number;
  sourceWindowed: boolean;
  totalMessages: number;
  includedMessages: number;
  omittedMessages: number;
  omittedToolResults: number;
  omittedBinaryParts: number;
  skippedOversizedLines: number;
  skippedMalformedLines: number;
  redactedCount: number;
  truncated: boolean;
  handoffBytes: number;
  handoffSerializedBytes: number;
  maxBytes: number;
  maxAllowedBytes: number;
}

export interface LocalSessionForkExtraction {
  suggestedTitle: string;
  handoffPrompt: string;
  gitBranch?: string;
  cwd?: string;
  stats: LocalSessionForkStats;
}

export interface ExtractLocalSessionForkOptions {
  chatsDir: string;
  sessionId: string;
  maxBytes?: number;
  maxSourceReadBytes?: number;
  maxLineBytes?: number;
  maxTurns?: number;
  openFile?: (filePath: string) => Promise<FileHandle>;
}

export class ManagedLocalForkError extends Error {
  readonly code: string;
  readonly status: number;
  readonly upstreamStatus?: number;

  constructor(
    code: string,
    status: number,
    message: string,
    upstreamStatus?: number,
  ) {
    super(message);
    this.name = 'ManagedLocalForkError';
    this.code = code;
    this.status = status;
    this.upstreamStatus = upstreamStatus;
  }
}

export function isValidForkSessionId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SAFE_SESSION_ID_RE.test(value) &&
    !value.includes('..')
  );
}

export function sanitizeHandoffControlChars(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(UNSAFE_CONTROL_RE, '');
}

export function redactHandoffText(raw: string): {
  text: string;
  redactedCount: number;
} {
  let text = sanitizeHandoffControlChars(raw);
  let redactedCount = 0;
  const pem = redactPemPrivateKeyBlocks(text);
  if (pem.count > 0) {
    redactedCount += pem.count;
    text = pem.text;
  }
  const split = redactSplitValueCredentials(text);
  if (split.count > 0) {
    redactedCount += split.count;
    text = split.text;
  }

  for (const { pattern, replace } of HANDOFF_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, (...args: unknown[]) => {
      const strArgs = args.filter((a): a is string => typeof a === 'string');
      const fullMatch = strArgs[0] ?? '';
      const replacement = replace(...strArgs);
      if (replacement !== fullMatch) {
        redactedCount += 1;
      }
      return replacement;
    });
  }

  const markerCount = (value: string): number =>
    value.match(/\[REDACTED\]/g)?.length ?? 0;
  text = text
    .split('\n')
    .map((line) => {
      const afterLogRedact = redactLogLinePreservingMarkers(line);
      if (afterLogRedact === line) return line;
      const normalized = afterLogRedact.replace(/<redacted>/g, REDACTED_MARKER);
      if (normalized === line) return line;
      redactedCount += Math.max(0, markerCount(normalized) - markerCount(line));
      return normalized;
    })
    .join('\n');

  return { text, redactedCount };
}

export function jsonSerializedByteLength(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8');
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function truncateToSerializedBudget(
  text: string,
  maxSerializedBytes: number,
  suffix = '… [truncated]',
): { text: string; truncated: boolean } {
  if (jsonSerializedByteLength(text) <= maxSerializedBytes) {
    return { text, truncated: false };
  }
  const effectiveSuffix =
    jsonSerializedByteLength(suffix) <= maxSerializedBytes ? suffix : '';
  let low = 0;
  let high = text.length;
  let best = '';
  while (low <= high) {
    const mid = (low + high) >>> 1;
    let cut = mid;
    if (
      cut > 0 &&
      cut < text.length &&
      isHighSurrogate(text.charCodeAt(cut - 1)) &&
      isLowSurrogate(text.charCodeAt(cut))
    ) {
      cut -= 1;
    }
    const candidate = `${text.slice(0, cut).trimEnd()}${effectiveSuffix}`;
    if (jsonSerializedByteLength(candidate) <= maxSerializedBytes) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (jsonSerializedByteLength(best) > maxSerializedBytes) {
    return { text: '', truncated: true };
  }
  return { text: best, truncated: true };
}

interface ParsedTurn {
  index: number;
  role: 'user' | 'assistant';
  text: string;
  timestamp?: string;
}

interface ParseAccumulator {
  customTitle?: string;
  gitBranch?: string;
  cwd?: string;
  openingObjective?: string;
  turns: ParsedTurn[];
  nextIndex: number;
  omittedToolResults: number;
  omittedBinaryParts: number;
  skippedOversizedLines: number;
  skippedMalformedLines: number;
  redactedCount: number;
}

function extractRecordParts(
  record: Record<string, unknown>,
  role: 'user' | 'assistant',
  acc: ParseAccumulator,
): string {
  const message = record['message'];
  if (!message || typeof message !== 'object') {
    return '';
  }
  const parts = (message as Record<string, unknown>)['parts'];
  if (!Array.isArray(parts)) {
    return '';
  }
  const texts: string[] = [];
  const toolNames: string[] = [];
  const seenTools = new Set<string>();
  let binaryCount = 0;

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const obj = part as Record<string, unknown>;
    if (role === 'assistant' && obj['thought'] === true) {
      continue;
    }
    if (typeof obj['text'] === 'string' && obj['text'].trim().length > 0) {
      texts.push(obj['text'].trim());
      continue;
    }
    if (obj['inlineData'] !== undefined || obj['fileData'] !== undefined) {
      binaryCount += 1;
      acc.omittedBinaryParts += 1;
      continue;
    }
    if (
      role === 'assistant' &&
      obj['functionCall'] &&
      typeof obj['functionCall'] === 'object'
    ) {
      const name = (obj['functionCall'] as Record<string, unknown>)['name'];
      if (
        typeof name === 'string' &&
        name.trim().length > 0 &&
        !seenTools.has(name)
      ) {
        seenTools.add(name);
        toolNames.push(name.trim());
      }
    }
  }

  if (toolNames.length > 0) {
    texts.push(`[Used tools: ${toolNames.slice(0, 8).join(', ')}]`);
  }
  if (texts.length === 0 && binaryCount > 0) {
    texts.push(
      binaryCount === 1
        ? '[Omitted binary/image attachment]'
        : `[Omitted ${binaryCount} binary/image attachments]`,
    );
  }
  return texts.join('\n').trim();
}

function consumeParsedLine(
  line: string,
  acc: ParseAccumulator,
  mode: 'head' | 'body',
  captureOpeningObjective = true,
): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    acc.skippedMalformedLines += 1;
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    acc.skippedMalformedLines += 1;
    return;
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record['gitBranch'] === 'string' && record['gitBranch'].trim()) {
    const redactedBranch = redactHandoffText(record['gitBranch'].trim());
    const cleanBranch = redactedBranch.text.replace(/\s+/g, ' ').trim();
    if (cleanBranch && cleanBranch !== acc.gitBranch) {
      acc.redactedCount += redactedBranch.redactedCount;
      acc.gitBranch = cleanBranch;
    }
  }
  if (typeof record['cwd'] === 'string' && record['cwd'].trim()) {
    acc.cwd = record['cwd'].trim();
  }

  const type = record['type'];
  const subtype =
    typeof record['subtype'] === 'string' ? record['subtype'] : undefined;

  if (type === 'system' && subtype === 'custom_title') {
    const payload = record['systemPayload'];
    let rawTitle: string | undefined;
    if (
      payload &&
      typeof payload === 'object' &&
      typeof (payload as Record<string, unknown>)['title'] === 'string'
    ) {
      rawTitle = (payload as Record<string, unknown>)['title'] as string;
    } else if (typeof record['title'] === 'string') {
      rawTitle = record['title'];
    }
    if (rawTitle && rawTitle.trim().length > 0) {
      const redacted = redactHandoffText(rawTitle.trim());
      acc.redactedCount += redacted.redactedCount;
      acc.customTitle = redacted.text.replace(/\s+/g, ' ').trim();
    }
    return;
  }

  if (type === 'tool_result') {
    if (mode === 'body') {
      acc.omittedToolResults += 1;
    }
    return;
  }

  if (type === 'user') {
    if (subtype && SKIPPED_USER_SUBTYPES.has(subtype)) {
      return;
    }
    const rawText = extractRecordParts(record, 'user', acc);
    if (!rawText) return;
    const redacted = redactHandoffText(rawText);
    acc.redactedCount += redacted.redactedCount;
    const cleanText = redacted.text.trim();
    if (!cleanText) return;
    if (captureOpeningObjective && acc.openingObjective === undefined) {
      acc.openingObjective = cleanText;
    }
    if (mode === 'body') {
      acc.turns.push({
        index: acc.nextIndex++,
        role: 'user',
        text: cleanText,
        timestamp:
          typeof record['timestamp'] === 'string'
            ? record['timestamp']
            : undefined,
      });
    }
    return;
  }

  if (type === 'assistant' && mode === 'body') {
    const rawText = extractRecordParts(record, 'assistant', acc);
    if (!rawText) return;
    const redacted = redactHandoffText(rawText);
    acc.redactedCount += redacted.redactedCount;
    const cleanText = redacted.text.trim();
    if (!cleanText) return;
    acc.turns.push({
      index: acc.nextIndex++,
      role: 'assistant',
      text: cleanText,
      timestamp:
        typeof record['timestamp'] === 'string'
          ? record['timestamp']
          : undefined,
    });
  }
}

async function scanHandleRange(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
  options: {
    maxLineBytes: number;
    skipFirstPartialLine: boolean;
    dropTrailingPartialLine: boolean;
    onLine: (line: string) => void;
    onOversizedLine: () => void;
  },
): Promise<number> {
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let pos = startOffset;
  let totalRead = 0;
  let lineBuffers: Buffer[] = [];
  let lineBytes = 0;
  let skippingLeading = options.skipFirstPartialLine;
  let discardingOversized = false;

  const flushLine = () => {
    if (skippingLeading) {
      skippingLeading = false;
      lineBuffers = [];
      lineBytes = 0;
      discardingOversized = false;
      return;
    }
    if (discardingOversized) {
      options.onOversizedLine();
      lineBuffers = [];
      lineBytes = 0;
      discardingOversized = false;
      return;
    }
    if (lineBytes > 0) {
      const merged =
        lineBuffers.length === 1 ? lineBuffers[0]! : Buffer.concat(lineBuffers);
      options.onLine(merged.toString('utf8'));
    }
    lineBuffers = [];
    lineBytes = 0;
  };

  while (pos < endOffset) {
    const toRead = Math.min(chunk.length, endOffset - pos);
    const { bytesRead } = await handle.read(chunk, 0, toRead, pos);
    if (bytesRead <= 0) break;
    pos += bytesRead;
    totalRead += bytesRead;

    let sliceStart = 0;
    while (sliceStart < bytesRead) {
      const nlIndex = chunk.indexOf(0x0a, sliceStart);
      const segmentEnd =
        nlIndex !== -1 && nlIndex < bytesRead ? nlIndex : bytesRead;
      const segmentLen = segmentEnd - sliceStart;

      if (!skippingLeading && !discardingOversized && segmentLen > 0) {
        if (lineBytes + segmentLen > options.maxLineBytes) {
          discardingOversized = true;
          lineBuffers = [];
          lineBytes = 0;
        } else {
          const copy = Buffer.allocUnsafe(segmentLen);
          chunk.copy(copy, 0, sliceStart, segmentEnd);
          lineBuffers.push(copy);
          lineBytes += segmentLen;
        }
      }

      if (nlIndex !== -1 && nlIndex < bytesRead) {
        flushLine();
        sliceStart = nlIndex + 1;
      } else {
        sliceStart = bytesRead;
      }
    }
  }

  if (
    !options.dropTrailingPartialLine &&
    (lineBytes > 0 || discardingOversized)
  ) {
    flushLine();
  }
  return totalRead;
}

async function isPrecededByNewline(
  handle: FileHandle,
  offset: number,
): Promise<boolean> {
  if (offset <= 0) return true;
  const probe = Buffer.allocUnsafe(1);
  const { bytesRead } = await handle.read(probe, 0, 1, offset - 1);
  return bytesRead === 1 && probe[0] === 0x0a;
}

function sliceTextSafely(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = maxChars;
  if (
    cut > 0 &&
    isHighSurrogate(text.charCodeAt(cut - 1)) &&
    isLowSurrogate(text.charCodeAt(cut))
  ) {
    cut -= 1;
  }
  return text.slice(0, cut);
}

function formatFallbackSessionId(sessionId: string): string {
  const markerIndex = sessionId.indexOf(REDACTED_MARKER);
  if (markerIndex === -1) {
    return sessionId.slice(0, 8);
  }
  const head = sliceTextSafely(
    sessionId.slice(0, markerIndex),
    24 - REDACTED_MARKER.length,
  );
  return `${head}${REDACTED_MARKER}`;
}

function buildSuggestedTitle(sessionId: string, acc: ParseAccumulator): string {
  const raw =
    acc.customTitle ||
    acc.openingObjective?.split('\n')[0]?.trim() ||
    acc.turns
      .find((turn) => turn.role === 'user')
      ?.text.split('\n')[0]
      ?.trim();
  if (!raw) {
    return `Fork of ${formatFallbackSessionId(sessionId)}`;
  }
  const singleLine = sanitizeHandoffControlChars(raw)
    .replace(/\s+/g, ' ')
    .trim();
  if (!singleLine) {
    return `Fork of ${formatFallbackSessionId(sessionId)}`;
  }
  if (singleLine.length <= 72) {
    return singleLine;
  }
  return `${sliceTextSafely(singleLine, 69).trimEnd()}...`;
}

function formatTurnEntry(turn: ParsedTurn): string {
  const speaker = turn.role === 'user' ? 'User' : 'Assistant';
  return `### ${speaker}\n${turn.text}`;
}

function buildBoundedHandoffPrompt(options: {
  sessionId: string;
  suggestedTitle: string;
  acc: ParseAccumulator;
  sourceWindowed: boolean;
  maxBytes: number;
  maxTurns: number;
}): {
  handoffPrompt: string;
  includedMessages: number;
  omittedMessages: number;
  truncated: boolean;
  handoffBytes: number;
  handoffSerializedBytes: number;
} {
  const { sessionId, suggestedTitle, acc, sourceWindowed, maxBytes, maxTurns } =
    options;
  const headerLines = [
    `[Context handoff forked read-only from local session ${sessionId}. The original local session remains untouched.]`,
    `Source title: ${suggestedTitle}`,
  ];
  if (acc.gitBranch) {
    const redactedBranch = redactHandoffText(acc.gitBranch)
      .text.replace(/\s+/g, ' ')
      .trim();
    if (redactedBranch) {
      headerLines.push(`Source branch: ${redactedBranch}`);
    }
  }
  headerLines.push(
    'Continue working from the concise recent context below. Raw tool outputs, thinking traces, binary attachments, and detected credentials were omitted or redacted.',
  );
  const header = headerLines.join('\n');

  let truncated =
    sourceWindowed ||
    acc.skippedOversizedLines > 0 ||
    acc.turns.length > maxTurns;

  const candidateTurns = acc.turns.slice(-maxTurns);
  const omittedBeforeWindow = Math.max(
    0,
    acc.turns.length - candidateTurns.length,
  );

  const selectedReversed: Array<{ index: number; rendered: string }> = [];
  let droppedInWindow = 0;

  // Reserve a small tail budget so a truncation notice can always fit inside
  // the strict serialized-byte ceiling.
  const footerReserve = 128;
  const baseOverhead = jsonSerializedByteLength(`${header}\n\n`);
  const effectiveTurnBudget = Math.max(
    0,
    maxBytes - baseOverhead - footerReserve,
  );
  let usedTurnBudget = 0;

  for (let i = candidateTurns.length - 1; i >= 0; i -= 1) {
    const turn = candidateTurns[i]!;
    const rendered = formatTurnEntry(turn);
    const separatorBytes = selectedReversed.length > 0 ? 4 : 0;
    const entryBytes = jsonSerializedByteLength(rendered) + separatorBytes;

    if (usedTurnBudget + entryBytes <= effectiveTurnBudget) {
      selectedReversed.push({ index: turn.index, rendered });
      usedTurnBudget += entryBytes;
      continue;
    }

    const remaining = effectiveTurnBudget - usedTurnBudget - separatorBytes;
    if (remaining >= 140) {
      const prefix = `### ${turn.role === 'user' ? 'User' : 'Assistant'}\n`;
      const prefixBytes = jsonSerializedByteLength(prefix);
      const clipped = truncateToSerializedBudget(
        turn.text,
        Math.max(40, remaining - prefixBytes),
      );
      if (clipped.text) {
        selectedReversed.push({
          index: turn.index,
          rendered: `${prefix}${clipped.text}`,
        });
        usedTurnBudget +=
          jsonSerializedByteLength(`${prefix}${clipped.text}`) + separatorBytes;
        truncated = true;
        droppedInWindow += i;
        break;
      }
    }

    truncated = true;
    droppedInWindow += i + 1;
    break;
  }

  const selected = selectedReversed.reverse();
  const includedMessages = selected.length;
  const omittedMessages = omittedBeforeWindow + droppedInWindow;

  const sections: string[] = [header];

  // Include an excerpt of the opening objective when it fell outside the
  // selected recent tail and remaining budget permits.
  const firstSelectedIndex = selected[0]?.index;
  const openingMissing =
    Boolean(acc.openingObjective) &&
    (sourceWindowed ||
      firstSelectedIndex === undefined ||
      firstSelectedIndex > 0);
  if (openingMissing && acc.openingObjective) {
    const draftBody = selected.map((entry) => entry.rendered).join('\n\n');
    const usedSoFar = jsonSerializedByteLength(
      draftBody ? `${header}\n\n${draftBody}` : header,
    );
    const spare = maxBytes - usedSoFar - footerReserve;
    if (spare >= 160) {
      const goalPrefix = '## Initial Goal\n';
      const clippedGoal = truncateToSerializedBudget(
        acc.openingObjective,
        Math.min(1024, spare - jsonSerializedByteLength(goalPrefix) - 8),
      );
      if (clippedGoal.text) {
        sections.push(`${goalPrefix}${clippedGoal.text}`);
        if (clippedGoal.truncated) truncated = true;
      }
    }
  }

  if (selected.length > 0) {
    sections.push(
      `## Recent Context\n${selected.map((entry) => entry.rendered).join('\n\n')}`,
    );
  } else {
    sections.push(
      '## Recent Context\n(No user or assistant text messages were extracted from this local session.)',
    );
  }

  if (truncated || acc.omittedToolResults > 0 || acc.redactedCount > 0) {
    const notes: string[] = [];
    if (truncated) notes.push('bounded truncation applied');
    if (omittedMessages > 0)
      notes.push(`${omittedMessages} earlier messages omitted`);
    if (acc.omittedToolResults > 0) {
      notes.push(`${acc.omittedToolResults} tool outputs stripped`);
    }
    if (acc.redactedCount > 0) {
      notes.push(`${acc.redactedCount} secrets redacted`);
    }
    const candidate = `${sections.join('\n\n')}\n\n[Summary notes: ${notes.join('; ')}.]`;
    if (jsonSerializedByteLength(candidate) <= maxBytes) {
      sections.push(`[Summary notes: ${notes.join('; ')}.]`);
    }
  }

  let handoffPrompt = sections.join('\n\n');
  if (jsonSerializedByteLength(handoffPrompt) > maxBytes) {
    const clipped = truncateToSerializedBudget(handoffPrompt, maxBytes);
    handoffPrompt = clipped.text;
    truncated = true;
  }

  const handoffBytes = Buffer.byteLength(handoffPrompt, 'utf8');
  const handoffSerializedBytes = jsonSerializedByteLength(handoffPrompt);

  return {
    handoffPrompt,
    includedMessages,
    omittedMessages,
    truncated,
    handoffBytes,
    handoffSerializedBytes,
  };
}

export async function openRegularTranscriptReadOnly(
  chatsDir: string,
  sessionId: string,
  customOpen?: (filePath: string) => Promise<FileHandle>,
): Promise<{ handle: FileHandle; fileSize: number; filePath: string }> {
  if (!isValidForkSessionId(sessionId)) {
    throw new ManagedLocalForkError(
      'invalid_session_id',
      400,
      'Invalid local session ID.',
    );
  }
  const normalizedChatsDir = path.resolve(chatsDir);
  const filePath = path.join(normalizedChatsDir, `${sessionId}.jsonl`);
  if (path.dirname(filePath) !== normalizedChatsDir) {
    throw new ManagedLocalForkError(
      'invalid_session_id',
      400,
      'Invalid local session path.',
    );
  }

  let handle: FileHandle;
  try {
    handle = customOpen
      ? await customOpen(filePath)
      : await openNoFollowWithParentIdentity(filePath, { nonBlocking: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ManagedLocalForkError(
        'session_not_found',
        404,
        `Local session '${sessionId}' was not found in the selected workspace.`,
      );
    }
    if (
      code === 'ELOOP' ||
      code === 'EUNVERIFIABLE' ||
      code === 'EISDIR' ||
      code === 'ENXIO'
    ) {
      throw new ManagedLocalForkError(
        'invalid_source_session',
        400,
        'Source session transcript must be a regular non-symlink file.',
      );
    }
    throw new ManagedLocalForkError(
      'source_read_failed',
      500,
      'Failed to open local session transcript for read-only extraction.',
    );
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close().catch(() => {});
      throw new ManagedLocalForkError(
        'invalid_source_session',
        400,
        'Source session transcript must be a regular file.',
      );
    }
    return { handle, fileSize: stat.size, filePath };
  } catch (error) {
    if (error instanceof ManagedLocalForkError) {
      throw error;
    }
    await handle.close().catch(() => {});
    throw new ManagedLocalForkError(
      'source_read_failed',
      500,
      'Failed to inspect local session transcript.',
    );
  }
}

export async function extractLocalSessionForkSummary(
  options: ExtractLocalSessionForkOptions,
): Promise<LocalSessionForkExtraction> {
  const maxBytes = Math.min(
    MAX_FORK_HANDOFF_BYTES,
    Math.max(
      MIN_FORK_HANDOFF_BYTES,
      options.maxBytes ?? DEFAULT_FORK_HANDOFF_MAX_BYTES,
    ),
  );
  const maxSourceReadBytes = Math.min(
    MAX_FORK_SOURCE_READ_BYTES,
    Math.max(4096, options.maxSourceReadBytes ?? MAX_FORK_SOURCE_READ_BYTES),
  );
  const maxLineBytes = Math.min(
    MAX_FORK_SOURCE_LINE_BYTES,
    Math.max(1024, options.maxLineBytes ?? MAX_FORK_SOURCE_LINE_BYTES),
  );
  const maxTurns = Math.min(
    MAX_EXCERPT_TURNS,
    Math.max(1, options.maxTurns ?? MAX_EXCERPT_TURNS),
  );

  const { handle, fileSize } = await openRegularTranscriptReadOnly(
    options.chatsDir,
    options.sessionId,
    options.openFile,
  );

  const acc: ParseAccumulator = {
    turns: [],
    nextIndex: 0,
    omittedToolResults: 0,
    omittedBinaryParts: 0,
    skippedOversizedLines: 0,
    skippedMalformedLines: 0,
    redactedCount: 0,
  };

  let scannedBytes = 0;
  let sourceWindowed = false;

  try {
    if (fileSize <= maxSourceReadBytes) {
      scannedBytes = await scanHandleRange(handle, 0, fileSize, {
        maxLineBytes,
        skipFirstPartialLine: false,
        dropTrailingPartialLine: false,
        onLine: (line) => consumeParsedLine(line, acc, 'body', true),
        onOversizedLine: () => {
          acc.skippedOversizedLines += 1;
        },
      });
    } else {
      sourceWindowed = true;
      let tailStart = Math.max(0, fileSize - maxSourceReadBytes);
      if (tailStart > 0 && !(await isPrecededByNewline(handle, tailStart))) {
        const scan = Buffer.allocUnsafe(4096);
        let cursor = tailStart;
        while (cursor > 0) {
          const start = Math.max(0, cursor - scan.length);
          const toRead = cursor - start;
          let filled = 0;
          while (filled < toRead) {
            const { bytesRead } = await handle.read(
              scan,
              filled,
              toRead - filled,
              start + filled,
            );
            if (bytesRead <= 0) break;
            filled += bytesRead;
          }
          if (filled <= 0) break;
          const nl = scan.subarray(0, filled).lastIndexOf(0x0a);
          if (nl !== -1) {
            tailStart = start + nl + 1;
            break;
          }
          cursor = start;
          if (cursor === 0) {
            tailStart = 0;
            break;
          }
        }
      }
      const headEnd = Math.min(HEAD_METADATA_READ_BYTES, tailStart);
      const headRead = await scanHandleRange(handle, 0, headEnd, {
        maxLineBytes,
        skipFirstPartialLine: false,
        dropTrailingPartialLine: headEnd < fileSize,
        onLine: (line) => consumeParsedLine(line, acc, 'head', true),
        onOversizedLine: () => {
          acc.skippedOversizedLines += 1;
        },
      });
      const tailStartsAtLineBoundary =
        tailStart === 0 || (await isPrecededByNewline(handle, tailStart));
      const tailRead = await scanHandleRange(handle, tailStart, fileSize, {
        maxLineBytes,
        skipFirstPartialLine: tailStart > 0 && !tailStartsAtLineBoundary,
        dropTrailingPartialLine: false,
        onLine: (line) => consumeParsedLine(line, acc, 'body', false),
        onOversizedLine: () => {
          acc.skippedOversizedLines += 1;
        },
      });
      scannedBytes = headRead + tailRead;
    }
  } finally {
    await handle.close().catch(() => {
      // Read-only handle; closing is best-effort and must not mask extraction
      // results or earlier errors.
    });
  }

  const redactedSessionId = redactHandoffText(options.sessionId);
  acc.redactedCount += redactedSessionId.redactedCount;
  const safeSessionId =
    redactedSessionId.text.replace(/\s+/g, ' ').trim() || 'unknown';
  const suggestedTitle = buildSuggestedTitle(safeSessionId, acc);
  const built = buildBoundedHandoffPrompt({
    sessionId: safeSessionId,
    suggestedTitle,
    acc,
    sourceWindowed,
    maxBytes,
    maxTurns,
  });

  return {
    suggestedTitle,
    handoffPrompt: built.handoffPrompt,
    ...(acc.gitBranch ? { gitBranch: acc.gitBranch } : {}),
    ...(acc.cwd ? { cwd: acc.cwd } : {}),
    stats: {
      sourceFileBytes: fileSize,
      scannedBytes,
      sourceWindowed,
      totalMessages: acc.turns.length,
      includedMessages: built.includedMessages,
      omittedMessages: built.omittedMessages,
      omittedToolResults: acc.omittedToolResults,
      omittedBinaryParts: acc.omittedBinaryParts,
      skippedOversizedLines: acc.skippedOversizedLines,
      skippedMalformedLines: acc.skippedMalformedLines,
      redactedCount: acc.redactedCount,
      truncated: built.truncated,
      handoffBytes: built.handoffBytes,
      handoffSerializedBytes: built.handoffSerializedBytes,
      maxBytes,
      maxAllowedBytes: MAX_FORK_HANDOFF_BYTES,
    },
  };
}
