/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const REPLY_QUOTE_HREF_PREFIX = 'qwen-quote://v1/';
export const REPLY_QUOTE_LINK_LABEL = 'Quoted reply';
export const MAX_REPLY_QUOTES_PER_MESSAGE = 10;
export const MAX_REPLY_QUOTE_TEXT_LENGTH = 8_000;
export const MAX_REPLY_QUOTE_HREF_LENGTH = 2_048;
export const MAX_REPLY_QUOTE_ID_LENGTH = 256;
export const MAX_REPLY_QUOTE_CONTEXT_LENGTH = 24;
export const MAX_REPLY_QUOTE_MATCH_HINT_LENGTH = 160;
export const MAX_REPLY_QUOTE_MATCH_LENGTH = 8_000;
export const MAX_QUOTED_PROMPT_LENGTH = 60_000;

export interface ReplyQuote {
  messageId: string;
  text: string;
  matchText?: string;
  matchLength?: number;
  prefix?: string;
  suffix?: string;
  recordId?: string;
}

export interface ReplyQuoteInput {
  messageId: string;
  text: string;
  matchText?: string;
  prefix?: string;
  suffix?: string;
  recordId?: string;
}

export interface ParsedReplyQuoteHref {
  messageId: string;
  matchText?: string;
  matchLength?: number;
  prefix?: string;
  suffix?: string;
  recordId?: string;
}

export interface ParsedReplyQuotesResult {
  quotes: ReplyQuote[];
  body: string;
  bodyStartOffset: number;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F]+/g;
const DISALLOWED_HREF_CHAR_RE = /[\s#()<>]/;
const HEADER_LINE_RE =
  /^> \[Quoted reply\]\((qwen-quote:\/\/v1\/[^\s()<>]+)\)$/;

const ALLOWED_QUERY_KEYS = new Set(['p', 's', 'm', 'l', 'r']);
const MATCH_LENGTH_RE = /^[1-9]\d*$/;

function sanitizeUnpairedSurrogates(value: string): string {
  let result = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[i]! + value[i + 1]!;
        i++;
      } else {
        result += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += '\uFFFD';
    } else {
      result += value[i]!;
    }
  }
  return result;
}

function sliceHeadSurrogateSafe(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const sliced = value.slice(0, maxLength);
  return /[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced;
}

function sliceTailSurrogateSafe(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const sliced = value.slice(value.length - maxLength);
  return /^[\uDC00-\uDFFF]/.test(sliced) ? sliced.slice(1) : sliced;
}

function truncateWithEllipsis(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 1) return '…';
  return `${sliceHeadSurrogateSafe(value, maxLength - 1).trimEnd()}…`;
}

function normalizeInlineContext(
  value: string | undefined,
  maxLength: number,
  edge: 'head' | 'tail',
): string | undefined {
  if (!value) return undefined;
  const cleaned = sanitizeUnpairedSurrogates(value)
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ');
  if (!cleaned.trim()) return undefined;
  const clipped =
    edge === 'tail'
      ? sliceTailSurrogateSafe(cleaned, maxLength)
      : sliceHeadSurrogateSafe(cleaned, maxLength);
  return clipped.trim() ? clipped : undefined;
}

