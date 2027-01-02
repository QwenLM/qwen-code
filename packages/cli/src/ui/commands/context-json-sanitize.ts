/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { types } from 'node:util';

const DEFAULT_GUARDED_JSON_DEPTH = 32;
export const DEFAULT_GUARDED_JSON_NODES = 10_000;
export const MAX_SAFE_JSON_NODES = 250_000;
const SKIPPED_PROBE_NODES = 4_096;
const SKIPPED_PROBE_MAX_DEPTH = 512;
const SKIPPED_SAMPLE_LIMIT = 256;

interface SkippedJsonProbe {
  remaining: number;
  seen: WeakSet<object>;
}

export interface GuardedJsonBudget {
  remaining: number;
  chars: number;
  truncated?: boolean;
  omittedChars?: number;
  markerChars?: number;
  skippedProbe?: SkippedJsonProbe;
}

export interface GuardedJsonPolicy {
  stop?: () => boolean;
  replaceObject?: (
    record: Record<string, unknown>,
    keys: readonly string[],
    budget: GuardedJsonBudget,
  ) => { replaced: true; value: unknown } | undefined;
  replaceField?: (
    key: string,
    entry: unknown,
    budget: GuardedJsonBudget,
  ) => { replaced: true; value: unknown } | undefined;
}

export interface WalkGuardedJsonOptions {
  budget: GuardedJsonBudget;
  seen?: WeakSet<object>;
  policy?: GuardedJsonPolicy;
}

export function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

export function safeArrayLength(arr: unknown[]): number | undefined {
  try {
    const length: unknown = arr.length;
    return typeof length === 'number' && Number.isFinite(length) && length >= 0
      ? length
      : undefined;
  } catch {
    return undefined;
  }
}

export function safeReadOwn(
  record: Record<string, unknown>,
  key: string,
): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

