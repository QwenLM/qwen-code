/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Content, Part } from '@google/genai';
import { CompressionStatus } from '../../core/compression-status.js';
import type {
  ChatCompressionRecordPayload,
  ChatRecord,
  CustomTitleRecordPayload,
  TurnResultRecordPayload,
} from '../../services/chatRecordingService.js';
import {
  projectUserTranscriptForDisplay,
  stripGeneratedAttachmentTokens,
} from '../../utils/transcript-records.js';
import { validateManagedReaderFacingRecord } from '../managed-session-records.js';

export const MAX_IMPORTED_MESSAGE_BYTES = 2 * 1024 * 1024;
export const MAX_HOT_TOOL_RESULT_BYTES = 4 * 1024 * 1024;
export const MAX_TOOL_INPUT_BYTES = 4 * 1024;
export const MAX_TOOL_PREVIEW_BYTES = 8 * 1024;
export const MAX_TOOL_PREVIEW_LINES = 200;
export const MAX_TURN_INPUT_JSON_BYTES = 64 * 1024;
export const MAX_IMPORTED_TITLE_BYTES = 4 * 1024;
export const MAX_IMPORTED_ATTACHMENTS_PER_MESSAGE = 64;
export const MAX_ATTACHMENT_MIME_TYPE_BYTES = 128;
export const MAX_TOOL_IDENTIFIER_BYTES = 256;
export const MAX_HOT_OPEN_TOOL_CALLS_PER_TURN = 1024;
export const MAX_HOT_OPEN_TOOL_CALLS_BYTES = 1 * 1024 * 1024;
export const DEFAULT_MAX_TURN_DISPLAY_BYTES = 8 * 1024 * 1024;

const MAX_SHELL_PATH_BYTES = 8 * 1024;
const MAX_SHELL_LIST_ENTRIES = 32;
const MAX_SAFE_SHELL_INT = 9_007_199_254_740_991;
const PUBLIC_TURN_ENVELOPE_BYTES = 512;
const PUBLIC_USER_MSG_ENVELOPE_BYTES = 512;
const PUBLIC_ASSISTANT_MSG_ENVELOPE_BYTES = 640;
const PUBLIC_TOOL_CALL_OVERHEAD_BYTES = 768;
const PUBLIC_ATTACHMENT_OVERHEAD_BYTES = 200;
const PUBLIC_TOOL_RESULT_ENVELOPE_BYTES = 1024;
const MAX_PACKED_PUBLIC_EXTRA_BYTES = 0x3ffff * 64;
const MAX_ESTIMATED_PUBLIC_FUNCTION_CALLS = Math.ceil(
  MAX_PACKED_PUBLIC_EXTRA_BYTES / PUBLIC_TOOL_CALL_OVERHEAD_BYTES,
);

export function estimateRecordPublicExtraBytes(
  record: {
    readonly type: string;
    readonly subtype?: string;
    readonly message?: { readonly parts?: readonly unknown[] };
  },
  approxPerFragment: number,
): number {
  if (record.type === 'user') {
    if (
      record.subtype !== undefined &&
      record.subtype !== 'mid_turn_user_message'
    ) {
      return 0;
    }
    const parts = record.message?.parts ?? [];
    let attachmentCount = 0;
    for (const part of parts) {
      if (
        isPlainObject(part) &&
        (isPlainObject(part['inlineData']) || isPlainObject(part['fileData']))
      ) {
        attachmentCount += 1;
        if (attachmentCount >= MAX_IMPORTED_ATTACHMENTS_PER_MESSAGE) break;
      }
    }
    const attachmentBytes = attachmentCount * PUBLIC_ATTACHMENT_OVERHEAD_BYTES;
    if (record.subtype === undefined) {
      const turnInputCopy = Math.min(
        MAX_TURN_INPUT_JSON_BYTES,
        approxPerFragment + attachmentBytes + 256,
      );
      return (
        PUBLIC_TURN_ENVELOPE_BYTES +
        PUBLIC_USER_MSG_ENVELOPE_BYTES +
        turnInputCopy +
        attachmentBytes
      );
    }
    return PUBLIC_USER_MSG_ENVELOPE_BYTES + attachmentBytes;
  }
  if (record.type === 'assistant' && record.subtype === undefined) {
    const parts = record.message?.parts ?? [];
    let functionCallCount = 0;
    for (const part of parts) {
      if (isPlainObject(part) && isPlainObject(part['functionCall'])) {
        functionCallCount += 1;
        if (functionCallCount >= MAX_ESTIMATED_PUBLIC_FUNCTION_CALLS) break;
      }
    }
    return (
      PUBLIC_ASSISTANT_MSG_ENVELOPE_BYTES +
      functionCallCount * PUBLIC_TOOL_CALL_OVERHEAD_BYTES
    );
  }
  if (
    record.type === 'tool_result' &&
    (record.subtype === undefined ||
      record.subtype === 'code_mode_tool_result' ||
      record.subtype === 'tool_loop_end')
  ) {
    return (
      Math.min(approxPerFragment, MAX_TOOL_PREVIEW_BYTES) +
      PUBLIC_TOOL_RESULT_ENVELOPE_BYTES
    );
  }
  return 0;
}

const DISPLAY_TRUNCATION_SUFFIX =
  '\n[truncated on import; original message exceeded 2 MiB display limit]';
const HOT_TOOL_TRUNCATION_SUFFIX =
  '\n[truncated on import; full output in public transcript]';
const DANGLING_TOOL_CALL_ERROR =
  'Tool call did not complete before session import.';

const SHELL_OUTCOMES = new Set([
  'completed',
  'failed',
  'cancelled',
  'timed_out',
]);

export interface ImportedWebShellShellResult {
  readonly type: 'shell_result';
  readonly version: 1;
  readonly text: string;
  readonly output: string;
  readonly directory: string;
  readonly exitCode: number | null;
  readonly signal: number | null;
  readonly pid: number | null;
  readonly error: string | null;
  readonly outcome: 'completed' | 'failed' | 'cancelled' | 'timed_out';
  readonly notices: readonly string[];
  readonly truncated: boolean;
  readonly outputFiles: readonly string[];
}

export interface ImportedWebShellToolDetails {
  readonly input: Record<string, unknown> | null;
  readonly inputStatus: 'available' | 'too_large' | 'unavailable';
  readonly output: string | null;
  readonly error: string | null;
  readonly truncated: boolean;
  readonly resultStatus: 'available' | 'omitted' | 'unavailable';
  readonly mediaOmitted: boolean;
  readonly shellResult?: ImportedWebShellShellResult;
}

