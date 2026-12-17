/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import type {
  ModelRequestObservation,
  ModelRequestObserver,
} from '../model-request/types.js';
import { redactQoderApiSensitiveText } from '../protocol/provider/qoder-api-error.js';

const MAX_RECORDS = 256;
const MAX_ENVELOPE_BYTES = 128 * 1024;
const ENVELOPE_RESERVE_BYTES = 512;
const MAX_DATA_BYTES = 16 * 1024;
const MAX_STRING_LENGTH = 2048;
let fallbackRunSequence = 0;
const OMITTED_KEYS =
  /^(?:prompt|system|system_prompt|instructions|messages|content|contents|input|output|body|request_body|response_body|raw|raw_response|response|payload|tools|functions|schema|json_schema|custom_context|chat_context|stack)$/i;
const SECRET_KEYS =
  /api[_-]?key|authorization|password|secret|credential|access[_-]?token|refresh[_-]?token|pass[_-]?key|line[_-]?up[_-]?(?:id|type)|cookie|headers|signature|^(?:token|auth)$/i;

export interface CompactionRequestTraceRecord {
  seq: number;
  fork_index?: number;
  kind: string;
  request_id?: string;
  initial_request_id?: string;
  model?: string;
  at_ms: number;
  elapsed_ms: number;
  data: Record<string, unknown>;
}

export interface CompactionRequestTraceEnvelope {
  version: 1;
  run_id: string;
  records: CompactionRequestTraceRecord[];
  truncated: boolean;
  /** Records omitted from the accumulated snapshot, not incremental emissions. */
  dropped_records: number;
}

export interface CompactionRequestTrace {
  readonly runId: string;
  beginFork(): { index: number; onObservation: ModelRequestObserver };
  recordRecovery(data: Record<string, unknown>): void;
  snapshot(): CompactionRequestTraceEnvelope;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function safeNow(): number {
  try {
    return finiteNumber(Date.now()) ?? 0;
  } catch {
    return 0;
  }
}

function monotonicNow(): number | undefined {
  try {
    return finiteNumber(performance.now());
  } catch {
    return undefined;
  }
}

function safeString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return redactQoderApiSensitiveText(value.slice(0, 8192)).slice(
    0,
    MAX_STRING_LENGTH,
  );
}

/** Only bounded metadata is traversed; bodies, credentials and accessors are omitted. */
function sanitizeData(input: unknown): Record<string, unknown> {
  let bytes = MAX_DATA_BYTES;
  let nodes = 512;
  let truncated = false;
  const seen = new WeakSet<object>();
  const visit = (value: unknown, key: string, depth: number): unknown => {
    if (value === undefined) return undefined;
    if (--nodes < 0 || bytes <= 0 || depth > 8) {
      truncated = true;
      return undefined;
    }
    if (value === null || typeof value === 'boolean') {
      bytes -= 5;
      return value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return undefined;
      bytes -= String(value).length;
      return value;
    }
    if (typeof value === 'string') {
      let text = safeString(value)!;
      if (text.length < value.length) truncated = true;
      if (/url|endpoint/i.test(key)) {
        try {
          const url = new URL(text);
          text = url.origin + url.pathname;
        } catch {
          return undefined;
        }
      }
      while (
        Buffer.byteLength(JSON.stringify(text)) > bytes &&
        text.length > 0
      ) {
        text = text.slice(0, Math.floor(text.length / 2));
        truncated = true;
      }
      bytes -= Buffer.byteLength(JSON.stringify(text));
      return text;
    }
    if (typeof value !== 'object') return undefined;
    if (seen.has(value)) {
      truncated = true;
      return undefined;
    }
    seen.add(value);
    try {
      const descriptors = Object.getOwnPropertyDescriptors(value);
      if (Array.isArray(value)) {
        if (value.length > 64) truncated = true;
        const values: unknown[] = [];
        for (let index = 0; index < Math.min(value.length, 64); index++) {
          const descriptor = descriptors[String(index)];
          if (!descriptor || !('value' in descriptor)) {
            truncated = true;
            continue;
          }
          const safe = visit(descriptor.value, key, depth + 1);
          if (safe !== undefined) values.push(safe);
          if (bytes <= 0 || nodes <= 0) break;
        }
        return values;
      }
      const entries: Array<[string, unknown]> = [];
      let count = 0;
      for (const [field, descriptor] of Object.entries(descriptors)) {
        if (
          !descriptor.enumerable ||
          OMITTED_KEYS.test(field) ||
          SECRET_KEYS.test(field)
        )
          continue;
        if (++count > 128 || field.length > 128 || bytes <= 0 || nodes <= 0) {
          truncated = true;
          break;
        }
        if (!('value' in descriptor)) {
          truncated = true;
          continue;
        }
        bytes -= Buffer.byteLength(field) + 4;
        const safe = visit(descriptor.value, field, depth + 1);
        if (safe !== undefined) entries.push([field, safe]);
      }
      return Object.fromEntries(entries);
    } catch {
      truncated = true;
      return undefined;
    } finally {
      seen.delete(value);
    }
  };
  const safe = visit(input, '', 0);
  const result =
    safe && typeof safe === 'object' && !Array.isArray(safe)
      ? (safe as Record<string, unknown>)
      : {};
  if (truncated) result['trace_data_truncated'] = true;
  return result;
}

