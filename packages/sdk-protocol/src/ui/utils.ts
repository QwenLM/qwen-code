/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonTranscriptToolPhaseBreakdown {
  /** Human approval / parking wait in ms, when observed. */
  approvalWaitMs?: number;
  /** Wait for runtime provisioning / readiness in ms, when observed. */
  runtimeWaitMs?: number;
  /** Control-plane / broker / worker transport overhead in ms, when observed. */
  brokerDispatchMs?: number;
  /** Result capture / persistence / delivery overhead in ms, when observed. */
  deliveryMs?: number;
}

/**
 * Recorded timing for one model request or one tool call, carried on
 * `agent_message_chunk._meta.timing` by paged transcript replay.
 *
 * These frames are emitted at the telemetry record's own position rather than
 * attached to the message they describe, because a transcript page can split
 * the two apart. Readers pair them across their own event window: a request
 * against the next assistant message in scope, a tool against its `callId`.
 *
 * Every field but `kind` and `durationMs` is optional and only ever holds a
 * recorded value — a missing field means the session did not record it.
 */
export interface DaemonTranscriptTimingMeta {
  /** One application-observable model invocation, independent of response ID. */
  executionId?: string;
  kind: 'request' | 'tool';
  /**
   * Epoch ms. A request frame has one whenever its end was recorded: a request
   * is logged when its own stream ends, so its start follows from its
   * duration. A tool frame has one only when the session recorded the call's
   * start — tool calls can be logged after their whole batch settles, so no
   * start is derived for them, and older sessions carry none.
   */
  startedAt?: number;
  durationMs: number;
  /** `kind === 'request'`: dispatch to first user-visible content. */
  ttftMs?: number;
  /** `kind === 'request'`: request start to first user-visible content. */
  firstVisibleOffsetMs?: number;
  /** `kind === 'request'`: 'error' means the request failed. */
  status?: 'ok' | 'error';
  responseId?: string;
  promptId?: string;
  model?: string;
  /** `kind === 'tool'`: the id of the `tool_call` this timing belongs to. */
  callId?: string;
  toolName?: string;
  toolStatus?: 'success' | 'error' | 'cancelled';
  /**
   * Daemon frames carry this on requests only: `logToolCall` does not expand
   * subagent identity, so a daemon tool frame's marker is its `promptId`
   * (`<sessionId>#<agentId>#<round>`). The Managed client projection knows the
   * child session it is splicing in, so its projected child tool frames stamp
   * this field too.
   */
  subagentId?: string;
  /** Canonical 32-char lowercase hex W3C trace ID, when recorded. */
  traceId?: string;
  /**
   * `kind === 'tool'`: redacted stage-timing breakdown (ms), when observed.
   */
  phaseBreakdown?: DaemonTranscriptToolPhaseBreakdown;
}

const W3C_TRACE_ID_RE = /^[0-9a-f]{32}$/;
const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000';

const TOOL_PHASE_BREAKDOWN_KEYS = [
  'approvalWaitMs',
  'runtimeWaitMs',
  'brokerDispatchMs',
  'deliveryMs',
] as const satisfies ReadonlyArray<keyof DaemonTranscriptToolPhaseBreakdown>;

export function normalizeTranscriptTraceId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (!W3C_TRACE_ID_RE.test(value) || value === ALL_ZERO_TRACE_ID) {
    return undefined;
  }
  return value;
}

export function extractToolPhaseBreakdown(
  value: unknown,
): DaemonTranscriptToolPhaseBreakdown | undefined {
  if (!isRecord(value)) return undefined;
  let breakdown: DaemonTranscriptToolPhaseBreakdown | undefined;
  for (const key of TOOL_PHASE_BREAKDOWN_KEYS) {
    if (!Object.hasOwn(value, key)) continue;
    const entry = value[key];
    if (
      typeof entry === 'number' &&
      Number.isSafeInteger(entry) &&
      entry >= 0
    ) {
      if (!breakdown) breakdown = {};
      // Normalize -0 to canonical 0 so downstream formatters never render "-0ms".
      breakdown[key] = entry === 0 ? 0 : entry;
    }
  }
  return breakdown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const entry = value[key];
  return typeof entry === 'string' ? entry : undefined;
}

export function getFiniteNumber(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const entry = value[key];
  return typeof entry === 'number' && Number.isFinite(entry)
    ? entry
    : undefined;
}