export interface ImportedPublicPart {
  readonly partId: string;
  readonly type: 'input_text' | 'output_text' | 'reasoning';
  readonly text: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ImportedPublicMessage {
  readonly itemId: string;
  readonly turnId: string;
  readonly type: 'message' | 'tool_call';
  readonly role: 'user' | 'assistant';
  readonly status: 'completed' | 'cancelled' | 'failed';
  readonly attributes: Record<string, unknown>;
  readonly parts: readonly ImportedPublicPart[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ImportedPublicTurn {
  readonly turnIndex: number;
  readonly turnId: string;
  readonly promptId: string;
  readonly input: ReadonlyArray<Record<string, unknown>>;
  readonly status: 'COMPLETED' | 'CANCELLED' | 'FAILED';
  readonly createdAt: number;
  readonly completedAt: number;
}

export interface PublicTurnProjectionResult {
  readonly turn: ImportedPublicTurn;
  readonly messages: readonly ImportedPublicMessage[];
  readonly toolDetails: Readonly<Record<string, ImportedWebShellToolDetails>>;
  readonly truncatedDisplayItems: number;
  readonly closedDanglingToolCalls: number;
  readonly turnDisplayTruncated: boolean;
}

export interface DanglingToolCall {
  readonly id: string;
  readonly name: string;
}

export const CARRIED_IMPORT_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set([
  'microcompaction',
  'slash_command',
  'at_command',
  'input_rejected',
  'turn_attempt',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function deterministicTurnId(turnIndex: number): string {
  return `turn_imp_${String(turnIndex + 1).padStart(6, '0')}`;
}

export function deterministicPromptId(
  targetSessionId: string,
  turnIndex: number,
): string {
  const hash = createHash('sha256')
    .update(targetSessionId, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `imp_${hash}_${String(turnIndex + 1).padStart(6, '0')}`;
}

export function normalizeTimestamp(
  timestamp: string | undefined,
  fallbackMs: number,
): { readonly iso: string; readonly ms: number } {
  if (typeof timestamp === 'string') {
    const parsed = Date.parse(timestamp);
    if (Number.isFinite(parsed)) {
      return { iso: timestamp, ms: parsed };
    }
  }
  const safeMs = Number.isFinite(fallbackMs) ? fallbackMs : 0;
  return { iso: new Date(safeMs).toISOString(), ms: safeMs };
}

/**
 * Copies a sliced string through a fresh UTF-8 Buffer so V8 does not retain a
 * `SlicedString` pinning a multi-megabyte parent string on the heap.
 */
export function detachString(text: string): string {
  return text.length === 0 ? '' : Buffer.from(text, 'utf8').toString('utf8');
}

/**
 * Mirrors Java's `ManagedToolResultProjector.boundPreview`: slices on whole
 * Unicode codepoints so UTF-8 byte length stays within `byteLimit` and line
 * count stays within `lineLimit`.
 */
export function boundPreview(
  text: string,
  byteLimit = MAX_TOOL_PREVIEW_BYTES,
  lineLimit = MAX_TOOL_PREVIEW_LINES,
): string {
  let bytes = 0;
  let lines = 1;
  let end = 0;
  while (end < text.length) {
    const point = text.codePointAt(end)!;
    const count =
      point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes + count > byteLimit || (point === 0x0a && lines === lineLimit)) {
      break;
    }
    bytes += count;
    if (point === 0x0a) {
      lines += 1;
    }
    end += point > 0xffff ? 2 : 1;
  }
  if (end === text.length) {
    return text;
  }
  return detachString(text.slice(0, end));
}

export function truncateUtf8ByBytes(
  text: string,
  maxBytes: number,
  suffix = '',
): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes) {
    return {
      text: boundPreview(
        suffix,
        Math.max(0, maxBytes),
        Number.MAX_SAFE_INTEGER,
      ),
      truncated: true,
    };
  }
  const body = boundPreview(
    text,
    maxBytes - suffixBytes,
    Number.MAX_SAFE_INTEGER,
  );
  return { text: `${body}${suffix}`, truncated: true };
}

function parseShellStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_SHELL_LIST_ENTRIES) {
    return undefined;
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return undefined;
    out.push(item);
  }
  return out;
}

function parseNullableSafeInt(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= -MAX_SAFE_SHELL_INT &&
    value <= MAX_SAFE_SHELL_INT
  ) {
    return value;
  }
  return undefined;
}

function extractShellResult(
  display: unknown,
): ImportedWebShellShellResult | undefined {
  if (!isPlainObject(display)) return undefined;
  if (
    display['type'] !== 'shell_result' ||
    display['version'] !== 1 ||
    typeof display['truncated'] !== 'boolean' ||
    typeof display['outcome'] !== 'string' ||
    !SHELL_OUTCOMES.has(display['outcome'])
  ) {
    return undefined;
  }
  const rawText = display['text'];
  const rawOutput = display['output'];
  const directory = display['directory'];
  if (
    typeof rawText !== 'string' ||
    typeof rawOutput !== 'string' ||
    typeof directory !== 'string'
  ) {
    return undefined;
  }
  const rawError = display['error'];
  if (rawError !== null && typeof rawError !== 'string') {
    return undefined;
  }
  const exitCode = parseNullableSafeInt(display['exitCode']);
  const signal = parseNullableSafeInt(display['signal']);
  const pid = parseNullableSafeInt(display['pid']);
  if (exitCode === undefined || signal === undefined || pid === undefined) {
    return undefined;
  }
  const notices = parseShellStringList(display['notices']);
  const outputFiles = parseShellStringList(display['outputFiles']);
  if (!notices || !outputFiles) return undefined;

  let pathBytes = Buffer.byteLength(directory, 'utf8');
  for (const file of outputFiles) {
    pathBytes += Buffer.byteLength(file, 'utf8');
  }
  if (pathBytes > MAX_SHELL_PATH_BYTES) return undefined;

  const count = 2 + notices.length + (rawError === null ? 0 : 1);
  const bytesPerField = Math.floor(MAX_TOOL_PREVIEW_BYTES / count);
  const linesPerField = Math.floor(MAX_TOOL_PREVIEW_LINES / count);
  const text = boundPreview(rawText, bytesPerField, linesPerField);
  const output = boundPreview(rawOutput, bytesPerField, linesPerField);
  const boundedError =
    rawError === null
      ? null
      : boundPreview(rawError, bytesPerField, linesPerField);
  const boundedNotices = notices.map((entry) =>
    boundPreview(entry, bytesPerField, linesPerField),
  );
  const truncated =
    display['truncated'] ||
    text !== rawText ||
    output !== rawOutput ||
    (rawError !== null && boundedError !== rawError) ||
    boundedNotices.some((entry, idx) => entry !== notices[idx]);
  return {
    type: 'shell_result',
    version: 1,
    text,
    output,
    directory,
    exitCode,
    signal,
    pid,
    error: boundedError,
    outcome: display['outcome'] as ImportedWebShellShellResult['outcome'],
    notices: boundedNotices,
    truncated,
    outputFiles,
  };
}

function filterToolInput(
  name: string,
  args: unknown,
): {
  readonly input: Record<string, unknown> | null;
  readonly inputStatus: 'available' | 'too_large' | 'unavailable';
  readonly inputBytes: number;
} {
  if (!isPlainObject(args)) {
    return { input: null, inputStatus: 'unavailable', inputBytes: 0 };
  }
  let candidate: Record<string, unknown> = args;
  if (name === 'read_file' || name === 'run_shell_command') {
    const allowed: Record<string, unknown> = {};
    const keys =
      name === 'read_file'
        ? ['file_path', 'path']
        : ['command', 'directory', 'timeout'];
    for (const key of keys) {
      const value = args[key];
      if (key === 'timeout') {
        if (typeof value === 'number' && Number.isFinite(value)) {
          allowed[key] = value;
        }
      } else if (typeof value === 'string') {
        allowed[key] = value;
      }
    }
    candidate = allowed;
  }
  const inputBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
  if (inputBytes > MAX_TOOL_INPUT_BYTES) {
    return { input: null, inputStatus: 'too_large', inputBytes: 0 };
  }
  return { input: candidate, inputStatus: 'available', inputBytes };
}

function extractResponseText(response: Record<string, unknown>): string | null {
  const output = response['output'];
  const error = response['error'];
  if (typeof output !== 'string') {
    return typeof error === 'string' ? error : null;
  }
  if (typeof error !== 'string' || error.length === 0) {
    return output;
  }
  return output.length === 0 ? error : `${output}\n\n${error}`;
}

function truncateStringForJsonShare(
  text: string,
  share: number,
  suffix: string,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length * 6 <= share) {
    return { text, truncated: false };
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(text), 'utf8') - 2;
  if (serializedBytes <= share) {
    return { text, truncated: false };
  }
  let budget = Math.max(0, share);
  let candidate = truncateUtf8ByBytes(text, budget, suffix).text;
  while (
    budget > 0 &&
    Buffer.byteLength(JSON.stringify(candidate), 'utf8') - 2 > share
  ) {
    budget = Math.floor(budget * 0.75);
    candidate = truncateUtf8ByBytes(text, budget, suffix).text;
  }
  if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') - 2 > share) {
    candidate = '';
  }
  return { text: candidate, truncated: true };
}

