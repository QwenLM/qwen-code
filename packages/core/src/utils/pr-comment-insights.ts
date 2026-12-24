/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { decodeHTML } from 'entities';
import { Lexer, type Token, type Tokens } from 'marked';

export const SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH = 160;
export const SESSION_PR_VERIFICATION_ASSERTION_MAX = 100_000;

export const SESSION_PR_VERIFICATION_STATUSES = [
  'running',
  'passed',
  'passed_with_findings',
  'failed',
  'inconclusive',
  'incomplete',
] as const;

export type SessionPrVerificationStatus =
  (typeof SESSION_PR_VERIFICATION_STATUSES)[number];

export const SESSION_PR_VERIFICATION_REASONS = [
  'merge_ready',
  'findings',
  'blocked',
  'flaky',
  'build_failed',
  'cancelled',
  'timeout',
  'infra_error',
  'skipped',
  'unavailable',
  'inconclusive',
] as const;

export type SessionPrVerificationReason =
  (typeof SESSION_PR_VERIFICATION_REASONS)[number];

export interface SessionPrVerification {
  status: SessionPrVerificationStatus;
  reason?: SessionPrVerificationReason;
  headSha?: string;
  assertionsPassed?: number;
  assertionsFailed?: number;
  assertionsTotal?: number;
  updatedAt: string;
  commentId?: string;
}

/**
 * Trusted GitHub bot logins allowed to publish `qwen-triage:verify` comments
 * (lowercased). Comments from any other user or with `author: null` are
 * ignored (fail-closed) so arbitrary PR commenters cannot forge verdicts.
 */
export const TRUSTED_SANDBOXED_VERIFICATION_PUBLISHERS: ReadonlySet<string> =
  new Set([
    'qwen-code-review-bot',
    'qwen-code-review-bot[bot]',
    'github-actions',
    'github-actions[bot]',
  ]);

export interface PrCommentInsightInput {
  id?: unknown;
  body?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  author?: unknown;
}

const MAX_EXCERPT_SCAN_CHARS = 4_096;
const MAX_SUMMARY_SCAN_CHARS = 1_024;

const VERIFY_MARKER = 'qwen-triage:verify';
const VERIFY_RUNNING_MARKER = 'qwen-triage:verify-state=running';
const VERIFY_FLAKY_MARKER = 'qwen-triage:verify-flaky';
const VERIFY_HEAD_PATTERN = /^qwen-triage:verify-head=([0-9a-fA-F]{40})$/;
const VERIFY_VERDICT_PATTERN =
  /^qwen-triage:verify-verdict=([a-z_]+):([a-z_]+)$/;
const VERIFY_HEADLINE_PATTERN = /^\*\*Sandboxed verification:\s*([^*]+?)\*\*/;
const VERIFY_ASSERTIONS_PATTERN =
  /^Scripted assertions:\s*(\d+)\s+passed\s*·\s*(\d+)\s+failed\s*·\s*(\d+)\s+total$/;

const NON_RUNNING_STATUS_SET: ReadonlySet<string> = new Set(
  SESSION_PR_VERIFICATION_STATUSES.filter((status) => status !== 'running'),
);
const VERIFICATION_REASON_SET: ReadonlySet<string> = new Set(
  SESSION_PR_VERIFICATION_REASONS,
);

const DIVIDER_LINE_RE = /^[-=*_~|:\s]+$/;
const FENCE_LINE_RE = /^(?:`{3,}|~{3,})/;
const DETAILS_TAG_RE = /<(\/?)details\b[^>]*>/gi;
const BR_TAG_RE = /<br\s*\/?>/gi;
// Block-level tags become a line boundary when stripped so adjacent blocks do
// not splice into one line; inline tags are removed without a boundary. The
// tag scan strips every other tag, so nothing leaks verbatim.
const BLOCK_HTML_TAG_NAMES =
  'address|article|aside|blockquote|br|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|li|listing|main|menu|nav|ol|plaintext|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul';
const BLOCK_HTML_TAG_TEST_RE = new RegExp(
  `^</?(?:${BLOCK_HTML_TAG_NAMES})\\b`,
  'i',
);
const BLOCK_HTML_TAG_SET = new Set(
  BLOCK_HTML_TAG_NAMES.split('|').flatMap((name) =>
    name === 'h[1-6]' ? ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] : [name],
  ),
);
const HTML_TAG_SCAN_RE = /<\/?[a-zA-Z][^>]*>/g;
const VOID_HTML_TAG_SET = new Set(
  'area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr'.split(
    '|',
  ),
);
const TABLE_FOSTER_CONTEXT_TAG_SET = new Set([
  'table',
  'tbody',
  'thead',
  'tfoot',
  'tr',
  'colgroup',
]);
const P_CLOSING_START_TAG_SET = new Set(
  'address|article|aside|blockquote|center|details|dialog|dir|div|dl|dt|dd|fieldset|figcaption|figure|footer|form|h1|h2|h3|h4|h5|h6|header|hgroup|hr|li|main|menu|nav|ol|p|pre|section|summary|table|ul'.split(
    '|',
  ),
);

function closeOpenHtmlElement(stack: string[], name: string): void {
  const index = stack.lastIndexOf(name);
  if (index !== -1) stack.length = index;
}

function isControlOrBidiCodePoint(code: number): boolean {
  // C0/C1 control characters, bidi overrides/isolates, zero-width marks, BOM,
  // and lone surrogates that could reorder, hide, or corrupt rendered UI text.
  if (code <= 31 || (code >= 127 && code <= 159)) return true;
  if (code >= 0x200b && code <= 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  if (code === 0xfeff) return true;
  return code >= 0xd800 && code <= 0xdfff;
}

export function hasControlOrBidiCharacter(value: string): boolean {
  for (const ch of value) {
    if (isControlOrBidiCodePoint(ch.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

/**
 * Render-safe bounded text for persisted PR activity: strips the characters
 * that could reorder or hide what a UI renders, trims, and cuts at
 * `maxLength` UTF-16 units (what the sidecar validators measure) without
 * splitting a code point.
 */
export function sanitizeBoundedText(raw: string, maxLength: number): string {
  const joined = Array.from(raw)
    .filter((ch) => !isControlOrBidiCodePoint(ch.codePointAt(0) ?? 0))
    .join('')
    .trim();
  // Cutting at a unit offset can split an astral character and persist a
  // lone surrogate. Stop at the last whole code point that still fits.
  let units = 0;
  let end = 0;
  for (const ch of joined) {
    if (units + ch.length > maxLength) {
      break;
    }
    units += ch.length;
    end += ch.length;
  }
  return joined.slice(0, end);
}

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function isValidTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

function decodeHtmlEntities(raw: string): string {
  // Full HTML5 named table plus the spec windows-1252 remap for numeric C1
  // references (&#150; -> U+2013), so an entity never persists encoded and a C1
  // reference becomes its printable character instead of a control code point
  // the sanitizer would silently delete.
  return raw.includes('&') ? decodeHTML(raw) : raw;
}

/**
 * CommonMark HTML block types 3–5: processing instructions (`<?` … `?>`),
 * declarations (`<!` + letter … `>`), and CDATA (`<![CDATA[` … `]]>`). The
 * rendered comment never shows their raw text; return the exclusive end of the
 * span (to end of input when unterminated), or null when `start` is not one.
 */
function htmlDeclarationEnd(raw: string, start: number): number | null {
  if (raw.charCodeAt(start + 1) === 63) {
    const close = raw.indexOf('?>', start + 2);
    return close === -1 ? raw.length : close + 2;
  }
  if (/^<!\[cdata\[/i.test(raw.slice(start, start + 9))) {
    const close = raw.indexOf(']]>', start + 9);
    return close === -1 ? raw.length : close + 3;
  }
  if (isAsciiLetter(raw.charCodeAt(start + 2))) {
    const close = raw.indexOf('>', start + 2);
    return close === -1 ? raw.length : close + 1;
  }
  return null;
}

/**
 * Collects only the summaries that are DIRECT children of a collapsed region
 * (nesting depth 0 inside the region). A `<summary>` nested in an inner
 * `<details>` is hidden by the outer collapse and must never become the
 * fallback. `depthMask` is the already-masked region (masked in the caller's
 * context: HTML-block raw keeps backticks literal, so a `<summary>` written
 * between backticks inside an HTML block is a real summary). Summary text comes
 * from the code-span-kept text mask so it survives verbatim; both masks are
 * length-preserving, so positions align. A summary without an explicit
 * `</summary>` implicitly closes at the end of the region, just before the
 * enclosing `</details>`.
 */
interface SummaryFallback {
  text: string;
  /** Whether the summary body came from raw HTML-block context. */
  htmlBlock: boolean;
}

function collectTopLevelSummaries(
  regionInner: string,
  depthMask: string,
  summaryFallbacks: SummaryFallback[],
  contextMask: string,
): void {
  let depth = 0;
  let i = 0;
  const elementStack: string[] = [];
  while (i < depthMask.length) {
    const lt = depthMask.indexOf('<', i);
    if (lt === -1) break;
    if (!isHtmlTagStart(depthMask, lt)) {
      i = lt + 1;
      continue;
    }
    const end = findTagEnd(depthMask, lt);
    if (end === -1) break;
    const tag = depthMask.slice(lt, end + 1);
    const nameMatch = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(tag);
    if (!nameMatch) {
      i = end + 1;
      continue;
    }
    const isClosing = nameMatch[1] === '/';
    const tagName = nameMatch[2]!.toLowerCase();
    if (tagName === 'details') {
      depth = isClosing ? Math.max(0, depth - 1) : depth + 1;
      i = end + 1;
      continue;
    }
    if (depth !== 0) {
      i = end + 1;
      continue;
    }
    if (tagName === 'summary') {
      if (isClosing) {
        i = end + 1;
        continue;
      }
      closeOpenHtmlElement(elementStack, 'p');
      const directChild =
        elementStack.length === 0 ||
        elementStack.every((tag) => TABLE_FOSTER_CONTEXT_TAG_SET.has(tag));
      const closeRe = /<\/summary\s*>/gi;
      closeRe.lastIndex = end + 1;
      const close = closeRe.exec(depthMask);
      if (!directChild) {
        // A wrapped `<summary>` is not the disclosure label; skip its body (and
        // later sibling summaries) so hidden text cannot become an excerpt.
        i = close ? close.index + close[0].length : depthMask.length;
        continue;
      }
      const bodyEnd = close ? close.index : depthMask.length;
      let bodyText = maskNonContent(regionInner.slice(end + 1, bodyEnd), {
        keepCodeSpans: true,
        dropMasked: true,
      });
      if (close) {
        const bodyContext = contextMask.slice(end + 1, bodyEnd);
        // A formatting delimiter opened before `</summary>` and closed after it
        // is markup, not visible summary text (e.g. `Logs **</summary>** still`).
        // In a raw HTML block those characters render literally, so only trim
        // them in Markdown context.
        const trailing = /([*_~]+)$/.exec(bodyText);
        if (trailing && bodyContext.includes('m')) {
          const closeEnd = close.index + close[0].length;
          const after = regionInner.slice(
            closeEnd,
            closeEnd + trailing[1]!.length,
          );
          if (after === trailing[1]) {
            bodyText = bodyText.slice(0, -trailing[1]!.length);
          }
        }
        summaryFallbacks.push({
          text: bodyText,
          htmlBlock: !bodyContext.includes('m'),
        });
        // Only the first direct `<summary>` is the disclosure label; later
        // siblings are hidden detail content.
        return;
      }
      summaryFallbacks.push({
        text: bodyText,
        htmlBlock: !contextMask.slice(end + 1, bodyEnd).includes('m'),
      });
      return;
    }
    if (isClosing) {
      closeOpenHtmlElement(elementStack, tagName);
      i = end + 1;
      continue;
    }
    if (P_CLOSING_START_TAG_SET.has(tagName)) {
      closeOpenHtmlElement(elementStack, 'p');
    }
    if (tagName === 'li') {
      closeOpenHtmlElement(elementStack, 'li');
    }
    if (!VOID_HTML_TAG_SET.has(tagName)) {
      elementStack.push(tagName);
    }
    i = end + 1;
  }
}

const RAW_TEXT_TAGS =
  'script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|template';
const RAW_TEXT_OPEN_RE = new RegExp('^<(' + RAW_TEXT_TAGS + ')\\b', 'i');
// The boolean `open` attribute is an attribute NAME, not a substring: a
// `data-open` (or any `*-open`) attribute leaves the block collapsed, so match
// `open` only where an attribute name starts (after whitespace) and ends at a
// name boundary. Quoted values are already blanked by maskNonContent.
const DETAILS_OPEN_ATTR_RE = /\sopen(?=[\s=/>]|$)/i;

function blankSpan(span: string): string {
  return ' '.repeat(span.length);
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isHtmlTagStart(raw: string, index: number): boolean {
  const next = raw.charCodeAt(index + 1);
  if (isAsciiLetter(next)) return true;
  return next === 47 && isAsciiLetter(raw.charCodeAt(index + 2));
}

function findTagEnd(raw: string, start: number): number {
  let quote = '';
  for (let i = start + 1; i < raw.length; i += 1) {
    const char = raw[i]!;
    if (quote !== '') {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '>') return i;
  }
  return -1;
}

function findFenceClose(
  raw: string,
  from: number,
  fenceChar: string,
  minRun: number,
): number {
  let newline = raw.indexOf('\n', from);
  while (newline !== -1) {
    const start = newline + 1;
    // CommonMark: the closing fence may be indented 0-3 spaces.
    let indent = 0;
    while (
      start + indent < raw.length &&
      raw[start + indent] === ' ' &&
      indent < 3
    ) {
      indent += 1;
    }
    const fenceStart = start + indent;
    let run = 0;
    while (
      fenceStart + run < raw.length &&
      raw[fenceStart + run] === fenceChar
    ) {
      run += 1;
    }
    if (run >= minRun) {
      const eol = raw.indexOf('\n', fenceStart + run);
      const tail = raw.slice(fenceStart + run, eol === -1 ? raw.length : eol);
      if (/^\s*$/.test(tail)) return eol === -1 ? raw.length : eol + 1;
    }
    newline = raw.indexOf('\n', start);
  }
  return -1;
}

// CommonMark HTML block type 6 tag names (block tags that start an HTML block
// whose lines are literal until the next blank line).
const HTML_BLOCK_TYPE6_TAGS = new Set(
  'address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p param search section summary table tbody td tfoot th thead title tr track ul'.split(
    ' ',
  ),
);

function fenceOpenOf(line: string): { char: string; run: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  const run = match[1]!;
  if (run[0] === '`' && line.slice(match[0].length).includes('`')) return null;
  return { char: run[0]!, run: run.length };
}

function isFenceCloseLine(
  line: string,
  fence: { char: string; run: number },
): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(line);
  return Boolean(
    match && match[1]![0] === fence.char && match[1]!.length >= fence.run,
  );
}

function nonParagraphBlockLine(line: string): boolean {
  return /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|[-+*][ \t]|\d{1,9}[.)][ \t]|(?:[-*_][ \t\r]*){3,}$|(?:=+|-+)[ \t\r]*$)/.test(
    line,
  );
}

/**
 * Finds the closing run of a Markdown code-span delimiter (` or ~) within the
 * same inline block. A code span cannot cross a blank line, an HTML-block line,
 * or a line that starts a new block (heading, list, quote, fence, divider), so
 * an unmatched delimiter never pairs with one in a later block.
 */
