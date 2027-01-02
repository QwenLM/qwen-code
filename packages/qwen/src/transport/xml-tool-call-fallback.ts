/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Ported from packages/core/src/core/xml-tool-call-fallback.ts for the 1.x
 * runtime transport layer.
 */

import { Lexer, type Token } from 'marked';

const TOOL_CALL_PATTERN =
  /<invoke\s+name=["']([^"']+)["']>([\s\S]*?)<\/invoke>|<function=([^\s<>]+)>([\s\S]*?)<\/function>/g;
const PARAMETER_PATTERN =
  /<parameter(?:\s+name=["']([^"']+)["']|=([^\s<>]+))>([\s\S]*?)<\/parameter>/g;

// marked's inline lexer is quadratic on unterminated emphasis runs and
// nothing upstream bounds a model turn's length: measured on this build, a
// `'*a '.repeat(n)` run after one example marker costs 238ms at 2k units,
// 794ms at 4k, 3.0s at 8k and 11.7s at 16k (~48KB). Cap the lexer pass at
// 8 KiB and rely on our O(n) inline-code/escape mask across all turn sizes.
const MAX_LEXER_SCAN_LENGTH = 8 * 1024;

export interface XmlToolCallToolSchema {
  readonly name: string;
  readonly parameters?: Readonly<Record<string, unknown>>;
}

export interface XmlToolCallParseOptions {
  readonly tools?: readonly XmlToolCallToolSchema[];
}

export interface ExtractedToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface XmlToolCallRecoveryResult {
  recovered: boolean;
  toolCalls: ExtractedToolCall[];
  remainingText: string;
}

interface ToolCallBlock extends ExtractedToolCall {
  start: number;
  end: number;
  parameterSpans: Array<[number, number]>;
}

type Span = [number, number];

/**
 * Detects whether text contains XML-style tool call patterns.
 */
export function containsXmlToolCalls(text: string): boolean {
  TOOL_CALL_PATTERN.lastIndex = 0;
  return TOOL_CALL_PATTERN.test(text);
}

/**
 * Decodes the five predefined XML entities in a parameter value so
 * recovered args match the literal text the model intended. Models
 * emitting this dialect commonly escape `<`/`&` inside code payloads;
 * without decoding, an `edit` old_string never matches the file and a
 * `write_file` content writes literal `&lt;` into the user's source.
 * `&amp;` is decoded last so `&amp;lt;` correctly becomes `&lt;`.
 */
function decodeXmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function decodeEntitiesDeep(value: unknown): unknown {
  if (typeof value === 'string') return decodeXmlEntities(value);
  if (Array.isArray(value)) return value.map(decodeEntitiesDeep);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = decodeEntitiesDeep(v);
    }
    return out;
  }
  return value;
}

function schemaAllowsStructuredJson(schema: unknown): boolean {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return true;
  }
  const record = schema as Record<string, unknown>;
  const type = record['type'];
  if (typeof type === 'string') {
    return type === 'object' || type === 'array';
  }
  if (Array.isArray(type)) {
    return type.includes('object') || type.includes('array');
  }
  const unions = [record['anyOf'], record['oneOf']];
  for (const union of unions) {
    if (Array.isArray(union)) {
      return union.some((branch) => schemaAllowsStructuredJson(branch));
    }
  }
  if (
    'properties' in record ||
    'items' in record ||
    'additionalProperties' in record
  ) {
    return true;
  }
  return true;
}

function parameterAllowsStructuredJson(
  toolSchemas:
    | ReadonlyMap<string, Readonly<Record<string, unknown>>>
    | undefined,
  toolName: string,
  paramName: string,
): boolean {
  if (!toolSchemas) return true;
  const params = toolSchemas.get(toolName);
  if (!params) return true;
  const properties = params['properties'];
  if (
    properties === null ||
    typeof properties !== 'object' ||
    Array.isArray(properties)
  ) {
    return true;
  }
  const propSchema = (properties as Record<string, unknown>)[paramName];
  if (propSchema === undefined) return true;
  return schemaAllowsStructuredJson(propSchema);
}

/**
 * Parses a raw parameter value. Only values that look like structured JSON
 * (objects or arrays) are parsed, and only when the declared tool schema
 * permits an object/array (or no schema is supplied). Structured JSON is
 * parsed before decoding XML entities on string leaves so `&quot;` inside a
 * JSON string field does not corrupt JSON syntax.
 */
function parseParameterValue(
  rawValue: string,
  allowStructuredJson: boolean,
): unknown {
  const stripped = stripDelimitingNewlines(rawValue);
  if (allowStructuredJson) {
    const trimmed = stripped.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return decodeEntitiesDeep(JSON.parse(trimmed));
      } catch {
        const decoded = decodeXmlEntities(stripped);
        try {
          return JSON.parse(decoded.trim());
        } catch {
          return decoded;
        }
      }
    }
  }
  return decodeXmlEntities(stripped);
}

/**
 * Strips a single newline (`\r\n` or `\n`) immediately after the open tag and
 * immediately before the close tag — the convention this XML dialect follows —
 * while preserving the remaining whitespace that tools treat as significant
 * (e.g. the indentation that makes an `edit` old_string unique). See #8003.
 */
function stripDelimitingNewlines(value: string): string {
  let result = value;
  if (result.startsWith('\r\n')) {
    result = result.slice(2);
  } else if (result.startsWith('\n')) {
    result = result.slice(1);
  }
  if (result.endsWith('\r\n')) {
    result = result.slice(0, -2);
  } else if (result.endsWith('\n')) {
    result = result.slice(0, -1);
  }
  return result;
}

/**
 * Sorts and merges spans into an ordered, disjoint sequence. Every consumer
 * of the span model relies on that property, so it is restored once, here,
 * rather than being re-established by each derivation.
 */
function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort(([startA], [startB]) => startA - startB);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) {
      last[1] = Math.max(last[1], span[1]);
    } else {
      merged.push([span[0], span[1]]);
    }
  }
  return merged;
}