/**
 * Read the recorded timing off a session update, or `undefined` when the
 * update is not a timing frame.
 *
 * Paged transcript replay emits these as empty-text `agent_message_chunk`
 * frames, which every other reader normalizes away; this is the accessor for
 * readers that want them. The shape is validated here because the frames
 * arrive off the wire.
 */
export function extractTranscriptTiming(
  update: unknown,
): DaemonTranscriptTimingMeta | undefined {
  if (!isRecord(update)) return undefined;
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const timing = meta && isRecord(meta['timing']) ? meta['timing'] : undefined;
  if (!timing) return undefined;
  const kind = timing['kind'];
  if (kind !== 'request' && kind !== 'tool') return undefined;
  const durationMs = getFiniteNumber(timing, 'durationMs');
  if (durationMs === undefined || durationMs < 0) return undefined;

  // A tool frame carries a start only when the session recorded one; the
  // producer never derives it, so a present value is a measurement.
  const startedAt = getFiniteNumber(timing, 'startedAt');
  const ttftMs = getFiniteNumber(timing, 'ttftMs');
  const firstVisibleOffsetMs = getFiniteNumber(timing, 'firstVisibleOffsetMs');
  const status = timing['status'];
  const toolStatus = timing['toolStatus'];
  const traceId = Object.hasOwn(timing, 'traceId')
    ? normalizeTranscriptTraceId(timing['traceId'])
    : undefined;
  const phaseBreakdown =
    kind === 'tool' && Object.hasOwn(timing, 'phaseBreakdown')
      ? extractToolPhaseBreakdown(timing['phaseBreakdown'])
      : undefined;
  const carriedStrings: Record<string, string> = {};
  const stringKeys =
    kind === 'tool'
      ? ['responseId', 'promptId', 'subagentId', 'callId', 'toolName']
      : ['responseId', 'promptId', 'subagentId', 'model'];
  for (const key of stringKeys) {
    const value = getString(timing, key);
    if (value !== undefined) carriedStrings[key] = value;
  }

  return {
    kind,
    durationMs,
    ...carriedStrings,
    ...(kind === 'request' && getString(timing, 'executionId')?.trim()
      ? { executionId: getString(timing, 'executionId') }
      : {}),
    ...(startedAt !== undefined && startedAt >= 0 ? { startedAt } : {}),
    ...(kind === 'request' && ttftMs !== undefined && ttftMs >= 0
      ? { ttftMs }
      : {}),
    ...(kind === 'request' &&
    firstVisibleOffsetMs !== undefined &&
    firstVisibleOffsetMs >= 0 &&
    firstVisibleOffsetMs <= durationMs
      ? { firstVisibleOffsetMs }
      : {}),
    ...(kind === 'request' && (status === 'ok' || status === 'error')
      ? { status }
      : {}),
    ...(kind === 'tool' &&
    (toolStatus === 'success' ||
      toolStatus === 'error' ||
      toolStatus === 'cancelled')
      ? { toolStatus }
      : {}),
    ...(traceId !== undefined ? { traceId } : {}),
    ...(phaseBreakdown !== undefined ? { phaseBreakdown } : {}),
  };
}

export function getFirstString(
  value: unknown,
  keys: readonly string[],
): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const entry = value[key];
    if (typeof entry === 'string' && entry.trim().length > 0) {
      return entry;
    }
  }
  return undefined;
}

export function stringifyJson(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export function stringifyRedactedJson(value: unknown): string {
  return stringifyJson(redactSensitiveFields(value));
}

const MAX_DETAILS_LENGTH = 4096;

/**
 * Returns a copy of `value` that does not reference the input's backing
 * storage. Engines such as V8 represent slices of large strings as views
 * (SlicedString) that keep the parent alive, so a capped string retained on a
 * transcript block would otherwise pin the entire uncapped payload and defeat
 * the cap. The UTF-8 round-trip forces an independent string.
 */
export function detachString(value: string): string {
  return new TextDecoder('utf-8').decode(new TextEncoder().encode(value));
}

/** Keep the UTF-16 budget without cutting between a surrogate pair. */
export function sliceTextPrefix(text: string, limit: number): string {
  const end = Math.max(0, Math.trunc(limit));
  const last = text.codePointAt(end - 1);
  return text.slice(0, last !== undefined && last > 0xffff ? end - 1 : end);
}

export const MAX_TOOL_NAME_LENGTH = 256;

export function capToolName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length <= MAX_TOOL_NAME_LENGTH) return value;
  const last = value.charCodeAt(MAX_TOOL_NAME_LENGTH - 1);
  const end =
    last >= 0xd800 && last <= 0xdbff
      ? MAX_TOOL_NAME_LENGTH - 1
      : MAX_TOOL_NAME_LENGTH;
  return detachString(value.slice(0, end));
}

