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

export interface ImageDimensions {
  width: number;
  height: number;
}

/** A "2048 pixels" style cap; `axis` records which edge it constrains. */
interface EdgePixelLimit {
  limit: number;
  axis: 'width' | 'height' | 'both';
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
 * A provider message is an arbitrary upstream string (see
 * retryErrorClassification.ts), and a gateway that echoes request headers into
 * its 400 body would otherwise carry the caller's own API key into the model
 * context and the persisted transcript.
 */
function redactEchoedCredentials(message: string): string {
  return (
    message
      // A gateway may echo headers as a JSON dump, so quoting is allowed on both
      // the key and the value and a quoted value stops at its closing quote.
      .replace(
        /\b(authorization|proxy-authorization|x-api-key|api[-_]?key)(["']?\s*[:=]\s*["']?)(?:[a-z][\w.+-]*\s+)?[^"',;)\s]+/gi,
        '$1$2<redacted>',
      )
      // A bare `Bearer` still carries a secret with no `sk-` prefix to key on;
      // requiring a digit or a dot keeps ordinary prose ("Bearer authentication")
      // readable.
      .replace(
        /\b(bearer)\s+(?=[\w.~+/=-]*[0-9.])[\w.~+/=-]{16,}/gi,
        '$1 <redacted>',
      )
      .replace(/\bsk-[a-z0-9_-]{16,}\b/gi, '<redacted>')
  );
}

/**
 * Redact and bound a provider HTTP 400 error so it can be surfaced safely in
 * an in-band placeholder without leaking credentials or flooding context.
 */
export function formatMediaRejectionReason(error: unknown): string {
  const redacted = redactProxyError(error);
  const base = getErrorMessage(redacted)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^400\s+/, '');
  const providerMessage = getRateLimitErrorDetails(redacted)
    .providerMessage?.replace(/\s+/g, ' ')
    .trim();
  const combined =
    providerMessage && !base.includes(providerMessage)
      ? base
        ? `${base}: ${providerMessage}`
        : providerMessage
      : base;
  const cleaned = redactEchoedCredentials(redactProxyCredentials(combined));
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
  const pattern = new RegExp(
    `(?:^|[^a-zA-Z0-9._-])${escapeRegExp(displayName)}(?:$|[^a-zA-Z0-9._-])`,
    'i',
  );
  return pattern.test(errorText);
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
  const errorText = providerMessage
    ? `${getErrorMessage(error)} ${providerMessage}`
    : getErrorMessage(error);
  if (!errorText) {
    return undefined;
  }

  const reportedDims: ImageDimensions[] = [];
  const maxDimLimits: ImageDimensions[] = [];
  for (const match of errorText.matchAll(
    /\b(\d{1,6})\s*[x×]\s*(\d{1,6})\b/gi,
  )) {
    const width = parsePositiveInt(match[1]!);
    const height = parsePositiveInt(match[2]!);
    if (width <= 0 || height <= 0) continue;
    const prefixStart = Math.max(0, (match.index ?? 0) - 32);
    const prefix = errorText.slice(prefixStart, match.index ?? 0);
    if (
      /(?:(?:limit|max(?:imum)?|exceed\w*|up to|at most)\b|<=?)[^.\n;]*$/i.test(
        prefix,
      )
    ) {
      maxDimLimits.push({ width, height });
    } else {
      reportedDims.push({ width, height });
    }
  }

  const areaPixelLimits: number[] = [];
  const edgePixelLimits: EdgePixelLimit[] = [];
  let fallbackAreaLimit = Infinity;
  for (const regex of [
    /(?:limit|max(?:imum)?|exceed\w*|up to|at most)\b[^.\n;]*?\b(\d[\d,_]*)\s*(?:pixels?|px)\b/gi,
    /\b(\d[\d,_]*)\s*(?:pixels?|px)\b[^.\n;]*?\b(?:limit|max(?:imum)?)\b/gi,
  ]) {
    for (const match of errorText.matchAll(regex)) {
      const limit = parsePositiveInt(match[1]!);
      if (limit <= 0) continue;
      const clauseStart = Math.max(
        errorText.lastIndexOf('.', match.index ?? 0),
        errorText.lastIndexOf(';', match.index ?? 0),
        errorText.lastIndexOf('\n', match.index ?? 0),
      );
      const clause = errorText.slice(
        clauseStart + 1,
        (match.index ?? 0) + match[0].length,
      );
      const edge = /\b(?:width|height|dimensions?|edge|side)\b/i.test(clause);
      const area = /\b(?:area|total)\b/i.test(clause);
      if (edge || (!area && limit <= MAX_SINGLE_EDGE_PIXEL_LIMIT)) {
        if (!edge) fallbackAreaLimit = Math.min(fallbackAreaLimit, limit);
        const byWidth = /\bwidth\b/i.test(clause);
        const byHeight = /\bheight\b/i.test(clause);
        edgePixelLimits.push({
          limit,
          axis: byWidth === byHeight ? 'both' : byWidth ? 'width' : 'height',
        });
      } else {
        areaPixelLimits.push(limit);
      }
    }
  }

