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
    return consumeGuardedBudget(budget, 8) ? value : '(truncated)';
  }
  if (!consumeGuardedBudget(budget, 4)) return '(truncated)';
  const builtin = safeUnboxBuiltin(value);
  if (builtin.matched) {
    if (typeof builtin.result === 'string') {
      return clipGuardedText(builtin.result, budget);
    }
    return consumeGuardedBudget(budget, 8) ? builtin.result : '(truncated)';
  }
  if (depth >= DEFAULT_GUARDED_JSON_DEPTH) {
    budget.truncated = true;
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
          out.push('(truncated)');
          break;
        }
        let item: unknown;
        try {
          item = arr[i];
        } catch {
          if (!consumeGuardedBudget(budget, 12)) {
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
    for (const key of keys) {
      if (policy?.stop?.()) break;
      if (!consumeGuardedBudget(budget, key.length + 4)) {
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