function normalizeId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = sanitizeUnpairedSurrogates(value).trim();
  if (
    !trimmed ||
    trimmed.length > MAX_REPLY_QUOTE_ID_LENGTH ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function normalizeComparableWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeMatchHint(
  matchText: string | undefined,
  quoteText: string,
): { matchText?: string; matchLength?: number } {
  if (!matchText) return {};
  const sanitizedRaw = sanitizeUnpairedSurrogates(matchText);
  const cleaned = sanitizedRaw
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return {};
  if (cleaned === normalizeComparableWhitespace(quoteText)) return {};
  // Never append an ellipsis here: matchText is used for DOM substring lookup.
  const clipped = sliceHeadSurrogateSafe(
    cleaned,
    MAX_REPLY_QUOTE_MATCH_HINT_LENGTH,
  ).trim();
  if (!clipped) return {};
  const rawLength = sanitizedRaw.trim().length;
  return {
    matchText: clipped,
    matchLength: Math.min(
      MAX_REPLY_QUOTE_MATCH_LENGTH,
      Math.max(clipped.length, rawLength),
    ),
  };
}

function encodeQuoteUriComponent(value: string): string {
  return encodeURIComponent(sanitizeUnpairedSurrogates(value)).replace(
    /[()]/g,
    (ch) => (ch === '(' ? '%28' : '%29'),
  );
}

export function createReplyQuote(input: ReplyQuoteInput): ReplyQuote | null {
  const messageId = normalizeId(input.messageId);
  if (!messageId) return null;
  const normalizedText = input.text.replace(/\r\n?/g, '\n').trim();
  if (!normalizedText) return null;
  const text = truncateWithEllipsis(
    normalizedText,
    MAX_REPLY_QUOTE_TEXT_LENGTH,
  );
  const { matchText, matchLength } = normalizeMatchHint(input.matchText, text);
  const prefix = normalizeInlineContext(
    input.prefix,
    MAX_REPLY_QUOTE_CONTEXT_LENGTH,
    'tail',
  );
  const suffix = normalizeInlineContext(
    input.suffix,
    MAX_REPLY_QUOTE_CONTEXT_LENGTH,
    'head',
  );
  const recordId = normalizeId(input.recordId);

  if (
    REPLY_QUOTE_HREF_PREFIX.length + encodeQuoteUriComponent(messageId).length >
    MAX_REPLY_QUOTE_HREF_LENGTH
  ) {
    return null;
  }

  return {
    messageId,
    text,
    ...(matchText ? { matchText } : {}),
    ...(matchLength ? { matchLength } : {}),
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    ...(recordId ? { recordId } : {}),
  };
}

export function isSameReplyQuote(a: ReplyQuote, b: ReplyQuote): boolean {
  return (
    a.messageId === b.messageId &&
    a.text === b.text &&
    (a.matchText ?? '') === (b.matchText ?? '') &&
    (a.matchLength === b.matchLength ||
      a.matchLength === undefined ||
      b.matchLength === undefined) &&
    (a.prefix ?? '') === (b.prefix ?? '') &&
    (a.suffix ?? '') === (b.suffix ?? '') &&
    (a.recordId ?? '') === (b.recordId ?? '')
  );
}

export function parseStoredReplyQuotes(value: unknown): ReplyQuote[] {
  if (!Array.isArray(value)) return [];
  const quotes: ReplyQuote[] = [];
  for (const item of value) {
    if (quotes.length >= MAX_REPLY_QUOTES_PER_MESSAGE) break;
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.messageId !== 'string' ||
      typeof record.text !== 'string'
    ) {
      continue;
    }
    const quote = createReplyQuote({
      messageId: record.messageId,
      text: record.text,
      ...(typeof record.matchText === 'string'
        ? { matchText: record.matchText }
        : {}),
      ...(typeof record.prefix === 'string' ? { prefix: record.prefix } : {}),
      ...(typeof record.suffix === 'string' ? { suffix: record.suffix } : {}),
      ...(typeof record.recordId === 'string'
        ? { recordId: record.recordId }
        : {}),
    });
    if (!quote) continue;
    if (
      quote.matchText &&
      typeof record.matchLength === 'number' &&
      Number.isInteger(record.matchLength) &&
      record.matchLength > 0
    ) {
      quote.matchLength = Math.min(
        MAX_REPLY_QUOTE_MATCH_LENGTH,
        Math.max(quote.matchLength ?? 0, record.matchLength),
      );
    }
    if (quotes.some((existing) => isSameReplyQuote(existing, quote))) continue;
    quotes.push(quote);
  }
  return quotes;
}

