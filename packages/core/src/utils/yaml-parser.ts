/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as yaml from 'yaml';
import { createDebugLogger } from './debugLogger.js';

const debugLogger = createDebugLogger('YAML_PARSER');
const MAX_CACHE_ENTRIES = 256;
const MAX_CACHE_INPUT_LENGTH = 16 * 1024;
const rawCache = new Map<string, Record<string, unknown>>();
const PARSE_OPTIONS: yaml.ParseOptions &
  yaml.DocumentOptions &
  yaml.SchemaOptions = {
  schema: 'core',
  // Belt-and-suspenders: filter timestamp/binary from schema tags.
  // The core schema doesn't include them, so this is a no-op in
  // practice — the real defense is in sanitizeValue() which catches
  // Date/Uint8Array from explicit !!tags that bypass schema filtering.
  customTags: (tags) =>
    tags.filter((tag) => {
      const uri = typeof tag === 'string' ? tag : tag.tag;
      return (
        uri !== 'tag:yaml.org,2002:timestamp' &&
        uri !== 'tag:yaml.org,2002:binary' &&
        uri !== 'timestamp' &&
        uri !== 'binary'
      );
    }),
};

function hasQuietMapKeys(document: yaml.Document): boolean {
  let quiet = true;
  yaml.visit(document, {
    Pair(_key, pair) {
      const key = pair.key;
      // Collection-valued keys warn during toJS(), outside document.warnings.
      if (
        key !== null &&
        (!yaml.isScalar(key) ||
          (key.value !== null && typeof key.value === 'object'))
      ) {
        quiet = false;
        return yaml.visit.BREAK;
      }
      return undefined;
    },
  });
  return quiet;
}

/**
 * Parses a YAML string with full spec support (block scalars, nested
 * structures, etc.), falling back to the simple parser on failure so
 * that slightly malformed frontmatter still loads where possible.
 *
 * @param yamlString - YAML string to parse
 * @returns Parsed object
 */
export function parse(yamlString: string): Record<string, unknown> {
  try {
    const useCache =
      typeof yamlString === 'string' &&
      yamlString.length <= MAX_CACHE_INPUT_LENGTH &&
      !process.env['LOG_TOKENS'] &&
      !process.env['LOG_STREAM'];
    const cached = useCache ? rawCache.get(yamlString) : undefined;
    if (cached) return stripNullValues(cached);

    let result: unknown;
    let cacheable = false;
    if (useCache) {
      const document = yaml.parseDocument(yamlString, PARSE_OPTIONS);
      if (
        document.errors.length === 0 &&
        document.warnings.length === 0 &&
        hasQuietMapKeys(document)
      ) {
        result = document.toJS({ reviver: undefined, ...PARSE_OPTIONS });
        cacheable = true;
      }
    }
    if (!cacheable) result = yaml.parse(yamlString, PARSE_OPTIONS);
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const fresh = stripNullValues(result as Record<string, unknown>);
      if (cacheable) {
        if (rawCache.size >= MAX_CACHE_ENTRIES) {
          rawCache.delete(rawCache.keys().next().value!);
        }
        rawCache.set(yamlString, result as Record<string, unknown>);
      }
      return fresh;
    }
    debugLogger.warn(
      `Full YAML parser returned non-object (${typeof result}), falling back to simple parser`,
    );
  } catch (error) {
    debugLogger.warn(
      `Full YAML parser failed, falling back to simple parser: ${error}`,
    );
  }
  return stripNullValues(parseSimple(yamlString));
}

/**
 * Recursively sanitizes parsed YAML values:
 * - Strips null values so callers can use `!== undefined` consistently
 * - Converts Date / Uint8Array (from explicit !!tags) back to strings
 * - Wraps nested objects in null-prototype containers to prevent
 *   prototype pollution via `__proto__` keys
 */
export function sanitizeValue(value: unknown): unknown {
  if (value === null) {
    return undefined;
  }
  // Explicit YAML tags (!!timestamp, !!binary) bypass schema filtering
  // and produce Date / Uint8Array objects. Coerce them back to strings
  // so downstream code that expects plain JSON-style values stays safe.
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return new TextDecoder().decode(value);
  }
  // Recurse into nested plain objects so __proto__ / Date / Uint8Array
  // values inside hooks or metadata are also sanitized.
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return stripNullValues(value as Record<string, unknown>);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeValue).filter((v) => v !== undefined);
  }
  return value;
}

function stripNullValues(
  obj: Record<string, unknown>,
): Record<string, unknown> {
  // Object.create(null) prevents prototype pollution: a YAML key of
  // "__proto__" becomes a plain own property instead of triggering the
  // __proto__ setter that would replace the object's prototype.
  const cleaned = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    const sanitized = sanitizeValue(value);
    if (sanitized !== undefined) {
      cleaned[key] = sanitized;
    }
  }
  return cleaned;
}

/**
 * Simple YAML parser for subagent frontmatter.
 * This is a minimal implementation that handles the basic YAML structures
 * needed for subagent configuration files.
 *
 * @param yamlString - YAML string to parse
 * @returns Parsed object
 */
