/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import type { ChatRecord } from './chatRecordingService.js';
import { isSessionContextPart } from './session-notes-state.js';
import {
  InvalidSessionTranscriptCursorError,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptPageTooLargeError,
  type SessionTranscriptReader,
} from './session-transcript-reader.js';
import { estimateContextTextTokens } from './tokenEstimation.js';

export interface SessionHistoryRequest {
  action: 'list' | 'search' | 'read';
  query?: string;
  role?: 'user' | 'assistant' | 'tool';
  ref?: string;
  start?: number;
  cursor?: string;
  limit?: number;
}

interface HistoryEntry {
  ref: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  start?: number;
  truncated?: boolean;
  nextStart?: number;
}

interface ProjectedHistoryEntry extends HistoryEntry {
  redactionIncomplete: boolean;
}

interface HistoryCursor {
  snapshot: string;
  offset: number;
  part: number;
  query?: string;
  role?: SessionHistoryRequest['role'];
  action: 'list' | 'search';
}

const RECORDED_MEDIA_OMITTED = '[Recorded media omitted]';
const REDACTION_TRUNCATED = '[Recorded text truncated during redaction]';
const HISTORY_NOTICE =
  'Recorded content only; original tool output may already be truncated and artifacts may be unavailable.';
const REDACTION_NOTICE =
  'Redaction was incomplete; some recorded text was withheld and results may omit matches.';
const NOTICE_BUDGET_CHARS = 215;

const MEDIA_KIND = '(?:(?:input_|output_)?(?:image|audio|video)(?:_url)?)';
const RECORDED_MEDIA_KIND = new RegExp('^' + MEDIA_KIND + '$', 'iu');
const MEDIA_FIELD =
  '(?:thoughtSignature|encrypted_content|reasoning_details|providerMetadata|(?:inline|file)[_-]?data|b64_json|bytesBase64Encoded|(?:mime|media)[_-]?type)';
const RECORDED_MEDIA_FIELD = new RegExp('^' + MEDIA_FIELD + '$', 'iu');

const RECORDED_MEDIA_CUE = new RegExp(
  'data:|"(?:' + MEDIA_FIELD + '|' + MEDIA_KIND + '|base64)"',
  'iu',
);

interface RedactionState {
  incomplete: boolean;
}

function redactUncertainText(state: RedactionState): string {
  state.incomplete = true;
  return REDACTION_TRUNCATED;
}

function hasRecordedMediaCue(
  fragment: string,
  inspectNestedStrings = true,
): boolean {
  if (/data:/iu.test(fragment)) return true;
  let typeValueStart = -1;
  // A malformed value elsewhere in a container does not prevent valid
  // quoted tokens from identifying encoded keys or media metadata.
  for (const token of fragment.matchAll(/("(?:\\.|[^"\\])*")(\s*:)?/gu)) {
    const [span, literal, colon] = token;
    if (!literal) continue;
    const escaped = literal.includes('\\');
    try {
      const decoded = escaped
        ? (JSON.parse(literal) as string)
        : literal.slice(1, -1);
      if (
        colon &&
        (RECORDED_MEDIA_FIELD.test(decoded) ||
          (decoded.includes('_') && RECORDED_MEDIA_KIND.test(decoded)))
      ) {
        return true;
      }
      if (
        !colon &&
        typeValueStart >= 0 &&
        !fragment.slice(typeValueStart, token.index).trim() &&
        (RECORDED_MEDIA_KIND.test(decoded) || /^base64$/iu.test(decoded))
      ) {
        return true;
      }
      if (
        !colon &&
        escaped &&
        inspectNestedStrings &&
        /[{[]/u.test(decoded) &&
        hasRecordedMediaCue(decoded, false)
      ) {
        return true;
      }
      typeValueStart =
        colon && decoded === 'type' ? token.index + span.length : -1;
    } catch {
      // The enclosing fragment is already being handled as malformed JSON.
      typeValueStart = -1;
    }
  }
  return false;
}

function countJsonProperties(text: string): number {
  let count = 0;
  for (const [, colon] of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/gu)) {
    if (colon) count++;
  }
  return count;
}

function redactRecordedJson(
  text: string,
  state: RedactionState,
): string | undefined {
  try {
    const parsed: unknown = JSON.parse(
      text,
      (_key, value: unknown, context?: { source?: string }) =>
        typeof value === 'number' && context?.source
          ? (
              JSON as typeof JSON & { rawJSON(source: string): unknown }
            ).rawJSON(context.source)
          : value,
    );
    // Keep numeric spellings and precision when redacting a JSON transcript.
    const redacted = JSON.stringify(parsed, (key, value: unknown) =>
      redactRecordedMediaValue(key, value, state),
    ).replace(/"(?:\\.|[^"\\])*"/gu, (literal) => {
      const decoded = JSON.parse(literal) as string;
      const value = redactRecordedMediaText(decoded, state);
      return value === decoded ? literal : JSON.stringify(value);
    });
    const serialized = JSON.stringify(parsed);
    // Parsing can hide an earlier duplicate property before redaction sees it.
    return redacted === serialized &&
      (text === serialized ||
        countJsonProperties(text) === countJsonProperties(serialized))
      ? text
      : redacted;
  } catch (error) {
    // A redaction resource failure must not expose valid JSON as plain text.
    if (!(error instanceof SyntaxError)) return redactUncertainText(state);
    return undefined;
  }
}