export function safeUnboxString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    try {
      if (types.isStringObject(value)) {
        return String.prototype.valueOf.call(value);
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function safeUnboxBuiltin(
  value: object,
): { matched: true; result: unknown } | { matched: false } {
  try {
    if (types.isDate(value)) {
      const time = Date.prototype.getTime.call(value);
      return {
        matched: true,
        result: Number.isNaN(time)
          ? null
          : Date.prototype.toISOString.call(value),
      };
    }
    if (types.isNumberObject(value)) {
      return { matched: true, result: Number.prototype.valueOf.call(value) };
    }
    if (types.isStringObject(value)) {
      return { matched: true, result: String.prototype.valueOf.call(value) };
    }
    if (types.isBooleanObject(value)) {
      return { matched: true, result: Boolean.prototype.valueOf.call(value) };
    }
    if (types.isArrayBufferView(value) || types.isAnyArrayBuffer(value)) {
      let bytes: unknown;
      try {
        bytes = (value as ArrayBufferView | ArrayBuffer).byteLength;
      } catch {
        bytes = undefined;
      }
      return {
        matched: true,
        result:
          typeof bytes === 'number' && Number.isFinite(bytes)
            ? `[binary: ${bytes} bytes]`
            : '[binary]',
      };
    }
  } catch {
    // Hostile or revoked wrapper with unreadable internal slot.
  }
  return { matched: false };
}

export function consumeGuardedBudget(
  budget: GuardedJsonBudget,
  chars = 1,
): boolean {
  if (budget.remaining <= 0 || budget.chars < chars) {
    budget.chars = 0;
    budget.truncated = true;
    return false;
  }
  budget.remaining -= 1;
  budget.chars -= chars;
  return true;
}

function clipGuardedText(text: string, budget: GuardedJsonBudget): string {
  if (budget.chars <= 0) {
    budget.truncated = true;
    budget.omittedChars = (budget.omittedChars ?? 0) + text.length;
    budget.markerChars = (budget.markerChars ?? 0) + 11;
    return '(truncated)';
  }
  if (budget.remaining <= 0) {
    budget.truncated = true;
    budget.omittedChars = (budget.omittedChars ?? 0) + text.length;
    budget.markerChars = (budget.markerChars ?? 0) + 11;
    return '(truncated)';
  }
  budget.remaining -= 1;
  if (text.length <= budget.chars) {
    budget.chars -= text.length;
    return text;
  }
  const omitted = text.length - budget.chars;
  budget.omittedChars = (budget.omittedChars ?? 0) + omitted;
  budget.markerChars = (budget.markerChars ?? 0) + 13;
  const kept = text.slice(0, budget.chars);
  budget.chars = 0;
  budget.truncated = true;
  return `${kept}… (truncated)`;
}

function getSkippedProbe(budget: GuardedJsonBudget): SkippedJsonProbe {
  budget.skippedProbe ??= {
    remaining: SKIPPED_PROBE_NODES,
    seen: new WeakSet<object>(),
  };
  return budget.skippedProbe;
}

function estimateSkippedJsonChars(
  value: unknown,
  probe: SkippedJsonProbe,
  depth = 0,
): number {
  if (typeof value === 'string') return value.length + 2;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value).length : 4;
  }
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value === 'bigint') {
    try {
      return value.toString().length + 2;
    } catch {
      return 2;
    }
  }
  if (value === null) return 4;
  if (
    value === undefined ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  ) {
    return 0;
  }
  if (typeof value !== 'object') return 0;
  if (probe.remaining <= 0 || depth >= SKIPPED_PROBE_MAX_DEPTH) return 2;
  let builtin: ReturnType<typeof safeUnboxBuiltin> | undefined;
  try {
    builtin = safeUnboxBuiltin(value);
  } catch {
    return 2;
  }
  if (builtin?.matched) {
    if (typeof builtin.result === 'string') {
      return builtin.result.length + 2;
    }
    return estimateSkippedJsonChars(builtin.result, probe, depth + 1);
  }
  if (probe.seen.has(value)) return 0;
  probe.seen.add(value);
  probe.remaining -= 1;
  try {
    if (safeIsArray(value)) {
      const arr = value as unknown[];
      const length = safeArrayLength(arr);
      if (length === undefined) return 14;
      if (length === 0) return 2;
      let chars = 2 + (length - 1);
      const sampleCount = Math.min(
        length,
        SKIPPED_SAMPLE_LIMIT,
        Math.max(0, probe.remaining),
      );
      if (sampleCount >= length) {
        for (let i = 0; i < length; i++) {
          let item: unknown;
          try {
            item = arr[i];
          } catch {
            chars += 14;
            continue;
          }
          const est = estimateSkippedJsonChars(item, probe, depth + 1);
          chars += est === 0 ? 4 : est;
        }
        return chars;
      }
      if (sampleCount > 0) {
        let sampled = 0;
        for (let i = 0; i < sampleCount; i++) {
          let item: unknown;
          try {
            item = arr[i];
          } catch {
            sampled += 14;
            continue;
          }
          const est = estimateSkippedJsonChars(item, probe, depth + 1);
          sampled += est === 0 ? 4 : est;
        }
        chars += sampled + (sampled / sampleCount) * (length - sampleCount);
        return chars;
      }
      return chars + length * 2;
    }
    const record = value as Record<string, unknown>;
    let keys: string[];
    try {
      keys = Object.keys(record);
    } catch {
      return 14;
    }
    if (keys.length === 0) return 2;
    const sampleCount = Math.min(
      keys.length,
      SKIPPED_SAMPLE_LIMIT,
      Math.max(1, probe.remaining),
    );
    let sampledChars = 2;
    let sampledEntries = 0;
    for (let i = 0; i < sampleCount; i++) {
      const key = keys[i]!;
      let entry: unknown;
      try {
        entry = record[key];
      } catch {
        entry = '(unreadable)';
      }
      if (
        typeof entry === 'function' ||
        typeof entry === 'symbol' ||
        entry === undefined
      ) {
        continue;
      }
      if (sampledEntries > 0) sampledChars += 1;
      sampledChars +=
        key.length + 3 + estimateSkippedJsonChars(entry, probe, depth + 1);
      sampledEntries += 1;
    }
    if (sampleCount >= keys.length) return sampledChars;
    const avg = sampledEntries > 0 ? sampledChars / sampleCount : 0;
    return sampledChars + avg * (keys.length - sampleCount);
  } finally {
    probe.seen.delete(value);
  }
}

function addOmittedJsonChars(
  budget: GuardedJsonBudget,
  value: unknown,
  markerChars = 0,
): void {
  budget.omittedChars =
    (budget.omittedChars ?? 0) +
    estimateSkippedJsonChars(value, getSkippedProbe(budget));
  if (markerChars > 0) {
    budget.markerChars = (budget.markerChars ?? 0) + markerChars;
  }
}

function addSkippedArrayTail(
  budget: GuardedJsonBudget,
  arr: unknown[],
  from: number,
  length: number,
): void {
  const total = length - from;
  if (total <= 0) return;
  const probe = getSkippedProbe(budget);
  const sampleCount = Math.min(total, SKIPPED_SAMPLE_LIMIT);
  let sampled = 0;
  for (let i = 0; i < sampleCount; i++) {
    let item: unknown;
    try {
      item = arr[from + i];
    } catch {
      sampled += 14;
      continue;
    }
    const est = estimateSkippedJsonChars(item, probe);
    sampled += est === 0 ? 4 : est;
  }
  const chars =
    sampled +
    (total - sampleCount) * (sampled / sampleCount) +
    Math.max(0, total - 1);
  budget.omittedChars = (budget.omittedChars ?? 0) + chars;
  budget.markerChars = (budget.markerChars ?? 0) + 13;
}