function findCodeSpanClose(
  raw: string,
  from: number,
  span: string,
  markdownContext?: Uint8Array,
): number {
  const delimiter = span[0]!;
  const runLength = span.length;
  let i = from;
  while (i < raw.length) {
    const newline = raw.indexOf('\n', i);
    const lineEnd = newline === -1 ? raw.length : newline;
    while (i < lineEnd) {
      if (raw[i] === delimiter) {
        let run = 0;
        while (i + run < raw.length && raw[i + run] === delimiter) run += 1;
        if (run === runLength) return i;
        i += run;
        continue;
      }
      if (markdownContext !== undefined && markdownContext[i] !== 1) {
        return -1;
      }
      i += 1;
    }
    if (newline === -1) return -1;
    const nextStart = lineEnd + 1;
    if (nextStart >= raw.length) return -1;
    if (markdownContext !== undefined && markdownContext[nextStart] !== 1) {
      return -1;
    }
    const nextNewline = raw.indexOf('\n', nextStart);
    const nextLine = raw.slice(
      nextStart,
      nextNewline === -1 ? raw.length : nextNewline,
    );
    if (
      /^[ \t\r]*$/.test(nextLine) ||
      fenceOpenOf(nextLine) !== null ||
      nonParagraphBlockLine(nextLine)
    ) {
      return -1;
    }
    i = nextStart;
  }
  return -1;
}

function htmlBlockStartOf(
  line: string,
  paragraphOpen: boolean,
): { untilBlank: boolean; re?: RegExp } | null {
  const prefix = /^ {0,3}/.exec(line)![0];
  const body = line.slice(prefix.length);
  if (!body.startsWith('<')) return null;
  const type1 = /^<(script|pre|style|textarea)(?=[\s>]|$)/i.exec(body);
  if (type1) {
    return {
      untilBlank: false,
      re: new RegExp('</' + type1[1]!.toLowerCase() + '>', 'i'),
    };
  }
  if (body.startsWith('<!--')) return { untilBlank: false, re: /-->/ };
  if (body.startsWith('<?')) return { untilBlank: false, re: /\?>/ };
  if (/^<![A-Za-z]/.test(body)) return { untilBlank: false, re: />/ };
  if (/^<!\[cdata\[/i.test(body)) return { untilBlank: false, re: /\]\]>/ };
  const type6 = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?=[\s>/]|$)/.exec(body);
  if (type6 && HTML_BLOCK_TYPE6_TAGS.has(type6[1]!.toLowerCase())) {
    return { untilBlank: true };
  }
  if (!paragraphOpen) {
    const type7 =
      /^(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^ "'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)[ \t\r]*$/.test(
        body,
      );
    if (type7) return { untilBlank: true };
  }
  return null;
}

/**
 * Per-character flag of CommonMark Markdown context (1) versus HTML-block raw
 * context (0). Markdown code spans and fences are only parsed outside HTML
 * blocks; a line that starts an HTML block (CommonMark types 1-7) stays raw
 * until its end condition (blank line for types 6/7), and fenced code blocks
 * only start in Markdown context, so a `<details>` line inside a fence does not
 * open an HTML block.
 */
function computeMarkdownContext(raw: string): Uint8Array {
  const context = new Uint8Array(raw.length);
  let htmlEnd: null | { untilBlank: boolean; re?: RegExp } = null;
  let fence: null | { char: string; run: number } = null;
  let paragraphOpen = false;
  let lineStart = 0;
  while (lineStart < raw.length) {
    const newline = raw.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? raw.length : newline;
    const line = raw.slice(lineStart, lineEnd);
    const blank = /^[ \t\r]*$/.test(line);
    let markdownLine = false;
    if (htmlEnd) {
      if (htmlEnd.untilBlank) {
        if (blank) {
          htmlEnd = null;
          markdownLine = true;
        }
      } else if (htmlEnd.re!.test(line)) {
        htmlEnd = null;
      }
    } else if (fence) {
      if (isFenceCloseLine(line, fence)) {
        fence = null;
      } else {
        markdownLine = true;
      }
    } else {
      const start = htmlBlockStartOf(line, paragraphOpen);
      if (start) {
        if (start.untilBlank) {
          htmlEnd = start;
        } else if (!start.re!.test(line)) {
          htmlEnd = start;
        }
      } else {
        markdownLine = true;
        const open = fenceOpenOf(line);
        if (open) fence = open;
      }
    }
    if (markdownLine) context.fill(1, lineStart, lineEnd);
    if (blank || !markdownLine) {
      paragraphOpen = false;
    } else if (fence || nonParagraphBlockLine(line) || fenceOpenOf(line)) {
      paragraphOpen = false;
    } else {
      paragraphOpen = true;
    }
    lineStart = lineEnd + 1;
  }
  return context;
}