function redactEmbeddedRecordedJson(
  text: string,
  state: RedactionState,
): string {
  const starts = /\{(?=\s*["}])|\[(?=\s*[{"[\]tfn0-9-])|"/gu;
  const chunks: string[] = [];
  let copied = 0;
  let unfinishedStart: number | undefined;
  // A malformed enclosing fragment can force retries from inner openings.
  // Bound that work and omit the tail starting at the first unfinished scan.
  let remaining = 4 * text.length;
  for (let start = starts.exec(text); start; start = starts.exec(text)) {
    const isString = start[0] === '"';
    let inString = isString;
    let lastEscape = -1;
    let depth = isString ? 0 : 1;
    let end: number | undefined;
    for (let i = start.index + 1; i < text.length; i++) {
      if (--remaining < 0) {
        const unresolvedStart = Math.max(
          copied,
          unfinishedStart ?? start.index,
        );
        const remainder = text.slice(unresolvedStart);
        return (
          chunks.join('') +
          text.slice(copied, unresolvedStart) +
          (remainder.includes('\\') || RECORDED_MEDIA_CUE.test(remainder)
            ? redactUncertainText(state)
            : remainder)
        );
      }
      const char = text[i];
      if (inString) {
        if (char === '\\') {
          lastEscape = i;
          i++;
        } else if (char === '"') {
          if (isString) {
            end = i + 1;
            break;
          }
          inString = false;
        }
      } else if (char === '"') {
        inString = true;
      } else if (char === '{' || char === '[') {
        depth++;
      } else if ((char === '}' || char === ']') && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    const fragment = text.slice(start.index, end);
    if (end === undefined) {
      unfinishedStart ??= start.index;
      if (isString && lastEscape >= 0) {
        const cutEscape =
          text.length - lastEscape <= 5 &&
          /^\\(?:u[0-9a-f]{0,3})?$/iu.test(text.slice(lastEscape));
        const completed =
          text.slice(start.index, cutEscape ? lastEscape : text.length) + '"';
        const redacted = redactRecordedJson(completed, state);
        if (redacted !== undefined && redacted !== completed)
          return chunks.join('') + text.slice(copied, start.index) + redacted;
      } else if (
        /^(?:\[\s*)*\{\s*"[^"\\]*(?:\\.[^"\\]*)*"\s*:/u.test(fragment) &&
        hasRecordedMediaCue(fragment)
      ) {
        return (
          chunks.join('') +
          text.slice(copied, start.index) +
          redactUncertainText(state)
        );
      }
      continue;
    }
    if (isString && lastEscape < 0) continue;

    // This quote can instead be the first JSON key or array item in prose.
    if (isString && /[{[]\s*"$/u.test(fragment)) continue;
    const parsed = redactRecordedJson(fragment, state);
    const redacted =
      parsed ??
      (!isString && hasRecordedMediaCue(fragment)
        ? redactUncertainText(state)
        : undefined);
    if (redacted === undefined) continue;
    if (redacted !== fragment) {
      chunks.push(text.slice(copied, start.index), redacted);
      copied = end;
    }
    // An unchanged scalar may have ended at the start of an encoded value.
    starts.lastIndex = isString && redacted === fragment ? end - 1 : end;
  }
  return chunks.length ? chunks.join('') + text.slice(copied) : text;
}

function redactRecordedMediaText(text: string, state: RedactionState): string {
  // Escapes can hide recognized tokens in valid JSON and are an inspection
  // trigger. A backslash on its own says nothing about a small fragment's body.
  if (!text.includes('\\') && !RECORDED_MEDIA_CUE.test(text)) return text;
  if (/^\s*[{["]/u.test(text)) {
    const redacted = redactRecordedJson(text, state);
    if (redacted !== undefined) return redacted;
  }

  const jsonRedacted = redactEmbeddedRecordedJson(text, state);
  const redacted = jsonRedacted.replace(
    /data:(?:[^=,:"'<>]|=(?:[ \t\r\n]*"[^"\\]*(?:\\[\s\S][^"\\]*)*"|(?![ \t\r\n]*")))*;base64,[^"'<>)\]}]*/giu,
    RECORDED_MEDIA_OMITTED,
  );
  // Raw media (for example SVG) can contain quotes, spaces and nested markup;
  // its boundary inside ordinary text cannot be inferred safely.
  if (
    /^data:(?:[^,]*;base64,|(?:image|audio|video)\/[^,]*,)/iu.test(redacted) ||
    /data:(?:image|audio|video)\/[^,:]*,/iu.test(redacted)
  )
    return RECORDED_MEDIA_OMITTED;
  return redacted;
}

function redactRecordedMediaValue(
  key: string,
  entry: unknown,
  state: RedactionState,
): unknown {
  if (
    [
      'thoughtSignature',
      'encrypted_content',
      'reasoning_details',
      'providerMetadata',
    ].includes(key)
  )
    return undefined;
  if (/^(?:inline|file)[_-]?data$/iu.test(key)) return RECORDED_MEDIA_OMITTED;
  if (key === 'b64_json' || key === 'bytesBase64Encoded')
    return RECORDED_MEDIA_OMITTED;
  if (entry && typeof entry === 'object') {
    const type =
      'type' in entry && typeof entry.type === 'string' ? entry.type : '';
    if (RECORDED_MEDIA_KIND.test(type)) return RECORDED_MEDIA_OMITTED;

    const hasMediaBody = 'data' in entry || 'source' in entry;
    // Protocol wrappers (input_audio, video_url, etc.) identify a media body
    // even when it is recorded without its enclosing typed content block.
    if (
      key.includes('_') &&
      RECORDED_MEDIA_KIND.test(key) &&
      (hasMediaBody || 'url' in entry)
    ) {
      return RECORDED_MEDIA_OMITTED;
    }
    if (
      hasMediaBody &&
      (/^base64$/iu.test(type) ||
        Object.keys(entry).some((name) =>
          /^(?:mime|media)[_-]?type$/iu.test(name),
        ))
    ) {
      return RECORDED_MEDIA_OMITTED;
    }
  }
  if (typeof entry === 'string') return redactRecordedMediaText(entry, state);
  return entry;
}

function historyJson(value: unknown, state: RedactionState): string {
  return redactRecordedMediaText(
    JSON.stringify(value, (key, entry: unknown) =>
      redactRecordedMediaValue(key, entry, state),
    ),
    state,
  );
}

function historyPartText(part: Part, state: RedactionState): string {
  if (typeof part.text === 'string')
    return redactRecordedMediaText(part.text, state);
  if (part.functionCall) {
    return `${part.functionCall.name}\n${historyJson(part.functionCall.args ?? {}, state)}`;
  }
  if (part.functionResponse) {
    const response = part.functionResponse;
    return `${response.name}\n${historyJson(response.response ?? {}, state)}${response.parts?.length ? '\n[Media/attachment parts omitted; use the original artifact with the appropriate tool if it is still available.]' : ''}`;
  }
  if (part.inlineData || part.fileData) {
    return '[Recorded media; content is not inlined. The original artifact may no longer be available.]';
  }
  return '';
}

function projectHistory(record: ChatRecord): ProjectedHistoryEntry[] {
  if (
    record.type === 'system' ||
    record.subtype === 'realtime_message' ||
    (record.type === 'user' && record.provenance === 'system')
  )
    return [];
  const parts = Array.isArray(record.message?.parts)
    ? record.message.parts
    : [];
  return parts.flatMap((part, index) => {
    if (
      !part ||
      typeof part !== 'object' ||
      part.thought ||
      isSessionContextPart(part)
    )
      return [];
    const state = { incomplete: false };
    const text = historyPartText(part, state);
    if (!text) return [];
    return [
      {
        ref: `${record.uuid}:${index}`,
        role:
          record.type === 'tool_result'
            ? ('tool' as const)
            : record.type === 'assistant'
              ? ('assistant' as const)
              : ('user' as const),
        text,
        redactionIncomplete: state.incomplete,
      },
    ];
  });
}

export class SessionHistoryService {
  private readonly cursors = new Map<string, HistoryCursor>();

  constructor(
    private readonly getReader: () => SessionTranscriptReader,
    private readonly sessionId: string,
    private readonly remainingTokens: () => number,
  ) {}

  async query(
    request: SessionHistoryRequest,
    signal: AbortSignal,
  ): Promise<string> {
    const tokenBudget = Math.min(2048, this.remainingTokens());
    if (tokenBudget < 256) {
      throw new Error(
        'Too little context remains for history retrieval. Save notes and start a new context first.',
      );
    }
    const reader = this.getReader();
    const fits = (value: unknown) => {
      const text = JSON.stringify(value);
      return (
        Buffer.byteLength(text, 'utf8') <= 16 * 1024 &&
        estimateContextTextTokens(text) <= tokenBudget
      );
    };
    const clip = (
      { redactionIncomplete, ...entry }: ProjectedHistoryEntry,
      start: number,
      preview: boolean,
    ): HistoryEntry => {
      if (start > 0) entry = { ...entry, start };
      let low = 0;
      let high = Math.min(entry.text.length - start, preview ? 240 : 16 * 1024);
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (
          fits({
            entries: [
              {
                ...entry,
                text: entry.text.slice(start, start + middle),
                truncated: true,
                nextStart: start + middle,
              },
            ],
            nextCursor: 'x'.repeat(36),
            partial: true,
            notice: 'x'.repeat(NOTICE_BUDGET_CHARS),
          })
        )
          low = middle;
        else high = middle - 1;
      }
      if (low > 0 && /[\uD800-\uDBFF]/u.test(entry.text[start + low - 1]))
        low--;
      const end = start + low;
      return {
        ...entry,
        text: entry.text.slice(start, end),
        ...(redactionIncomplete || end < entry.text.length
          ? { truncated: true }
          : {}),
        ...(end < entry.text.length ? { nextStart: end } : {}),
      };
    };

    if (request.action === 'read') {
      const match = /^([^:]+):(\d+)$/u.exec(request.ref ?? '');
      if (!match)
        throw new Error('Use a history ref returned by list or search.');
      const page = await reader
        .readContextHistory(this.sessionId, { recordId: match[1] }, signal)
        .catch((error: unknown) => {
          if (error instanceof SessionTranscriptPageTooLargeError) {
            throw new Error(
              'This recorded entry is too large for history retrieval. Use its original file or artifact if available; list and search can continue past it.',
              { cause: error },
            );
          }
          if (
            error instanceof InvalidSessionTranscriptCursorError ||
            error instanceof SessionTranscriptSnapshotUnavailableError
          ) {
            throw new Error(
              'This reference is not available on the current session branch.',
              { cause: error },
            );
          }
          throw error;
        });
      const entry = page.records
        .flatMap(projectHistory)
        .find((item) => item.ref === request.ref);
      if (!entry)
        throw new Error(
          'This reference is not available on the current session branch.',
        );
      const start = request.start ?? 0;
      if (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        start > entry.text.length
      )
        throw new Error('Invalid history text offset.');
      return JSON.stringify({
        entries: [clip(entry, start, false)],
        notice: entry.redactionIncomplete
          ? `${HISTORY_NOTICE} ${REDACTION_NOTICE}`
          : HISTORY_NOTICE,
      });
    }

    const saved =
      request.cursor !== undefined
        ? this.cursors.get(request.cursor)
        : undefined;
    if (request.cursor !== undefined && !saved)
      throw new Error('History cursor expired. Start a new list or search.');
    if (request.action === 'list' && request.query !== undefined)
      throw new Error('Use search to filter history with a literal query.');
    if (
      saved &&
      (saved.action !== request.action ||
        (request.query !== undefined && request.query !== saved.query) ||
        (request.role !== undefined && request.role !== saved.role))
    ) {
      throw new Error(
        'Continue a history cursor with the same action and filters.',
      );
    }
    const query = saved?.query ?? request.query;
    const role = saved?.role ?? request.role;
    if (request.action === 'search' && !query)
      throw new Error('A nonempty literal search query is required.');
    const offset = saved?.offset ?? 0;
    const page = await reader
      .readContextHistory(
        this.sessionId,
        { snapshot: saved?.snapshot, offset, limit: 100 },
        signal,
      )
      .catch((error: unknown) => {
        if (
          error instanceof InvalidSessionTranscriptCursorError ||
          error instanceof SessionTranscriptSnapshotUnavailableError
        ) {
          throw new Error(
            'History cursor expired. Start a new list or search.',
            {
              cause: error,
            },
          );
        }
        throw error;
      });
    const entries: HistoryEntry[] = [];
    const limit = Math.min(request.limit ?? 20, 20);
    let next: HistoryCursor | undefined;
    let redactionIncomplete = false;
    outer: for (let i = 0; i < page.records.length; i++) {
      const projected = projectHistory(page.records[i]);
      for (
        let part = i === 0 ? (saved?.part ?? 0) : 0;
        part < projected.length;
        part++
      ) {
        signal.throwIfAborted();
        const entry = projected[part];
        if (role && entry.role !== role) continue;
        redactionIncomplete ||= entry.redactionIncomplete;
        if (request.action === 'search' && !entry.text.includes(query!))
          continue;
        const preview = clip(
          entry,
          request.action === 'search'
            ? Math.max(0, entry.text.indexOf(query!) - 40)
            : 0,
          true,
        );
        if (
          entries.length >= limit ||
          !fits({
            entries: [...entries, preview],
            nextCursor: 'x'.repeat(36),
            partial: true,
            notice: 'x'.repeat(NOTICE_BUDGET_CHARS),
          })
        ) {
          next = {
            snapshot: page.snapshot,
            offset: (page.startOffset ?? offset) + i,
            part,
            action: request.action,
            query,
            role,
          };
          break outer;
        }
        entries.push(preview);
      }
    }
    if (!next && page.nextOffset !== undefined) {
      next = {
        snapshot: page.snapshot,
        offset: page.nextOffset,
        part: 0,
        action: request.action,
        query,
        role,
      };
    }
    let nextCursor: string | undefined;
    if (next) {
      nextCursor = randomUUID();
      this.cursors.set(nextCursor, next);
      if (this.cursors.size > 32)
        this.cursors.delete(this.cursors.keys().next().value!);
    }
    const sourceNotice = page.omittedOversizedRecords
      ? 'Oversized recorded entries were omitted. Results are incomplete; use the original file or artifact if available.'
      : page.gaps.length > 0
        ? 'The recorded branch has gaps. Results are incomplete; original artifacts may be unavailable.'
        : HISTORY_NOTICE;
    return JSON.stringify({
      entries,
      ...(nextCursor ? { nextCursor } : {}),
      ...(nextCursor || redactionIncomplete ? { partial: true } : {}),
      notice: redactionIncomplete
        ? `${sourceNotice} ${REDACTION_NOTICE}`
        : sourceNotice,
    });
  }
}
