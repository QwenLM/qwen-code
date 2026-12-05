/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const EXECUTION_ENGINE_SUBTYPE = 'session_execution_engine';
export const MANAGED_HEADER_SUBTYPE = 'managed_session_header_v1';

// Full-line JSON inspection allocates several copies; refuse lines over 32 MiB
// rather than infer ownership from a prefix or allow unbounded memory use.
// The transcript writer and the ownership evidence readers share this bound.
export const SESSION_TRANSCRIPT_MAX_LINE_BYTES = 32 * 1024 * 1024;

export type TranscriptLineShape =
  | 'ordinary'
  | 'torn-user'
  | 'owner'
  | 'unknown';

const OWNER_SUBTYPES = new Set([
  EXECUTION_ENGINE_SUBTYPE,
  MANAGED_HEADER_SUBTYPE,
]);

/** Returns the index just past a JSON string token, even when it is invalid. */
function skipJsonStringToken(text: string, start: number): number | undefined {
  let escaped = false;
  for (let i = start + 1; i < text.length; i++) {
    const char = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') return i + 1;
  }
  return undefined;
}

/** Reads a JSON string starting at `start` (its opening quote). */
function readJsonStringAt(
  text: string,
  start: number,
): { value: string; next: number } | undefined {
  const next = skipJsonStringToken(text, start);
  if (next === undefined) return undefined;
  try {
    return {
      value: JSON.parse(text.slice(start, next)) as string,
      next,
    };
  } catch {
    return undefined;
  }
}

function isJsonWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

/** Returns the index just past a JSON value, or undefined when truncated. */
function skipJsonValue(text: string, start: number): number | undefined {
  const first = text[start];
  if (first === '"') return readJsonStringAt(text, start)?.next;
  if (first === '{' || first === '[') {
    const stack: string[] = [];
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inString) {
        if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{') stack.push('}');
      else if (char === '[') stack.push(']');
      else if (char === '}' || char === ']') {
        if (stack.pop() !== char) return undefined;
        if (stack.length === 0) return i + 1;
      }
    }
    return undefined;
  }
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (
      char === ',' ||
      char === '}' ||
      char === ']' ||
      isJsonWhitespace(char)
    ) {
      return i;
    }
  }
  return undefined;
}

function skipJsonWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length && isJsonWhitespace(text[i])) i++;
  return i;
}

/**
 * Classifies one physical transcript line. A torn line is accepted only when
 * its visible bytes are consistent with a crash-truncated `JSON.stringify`
 * record. That invariant matters: `JSON.stringify` output cannot contain
 * duplicate object keys, so a future tail cannot override an already-read
 * `type`. Visible duplicates and malformed JSON still fail closed.
 */
export function classifyTranscriptLine(line: string): TranscriptLineShape {
  let index = skipJsonWhitespace(line, 0);
  if (line[index++] !== '{') return 'unknown';
  const firstKey = skipJsonWhitespace(line, index);
  let sawType = false;
  let nonSystem = false;
  const keys = new Set<string>();
  for (;;) {
    index = skipJsonWhitespace(line, index);
    if (index >= line.length) {
      return sawType &&
        nonSystem &&
        !hasDuplicateOwnerFields(line) &&
        isJsonPrefix(line)
        ? 'torn-user'
        : 'unknown';
    }
    if (line[index] === '}' && index === firstKey) {
      return skipJsonWhitespace(line, index + 1) === line.length
        ? 'ordinary'
        : 'unknown';
    }
    if (line[index] !== '"') return 'unknown';
    const key = readJsonStringAt(line, index);
    if (!key) return 'unknown';
    if (keys.has(key.value)) return 'unknown';
    keys.add(key.value);
    index = skipJsonWhitespace(line, key.next);
    if (line[index++] !== ':') return 'unknown';
    index = skipJsonWhitespace(line, index);
    if (key.value === 'type') {
      if (line[index] !== '"') return 'unknown';
      const value = readJsonStringAt(line, index);
      if (!value) return 'unknown';
      sawType = true;
      nonSystem = value.value !== 'system';
      index = value.next;
    } else if (key.value === 'subtype') {
      if (line[index] !== '"') return 'unknown';
      const value = readJsonStringAt(line, index);
      if (!value) return 'unknown';
      if (OWNER_SUBTYPES.has(value.value)) return 'owner';
      index = value.next;
    } else {
      const next = skipJsonValue(line, index);
      if (next === undefined) {
        return sawType &&
          nonSystem &&
          !hasDuplicateOwnerFields(line) &&
          isValidTornValuePrefix(line, index)
          ? 'torn-user'
          : 'unknown';
      }
      index = next;
    }
    index = skipJsonWhitespace(line, index);
    if (index >= line.length) {
      return sawType &&
        nonSystem &&
        !hasDuplicateOwnerFields(line) &&
        isJsonPrefix(line)
        ? 'torn-user'
        : 'unknown';
    }
    if (line[index] === '}') {
      const rest = skipJsonWhitespace(line, index + 1);
      if (rest === line.length) return 'ordinary';
      return 'unknown';
    }
    if (line[index++] !== ',') return 'unknown';
  }
}

function isValidTornValuePrefix(line: string, valueStart: number): boolean {
  try {
    JSON.parse(`${line.slice(0, valueStart)}null}`);
    return isJsonPrefix(line.slice(valueStart));
  } catch {
    return false;
  }
}