function addSkippedObjectTail(
  budget: GuardedJsonBudget,
  record: Record<string, unknown>,
  keys: readonly string[],
  from: number,
): void {
  const total = keys.length - from;
  if (total <= 0) return;
  const probe = getSkippedProbe(budget);
  const sampleCount = Math.min(total, SKIPPED_SAMPLE_LIMIT);
  let sum = 0;
  let counted = 0;
  for (let i = 0; i < sampleCount; i++) {
    const key = keys[from + i]!;
    let entry: unknown;
    try {
      entry = record[key];
    } catch {
      entry = '(unreadable)';
    }
    if (
      typeof entry === 'function' ||
      typeof entry === 'symbol' ||
      entry === undefined
    ) {
      continue;
    }
    sum += key.length + 3 + estimateSkippedJsonChars(entry, probe);
    counted += 1;
  }
  if (counted === 0) return;
  const avg = sum / sampleCount;
  const chars = avg * total + Math.max(0, total - 1);
  budget.omittedChars = (budget.omittedChars ?? 0) + chars;
  budget.markerChars = (budget.markerChars ?? 0) + 19;
}

function walkNode(
  value: unknown,
  budget: GuardedJsonBudget,
  seen: WeakSet<object>,
  depth: number,
  policy: GuardedJsonPolicy | undefined,
): unknown {
  if (policy?.stop?.()) return undefined;
  if (typeof value === 'function' || typeof value === 'symbol') {
    consumeGuardedBudget(budget, 4);
    return undefined;
  }
  if (typeof value === 'bigint') {
    return clipGuardedText(value.toString(), budget);
  }
  if (typeof value === 'string') {
    return clipGuardedText(value, budget);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    if (consumeGuardedBudget(budget, 8)) return value;
    addOmittedJsonChars(budget, value, 13);
    return '(truncated)';
  }
  if (!consumeGuardedBudget(budget, 4)) {
    addOmittedJsonChars(budget, value, 13);
    return '(truncated)';
  }
  const builtin = safeUnboxBuiltin(value);
  if (builtin.matched) {
    if (typeof builtin.result === 'string') {
      return clipGuardedText(builtin.result, budget);
    }
    if (consumeGuardedBudget(budget, 8)) return builtin.result;
    addOmittedJsonChars(budget, builtin.result, 13);
    return '(truncated)';
  }
  if (depth >= DEFAULT_GUARDED_JSON_DEPTH) {
    budget.truncated = true;
    addOmittedJsonChars(budget, value, 13);
    return '(max depth)';
  }
  if (seen.has(value)) return '(circular)';
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      const arr = value as unknown[];
      const length = safeArrayLength(arr);
      if (length === undefined) return '(unreadable)';
      const out: unknown[] = [];
      for (let i = 0; i < length; i++) {
        if (policy?.stop?.()) break;
        if (budget.remaining <= 0 || budget.chars <= 0) {
          budget.truncated = true;
          addSkippedArrayTail(budget, arr, i, length);
          out.push('(truncated)');
          break;
        }
        let item: unknown;
        try {
          item = arr[i];
        } catch {
          if (!consumeGuardedBudget(budget, 12)) {
            budget.truncated = true;
            addSkippedArrayTail(budget, arr, i, length);
            out.push('(truncated)');
            break;
          }
          out.push('(unreadable)');
          continue;
        }
        out.push(walkNode(item, budget, seen, depth + 1, policy));
      }
      return out;
    }
    const record = value as Record<string, unknown>;
    let keys: string[];
    try {
      keys = Object.keys(record);
    } catch {
      return '(unreadable)';
    }
    const replacedObject = policy?.replaceObject?.(record, keys, budget);
    if (replacedObject?.replaced) {
      return replacedObject.value;
    }
    const out = Object.create(null) as Record<string, unknown>;
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
      if (policy?.stop?.()) break;
      const key = keys[keyIndex]!;
      if (!consumeGuardedBudget(budget, key.length + 4)) {
        budget.truncated = true;
        addSkippedObjectTail(budget, record, keys, keyIndex);
        out['...'] = '(truncated)';
        break;
      }
      let entry: unknown;
      try {
        entry = record[key];
      } catch {
        out[key] = '(unreadable)';
        continue;
      }
      if (typeof entry === 'function' || typeof entry === 'symbol') continue;
      const replacedField = policy?.replaceField?.(key, entry, budget);
      if (replacedField?.replaced) {
        out[key] = replacedField.value;
        continue;
      }
      out[key] = walkNode(entry, budget, seen, depth + 1, policy);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function walkGuardedJson(
  value: unknown,
  options: WalkGuardedJsonOptions,
): unknown {
  return walkNode(
    value,
    options.budget,
    options.seen ?? new WeakSet<object>(),
    0,
    options.policy,
  );
}