/**
 * Length-preserving mask of everything a rendered comment does not show as
 * ordinary text: HTML comments, raw-text element bodies (script/style/textarea/
 * template/…), and quoted attribute values; Markdown code spans and fenced
 * code are masked only where Markdown context applies (never inside an HTML
 * block, where CommonMark parses backticks/tildes literally). Blanking (not
 * deleting) keeps offsets aligned with the source so the details depth scans
 * can run over the mask while text extraction still reads the original. An
 * unclosed fence or raw-text element swallows the remainder, exactly as the
 * CommonMark / HTML parsers do, so a literal `</details>` inside one can never
 * be mistaken for a closer.
 */
interface MaskNonContentOptions {
  /** Summary text keeps code spans verbatim; legacy summary-text mask mode. */
  keepCodeSpans?: boolean;
  /** HTML-block raw: never parse Markdown code spans or fences. */
  htmlOnly?: boolean;
  /** Per-character Markdown-context flags (1) from computeMarkdownContext. */
  markdownContext?: Uint8Array;
  /**
   * Text extraction mode: delete masked spans instead of blanking them with
   * spaces, matching the renderer (removed comments/raw-text elements leave no
   * gap). Only valid when offsets are not reused afterwards.
   */
  dropMasked?: boolean;
}

function maskNonContent(
  raw: string,
  options: MaskNonContentOptions = {},
): string {
  const {
    keepCodeSpans = false,
    htmlOnly = false,
    markdownContext,
    dropMasked = false,
  } = options;
  const maskSpan = (span: string): string =>
    dropMasked ? '\u0000' : blankSpan(span);
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const lead = raw[i]!;
    if (keepCodeSpans && (lead === '`' || lead === '~')) {
      // Summary text keeps code spans verbatim, including any comment-like or
      // tag-like characters inside them.
      let run = 0;
      while (i + run < raw.length && raw[i + run] === lead) run += 1;
      const span = raw.slice(i, i + run);
      const close = findCodeSpanClose(raw, i + run, span);
      if (close !== -1) {
        out += raw.slice(i, close + run);
        i = close + run;
      } else {
        out += span;
        i += run;
      }
      continue;
    }
    if (raw.startsWith('<!--', i)) {
      const close = raw.indexOf('-->', i + 4);
      const end = close === -1 ? raw.length : close + 3;
      out += maskSpan(raw.slice(i, end));
      i = end;
      continue;
    }
    const rawText = RAW_TEXT_OPEN_RE.exec(raw.slice(i, i + 64));
    if (rawText) {
      const closeRe = new RegExp('</' + rawText[1] + '\\s*>', 'gi');
      closeRe.lastIndex = i;
      const match = closeRe.exec(raw);
      const end = match ? match.index + match[0].length : raw.length;
      out += maskSpan(raw.slice(i, end));
      i = end;
      continue;
    }
    const char = raw[i]!;
    const codeMasking =
      !htmlOnly &&
      !keepCodeSpans &&
      (markdownContext === undefined || markdownContext[i] === 1);
    if (codeMasking && (char === '`' || char === '~')) {
      let run = 0;
      while (i + run < raw.length && raw[i + run] === char) run += 1;
      const span = raw.slice(i, i + run);
      // CommonMark allows a fence indented 0-3 spaces. Look back at most 4
      // chars so a long single-line code-span run stays O(1) per delimiter.
      let k = i;
      while (k > 0 && raw[k - 1] === ' ' && i - k < 4) k -= 1;
      const atLineStart = i - k <= 3 && (k === 0 || raw[k - 1] === '\n');
      if (run >= 3 && atLineStart) {
        const close = findFenceClose(raw, i + run, char, run);
        const end = close === -1 ? raw.length : close;
        out += maskSpan(raw.slice(i, end));
        i = end;
        continue;
      }
      if (char === '~') {
        // Tildes delimit fences (above) or strikethrough, never code spans, so
        // a `</details>` between two `~~` runs stays a real closer.
        out += span;
        i += run;
        continue;
      }
      const close = findCodeSpanClose(raw, i + run, span, markdownContext);
      if (close !== -1) {
        out += maskSpan(raw.slice(i, close + run));
        i = close + run;
        continue;
      }
      out += span;
      i += run;
      continue;
    }
    if (
      char === '<' &&
      (raw.charCodeAt(i + 1) === 63 || raw.charCodeAt(i + 1) === 33) &&
      (htmlOnly || markdownContext === undefined || markdownContext[i] === 0)
    ) {
      const declarationEnd = htmlDeclarationEnd(raw, i);
      if (declarationEnd !== null) {
        out += maskSpan(raw.slice(i, declarationEnd));
        i = declarationEnd;
        continue;
      }
    }
    if (char === '<' && isHtmlTagStart(raw, i)) {
      const end = findTagEnd(raw, i);
      if (end === -1) {
        out += maskSpan(raw.slice(i));
        break;
      }
      out += raw.slice(i, end + 1).replace(/"[^"]*"|'[^']*'/g, blankSpan);
      i = end + 1;
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

/**
 * Length-preserving copy of a mask with `<summary>…</summary>` bodies blanked
 * (the tags stay). Nested `<summary>` tags are paired by depth so an inner
 * closer cannot end the outer summary early; when an enclosing `<details>`
 * closes with no `</summary>`, the summary is implicitly closed just before
 * that `</details>` (as the HTML parser does). Tags written inside summary
 * text must not drive the details depth scan.
 */
function maskSummaryBodies(masked: string): string {
  let out = '';
  let i = 0;
  while (i < masked.length) {
    const lt = masked.indexOf('<', i);
    if (lt === -1) {
      out += masked.slice(i);
      break;
    }
    out += masked.slice(i, lt);
    if (
      (masked.charCodeAt(lt + 1) | 32) !== 115 ||
      !/^<summary\b/i.test(masked.slice(lt, lt + 9))
    ) {
      out += '<';
      i = lt + 1;
      continue;
    }
    const openEnd = findTagEnd(masked, lt);
    if (openEnd === -1) {
      out += masked.slice(lt);
      break;
    }
    out += masked.slice(lt, openEnd + 1);
    let nestedSummaries = 0;
    let nestedDetails = 0;
    let cursor = openEnd + 1;
    let bodyEnd = masked.length;
    let resumeAt = masked.length;
    let implicitEnd = -1;
    let pastImplicit = false;
    let resolved = false;
    while (cursor < masked.length) {
      const nextLt = masked.indexOf('<', cursor);
      if (nextLt === -1) break;
      if (
        pastImplicit &&
        /[\r]?\n[ \t]*\r?\n/.test(masked.slice(cursor, nextLt))
      ) {
        bodyEnd = implicitEnd;
        resumeAt = implicitEnd;
        resolved = true;
        break;
      }
      if (!isHtmlTagStart(masked, nextLt)) {
        cursor = nextLt + 1;
        continue;
      }
      const nextEnd = findTagEnd(masked, nextLt);
      if (nextEnd === -1) break;
      const tag = masked.slice(nextLt, nextEnd + 1);
      if (/^<summary\b/i.test(tag)) {
        if (pastImplicit) {
          bodyEnd = implicitEnd;
          resumeAt = implicitEnd;
          resolved = true;
          break;
        }
        nestedSummaries += 1;
        cursor = nextEnd + 1;
        continue;
      }
      if (/^<\/summary\s*>/i.test(tag)) {
        if (nestedSummaries > 0) {
          nestedSummaries -= 1;
          cursor = nextEnd + 1;
          continue;
        }
        bodyEnd = nextLt;
        resumeAt = nextEnd + 1;
        resolved = true;
        break;
      }
      if (/^<details\b/i.test(tag)) {
        if (pastImplicit) {
          bodyEnd = implicitEnd;
          resumeAt = implicitEnd;
          resolved = true;
          break;
        }
        nestedDetails += 1;
        cursor = nextEnd + 1;
        continue;
      }
      if (/^<\/details\s*>/i.test(tag)) {
        if (nestedDetails > 0) {
          nestedDetails -= 1;
          cursor = nextEnd + 1;
          continue;
        }
        if (pastImplicit) {
          bodyEnd = implicitEnd;
          resumeAt = implicitEnd;
          resolved = true;
          break;
        }
        implicitEnd = nextLt;
        pastImplicit = true;
        cursor = nextEnd + 1;
        continue;
      }
      cursor = nextEnd + 1;
    }
    if (!resolved && implicitEnd !== -1) {
      bodyEnd = implicitEnd;
      resumeAt = implicitEnd;
    }
    out += blankSpan(masked.slice(openEnd + 1, bodyEnd));
    if (resumeAt > bodyEnd) {
      // Explicit `</summary>`: keep the closing tag and continue after it.
      out += masked.slice(bodyEnd, resumeAt);
    }
    i = resumeAt;
  }
  return out;
}

function findDetailsBlockEnd(masked: string, start: number): number {
  // Every open (expanded or collapsed) must be balanced by its closer so a
  // nested closer cannot end the enclosing block early. The quote-aware tag-end
  // scan has no fixed slice, so an opener with arbitrarily long attributes is
  // still counted (a 256-char window used to drop it and end the block early).
  // Only real tag starts invoke the tag-end scan; `<`-dense text skips each
  // non-tag character in O(1), and a tag-end scan that reaches the end
  // terminates the whole search because no later tag can close either.
  let depth = 0;
  let i = start;
  while (i < masked.length) {
    const lt = masked.indexOf('<', i);
    if (lt === -1) break;
    if (!isHtmlTagStart(masked, lt)) {
      i = lt + 1;
      continue;
    }
    const end = findTagEnd(masked, lt);
    if (end === -1) return masked.length;
    const tag = masked.slice(lt, end + 1);
    if (/^<details\b/i.test(tag)) {
      depth += 1;
    } else if (/^<\/details\s*>/i.test(tag)) {
      depth -= 1;
      if (depth <= 0) return end + 1;
    }
    i = end + 1;
  }
  return masked.length;
}

/**
 * Returns the raw HTML of a fragment with every collapsed `<details>` region
 * (and all details tags) removed, so visible text sharing one HTML block token
 * with a collapsed block is kept instead of discarded. Expanded regions stay
 * visible. The full open-tag stack (`state.detailsStack`, expanded flags) and
 * the open region's inner raw (`state.regionInner`) persist across tokens, so a
 * nested expanded opener split off by a blank line keeps its flag and a summary
 * split from its closer is still collected (depth-gated to direct children).
 * Block boundaries come from the block-level tag stripping downstream, so an
 * inline region removed inside prose keeps that prose intact. Linear: one
 * masked pass plus disjoint region slices.
 */
function removeCollapsedDetails(
  raw: string,
  state: DetailsScanState,
  summaryFallbacks: SummaryFallback[],
): string {
  const masked = maskSummaryBodies(maskNonContent(raw, { htmlOnly: true }));
  const stack = state.detailsStack;
  let collapsedDepth = 0;
  for (const expanded of stack) if (!expanded) collapsedDepth += 1;
  let regionActive = collapsedDepth > 0;
  let visible = '';
  let last = 0;
  DETAILS_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DETAILS_TAG_RE.exec(masked)) !== null) {
    const tagStart = match.index;
    const tagEnd = tagStart + match[0].length;
    const tagRaw = raw.slice(tagStart, tagEnd);
    const tagMask = masked.slice(tagStart, tagEnd);
    const seg = raw.slice(last, tagStart);
    const segMask = masked.slice(last, tagStart);
    if (collapsedDepth === 0) visible += seg;
    if (regionActive) {
      state.regionInner.push(seg);
      state.regionMaskInner.push(segMask);
      state.regionContextInner.push('h'.repeat(seg.length));
    }
    const depthBefore = collapsedDepth;
    if (match[1] === '/') {
      const popped = stack.pop();
      const wasExpanded = popped === true;
      if (popped === false) collapsedDepth = Math.max(0, collapsedDepth - 1);
      if (depthBefore === 1 && collapsedDepth === 0) {
        collectTopLevelSummaries(
          state.regionInner.join(''),
          state.regionMaskInner.join(''),
          summaryFallbacks,
          state.regionContextInner.join(''),
        );
        state.regionInner.length = 0;
        state.regionMaskInner.length = 0;
        state.regionContextInner.length = 0;
        regionActive = false;
      } else if (regionActive) {
        state.regionInner.push(tagRaw);
        state.regionMaskInner.push(tagMask);
        state.regionContextInner.push('h'.repeat(tagRaw.length));
      } else if (wasExpanded) {
        // The renderer lays an expanded `<details>` out as a block; keep its
        // closing tag as a line boundary so surrounding text does not splice.
        visible += '<br>';
      }
    } else {
      const expanded = DETAILS_OPEN_ATTR_RE.test(match[0]);
      stack.push(expanded);
      if (!expanded) {
        collapsedDepth += 1;
        if (depthBefore === 0) regionActive = true;
        else if (regionActive) {
          state.regionInner.push(tagRaw);
          state.regionMaskInner.push(tagMask);
          state.regionContextInner.push('h'.repeat(tagRaw.length));
        }
      } else if (regionActive) {
        state.regionInner.push(tagRaw);
        state.regionMaskInner.push(tagMask);
        state.regionContextInner.push('h'.repeat(tagRaw.length));
      } else {
        visible += '<br>';
      }
    }
    last = tagEnd;
  }
  const tail = raw.slice(last);
  if (collapsedDepth === 0) visible += tail;
  if (regionActive) {
    state.regionInner.push(tail);
    state.regionMaskInner.push(masked.slice(last));
    state.regionContextInner.push('h'.repeat(tail.length));
  }
  return visible;
}

