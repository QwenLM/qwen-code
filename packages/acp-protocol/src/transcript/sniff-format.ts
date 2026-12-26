/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptFormat } from './types.js';

const MANAGED_SUBTYPES = new Set([
  'managed_session_header_v1',
  'managed_session_event_v1',
  'managed_session_commit_v1',
  'managed_session_snapshot_base_v1',
]);

/** Entry types that exist exclusively in Harness transcripts. */
export const HARNESS_METADATA_ENTRY_TYPES: ReadonlySet<string> = new Set([
  'custom-title',
  'ai-title',
  'last-prompt',
  'runtime-config',
  'active-leaf',
  'file-history-snapshot',
  'worktree-state',
  'mode',
  'summary',
  'tag',
  'workspace-directories',
  'content-replacement',
  'token-stats',
  'relocated',
  'attachment',
]);

const HARNESS_SYSTEM_SUBTYPES = new Set([
  'compact_boundary',
  'local_command',
  'local_command_output',
  'session_state_changed',
  'turn_duration',
  'api_error',
  'stop_hook_summary',
]);

const LEGACY_RECORD_TYPES = new Set([
  'user',
  'assistant',
  'tool_result',
  'system',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Tolerant JSONL line parser that handles UTF-8 BOM and concatenated `}{`
 * objects without Node.js dependencies.
 */
export function parseJsonLineObjects(line: string): {
  objects: Array<Record<string, unknown>>;
  complete: boolean;
} {
  const trimmed = line.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return { objects: [], complete: true };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainObject(parsed)
      ? { objects: [parsed], complete: true }
      : { objects: [], complete: false };
  } catch {
    return recoverConcatenatedObjects(trimmed);
  }
}

function recoverConcatenatedObjects(text: string): {
  objects: Array<Record<string, unknown>>;
  complete: boolean;
} {
  const objects: Array<Record<string, unknown>> = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  let complete = true;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) {
        start = i;
      }
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          const slice = text.slice(start, i + 1);
          try {
            const parsed: unknown = JSON.parse(slice);
            if (isPlainObject(parsed)) {
              objects.push(parsed);
            } else {
              complete = false;
            }
          } catch {
            complete = false;
          }
          start = -1;
        }
      } else {
        complete = false;
      }
    } else if (depth === 0 && !/\s/.test(ch)) {
      complete = false;
    }
  }

  if (depth !== 0 || inString || objects.length === 0) {
    complete = false;
  }
  return { objects, complete };
}

/**
 * True when a parsed JSONL record identifies a Managed Session transcript
 * (either a `managed_session_*` record or a `session_execution_engine` record
 * declaring `engine: 'managed'`).
 */
export function isManagedRecordObject(obj: Record<string, unknown>): boolean {
  if (obj['type'] !== 'system') return false;
  const subtype = obj['subtype'];
  if (typeof subtype === 'string' && MANAGED_SUBTYPES.has(subtype)) {
    return true;
  }
  if (subtype === 'session_execution_engine') {
    const payload = obj['systemPayload'];
    if (isPlainObject(payload) && payload['engine'] === 'managed') {
      return true;
    }
  }
  return false;
}

/**
 * True when a parsed JSONL object has Harness `TranscriptEntry` structure
 * rather than legacy `ChatRecord` structure.
 */
export function isHarnessEntryObject(obj: Record<string, unknown>): boolean {
  if (isManagedRecordObject(obj)) return false;
  const type = obj['type'];
  if (typeof type !== 'string') return false;
  if (HARNESS_METADATA_ENTRY_TYPES.has(type)) {
    return true;
  }
  if (type !== 'user' && type !== 'assistant' && type !== 'system') {
    return false;
  }

  const message = obj['message'];
  if (isPlainObject(message)) {
    if (Array.isArray(message['parts'])) {
      return false;
    }
    if (
      typeof message['content'] === 'string' ||
      Array.isArray(message['content'])
    ) {
      return true;
    }
  }

  if (typeof obj['userType'] === 'string') {
    return true;
  }

  if (type === 'system' && obj['systemPayload'] === undefined) {
    const subtype = obj['subtype'];
    if (
      typeof obj['content'] === 'string' &&
      (obj['level'] === 'info' ||
        obj['level'] === 'error' ||
        (typeof subtype === 'string' && HARNESS_SYSTEM_SUBTYPES.has(subtype)))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * True when a parsed JSONL object matches the legacy `ChatRecord` shape.
 */
export function isLegacyChatRecordObject(
  obj: Record<string, unknown>,
): boolean {
  if (isManagedRecordObject(obj) || isHarnessEntryObject(obj)) {
    return false;
  }
  const type = obj['type'];
  if (typeof type !== 'string' || !LEGACY_RECORD_TYPES.has(type)) {
    return false;
  }
  return (
    typeof obj['uuid'] === 'string' && typeof obj['sessionId'] === 'string'
  );
}

/**
 * Classifies a list of leading parsed JSONL objects into `'managed'`,
 * `'harness'`, `'legacy'`, or `'unknown'`.
 *
 * Managed markers take absolute precedence so managed journals are never
 * misclassified as Harness or Legacy.
 */
export function sniffTranscriptFormatFromObjects(
  objects: ReadonlyArray<Record<string, unknown>>,
): TranscriptFormat {
  let sawHarness = false;
  let sawLegacy = false;

  for (const obj of objects) {
    if (isManagedRecordObject(obj)) {
      return 'managed';
    }
    if (isHarnessEntryObject(obj)) {
      sawHarness = true;
    } else if (isLegacyChatRecordObject(obj)) {
      sawLegacy = true;
    }
  }

  if (sawHarness) return 'harness';
  if (sawLegacy) return 'legacy';
  return 'unknown';
}

const DEFAULT_SNIFF_MAX_LINES = 16;

/**
 * Sniffs transcript format from raw JSONL text (typically a head window).
 * Scans up to `maxLines` non-empty lines so metadata-first Harness files
 * (e.g. `runtime-config` or `file-history-snapshot` before the first message)
 * and managed headers are reliably distinguished.
 */
export function sniffTranscriptFormatFromText(
  text: string,
  maxLines: number = DEFAULT_SNIFF_MAX_LINES,
): TranscriptFormat {
  const objects: Array<Record<string, unknown>> = [];
  let nonEmptyLines = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    nonEmptyLines++;
    const parsed = parseJsonLineObjects(trimmed);
    for (const obj of parsed.objects) {
      objects.push(obj);
    }
    if (nonEmptyLines >= maxLines) {
      break;
    }
  }

  return sniffTranscriptFormatFromObjects(objects);
}