function boundMessageParts(
  parts: readonly ImportedPublicPart[],
  maxBytes = MAX_IMPORTED_MESSAGE_BYTES,
): {
  readonly parts: readonly ImportedPublicPart[];
  readonly truncated: boolean;
} {
  if (parts.length === 0) {
    return { parts, truncated: false };
  }
  let worstCaseBytes = 2 + parts.length * 256;
  for (const part of parts) {
    worstCaseBytes += part.text.length * 6;
  }
  if (worstCaseBytes <= maxBytes) {
    return { parts, truncated: false };
  }
  if (Buffer.byteLength(JSON.stringify(parts), 'utf8') <= maxBytes) {
    return { parts, truncated: false };
  }
  const emptyParts = parts.map((part) => ({ ...part, text: '' }));
  const overhead = Buffer.byteLength(JSON.stringify(emptyParts), 'utf8');
  let remaining = Math.max(0, maxBytes - overhead);
  const bounded: ImportedPublicPart[] = [];
  let truncated = false;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const share = Math.floor(remaining / (parts.length - i));
    const fitted = truncateStringForJsonShare(
      part.text,
      share,
      DISPLAY_TRUNCATION_SUFFIX,
    );
    if (fitted.truncated) truncated = true;
    bounded.push(fitted.truncated ? { ...part, text: fitted.text } : part);
    remaining = Math.max(
      0,
      remaining - (Buffer.byteLength(JSON.stringify(fitted.text), 'utf8') - 2),
    );
  }
  return { parts: bounded, truncated };
}

function sanitizeMimeType(raw: unknown): string {
  const mime =
    typeof raw === 'string' && raw.length > 0
      ? raw
      : 'application/octet-stream';
  return truncateUtf8ByBytes(mime, MAX_ATTACHMENT_MIME_TYPE_BYTES).text;
}

function extractUserContent(record: ChatRecord): {
  readonly text: string;
  readonly attachments: ReadonlyArray<Record<string, unknown>>;
  readonly omittedAttachmentCount: number;
} {
  const projected = projectUserTranscriptForDisplay(record);
  const textPieces: string[] = [];
  if (projected.displayText !== undefined) {
    const stripped = stripGeneratedAttachmentTokens(
      projected.displayText,
      record.systemPayload,
    );
    if (stripped.length > 0) {
      textPieces.push(
        stripped.length < projected.displayText.length
          ? detachString(stripped)
          : stripped,
      );
    }
  }
  const attachments: Array<Record<string, unknown>> = [];
  let omittedAttachmentCount = 0;
  for (const part of projected.parts) {
    if (!isPlainObject(part)) continue;
    if (
      projected.displayText === undefined &&
      typeof part['text'] === 'string'
    ) {
      if (part['text'].length > 0) textPieces.push(part['text']);
    } else if (isPlainObject(part['inlineData'])) {
      if (attachments.length < MAX_IMPORTED_ATTACHMENTS_PER_MESSAGE) {
        const mimeType = sanitizeMimeType(part['inlineData']['mimeType']);
        attachments.push({
          type: mimeType.startsWith('image/') ? 'image' : 'resource',
          mimeType,
          omittedOnImport: true,
        });
      } else {
        omittedAttachmentCount += 1;
      }
    } else if (isPlainObject(part['fileData'])) {
      if (attachments.length < MAX_IMPORTED_ATTACHMENTS_PER_MESSAGE) {
        const mimeType = sanitizeMimeType(part['fileData']['mimeType']);
        attachments.push({
          type: mimeType.startsWith('image/') ? 'image' : 'resource',
          mimeType,
          omittedOnImport: true,
        });
      } else {
        omittedAttachmentCount += 1;
      }
    }
  }
  return {
    text: textPieces.join('\n'),
    attachments,
    omittedAttachmentCount,
  };
}

function buildBoundedTurnInput(
  text: string,
  attachments: ReadonlyArray<Record<string, unknown>>,
): ReadonlyArray<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  let currentBytes = 2; // '[]'
  if (text.length > 0) {
    const overhead = Buffer.byteLength(
      JSON.stringify([{ type: 'text', text: '' }]),
      'utf8',
    );
    const bounded = truncateStringForJsonShare(
      text,
      Math.max(0, MAX_TURN_INPUT_JSON_BYTES - overhead),
      DISPLAY_TRUNCATION_SUFFIX,
    );
    const block = { type: 'text', text: bounded.text };
    blocks.push(block);
    currentBytes += Buffer.byteLength(JSON.stringify(block), 'utf8');
  }
  for (const attachment of attachments) {
    const itemBytes =
      (blocks.length > 0 ? 1 : 0) +
      Buffer.byteLength(JSON.stringify(attachment), 'utf8');
    if (currentBytes + itemBytes > MAX_TURN_INPUT_JSON_BYTES) {
      continue;
    }
    blocks.push(attachment);
    currentBytes += itemBytes;
  }
  return blocks;
}

interface PendingToolCall {
  readonly itemId: string;
  readonly toolCallId: string;
  readonly name: string;
  readonly input: Record<string, unknown> | null;
  readonly inputStatus: 'available' | 'too_large' | 'unavailable';
  readonly createdAt: number;
  updatedAt: number;
  status: 'in_progress' | 'completed' | 'cancelled' | 'failed';
  answered: boolean;
  output: string | null;
  error: string | null;
  truncated: boolean;
  omitted: boolean;
  mediaOmitted: boolean;
  shellResult: ImportedWebShellShellResult | undefined;
}

function toolCallLookupKey(rawId: string): string {
  if (
    rawId.length <= MAX_TOOL_IDENTIFIER_BYTES &&
    Buffer.byteLength(rawId, 'utf8') <= MAX_TOOL_IDENTIFIER_BYTES
  ) {
    return `raw:${rawId}`;
  }
  return `sha256:${createHash('sha256').update(rawId).digest('hex')}`;
}

function estimateMessageBytes(
  parts: readonly ImportedPublicPart[],
  attributesBytes: number,
): number {
  let bytes = 256 + attributesBytes;
  for (const part of parts) {
    bytes += 160 + Buffer.byteLength(JSON.stringify(part.text), 'utf8');
  }
  return bytes;
}

/**
 * Incremental turn projector that consumes records one at a time so Pass 2
 * never needs to retain an entire oversized turn's raw ChatRecords in memory,
 * and enforces a per-turn projected display byte ceiling (`maxTurnDisplayBytes`)
 * so adversarial single-turn transcripts cannot OOM a shared worker.
 */
export class PublicTurnProjector {
  private readonly turnIndex: number;
  private readonly turnId: string;
  private readonly promptId: string;
  private readonly turnStatus: 'COMPLETED' | 'CANCELLED' | 'FAILED';
  private readonly fallbackTimestampMs: number;
  private readonly maxTurnDisplayBytes: number;
  private readonly messageStatus: 'completed' | 'cancelled' | 'failed';
  private firstTs: number | undefined;
  private lastTs: number;
  private readonly messages: ImportedPublicMessage[] = [];
  private readonly toolCallsById = new Map<string, PendingToolCall>();
  private readonly toolCallsByItemId = new Map<string, PendingToolCall>();
  private turnInputBlocks: ReadonlyArray<Record<string, unknown>> = [];
  private userMessageCount = 0;
  private assistantMessageCount = 0;
  private truncatedDisplayItems = 0;
  private closedDanglingToolCalls = 0;
  private projectedBytes = 0;
  private turnDisplayTruncated = false;

  constructor(input: {
    readonly turnIndex: number;
    readonly turnId: string;
    readonly promptId: string;
    readonly turnStatus: 'COMPLETED' | 'CANCELLED' | 'FAILED';
    readonly fallbackTimestampMs: number;
    readonly maxTurnDisplayBytes?: number;
  }) {
    this.turnIndex = input.turnIndex;
    this.turnId = input.turnId;
    this.promptId = input.promptId;
    this.turnStatus = input.turnStatus;
    this.fallbackTimestampMs = input.fallbackTimestampMs;
    this.maxTurnDisplayBytes = Math.max(
      1024,
      input.maxTurnDisplayBytes ?? DEFAULT_MAX_TURN_DISPLAY_BYTES,
    );
    this.lastTs = normalizeTimestamp(undefined, input.fallbackTimestampMs).ms;
    this.messageStatus =
      input.turnStatus === 'CANCELLED'
        ? 'cancelled'
        : input.turnStatus === 'FAILED'
          ? 'failed'
          : 'completed';
  }