  const widthLimits = edgePixelLimits.filter(({ axis }) => axis === 'width');
  const rejectedMimes = new Set<string>();
  const invalidWidthMimes = new Set<string>();
  const rejectedTopTypes = new Set<string>();
  const allowedMimesByType = new Map<string, Set<string>>();
  for (const clause of errorText.split(/[.;()\n]+/)) {
    const mimeMatches = Array.from(
      clause.matchAll(/\b(?:image|audio|video|application)\/[a-z0-9.+-]+\b/gi),
    );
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
      const isPerFileError = PER_FILE_ERROR_CUE.test(after);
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
        // The provider can put the width limit in a separate sentence.
        // Only defer "invalid", never an explicit refusal of the format.
        const invalidMime = negativeAfter
          ? negativeAfter.toLowerCase() === 'invalid' &&
            (lastNegIdx < 0 || /^invalid\b/i.test(before.slice(lastNegIdx)))
          : /\binvalid\s*$/i.test(before);
        if (invalidMime && widthLimits.length > 0) {
          invalidWidthMimes.add(normalized);
        } else {
          rejectedMimes.add(normalized);
        }
        rejectedTopTypes.add(topType);
      }
    }
  }

  // Dimensions the provider states beside a filename it named describe that
  // file; they must not also condemn an unrelated part of the same size.
  const namedDims: ImageDimensions[] = [];
  if (reportedDims.length > 0) {
    for (const candidate of candidates) {
      if (
        candidate.displayName &&
        candidate.inlineImageData &&
        mentionsFilename(errorText, candidate.displayName)
      ) {
        const dims = parseBase64ImageDimensions(candidate.inlineImageData);
        if (dims) namedDims.push(dims);
      }
    }
  }
  const unattributedDims = reportedDims.filter(
    (reported) =>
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
    edgePixelLimits.some(({ axis }) => axis !== 'both');

  const needsImageDims =
    unattributedDims.length > 0 ||
    maxDimLimits.length > 0 ||
    edgePixelLimits.length > 0 ||
    areaPixelLimits.length > 0;
  const matched = new Set<Part>();
  const areaFallback = new Set<Part>();

  for (const candidate of candidates) {
    const topType = candidate.mimeType.split('/')[0]!;
    if (rejectedMimes.has(candidate.mimeType)) {
      matched.add(candidate.part);
      continue;
    }
    const allowedForType = allowedMimesByType.get(topType);
    if (
      !rejectedTopTypes.has(topType) &&
      allowedForType &&
      allowedForType.size > 0 &&
      !allowedForType.has(candidate.mimeType)
    ) {
      matched.add(candidate.part);
      continue;
    }
    if (
      candidate.displayName &&
      mentionsFilename(errorText, candidate.displayName)
    ) {
      matched.add(candidate.part);
      if (!invalidWidthMimes.has(candidate.mimeType)) continue;
    }
    if (needsImageDims && candidate.inlineImageData) {
      const dims = parseBase64ImageDimensions(candidate.inlineImageData);
      if (dims) {
        const matchesReported = unattributedDims.some(
          (reported) =>
            (dims.width === reported.width &&
              dims.height === reported.height) ||
            (!orientationPinned &&
              dims.width === reported.height &&
              dims.height === reported.width),
        );
        const exceedsDimLimit = maxDimLimits.some(
          (limit) => dims.width > limit.width || dims.height > limit.height,
        );
        const exceedsEdgeLimit = edgePixelLimits.some(
          ({ limit, axis }) =>
            (axis !== 'height' && dims.width > limit) ||
            (axis !== 'width' && dims.height > limit),
        );
        const exceedsAreaLimit = areaPixelLimits.some(
          (limit) => dims.width * dims.height > limit,
        );
        if (
          invalidWidthMimes.has(candidate.mimeType) &&
          widthLimits.some(({ limit }) => dims.width > limit)
        ) {
          invalidWidthMimes.delete(candidate.mimeType);
        }
        if (dims.width * dims.height > fallbackAreaLimit) {
          areaFallback.add(candidate.part);
        }
        if (
          matchesReported ||
          exceedsDimLimit ||
          exceedsEdgeLimit ||
          exceedsAreaLimit
        ) {
          matched.add(candidate.part);
        }
      }
    }
  }

  if (invalidWidthMimes.size) {
    for (const { mimeType, part } of candidates) {
      if (invalidWidthMimes.has(mimeType)) matched.add(part);
    }
  }

  // Preserve explicit matches and prefer an edge violation when possible.
  const rejected = matched.size ? matched : areaFallback;
  return rejected.size > 0 && rejected.size < candidates.length
    ? rejected
    : undefined;
}
