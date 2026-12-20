/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { deflateSync, inflateSync } from 'fflate';

/**
 * Lossless write-side slimming of the UI-only `toolCallResult.resultDisplay`
 * payload.
 *
 * A long session's transcript stores every tool result twice: once as the
 * model-facing `message.parts[*].functionResponse` (needed to resume the LLM
 * history) and once as `toolCallResult.resultDisplay` (needed only to replay
 * the UI). The display is the larger of the two — a `FileDiff` carries the
 * full `originalContent` and `newContent` alongside the unified `fileDiff`,
 * and a `shell_result` carries both `text` and `output`. On a real 982 MiB
 * session the display alone was 42.85 MiB, of which 33.6 MiB was those two
 * full-file fields.
 *
 * Rather than drop or truncate that payload (which would degrade the diff
 * replay), we compress the whole display with raw DEFLATE and store it in a
 * self-describing envelope. DEFLATE's LZ77 window collapses the repeated
 * full-file text and the duplicated shell `text`/`output` to a single copy,
 * so this is deduplication as well as compression. The envelope is restored
 * to the byte-exact original display at the single transcript validation
 * choke point (`validateTranscriptRecord`) before any consumer reads it, so
 * replay, export and the artifact panel see exactly what they saw before.
 *
 * The envelope lives inside the existing JSONL record — there is no external
 * blob or sidecar file — so session move, delete and archive need no changes,
 * and the vendored Rust scanner never reads `resultDisplay` (it drops
 * `toolCallResult` when pruning and skips `tool_result` lines when searching),
 * so the envelope is invisible to it and the prebuilt binaries stay valid.
 * A fork rewrites its records; it re-runs `slimToolResultDisplay` on write so
 * the size benefit survives the copy.
 *
 * The codec is isomorphic (node + browser): `validateTranscriptRecord` is
 * bundled into the browser daemon SDK and compiled directly from source by
 * `packages/sdk-typescript`'s `tsconfig.public-surface.json`, so this module
 * must avoid node-only runtime dependencies and must not import even types from
 * outside `utils/` (importing `../tools/tools.js` pulls the entire
 * `packages/core/src` type graph into the stricter SDK tsconfig). It uses
 * `fflate` for raw DEFLATE and the standard
 * `TextEncoder`/`TextDecoder`/`btoa`/`atob` globals rather than `node:zlib` or
 * `Buffer`. It lives in the utils leaf layer because the restoration choke
 * point is a utils module and utils must not import runtime values upward from
 * services.
 */

/** Marker key identifying a persisted display envelope. */
const ENVELOPE_KEY = '$qwenDisplayEnvelope';
const ENVELOPE_VERSION = 1;

/** Public marker shared with transcript validation and page budgeting. */
export interface ToolResultDisplayEnvelope {
  readonly $qwenDisplayEnvelope: typeof ENVELOPE_VERSION;
  readonly enc: 'deflate';
  readonly data: string;
}

/**
 * Displays whose canonical JSON is smaller than this stay verbatim, so replay
 * pays no inflate cost for the common small result.
 */
export const TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES = 8192;

/**
 * Hard ceiling on the payload we will envelope. The recording compaction
 * already bounds every display field well below this; the guard only keeps a
 * pathological payload from being compressed into memory.
 */
export const TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES = 4 * 1024 * 1024;

// Largest base64 string we will decode before inflating. A legitimate envelope
// compresses a display whose canonical JSON is at most MAX_BYTES, so its
// compressed bytes cannot exceed MAX_BYTES plus stored-block overhead; the
// ceiling rejects an outsized `data` string before atob() allocates it.
const MAX_COMPRESSED_BYTES = TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES + 64 * 1024;
const MAX_ENCODED_BASE64_LENGTH = Math.ceil(MAX_COMPRESSED_BYTES / 3) * 4;

// Shared decode scratch buffer: `inflateSync` writes at most this many bytes
// and returns the filled prefix, so one extra byte detects an over-ceiling
// payload without allocating per-record output. Decoding is synchronous and
// copies the UTF-8 result out before returning, so a single buffer is safe.
let decodeScratch: Uint8Array | undefined;

const utf8Encoder = new TextEncoder();
// Fatal decoding keeps corrupt payload bytes from silently turning into U+FFFD
// inside a JSON string and passing JSON.parse as a corrupted display.
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

type DisplayEnvelope = ToolResultDisplayEnvelope;

type RestoredCacheEntry =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

// Structural passes (message-group listing/deletion) run the same raw record
// objects through validateTranscriptRecord several times without reading the
// display; memoizing per envelope object keeps each payload inflated once.
// Cached failures keep the diagnostic repeatable without retrying the inflate.
const restoredDisplays = new WeakMap<DisplayEnvelope, RestoredCacheEntry>();