/** Request tracing is best effort and must never change compaction execution. */
export function createCompactionRequestTrace(options: {
  config?: Config | null;
  sessionId: string;
  taskId?: string;
}): CompactionRequestTrace {
  const startedAt = safeNow();
  const startedMonotonic = monotonicNow();
  let runId: string;
  try {
    runId = randomUUID();
  } catch {
    runId = `compaction-${startedAt}-${++fallbackRunSequence}`;
  }
  const records: CompactionRequestTraceRecord[] = [];
  let retainedBytes = 2;
  let sequence = 0;
  let forkIndex = 0;
  let droppedRecords = 0;
  let truncated = false;
  const envelope = (
    items: CompactionRequestTraceRecord[],
  ): CompactionRequestTraceEnvelope => ({
    version: 1,
    run_id: runId,
    records: items,
    truncated,
    dropped_records: droppedRecords,
  });
  const append = (
    observation:
      | ModelRequestObservation
      | { kind: 'recovery'; data: Record<string, unknown> },
    index?: number,
  ): void => {
    const seq = ++sequence;
    try {
      const observed = observation as Partial<ModelRequestObservation>;
      const at = finiteNumber(observed.at_ms) ?? safeNow();
      const elapsed =
        startedMonotonic === undefined
          ? undefined
          : (monotonicNow() ?? Number.NaN) - startedMonotonic;
      const data = sanitizeData(observation.data);
      const attempt = finiteNumber(observed.attempt);
      if (attempt !== undefined) data['attempt'] = attempt;
      const record: CompactionRequestTraceRecord = {
        seq,
        ...(index === undefined ? {} : { fork_index: index }),
        kind: safeString(observation.kind) ?? 'unknown',
        ...(observed.request_id === undefined
          ? {}
          : { request_id: safeString(observed.request_id) }),
        ...(observed.initial_request_id === undefined
          ? {}
          : { initial_request_id: safeString(observed.initial_request_id) }),
        ...(observed.model === undefined
          ? {}
          : { model: safeString(observed.model) }),
        at_ms: at,
        elapsed_ms:
          elapsed !== undefined && Number.isFinite(elapsed) && elapsed >= 0
            ? elapsed
            : Math.max(0, at - startedAt),
        data,
      };
      const serialized = JSON.stringify(record);
      const size = Buffer.byteLength(serialized) + (records.length > 0 ? 1 : 0);
      if (
        records.length >= MAX_RECORDS ||
        retainedBytes + size + ENVELOPE_RESERVE_BYTES > MAX_ENVELOPE_BYTES
      ) {
        truncated = true;
        droppedRecords++;
      } else {
        records.push(record);
        retainedBytes += size;
      }
      // Incremental envelopes carry the accumulated snapshot's truncation state.
      // Emit even after the snapshot buffer fills: terminal failures and aborts
      // must remain visible when the owning compaction never emits its result.
    } catch {
      truncated = true;
      droppedRecords++;
    }
  };
  return {
    runId,
    beginFork() {
      const index = ++forkIndex;
      return {
        index,
        onObservation: (observation) => append(observation, index),
      };
    },
    recordRecovery(data) {
      try {
        const safe = sanitizeData(data);
        if (forkIndex > 0) safe['from_fork_index'] = forkIndex;
        if (
          finiteNumber(safe['next_fork_index']) === undefined &&
          (safe['will_retry'] === true || safe['outcome'] === 'ready')
        ) {
          safe['next_fork_index'] = forkIndex + 1;
        }
        append({ kind: 'recovery', data: safe }, forkIndex || undefined);
      } catch {
        truncated = true;
        droppedRecords++;
      }
    },
    snapshot() {
      try {
        return JSON.parse(
          JSON.stringify(envelope(records)),
        ) as CompactionRequestTraceEnvelope;
      } catch {
        return {
          version: 1,
          run_id: runId,
          records: [],
          truncated: true,
          dropped_records: droppedRecords + records.length,
        };
      }
    },
  };
}