  push(record: ChatRecord): void {
    const ts = normalizeTimestamp(
      record.timestamp,
      this.firstTs === undefined ? this.fallbackTimestampMs : this.lastTs,
    ).ms;
    if (this.firstTs === undefined) {
      this.firstTs = ts;
      this.lastTs = ts;
    } else {
      this.lastTs = Math.max(this.lastTs, ts);
    }

    if (
      record.type === 'user' &&
      (record.subtype === undefined ||
        record.subtype === 'mid_turn_user_message')
    ) {
      const { text, attachments, omittedAttachmentCount } =
        extractUserContent(record);
      if (this.userMessageCount === 0 && record.subtype === undefined) {
        this.turnInputBlocks = buildBoundedTurnInput(text, attachments);
      }
      const itemId =
        this.userMessageCount === 0
          ? `item_${this.turnId}_input`
          : `item_${this.turnId}_input_${this.userMessageCount}`;
      this.userMessageCount += 1;

      if (
        this.messages.length > 0 &&
        this.projectedBytes >= this.maxTurnDisplayBytes
      ) {
        this.turnDisplayTruncated = true;
        this.truncatedDisplayItems += 1;
        return;
      }

      const attributes: Record<string, unknown> =
        attachments.length > 0 || omittedAttachmentCount > 0
          ? {
              ...(attachments.length > 0
                ? { inputAttachments: attachments }
                : {}),
              ...(omittedAttachmentCount > 0 ? { omittedAttachmentCount } : {}),
            }
          : {};
      const attributesBytes =
        attachments.length > 0 || omittedAttachmentCount > 0
          ? Buffer.byteLength(JSON.stringify(attributes), 'utf8')
          : 2;
      const rawParts: ImportedPublicPart[] =
        text.length > 0
          ? [
              {
                partId: `part_${itemId}_input_0`,
                type: 'input_text',
                text,
                createdAt: ts,
                updatedAt: ts,
              },
            ]
          : [];
      const perMessageLimit = Math.min(
        Math.max(0, MAX_IMPORTED_MESSAGE_BYTES - attributesBytes),
        Math.max(
          0,
          this.maxTurnDisplayBytes - this.projectedBytes - attributesBytes,
        ),
      );
      const bounded = boundMessageParts(rawParts, perMessageLimit);
      if (bounded.truncated || omittedAttachmentCount > 0) {
        this.truncatedDisplayItems += 1;
        if (
          bounded.truncated &&
          perMessageLimit < MAX_IMPORTED_MESSAGE_BYTES - attributesBytes
        ) {
          this.turnDisplayTruncated = true;
        }
      }
      this.projectedBytes += estimateMessageBytes(
        bounded.parts,
        attributesBytes,
      );
      if (this.userMessageCount === 1 && record.subtype === undefined) {
        this.projectedBytes +=
          256 + Buffer.byteLength(JSON.stringify(this.turnInputBlocks), 'utf8');
      }
      this.messages.push({
        itemId,
        turnId: this.turnId,
        type: 'message',
        role: 'user',
        status: 'completed',
        attributes,
        parts: bounded.parts,
        createdAt: ts,
        updatedAt: ts,
      });
      return;
    }

    if (record.type === 'assistant' && record.subtype === undefined) {
      const parts = record.message?.parts ?? [];
      const reasoningPieces: string[] = [];
      const outputPieces: string[] = [];
      const recordCalls: Array<{
        readonly id: string;
        readonly name: string;
        readonly args: unknown;
      }> = [];
      for (const part of parts) {
        if (!isPlainObject(part)) continue;
        if (typeof part['text'] === 'string' && part['text'].length > 0) {
          if (part['thought'] === true) {
            reasoningPieces.push(part['text']);
          } else {
            outputPieces.push(part['text']);
          }
        }
        if (isPlainObject(part['functionCall'])) {
          const call = part['functionCall'];
          const name = typeof call['name'] === 'string' ? call['name'] : '';
          if (name.length > 0) {
            const id =
              typeof call['id'] === 'string' && call['id'].length > 0
                ? call['id']
                : `imp_auto_call_${this.turnId}_${this.toolCallsByItemId.size + recordCalls.length + 1}`;
            recordCalls.push({ id, name, args: call['args'] });
          }
        }
      }

      if (reasoningPieces.length > 0 || outputPieces.length > 0) {
        const itemId =
          this.assistantMessageCount === 0
            ? `item_${this.turnId}_assistant`
            : `item_${this.turnId}_assistant_${this.assistantMessageCount}`;
        this.assistantMessageCount += 1;
        if (
          this.messages.length > 0 &&
          this.projectedBytes + 512 > this.maxTurnDisplayBytes
        ) {
          this.projectedBytes = Math.max(
            this.projectedBytes,
            this.maxTurnDisplayBytes,
          );
          this.turnDisplayTruncated = true;
          this.truncatedDisplayItems += 1;
        } else {
          const rawParts: ImportedPublicPart[] = [];
          if (reasoningPieces.length > 0) {
            rawParts.push({
              partId: `part_${itemId}_reasoning`,
              type: 'reasoning',
              text: reasoningPieces.join(''),
              createdAt: ts,
              updatedAt: ts,
            });
          }
          if (outputPieces.length > 0) {
            rawParts.push({
              partId: `part_${itemId}_output_text`,
              type: 'output_text',
              text: outputPieces.join(''),
              createdAt: ts,
              updatedAt: ts,
            });
          }
          const remaining = Math.max(
            0,
            this.maxTurnDisplayBytes - this.projectedBytes,
          );
          const budget = Math.min(MAX_IMPORTED_MESSAGE_BYTES, remaining);
          const bounded = boundMessageParts(rawParts, budget);
          if (bounded.truncated) {
            this.truncatedDisplayItems += 1;
            if (budget < MAX_IMPORTED_MESSAGE_BYTES) {
              this.turnDisplayTruncated = true;
            }
          }
          this.projectedBytes += estimateMessageBytes(bounded.parts, 2);
          this.messages.push({
            itemId,
            turnId: this.turnId,
            type: 'message',
            role: 'assistant',
            status: this.messageStatus,
            attributes: {},
            parts: bounded.parts,
            createdAt: ts,
            updatedAt: ts,
          });
        }
      }

      for (const call of recordCalls) {
        const boundedName = truncateUtf8ByBytes(
          call.name,
          MAX_TOOL_IDENTIFIER_BYTES,
        );
        const boundedId = truncateUtf8ByBytes(
          call.id,
          MAX_TOOL_IDENTIFIER_BYTES,
        );
        const filtered = filterToolInput(boundedName.text, call.args);
        const callCost =
          640 +
          Buffer.byteLength(JSON.stringify(boundedName.text), 'utf8') +
          Buffer.byteLength(JSON.stringify(boundedId.text), 'utf8') +
          filtered.inputBytes;
        if (
          this.messages.length > 0 &&
          this.projectedBytes + callCost > this.maxTurnDisplayBytes
        ) {
          this.projectedBytes = Math.max(
            this.projectedBytes,
            this.maxTurnDisplayBytes,
          );
          this.turnDisplayTruncated = true;
          this.truncatedDisplayItems += 1;
          continue;
        }
        if (boundedName.truncated || boundedId.truncated) {
          this.truncatedDisplayItems += 1;
        }
        const idx = this.toolCallsByItemId.size;
        const itemId = `item_${this.turnId}_tool_${idx}`;
        const pending: PendingToolCall = {
          itemId,
          toolCallId: boundedId.text,
          name: boundedName.text,
          input: filtered.input,
          inputStatus: filtered.inputStatus,
          createdAt: ts,
          updatedAt: ts,
          status: 'in_progress',
          answered: false,
          output: null,
          error: null,
          truncated: false,
          omitted: false,
          mediaOmitted: false,
          shellResult: undefined,
        };
        this.toolCallsById.set(toolCallLookupKey(call.id), pending);
        this.toolCallsByItemId.set(itemId, pending);
        this.projectedBytes += callCost;
        this.messages.push({
          itemId,
          turnId: this.turnId,
          type: 'tool_call',
          role: 'assistant',
          status: 'completed',
          attributes: {},
          parts: [],
          createdAt: ts,
          updatedAt: ts,
        });
      }
      return;
    }

    if (record.type === 'tool_result') {
      const parts = record.message?.parts ?? [];
      const toolResultMeta = isPlainObject(record.toolCallResult)
        ? record.toolCallResult
        : undefined;
      for (const part of parts) {
        if (!isPlainObject(part) || !isPlainObject(part['functionResponse'])) {
          continue;
        }
        const resp = part['functionResponse'];
        const callId = typeof resp['id'] === 'string' ? resp['id'] : '';
        const pending = callId
          ? this.toolCallsById.get(toolCallLookupKey(callId))
          : undefined;
        if (!pending) continue;

        pending.answered = true;
        pending.updatedAt = Math.max(pending.updatedAt, ts);
        const responseObj = isPlainObject(resp['response'])
          ? resp['response']
          : {};
        const matchingMeta =
          toolResultMeta && toolResultMeta['callId'] === callId
            ? toolResultMeta
            : undefined;
        const recordedError = responseObj['error'];
        const metaStatus = matchingMeta?.['status'];
        if (metaStatus === 'cancelled') {
          pending.status = 'cancelled';
        } else if (
          metaStatus === 'error' ||
          (typeof recordedError === 'string' && recordedError.length > 0)
        ) {
          pending.status = 'failed';
        } else {
          pending.status = 'completed';
        }

        pending.truncated =
          pending.truncated ||
          responseObj['previewTruncated'] === true ||
          (isPlainObject(responseObj['capture']) &&
            responseObj['capture']['previewTruncated'] === true) ||
          responseObj['outputTruncated'] === true;
        pending.omitted =
          pending.omitted || responseObj['outputOmitted'] === true;
        if (Array.isArray(resp['parts'])) {
          for (const inner of resp['parts']) {
            if (
              isPlainObject(inner) &&
              ('inlineData' in inner || 'fileData' in inner)
            ) {
              pending.mediaOmitted = true;
            }
          }
        }

        let remainingBudget = Math.max(
          0,
          this.maxTurnDisplayBytes - this.projectedBytes,
        );
        let resultBudgetExhausted = false;

        if (pending.name === 'run_shell_command' && matchingMeta) {
          const extractedShell = extractShellResult(
            matchingMeta['resultDisplay'],
          );
          if (extractedShell) {
            const shellBytes =
              32 + Buffer.byteLength(JSON.stringify(extractedShell), 'utf8');
            if (shellBytes <= remainingBudget) {
              pending.shellResult = extractedShell;
              this.projectedBytes += shellBytes;
              remainingBudget -= shellBytes;
            } else {
              resultBudgetExhausted = true;
            }
          }
        }

        let rawText = extractResponseText(responseObj);
        if (
          rawText === null &&
          pending.name === 'run_shell_command' &&
          isPlainObject(matchingMeta?.['resultDisplay'])
        ) {
          const display = matchingMeta['resultDisplay'];
          if (typeof display['text'] === 'string') {
            rawText = display['text'];
          }
          if (display['truncated'] === true) {
            pending.truncated = true;
          }
        }

        const retainBoundedResultField = (
          raw: string,
          apply: (value: string) => void,
        ): void => {
          const bounded = boundPreview(raw);
          const jsonBytes = Buffer.byteLength(JSON.stringify(bounded), 'utf8');
          if (jsonBytes <= remainingBudget) {
            apply(bounded);
            pending.truncated = pending.truncated || bounded !== raw;
            this.projectedBytes += jsonBytes;
            remainingBudget -= jsonBytes;
          } else if (remainingBudget >= 128) {
            const fitted = truncateStringForJsonShare(
              bounded,
              remainingBudget - 2,
              DISPLAY_TRUNCATION_SUFFIX,
            );
            const fittedBytes = Buffer.byteLength(
              JSON.stringify(fitted.text),
              'utf8',
            );
            apply(fitted.text);
            pending.truncated = true;
            this.projectedBytes += fittedBytes;
            remainingBudget = Math.max(0, remainingBudget - fittedBytes);
            resultBudgetExhausted = true;
          } else {
            pending.omitted = true;
            pending.truncated = true;
            resultBudgetExhausted = true;
          }
        };

        if (rawText !== null) {
          if (rawText.length === 0) {
            pending.output = '';
          } else {
            retainBoundedResultField(rawText, (value) => {
              pending.output = value;
            });
          }
        }
        if (typeof recordedError === 'string') {
          if (recordedError.length === 0) {
            pending.error = '';
          } else {
            retainBoundedResultField(recordedError, (value) => {
              pending.error = value;
            });
          }
        }
        if (resultBudgetExhausted) {
          this.projectedBytes = Math.max(
            this.projectedBytes,
            this.maxTurnDisplayBytes,
          );
          this.turnDisplayTruncated = true;
          this.truncatedDisplayItems += 1;
        }
      }
    }
  }

