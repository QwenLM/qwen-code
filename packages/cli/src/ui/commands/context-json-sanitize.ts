/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { types } from 'node:util';

const DEFAULT_GUARDED_JSON_DEPTH = 32;
export const DEFAULT_GUARDED_JSON_NODES = 10_000;
export const MAX_SAFE_JSON_NODES = 250_000;

export interface GuardedJsonBudget {
  remaining: number;
  chars: number;
  truncated?: boolean;
  omittedChars?: number;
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
  measureOmitted?: boolean;
}

interface OmittedMeter {
  remaining: number;
  seen: WeakSet<object>;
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
    return '(truncated)';
  }
  if (budget.remaining <= 0) {
    budget.truncated = true;
    budget.omittedChars = (budget.omittedChars ?? 0) + text.length;
    return '(truncated)';
  }
  budget.remaining -= 1;
  if (text.length <= budget.chars) {
    budget.chars -= text.length;
    return text;
  }
  const omitted = text.length - budget.chars;
  budget.omittedChars = (budget.omittedChars ?? 0) + omitted;
  const kept = text.slice(0, budget.chars);
  budget.chars = 0;
  budget.truncated = true;
  return `${kept}… (truncated)`;
}

function measureJsonChars(
  value: unknown,
  meter: OmittedMeter,
  depth: number,
): number {
  if (meter.remaining <= 0) return 0;
  meter.remaining -= 1;
  if (typeof value === 'function' || typeof value === 'symbol') return 0;
  if (typeof value === 'bigint') return value.toString().length;
  if (typeof value === 'string') return value.length + 2;
  if (value === null) return 4;
  if (typeof value !== 'object') return String(value).length;
  if (depth >= DEFAULT_GUARDED_JSON_DEPTH) return 13;
  const builtin = safeUnboxBuiltin(value);
  if (builtin.matched) {
    if (typeof builtin.result === 'string') return builtin.result.length + 2;
    return builtin.result === null ? 4 : String(builtin.result).length;
  }
  if (meter.seen.has(value)) return 12;
  meter.seen.add(value);
  try {
    if (safeIsArray(value)) {
      const arr = value as unknown[];
      const length = safeArrayLength(arr);
      if (length === undefined) return 14;
      let chars = 2;
      let included = 0;
      for (let i = 0; i < length; i++) {
        if (meter.remaining <= 0) break;
        let item: unknown;
        try {
          item = arr[i];
        } catch {
          chars += (included > 0 ? 1 : 0) + 12;
          included++;
          continue;
        }
        chars += included > 0 ? 1 : 0;
        if (
          item === undefined ||
          typeof item === 'function' ||
          typeof item === 'symbol'
        ) {
          chars += 4;
        } else {
          chars += measureJsonChars(item, meter, depth + 1);
        }
        included++;
      }
      return chars;
    }
    const record = value as Record<string, unknown>;
    let keys: string[];
    try {
      keys = Object.keys(record);
    } catch {
      return 14;
    }
    let chars = 2;
    let included = 0;
    for (const key of keys) {
      if (meter.remaining <= 0) break;
      let entry: unknown;
      try {
        entry = record[key];
      } catch {
        chars += (included > 0 ? 1 : 0) + key.length + 15;
        included++;
        continue;
      }
      if (
        entry === undefined ||
        typeof entry === 'function' ||
        typeof entry === 'symbol'
      ) {
        continue;
      }
      chars +=
        (included > 0 ? 1 : 0) +
        key.length +
        3 +
        measureJsonChars(entry, meter, depth + 1);
      included++;
    }
    return chars;
  } finally {
    meter.seen.delete(value);
  }
}

function addOmittedChars(budget: GuardedJsonBudget, chars: number): void {
  if (chars > 0) {
    budget.omittedChars = (budget.omittedChars ?? 0) + chars;
  }
}

function chargeOmittedValue(
  value: unknown,
  budget: GuardedJsonBudget,
  meter: OmittedMeter | undefined,
): void {
  if (!meter) return;
  addOmittedChars(budget, measureJsonChars(value, meter, 0));
}

