/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  ContentListUnion,
  ContentUnion,
  Part,
  PartUnion,
} from '@google/genai';
import type { InputModalities } from '../contentGenerator.js';
import { getErrorMessage } from '../../utils/errors.js';
import {
  normalizeMediaMimeType,
  resolveAudioMimeAndFormat,
  stripBase64DataUriPrefix,
} from '../../utils/media-mime.js';
import { getRateLimitErrorDetails } from '../../utils/rateLimit.js';
import {
  redactProxyCredentials,
  redactProxyError,
} from '../../utils/runtimeFetchOptions.js';

const MAX_REJECTION_REASON_LENGTH = 400;
const MAX_SELECTOR_MESSAGE_LENGTH = 4096;
const MIN_SECRET_REDACTION_LENGTH = 8;
// A small unqualified cap can describe either an edge or the total area.
const MAX_SINGLE_EDGE_PIXEL_LIMIT = 65_536;
// A clause that goes on to report a specific file's own measurements or a
// failure to read it is about that file, not a refusal of the whole format.
// Limit words (`pixels`, `width`, `bytes`) are deliberately absent: providers
// state those as policy right next to a genuine format refusal, so treating
// them as per-file cues would cost the format match. Clauses are split on `.`,
// so a filename never survives intact here — only measurements do.
const PER_FILE_ERROR_CUE =
  /\b(?:dimensions?|decode\w*|corrupt\w*|damaged|truncated)\b|\b\d{1,6}\s*[x×]\s*\d{1,6}\b/i;
const MIME_TYPE_RE = /\b(?:image|audio|video|application)\/[a-z0-9.+-]+\b/gi;
const ENDS_WITH_MIME_RE =
  /\b(?:image|audio|video|application)\/[a-z0-9.+-]+(?:\s*,)?\s*$/i;
const STARTS_WITH_MIME_RE =
  /^\s*(?:and\s+)?(?:image|audio|video|application)\/[a-z0-9.+-]+\b/i;
const MAX_DIM_SUFFIX_RE =
  /^\s*(?:(?:px|pixels?)\b\s*)?(?:or\s+(?:smaller|less|fewer|below|under)|at\s+most|max(?:imum)?|limit|(?:is|are)\s+(?:the\s+)?(?:max(?:imum)?|upper\s+limit|limit))\b/i;
const MIN_DIM_SUFFIX_RE =
  /^\s*(?:(?:px|pixels?)\b\s*)?(?:or\s+(?:larger|bigger|greater|more|above)|at\s+least|min(?:imum)?|(?:is|are)\s+(?:the\s+)?min(?:imum)?)\b/i;

export interface ImageDimensions {
  width: number;
  height: number;
}

/** A "2048 pixels" style cap; `axis` records which edge it constrains. */
interface EdgePixelLimit {
  limit: number;
  axis: 'width' | 'height' | 'both';
  mimeTypes?: ReadonlySet<string>;
}

interface AreaPixelLimit {
  limit: number;
  mimeTypes?: ReadonlySet<string>;
}

interface ScopedImageDimensions extends ImageDimensions {
  mimeTypes?: ReadonlySet<string>;
}

interface FallbackAreaLimit {
  limit: number;
  mimeTypes?: ReadonlySet<string>;
  matchedAsEdge: boolean;
  areaCandidates: Set<Part>;
}

/**
 * Parse pixel dimensions from GIF, PNG, WebP, or JPEG header bytes.
 */
export function parseImageDimensions(buffer: Buffer): ImageDimensions | null {
  if (buffer.length >= 10) {
    const gifHeader = buffer.toString('ascii', 0, 6);
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
      const width = buffer.readUInt16LE(6);
      const height = buffer.readUInt16LE(8);
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (
    buffer.length >= 30 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = buffer.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (
      chunk === 'VP8 ' &&
      buffer[23] === 0x9d &&
      buffer[24] === 0x01 &&
      buffer[25] === 0x2a
    ) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 1 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      while (offset < buffer.length && buffer[offset] === 0xff) {
        offset++;
      }
      if (offset >= buffer.length) break;
      const marker = buffer[offset++]!;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 1 >= buffer.length) break;
      const length = buffer.readUInt16BE(offset);
      if (length < 2 || offset + length > buffer.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && length >= 7) {
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += length;
    }
  }

  return null;
}