  finish(): PublicTurnProjectionResult {
    const toolDetails: Record<string, ImportedWebShellToolDetails> = {};
    const finalMessages = this.messages.map((msg) => {
      if (msg.type !== 'tool_call') return msg;
      const call = this.toolCallsByItemId.get(msg.itemId);
      if (!call) return msg;
      if (!call.answered) {
        call.status = 'cancelled';
        call.error = DANGLING_TOOL_CALL_ERROR;
        this.closedDanglingToolCalls += 1;
      }
      const finalStatus: 'completed' | 'cancelled' | 'failed' =
        call.status === 'in_progress' ? 'cancelled' : call.status;
      toolDetails[call.itemId] = {
        input: call.input,
        inputStatus: call.inputStatus,
        output: call.output,
        error: call.error,
        truncated: call.truncated,
        resultStatus: !call.answered
          ? 'unavailable'
          : call.omitted
            ? 'omitted'
            : 'available',
        mediaOmitted: call.mediaOmitted,
        ...(call.shellResult ? { shellResult: call.shellResult } : {}),
      };
      return {
        ...msg,
        status: finalStatus,
        updatedAt: call.updatedAt,
        attributes: {
          toolCallId: call.toolCallId,
          name: call.name,
          status: finalStatus,
        },
      };
    });

    const firstTs =
      this.firstTs ??
      normalizeTimestamp(undefined, this.fallbackTimestampMs).ms;
    return {
      turn: {
        turnIndex: this.turnIndex,
        turnId: this.turnId,
        promptId: this.promptId,
        input: this.turnInputBlocks,
        status: this.turnStatus,
        createdAt: firstTs,
        completedAt: Math.max(firstTs, this.lastTs),
      },
      messages: finalMessages,
      toolDetails,
      truncatedDisplayItems: this.truncatedDisplayItems,
      closedDanglingToolCalls: this.closedDanglingToolCalls,
      turnDisplayTruncated: this.turnDisplayTruncated,
    };
  }
}