export function canAdoptReplyQuotes(
  existing: readonly ReplyQuote[],
  incoming: readonly ReplyQuote[],
): boolean {
  const accepted = [...existing];
  for (const quote of incoming) {
    if (accepted.some((current) => isSameReplyQuote(current, quote))) continue;
    if (accepted.length >= MAX_REPLY_QUOTES_PER_MESSAGE) return false;
    accepted.push(quote);
  }
  return true;
}

export function encodeReplyQuoteHref(quote: ReplyQuote): string {
  const base = `${REPLY_QUOTE_HREF_PREFIX}${encodeQuoteUriComponent(quote.messageId)}`;
  const entries: Array<[string, string]> = [];
  if (quote.prefix) entries.push(['p', quote.prefix]);
  if (quote.suffix) entries.push(['s', quote.suffix]);
  if (quote.matchText) entries.push(['m', quote.matchText]);
  if (quote.matchText && quote.matchLength) {
    entries.push(['l', String(quote.matchLength)]);
  }
  if (quote.recordId) entries.push(['r', quote.recordId]);

  const build = (list: ReadonlyArray<[string, string]>): string => {
    if (list.length === 0) return base;
    const query = list
      .map(([k, v]) => `${k}=${encodeQuoteUriComponent(v)}`)
      .join('&');
    return `${base}?${query}`;
  };

  let href = build(entries);
  if (href.length <= MAX_REPLY_QUOTE_HREF_LENGTH) return href;

  // Drop optional metadata from lowest to highest locate priority until within bound.
  const dropOrder = ['m', 's', 'p', 'r'];
  let remaining = entries;
  for (const key of dropOrder) {
    remaining = remaining.filter(
      ([k]) => k !== key && !(key === 'm' && k === 'l'),
    );
    href = build(remaining);
    if (href.length <= MAX_REPLY_QUOTE_HREF_LENGTH) return href;
  }
  return base;
}

export function parseReplyQuoteHref(href: string): ParsedReplyQuoteHref | null {
  if (
    !href ||
    href.length > MAX_REPLY_QUOTE_HREF_LENGTH ||
    !href.startsWith(REPLY_QUOTE_HREF_PREFIX) ||
    CONTROL_CHAR_RE.test(href) ||
    DISALLOWED_HREF_CHAR_RE.test(href)
  ) {
    return null;
  }

  const rest = href.slice(REPLY_QUOTE_HREF_PREFIX.length);
  const queryIndex = rest.indexOf('?');
  const encodedId = queryIndex === -1 ? rest : rest.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? undefined : rest.slice(queryIndex + 1);

  if (
    !encodedId ||
    encodedId.includes('/') ||
    encodedId.includes('@') ||
    (rawQuery !== undefined &&
      (rawQuery.length === 0 || rawQuery.includes('?')))
  ) {
    return null;
  }

  let decodedId: string;
  try {
    decodedId = decodeURIComponent(encodedId);
  } catch {
    return null;
  }
  const messageId = normalizeId(decodedId);
  if (!messageId || messageId !== decodedId) return null;

  let prefix: string | undefined;
  let suffix: string | undefined;
  let matchText: string | undefined;
  let matchLength: number | undefined;
  let recordId: string | undefined;

  if (rawQuery !== undefined) {
    const seen = new Set<string>();
    for (const part of rawQuery.split('&')) {
      const eq = part.indexOf('=');
      if (
        eq <= 0 ||
        eq === part.length - 1 ||
        part.indexOf('=', eq + 1) !== -1
      ) {
        return null;
      }
      const key = part.slice(0, eq);
      if (!ALLOWED_QUERY_KEYS.has(key) || seen.has(key)) return null;
      seen.add(key);

      let decodedValue: string;
      try {
        decodedValue = decodeURIComponent(part.slice(eq + 1));
      } catch {
        return null;
      }
      if (!decodedValue || CONTROL_CHAR_RE.test(decodedValue)) return null;

      if (key === 'p') {
        if (
          decodedValue.length > MAX_REPLY_QUOTE_CONTEXT_LENGTH ||
          !decodedValue.trim()
        ) {
          return null;
        }
        prefix = decodedValue;
      } else if (key === 's') {
        if (
          decodedValue.length > MAX_REPLY_QUOTE_CONTEXT_LENGTH ||
          !decodedValue.trim()
        ) {
          return null;
        }
        suffix = decodedValue;
      } else if (key === 'm') {
        if (
          decodedValue.length > MAX_REPLY_QUOTE_MATCH_HINT_LENGTH ||
          !decodedValue.trim()
        ) {
          return null;
        }
        matchText = decodedValue;
      } else if (key === 'l') {
        if (!MATCH_LENGTH_RE.test(decodedValue)) return null;
        const parsedLength = Number(decodedValue);
        if (
          !Number.isSafeInteger(parsedLength) ||
          parsedLength > MAX_REPLY_QUOTE_MATCH_LENGTH
        ) {
          return null;
        }
        matchLength = parsedLength;
      } else if (key === 'r') {
        const normalizedRecord = normalizeId(decodedValue);
        if (!normalizedRecord || normalizedRecord !== decodedValue) return null;
        recordId = normalizedRecord;
      }
    }
  }

  if (matchLength !== undefined) {
    if (!matchText || matchLength < matchText.length) return null;
  }

  return {
    messageId,
    ...(matchText ? { matchText } : {}),
    ...(matchLength !== undefined ? { matchLength } : {}),
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    ...(recordId ? { recordId } : {}),
  };
}

