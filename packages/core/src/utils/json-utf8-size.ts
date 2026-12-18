/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { types } from 'node:util';

const MAX_JSON_UTF8_ESTIMATE_NODES = 2_000_000;

function jsonStringContentUtf8Bytes(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
      continue;
    }
    if (
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2;
      continue;
    }
    if (code <= 0x1f) {
      bytes += 6;
      continue;
    }
    if (code <= 0x7f) {
      bytes += 1;
      continue;
    }
    if (code <= 0x7ff) {
      bytes += 2;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
        continue;
      }
      bytes += 6;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
      continue;
    }
    bytes += 3;
  }
  return bytes;
}

type Frame =
  | {
      kind: 'array';
      arr: readonly unknown[];
      index: number;
      obj: object;
    }
  | {
      kind: 'object';
      obj: Record<string, unknown>;
      keys: readonly string[];
      index: number;
      hasProp: boolean;
    };

/**
 * Mirrors `SerializeJSONProperty`: call `toJSON` at most once (on object,
 * function, and BigInt holders — including a patched `BigInt.prototype`), then
 * unbox `Number`/`String`/`Boolean`/`BigInt` wrappers, which `JSON.stringify`
 * serializes as primitives rather than enumerating as objects.
 */
function resolveJsonValue(
  value: unknown,
  key: string,
): { ok: true; value: unknown } | { ok: false } {
  let current = value;
  if (current !== null) {
    const kind = typeof current;
    if (kind === 'object' || kind === 'function' || kind === 'bigint') {
      let toJson: unknown;
      try {
        toJson = (current as Record<string, unknown>)['toJSON'];
      } catch {
        return { ok: false };
      }
      if (typeof toJson === 'function') {
        try {
          current = (toJson as (k: string) => unknown).call(current, key);
        } catch {
          return { ok: false };
        }
      }
    }
  }
  if (current !== null && typeof current === 'object') {
    try {
      if (types.isNumberObject(current)) {
        return { ok: true, value: current.valueOf() };
      }
      if (types.isStringObject(current)) {
        return { ok: true, value: current.valueOf() };
      }
      if (types.isBooleanObject(current)) {
        return { ok: true, value: current.valueOf() };
      }
      if (types.isBigIntObject(current)) {
        return { ok: true, value: current.valueOf() };
      }
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, value: current };
}

function primitiveJsonBytes(value: unknown): number | null | undefined {
  if (value === null) {
    return 4;
  }
  const kind = typeof value;
  if (kind === 'string') {
    return jsonStringContentUtf8Bytes(value as string) + 2;
  }
  if (kind === 'number') {
    return Number.isFinite(value) ? String(value).length : 4;
  }
  if (kind === 'boolean') {
    return value ? 4 : 5;
  }
  if (kind === 'bigint') {
    return null;
  }
  if (kind !== 'object') {
    return undefined;
  }
  return undefined;
}

/**
 * Computes the exact UTF-8 byte length of `JSON.stringify(value)` without
 * allocating a serialized string or recursing on the JS call stack. Returns
 * `null` when serialization would throw (circular reference, BigInt, throwing
 * getter/`toJSON`, or excessive node count) or when the root value has no JSON
 * representation.
 */
export function estimateJsonUtf8Bytes(value: unknown): number | null {
  const rootResolved = resolveJsonValue(value, '');
  if (!rootResolved.ok) {
    return null;
  }
  const rootVal = rootResolved.value;
  if (rootVal === null || typeof rootVal !== 'object') {
    const prim = primitiveJsonBytes(rootVal);
    return typeof prim === 'number' ? prim : null;
  }

  const seen = new Set<object>();
  const stack: Frame[] = [];
  let total = 0;
  let visitedNodes = 0;

  const pushContainer = (obj: object): boolean => {
    if (seen.has(obj)) {
      return false;
    }
    if (++visitedNodes > MAX_JSON_UTF8_ESTIMATE_NODES) {
      return false;
    }
    seen.add(obj);
    total += 2; // [] or {}
    if (Array.isArray(obj)) {
      stack.push({ kind: 'array', arr: obj, index: 0, obj });
    } else {
      let keys: string[];
      try {
        keys = Object.keys(obj);
      } catch {
        return false;
      }
      stack.push({
        kind: 'object',
        obj: obj as Record<string, unknown>,
        keys,
        index: 0,
        hasProp: false,
      });
    }
    return true;
  };

  if (!pushContainer(rootVal)) {
    return null;
  }

  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (top.kind === 'array') {
      if (top.index >= top.arr.length) {
        seen.delete(top.obj);
        stack.pop();
        continue;
      }
      const idx = top.index++;
      if (idx > 0) {
        total += 1; // comma
      }
      let elem: unknown;
      try {
        elem = top.arr[idx];
      } catch {
        return null;
      }
      const resolved = resolveJsonValue(elem, String(idx));
      if (!resolved.ok) {
        return null;
      }
      const v = resolved.value;
      if (v === null || typeof v !== 'object') {
        const prim = primitiveJsonBytes(v);
        if (prim === null) {
          return null;
        }
        total += prim ?? 4; // undefined/function/symbol in array -> "null"
      } else {
        if (!pushContainer(v)) {
          return null;
        }
      }
    } else {
      if (top.index >= top.keys.length) {
        seen.delete(top.obj);
        stack.pop();
        continue;
      }
      const propKey = top.keys[top.index++]!;
      let rawVal: unknown;
      try {
        rawVal = top.obj[propKey];
      } catch {
        return null;
      }
      const resolved = resolveJsonValue(rawVal, propKey);
      if (!resolved.ok) {
        return null;
      }
      const v = resolved.value;
      if (v === null || typeof v !== 'object') {
        const prim = primitiveJsonBytes(v);
        if (prim === null) {
          return null;
        }
        if (prim === undefined) {
          continue; // omit undefined/function/symbol property
        }
        total +=
          (top.hasProp ? 1 : 0) +
          jsonStringContentUtf8Bytes(propKey) +
          3 +
          prim;
        top.hasProp = true;
      } else {
        total +=
          (top.hasProp ? 1 : 0) + jsonStringContentUtf8Bytes(propKey) + 3;
        top.hasProp = true;
        if (!pushContainer(v)) {
          return null;
        }
      }
    }
  }

  return total;
}