function stripOversizedToolResultForHotJournal(
  record: ChatRecord,
  maxBytes: number,
): ChatRecord {
  if (
    maxBytes >= Number.MAX_SAFE_INTEGER ||
    Buffer.byteLength(JSON.stringify(record), 'utf8') <= maxBytes
  ) {
    return record;
  }
  // Step 1: drop heavy UI-only resultDisplay (already preserved in public toolDetails).
  const withoutDisplay: ChatRecord = record.toolCallResult
    ? {
        ...record,
        toolCallResult: {
          ...record.toolCallResult,
          resultDisplay: undefined,
        },
      }
    : { ...record };
  if (Buffer.byteLength(JSON.stringify(withoutDisplay), 'utf8') <= maxBytes) {
    return withoutDisplay;
  }
  // Step 2: strip binary inline media and truncate functionResponse fields
  // with an explicit JSON-byte guarantee against escaping expansion or multi-key responses.
  const parts = withoutDisplay.message?.parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    return withoutDisplay;
  }
  const buildSlimParts = (budgetPerPart: number): Part[] =>
    parts.map((rawPart) => {
      if (!isPlainObject(rawPart)) return rawPart;
      const part = rawPart as Record<string, unknown>;
      if (!isPlainObject(part['functionResponse'])) {
        if ('inlineData' in part || 'fileData' in part) {
          return { text: '[binary media omitted on import]' } as Part;
        }
        if (typeof part['text'] === 'string') {
          return {
            ...part,
            text: truncateStringForJsonShare(
              part['text'],
              budgetPerPart,
              HOT_TOOL_TRUNCATION_SUFFIX,
            ).text,
          } as Part;
        }
        return rawPart;
      }
      const resp = part['functionResponse'];
      const responseObj = isPlainObject(resp['response'])
        ? { ...resp['response'] }
        : {};
      const keys = Object.keys(responseObj);
      const perKeyBudget = Math.max(
        64,
        Math.floor(budgetPerPart / Math.max(1, keys.length)),
      );
      for (const key of keys) {
        const value = responseObj[key];
        if (typeof value === 'string') {
          responseObj[key] = truncateStringForJsonShare(
            value,
            perKeyBudget,
            HOT_TOOL_TRUNCATION_SUFFIX,
          ).text;
        } else if (
          value !== undefined &&
          Buffer.byteLength(JSON.stringify(value), 'utf8') > perKeyBudget
        ) {
          responseObj[key] = truncateStringForJsonShare(
            JSON.stringify(value),
            perKeyBudget,
            HOT_TOOL_TRUNCATION_SUFFIX,
          ).text;
        }
      }
      const slimResp: Record<string, unknown> = {
        ...resp,
        response: responseObj,
      };
      if (Array.isArray(resp['parts'])) {
        delete slimResp['parts'];
        responseObj['mediaOmittedOnImport'] = true;
      }
      return { ...part, functionResponse: slimResp } as Part;
    });

  let perPartBudget = Math.max(
    128,
    Math.floor((maxBytes - 1024) / parts.length),
  );
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate: ChatRecord = {
      ...withoutDisplay,
      message: {
        ...(withoutDisplay.message ?? { role: 'user' }),
        parts: buildSlimParts(perPartBudget),
      },
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      return candidate;
    }
    perPartBudget = Math.floor(perPartBudget / 2);
    if (perPartBudget < 64) break;
  }

  // Last-resort minimal functionResponse shell if response had hundreds of keys.
  const minimalParts: Part[] = parts.map((rawPart) => {
    if (!isPlainObject(rawPart)) return rawPart;
    const part = rawPart as Record<string, unknown>;
    if (isPlainObject(part['functionResponse'])) {
      const resp = part['functionResponse'];
      return {
        functionResponse: {
          ...(typeof resp['id'] === 'string' ? { id: resp['id'] } : {}),
          ...(typeof resp['name'] === 'string' ? { name: resp['name'] } : {}),
          response: { output: HOT_TOOL_TRUNCATION_SUFFIX.trim() },
        },
      } as Part;
    }
    return { text: HOT_TOOL_TRUNCATION_SUFFIX.trim() } as Part;
  });
  return {
    ...withoutDisplay,
    message: {
      ...(withoutDisplay.message ?? { role: 'user' }),
      parts: minimalParts,
    },
  };
}

export function normalizeHotMessageRecord(input: {
  readonly record: ChatRecord;
  readonly targetSessionId: string;
  readonly parentUuid: string | null;
  readonly promptId: string | undefined;
  readonly cwd: string;
  readonly version: string;
  readonly fallbackTimestampMs: number;
  readonly maxHotToolResultBytes: number;
}): ChatRecord {
  const {
    record,
    targetSessionId,
    parentUuid,
    promptId,
    cwd,
    version,
    fallbackTimestampMs,
    maxHotToolResultBytes,
  } = input;
  const ts = normalizeTimestamp(record.timestamp, fallbackTimestampMs);
  // Normalize `tool_loop_end` to plain `tool_result` so ManagedSessionRecordSink
  // carries its functionResponse without leaving a dangling functionCall.
  const normalizedSubtype =
    record.type === 'tool_result' && record.subtype === 'tool_loop_end'
      ? undefined
      : record.subtype;
  const { promptId: _stalePromptId, subtype: _sourceSubtype, ...rest } = record;
  const base: ChatRecord = {
    ...rest,
    uuid: record.uuid,
    parentUuid,
    sessionId: targetSessionId,
    timestamp: ts.iso,
    cwd:
      typeof record.cwd === 'string' && record.cwd.length > 0
        ? record.cwd
        : cwd,
    version:
      typeof record.version === 'string' && record.version.length > 0
        ? record.version
        : version,
    ...(normalizedSubtype !== undefined ? { subtype: normalizedSubtype } : {}),
    ...(promptId !== undefined ? { daemonPromptId: promptId } : {}),
    ...(record.type === 'user' && normalizedSubtype === undefined && promptId
      ? { promptId }
      : {}),
  };
  const bounded =
    base.type === 'tool_result'
      ? stripOversizedToolResultForHotJournal(base, maxHotToolResultBytes)
      : base;
  return ensureValidManagedRecord(
    bounded,
    targetSessionId,
    cwd,
    version,
    ts.iso,
  );
}

export function normalizeSourceCompactionRecord(input: {
  readonly record: ChatRecord;
  readonly targetSessionId: string;
  readonly parentUuid: string | null;
  readonly cwd: string;
  readonly version: string;
  readonly fallbackTimestampMs: number;
}): ChatRecord {
  const {
    record,
    targetSessionId,
    parentUuid,
    cwd,
    version,
    fallbackTimestampMs,
  } = input;
  const ts = normalizeTimestamp(record.timestamp, fallbackTimestampMs);
  const sourcePayload = record.systemPayload as ChatCompressionRecordPayload;
  const compressedHistory = Array.isArray(sourcePayload.compressedHistory)
    ? sourcePayload.compressedHistory
    : [];
  // Omit source `promptIds` (which reference cold source turns unknown to the
  // new journal) and mark the entire imported snapshot as `summaryPrefixLength`
  // so Hosted `canProjectHostedHistoryFromCompaction` admits compaction skip.
  const normalizedPayload: ChatCompressionRecordPayload = {
    info: sourcePayload.info ?? {
      originalTokenCount: 0,
      newTokenCount: 0,
      compressionStatus: CompressionStatus.COMPRESSED,
    },
    ...(Array.isArray(sourcePayload.summaryTurns)
      ? { summaryTurns: sourcePayload.summaryTurns }
      : {}),
    compressedHistory,
    ...(typeof sourcePayload.contextPrefixLength === 'number'
      ? { contextPrefixLength: sourcePayload.contextPrefixLength }
      : {}),
    summaryPrefixLength: compressedHistory.length,
    ...(Array.isArray(sourcePayload.directoryContextIndices)
      ? { directoryContextIndices: sourcePayload.directoryContextIndices }
      : {}),
    ...(Array.isArray(sourcePayload.completedToolCallIds)
      ? { completedToolCallIds: sourcePayload.completedToolCallIds }
      : {}),
  };
  const normalized: ChatRecord = {
    uuid: record.uuid,
    parentUuid,
    sessionId: targetSessionId,
    timestamp: ts.iso,
    type: 'system',
    subtype: 'chat_compression',
    cwd:
      typeof record.cwd === 'string' && record.cwd.length > 0
        ? record.cwd
        : cwd,
    version:
      typeof record.version === 'string' && record.version.length > 0
        ? record.version
        : version,
    systemPayload: normalizedPayload,
  };
  return ensureValidManagedRecord(
    normalized,
    targetSessionId,
    cwd,
    version,
    ts.iso,
  );
}