/**
 * Advances past leading HTML comments, divider-only lines and leading collapsed
 * `<details>` blocks in linear time before handing a bounded prefix to the
 * Markdown lexer, so a large collapsed preamble cannot starve the excerpt scan
 * window. Expanded (`<details open>`) blocks stay visible.
 */
function flushOpenCollapsedSummaries(
  state: DetailsScanState,
  summaryFallbacks: SummaryFallback[],
): void {
  if (!state.detailsStack.includes(false) || state.regionInner.length === 0) {
    return;
  }
  collectTopLevelSummaries(
    state.regionInner.join(''),
    state.regionMaskInner.join(''),
    summaryFallbacks,
    state.regionContextInner.join(''),
  );
  state.regionInner.length = 0;
  state.regionMaskInner.length = 0;
  state.regionContextInner.length = 0;
}

function leadingHtmlBlockEnd(
  rawBody: string,
  cursor: number,
  lineEnd: number,
): number | null {
  const start = htmlBlockStartOf(rawBody.slice(cursor, lineEnd), false);
  if (!start) return null;
  if (start.untilBlank) {
    let nextStart = lineEnd + 1;
    while (nextStart <= rawBody.length) {
      const nextNewline = rawBody.indexOf('\n', nextStart);
      const end = nextNewline === -1 ? rawBody.length : nextNewline;
      if (
        nextStart < rawBody.length &&
        /^[ \t\r]*$/.test(rawBody.slice(nextStart, end))
      ) {
        return nextStart;
      }
      if (nextNewline === -1) break;
      nextStart = nextNewline + 1;
    }
    return rawBody.length;
  }
  const endRe = start.re!;
  let lineStart = cursor;
  while (lineStart < rawBody.length) {
    const nl = rawBody.indexOf('\n', lineStart);
    const end = nl === -1 ? rawBody.length : nl;
    if (endRe.test(rawBody.slice(lineStart, end))) {
      return nl === -1 ? rawBody.length : nl;
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return rawBody.length;
}

function extractHtmlContinuationLine(raw: string): string | undefined {
  const visible = stripCollapsedDetailsInFragment(raw);
  const masked = maskNonContent(visible, { htmlOnly: true, dropMasked: true });
  let out = '';
  let last = 0;
  let preDepth = 0;
  const stack: string[] = [];
  const stackPositions = new Map<string, number[]>();
  const pushTag = (name: string): void => {
    const positions = stackPositions.get(name);
    if (positions) positions.push(stack.length);
    else stackPositions.set(name, [stack.length]);
    stack.push(name);
  };
  const popToTag = (name: string): boolean => {
    const positions = stackPositions.get(name);
    if (!positions || positions.length === 0) return false;
    const target = positions[positions.length - 1]!;
    while (stack.length > target) {
      const removedIndex = stack.length - 1;
      const removed = stack.pop()!;
      const removedPositions = stackPositions.get(removed);
      if (
        removedPositions &&
        removedPositions.length > 0 &&
        removedPositions[removedPositions.length - 1] === removedIndex
      ) {
        removedPositions.pop();
      }
    }
    return true;
  };
  const fold = (text: string): string => {
    const decoded = decodeHtmlEntities(text);
    if (preDepth > 0) return decoded;
    return decoded.replace(/[ \t\r]*\r?\n[ \t]*/g, ' ').replace(/\r/g, ' ');
  };
  HTML_TAG_SCAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_TAG_SCAN_RE.exec(masked)) !== null) {
    out += fold(masked.slice(last, match.index));
    const tag = match[0];
    const nameMatch = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(tag);
    if (nameMatch) {
      const isClosing = nameMatch[1] === '/';
      const name = nameMatch[2]!.toLowerCase();
      if (name === 'br') {
        out += '\n';
      } else if (isClosing) {
        if (popToTag(name) && BLOCK_HTML_TAG_SET.has(name)) {
          out += '\n';
        }
      } else {
        if (P_CLOSING_START_TAG_SET.has(name)) {
          popToTag('p');
        }
        if (name === 'li') popToTag('li');
        if (!VOID_HTML_TAG_SET.has(name)) pushTag(name);
        if (BLOCK_HTML_TAG_SET.has(name)) out += '\n';
      }
      if (name === 'pre' || name === 'listing' || name === 'plaintext') {
        if (isClosing) preDepth = Math.max(0, preDepth - 1);
        else preDepth += 1;
      }
    }
    last = match.index + tag.length;
  }
  out += fold(masked.slice(last));
  return finalizeCandidateLine(out);
}