/**
 * Returns true when `index` falls inside one of `spans`. The spans are
 * ordered and disjoint, so this is a binary search rather than the linear
 * scan every guard used to run for itself.
 */
function spanContains(
  spans: ReadonlyArray<readonly [number, number]>,
  index: number,
): boolean {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = spans[middle];
    if (index < start) {
      high = middle - 1;
    } else if (index >= end) {
      low = middle + 1;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * Returns `text` between `from` and `to` with `ranges` removed. The ranges
 * must be sorted by start; an overlap is trimmed, not double-counted.
 */
function textOutside(
  text: string,
  ranges: ReadonlyArray<readonly [number, number]>,
  from = 0,
  to = text.length,
): string {
  let result = '';
  let cursor = from;
  for (const [start, end] of ranges) {
    if (end <= cursor) continue;
    if (start > cursor) result += text.slice(cursor, start);
    cursor = Math.max(cursor, end);
  }
  return result + text.slice(cursor, to);
}

const FENCE_LINE_PATTERN = /^ {0,3}((`{3,})|~{3,})/;
const BLOCKQUOTE_PREFIX_PATTERN = /^(?: {0,3}> ?)+/;
const ATX_HEADING_PATTERN = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK_PATTERN =
  /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ASCII_PUNCTUATION = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;

interface OpenFence {
  delim: '`' | '~';
  len: number;
  start: number;
  bqDepth: number;
  inOpenValue: boolean;
}

interface BlockDocumentation {
  fenceSpans: Span[];
  documentationSpans: Span[];
}

/**
 * Computes inline backtick code spans and backslash-escaped punctuation spans
 * outside already-masked regions in strictly O(n) time, regardless of turn
 * length. Backtick runs never cross blank lines (CommonMark paragraph bound).
 */
function computeInlineCodeAndEscapeSpans(
  text: string,
  dataSpans: readonly Span[],
  blockDocSpans: readonly Span[],
): { inlineCodeSpans: Span[]; escapeSpans: Span[] } {
  const inlineCodeSpans: Span[] = [];
  const escapeSpans: Span[] = [];

  const scanParagraph = (pStart: number, pEnd: number) => {
    const runs: Array<{ start: number; len: number; escaped: boolean }> = [];
    const byLen = new Map<number, number[]>();
    let i = pStart;
    while (i < pEnd) {
      if (text[i] === '`' && !spanContains(dataSpans, i)) {
        const start = i;
        while (i < pEnd && text[i] === '`' && !spanContains(dataSpans, i)) i++;
        const len = i - start;
        let backslashes = 0;
        for (
          let k = start - 1;
          k >= pStart && text[k] === '\\' && !spanContains(dataSpans, k);
          k--
        ) {
          backslashes++;
        }
        const runIdx = runs.length;
        runs.push({ start, len, escaped: backslashes % 2 === 1 });
        let bucket = byLen.get(len);
        if (!bucket) {
          bucket = [];
          byLen.set(len, bucket);
        }
        bucket.push(runIdx);
      } else {
        i++;
      }
    }

    const nextCursor = new Map<number, number>();
    const paragraphCodes: Span[] = [];
    for (let r = 0; r < runs.length; r++) {
      const opener = runs[r];
      if (opener.escaped) continue;
      const bucket = byLen.get(opener.len)!;
      let cursor = nextCursor.get(opener.len) ?? 0;
      while (cursor < bucket.length && bucket[cursor] <= r) {
        cursor++;
      }
      nextCursor.set(opener.len, cursor);
      if (cursor < bucket.length) {
        const closerIdx = bucket[cursor];
        const closer = runs[closerIdx];
        paragraphCodes.push([opener.start, closer.start + closer.len]);
        inlineCodeSpans.push([opener.start, closer.start + closer.len]);
        r = closerIdx;
      }
    }

    // Collect backslash escapes outside inline code spans and parameter data
    // (inside backtick spans backslashes are literal characters in CommonMark).
    let codeIdx = 0;
    let j = pStart;
    while (j < pEnd - 1) {
      if (codeIdx < paragraphCodes.length && j >= paragraphCodes[codeIdx][0]) {
        j = paragraphCodes[codeIdx][1];
        codeIdx++;
        continue;
      }
      if (
        text[j] === '\\' &&
        !spanContains(dataSpans, j) &&
        ASCII_PUNCTUATION.test(text[j + 1])
      ) {
        escapeSpans.push([j, j + 2]);
        j += 2;
      } else {
        j++;
      }
    }
  };

  const scanSegment = (segStart: number, segEnd: number) => {
    const slice = text.slice(segStart, segEnd);
    const blankLineRe = /\r?\n[ \t]*\r?\n/g;
    let pStart = 0;
    let m: RegExpExecArray | null;
    while ((m = blankLineRe.exec(slice)) !== null) {
      if (m.index > pStart) {
        scanParagraph(segStart + pStart, segStart + m.index);
      }
      pStart = m.index + m[0].length;
    }
    if (pStart < slice.length) {
      scanParagraph(segStart + pStart, segEnd);
    }
  };

  let cursor = 0;
  for (const [start, end] of blockDocSpans) {
    if (end <= cursor) continue;
    if (start > cursor) scanSegment(cursor, start);
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) {
    scanSegment(cursor, text.length);
  }
  return {
    inlineCodeSpans: mergeSpans(inlineCodeSpans),
    escapeSpans: mergeSpans(escapeSpans),
  };
}

/**
 * Splits the turn into lines once. Every line-based derivation reads these
 * arrays instead of re-slicing the text.
 */
interface LineIndex {
  lines: string[];
  starts: number[];
  isData: boolean[];
}

function buildLineIndex(text: string, dataSpans: Span[]): LineIndex {
  const lines = text.split('\n');
  const starts: number[] = new Array(lines.length);
  const isData: boolean[] = new Array(lines.length);
  let offset = 0;
  let spanIndex = 0;
  for (let index = 0; index < lines.length; index++) {
    starts[index] = offset;
    while (spanIndex < dataSpans.length && dataSpans[spanIndex][1] <= offset) {
      spanIndex++;
    }
    isData[index] =
      spanIndex < dataSpans.length && dataSpans[spanIndex][0] <= offset;
    offset += lines[index].length + 1;
  }
  return { lines, starts, isData };
}

/**
 * Computes fenced code blocks, HTML comments (block, blockquoted, and
 * mid-line), and CommonMark indented code blocks in one ordered pass so
 * fences inside HTML comments never open phantom fences and blockquote /
 * nested-list / post-heading context stays consistent. See #13492.
 */
function computeBlockDocumentation(
  text: string,
  lines: LineIndex,
  dataSpans: Span[],
  openValueSpans: Span[],
): BlockDocumentation {
  const fenceSpans: Span[] = [];
  const docSpans: Span[] = [];

  const terminators: number[] = [];
  for (let index = text.indexOf('-->'); index !== -1; ) {
    if (
      !spanContains(dataSpans, index) &&
      !spanContains(openValueSpans, index)
    ) {
      terminators.push(index);
    }
    index = text.indexOf('-->', index + 3);
  }
  let terminatorIndex = 0;
  const nextTerminatorFrom = (pos: number): number => {
    while (
      terminatorIndex < terminators.length &&
      terminators[terminatorIndex] < pos
    ) {
      terminatorIndex++;
    }
    return terminatorIndex < terminators.length
      ? terminators[terminatorIndex]
      : -1;
  };

  let openFence: OpenFence | null = null;
  let commentEnd = -1;
  let previousAllowsIndentedCode = true;
  let inIndentedCode = false;
  let prevBqDepth = 0;
  const listStack: number[] = [];

  for (let lineIndex = 0; lineIndex < lines.lines.length; lineIndex++) {
    const line = lines.lines[lineIndex];
    const lineStart = lines.starts[lineIndex];
    const lineEnd = lineStart + line.length;

    // Strip any blockquote prefix (`> ` / `>`).
    const bqMatch = BLOCKQUOTE_PREFIX_PATTERN.exec(line);
    const bqPrefixLen = bqMatch ? bqMatch[0].length : 0;
    const bqDepth = bqMatch ? (bqMatch[0].match(/>/g)?.length ?? 0) : 0;
    const content = line.slice(bqPrefixLen);
    const contentStart = lineStart + bqPrefixLen;

    // Exiting a blockquote closes any fence that opened inside it.
    if (openFence !== null && bqDepth < openFence.bqDepth) {
      fenceSpans.push([openFence.start, lineStart]);
      openFence = null;
      previousAllowsIndentedCode = true;
      inIndentedCode = false;
    }

    if (bqDepth !== prevBqDepth) {
      listStack.length = 0;
      previousAllowsIndentedCode = true;
      inIndentedCode = false;
      prevBqDepth = bqDepth;
    }

    // Lines completely covered by an active HTML comment cannot open fences
    // or indented code blocks.
    if (commentEnd > lineStart) {
      if (commentEnd >= lineEnd) {
        previousAllowsIndentedCode = true;
        inIndentedCode = false;
        continue;
      }
    }

    // Inside an open fence: only a matching closing fence at the same
    // blockquote depth closes it.
    if (openFence !== null) {
      if (!lines.isData[lineIndex] && bqDepth === openFence.bqDepth) {
        const fenceMatch = FENCE_LINE_PATTERN.exec(content);
        if (fenceMatch) {
          const delim = fenceMatch[2] ? '`' : '~';
          const len = fenceMatch[1].length;
          if (
            openFence.delim === delim &&
            len >= openFence.len &&
            content.slice(fenceMatch[0].length).trim() === ''
          ) {
            fenceSpans.push([openFence.start, lineEnd]);
            openFence = null;
            previousAllowsIndentedCode = true;
            inIndentedCode = false;
            continue;
          }
        }
      }
      continue;
    }

    const blank = content.trim() === '';
    const indent = content.length - content.trimStart().length;

    // Update nested list stack for non-blank lines.
    if (!blank) {
      while (listStack.length > 0 && indent < listStack[listStack.length - 1]) {
        listStack.pop();
      }
    }
    const parentListIndent =
      listStack.length > 0 ? listStack[listStack.length - 1] : 0;
    const listItem = /^( *)(?:[-*+]|\d{1,9}[.)])(\s+)/.exec(content);
    const isListItem =
      listItem !== null &&
      listItem[1].length < parentListIndent + 4 &&
      !lines.isData[lineIndex];
    if (isListItem) {
      const markerEnd = listItem[0].length - listItem[2].length;
      listStack.push(
        markerEnd + (listItem[2].length >= 5 ? 1 : listItem[2].length),
      );
    }

    // Check for a fence opener (outside parameter data).
    if (!lines.isData[lineIndex] && !spanContains(dataSpans, contentStart)) {
      const fenceMatch = FENCE_LINE_PATTERN.exec(content);
      if (fenceMatch) {
        const delim = fenceMatch[2] ? '`' : '~';
        const len = fenceMatch[1].length;
        const fenceStart = contentStart + fenceMatch[0].length - len;
        if (!spanContains(dataSpans, fenceStart)) {
          openFence = {
            delim,
            len,
            start: fenceStart,
            bqDepth,
            inOpenValue: spanContains(openValueSpans, fenceStart),
          };
          inIndentedCode = false;
          previousAllowsIndentedCode = false;
          continue;
        }
      }
    }

    // Check for a block-level HTML comment at content start (including after `>`).
    const blockCommentOpen = /^ {0,3}<!--/.exec(content);
    const blockOpenerStart = blockCommentOpen
      ? contentStart + blockCommentOpen[0].length - 4
      : -1;
    if (
      blockCommentOpen &&
      blockOpenerStart >= commentEnd &&
      !spanContains(dataSpans, blockOpenerStart)
    ) {
      const close = nextTerminatorFrom(blockOpenerStart);
      if (close !== -1) {
        docSpans.push([blockOpenerStart, close + 3]);
        commentEnd = Math.max(commentEnd, close + 3);
      } else if (!spanContains(openValueSpans, blockOpenerStart)) {
        docSpans.push([blockOpenerStart, text.length]);
        commentEnd = text.length;
      }
      inIndentedCode = false;
      previousAllowsIndentedCode = true;
      continue;
    }

    // Check for indented code blocks (4+ spaces or tab after a blank line,
    // ATX heading, thematic break, or closing fence).
    const listContentIndent =
      listStack.length > 0 ? listStack[listStack.length - 1] : -1;
    if (
      /^(?: {4,}|\t)\S/.test(content) &&
      (inIndentedCode || previousAllowsIndentedCode) &&
      !lines.isData[lineIndex] &&
      !spanContains(dataSpans, contentStart) &&
      (listContentIndent < 0 ||
        content.startsWith('\t') ||
        indent >= listContentIndent + 4)
    ) {
      docSpans.push([contentStart, lineEnd]);
      inIndentedCode = true;
      previousAllowsIndentedCode = false;
      continue;
    }

    // Scan for mid-line HTML comments (`<!-- ... -->`) outside inline backticks
    // and parameter data. Only terminated mid-line comments are masked so a
    // stray prose mention of `<!--` cannot swallow the rest of the turn.
    if (!lines.isData[lineIndex] && content.includes('<!--')) {
      let inBacktickLen = 0;
      for (let i = 0; i < content.length; ) {
        if (content[i] === '`') {
          const runStart = i;
          while (i < content.length && content[i] === '`') i++;
          const runLen = i - runStart;
          if (inBacktickLen === 0) {
            inBacktickLen = runLen;
          } else if (inBacktickLen === runLen) {
            inBacktickLen = 0;
          }
          continue;
        }
        if (inBacktickLen === 0 && content.startsWith('<!--', i)) {
          const pos = contentStart + i;
          if (pos >= commentEnd && !spanContains(dataSpans, pos)) {
            const close = nextTerminatorFrom(pos);
            if (close !== -1) {
              docSpans.push([pos, close + 3]);
              commentEnd = Math.max(commentEnd, close + 3);
              i = Math.max(i + 4, close + 3 - contentStart);
              continue;
            }
          }
        }
        i++;
      }
    }

    inIndentedCode = false;
    previousAllowsIndentedCode =
      blank ||
      ATX_HEADING_PATTERN.test(content) ||
      THEMATIC_BREAK_PATTERN.test(content);
  }

  if (openFence !== null && !openFence.inOpenValue) {
    fenceSpans.push([openFence.start, text.length]);
  }

  const mergedFences = mergeSpans(fenceSpans);
  return {
    fenceSpans: mergedFences,
    documentationSpans: mergeSpans([...mergedFences, ...docSpans]),
  };
}

/**
 * Returns the offset just past the end of the open tag at the start of a
 * matched block, or -1 when the block holds no unquoted `>`.
 *
 * Quote pairs determine the actual boundary. Compare it with the flat
 * matcher's boundary before trusting a matched call's attributes.
 */
function openTagEnd(block: string): number {
  let quote: string | null = null;
  for (let index = 0; index < block.length; index++) {
    const char = block[index];
    if (quote !== null) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return index + 1;
    }
  }
  return -1;
}

// A parameter open tag the strict grammar can validate, matched at a fixed
// offset. PARAMETER_PATTERN is looser and also admits mixed quote characters.
const PARAMETER_OPEN_TAG_PATTERN =
  /<parameter(?:\s+name=(["'])[^"']+\1|=[^\s<>"']+)>/y;

/**
 * Returns the value of a complete parameter element the strict grammar
 * validates, or null when the element is malformed or truncated. The flat
 * grammar admits mixed quote characters in a name, where the value boundary
 * cannot be trusted.
 */
function parameterValue(element: string): string | null {
  PARAMETER_OPEN_TAG_PATTERN.lastIndex = 0;
  if (
    !PARAMETER_OPEN_TAG_PATTERN.test(element) ||
    !element.endsWith('</parameter>')
  ) {
    return null;
  }
  return element.slice(openTagEnd(element), -'</parameter>'.length);
}

// A call open or close tag. The closer's dialect is captured so a closer can
// only pair with an opener of its own dialect.
const CALL_TAG_PATTERN =
  /<invoke\s+name=["'][^"']+["']>|<function=[^\s<>]+>|<\/(invoke|function)>/g;

// A parameter open or close tag. Quoted runs are admitted whole so a `>`
// inside an attribute value does not end the tag early.
const PARAMETER_TAG_PATTERN =
  /<\/?parameter(?=[\s=>])(?:[^>"']|"[^"]*"|'[^']*')*>/g;

const EXAMPLE_TAG_PATTERN =
  /<\/?example(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/g;
const EXAMPLE_OPEN_TAG_PATTERN =
  /<example(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*(?<!\/)>/g;
const EXAMPLE_CLOSE_TAG_PATTERN = /<\/example(?=[\s/>])/g;

function hasBalancedQuotedCalls(value: string): boolean {
  const stack: string[] = [];
  let hasCall = false;
  let tag: RegExpExecArray | null;
  CALL_TAG_PATTERN.lastIndex = 0;
  while ((tag = CALL_TAG_PATTERN.exec(value)) !== null) {
    if (tag[1]) {
      if (stack.pop() !== tag[1]) return false;
      hasCall = true;
    } else {
      stack.push(tag[0].startsWith('<invoke') ? 'invoke' : 'function');
    }
  }
  return hasCall && stack.length === 0;
}

type ElementTag =
  | { kind: 'call-open'; index: number; end: number; dialect: string }
  | { kind: 'call-close'; index: number; end: number; dialect: string }
  | { kind: 'param-open'; index: number; end: number }
  | { kind: 'param-close'; index: number; end: number };

function collectElementTags(text: string): ElementTag[] {
  const calls: ElementTag[] = [];
  const parameters: ElementTag[] = [];
  let match: RegExpExecArray | null;
  CALL_TAG_PATTERN.lastIndex = 0;
  while ((match = CALL_TAG_PATTERN.exec(text)) !== null) {
    const end = match.index + match[0].length;
    if (match[1]) {
      calls.push({
        kind: 'call-close',
        index: match.index,
        end,
        dialect: match[1],
      });
    } else {
      calls.push({
        kind: 'call-open',
        index: match.index,
        end,
        dialect: match[0].startsWith('<invoke') ? 'invoke' : 'function',
      });
    }
  }
  PARAMETER_TAG_PATTERN.lastIndex = 0;
  while ((match = PARAMETER_TAG_PATTERN.exec(text)) !== null) {
    parameters.push({
      kind: match[0].startsWith('</') ? 'param-close' : 'param-open',
      index: match.index,
      end: match.index + match[0].length,
    });
  }
  const merged: ElementTag[] = [];
  let callIndex = 0;
  let parameterIndex = 0;
  while (callIndex < calls.length || parameterIndex < parameters.length) {
    if (
      parameterIndex >= parameters.length ||
      (callIndex < calls.length &&
        calls[callIndex].index < parameters[parameterIndex].index)
    ) {
      merged.push(calls[callIndex++]);
    } else {
      merged.push(parameters[parameterIndex++]);
    }
  }
  return merged;
}

interface CallFrame {
  dialect: string;
  /** No prose has appeared at this call's own body level since its open tag. */
  clean: boolean;
  /** Parameter elements open at this depth belong directly to this call. */
  paramDepth: number;
  /** Offset just past the closer that ends this call, when the stream wrote one. */
  close: number | null;
}

interface ParameterPairing {
  /** Parameter elements the stream closed, in text order, nesting included. */
  closed: Span[];
  /** Parameter elements the stream never closed, with the call body that owns them. */
  unclosed: Array<{ start: number; owner: CallFrame | null; owned: boolean }>;
  /** Offsets of the call closers, in text order. */
  callClosers: number[];
}

/**
 * Pairs call and parameter elements by depth in one ordered walk.
 *
 * The flat `PARAMETER_PATTERN` cannot answer either question the guards need:
 * it is lazy, so an element nested inside a value consumes that value's own
 * terminator, and a prose mention of the tag shape pairs with the next closer
 * anywhere in the turn — turning prose into parameter data and blinding every
 * documentation guard behind it. Depth pairing gives each element the extent
 * it actually owns, leaves the prose mention unclosed and therefore inert,
 * and gives a call opener the closer of its own dialect.
 *
 * A parameter a call body never closed is still value data, but only when it
 * is the call's direct child: prose between the call's open tag and the
 * element means the "value" is a mention, not a truncated stream.
 */
function pairElements(text: string): ParameterPairing {
  const tags = collectElementTags(text);
  const closed: Span[] = [];
  const callClosers: number[] = [];
  const calls: CallFrame[] = [];
  const parameters: Array<{
    start: number;
    owner: CallFrame | null;
    ownerClean: boolean;
  }> = [];
  let remainingParamCloses = 0;
  for (const tag of tags) {
    if (tag.kind === 'param-close') remainingParamCloses++;
  }
  let lastTagEnd = 0;
  for (const tag of tags) {
    const top = calls[calls.length - 1];
    if (top && parameters.length === top.paramDepth) {
      if (text.slice(lastTagEnd, tag.index).trim() !== '') top.clean = false;
    }
    lastTagEnd = tag.end;
    if (tag.kind === 'call-open') {
      calls.push({
        dialect: tag.dialect,
        clean: true,
        paramDepth: parameters.length,
        close: null,
      });
    } else if (tag.kind === 'call-close') {
      callClosers.push(tag.index);
      const frame = calls[calls.length - 1];
      if (
        frame &&
        frame.dialect === tag.dialect &&
        (parameters.length === frame.paramDepth || remainingParamCloses === 0)
      ) {
        frame.close = tag.end;
        calls.pop();
      }
    } else if (tag.kind === 'param-open') {
      const owner = calls[calls.length - 1] ?? null;
      parameters.push({
        start: tag.index,
        owner,
        ownerClean: owner?.clean ?? false,
      });
    } else {
      remainingParamCloses--;
      const open = parameters.pop();
      if (open) closed.push([open.start, tag.end]);
    }
  }
  return {
    closed,
    unclosed: parameters.map(({ start, owner, ownerClean }) => ({
      start,
      owner,
      owned: owner !== null && ownerClean,
    })),
    callClosers,
  };
}

/**
 * Returns tag positions of `<example>` wrappers that the markdown lexer reads
 * as HTML rather than as inline text, or null when the lexer cannot be
 * consulted safely.
 */
function exampleTagPositions(
  text: string,
  dataSpans: Span[],
): Set<number> | null {
  // marked's inline lexer is super-linear on unterminated link/emphasis runs
  // and nothing bounds the model's output length, so it is only worth running
  // when the text can actually produce an example range. The caller's tag scan
  // re-checks every candidate against `tagPositions`, so skipping the lexer
  // here can only yield "no ranges" — which is what an example-free text has.
  if (!text.includes('<example') && !text.includes('</example'))
    return new Set();

  // Over the cap the lexer is skipped and every regex-matched tag is taken at
  // face value, which is the regex-only behaviour this replaced.
  if (text.length > MAX_LEXER_SCAN_LENGTH) return null;
  const tagPositions = new Set<number>();
  function collectTags(tokens: Token[], raw: string, baseOffset: number) {
    let cursor = 0;
    for (const token of tokens) {
      const offset = raw.indexOf(token.raw, cursor);
      cursor = offset + token.raw.length;
      if (token.type === 'html' && /^<\/?example(?=[\s/>])/.test(token.raw)) {
        tagPositions.add(baseOffset + offset);
      }
      if ('tokens' in token && token.tokens) {
        collectTags(token.tokens, token.raw, baseOffset + offset);
      }
    }
  }
  // Parameter data is replaced by spaces, keeping offsets and line breaks so
  // the tag positions map back onto the unmasked text.
  const proseParts: string[] = [];
  let cursor = 0;
  for (const [start, end] of dataSpans) {
    proseParts.push(
      text.slice(cursor, start),
      text.slice(start, end).replace(/[^\r\n]/g, ' '),
    );
    cursor = end;
  }
  proseParts.push(text.slice(cursor));
  const prose = proseParts.join('');
  try {
    collectTags(Lexer.lexInline(prose), prose, 0);
  } catch {
    // Preserve example filtering with the same fallback as oversized text.
    return null;
  }
  return tagPositions;
}

/**
 * Derives the `<example>` documentation regions once.
 *
 * A value inside a documentation region may itself carry example tags. When
 * the value quotes a complete call its tags are data, but whether the region's
 * own closer is one of them cannot be decided from the tag alone. Each opener
 * such a value leaves unclosed therefore keeps the region open through one
 * more closer, and no further, so a stray closer later in the turn cannot
 * swallow the calls that follow the documentation. The count is accumulated
 * during the single tag walk rather than by rescanning the region once per
 * ambiguity.
 */
function computeExampleSpans(
  text: string,
  tagPositions: Set<number> | null,
  dataSpans: Span[],
  openValueSpans: Span[],
  documentationSpans: Span[],
  escapeSpans: Span[],
  quotedValueSpans: Span[],
): Span[] {
  const spans: Span[] = [];
  let open: {
    start: number;
    count: number;
    lastCloserEnd: number;
    inOpenValue: boolean;
  } | null = null;
  let valueIndex = 0;
  let match: RegExpExecArray | null;
  EXAMPLE_TAG_PATTERN.lastIndex = 0;
  while ((match = EXAMPLE_TAG_PATTERN.exec(text)) !== null) {
    const position = match.index;
    while (
      valueIndex < quotedValueSpans.length &&
      quotedValueSpans[valueIndex][0] < position
    ) {
      const [start, end] = quotedValueSpans[valueIndex++];
      if (open === null || start < open.start) continue;
      const value = text.slice(start, end);
      const unclosed =
        (value.match(EXAMPLE_OPEN_TAG_PATTERN)?.length ?? 0) -
        (value.match(EXAMPLE_CLOSE_TAG_PATTERN)?.length ?? 0);
      open.count += Math.max(0, unclosed);
    }
    if (
      spanContains(dataSpans, position) ||
      (tagPositions !== null && !tagPositions.has(position)) ||
      spanContains(documentationSpans, position) ||
      spanContains(escapeSpans, position) ||
      /\/\s*>$/.test(match[0])
    ) {
      continue;
    }
    if (match[0].startsWith('</')) {
      if (open === null) continue;
      open.lastCloserEnd = position + match[0].length;
      open.count -= 1;
      if (open.count <= 0) {
        spans.push([open.start, open.lastCloserEnd]);
        open = null;
      }
    } else if (open === null) {
      open = {
        start: position,
        count: 1,
        lastCloserEnd: -1,
        inOpenValue: spanContains(openValueSpans, position),
      };
    } else {
      open.count += 1;
    }
  }
  if (open !== null) {
    if (open.lastCloserEnd !== -1) {
      spans.push([open.start, open.lastCloserEnd]);
    } else if (!open.inOpenValue) {
      spans.push([open.start, text.length]);
    }
  }
  return spans;
}

interface TurnAnatomy {
  /** Values the strict grammar delimits, so a block reads its arguments from the span. */
  ownedValueSpans: Span[];
  /** Values quoting a complete call: a flat match ending inside one extends past it. */
  quotedValueSpans: Span[];
  /** Spans a block may not start inside: markup a value quotes, not a call. */
  blockSkipSpans: Span[];
  documentationSpans: Span[];
  exampleSpans: Span[];
}

/**
 * Derives every structural fact about the turn once, in dependency order:
 * element pairing, then the spans parameter data owns, then block-level
 * documentation (fences, comments, indented code), then inline code/escape
 * spans, then the lexer's view of the remaining prose, then example regions.
 */
function deriveTurnAnatomy(text: string): TurnAnatomy {
  const pairing = pairElements(text);
  const valueSpans: Span[] = [];
  let valueEnd = 0;
  for (const span of [...pairing.closed].sort(
    ([startA], [startB]) => startA - startB,
  )) {
    if (span[0] < valueEnd) continue;
    valueEnd = span[1];
    valueSpans.push(span);
  }

  const ownedValueSpans: Span[] = [];
  const quotedValueSpans: Span[] = [];
  for (const [start, end] of valueSpans) {
    const value = parameterValue(text.slice(start, end));
    if (value === null) continue;
    ownedValueSpans.push([start, end]);
    if (hasBalancedQuotedCalls(value)) quotedValueSpans.push([start, end]);
  }

  const openValueSpans: Span[] = [];
  const blockSkipSpans: Span[] = [...valueSpans];
  let closerIndex = 0;
  for (const { start, owner, owned } of pairing.unclosed) {
    if (!owned || owner === null) continue;
    while (
      closerIndex < pairing.callClosers.length &&
      pairing.callClosers[closerIndex] < start
    ) {
      closerIndex++;
    }
    const nextCloser =
      closerIndex < pairing.callClosers.length
        ? pairing.callClosers[closerIndex]
        : text.length;
    openValueSpans.push([
      start,
      Math.min(owner.close ?? text.length, nextCloser),
    ]);
    if (owner.close !== null) blockSkipSpans.push([start, owner.close]);
  }
  const dataSpans = mergeSpans(valueSpans);
  const mergedOpenValueSpans = mergeSpans(openValueSpans);
  const lines = buildLineIndex(text, dataSpans);
  const blockDoc = computeBlockDocumentation(
    text,
    lines,
    dataSpans,
    mergedOpenValueSpans,
  );
  const { inlineCodeSpans, escapeSpans } = computeInlineCodeAndEscapeSpans(
    text,
    dataSpans,
    blockDoc.documentationSpans,
  );
  const documentationSpans = mergeSpans([
    ...blockDoc.documentationSpans,
    ...inlineCodeSpans,
  ]);
  return {
    ownedValueSpans,
    quotedValueSpans,
    blockSkipSpans: mergeSpans(blockSkipSpans),
    documentationSpans,
    exampleSpans: computeExampleSpans(
      text,
      exampleTagPositions(text, dataSpans),
      dataSpans,
      mergedOpenValueSpans,
      documentationSpans,
      escapeSpans,
      quotedValueSpans,
    ),
  };
}

/**
 * Extracts XML-style tool calls from plain text content.
 * Tool-call blocks inside fences, explicit example wrappers, HTML comments,
 * inline code spans, or indented code blocks are skipped: they document the
 * format rather than emitting a tool call. See #8003.
 */
function recoverableToolCallBlocks(
  text: string,
  options?: XmlToolCallParseOptions,
): ToolCallBlock[] {
  const { ownedValueSpans, blockSkipSpans, documentationSpans, exampleSpans } =
    deriveTurnAnatomy(text);
  const toolSchemas = options?.tools
    ? new Map(
        options.tools
          .filter(
            (
              tool,
            ): tool is XmlToolCallToolSchema & {
              parameters: Readonly<Record<string, unknown>>;
            } => tool.parameters !== undefined,
          )
          .map((tool) => [tool.name, tool.parameters] as const),
      )
    : undefined;
  const blocks: ToolCallBlock[] = [];
  TOOL_CALL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOOL_CALL_PATTERN.exec(text)) !== null) {
    const matchStart = match.index;
    if (spanContains(blockSkipSpans, matchStart)) {
      continue;
    }
    const toolName = match[1] ?? match[3];
    const closeTag = match[1] !== undefined ? '</invoke>' : '</function>';
    let closeStart = match.index + match[0].length - closeTag.length;
    const lazyCloseStart = closeStart;
    const paramsStart = lazyCloseStart - (match[2] ?? match[4]).length;
    const openTagEndOffset = openTagEnd(match[0]);
    if (openTagEndOffset !== paramsStart - matchStart) {
      TOOL_CALL_PATTERN.lastIndex = match.index + match[0].length;
      continue;
    }
    // Any closed parameter value that owns the flat close (whether it quotes a
    // full nested call or a bare closing tag like `</function>`) advances the
    // block's closer past that value.
    for (const [start, end] of ownedValueSpans) {
      if (end <= closeStart) continue;
      if (start > closeStart) break;
      closeStart = text.indexOf(closeTag, end);
      if (closeStart === -1) break;
    }
    if (closeStart === -1) {
      TOOL_CALL_PATTERN.lastIndex = paramsStart;
      continue;
    }
    const paramsBlock = text.slice(paramsStart, closeStart);
    const blockEnd = closeStart + closeTag.length;
    TOOL_CALL_PATTERN.lastIndex = blockEnd;

    const args: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    let outsideParameters = '';
    let cursor = 0;
    const parameterSpans: Array<[number, number]> = [];
    const consumedValueSpans: Array<[number, number]> = [];
    let duplicateParameter = false;
    let invalidParameter = false;
    PARAMETER_PATTERN.lastIndex = 0;
    let paramMatch: RegExpExecArray | null;
    while ((paramMatch = PARAMETER_PATTERN.exec(paramsBlock)) !== null) {
      const parameterStart = paramsStart + paramMatch.index;
      const owned = ownedValueSpans.find(
        ([start, end]) => start === parameterStart && end <= closeStart,
      );
      let value = paramMatch[3];
      let parameterEnd = paramMatch.index + paramMatch[0].length;
      if (owned) {
        consumedValueSpans.push(owned);
        parameterEnd = owned[1] - paramsStart;
        value = paramsBlock.slice(
          paramMatch.index + openTagEnd(paramMatch[0]),
          parameterEnd - '</parameter>'.length,
        );
        PARAMETER_PATTERN.lastIndex = parameterEnd;
      } else if (/<\/?(?:parameter|function|invoke)(?:[\s=>/]|$)/.test(value)) {
        invalidParameter = true;
      }
      outsideParameters += paramsBlock.slice(cursor, paramMatch.index);
      cursor = parameterEnd;
      parameterSpans.push([parameterStart, paramsStart + parameterEnd]);
      const paramName = paramMatch[1] ?? paramMatch[2];
      if (paramName in args) {
        duplicateParameter = true;
      } else {
        args[paramName] = parseParameterValue(
          value,
          parameterAllowsStructuredJson(toolSchemas, toolName, paramName),
        );
      }
    }
    outsideParameters += paramsBlock.slice(cursor);
    if (duplicateParameter || invalidParameter) {
      TOOL_CALL_PATTERN.lastIndex = paramsStart;
      continue;
    }
    const unquotedParameters = textOutside(
      text,
      consumedValueSpans,
      paramsStart,
      closeStart,
    );
    if (
      closeStart > lazyCloseStart &&
      textOutside(text, parameterSpans, lazyCloseStart, closeStart).trim() !==
        ''
    ) {
      TOOL_CALL_PATTERN.lastIndex = paramsStart;
      continue;
    }
    if (
      /<(?:function|invoke)(?:[\s=>]|$)/.test(unquotedParameters) ||
      /<\/?(?:function|invoke|parameter)(?:[\s=>]|$)/.test(outsideParameters) ||
      /^ {0,3}(?:`{3,}|~{3,})/m.test(outsideParameters)
    ) {
      TOOL_CALL_PATTERN.lastIndex = paramsStart;
      continue;
    }

    if (toolName && Object.keys(args).length > 0) {
      blocks.push({
        name: toolName,
        args,
        start: match.index,
        end: blockEnd,
        parameterSpans,
      });
    }
  }

  return blocks.filter(
    ({ start, end, parameterSpans }) =>
      !spanContains(documentationSpans, start) &&
      !spanContains(documentationSpans, end - 1) &&
      !exampleSpans.some(
        ([exampleStart, exampleEnd]) =>
          (start >= exampleStart && start < exampleEnd) ||
          (end - 1 >= exampleStart &&
            end - 1 < exampleEnd &&
            !parameterSpans.some(
              ([from, to]) => exampleStart >= from && exampleStart < to,
            )),
      ),
  );
}

export function extractXmlToolCalls(
  text: string,
  options?: XmlToolCallParseOptions,
): ExtractedToolCall[] {
  return recoverableToolCallBlocks(text, options).map(({ name, args }) => ({
    name,
    args,
  }));
}

const EMPTY_WRAPPER_PATTERN =
  /<tool_call>\s*<\/tool_call>|<function_calls>\s*<\/function_calls>/g;

/**
 * Strips empty `<tool_call>` / `<function_calls>` wrappers created by removing
 * recovered calls, iterating up to a small fixed-point bound so nested
 * wrappers (`<function_calls><tool_call>...</tool_call></function_calls>`)
 * collapse cleanly while originally-empty wrapper examples survive.
 */
function stripEmptiedWrappers(
  withoutRecoveredCalls: string,
  removedRanges: ReadonlyArray<readonly [number, number]>,
): { text: string; wrapperSpans: Span[] } {
  let current = withoutRecoveredCalls;
  let allRemoved: Span[] = mergeSpans(
    removedRanges.map(([start, end]) => [start, end] as Span),
  );
  const strippedWrappers: Span[] = [];
  // An exclusive end must not absorb a removed range starting exactly there,
  // or an originally empty wrapper's span would stretch over the abutting call.
  const toOriginalOffset = (pos: number, isEnd = false): number => {
    let orig = pos;
    for (const [start, end] of allRemoved) {
      if (isEnd ? start >= orig : start > orig) break;
      orig += end - start;
    }
    return orig;
  };
  for (let pass = 0; pass < 4; pass++) {
    const passRemovals: Span[] = [];
    const origRemovals: Span[] = [];
    EMPTY_WRAPPER_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = EMPTY_WRAPPER_PATTERN.exec(current)) !== null) {
      const mStart = match.index;
      const mEnd = mStart + match[0].length;
      const origStart = toOriginalOffset(mStart);
      const origEnd = toOriginalOffset(mEnd, true);
      // Only strip wrappers that previously enclosed removed content.
      if (origEnd - origStart > mEnd - mStart) {
        passRemovals.push([mStart, mEnd]);
        origRemovals.push([origStart, origEnd]);
      }
    }
    if (passRemovals.length === 0) break;
    current = textOutside(current, passRemovals);
    strippedWrappers.push(...origRemovals);
    allRemoved = mergeSpans([...allRemoved, ...origRemovals]);
  }
  return { text: current, wrapperSpans: mergeSpans(strippedWrappers) };
}

function isInBlockquote(text: string, pos: number): boolean {
  let lineStart = text.lastIndexOf('\n', pos - 1) + 1;
  for (;;) {
    const lineEnd = text.indexOf('\n', lineStart);
    const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
    if (/^ {0,3}>/.test(line)) return true;
    if (lineStart === 0) return false;
    const prevEnd = lineStart - 1;
    const prevStart = text.lastIndexOf('\n', prevEnd - 1) + 1;
    if (text.slice(prevStart, prevEnd).trim().length === 0) return false;
    lineStart = prevStart;
  }
}

/**
 * Returns true when every recovered call sits inside a stripped `<tool_call>`
 * or `<function_calls>` envelope, none of those envelopes sit inside a Markdown
 * blockquote (including lazy continuation lines), and those envelopes sit
 * contiguously at the trailing end of the turn (with only whitespace
 * between/after them). Such trailing wrapped tool calls are genuine model
 * actions even after a long summary that exceeds the 80% prose-ratio heuristic
 * (#23842).
 */
function isTrailingWrappedSequence(
  text: string,
  removedRanges: ReadonlyArray<readonly [number, number]>,
  wrapperSpans: readonly Span[],
): boolean {
  if (wrapperSpans.length === 0) return false;
  for (const [start, end] of removedRanges) {
    if (!wrapperSpans.some(([wStart, wEnd]) => wStart < start && wEnd > end)) {
      return false;
    }
  }
  for (let i = 0; i < wrapperSpans.length; i++) {
    if (isInBlockquote(text, wrapperSpans[i][0])) {
      return false;
    }
    const nextStart =
      i + 1 < wrapperSpans.length ? wrapperSpans[i + 1][0] : text.length;
    if (/\S/.test(text.slice(wrapperSpans[i][1], nextStart))) {
      return false;
    }
  }
  return true;
}

/**
 * Attempts to recover tool calls from XML-formatted text content.
 * If XML tool calls are found and dominate the content (or sit as a
 * contiguous trailing `<tool_call>` / `<function_calls>` sequence), returns
 * extracted tool calls and the remaining text (with recovered XML
 * blocks removed). Parameterless tool-call blocks are preserved as
 * plain text since extractXmlToolCalls intentionally skips them.
 */
export function recoverXmlToolCalls(
  text: string,
  options?: XmlToolCallParseOptions,
): XmlToolCallRecoveryResult {
  const extracted = recoverableToolCallBlocks(text, options);

  if (extracted.length === 0) {
    return { recovered: false, toolCalls: [], remainingText: text };
  }

  const removedRanges: Array<[number, number]> = extracted.map(
    ({ start, end }) => [start, end],
  );
  const withoutRecoveredCalls = textOutside(text, removedRanges);
  const stripped = stripEmptiedWrappers(withoutRecoveredCalls, removedRanges);
  const proseRanges: Array<[number, number]> = [...removedRanges];
  TOOL_CALL_PATTERN.lastIndex = 0;
  let claimed: RegExpExecArray | null;
  while ((claimed = TOOL_CALL_PATTERN.exec(text)) !== null) {
    proseRanges.push([claimed.index, claimed.index + claimed[0].length]);
  }
  proseRanges.sort(([startA], [startB]) => startA - startB);
  const proseOnly = textOutside(text, proseRanges)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (
    text.length > 0 &&
    proseOnly.length / text.length > 0.8 &&
    !isTrailingWrappedSequence(text, removedRanges, stripped.wrapperSpans)
  ) {
    return { recovered: false, toolCalls: [], remainingText: text };
  }
  const remainingText = stripped.text;

  const toolCalls: ExtractedToolCall[] = extracted.map(({ name, args }) => ({
    name,
    args,
  }));

  return { recovered: true, toolCalls, remainingText };
}