function parseSimple(yamlString: string): Record<string, unknown> {
  const lines = yamlString
    .split('\n')
    .filter((line) => line.trim() && !line.trim().startsWith('#'));
  const result = Object.create(null) as Record<string, unknown>;

  let currentKey = '';
  let currentArray: unknown[] = [];
  let inArray = false;
  let currentObject = Object.create(null) as Record<string, unknown>;
  let inObject = false;
  let objectKey = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Handle array items
    if (line.startsWith('  - ')) {
      if (!inArray) {
        inArray = true;
        currentArray = [];
      }
      const itemRaw = line.substring(4).trim();
      currentArray.push(parseValue(itemRaw));
      continue;
    }

    // End of array
    if (inArray && !line.startsWith('  - ')) {
      result[currentKey] = currentArray;
      inArray = false;
      currentArray = [];
      currentKey = '';
    }

    // Handle nested object items (simple indentation)
    if (line.startsWith('  ') && inObject) {
      const [key, ...valueParts] = line.trim().split(':');
      const value = valueParts.join(':').trim();
      currentObject[key.trim()] = parseValue(value);
      continue;
    }

    // End of object
    if (inObject && !line.startsWith('  ')) {
      result[objectKey] = currentObject;
      inObject = false;
      currentObject = Object.create(null) as Record<string, unknown>;
      objectKey = '';
    }

    // Handle key-value pairs
    if (line.includes(':')) {
      const [key, ...valueParts] = line.split(':');
      const value = valueParts.join(':').trim();

      if (value === '') {
        // This might be the start of an object or array
        currentKey = key.trim();

        // Look ahead to determine if this is an array or object
        if (i + 1 < lines.length) {
          const nextLine = lines[i + 1];
          if (nextLine.startsWith('  - ')) {
            // Next line is an array item, so this will be handled in the next iteration
            continue;
          } else if (nextLine.startsWith('  ')) {
            // Next line is indented, so this is an object
            inObject = true;
            objectKey = currentKey;
            currentObject = Object.create(null) as Record<string, unknown>;
            currentKey = '';
            continue;
          }
        }
      } else {
        result[key.trim()] = parseValue(value);
      }
    }
  }

  // Handle remaining array or object
  if (inArray) {
    result[currentKey] = currentArray;
  }
  if (inObject) {
    result[objectKey] = currentObject;
  }

  return result;
}

/**
 * Serializes a record back to YAML using the full eemeli/yaml stringifier so
 * arbitrarily nested values (e.g. CC-style `mcpServers` / `hooks`) round-trip
 * cleanly. The previous hand-rolled formatter only walked one level of
 * nesting and emitted `[object Object]` for anything deeper, corrupting the
 * file on save — see `docs/design/yaml-parser-replacement.md` for the audit.
 *
 * `lineWidth: 0` disables automatic line wrapping so multi-line strings are
 * preserved as-is, matching the stable-output posture the test suite assumes.
 */
export function stringify(
  obj: Record<string, unknown>,
  options?: { lineWidth?: number; minContentWidth?: number },
): string {
  return yaml.stringify(obj, {
    lineWidth: options?.lineWidth ?? 0,
    minContentWidth: options?.minContentWidth ?? 20,
  });
}

/**
 * A `key: value` line's value. A scalar is decoded by the YAML parser, so a
 * comment, a quote and an escape come out as the full parse would have
 * delivered them, without a hand-written grammar to keep in step with it
 * (#17323 R16-1, R18-1). A flow collection stays text, since the callers
 * that accept one decode it themselves; only the comment after it goes. A
 * block scalar's header stays as written too: its content is on the lines
 * after it, which this line-based parser does not assemble.
 */
function parseValue(value: string): unknown {
  if (value === '' || value.startsWith('#')) return '';
  // Anchored or tagged as well: decoded, a self-referencing alias would
  // send the null-stripping walk below round in circles.
  if (/^(?:[!&]\S*\s*)*(?:\[|\{)/.test(value)) {
    return cutFlowComment(value);
  }
  if (value.startsWith('|') || value.startsWith('>')) {
    return asWritten(value);
  }
  try {
    return (yaml.parse(`v: ${value}\n`, PARSE_OPTIONS) as { v?: unknown }).v;
  } catch {
    return asWritten(value);
  }
}

/**
 * A flow collection as written, without the comment after it. Inside the
 * collection a quote opens a scalar only at the start of an item, and a
 * whitespace-preceded `#` opens a comment only outside a quoted scalar.
 */
function cutFlowComment(value: string): string {
  let quote = '';
  for (let i = 0; i < value.length; i++) {
    const char = value.charAt(i);
    if (quote) {
      if (quote === '"' && char === '\\') {
        i++;
      } else if (char === quote) {
        if (quote === "'" && value.charAt(i + 1) === "'") {
          i++;
        } else {
          quote = '';
        }
      }
    } else if ((char === '"' || char === "'") && opensFlowItem(value, i)) {
      quote = char;
    } else if (char === '#' && /\s/.test(value.charAt(i - 1))) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value;
}

/**
 * Whether the quote at `index` starts an item of a flow collection: the
 * character before it, spaces aside, is a flow opener, a separator or a
 * mapping indicator. A quote anywhere else is a character of a plain item
 * (`[jira, o'brien]`).
 */
function opensFlowItem(value: string, index: number): boolean {
  const before = value.slice(0, index).trimEnd();
  return ['[', '{', ',', ':'].includes(before.charAt(before.length - 1));
}

/**
 * A value the parser could not read — an unclosed quote, an escape it does
 * not know, a reserved first character — kept as written up to a comment; a
 * double-quoted one without its quotes.
 */
function asWritten(value: string): string {
  const text = value.startsWith('#')
    ? ''
    : value.replace(/\s#.*$/, '').trimEnd();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return text;
}