function parseBase64ImageDimensions(data: string): ImageDimensions | null {
  try {
    const raw = stripBase64DataUriPrefix(data);
    return parseImageDimensions(Buffer.from(raw, 'base64'));
  } catch {
    return null;
  }
}

/**
 * Redact caller-configured secret values (API key, custom headers) before
 * structural redaction so gateway echoes under arbitrary header names never
 * leak into placeholders or logs.
 */
function redactConfiguredSecrets(
  message: string,
  secrets?: Iterable<string>,
): string {
  if (!secrets) return message;
  const unique = new Set<string>();
  for (const raw of secrets) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    unique.add(trimmed.replace(/\s+/g, ' '));
    unique.add(JSON.stringify(trimmed).slice(1, -1).replace(/\s+/g, ' '));
  }
  if (unique.size === 0) return message;
  const sorted = Array.from(unique).sort((a, b) => b.length - a.length);
  let result = message;
  for (const secret of sorted) {
    if (!result.includes(secret)) continue;
    if (secret.length < MIN_SECRET_REDACTION_LENGTH) {
      // Short header values can also be common substrings of a diagnostic.
      const value = new RegExp(
        `([:=]\\s*(?:\\\\?["'])?)${escapeRegExp(secret)}(?![\\w-])`,
        'g',
      );
      result = result.replace(value, '$1<redacted>');
    } else {
      result = result.split(secret).join('<redacted>');
    }
  }
  return result;
}

/**
 * A provider message is an arbitrary upstream string (see
 * retryErrorClassification.ts), and a gateway that echoes request headers into
 * its 400 body would otherwise carry the caller's own API key into the model
 * context and the persisted transcript.
 */