/**
 * Caps a rendered details string so a single unbounded payload cannot grow a
 * transcript block without limit.
 */
export function capDetails(details: string): string {
  if (details.length <= MAX_DETAILS_LENGTH) return details;
  return `${detachString(sliceTextPrefix(details, MAX_DETAILS_LENGTH))}... [truncated]`;
}

export function redactSensitiveFields(value: unknown, depth = 0): unknown {
  if (depth > 16) return '[truncated]';
  if (Array.isArray(value)) {
    return value.map((entry) => redactSensitiveFields(entry, depth + 1));
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      isSensitiveKey(key)
        ? '[redacted]'
        : redactSensitiveFields(entry, depth + 1),
    ]),
  );
}

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (
    // Exact matches — only keep names NOT already covered by the suffix
    // / substring rules below. wenshao R3 (qwen3.7-max): the following
    // were redundant and removed — `password` / `apikey` / `idtoken` /
    // `sessiontoken` / `clientsecret` / `xapikey` / `xauthtoken` —
    // already caught by `endsWith('password' | 'token' | 'secret' |
    // 'apikey')` respectively.
    normalized === 'authorization' ||
    normalized === 'auth' ||
    normalized === 'cookie' ||
    normalized === 'setcookie' ||
    normalized === 'credential' ||
    normalized === 'credentials' ||
    normalized === 'passphrase' ||
    normalized === 'xauthkey' ||
    // Suffix matches — each pattern listed once.
    normalized.endsWith('password') ||
    normalized.endsWith('token') ||
    normalized.endsWith('secret') ||
    normalized.endsWith('secretkey') ||
    normalized.endsWith('accesskey') ||
    normalized.endsWith('apikey') ||
    normalized.endsWith('privatekey') ||
    // Token-shaped substrings.
    normalized.includes('accesstoken') ||
    normalized.includes('refreshtoken') ||
    normalized.includes('bearertoken') ||
    normalized.includes('personalaccesstoken')
  );
}

export function getTextContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) return '';
  const text = value['text'];
  return typeof text === 'string' ? text : '';
}

/**
 * PR-C: discriminated content part extracted from a daemon `content` field.
 *
 * Existing `getTextContent` returns only the `text` field, silently dropping
 * multimodal content (`image` / `audio` / `resource`). `extractContentPart`
 * returns the typed shape so renderers can decide how to project each kind:
 * a chat bubble for `text`, a thumbnail for `image`, a play button for
 * `audio`, an attachment link for `resource`.
 *
 * Returns `undefined` for unrecognized payloads — callers should treat that
 * as "skip this content" rather than synthesizing a placeholder.
 */
export type DaemonUiContentPart =
  | { kind: 'text'; text: string }
  | {
      kind: 'image';
      mediaType: string;
      source: { url?: string; data?: string };
    }
  | {
      kind: 'audio';
      mediaType: string;
      source: { url?: string; data?: string };
    }
  | {
      kind: 'resource';
      uri: string;
      mediaType?: string;
      description?: string;
    };