function skipLeadingCommentsAndDetails(
  rawBody: string,
  summaryFallbacks: SummaryFallback[],
): { remaining: string; continuationLine?: string } {
  // Mask lazily with CommonMark block context: backticks/tildes inside an
  // HTML block are literal, while real Markdown code fences stay masked.
  let masked: { mask: string; context: string } | null = null;
  const getMasked = (): { mask: string; context: string } =>
    (masked ??= (() => {
      const markdownContext = computeMarkdownContext(rawBody);
      const context = Array.from(markdownContext, (flag) =>
        flag === 1 ? 'm' : 'h',
      ).join('');
      return {
        mask: maskSummaryBodies(maskNonContent(rawBody, { markdownContext })),
        context,
      };
    })());
  const takeHtmlContinuation = (
    cursor: number,
  ): { next: number; line?: string } => {
    let nextNonWhitespace = cursor;
    while (
      nextNonWhitespace < rawBody.length &&
      /\s/.test(rawBody[nextNonWhitespace]!)
    ) {
      nextNonWhitespace += 1;
    }
    if (nextNonWhitespace >= rawBody.length) {
      return { next: rawBody.length };
    }
    const { context } = getMasked();
    if (context[nextNonWhitespace] !== 'h') {
      return { next: cursor };
    }
    const firstNewline = rawBody.indexOf('\n', cursor);
    let lineStart = firstNewline === -1 ? rawBody.length : firstNewline + 1;
    let blockEnd = rawBody.length;
    while (lineStart < rawBody.length) {
      const newline = rawBody.indexOf('\n', lineStart);
      const lineEnd = newline === -1 ? rawBody.length : newline;
      if (/^[ \t\r]*$/.test(rawBody.slice(lineStart, lineEnd))) {
        blockEnd = lineStart;
        break;
      }
      if (newline === -1) break;
      lineStart = lineEnd + 1;
    }
    const line = extractHtmlContinuationLine(rawBody.slice(cursor, blockEnd));
    if (line !== undefined) {
      return { next: rawBody.length, line };
    }
    return { next: blockEnd };
  };
  let cursor = 0;
  while (cursor < rawBody.length) {
    while (cursor < rawBody.length && /\s/.test(rawBody[cursor]!)) {
      cursor += 1;
    }
    if (rawBody.startsWith('<!--', cursor)) {
      const end = rawBody.indexOf('-->', cursor + 4);
      if (end === -1) return { remaining: '' };
      cursor = end + 3;
      continue;
    }
    const newline = rawBody.indexOf('\n', cursor);
    const lineEnd = newline === -1 ? rawBody.length : newline;
    const line = rawBody.slice(cursor, lineEnd).trim();
    if (
      line.length > 0 &&
      DIVIDER_LINE_RE.test(line) &&
      !FENCE_LINE_RE.test(line)
    ) {
      cursor = newline === -1 ? rawBody.length : newline + 1;
      continue;
    }
    if (!/^<details\b/i.test(rawBody.slice(cursor, cursor + 16))) {
      const blockEnd = leadingHtmlBlockEnd(rawBody, cursor, lineEnd);
      if (blockEnd === null) break;
      const blockSummaries: SummaryFallback[] = [];
      const blockState: DetailsScanState = {
        detailsStack: [],
        regionInner: [],
        regionMaskInner: [],
        regionContextInner: [],
      };
      const visibleRaw = removeCollapsedDetails(
        rawBody.slice(cursor, blockEnd),
        blockState,
        blockSummaries,
      );
      if (blockState.detailsStack.includes(false)) {
        if (blockEnd < rawBody.length) break;
        flushOpenCollapsedSummaries(blockState, blockSummaries);
      }
      if (cleanHtmlToText(visibleRaw).trim().length === 0) {
        summaryFallbacks.push(...blockSummaries);
        cursor = blockEnd;
        continue;
      }
      break;
    }
    const { mask, context } = getMasked();
    const open = /^<details\b[^>]*>/i.exec(mask.slice(cursor, cursor + 256));
    if (open && !DETAILS_OPEN_ATTR_RE.test(open[0])) {
      const blockEnd = findDetailsBlockEnd(mask, cursor);
      const openerEnd = cursor + open[0].length;
      const closerRel = mask.slice(cursor, blockEnd).lastIndexOf('</details');
      const closerStart = closerRel === -1 ? -1 : cursor + closerRel;
      // If the closer sits inside Markdown context (e.g. a link label such as
      // `[</details>](https://x)`), splitting the raw source at that offset
      // would cut through Markdown syntax; let the token walker handle it.
      if (closerStart !== -1 && context[closerStart] === 'm') {
        break;
      }
      const innerEnd = closerRel === -1 ? blockEnd : cursor + closerRel;
      const innerBound = Math.min(innerEnd, openerEnd + MAX_EXCERPT_SCAN_CHARS);
      collectTopLevelSummaries(
        rawBody.slice(openerEnd, innerBound),
        mask.slice(openerEnd, innerBound),
        summaryFallbacks,
        context.slice(openerEnd, innerBound),
      );
      cursor = blockEnd;
      const continuation = takeHtmlContinuation(cursor);
      if (continuation.line !== undefined) {
        return { remaining: '', continuationLine: continuation.line };
      }
      cursor = continuation.next;
      continue;
    }
    break;
  }
  return { remaining: rawBody.slice(cursor) };
}

function sliceSafePrefix(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  const lastCode = raw.charCodeAt(maxChars - 1);
  // Avoid splitting a UTF-16 surrogate pair at the slice boundary.
  const end =
    lastCode >= 0xd800 && lastCode <= 0xdbff ? maxChars - 1 : maxChars;
  return raw.slice(0, end);
}

function finalizeCandidateLine(raw: string): string | undefined {
  for (const rawLine of raw.split(/\r?\n/)) {
    // &nbsp; decodes to U+00A0; fold it into plain space for the single-line preview.
    const collapsed = rawLine.replace(/[ \t\u00A0]+/g, ' ').trim();
    if (collapsed.length === 0 || DIVIDER_LINE_RE.test(collapsed)) {
      continue;
    }
    const sanitized = sanitizeBoundedText(
      collapsed,
      SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH,
    )
      .trim()
      .replace(/[ \t\u00A0]+/g, ' ')
      .trim();
    if (sanitized.length > 0 && !DIVIDER_LINE_RE.test(sanitized)) {
      return sanitized;
    }
  }
  return undefined;
}

interface DetailsScanState {
  /** Expanded flags of every open `<details>`, persisted across tokens. */
  detailsStack: boolean[];
  /** Inner raw of the open top-level collapsed region, accumulated across tokens. */
  regionInner: string[];
  /** Masked counterpart of regionInner (context-aware, length-aligned). */
  regionMaskInner: string[];
  /** Per-character source context ('h' HTML-block raw, 'm' Markdown). */
  regionContextInner: string[];
}

interface InlineDetailsContext {
  state: DetailsScanState;
  summaryFallbacks: SummaryFallback[];
  whitespacePreserveDepth?: number;
  openBlockTags?: string[];
}

function hasBrLineBreak(raw: string): boolean {
  const result = BR_TAG_RE.test(
    maskNonContent(raw, { htmlOnly: true, dropMasked: true }),
  );
  BR_TAG_RE.lastIndex = 0;
  return result;
}

function shouldBreakInlineBlockTag(
  raw: string,
  openBlockTags: string[],
): boolean {
  const masked = maskNonContent(raw, { htmlOnly: true, dropMasked: true });
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/g;
  let shouldBreak = false;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(masked)) !== null) {
    const tag = match[0];
    const name = match[1]!.toLowerCase();
    const isClosing = tag.startsWith('</');
    if (name === 'details' || name === 'summary') continue;
    if (name === 'br') {
      shouldBreak = true;
      continue;
    }
    if (!BLOCK_HTML_TAG_SET.has(name)) continue;
    if (isClosing) {
      if (name === 'p') {
        shouldBreak = true;
        const pIndex = openBlockTags.lastIndexOf('p');
        if (pIndex !== -1) openBlockTags.length = pIndex;
        continue;
      }
      const index = openBlockTags.lastIndexOf(name);
      if (index !== -1) {
        openBlockTags.length = index;
        shouldBreak = true;
      }
      continue;
    }
    if (P_CLOSING_START_TAG_SET.has(name)) {
      const pIndex = openBlockTags.lastIndexOf('p');
      if (pIndex !== -1) openBlockTags.length = pIndex;
    }
    if (!VOID_HTML_TAG_SET.has(name)) openBlockTags.push(name);
    shouldBreak = true;
  }
  return shouldBreak;
}

function adjustWhitespacePreserveDepth(
  raw: string,
  context: InlineDetailsContext | undefined,
  local: { depth: number },
): void {
  const tagRe = /<\/?(pre|listing|plaintext)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  let next = context?.whitespacePreserveDepth ?? local.depth;
  while ((match = tagRe.exec(raw)) !== null) {
    next = match[0].startsWith('</') ? Math.max(0, next - 1) : next + 1;
  }
  if (context) context.whitespacePreserveDepth = next;
  else local.depth = next;
}

function pushCollapsedMarkdown(state: DetailsScanState, raw: string): void {
  if (raw.length === 0) return;
  state.regionInner.push(raw);
  state.regionMaskInner.push(maskNonContent(raw));
  state.regionContextInner.push('m'.repeat(raw.length));
}

function stripCollapsedDetailsInFragment(raw: string): string {
  const masked = maskNonContent(raw, { htmlOnly: true });
  let out = '';
  let last = 0;
  let collapsedDepth = 0;
  const stack: boolean[] = [];
  DETAILS_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DETAILS_TAG_RE.exec(masked)) !== null) {
    const tagStart = match.index;
    const tagEnd = tagStart + match[0].length;
    if (collapsedDepth === 0) out += raw.slice(last, tagStart);
    if (match[1] === '/') {
      const popped = stack.pop();
      if (popped === false) {
        collapsedDepth = Math.max(0, collapsedDepth - 1);
      } else if (popped === true && collapsedDepth === 0) {
        out += '<br>';
      }
    } else {
      const expanded = DETAILS_OPEN_ATTR_RE.test(match[0]);
      stack.push(expanded);
      if (!expanded) {
        collapsedDepth += 1;
      } else if (collapsedDepth === 0) {
        out += '<br>';
      }
    }
    last = tagEnd;
  }
  if (collapsedDepth === 0) out += raw.slice(last);
  return out;
}

function cleanHtmlToText(raw: string): string {
  const masked = maskNonContent(stripCollapsedDetailsInFragment(raw), {
    htmlOnly: true,
    dropMasked: true,
  });
  let out = '';
  let last = 0;
  let summaryDepth = 0;
  let preDepth = 0;
  const fold = (text: string): string => {
    const decoded = decodeHtmlEntities(text);
    if (preDepth > 0) return decoded;
    return decoded.replace(/[ \t\r]*\r?\n[ \t]*/g, ' ').replace(/\r/g, ' ');
  };
  HTML_TAG_SCAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_TAG_SCAN_RE.exec(masked)) !== null) {
    out += fold(masked.slice(last, match.index));
    const tag = match[0];
    const nameMatch = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(tag);
    if (nameMatch) {
      const isCloser = nameMatch[1] === '/';
      const name = nameMatch[2]!.toLowerCase();
      if (name === 'br') {
        out += '\n';
      } else if (BLOCK_HTML_TAG_SET.has(name)) {
        if (name === 'summary') {
          if (isCloser) {
            if (summaryDepth > 0) {
              summaryDepth -= 1;
              out += '\n';
            }
          } else {
            summaryDepth += 1;
            out += '\n';
          }
        } else {
          out += '\n';
        }
      }
      if (name === 'pre' || name === 'listing' || name === 'plaintext') {
        if (isCloser) preDepth = Math.max(0, preDepth - 1);
        else preDepth += 1;
      }
    }
    last = match.index + tag.length;
  }
  out += fold(masked.slice(last));
  return out;
}