function redactEchoedCredentials(message: string): string {
  return (
    message
      // A gateway may echo headers as a JSON dump (possibly inside an escaped
      // JSON string), so optional backslashes and quotes are allowed on both
      // the key and the value and a quoted value stops at its closing quote.
      .replace(
        /\b(authorization|proxy-authorization|x-api-key|api[-_]?key)((?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)(?:[a-z][\w.+-]*\s+)?[^\\"',;)\s]+/gi,
        '$1$2<redacted>',
      )
      .replace(/\b(bearer)\s+[\w.~+/=-]{16,}/gi, '$1 <redacted>')
      .replace(/\bsk-[a-z0-9_-]{16,}\b/gi, '<redacted>')
  );
}

/**
 * Redact and bound a provider HTTP 400 error so it can be surfaced safely in
 * an in-band placeholder without leaking credentials or flooding context.
 */
export function formatMediaRejectionReason(
  error: unknown,
  secrets?: Iterable<string>,
): string {
  const redacted = redactProxyError(error);
  const base = getErrorMessage(redacted)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^400\s+/, '');
  const providerMessage = getRateLimitErrorDetails(redacted)
    .providerMessage?.replace(/\s+/g, ' ')
    .trim();
  const normalizedBase = base.replace(/\\"/g, '"');
  const combined =
    providerMessage &&
    !base.includes(providerMessage) &&
    !normalizedBase.includes(providerMessage)
      ? base
        ? `${base}: ${providerMessage}`
        : providerMessage
      : base;
  const cleaned = redactEchoedCredentials(
    redactProxyCredentials(redactConfiguredSecrets(combined, secrets)),
  );
  if (!cleaned) {
    return 'HTTP 400';
  }
  if (cleaned.length > MAX_REJECTION_REASON_LENGTH) {
    return `${cleaned.slice(0, MAX_REJECTION_REASON_LENGTH - 3)}...`;
  }
  return cleaned;
}

interface WireMediaCandidate {
  part: Part;
  mimeType: string;
  displayName?: string;
  inlineImageData?: string;
}

function toWireMediaCandidate(
  part: Part,
  modalities: InputModalities,
): WireMediaCandidate | null {
  let rawMimeType: string | undefined;
  let displayName: string | undefined;
  let inlineImageData: string | undefined;

  if (part.inlineData?.mimeType && part.inlineData?.data) {
    rawMimeType = part.inlineData.mimeType;
    displayName = part.inlineData.displayName;
    inlineImageData = part.inlineData.data;
  } else if (part.fileData?.mimeType && part.fileData?.fileUri) {
    rawMimeType = part.fileData.mimeType;
    displayName = part.fileData.displayName;
  } else {
    return null;
  }

  const mimeType = normalizeMediaMimeType(rawMimeType) ?? rawMimeType;
  if (mimeType.startsWith('image/')) {
    return modalities.image
      ? { part, mimeType, displayName, inlineImageData }
      : null;
  }
  if (mimeType === 'application/pdf') {
    return modalities.pdf ? { part, mimeType, displayName } : null;
  }
  if (mimeType.startsWith('video/')) {
    return modalities.video ? { part, mimeType, displayName } : null;
  }
  if (mimeType.startsWith('audio/')) {
    const resolved = resolveAudioMimeAndFormat(mimeType);
    // Mirror converter.ts's getAudioFormat: webm is textified rather than sent
    // as input_audio.
    return modalities.audio && resolved && resolved.format !== 'webm'
      ? { part, mimeType, displayName }
      : null;
  }
  return null;
}

function isContentObject(value: ContentUnion | PartUnion): value is Content {
  return (
    typeof value === 'object' &&
    value !== null &&
    'role' in value &&
    'parts' in value &&
    Array.isArray(value.parts)
  );
}

function collectWireMediaCandidates(
  contents: ContentListUnion | undefined,
  modalities: InputModalities,
): WireMediaCandidate[] {
  if (!contents) return [];
  const items = Array.isArray(contents) ? contents : [contents];
  const candidates: WireMediaCandidate[] = [];

  for (const item of items) {
    if (!isContentObject(item)) continue;
    // Mirror converter.ts: only user-side content and tool responses emit wire media.
    if (item.role === 'model') continue;

    for (const part of item.parts ?? []) {
      if (typeof part === 'string' || !part) continue;
      const direct = toWireMediaCandidate(part, modalities);
      if (direct) {
        candidates.push(direct);
      }
      if (part.functionResponse?.parts) {
        for (const nested of part.functionResponse.parts) {
          if (typeof nested === 'string' || !nested) continue;
          const nestedCandidate = toWireMediaCandidate(nested, modalities);
          if (nestedCandidate) {
            candidates.push(nestedCandidate);
          }
        }
      }
    }
  }

  return candidates;
}

function parsePositiveInt(raw: string): number {
  const value = Number.parseInt(raw.replace(/[,_]/g, ''), 10);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionsFilename(errorText: string, displayName: string): boolean {
  if (displayName.length < 4 || !displayName.includes('.')) return false;
  if (displayName.includes('/')) return false;
  // A trailing dot run ends the sentence, not the filename, so `bad.jpg.` still
  // names bad.jpg while `bad.jpg.gz` must not.
  const pattern = new RegExp(
    `(?:^|[^a-zA-Z0-9._-])${escapeRegExp(
      displayName,
    )}(?:$|[^a-zA-Z0-9._-]|\\.+(?![a-zA-Z0-9._-]))`,
    'i',
  );
  return pattern.test(errorText);
}

interface TextSpan {
  start: number;
  end: number;
}

/**
 * Split the `[.;()\n]`-bounded clause containing `index` into sub-clauses on
 * non-numeric commas and `and` separators that demarcate per-MIME clauses,
 * while keeping compound MIME lists (`image/gif and image/png`) and bare axis
 * pairs (`width and height`) intact.
 */
function splitMajorClauseSubClauses(
  text: string,
  index: number,
): { subClauses: TextSpan[]; currentIndex: number } {
  let majorStart = index;
  while (majorStart > 0 && !/[.;()\n]/.test(text[majorStart - 1]!)) {
    majorStart--;
  }
  let majorEnd = index;
  while (majorEnd < text.length && !/[.;()\n]/.test(text[majorEnd]!)) {
    majorEnd++;
  }
  const major = text.slice(majorStart, majorEnd);
  const subClauses: TextSpan[] = [];
  let segStart = 0;
  for (const sep of major.matchAll(/(?<!\d),(?!\d)|\band\b/gi)) {
    const sepStart = sep.index ?? 0;
    const sepEnd = sepStart + sep[0].length;
    const left = major.slice(0, sepStart);
    const right = major.slice(sepEnd);
    const leftIsMime = ENDS_WITH_MIME_RE.test(left);
    const rightIsMime = STARTS_WITH_MIME_RE.test(right);
    const isSplit =
      sep[0] === ','
        ? !(leftIsMime && rightIsMime)
        : leftIsMime !== rightIsMime;
    if (isSplit) {
      subClauses.push({
        start: majorStart + segStart,
        end: majorStart + sepStart,
      });
      segStart = sepEnd;
    }
  }
  subClauses.push({ start: majorStart + segStart, end: majorEnd });
  let currentIndex = subClauses.length - 1;
  for (let i = 0; i < subClauses.length; i++) {
    if (index <= subClauses[i]!.end) {
      currentIndex = i;
      break;
    }
  }
  return { subClauses, currentIndex };
}

function sliceSentence(text: string, index: number): string {
  let start = index;
  while (start > 0) {
    const ch = text[start - 1]!;
    if (ch === ';' || ch === '\n') break;
    if (ch === '.' && (start === text.length || /\s/.test(text[start]!))) break;
    start--;
  }
  let end = index;
  while (end < text.length) {
    const ch = text[end]!;
    if (ch === ';' || ch === '\n') break;
    if (ch === '.' && (end + 1 === text.length || /\s/.test(text[end + 1]!))) {
      break;
    }
    end++;
  }
  return text.slice(start, end);
}

interface ReportedDimensions extends ImageDimensions {
  mimeTypes?: ReadonlySet<string>;
  filenameClause: string;
}

/**
 * When a multi-media request fails with HTTP 400 and the provider error
 * identifies a strict subset of the request's media parts (by reported WxH
 * dimensions, pixel limit, MIME type, or filename), return those specific
 * `Part` references so the retry degrades only the offending part(s) and keeps
 * valid media intact. Returns `undefined` when all media should be degraded.
 */
export function selectRejectedMediaParts(
  contents: ContentListUnion | undefined,
  modalities: InputModalities,
  error: unknown,
): ReadonlySet<Part> | undefined {
  const candidates = collectWireMediaCandidates(contents, modalities);
  if (candidates.length <= 1) {
    return undefined;
  }

  const providerMessage = getRateLimitErrorDetails(error).providerMessage;
  const message = getErrorMessage(error);
  const rawErrorText =
    providerMessage && !message.includes(providerMessage)
      ? `${message} ${providerMessage}`
      : message;
  // Clause scans revisit the message for each match. Don't infer a subset
  // from a truncated diagnostic that may omit a second rejection.
  if (rawErrorText.length > MAX_SELECTOR_MESSAGE_LENGTH) return undefined;
  // Strip HTTP(S) URLs so path segments like `/thumbs/1024x768/shot.png` in
  // unrelated upstream fetch errors never condemn matching user images.
  const errorText = rawErrorText.replace(/https?:\/\/[^\s"'<>()]+/gi, ' ');
  if (!errorText.trim()) {
    return undefined;
  }

  const rejectedMimes = new Set<string>();
  const invalidMimes = new Set<string>();
  const rejectedTopTypes = new Set<string>();
  const allowedMimesByType = new Map<string, Set<string>>();
  for (const clause of errorText.split(/[.;()\n]+/)) {
    const mimeMatches = Array.from(clause.matchAll(MIME_TYPE_RE));
    if (mimeMatches.length === 0) continue;
    for (const match of mimeMatches) {
      const normalized =
        normalizeMediaMimeType(match[0]) ?? match[0].toLowerCase();
      const topType = normalized.split('/')[0]!;
      const before = clause.slice(0, match.index ?? 0);
      const after = clause.slice((match.index ?? 0) + match[0].length);
      const negativeAfter = after.match(
        /^\s*(?:is\s+)?(not\s+supported|unsupported|not\s+allowed|invalid)\b/i,
      )?.[1];
      // A WxH governed by a limit word states the provider's policy, not one
      // file's own measurement, so it must not cancel the format refusal.
      const isPerFileError = PER_FILE_ERROR_CUE.test(
        after
          .replace(
            /(?:\b(?:limit|max(?:imum)?|min(?:imum)?|exceed\w*|up to|at most|at least)\b|<=?|>=?)[^.\n;,]{0,48}?\b\d{1,6}\s*[x×]\s*\d{1,6}\b/gi,
            ' ',
          )
          .replace(
            /\b\d{1,6}\s*[x×]\s*\d{1,6}\b\s*(?:(?:px|pixels?)\b\s*)?(?:or\s+(?:smaller|less|fewer|below|under|larger|bigger|greater|more|above)|at\s+(?:most|least)|max(?:imum)?|min(?:imum)?|limit|(?:is|are)\s+(?:the\s+)?(?:max(?:imum)?|min(?:imum)?|upper\s+limit|limit))\b/gi,
            ' ',
          ),
      );
      let lastNegIdx = -1;
      for (const neg of before.matchAll(
        /\b(?:unsupported|invalid|not\s+supported|not\s+allowed|disallowed|rejected)\b/gi,
      )) {
        lastNegIdx = neg.index ?? lastNegIdx;
      }
      let lastAllowIdx = -1;
      for (const allow of before.matchAll(
        /\b(?:(?<!not\s+)supported|(?<!not\s+)allowed|valid|accepted|only|must\s+be|expected|convert\s+to|use)\b/gi,
      )) {
        lastAllowIdx = allow.index ?? lastAllowIdx;
      }
      const hasAllowAfter =
        /\b(?:are|is)\s+(?:supported|allowed|accepted)\b/i.test(after);
      const isAllowListCue =
        !negativeAfter &&
        (lastAllowIdx > lastNegIdx || (lastNegIdx === -1 && hasAllowAfter));
      if (isAllowListCue) {
        const allowSegment =
          lastAllowIdx >= 0 ? before.slice(lastAllowIdx) : clause;
        if (
          /\b(?:supported|allowed|valid|accepted|only|must\s+be|expected)\b/i.test(
            allowSegment,
          ) ||
          hasAllowAfter
        ) {
          let allowed = allowedMimesByType.get(topType);
          if (!allowed) {
            allowed = new Set<string>();
            allowedMimesByType.set(topType, allowed);
          }
          allowed.add(normalized);
        }
      } else if (!isPerFileError && (negativeAfter || lastNegIdx >= 0)) {
        // "Invalid" can refer to one file (even when prose like "image data
        // for" separates it from the MIME). Resolve it after all size and
        // filename matches, even when the limit is in a separate clause.
        const lastNegIsInvalid =
          lastNegIdx >= 0 && /^invalid\b/i.test(before.slice(lastNegIdx));
        const invalidMime = negativeAfter
          ? negativeAfter.toLowerCase() === 'invalid' &&
            (lastNegIdx < 0 || lastNegIsInvalid)
          : lastNegIsInvalid;
        if (invalidMime) {
          invalidMimes.add(normalized);
        } else {
          rejectedMimes.add(normalized);
        }
        rejectedTopTypes.add(topType);
      }
    }
  }

  const collectScopedMimes = (span: TextSpan): Set<string> => {
    const clauseMimes = new Set<string>();
    for (const mimeMatch of errorText
      .slice(span.start, span.end)
      .matchAll(MIME_TYPE_RE)) {
      const normalized =
        normalizeMediaMimeType(mimeMatch[0]) ?? mimeMatch[0].toLowerCase();
      const topType = normalized.split('/')[0]!;
      const isOnlyAllowListed =
        allowedMimesByType.get(topType)?.has(normalized) &&
        !rejectedMimes.has(normalized) &&
        !invalidMimes.has(normalized);
      if (!isOnlyAllowListed) {
        clauseMimes.add(normalized);
      }
    }
    return clauseMimes;
  };

  const extractClauseMimeTypes = (
    subClauses: readonly TextSpan[],
    currentIndex: number,
  ): ReadonlySet<string> | undefined => {
    for (let i = currentIndex; i >= 0; i--) {
      const clauseMimes = collectScopedMimes(subClauses[i]!);
      if (clauseMimes.size > 0) {
        return clauseMimes;
      }
    }
    return undefined;
  };

  const areaPixelLimits: AreaPixelLimit[] = [];
  const edgePixelLimits: EdgePixelLimit[] = [];
  const fallbackAreaLimits: FallbackAreaLimit[] = [];
  const limitMatchesByNumEnd = new Map<
    number,
    { start: number; end: number; limit: number }
  >();
  for (const regex of [
    /(?:limit|max(?:imum)?|exceed\w*|up to|at most)\b[^.\n;,]*?\b(\d[\d,_]*)\s*(?:pixels?|px)\b/gi,
    /\b(\d[\d,_]*)\s*(?:pixels?|px)\b[^.\n;,]*?\b(?:limit|max(?:imum)?)\b/gi,
    /(?:limit|max(?:imum)?|exceed\w*|up to|at most)\b[^.\n;,]*?\b(?:width|height)\b(?:\s*(?:of|is|:|<=?))?\s*(\d[\d,_]*)\b(?!\s*(?:[x×]|bytes?|kb|mb|gb|kib|mib|gib|%|ms|sec|seconds?)\b)/gi,
    /\b(?:width|height)\b[^.\n;,]*?\b(?:limit|max(?:imum)?|exceed\w*|up to|at most)\b(?:\s*(?:of|is|:|<=?))?\s*(\d[\d,_]*)\b(?!\s*(?:[x×]|bytes?|kb|mb|gb|kib|mib|gib|%|ms|sec|seconds?)\b)/gi,
  ]) {
    for (const match of errorText.matchAll(regex)) {
      const limit = parsePositiveInt(match[1]!);
      if (limit <= 0) continue;
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const numOffset = match[0].lastIndexOf(match[1]!);
      const numEnd = start + numOffset + match[1]!.length;
      if (!limitMatchesByNumEnd.has(numEnd)) {
        limitMatchesByNumEnd.set(numEnd, { start, end, limit });
      }
    }
  }
  const orderedLimitMatches = Array.from(limitMatchesByNumEnd.values()).sort(
    (a, b) => a.start - b.start,
  );
  let prevLimitEnd = 0;
  for (const { start, end, limit } of orderedLimitMatches) {
    const { subClauses, currentIndex } = splitMajorClauseSubClauses(
      errorText,
      start,
    );
    const windowStart = Math.max(subClauses[currentIndex]!.start, prevLimitEnd);
    const segment = errorText.slice(windowStart, end);
    prevLimitEnd = Math.max(prevLimitEnd, end);
    const mimeTypes = extractClauseMimeTypes(subClauses, currentIndex);
    const area = /\b(?:area|total)\b/i.test(segment);
    // An explicit axis word pins the cap to a side and outranks area wording
    // ("total width 2048 pixels"); a bare "dimensions" is generic and only
    // implies an edge cap when the magnitude fits a single edge.
    const edge =
      /\b(?:width|height|edge|side)\b/i.test(segment) ||
      (!area &&
        limit <= MAX_SINGLE_EDGE_PIXEL_LIMIT &&
        /\bdimensions?\b/i.test(segment));
    if (edge || (!area && limit <= MAX_SINGLE_EDGE_PIXEL_LIMIT)) {
      if (!edge) {
        fallbackAreaLimits.push({
          limit,
          mimeTypes,
          matchedAsEdge: false,
          areaCandidates: new Set(),
        });
      }
      const byWidth = /\bwidth\b/i.test(segment);
      const byHeight = /\bheight\b/i.test(segment);
      edgePixelLimits.push({
        limit,
        axis: byWidth === byHeight ? 'both' : byWidth ? 'width' : 'height',
        mimeTypes,
      });
      // A single maximum can govern both axes ("max width … and height …").
      if (byWidth !== byHeight) {
        const next = errorText
          .slice(end)
          .match(
            /^\s*(?:and|,)\s*(width|height)\s+(\d[\d,_]*)\s*(?:pixels?|px)\b/i,
          );
        if (next) {
          const axis = next[1]!.toLowerCase() === 'width' ? 'width' : 'height';
          const cap = parsePositiveInt(next[2]!);
          if (cap > 0 && (axis === 'width') !== byWidth) {
            edgePixelLimits.push({ limit: cap, axis, mimeTypes });
          }
        }
      }
    } else {
      areaPixelLimits.push({ limit, mimeTypes });
    }
  }

  const reportedDims: ReportedDimensions[] = [];
  const maxDimLimits: ScopedImageDimensions[] = [];
  const minDimLimits: ScopedImageDimensions[] = [];
  for (const match of errorText.matchAll(
    /\b(\d{1,6})\s*[x×]\s*(\d{1,6})\b/gi,
  )) {
    const width = parsePositiveInt(match[1]!);
    const height = parsePositiveInt(match[2]!);
    if (width <= 0 || height <= 0) continue;
    const matchIndex = match.index ?? 0;
    const { subClauses, currentIndex } = splitMajorClauseSubClauses(
      errorText,
      matchIndex,
    );
    const currentSubClause = subClauses[currentIndex]!;
    const prefix = errorText.slice(currentSubClause.start, matchIndex);
    const suffix = errorText.slice(
      matchIndex + match[0].length,
      currentSubClause.end,
    );
    const mimeTypes = extractClauseMimeTypes(subClauses, currentIndex);
    if (
      /(?:(?:limit|max(?:imum)?|exceed\w*|up to|at most)\b|<=?)[^.\n;,]*$/i.test(
        prefix,
      ) ||
      MAX_DIM_SUFFIX_RE.test(suffix)
    ) {
      maxDimLimits.push({ width, height, mimeTypes });
    } else if (
      /(?:(?:min(?:imum)?|at least)\b|>=?)[^.\n;,]*$/i.test(prefix) ||
      MIN_DIM_SUFFIX_RE.test(suffix)
    ) {
      minDimLimits.push({ width, height, mimeTypes });
    } else {
      reportedDims.push({
        width,
        height,
        mimeTypes,
        filenameClause: sliceSentence(errorText, matchIndex),
      });
    }
  }

  // Dimensions the provider states beside a filename it named describe that
  // file; they must not also condemn an unrelated part of the same size
  // (including when the named part is a fileData reference without inline bytes).
  const namedCandidates = candidates.filter(
    (candidate) =>
      candidate.displayName &&
      mentionsFilename(errorText, candidate.displayName),
  );
  const namedDims: ImageDimensions[] = [];
  if (reportedDims.length > 0) {
    for (const candidate of namedCandidates) {
      if (candidate.inlineImageData) {
        const dims = parseBase64ImageDimensions(candidate.inlineImageData);
        if (dims) namedDims.push(dims);
      }
    }
  }
  const unattributedDims = reportedDims.filter(
    (reported) =>
      !namedCandidates.some(
        (candidate) =>
          candidate.displayName &&
          mentionsFilename(reported.filenameClause, candidate.displayName),
      ) &&
      !namedDims.some(
        (named) =>
          (named.width === reported.width &&
            named.height === reported.height) ||
          (named.width === reported.height && named.height === reported.width),
      ),
  );
  // An explicit per-axis cap tells us which orientation the reported WxH is in,
  // so the transposed reading must not condemn the mirror-sized sibling too.
  const orientationPinned =
    maxDimLimits.length > 0 ||
    minDimLimits.length > 0 ||
    edgePixelLimits.some(({ axis }) => axis !== 'both');

  const needsImageDims =
    unattributedDims.length > 0 ||
    maxDimLimits.length > 0 ||
    minDimLimits.length > 0 ||
    edgePixelLimits.length > 0 ||
    areaPixelLimits.length > 0;
  const matched = new Set<Part>();
  const matchesMimeScope = (
    mimeTypes: ReadonlySet<string> | undefined,
    mimeType: string,
  ): boolean => !mimeTypes || mimeTypes.has(mimeType);

  for (const candidate of candidates) {
    const topType = candidate.mimeType.split('/')[0]!;
    if (rejectedMimes.has(candidate.mimeType)) {
      matched.add(candidate.part);
    } else {
      const allowedForType = allowedMimesByType.get(topType);
      if (
        !rejectedTopTypes.has(topType) &&
        allowedForType &&
        allowedForType.size > 0 &&
        !allowedForType.has(candidate.mimeType)
      ) {
        matched.add(candidate.part);
      } else if (
        candidate.displayName &&
        mentionsFilename(errorText, candidate.displayName)
      ) {
        matched.add(candidate.part);
      }
    }
    const alreadyMatched = matched.has(candidate.part);
    if (
      needsImageDims &&
      candidate.inlineImageData &&
      (!alreadyMatched || fallbackAreaLimits.length > 0)
    ) {
      const dims = parseBase64ImageDimensions(candidate.inlineImageData);
      if (dims) {
        // Record edge violations even for candidates already matched by name
        // or MIME; otherwise an ambiguous small cap is re-read as an area cap
        // and condemns valid siblings too.
        for (const fallback of fallbackAreaLimits) {
          if (!matchesMimeScope(fallback.mimeTypes, candidate.mimeType)) {
            continue;
          }
          if (dims.width > fallback.limit || dims.height > fallback.limit) {
            fallback.matchedAsEdge = true;
          } else if (
            !alreadyMatched &&
            dims.width * dims.height > fallback.limit
          ) {
            fallback.areaCandidates.add(candidate.part);
          }
        }
        if (alreadyMatched) {
          continue;
        }
        const matchesReported = unattributedDims.some(
          (reported) =>
            matchesMimeScope(reported.mimeTypes, candidate.mimeType) &&
            ((dims.width === reported.width &&
              dims.height === reported.height) ||
              (!orientationPinned &&
                dims.width === reported.height &&
                dims.height === reported.width)),
        );
        const exceedsDimLimit = maxDimLimits.some(
          (limit) =>
            matchesMimeScope(limit.mimeTypes, candidate.mimeType) &&
            (dims.width > limit.width || dims.height > limit.height),
        );
        const belowMinDimLimit = minDimLimits.some(
          (limit) =>
            matchesMimeScope(limit.mimeTypes, candidate.mimeType) &&
            (dims.width < limit.width || dims.height < limit.height),
        );
        const exceedsEdgeLimit = edgePixelLimits.some(
          ({ limit, axis, mimeTypes }) =>
            matchesMimeScope(mimeTypes, candidate.mimeType) &&
            ((axis !== 'height' && dims.width > limit) ||
              (axis !== 'width' && dims.height > limit)),
        );
        const exceedsAreaLimit = areaPixelLimits.some(
          ({ limit, mimeTypes }) =>
            matchesMimeScope(mimeTypes, candidate.mimeType) &&
            dims.width * dims.height > limit,
        );
        if (
          matchesReported ||
          exceedsDimLimit ||
          belowMinDimLimit ||
          exceedsEdgeLimit ||
          exceedsAreaLimit
        ) {
          matched.add(candidate.part);
        }
      }
    }
  }

  // Only treat an unqualified small pixel cap as an area limit when no image
  // violated it as an edge limit; when that holds, union any area offenders
  // with explicit matches so they do not stay on the wire.
  for (const fallback of fallbackAreaLimits) {
    if (!fallback.matchedAsEdge) {
      for (const part of fallback.areaCandidates) {
        matched.add(part);
      }
    }
  }

  if (invalidMimes.size) {
    for (const { mimeType, part } of candidates) {
      if (matched.has(part)) invalidMimes.delete(mimeType);
    }
    for (const { mimeType, part } of candidates) {
      if (invalidMimes.has(mimeType)) matched.add(part);
    }
  }

  return matched.size > 0 && matched.size < candidates.length
    ? matched
    : undefined;
}