export function extractContentPart(
  value: unknown,
): DaemonUiContentPart | undefined {
  if (typeof value === 'string') return { kind: 'text', text: value };
  if (!isRecord(value)) return undefined;
  const type = value['type'];
  if (type === 'text' || type === undefined) {
    const text = value['text'];
    if (typeof text === 'string') return { kind: 'text', text };
    return undefined;
  }
  if (type === 'image') {
    // Support both formats:
    // 1. { type: 'image', source: { data/url, mediaType } } (SDK format)
    // 2. { type: 'image', data, mimeType } (daemon echo / web-shell format)
    // 3. { type: 'image', data, media_type } (legacy format)
    const source = isRecord(value['source']) ? value['source'] : undefined;
    let url: string | undefined;
    let data: string | undefined;
    if (source) {
      url =
        typeof source['url'] === 'string'
          ? (source['url'] as string)
          : undefined;
      data =
        typeof source['data'] === 'string'
          ? (source['data'] as string)
          : undefined;
    }
    // Fallback: check root-level data (daemon echo format)
    if (!url && !data) {
      data =
        typeof value['data'] === 'string'
          ? (value['data'] as string)
          : undefined;
      url =
        typeof value['url'] === 'string' ? (value['url'] as string) : undefined;
    }
    if (!url && !data) return undefined;
    const mediaType =
      (typeof value['mediaType'] === 'string'
        ? (value['mediaType'] as string)
        : undefined) ??
      (typeof value['mimeType'] === 'string'
        ? (value['mimeType'] as string)
        : undefined) ??
      (typeof value['media_type'] === 'string'
        ? (value['media_type'] as string)
        : undefined) ??
      (source && typeof source['mediaType'] === 'string'
        ? (source['mediaType'] as string)
        : undefined) ??
      'image/*';
    return {
      kind: 'image',
      mediaType,
      source: { ...(url ? { url } : {}), ...(data ? { data } : {}) },
    };
  }
  if (type === 'audio') {
    const source = isRecord(value['source']) ? value['source'] : undefined;
    if (!source) return undefined;
    const mediaType =
      (typeof value['mediaType'] === 'string'
        ? (value['mediaType'] as string)
        : undefined) ?? 'audio/*';
    const url =
      typeof source['url'] === 'string' ? (source['url'] as string) : undefined;
    const data =
      typeof source['data'] === 'string'
        ? (source['data'] as string)
        : undefined;
    if (!url && !data) return undefined;
    return {
      kind: 'audio',
      mediaType,
      source: { ...(url ? { url } : {}), ...(data ? { data } : {}) },
    };
  }
  if (type === 'resource' || type === 'resource_link') {
    const uri =
      typeof value['uri'] === 'string' ? (value['uri'] as string) : undefined;
    if (!uri) return undefined;
    const mediaType =
      typeof value['mediaType'] === 'string'
        ? (value['mediaType'] as string)
        : undefined;
    const description =
      typeof value['description'] === 'string'
        ? (value['description'] as string)
        : undefined;
    return {
      kind: 'resource',
      uri,
      ...(mediaType ? { mediaType } : {}),
      ...(description ? { description } : {}),
    };
  }
  return undefined;
}

const MAX_OUTPUT_TEXT_DEPTH = 64;

export function getOutputText(value: unknown, depth = 0): string {
  if (depth > MAX_OUTPUT_TEXT_DEPTH) return '[output truncated]';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((entry) => getOutputText(entry, depth + 1))
      .filter(Boolean)
      .join('\n');
  }
  if (!isRecord(value)) return value === undefined ? '' : stringifyJson(value);

  for (const key of ['text', 'output', 'stdout', 'stderr', 'rawOutput']) {
    const entry = value[key];
    if (typeof entry === 'string') return entry;
  }

  const content = value['content'];
  if (content !== undefined) {
    const nested = getOutputText(content, depth + 1);
    if (nested) return nested;
  }

  return stringifyJson(value);
}

export function sanitizeTerminalText(text: string): string {
  return text
    .replace(bidiControlPattern, '')
    .replace(oscSequencePattern, '')
    .replace(dcsSequencePattern, '')
    .replace(csiSequencePattern, '')
    .replace(controlCharactersPattern, '');
}

export function stripOscSequences(text: string): string {
  return text.replace(oscSequencePattern, '');
}

const nul = String.fromCharCode(0x00);
const backspace = String.fromCharCode(0x08);
const verticalTab = String.fromCharCode(0x0b);
const formFeed = String.fromCharCode(0x0c);
const carriageReturn = String.fromCharCode(0x0d);
const shiftOut = String.fromCharCode(0x0e);
const unitSeparator = String.fromCharCode(0x1f);
const deleteChar = String.fromCharCode(0x7f);
const c1End = String.fromCharCode(0x9f);
const escapeChar = String.fromCharCode(0x1b);
const bell = String.fromCharCode(0x07);

const controlCharactersPattern = new RegExp(
  `[${nul}-${backspace}${verticalTab}${formFeed}${carriageReturn}${shiftOut}-${unitSeparator}${deleteChar}-${c1End}]`,
  'g',
);

const oscSequencePattern = new RegExp(
  `${escapeChar}\\][^${bell}${escapeChar}]*(?:${bell}|${escapeChar}\\\\)`,
  'g',
);
const dcsSequencePattern = new RegExp(
  `${escapeChar}P[^${escapeChar}]*${escapeChar}\\\\`,
  'g',
);
const csiSequencePattern = new RegExp(`${escapeChar}\\[[0-?]*[ -/]*[@-~]`, 'g');
const bidiControlPattern = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