export function buildSyntheticBoundedCompactionRecord(input: {
  readonly targetSessionId: string;
  readonly coldTurns: number;
  readonly totalTurns: number;
  readonly cwd: string;
  readonly version: string;
  readonly timestampMs: number;
}): ChatRecord {
  const { targetSessionId, coldTurns, totalTurns, cwd, version, timestampMs } =
    input;
  const ts = normalizeTimestamp(undefined, timestampMs);
  const summaryText =
    `[Imported session context boundary: ${coldTurns} earlier turn(s) out of ${totalTurns} ` +
    'total turns were stored in the public transcript and omitted from the active model ' +
    'window to keep session context bounded. Continue naturally from the recent turns below.]';
  const compressedHistory: Content[] = [
    { role: 'user', parts: [{ text: summaryText }] },
    {
      role: 'model',
      parts: [
        {
          text: 'Understood. Continuing from the recent imported conversation turns.',
        },
      ],
    },
  ];
  const payload: ChatCompressionRecordPayload = {
    info: {
      originalTokenCount: 0,
      newTokenCount: 0,
      compressionStatus: CompressionStatus.COMPRESSED,
      summaryPrefixLength: compressedHistory.length,
    },
    compressedHistory,
    summaryPrefixLength: compressedHistory.length,
  };
  const record: ChatRecord = {
    uuid: `imp_compaction_${targetSessionId}`,
    parentUuid: null,
    sessionId: targetSessionId,
    timestamp: ts.iso,
    type: 'system',
    subtype: 'chat_compression',
    cwd,
    version,
    systemPayload: payload,
  };
  return ensureValidManagedRecord(
    record,
    targetSessionId,
    cwd,
    version,
    ts.iso,
  );
}

export function buildSyntheticDanglingToolResultRecord(input: {
  readonly targetSessionId: string;
  readonly turnId: string;
  readonly promptId: string;
  readonly parentUuid: string | null;
  readonly calls: readonly DanglingToolCall[];
  readonly cwd: string;
  readonly version: string;
  readonly timestampMs: number;
}): ChatRecord {
  const {
    targetSessionId,
    turnId,
    promptId,
    parentUuid,
    calls,
    cwd,
    version,
    timestampMs,
  } = input;
  const ts = normalizeTimestamp(undefined, timestampMs);
  const parts: Part[] = calls.map((call) => ({
    functionResponse: {
      id: call.id,
      name: call.name,
      response: { error: DANGLING_TOOL_CALL_ERROR },
    },
  }));
  const record: ChatRecord = {
    uuid: `imp_close_${turnId}`,
    parentUuid,
    sessionId: targetSessionId,
    daemonPromptId: promptId,
    timestamp: ts.iso,
    type: 'tool_result',
    cwd,
    version,
    message: { role: 'user', parts },
  };
  return ensureValidManagedRecord(
    record,
    targetSessionId,
    cwd,
    version,
    ts.iso,
  );
}

export function buildNormalizedTurnResultRecord(input: {
  readonly targetSessionId: string;
  readonly turnId: string;
  readonly promptId: string;
  readonly parentUuid: string | null;
  readonly sourceRecord: ChatRecord | undefined;
  readonly state: 'completed' | 'cancelled' | 'error';
  readonly cwd: string;
  readonly version: string;
  readonly timestampMs: number;
}): ChatRecord {
  const {
    targetSessionId,
    turnId,
    promptId,
    parentUuid,
    sourceRecord,
    state,
    cwd,
    version,
    timestampMs,
  } = input;
  const ts = normalizeTimestamp(sourceRecord?.timestamp, timestampMs);
  const sourcePayload = isPlainObject(sourceRecord?.systemPayload)
    ? (sourceRecord.systemPayload as Partial<TurnResultRecordPayload>)
    : undefined;
  const payload: TurnResultRecordPayload = {
    promptId,
    state,
    ...(typeof sourcePayload?.stopReason === 'string'
      ? { stopReason: sourcePayload.stopReason }
      : {}),
    ...(typeof sourcePayload?.startedAt === 'number' &&
    Number.isFinite(sourcePayload.startedAt)
      ? { startedAt: sourcePayload.startedAt }
      : {}),
    ...(typeof sourcePayload?.cancelledAt === 'number' &&
    Number.isFinite(sourcePayload.cancelledAt)
      ? { cancelledAt: sourcePayload.cancelledAt }
      : {}),
    ...(sourcePayload?.cancelReason === 'user' ? { cancelReason: 'user' } : {}),
    endedAt:
      typeof sourcePayload?.endedAt === 'number' &&
      Number.isFinite(sourcePayload.endedAt)
        ? sourcePayload.endedAt
        : ts.ms,
  };
  const record: ChatRecord = {
    uuid: sourceRecord?.uuid ?? `imp_result_${turnId}`,
    parentUuid,
    sessionId: targetSessionId,
    daemonPromptId: promptId,
    promptId,
    timestamp: ts.iso,
    type: 'system',
    subtype: 'turn_result',
    cwd,
    version,
    systemPayload: payload,
  };
  return ensureValidManagedRecord(
    record,
    targetSessionId,
    cwd,
    version,
    ts.iso,
  );
}

export function buildNormalizedCustomTitleRecord(input: {
  readonly targetSessionId: string;
  readonly parentUuid: string | null;
  readonly title: string;
  readonly titleSource: 'auto' | 'manual' | undefined;
  readonly cwd: string;
  readonly version: string;
  readonly timestampMs: number;
}): ChatRecord {
  const {
    targetSessionId,
    parentUuid,
    title,
    titleSource,
    cwd,
    version,
    timestampMs,
  } = input;
  const ts = normalizeTimestamp(undefined, timestampMs);
  const boundedTitle = truncateUtf8ByBytes(
    title,
    MAX_IMPORTED_TITLE_BYTES,
  ).text;
  const payload: CustomTitleRecordPayload = {
    customTitle: boundedTitle,
    ...(titleSource ? { titleSource } : {}),
  };
  const record: ChatRecord = {
    uuid: `imp_title_${targetSessionId}`,
    parentUuid,
    sessionId: targetSessionId,
    timestamp: ts.iso,
    type: 'system',
    subtype: 'custom_title',
    cwd,
    version,
    systemPayload: payload,
  };
  return ensureValidManagedRecord(
    record,
    targetSessionId,
    cwd,
    version,
    ts.iso,
  );
}

interface TrackedOpenCall {
  readonly id: string;
  readonly name: string;
  readonly bytes: number;
}

/**
 * Bounded per-turn tracker and filter for `functionCall` / `functionResponse`
 * pairing on the hot journal path. Answered calls release their slots/bytes
 * immediately; past the cap, overflow `functionCall` parts (and any matching
 * responses for untracked calls once overflow occurs) are omitted from the hot
 * journal so settled model history preserves strict call/response pairing
 * while keeping per-turn heap strictly bounded.
 */
export class HotOpenToolCallTracker {
  private readonly open = new Map<string, TrackedOpenCall>();
  private retainedBytes = 0;
  private overflowCount = 0;

  constructor(
    private readonly maxCalls = MAX_HOT_OPEN_TOOL_CALLS_PER_TURN,
    private readonly maxBytes = MAX_HOT_OPEN_TOOL_CALLS_BYTES,
  ) {}

  get size(): number {
    return this.open.size;
  }

  get overflowCalls(): number {
    return this.overflowCount;
  }