function chargeOmittedArrayTail(
  arr: unknown[],
  length: number,
  from: number,
  budget: GuardedJsonBudget,
  meter: OmittedMeter | undefined,
): void {
  if (!meter) return;
  let chars = 0;
  let counted = 0;
  for (let i = from; i < length; i++) {
    if (meter.remaining <= 0) break;
    let item: unknown;
    try {
      item = arr[i];
    } catch {
      chars += 12;
      counted++;
      continue;
    }
    if (
      item === undefined ||
      typeof item === 'function' ||
      typeof item === 'symbol'
    ) {
      chars += 4;
    } else {
      chars += measureJsonChars(item, meter, 0);
    }
    counted++;
  }
  if (counted > 1) chars += counted - 1;
  addOmittedChars(budget, chars);
}

function chargeOmittedObjectTail(
  record: Record<string, unknown>,
  keys: readonly string[],
  from: number,
  budget: GuardedJsonBudget,
  meter: OmittedMeter | undefined,
): void {
  if (!meter) return;
  let chars = 0;
  let counted = 0;
  for (let k = from; k < keys.length; k++) {
    if (meter.remaining <= 0) break;
    const key = keys[k]!;
    let entry: unknown;
    try {
      entry = record[key];
    } catch {
      chars += (counted > 0 ? 1 : 0) + key.length + 15;
      counted++;
      continue;
    }
    if (
      entry === undefined ||
      typeof entry === 'function' ||
      typeof entry === 'symbol'
    ) {
      continue;
    }
    chars +=
      (counted > 0 ? 1 : 0) +
      key.length +
      3 +
      measureJsonChars(entry, meter, 0);
    counted++;
  }
  addOmittedChars(budget, chars);
}

function walkNode(
  value: unknown,
  budget: GuardedJsonBudget,
  seen: WeakSet<object>,
  depth: number,
  policy: GuardedJsonPolicy | undefined,
  meter: OmittedMeter | undefined,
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
    chargeOmittedValue(value, budget, meter);
    return '(truncated)';
  }
  if (!consumeGuardedBudget(budget, 4)) {
    chargeOmittedValue(value, budget, meter);
    return '(truncated)';
  }
  const builtin = safeUnboxBuiltin(value);
  if (builtin.matched) {
    if (typeof builtin.result === 'string') {
      return clipGuardedText(builtin.result, budget);
    }
    if (consumeGuardedBudget(budget, 8)) return builtin.result;
    chargeOmittedValue(builtin.result, budget, meter);
    return '(truncated)';
  }
  if (depth >= DEFAULT_GUARDED_JSON_DEPTH) {
    budget.truncated = true;
    chargeOmittedValue(value, budget, meter);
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
          chargeOmittedArrayTail(arr, length, i, budget, meter);
          out.push('(truncated)');
          break;
        }
        let item: unknown;
        try {
          item = arr[i];
        } catch {
          if (!consumeGuardedBudget(budget, 12)) {
            budget.truncated = true;
            chargeOmittedArrayTail(arr, length, i, budget, meter);
            out.push('(truncated)');
            break;
          }
          out.push('(unreadable)');
          continue;
        }
        out.push(walkNode(item, budget, seen, depth + 1, policy, meter));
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
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k]!;
      if (policy?.stop?.()) break;
      if (!consumeGuardedBudget(budget, key.length + 4)) {
        budget.truncated = true;
        chargeOmittedObjectTail(record, keys, k, budget, meter);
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
      out[key] = walkNode(entry, budget, seen, depth + 1, policy, meter);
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
  const meter: OmittedMeter | undefined = options.measureOmitted
    ? { remaining: MAX_SAFE_JSON_NODES, seen: new WeakSet<object>() }
    : undefined;
  return walkNode(
    value,
    options.budget,
    options.seen ?? new WeakSet<object>(),
    0,
    options.policy,
    meter,
  );
}
