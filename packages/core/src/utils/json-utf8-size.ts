/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const MAX_JSON_UTF8_ESTIMATE_DEPTH = 128;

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

function estimateJsonValueUtf8Bytes(
  value: unknown,
  key: string,
  seen: Set<object>,
  depth: number,
): number | null | undefined {
  if (depth > MAX_JSON_UTF8_ESTIMATE_DEPTH) {
    return null;
  }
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
  const obj = value as Record<string, unknown>;
  try {
    if (typeof obj['toJSON'] === 'function') {
      return estimateJsonValueUtf8Bytes(
        (obj as { toJSON: (key: string) => unknown }).toJSON(key),
        key,
        seen,
        depth + 1,
      );
    }
    if (seen.has(obj)) {
      return null;
    }
    seen.add(obj);
    try {
      let total = 2;
      if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i++) {
          const size = estimateJsonValueUtf8Bytes(
            obj[i],
            String(i),
            seen,
            depth + 1,
          );
          if (size === null) {
            return null;
          }
          total += (i > 0 ? 1 : 0) + (size ?? 4);
        }
      } else {
        let hasProp = false;
        for (const propKey of Object.keys(obj)) {
          const size = estimateJsonValueUtf8Bytes(
            obj[propKey],
            propKey,
            seen,
            depth + 1,
          );
          if (size === null) {
            return null;
          }
          if (size === undefined) {
            continue;
          }
          total +=
            (hasProp ? 1 : 0) + jsonStringContentUtf8Bytes(propKey) + 3 + size;
          hasProp = true;
        }
      }
      return total;
    } finally {
      seen.delete(obj);
    }
  } catch {
    return null;
  }
}

/**
 * Estimates the UTF-8 byte length of `JSON.stringify(value)` without
 * allocating a serialized string. Returns `null` when serialization would
 * throw (circular reference, BigInt, throwing getter/`toJSON`, or excessive
 * nesting) or when the root value has no JSON representation.
 */
export function estimateJsonUtf8Bytes(value: unknown): number | null {
  const bytes = estimateJsonValueUtf8Bytes(value, '', new Set(), 0);
  return typeof bytes === 'number' ? bytes : null;
}