function isJsonPrefix(value: string): boolean {
  let index = 0;

  function skipWhitespace(): void {
    while (index < value.length && isJsonWhitespace(value[index])) index++;
  }

  function parseString(): boolean {
    if (value[index] !== '"') return false;
    index++;
    while (index < value.length) {
      const char = value[index++];
      if (char.charCodeAt(0) < 0x20) return false;
      if (char === '"') return true;
      if (char !== '\\') continue;
      if (index >= value.length) return true;
      const escape = value[index++];
      if (escape === 'u') {
        for (let digit = 0; digit < 4; digit++) {
          if (index >= value.length) return true;
          if (!/[0-9a-fA-F]/.test(value[index])) return false;
          index++;
        }
      } else if (!'"\\/bfnrt'.includes(escape)) {
        return false;
      }
    }
    return true;
  }

  function parseObject(): boolean {
    index++; // {
    skipWhitespace();
    if (index >= value.length) return true;
    if (value[index] === '}') {
      index++;
      return true;
    }
    for (;;) {
      if (index >= value.length) return true;
      if (!parseString()) return false;
      skipWhitespace();
      if (index >= value.length) return true;
      if (value[index++] !== ':') return false;
      skipWhitespace();
      // A colon with no value yet is not a crash tear of a serialized value:
      // the missing bytes could start an arbitrary value and later fields.
      if (index >= value.length) return false;
      if (!parseValue()) return false;
      skipWhitespace();
      if (index >= value.length) return true;
      if (value[index] === '}') {
        index++;
        return true;
      }
      if (value[index++] !== ',') return false;
      skipWhitespace();
      if (index >= value.length) return true;
      if (value[index] === '}') return false;
    }
  }

  function parseArray(): boolean {
    index++; // [
    skipWhitespace();
    if (index >= value.length) return true;
    if (value[index] === ']') {
      index++;
      return true;
    }
    for (;;) {
      if (index >= value.length) return true;
      if (!parseValue()) return false;
      skipWhitespace();
      if (index >= value.length) return true;
      if (value[index] === ']') {
        index++;
        return true;
      }
      if (value[index++] !== ',') return false;
      skipWhitespace();
      if (index >= value.length) return true;
      if (value[index] === ']') return false;
    }
  }

  function parseLiteral(literal: string): boolean {
    for (let offset = 0; offset < literal.length; offset++) {
      if (index >= value.length) return true;
      if (value[index++] !== literal[offset]) return false;
    }
    return true;
  }

  function parseNumber(): boolean {
    if (value[index] === '-') {
      index++;
      if (index >= value.length) return true;
    }
    if (value[index] === '0') {
      index++;
      if (/[0-9]/.test(value[index] ?? '')) return false;
    } else if (/[1-9]/.test(value[index] ?? '')) {
      while (/[0-9]/.test(value[index] ?? '')) index++;
    } else {
      return false;
    }
    if (value[index] === '.') {
      index++;
      if (index >= value.length) return true;
      if (!/[0-9]/.test(value[index])) return false;
      while (/[0-9]/.test(value[index] ?? '')) index++;
    }
    if (value[index] === 'e' || value[index] === 'E') {
      index++;
      if (value[index] === '+' || value[index] === '-') index++;
      if (index >= value.length) return true;
      if (!/[0-9]/.test(value[index])) return false;
      while (/[0-9]/.test(value[index] ?? '')) index++;
    }
    return true;
  }

  function parseValue(): boolean {
    skipWhitespace();
    if (index >= value.length) return false;
    if (value[index] === '"') return parseString();
    if (value[index] === '{') return parseObject();
    if (value[index] === '[') return parseArray();
    if (value[index] === 't') return parseLiteral('true');
    if (value[index] === 'f') return parseLiteral('false');
    if (value[index] === 'n') return parseLiteral('null');
    if (value[index] === '-' || /[0-9]/.test(value[index])) {
      return parseNumber();
    }
    return false;
  }

  if (!parseValue()) return false;
  skipWhitespace();
  return index === value.length;
}

export function hasDuplicateOwnerFields(line: string): boolean {
  const scopes: Array<Set<string> | undefined> = [];
  const ownerFields = new Set([
    'type',
    'subtype',
    'systemPayload',
    'version',
    'engine',
  ]);
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '{') scopes.push(new Set());
    else if (line[i] === '[') scopes.push(undefined);
    else if (line[i] === '}' || line[i] === ']') scopes.pop();
    else if (line[i] === '"') {
      const next = skipJsonStringToken(line, i);
      if (next === undefined) break;
      let tokenValue: string | undefined;
      try {
        tokenValue = JSON.parse(line.slice(i, next)) as string;
      } catch {
        // A closed but invalid string cannot be a key, but later keys in the
        // same physical line may still carry ownership evidence.
      }
      i = next - 1;
      if (tokenValue === undefined) continue;
      const keys = scopes[scopes.length - 1];
      if (
        !keys ||
        line[skipJsonWhitespace(line, next)] !== ':' ||
        !ownerFields.has(tokenValue)
      )
        continue;
      if (keys.has(tokenValue)) return true;
      keys.add(tokenValue);
    }
  }
  return false;
}