function extractHtmlBlockSummaryLine(raw: string): string | undefined {
  const masked = maskSummaryBodies(maskNonContent(raw, { htmlOnly: true }));
  let out = '';
  let last = 0;
  DETAILS_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DETAILS_TAG_RE.exec(masked)) !== null) {
    const tagStart = match.index;
    const openerEnd = tagStart + match[0].length;
    if (match[1] === '/' || DETAILS_OPEN_ATTR_RE.test(match[0])) continue;
    const blockEnd = findDetailsBlockEnd(masked, tagStart);
    out += raw.slice(last, tagStart);
    let nestedLine: string | undefined;
    const closeRel = masked.slice(tagStart, blockEnd).lastIndexOf('</details');
    if (closeRel !== -1) {
      const closeStart = tagStart + closeRel;
      const innerRaw = raw.slice(openerEnd, closeStart);
      const innerMasked = masked.slice(openerEnd, closeStart);
      const nestedSummaries: SummaryFallback[] = [];
      collectTopLevelSummaries(
        innerRaw,
        innerMasked,
        nestedSummaries,
        'h'.repeat(innerRaw.length),
      );
      if (nestedSummaries.length > 0) {
        nestedLine = extractHtmlBlockSummaryLine(nestedSummaries[0]!.text);
      }
    }
    out += '<br>' + (nestedLine ?? '') + '<br>';
    last = blockEnd;
    DETAILS_TAG_RE.lastIndex = blockEnd;
  }
  out += raw.slice(last);
  return finalizeCandidateLine(cleanHtmlToText(out));
}

function extractVisibleBlockToken(
  token: Token,
  summaryFallbacks: SummaryFallback[],
  state: DetailsScanState,
  blockBoundaries: boolean,
  captureCollapsedSummaries: boolean,
): string {
  if (token.type === 'html') {
    const visibleRaw = removeCollapsedDetails(
      (token as Tokens.HTML).raw,
      state,
      summaryFallbacks,
    );
    return visibleRaw.trim().length === 0 ? '' : cleanHtmlToText(visibleRaw);
  }
  if (token.type === 'list') {
    let out = '';
    for (const item of (token as Tokens.List).items) {
      for (const child of item.tokens) {
        out += extractVisibleBlockToken(
          child,
          summaryFallbacks,
          state,
          blockBoundaries,
          captureCollapsedSummaries,
        );
      }
    }
    return out;
  }
  if (token.type === 'blockquote') {
    let out = '';
    for (const child of (token as Tokens.Blockquote).tokens) {
      out += extractVisibleBlockToken(
        child,
        summaryFallbacks,
        state,
        blockBoundaries,
        captureCollapsedSummaries,
      );
    }
    return out;
  }
  if (token.type === 'table') {
    const table = token as Tokens.Table;
    let out = '';
    for (const cell of [...table.header, ...table.rows.flat()]) {
      out +=
        extractInlineTokensText(
          cell.tokens,
          { state, summaryFallbacks },
          blockBoundaries,
          captureCollapsedSummaries,
        ) + '\n';
    }
    return out;
  }
  if (token.type === 'code') return (token as Tokens.Code).text;
  const inlineChildren = (token as { tokens?: Token[] }).tokens;
  if (Array.isArray(inlineChildren) && inlineChildren.length > 0) {
    return extractInlineTokensText(
      inlineChildren,
      { state, summaryFallbacks },
      blockBoundaries,
      captureCollapsedSummaries,
    );
  }
  if (token.type === 'text') {
    return decodeHtmlEntities((token as Tokens.Text).text);
  }
  return '';
}

function consumeCollapsedBlockToken(
  token: Token,
  summaryFallbacks: SummaryFallback[],
  state: DetailsScanState,
  blockBoundaries: boolean,
  captureCollapsedSummaries: boolean,
): string {
  if (token.type === 'html') {
    const visibleRaw = removeCollapsedDetails(
      (token as Tokens.HTML).raw,
      state,
      summaryFallbacks,
    );
    return visibleRaw.trim().length === 0 ? '' : cleanHtmlToText(visibleRaw);
  }
  if (!state.detailsStack.includes(false)) {
    return extractVisibleBlockToken(
      token,
      summaryFallbacks,
      state,
      blockBoundaries,
      captureCollapsedSummaries,
    );
  }
  if (token.type === 'list') {
    let out = '';
    for (const item of (token as Tokens.List).items) {
      if (state.detailsStack.includes(false)) {
        pushCollapsedMarkdown(state, '\n\n');
      }
      for (const child of item.tokens) {
        out += state.detailsStack.includes(false)
          ? consumeCollapsedBlockToken(
              child,
              summaryFallbacks,
              state,
              blockBoundaries,
              captureCollapsedSummaries,
            )
          : extractVisibleBlockToken(
              child,
              summaryFallbacks,
              state,
              blockBoundaries,
              captureCollapsedSummaries,
            );
      }
    }
    return out;
  }
  if (token.type === 'blockquote') {
    let out = '';
    for (const child of (token as Tokens.Blockquote).tokens) {
      out += state.detailsStack.includes(false)
        ? consumeCollapsedBlockToken(
            child,
            summaryFallbacks,
            state,
            blockBoundaries,
            captureCollapsedSummaries,
          )
        : extractVisibleBlockToken(
            child,
            summaryFallbacks,
            state,
            blockBoundaries,
            captureCollapsedSummaries,
          );
    }
    return out;
  }
  const inlineChildren = (token as { tokens?: Token[] }).tokens;
  if (
    token.type !== 'table' &&
    token.type !== 'code' &&
    Array.isArray(inlineChildren) &&
    inlineChildren.length > 0
  ) {
    return extractInlineTokensText(
      inlineChildren,
      { state, summaryFallbacks },
      blockBoundaries,
      captureCollapsedSummaries,
    );
  }
  const raw =
    typeof (token as { raw?: unknown }).raw === 'string'
      ? (token as { raw: string }).raw
      : '';
  if (state.detailsStack.includes(false)) {
    pushCollapsedMarkdown(state, raw);
  }
  return '';
}