export function formatReplyQuoteBodyAsBlockquote(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

export function formatReplyQuoteBlock(quote: ReplyQuote): string {
  const header = `> [${REPLY_QUOTE_LINK_LABEL}](${encodeReplyQuoteHref(quote)})`;
  return [header, formatReplyQuoteBodyAsBlockquote(quote.text)].join('\n');
}

export function expandPromptWithReplyQuotes(
  quotes: readonly ReplyQuote[],
  text: string,
): string {
  if (quotes.length === 0) return text;
  const serializedQuotes = quotes.map(formatReplyQuoteBlock).join('\n\n');
  if (!text) return serializedQuotes;
  return `${serializedQuotes}\n\n${text}`;
}

interface LineSpan {
  text: string;
  start: number;
  end: number;
  nextStart: number;
}

function readLineAt(content: string, offset: number): LineSpan | null {
  if (offset >= content.length) return null;
  const lf = content.indexOf('\n', offset);
  if (lf === -1) {
    const end = content.endsWith('\r') ? content.length - 1 : content.length;
    return {
      text: content.slice(offset, end),
      start: offset,
      end,
      nextStart: content.length,
    };
  }
  const end = lf > offset && content[lf - 1] === '\r' ? lf - 1 : lf;
  return {
    text: content.slice(offset, end),
    start: offset,
    end,
    nextStart: lf + 1,
  };
}

function stripBlockquotePrefix(line: string): string | null {
  if (!line.startsWith('>')) return null;
  if (line.length === 1) return '';
  if (line[1] === ' ') return line.slice(2);
  return null;
}

export function parseReplyQuotesFromMessage(
  content: string,
): ParsedReplyQuotesResult {
  if (!content.startsWith('> [')) {
    return { quotes: [], body: content, bodyStartOffset: 0 };
  }

  const quotes: ReplyQuote[] = [];
  let cursor = 0;
  let lastValidEnd = 0;

  while (
    quotes.length < MAX_REPLY_QUOTES_PER_MESSAGE &&
    cursor < content.length
  ) {
    const headerLine = readLineAt(content, cursor);
    if (!headerLine) break;
    const match = HEADER_LINE_RE.exec(headerLine.text);
    if (!match) break;

    const hrefMeta = parseReplyQuoteHref(match[1]!);
    if (!hrefMeta) break;

    let blockCursor = headerLine.nextStart;
    const bodyLines: string[] = [];
    let bodyLineCount = 0;

    while (blockCursor < content.length) {
      const line = readLineAt(content, blockCursor);
      if (!line) break;
      const stripped = stripBlockquotePrefix(line.text);
      if (stripped === null) break;
      bodyLines.push(stripped);
      bodyLineCount += 1;
      blockCursor = line.nextStart;
    }

    if (bodyLineCount === 0) break;

    const rawQuoteText = bodyLines.join('\n');
    if (
      !rawQuoteText.trim() ||
      rawQuoteText.length > MAX_REPLY_QUOTE_TEXT_LENGTH
    ) {
      break;
    }

    // A valid quote block must either terminate the message or be followed by a blank line.
    if (blockCursor < content.length) {
      const afterBlock = readLineAt(content, blockCursor);
      if (!afterBlock || afterBlock.text.trim() !== '') {
        break;
      }
      // Consume one or more blank separator lines after the quote block.
      let sepCursor = afterBlock.nextStart;
      while (sepCursor < content.length) {
        const nextLine = readLineAt(content, sepCursor);
        if (!nextLine || nextLine.text.trim() !== '') break;
        sepCursor = nextLine.nextStart;
      }
      lastValidEnd = sepCursor;
      cursor = sepCursor;
    } else {
      lastValidEnd = blockCursor;
      cursor = blockCursor;
    }

    quotes.push({
      messageId: hrefMeta.messageId,
      text: rawQuoteText,
      ...(hrefMeta.matchText ? { matchText: hrefMeta.matchText } : {}),
      ...(hrefMeta.matchLength !== undefined
        ? { matchLength: hrefMeta.matchLength }
        : {}),
      ...(hrefMeta.prefix ? { prefix: hrefMeta.prefix } : {}),
      ...(hrefMeta.suffix ? { suffix: hrefMeta.suffix } : {}),
      ...(hrefMeta.recordId ? { recordId: hrefMeta.recordId } : {}),
    });
  }

  if (quotes.length === 0) {
    return { quotes: [], body: content, bodyStartOffset: 0 };
  }

  return {
    quotes,
    body: content.slice(lastValidEnd),
    bodyStartOffset: lastValidEnd,
  };
}

export function formatReplyQuotePreview(text: string, maxChars = 72): string {
  const flat = text
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  return truncateWithEllipsis(flat, maxChars);
}

export function formatMessageWithReplyQuotesForPlainCopy(
  content: string,
): string {
  const parsed = parseReplyQuotesFromMessage(content);
  if (parsed.quotes.length === 0) return content;
  const plainBlocks = parsed.quotes.map((quote) =>
    formatReplyQuoteBodyAsBlockquote(quote.text),
  );
  const joined = plainBlocks.join('\n\n');
  return parsed.body ? `${joined}\n\n${parsed.body}` : joined;
}

export function stripReplyQuotesForPreview(content: string): string {
  const parsed = parseReplyQuotesFromMessage(content);
  if (parsed.quotes.length === 0) return content;
  if (parsed.body.trim()) return parsed.body;
  return formatReplyQuotePreview(parsed.quotes[0]!.text, 80);
}

export function exceedsExpandedPromptLength(
  expandedPrompt: string,
  maxLength: number,
): boolean {
  return expandedPrompt.length > maxLength;
}

export interface ReplyQuoteSearchMatch {
  snippet: string;
  matchStart: number;
  matchEnd: number;
  matchLength?: number;
}

export function buildReplyQuoteSearchMatch(
  quote: ReplyQuote,
): ReplyQuoteSearchMatch | undefined {
  const match = (quote.matchText || quote.text).trim();
  if (!match) return undefined;
  const prefix = quote.prefix ?? '';
  const suffix = quote.suffix ?? '';
  const matchLength =
    quote.matchText && quote.matchLength && quote.matchLength > match.length
      ? quote.matchLength
      : undefined;
  return {
    snippet: `${prefix}${match}${suffix}`,
    matchStart: prefix.length,
    matchEnd: prefix.length + match.length,
    ...(matchLength ? { matchLength } : {}),
  };
}