// Records returned by restoreToolResultDisplayEnvelope carry this marker (and
// aggregateTranscriptRecordFragments propagates it) so the page reader can
// apply restored-byte accounting only when a page actually inflated a display.
const restoredRecordMarks = new WeakSet<object>();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeDisplayEnvelope(display: DisplayEnvelope): RestoredCacheEntry {
  try {
    if (display.data.length > MAX_ENCODED_BASE64_LENGTH) {
      throw new Error('encoded display payload exceeds the size ceiling');
    }
    let compressed: Uint8Array;
    try {
      compressed = base64ToBytes(display.data);
    } catch {
      throw new Error('display payload is not valid base64');
    }
    if (compressed.length > MAX_COMPRESSED_BYTES) {
      throw new Error('compressed display payload exceeds the size ceiling');
    }
    const scratch = (decodeScratch ??= new Uint8Array(
      TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES + 1,
    ));
    let inflated: Uint8Array;
    try {
      inflated = inflateSync(compressed, { out: scratch });
    } catch (error) {
      throw new Error(
        `display payload is not valid deflate (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (inflated.length > TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES) {
      throw new Error('inflated display payload exceeds the size ceiling');
    }
    let json: string;
    try {
      json = utf8Decoder.decode(inflated);
    } catch {
      throw new Error('display payload is not valid UTF-8');
    }
    try {
      return { ok: true, value: JSON.parse(json) as unknown };
    } catch {
      throw new Error('display payload is not valid JSON');
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function isToolResultDisplayEnvelope(
  value: unknown,
): value is ToolResultDisplayEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    v[ENVELOPE_KEY] === ENVELOPE_VERSION &&
    v['enc'] === 'deflate' &&
    typeof v['data'] === 'string'
  );
}

export function wasToolResultDisplayRestored(record: unknown): boolean {
  return (
    typeof record === 'object' &&
    record !== null &&
    restoredRecordMarks.has(record)
  );
}

export function markToolResultDisplayRestored(record: object): void {
  restoredRecordMarks.add(record);
}

/**
 * Envelope a tool call result's display for recording when doing so losslessly
 * shrinks it. Returns the input unchanged when there is no display, when it is
 * below the size floor, above the ceiling, already enveloped, or when the
 * envelope would not be smaller than the verbatim display.
 */
export function slimToolResultDisplay<T extends { resultDisplay?: unknown }>(
  toolCallResult: T,
): T {
  const display = toolCallResult.resultDisplay;
  if (
    display === undefined ||
    display === null ||
    isToolResultDisplayEnvelope(display)
  ) {
    return toolCallResult;
  }

  const jsonBytes = utf8Encoder.encode(JSON.stringify(display));
  const originalBytes = jsonBytes.length;
  if (
    originalBytes < TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES ||
    originalBytes > TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES
  ) {
    return toolCallResult;
  }

  const data = bytesToBase64(deflateSync(jsonBytes, { level: 9 }));
  const envelope: DisplayEnvelope = {
    $qwenDisplayEnvelope: ENVELOPE_VERSION,
    enc: 'deflate',
    data,
  };
  // Only commit the envelope when it actually saves bytes; an incompressible
  // payload (already-compressed media, random data) would grow under base64.
  if (utf8Encoder.encode(JSON.stringify(envelope)).length >= originalBytes) {
    return toolCallResult;
  }

  return {
    ...toolCallResult,
    resultDisplay: envelope as T['resultDisplay'],
  };
}

export interface RestoreToolResultDisplayEnvelopeOptions {
  /**
   * Invoked with the decode failure reason when an envelope degrades to an
   * absent display. Kept as a callback so this leaf module stays free of any
   * logger import and browser-bundle safe.
   */
  readonly onCorruptEnvelope?: (error: string) => void;
}

/**
 * Restore a persisted display envelope to its byte-exact original display.
 * Returns the same record reference when there is nothing to restore, so the
 * validation hot path allocates nothing for the overwhelming majority of
 * records that carry no envelope. Each envelope object is inflated at most
 * once (memoized in a WeakMap). Inflation is bounded by the write-side
 * ceiling and a corrupt envelope degrades to an absent display (reporting the
 * failure to the optional callback) rather than leaking the envelope object to
 * a renderer.
 */
export function restoreToolResultDisplayEnvelope<T extends object>(
  record: T,
  options?: RestoreToolResultDisplayEnvelopeOptions,
): T {
  const toolCallResult = (record as Record<string, unknown>)['toolCallResult'];
  if (
    typeof toolCallResult !== 'object' ||
    toolCallResult === null ||
    Array.isArray(toolCallResult)
  ) {
    return record;
  }
  const display = (toolCallResult as Record<string, unknown>)['resultDisplay'];
  if (!isToolResultDisplayEnvelope(display)) return record;

  let restored: unknown;
  let restoredOk = false;
  const cached = restoredDisplays.get(display);
  if (cached) {
    if (!cached.ok) options?.onCorruptEnvelope?.(cached.error);
    restoredOk = cached.ok;
    restored = cached.ok ? cached.value : undefined;
  } else {
    const entry = decodeDisplayEnvelope(display);
    restoredDisplays.set(display, entry);
    if (!entry.ok) options?.onCorruptEnvelope?.(entry.error);
    restoredOk = entry.ok;
    restored = entry.ok ? entry.value : undefined;
  }

  const result = {
    ...record,
    toolCallResult: { ...toolCallResult, resultDisplay: restored },
  } as T;
  if (restoredOk) restoredRecordMarks.add(result);
  return result;
}