  trackAndFilter(record: ChatRecord): ChatRecord | undefined {
    const parts = record.message?.parts;
    if (!Array.isArray(parts) || parts.length === 0) {
      return record;
    }
    if (record.type === 'assistant') {
      const keptParts: Part[] = [];
      let dropped = false;
      for (const part of parts) {
        if (!isPlainObject(part) || !isPlainObject(part['functionCall'])) {
          keptParts.push(part);
          continue;
        }
        const call = part['functionCall'];
        const id = typeof call['id'] === 'string' ? call['id'] : '';
        const name = typeof call['name'] === 'string' ? call['name'] : '';
        if (id.length === 0 || name.length === 0) {
          keptParts.push(part);
          continue;
        }
        const existing = this.open.get(id);
        const callBytes =
          128 + Buffer.byteLength(id, 'utf8') + Buffer.byteLength(name, 'utf8');
        if (existing) {
          const delta = callBytes - existing.bytes;
          if (this.retainedBytes + delta <= this.maxBytes) {
            this.open.set(id, { id, name, bytes: callBytes });
            this.retainedBytes += delta;
            keptParts.push(part);
          } else {
            // Retain the already-admitted smaller call entry so it still closes
            // cleanly, and omit the oversized duplicate call part.
            this.overflowCount += 1;
            dropped = true;
          }
          continue;
        }
        if (
          this.open.size >= this.maxCalls ||
          this.retainedBytes + callBytes > this.maxBytes
        ) {
          this.overflowCount += 1;
          dropped = true;
          continue;
        }
        this.open.set(id, { id, name, bytes: callBytes });
        this.retainedBytes += callBytes;
        keptParts.push(part);
      }
      if (!dropped) return record;
      if (keptParts.length === 0) return undefined;
      return {
        ...record,
        message: { ...record.message!, parts: keptParts },
      };
    }

    if (record.type === 'tool_result') {
      const keptParts: Part[] = [];
      let droppedResponse = false;
      let keptResponseCount = 0;
      for (const part of parts) {
        if (!isPlainObject(part) || !isPlainObject(part['functionResponse'])) {
          keptParts.push(part);
          continue;
        }
        const id =
          typeof part['functionResponse']['id'] === 'string'
            ? part['functionResponse']['id']
            : '';
        if (id.length === 0) {
          keptParts.push(part);
          keptResponseCount += 1;
          continue;
        }
        const existing = this.open.get(id);
        if (existing) {
          this.open.delete(id);
          this.retainedBytes -= existing.bytes;
          keptParts.push(part);
          keptResponseCount += 1;
        } else if (this.overflowCount > 0) {
          droppedResponse = true;
        } else {
          keptParts.push(part);
          keptResponseCount += 1;
        }
      }
      if (!droppedResponse) return record;
      if (keptResponseCount === 0) return undefined;
      let nextToolCallResult = record.toolCallResult;
      if (nextToolCallResult) {
        const metaCallId = nextToolCallResult.callId;
        const metaKept = keptParts.some(
          (p) =>
            isPlainObject(p) &&
            isPlainObject(p['functionResponse']) &&
            p['functionResponse']['id'] === metaCallId,
        );
        if (!metaKept) {
          nextToolCallResult = undefined;
        }
      }
      const { toolCallResult: _ignored, ...rest } = record;
      return {
        ...rest,
        ...(nextToolCallResult ? { toolCallResult: nextToolCallResult } : {}),
        message: { ...record.message!, parts: keptParts },
      };
    }

    return record;
  }

  values(): DanglingToolCall[] {
    const out: DanglingToolCall[] = [];
    for (const entry of this.open.values()) {
      out.push({ id: entry.id, name: entry.name });
    }
    return out;
  }

  reset(): void {
    this.open.clear();
    this.retainedBytes = 0;
    this.overflowCount = 0;
  }
}

export function mergeClosedDanglingToolCalls(input: {
  readonly publicDanglingByTurn: ReadonlyMap<number, number>;
  readonly hotDanglingByTurn: ReadonlyMap<number, number>;
  readonly firstStreamedPublicTurn: number;
  readonly priorClosedDanglingToolCalls?: number;
  readonly priorClosedDanglingByTurn?: Readonly<Record<number, number>>;
  readonly hasPriorCounts: boolean;
}): { readonly count: number; readonly ambiguousScalarOverlap: boolean } {
  const {
    publicDanglingByTurn,
    hotDanglingByTurn,
    firstStreamedPublicTurn,
    priorClosedDanglingToolCalls,
    priorClosedDanglingByTurn,
    hasPriorCounts,
  } = input;
  if (!hasPriorCounts) {
    const allTurnKeys = new Set<number>([
      ...publicDanglingByTurn.keys(),
      ...hotDanglingByTurn.keys(),
    ]);
    let total = 0;
    for (const turnIdx of allTurnKeys) {
      total += Math.max(
        publicDanglingByTurn.get(turnIdx) ?? 0,
        hotDanglingByTurn.get(turnIdx) ?? 0,
      );
    }
    return { count: total, ambiguousScalarOverlap: false };
  }

  let total = 0;
  const rerunTurnKeys = new Set<number>();
  for (const turnIdx of publicDanglingByTurn.keys()) {
    if (turnIdx >= firstStreamedPublicTurn) rerunTurnKeys.add(turnIdx);
  }
  for (const turnIdx of hotDanglingByTurn.keys()) {
    if (turnIdx >= firstStreamedPublicTurn) rerunTurnKeys.add(turnIdx);
  }
  for (const turnIdx of rerunTurnKeys) {
    total += Math.max(
      publicDanglingByTurn.get(turnIdx) ?? 0,
      hotDanglingByTurn.get(turnIdx) ?? 0,
    );
  }

  if (priorClosedDanglingByTurn) {
    const priorKeys = new Set<number>();
    for (const key of Object.keys(priorClosedDanglingByTurn)) {
      const turnIdx = Number(key);
      if (
        Number.isInteger(turnIdx) &&
        turnIdx >= 0 &&
        turnIdx < firstStreamedPublicTurn
      ) {
        priorKeys.add(turnIdx);
      }
    }
    for (const turnIdx of hotDanglingByTurn.keys()) {
      if (turnIdx < firstStreamedPublicTurn) priorKeys.add(turnIdx);
    }
    for (const turnIdx of priorKeys) {
      const rawVal = priorClosedDanglingByTurn[turnIdx];
      const priorVal =
        typeof rawVal === 'number' && Number.isFinite(rawVal)
          ? Math.max(0, rawVal)
          : 0;
      total += Math.max(priorVal, hotDanglingByTurn.get(turnIdx) ?? 0);
    }
    return { count: total, ambiguousScalarOverlap: false };
  }

  let hotPriorDangling = 0;
  for (const [turnIdx, count] of hotDanglingByTurn.entries()) {
    if (turnIdx < firstStreamedPublicTurn) {
      hotPriorDangling += count;
    }
  }
  const priorScalar =
    typeof priorClosedDanglingToolCalls === 'number' &&
    Number.isFinite(priorClosedDanglingToolCalls)
      ? Math.max(0, priorClosedDanglingToolCalls)
      : 0;
  if (priorScalar > 0 && hotPriorDangling > 0) {
    return { count: 0, ambiguousScalarOverlap: true };
  }
  return {
    count: total + priorScalar + hotPriorDangling,
    ambiguousScalarOverlap: false,
  };
}

function ensureValidManagedRecord(
  record: ChatRecord,
  targetSessionId: string,
  cwd: string,
  version: string,
  fallbackIso: string,
): ChatRecord {
  const firstCheck = validateManagedReaderFacingRecord(record, targetSessionId);
  if ('record' in firstCheck) {
    return firstCheck.record;
  }
  // Drop corrupt toolCallResult.resultDisplay envelope or malformed message fields
  // if they triggered a validation diagnostic on source data.
  const sanitized: ChatRecord = {
    ...record,
    sessionId: targetSessionId,
    cwd: typeof record.cwd === 'string' ? record.cwd : cwd,
    version: typeof record.version === 'string' ? record.version : version,
    timestamp:
      typeof record.timestamp === 'string' &&
      Number.isFinite(Date.parse(record.timestamp))
        ? record.timestamp
        : fallbackIso,
    ...(record.toolCallResult
      ? {
          toolCallResult: {
            ...record.toolCallResult,
            resultDisplay: undefined,
          },
        }
      : {}),
  };
  const secondCheck = validateManagedReaderFacingRecord(
    sanitized,
    targetSessionId,
  );
  if ('record' in secondCheck) {
    return secondCheck.record;
  }
  throw new Error(
    `Normalized import record ${record.uuid} failed Managed record validation: ${secondCheck.error}`,
  );
}