function extractInlineTokensText(
  tokens: readonly Token[],
  details?: InlineDetailsContext,
  blockBoundaries = false,
  captureCollapsedSummaries = false,
): string {
  let out = '';
  let rawTextSkip: string | null = null;
  let summaryCaptureDepth = 0;
  let capturedSummary = '';
  const localWhitespace = { depth: 0 };
  const openBlockTags = details ? (details.openBlockTags ??= []) : [];
  for (const token of tokens) {
    if (token.type === 'html') {
      const htmlRaw = (token as Tokens.HTML).raw;
      if (rawTextSkip !== null) {
        if (new RegExp('^</' + rawTextSkip + '\\s*>', 'i').test(htmlRaw)) {
          rawTextSkip = null;
        }
        continue;
      }
      const rawTextOpen = RAW_TEXT_OPEN_RE.exec(htmlRaw);
      if (rawTextOpen) {
        rawTextSkip = rawTextOpen[1]!;
        continue;
      }
      adjustWhitespacePreserveDepth(
        maskNonContent(htmlRaw, { htmlOnly: true, dropMasked: true }),
        details,
        localWhitespace,
      );
    } else if (rawTextSkip !== null) {
      continue;
    }
    if (details) {
      const { state, summaryFallbacks } = details;
      if (token.type === 'html') {
        const htmlRaw = (token as Tokens.HTML).raw;
        const wasCollapsed = state.detailsStack.includes(false);
        const visibleRaw = removeCollapsedDetails(
          htmlRaw,
          state,
          summaryFallbacks,
        );
        const collapsed = state.detailsStack.includes(false);
        if (captureCollapsedSummaries) {
          if (/^<summary\b/i.test(htmlRaw) && collapsed) {
            if (summaryCaptureDepth === 0) capturedSummary = '';
            summaryCaptureDepth += 1;
          } else if (/^<\/summary\s*>/i.test(htmlRaw)) {
            if (summaryCaptureDepth > 0) {
              summaryCaptureDepth -= 1;
              if (summaryCaptureDepth === 0) {
                if (capturedSummary.trim().length > 0) {
                  out += capturedSummary;
                }
                capturedSummary = '';
              }
            }
          } else if (/^<\/details\s*>/i.test(htmlRaw)) {
            if (summaryCaptureDepth > 0) {
              summaryCaptureDepth = 0;
              if (capturedSummary.trim().length > 0) {
                out += capturedSummary;
              }
              capturedSummary = '';
            }
          }
        }
        const lineBreak = hasBrLineBreak(visibleRaw);
        if (
          lineBreak ||
          (!wasCollapsed && collapsed) ||
          (blockBoundaries
            ? BLOCK_HTML_TAG_TEST_RE.test(htmlRaw)
            : shouldBreakInlineBlockTag(htmlRaw, openBlockTags))
        ) {
          out += '\n';
        }
        continue;
      }
      if (
        captureCollapsedSummaries &&
        summaryCaptureDepth > 0 &&
        state.detailsStack.includes(false)
      ) {
        const piece = extractInlineTokensText([token]);
        if (piece.length > 0) capturedSummary += piece;
        continue;
      }
      if (state.detailsStack.includes(false)) {
        const inlineChildren = (token as { tokens?: Token[] }).tokens;
        if (
          (token.type === 'text' ||
            token.type === 'strong' ||
            token.type === 'em' ||
            token.type === 'del' ||
            token.type === 'link' ||
            token.type === 'image') &&
          Array.isArray(inlineChildren) &&
          inlineChildren.length > 0
        ) {
          out += extractInlineTokensText(
            inlineChildren,
            details,
            blockBoundaries,
            captureCollapsedSummaries,
          );
          continue;
        }
        const raw =
          typeof (token as { raw?: unknown }).raw === 'string'
            ? (token as { raw: string }).raw
            : token.type === 'text'
              ? (token as Tokens.Text).text
              : '';
        pushCollapsedMarkdown(state, raw);
        continue;
      }
    }
    switch (token.type) {
      case 'text': {
        const textToken = token as Tokens.Text;
        if (textToken.tokens && textToken.tokens.length > 0) {
          out += extractInlineTokensText(
            textToken.tokens,
            details,
            blockBoundaries,
            captureCollapsedSummaries,
          );
        } else {
          // Markdown soft line breaks render as a space inside a paragraph.
          const text = decodeHtmlEntities(textToken.text);
          const preserveWhitespace =
            (details?.whitespacePreserveDepth ?? localWhitespace.depth) > 0;
          out += preserveWhitespace
            ? text
            : text.replace(/[ \t\r]*\r?\n[ \t]*/g, ' ');
        }
        break;
      }
      case 'escape':
        out += decodeHtmlEntities((token as Tokens.Escape).text);
        break;
      case 'codespan':
        // marked 15 keeps codespan.text unescaped; preserve literal code text.
        out += (token as Tokens.Codespan).text;
        break;
      case 'strong':
      case 'em':
      case 'del':
      case 'link': {
        const container = token as { tokens?: Token[]; text?: string };
        if (container.tokens && container.tokens.length > 0) {
          out += extractInlineTokensText(
            container.tokens,
            details,
            blockBoundaries,
            captureCollapsedSummaries,
          );
        } else if (typeof container.text === 'string') {
          out += decodeHtmlEntities(container.text);
        }
        break;
      }
      case 'image': {
        const img = token as Tokens.Image;
        if (img.tokens && img.tokens.length > 0) {
          out += extractInlineTokensText(
            img.tokens,
            details,
            blockBoundaries,
            captureCollapsedSummaries,
          );
        } else if (img.text) {
          out += decodeHtmlEntities(img.text);
        }
        break;
      }
      case 'br':
        out += '\n';
        break;
      case 'html': {
        const htmlRaw = (token as Tokens.HTML).raw;
        const lineBreak = hasBrLineBreak(htmlRaw);
        if (
          lineBreak ||
          (blockBoundaries
            ? BLOCK_HTML_TAG_TEST_RE.test(htmlRaw)
            : shouldBreakInlineBlockTag(htmlRaw, openBlockTags))
        ) {
          out += '\n';
        }
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function extractFirstLineFromBlockTokens(
  tokens: readonly Token[],
  summaryFallbacks: SummaryFallback[],
  state: DetailsScanState,
  blockBoundaries = false,
  captureCollapsedSummaries = false,
): string | undefined {
  for (const token of tokens) {
    if (token.type === 'html') {
      const raw = (token as Tokens.HTML).raw;
      // Remove collapsed regions (collecting their direct-child summaries) and
      // keep visible text sharing this HTML block token with a collapsed block.
      const visibleRaw = removeCollapsedDetails(raw, state, summaryFallbacks);
      if (visibleRaw.trim().length === 0) continue;
      const cleanedHtml = cleanHtmlToText(visibleRaw);
      const fromHtml = finalizeCandidateLine(cleanedHtml);
      if (fromHtml !== undefined) return fromHtml;
      continue;
    }

    if (state.detailsStack.includes(false)) {
      // Walk block and inline containers inside a collapsed region: lists and
      // blockquotes may carry the `<details>` closer in nested tokens, and
      // inline wrappers (strong/del/link) may wrap it. Visible text produced
      // after the closer in the same token is returned.
      const visible = consumeCollapsedBlockToken(
        token,
        summaryFallbacks,
        state,
        blockBoundaries,
        captureCollapsedSummaries,
      );
      const line = finalizeCandidateLine(visible);
      if (line !== undefined) return line;
      if (state.detailsStack.includes(false)) {
        pushCollapsedMarkdown(state, '\n\n');
      }
      continue;
    }

    switch (token.type) {
      case 'space':
      case 'hr':
      case 'def':
        break;
      case 'paragraph':
      case 'heading': {
        const block = token as Tokens.Paragraph | Tokens.Heading;
        const text =
          block.tokens && block.tokens.length > 0
            ? extractInlineTokensText(
                block.tokens,
                { state, summaryFallbacks },
                blockBoundaries,
                captureCollapsedSummaries,
              )
            : decodeHtmlEntities(block.text);
        const line = finalizeCandidateLine(text);
        if (line !== undefined) return line;
        break;
      }
      case 'text': {
        const textToken = token as Tokens.Text;
        const text =
          textToken.tokens && textToken.tokens.length > 0
            ? extractInlineTokensText(
                textToken.tokens,
                {
                  state,
                  summaryFallbacks,
                },
                blockBoundaries,
                captureCollapsedSummaries,
              )
            : decodeHtmlEntities(textToken.text);
        const line = finalizeCandidateLine(text);
        if (line !== undefined) return line;
        break;
      }
      case 'blockquote': {
        const quote = token as Tokens.Blockquote;
        const line = extractFirstLineFromBlockTokens(
          quote.tokens,
          summaryFallbacks,
          state,
          blockBoundaries,
          captureCollapsedSummaries,
        );
        if (line !== undefined) return line;
        break;
      }
      case 'list': {
        const list = token as Tokens.List;
        for (const item of list.items) {
          const line = extractFirstLineFromBlockTokens(
            item.tokens,
            summaryFallbacks,
            state,
            blockBoundaries,
            captureCollapsedSummaries,
          );
          if (line !== undefined) return line;
        }
        break;
      }
      case 'code': {
        const line = finalizeCandidateLine((token as Tokens.Code).text);
        if (line !== undefined) return line;
        break;
      }
      case 'table': {
        const table = token as Tokens.Table;
        // The renderer lays out table cells as separate blocks; the leading
        // visible line is the first non-empty cell, not a `a | b` row preview.
        const cells = [...table.header, ...table.rows.flat()];
        for (const cell of cells) {
          const cellText = finalizeCandidateLine(
            extractInlineTokensText(
              cell.tokens,
              {
                state,
                summaryFallbacks,
              },
              blockBoundaries,
              captureCollapsedSummaries,
            ),
          );
          if (cellText !== undefined) return cellText;
        }
        break;
      }
      default:
        break;
    }
  }
  return undefined;
}

/**
 * Extracts a single-line, plain-text, bounded excerpt from a GitHub comment
 * body using `marked`'s CommonMark lexer over a bounded input slice: skips
 * HTML comments and collapsed `<details>` blocks (falling back only to
 * explicit `<summary>` text when nothing exists outside `<details>`), preserves
 * inline code spans verbatim, decodes HTML entities before sanitization, and
 * truncates safely at 160 UTF-16 units without splitting astral code points.
 */
export function extractCommentExcerpt(rawBody: string): string | undefined {
  if (typeof rawBody !== 'string' || rawBody.trim().length === 0) {
    return undefined;
  }
  const summaryFallbacks: SummaryFallback[] = [];
  const leading = skipLeadingCommentsAndDetails(rawBody, summaryFallbacks);
  if (leading.continuationLine !== undefined) {
    return leading.continuationLine;
  }
  const remaining = leading.remaining;
  if (remaining.trim().length > 0) {
    const bounded = sliceSafePrefix(remaining, MAX_EXCERPT_SCAN_CHARS);
    const tokens = Lexer.lex(bounded);
    const state: DetailsScanState = {
      detailsStack: [],
      regionInner: [],
      regionMaskInner: [],
      regionContextInner: [],
    };
    const primary = extractFirstLineFromBlockTokens(
      tokens,
      summaryFallbacks,
      state,
    );
    if (primary !== undefined) {
      return primary;
    }
    flushOpenCollapsedSummaries(state, summaryFallbacks);
  }
  const pendingSummaries = summaryFallbacks.slice().reverse();
  while (pendingSummaries.length > 0) {
    const fallback = pendingSummaries.pop()!;
    const boundedSummary = sliceSafePrefix(
      fallback.text,
      MAX_SUMMARY_SCAN_CHARS,
    );
    if (fallback.htmlBlock) {
      // Raw HTML-block summary text is literal HTML: backticks, emphasis and
      // other Markdown syntax stay as written. Remove any nested collapsed
      // `<details>` (they hide their body), turn block tags into line
      // boundaries, and strip the remaining tags.
      const htmlLine = extractHtmlBlockSummaryLine(boundedSummary);
      if (htmlLine !== undefined) return htmlLine;
      continue;
    }
    // Markdown-context summary content can be block-level (lists, tables,
    // fences): try the block lexer first so rendered text is extracted rather
    // than raw Markdown markers from the inline lexer.
    const nestedSummaries: SummaryFallback[] = [];
    const blockLine = extractFirstLineFromBlockTokens(
      Lexer.lex(boundedSummary),
      nestedSummaries,
      {
        detailsStack: [],
        regionInner: [],
        regionMaskInner: [],
        regionContextInner: [],
      },
      true,
      true,
    );
    if (blockLine !== undefined) {
      return blockLine;
    }
    for (let i = nestedSummaries.length - 1; i >= 0; i -= 1) {
      pendingSummaries.push(nestedSummaries[i]!);
    }
    const inlineText = extractInlineTokensText(
      Lexer.lexInline(boundedSummary),
      {
        state: {
          detailsStack: [],
          regionInner: [],
          regionMaskInner: [],
          regionContextInner: [],
        },
        summaryFallbacks: [],
      },
      true,
      true,
    );
    const inlineLine = finalizeCandidateLine(inlineText);
    if (inlineLine !== undefined) {
      return inlineLine;
    }
  }
  return undefined;
}

function extractLeadingHeader(body: string): {
  markers: string[];
  bodyAfterHeader: string;
} {
  const markers: string[] = [];
  let cursor = 0;
  while (cursor < body.length) {
    const newlineIndex = body.indexOf('\n', cursor);
    const lineEnd = newlineIndex === -1 ? body.length : newlineIndex;
    const rawLine = body.slice(cursor, lineEnd);
    const trimmed = rawLine.replace(/\r$/, '').trim();
    if (
      trimmed.startsWith('<!--') &&
      trimmed.endsWith('-->') &&
      trimmed.indexOf('-->') === trimmed.length - 3
    ) {
      markers.push(trimmed.slice(4, -3).trim());
      cursor = newlineIndex === -1 ? body.length : newlineIndex + 1;
      continue;
    }
    break;
  }
  return {
    markers,
    bodyAfterHeader: body.slice(cursor),
  };
}

function extractTrustedAuthorLogin(author: unknown): string | undefined {
  if (author === null || typeof author !== 'object' || Array.isArray(author)) {
    return undefined;
  }
  const login = (author as Record<string, unknown>)['login'];
  if (typeof login !== 'string' || login.length === 0) return undefined;
  const normalized = login.toLowerCase();
  return TRUSTED_SANDBOXED_VERIFICATION_PUBLISHERS.has(normalized)
    ? normalized
    : undefined;
}

function parseHeadlineFallback(bodyAfterHeader: string):
  | {
      status: Exclude<SessionPrVerificationStatus, 'running'>;
      reason?: SessionPrVerificationReason;
    }
  | undefined {
  let firstLine = '';
  for (const rawLine of bodyAfterHeader.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      firstLine = trimmed;
      break;
    }
  }
  const match = VERIFY_HEADLINE_PATTERN.exec(firstLine);
  if (!match) return undefined;
  const content = match[1].trim();
  const lower = content.toLowerCase();

  if (content.startsWith('✅ passed with findings')) {
    return { status: 'passed_with_findings', reason: 'findings' };
  }
  if (content.startsWith('✅ passed')) {
    return {
      status: 'passed',
      ...(lower.includes('merge-ready') ? { reason: 'merge_ready' } : {}),
    };
  }
  if (content.startsWith('❌ not passed')) {
    if (
      lower.includes('flakiness gate') ||
      lower.includes('non-deterministic')
    ) {
      return { status: 'failed', reason: 'flaky' };
    }
    if (lower.includes('could not be built')) {
      return { status: 'failed', reason: 'build_failed' };
    }
    if (lower.includes('blocked')) {
      return { status: 'failed', reason: 'blocked' };
    }
    if (lower.includes('findings')) {
      return { status: 'failed', reason: 'findings' };
    }
    return { status: 'failed' };
  }
  if (content.startsWith('⚠️ inconclusive')) {
    return { status: 'inconclusive', reason: 'inconclusive' };
  }
  if (content.startsWith('⚠️ incomplete')) {
    if (lower.includes('cancelled')) {
      return { status: 'incomplete', reason: 'cancelled' };
    }
    if (lower.includes('timed out')) {
      return { status: 'incomplete', reason: 'timeout' };
    }
    if (
      lower.includes('infrastructure failure') ||
      lower.includes('infra-error')
    ) {
      return { status: 'incomplete', reason: 'infra_error' };
    }
    if (lower.includes('results unavailable')) {
      return { status: 'incomplete', reason: 'unavailable' };
    }
    return { status: 'incomplete' };
  }
  if (content.startsWith('⚠️ not run')) {
    return { status: 'incomplete', reason: 'skipped' };
  }
  return undefined;
}

function parseAssertionsFromTrustedHeader(bodyAfterHeader: string):
  | {
      assertionsPassed: number;
      assertionsFailed: number;
      assertionsTotal: number;
    }
  | undefined {
  const lines = bodyAfterHeader.split(/\r?\n/);
  const limit = Math.min(lines.length, 20);
  for (let i = 0; i < limit; i += 1) {
    const trimmed = lines[i]!.trim();
    if (
      trimmed === '---' ||
      trimmed.toLowerCase().startsWith('<details') ||
      FENCE_LINE_RE.test(trimmed)
    ) {
      break;
    }
    const match = VERIFY_ASSERTIONS_PATTERN.exec(trimmed);
    if (!match) continue;
    const passed = Number.parseInt(match[1], 10);
    const failed = Number.parseInt(match[2], 10);
    const total = Number.parseInt(match[3], 10);
    if (
      !Number.isSafeInteger(passed) ||
      !Number.isSafeInteger(failed) ||
      !Number.isSafeInteger(total) ||
      passed < 0 ||
      failed < 0 ||
      total < 0 ||
      passed > SESSION_PR_VERIFICATION_ASSERTION_MAX ||
      failed > SESSION_PR_VERIFICATION_ASSERTION_MAX ||
      total > SESSION_PR_VERIFICATION_ASSERTION_MAX ||
      passed + failed !== total
    ) {
      return undefined;
    }
    return {
      assertionsPassed: passed,
      assertionsFailed: failed,
      assertionsTotal: total,
    };
  }
  return undefined;
}

export function extractSandboxedVerificationReportBody(
  rawBody: string,
): string {
  if (typeof rawBody !== 'string') return '';
  return extractLeadingHeader(rawBody).bodyAfterHeader;
}

/**
 * Scans a chronological window of PR issue comments in reverse (newest first)
 * for trusted-publisher `<!-- qwen-triage:verify -->` headers and returns a
 * closed-enum sandboxed verification summary. Markers are read exclusively from
 * the contiguous line-0 HTML comment header, and notice-class `incomplete`
 * rounds only serve as a fallback so a later cancelled/infra notice cannot mask
 * an earlier substantive verdict for the same head.
 *
 * `onUntrustedPublisher` receives the sanitized login of each marker-bearing
 * comment the allowlist rejects, so a rotated publishing identity is
 * distinguishable from "no verification was ever posted".
 */
export function parseSandboxedVerificationFromComments(
  comments: readonly PrCommentInsightInput[],
  onUntrustedPublisher?: (login: string) => void,
): SessionPrVerification | undefined {
  let fallbackIncomplete: SessionPrVerification | undefined;

  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const comment = comments[i];
    if (!comment || typeof comment.body !== 'string') continue;

    const { markers, bodyAfterHeader } = extractLeadingHeader(comment.body);
    if (!markers.includes(VERIFY_MARKER)) continue;

    // Fail closed, but leave a trace: a rotated publishing identity otherwise
    // looks exactly like "no verification was ever posted".
    if (!extractTrustedAuthorLogin(comment.author)) {
      const login =
        comment.author !== null &&
        typeof comment.author === 'object' &&
        !Array.isArray(comment.author)
          ? (comment.author as Record<string, unknown>)['login']
          : undefined;
      onUntrustedPublisher?.(
        typeof login === 'string' ? sanitizeBoundedText(login, 100) : '(none)',
      );
      continue;
    }

    const updatedAt = isValidTimestamp(comment.updatedAt)
      ? comment.updatedAt
      : isValidTimestamp(comment.createdAt)
        ? comment.createdAt
        : undefined;
    if (!updatedAt) continue;

    const commentId =
      typeof comment.id === 'string' &&
      comment.id.length > 0 &&
      comment.id.length <= 256 &&
      !hasControlChar(comment.id)
        ? comment.id
        : undefined;

    let headSha: string | undefined;
    let isRunning = false;
    let isFlaky = false;
    let markerVerdict:
      | {
          status: Exclude<SessionPrVerificationStatus, 'running'>;
          reason: SessionPrVerificationReason;
        }
      | undefined;

    for (const marker of markers) {
      if (marker === VERIFY_RUNNING_MARKER) {
        isRunning = true;
        continue;
      }
      if (marker === VERIFY_FLAKY_MARKER) {
        isFlaky = true;
        continue;
      }
      const headMatch = VERIFY_HEAD_PATTERN.exec(marker);
      if (headMatch) {
        headSha = headMatch[1].toLowerCase();
        continue;
      }
      const verdictMatch = VERIFY_VERDICT_PATTERN.exec(marker);
      if (
        verdictMatch &&
        NON_RUNNING_STATUS_SET.has(verdictMatch[1]) &&
        VERIFICATION_REASON_SET.has(verdictMatch[2])
      ) {
        markerVerdict = {
          status: verdictMatch[1] as Exclude<
            SessionPrVerificationStatus,
            'running'
          >,
          reason: verdictMatch[2] as SessionPrVerificationReason,
        };
      }
    }

    let status: SessionPrVerificationStatus | undefined;
    let reason: SessionPrVerificationReason | undefined;
    if (isRunning) {
      status = 'running';
    } else if (isFlaky) {
      // The flakiness gate has one-way demotion authority over any verdict.
      status = 'failed';
      reason = 'flaky';
    } else if (markerVerdict) {
      status = markerVerdict.status;
      reason = markerVerdict.reason;
    } else {
      const fallback = parseHeadlineFallback(bodyAfterHeader);
      if (fallback) {
        status = fallback.status;
        reason = fallback.reason;
      }
    }

    if (!status) continue;

    const assertions =
      status === 'running'
        ? undefined
        : parseAssertionsFromTrustedHeader(bodyAfterHeader);

    const entry: SessionPrVerification = {
      status,
      ...(reason ? { reason } : {}),
      ...(headSha ? { headSha } : {}),
      ...(assertions ?? {}),
      updatedAt,
      ...(commentId ? { commentId } : {}),
    };

    if (entry.status === 'incomplete') {
      if (!fallbackIncomplete) {
        fallbackIncomplete = entry;
      }
      continue;
    }

    if (!fallbackIncomplete) {
      return entry;
    }

    // If the newer incomplete notice belongs to a different explicit commit,
    // keep it rather than regressing to a prior commit's verdict.
    if (
      fallbackIncomplete.headSha &&
      entry.headSha &&
      fallbackIncomplete.headSha !== entry.headSha
    ) {
      return fallbackIncomplete;
    }

    // A substantive verdict beats a later same-head or unattributed incomplete
    // notice; ignore an older stranded `running` marker behind an incomplete
    // notice.
    if (entry.status !== 'running') {
      return entry;
    }
  }

  return fallbackIncomplete;
}
