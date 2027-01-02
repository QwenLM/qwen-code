/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import type { ChatCompressionSettings } from '../config/config.js';
import type { InputModalities } from '../core/contentGenerator.js';
import { VISUAL_PIXELS_PER_TOKEN } from '../omni/estimation.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
  TASK_NOTIFICATION_CLOSE,
  TASK_NOTIFICATION_OPEN,
} from '../core/environmentContext.js';
import {
  getFunctionResponseParts,
  USER_PROMPT_SUBMIT_CONTEXT_CLOSE,
  USER_PROMPT_SUBMIT_CONTEXT_OPEN,
} from '../utils/transcript-records.js';
import { parseImageDimensions } from '../utils/image-dimensions.js';
import { AuthType } from '../utils/auth-type.js';
import { isResponsesReasoningSignature } from '../utils/thoughtUtils.js';
import {
  resolveResponsesReasoningReplay,
  resolveResponsesWireDialect,
} from '../core/openaiResponsesContentGenerator/responses-dialect.js';

export { getFunctionResponseParts };

/**
 * Prepares `historyToCompress` for the side-query summary model by
 * stripping inline media. `inlineData` / `fileData` parts are replaced
 * with a short `[image: <mime>]` / `[document: <mime>]` placeholder —
 * the summary model usually cannot interpret raw base64 anyway, and
 * shipping the bytes inflates the side-query payload.
 *
 * The function never mutates the input; it returns a fresh `Content[]`
 * (or the identity-equal input when no changes were made).
 */

export const DEFAULT_IMAGE_TOKEN_ESTIMATE = 1600;

/**
 * Lower bound on the resolution-derived image charge, in tokens. The
 * patch-grid quotient bills a 32×32 icon 1 token, but providers that
 * price small images at a flat minimum charge far more (Gemini: 258 for
 * any image up to 384 px), and the derived charge reaches the send-path
 * clamp in `llm-chat.ts`, whose `prompt + max_tokens ≤ window` invariant
 * only an under-count breaks.
 */
const MIN_IMAGE_TOKEN_ESTIMATE = 258;

/**
 * Generic char/token conversion factor (claude-code's canonical heuristic).
 * Exported so adjacent estimators (`tokenEstimation.ts`'s `CHARS_PER_TOKEN`)
 * stay programmatically linked — if this ever moves, both sites move
 * together rather than drifting silently.
 */
export const TOKEN_TO_CHAR_RATIO = 4;
const DEFAULT_MIME = 'application/octet-stream';

/**
 * Strip characters that could break out of the placeholder envelope or
 * inject prompt-shaped content into the summary side-query. MCP tools
 * surface `mimeType` from arbitrary servers; an adversarial server
 * could craft something like `image/png]\n\n[SYSTEM: …` and have it
 * appear verbatim in the slimmed prompt.
 */
export function sanitizeMimeForPlaceholder(mime: string): string {
  return mime
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[[\]]/g, '')
    .trim()
    .slice(0, 128);
}

/**
 * Placeholder templates. Centralized so the slimming module, the
 * char-counter, and any future consumer agree on the exact wire format
 * the summary model will see.
 */
const imagePlaceholder = (mime: string): string =>
  `[image: ${sanitizeMimeForPlaceholder(mime)}]`;
const documentPlaceholder = (mime: string): string =>
  `[document: ${sanitizeMimeForPlaceholder(mime)}]`;

export interface ResolvedSlimmingConfig {
  imageTokenEstimate: number;
}

/**
 * Resolves slimming-related knobs in priority order: env > settings >
 * default. Invalid (non-finite or out-of-range) values fall through to
 * the next source.
 */
export function resolveSlimmingConfig(
  settings: ChatCompressionSettings | undefined,
): ResolvedSlimmingConfig {
  return {
    imageTokenEstimate: resolveNumber(
      process.env['QWEN_IMAGE_TOKEN_ESTIMATE'],
      settings?.imageTokenEstimate,
      DEFAULT_IMAGE_TOKEN_ESTIMATE,
      { minInclusive: 1 },
    ),
  };
}

function resolveNumber(
  envValue: string | undefined,
  settingsValue: number | undefined,
  defaultValue: number,
  {
    integer = false,
    minInclusive,
  }: { integer?: boolean; minInclusive: number },
): number {
  const isValid = (value: number) =>
    Number.isFinite(value) &&
    (!integer || Number.isSafeInteger(value)) &&
    value >= minInclusive;

  if (envValue !== undefined && envValue !== '') {
    const trimmed = envValue.trim();
    if (integer && !/^\d+$/.test(trimmed)) {
      return settingsValue !== undefined && isValid(settingsValue)
        ? settingsValue
        : defaultValue;
    }
    const parsed = Number(trimmed);
    if (isValid(parsed)) {
      return parsed;
    }
  }
  if (settingsValue !== undefined && isValid(settingsValue)) {
    return settingsValue;
  }
  return defaultValue;
}

export const DEFAULT_MAX_RECENT_FILES = 5;
export const DEFAULT_MAX_RECENT_IMAGES = 3;
export const DEFAULT_SCREENSHOT_TRIGGER_ENABLED = true;
export const DEFAULT_SCREENSHOT_TRIGGER_THRESHOLD = 20;
export const DEFAULT_IMAGE_PAYLOAD_THRESHOLD = 20;
/** Staged compaction chunk size: 0 = sized from the receiving window. */
export const DEFAULT_COMPACTION_CHUNK_TOKENS = 0;

/**
 * `chunkTokens` in priority order env > settings > default. `-1` turns staged
 * compaction off; `0` (the default) sizes chunks from the window; any other
 * value is a non-negative integer chunk size.
 */
function resolveChunkTokens(
  envValue: string | undefined,
  settingsValue: number | undefined,
): number {
  if (
    envValue?.trim() === '-1' ||
    (!envValue?.trim() && settingsValue === -1)
  ) {
    return -1;
  }
  return resolveNumber(
    envValue,
    settingsValue,
    DEFAULT_COMPACTION_CHUNK_TOKENS,
    {
      integer: true,
      minInclusive: 0,
    },
  );
}

export interface ResolvedCompactionTuning {
  /** Recent files restored after compaction (0 = restore none). */
  maxRecentFiles: number;
  /** Recent images restored after compaction (0 = restore none). */
  maxRecentImages: number;
  /** Whether tool-image accumulation can trigger auto-compaction. */
  enableScreenshotTrigger: boolean;
  /** Tool-image count at or above which the trigger fires (≥ 1). */
  screenshotTriggerThreshold: number;
  /**
   * Inline image count at or above which historical image payloads
   * are replaced with text references and only recent images are
   * reattached. Below this threshold images stay in-place untouched.
   */
  imagePayloadThreshold: number;
  /**
   * Chunk size for staged compaction: 0 = sized from the receiving model's
   * window, -1 = staged compaction off. See `ChatCompressionSettings.chunkTokens`.
   */
  chunkTokens: number;
}

/**
 * Resolves the post-compact retention + screenshot-trigger knobs in
 * priority order env > settings > default. Count-like fields require
 * integer values because downstream collectors compare against integer
 * lengths.
 *
 * The screenshot trigger counts only images nested in
 * `functionResponse.parts` (tool results). Compaction replaces those with
 * the summary, and the surviving images are re-embedded as TOP-LEVEL parts
 * in the restoration block — which the counter ignores. So compaction
 * always resets the tool-image count to ~0 and the trigger cannot
 * immediately re-fire, independent of `maxRecentImages`.
 */
export function resolveCompactionTuning(
  settings: ChatCompressionSettings | undefined,
): ResolvedCompactionTuning {
  return {
    maxRecentFiles: resolveNumber(
      process.env['QWEN_COMPACT_MAX_RECENT_FILES'],
      settings?.maxRecentFilesToRetain,
      DEFAULT_MAX_RECENT_FILES,
      { integer: true, minInclusive: 0 },
    ),
    maxRecentImages: resolveNumber(
      process.env['QWEN_COMPACT_MAX_RECENT_IMAGES'],
      settings?.maxRecentImagesToRetain,
      DEFAULT_MAX_RECENT_IMAGES,
      { integer: true, minInclusive: 0 },
    ),
    enableScreenshotTrigger: resolveBoolean(
      process.env['QWEN_COMPACT_SCREENSHOT_TRIGGER'],
      settings?.enableScreenshotTrigger,
      DEFAULT_SCREENSHOT_TRIGGER_ENABLED,
    ),
    screenshotTriggerThreshold: resolveNumber(
      process.env['QWEN_COMPACT_SCREENSHOT_THRESHOLD'],
      settings?.screenshotTriggerThreshold,
      DEFAULT_SCREENSHOT_TRIGGER_THRESHOLD,
      { integer: true, minInclusive: 1 },
    ),
    imagePayloadThreshold: resolveNumber(
      process.env['QWEN_IMAGE_PAYLOAD_THRESHOLD'],
      settings?.imagePayloadThreshold,
      DEFAULT_IMAGE_PAYLOAD_THRESHOLD,
      { integer: true, minInclusive: 1 },
    ),
    chunkTokens: resolveChunkTokens(
      process.env['QWEN_COMPACT_CHUNK_TOKENS'],
      settings?.chunkTokens,
    ),
  };
}

/**
 * Resolves a boolean knob in priority order env > settings > default.
 * Accepts `1`/`true` and `0`/`false` (case-sensitive, matching the
 * existing `getEmitToolUseSummaries` convention); any other env string
 * is ignored so a typo falls through rather than silently flipping the
 * flag.
 */
function resolveBoolean(
  envValue: string | undefined,
  settingsValue: boolean | undefined,
  defaultValue: boolean,
): boolean {
  if (envValue === '1' || envValue === 'true') return true;
  if (envValue === '0' || envValue === 'false') return false;
  if (typeof settingsValue === 'boolean') return settingsValue;
  return defaultValue;
}

/**
 * Whether `part.thoughtSignature` is actually transmitted on the wire for
 * `authType`. Matches each protocol converter's outgoing replay rules so
 * cross-route token estimation and cold-compaction slimming never bill or
 * preserve opaque signatures that the target wire format drops.
 */
function isOpenAiWireSilentThought(part: Part, authType?: AuthType): boolean {
  switch (authType) {
    case AuthType.USE_OPENAI:
    case AuthType.QWEN_OAUTH:
    case AuthType.QWEN_SUBSCRIPTION:
    case AuthType.USE_OPENAI_RESPONSES:
      // These converters emit nothing for a thought part without non-empty
      // text once its unsent signature is removed.
      return typeof part.text !== 'string' || part.text.length === 0;
    default:
      return false;
  }
}

export function isThoughtSignatureSentOnWire(
  part: Part,
  authType?: AuthType,
  baseUrl?: string,
): boolean {
  if (
    typeof part.thoughtSignature !== 'string' ||
    part.thoughtSignature.length === 0
  ) {
    return false;
  }
  switch (authType) {
    case undefined:
      return true;
    case AuthType.USE_OPENAI:
    case AuthType.QWEN_OAUTH:
    case AuthType.QWEN_SUBSCRIPTION:
      // OpenAI Chat Completions only forwards thoughtSignature on functionCall
      // parts (Gemini-via-OpenAI replay, #16270); thought parts drop it.
      return Boolean(part.functionCall);
    case AuthType.USE_OPENAI_RESPONSES:
      return (
        resolveResponsesReasoningReplay(
          part,
          resolveResponsesWireDialect(baseUrl),
        ).mode !== 'none'
      );
    case AuthType.USE_ANTHROPIC:
      return Boolean(
        'text' in part &&
          part.thought &&
          !isResponsesReasoningSignature(part.thoughtSignature),
      );
    case AuthType.USE_GEMINI:
    case AuthType.USE_VERTEX_AI:
      return !isResponsesReasoningSignature(part.thoughtSignature);
    default:
      return true;
  }
}

/**
 * Approximate char count for a single `Part`, used by
 * `estimateContentChars` and by the slimming module's own budget
 * accounting. Binary parts never bill their base64 length, which would
 * skew compression size estimation and token-budget math: a parseable
 * static image header is charged by resolution, floored at
 * `MIN_IMAGE_TOKEN_ESTIMATE`, and everything else carries the configured
 * flat estimate. `imageTokenFloor` (as the transport guard passes) is a
 * LOWER BOUND on top of that — `max(charge, floor)` — not a branch back
 * to flat: a 4K image still bills its 4050 resolution tokens even with
 * the 1600 floor.
 */
export function estimatePartChars(
  part: Part,
  imageTokenEstimate: number,
  imageTokenFloor?: number,
  authType?: AuthType,
  baseUrl?: string,
): number {
  // A thought's signature is replayed beside its payload when the target wire
  // protocol forwards it, so count it only when sent on the wire (#9455).
  const sigChars = isThoughtSignatureSentOnWire(part, authType, baseUrl)
    ? (part.thoughtSignature?.length ?? 0)
    : 0;
  if (part.inlineData || part.fileData) {
    let tokens = estimateInlineImageTokens(part, imageTokenEstimate);
    // The transport guard prices kept images at no less than the resolved
    // flat estimate: the resolution charge can be LOWER than what the
    // provider actually transports, and under-subtracting there is the
    // non-retryable 400 this budget exists to prevent (#17321 F2). The
    // compression estimators pass no transport floor — for them the
    // derived charge is the whole point.
    if (imageTokenFloor !== undefined) {
      tokens = Math.max(tokens, imageTokenFloor);
    }
    return tokens * TOKEN_TO_CHAR_RATIO + sigChars;
  }
  if (typeof part.text === 'string') {
    return part.text.length + sigChars;
  }
  // Tool results in qwen-code carry media on `functionResponse.parts`
  // (an extension to the @google/genai schema; see
  // `coreToolScheduler.createFunctionResponsePart`). Walk into those
  // nested parts so a base64 image attached to a `read_file` result
  // isn't billed as ~350K chars by `JSON.stringify`.
  if (part.functionResponse) {
    let total = 0;
    const output = part.functionResponse.response?.['output'];
    const error = part.functionResponse.response?.['error'];
    if (typeof output === 'string') {
      total += output.length;
    } else if (typeof error === 'string') {
      total += error.length;
    }
    const nested = getFunctionResponseParts(part);
    if (nested) {
      for (const inner of nested) {
        total += estimatePartChars(
          inner,
          imageTokenEstimate,
          imageTokenFloor,
          authType,
          baseUrl,
        );
      }
    }
    // Add a small fixed floor for the wrapper metadata (id, name) so a
    // pure media-only response isn't reported as just the image budget.
    return total + 64 + sigChars;
  }
  if (
    typeof part.thoughtSignature === 'string' &&
    part.thoughtSignature.length > 0 &&
    !isThoughtSignatureSentOnWire(part, authType, baseUrl)
  ) {
    if (part.thought === true && !part.functionCall) {
      return 0;
    }
    const { thoughtSignature: _omitted, ...withoutSignature } = part;
    return JSON.stringify(withoutSignature).length;
  }
  return JSON.stringify(part ?? {}).length;
}

/**
 * Token estimate for an inline image (#17315): when the
 * base64 payload carries a parseable image header, charge the patch-grid
 * formula the omni pipeline already uses (pixels / VISUAL_PIXELS_PER_TOKEN),
 * never less than `MIN_IMAGE_TOKEN_ESTIMATE`, so a small screenshot and a
 * 4K diagram stop costing the same flat 1600. Anything unparseable —
 * other binary kinds, fileData without bytes — keeps the configured flat
 * estimate.
 */
function estimateInlineImageTokens(
  part: Part,
  resolvedTokenEstimate: number,
): number {
  // An explicitly configured estimate (env `QWEN_IMAGE_TOKEN_ESTIMATE` or
  // `chatCompression.imageTokenEstimate`) is an override — it must keep
  // having an effect. Resolution-derived costing runs only when the
  // resolved value IS the default, so any other number is the user's
  // deliberate answer (#17321 maintainer call).
  if (resolvedTokenEstimate !== DEFAULT_IMAGE_TOKEN_ESTIMATE) {
    return resolvedTokenEstimate;
  }
  const inline = part.inlineData;
  if (!inline?.data || !inline.mimeType?.startsWith('image/')) {
    return resolvedTokenEstimate;
  }
  try {
    const buffer = Buffer.from(inline.data, 'base64');
    const bytes = new Uint8Array(
      buffer.buffer,
      buffer.byteOffset,
      buffer.byteLength,
    );
    // Animated payloads (multi-frame GIF, animated WebP) bill the flat
    // estimate until frame counting lands: a 60-frame GIF at the static
    // formula would be a 27x regression in the unsafe direction
    // (#17321 maintainer call).
    if (isPotentiallyAnimated(bytes, inline.mimeType)) {
      return resolvedTokenEstimate;
    }
    const dimensions = parseImageDimensions(bytes);
    if (!dimensions) return resolvedTokenEstimate;
    // A 32×32 icon is one patch-grid tile, i.e. 1 raw token — an
    // under-count for every provider that bills a small image at a flat
    // minimum (Gemini: 258). One tile is not a floor, because the
    // quotient can never drop below it; the floor has to be in tokens.
    return Math.max(
      MIN_IMAGE_TOKEN_ESTIMATE,
      Math.ceil(
        (dimensions.width * dimensions.height) / VISUAL_PIXELS_PER_TOKEN,
      ),
    );
  } catch {
    return resolvedTokenEstimate;
  }
}

/**
 * Conservative animation check: every GIF (frame counting needs a real
 * parser), a PNG carrying an acTL chunk (APNG), and a WebP with the VP8X
 * ANIM flag. Anything else — static PNG/WebP included — continues on the
 * resolution path. Keyed on magic bytes, never the mime label.
 */
function isPotentiallyAnimated(bytes: Uint8Array, mime: string): boolean {
  // Keyed on magic bytes, not the mime label (#17321 F3): a text file
  // labeled image/gif must not reach the GIF parser, and a PNG must be
  // checked for APNG animation chunks regardless of the label.
  if (isGifBytes(bytes)) {
    // GIF is always flat: counting image descriptors (0x2C) by byte scan
    // is wrong in both directions. Frame counting needs a real parser
    // (#17321 R1-1).
    return true;
  }
  if (isPngBytes(bytes)) {
    // APNG has an acTL (animation control) chunk before IDAT — a
    // structural marker, not a heuristic. Walk the CHUNK structure
    // (length + type + payload + CRC) and match only TYPE fields: a raw
    // byte scan would let 'acTL' bytes inside a tEXt PAYLOAD decide the
    // answer (#17321 R1-1). Metadata chunks before acTL are legal and
    // unbounded, so the walk covers the whole pre-IDAT region — a 1 KiB
    // window would miss acTL behind a large tEXt chunk (#17321 F1
    // residual).
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const length =
        (bytes[offset]! * 0x1_00_00_00 +
          bytes[offset + 1]! * 0x1_00_00 +
          bytes[offset + 2]! * 0x1_00 +
          bytes[offset + 3]!) >>>
        0;
      const t0 = bytes[offset + 4]!;
      const t1 = bytes[offset + 5]!;
      const t2 = bytes[offset + 6]!;
      const t3 = bytes[offset + 7]!;
      if (t0 === 0x61 && t1 === 0x63 && t2 === 0x54 && t3 === 0x4c) {
        return true; // 'acTL' chunk type
      }
      if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) {
        return false; // 'IDAT' — acTL must appear before the image data
      }
      // Malformed/absurd length: fall back to conservative animated
      // rather than walking past the buffer.
      if (length > bytes.length) return true;
      offset += 12 + length; // length + type + payload + CRC
    }
    return false;
  }
  if (isWebPBytes(bytes)) {
    // VP8X flags byte at payload offset 0: bit 1 (value 2) is ANIM —
    // a real bit in the header, not a heuristic. Keyed on the RIFF/WEBP
    // magic, not the mime label, so a mislabeled animated WebP is still
    // billed flat (#17321 F1 residual).
    if (bytes.length > 20) {
      const tag = String.fromCharCode(
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15],
      );
      if (tag === 'VP8X') {
        return (bytes[20] & 0x02) !== 0;
      }
    }
    return false;
  }
  // Mime-level fallback for formats without magic-byte checks above.
  return mime === 'image/gif';
}

function isGifBytes(b: Uint8Array): boolean {
  return (
    b.length > 6 &&
    b[0] === 0x47 &&
    b[1] === 0x49 &&
    b[2] === 0x46 && // 'GIF'
    b[3] === 0x38 && // '8'
    (b[4] === 0x37 || b[4] === 0x39) && // '7' or '9'
    b[5] === 0x61 // 'a'
  );
}

function isPngBytes(b: Uint8Array): boolean {
  return (
    b.length > 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 // PNG sig
  );
}

function isWebPBytes(b: Uint8Array): boolean {
  return (
    b.length > 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 && // 'RIFF'
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50 // 'WEBP'
  );
}

export function estimateContentChars(
  content: Content,
  imageTokenEstimate: number,
  imageTokenFloor?: number,
  authType?: AuthType,
  baseUrl?: string,
): number {
  if (!content.parts) return 0;
  let total = 0;
  for (const part of content.parts) {
    total += estimatePartChars(
      part,
      imageTokenEstimate,
      imageTokenFloor,
      authType,
      baseUrl,
    );
  }
  return total;
}

interface SlimResult {
  slimmedHistory: Content[];
  stats: SlimStats;
}

/** Appended to text payloads truncated by `maxTextChars`. */
export const SLIM_TEXT_TRUNCATION_MARKER = '\n[...truncated for compaction]';

const OMITTED_THOUGHT_PLACEHOLDER = '[thought omitted]';

export interface SlimOptions {
  /**
   * When set, text payloads larger than this (top-level `text` parts,
   * tool-result `output`/`error` strings, and `functionCall` string args)
   * are truncated to this many characters plus an elision marker. Used when
   * a compaction is triggered by an HTTP 413 request-body overflow: the
   * side-query must fit under the same gateway byte limit as the request
   * that was rejected (#10380). Regular (token-driven) compactions pass
   * nothing and keep text intact.
   */
  maxTextChars?: number;
  /**
   * When true, strip historical `thought: true` parts that do not carry a
   * `thoughtSignature`. Cold compression side-queries do not share prompt
   * cache and do not need prior unsigned reasoning transcripts, which can
   * otherwise crowd out the compaction output budget. Signed thought parts
   * stay intact for providers that validate replayed signatures.
   */
  stripUnsignedThoughts?: boolean;
  /** Only for summary routes that discard assistant reasoning and signatures. */
  stripThoughtSignatures?: boolean;
  /**
   * When set, strip `thoughtSignature` values that the target protocol drops
   * on the wire (see `isThoughtSignatureSentOnWire`), allowing cold-compaction
   * slimming to discard cross-route signatures and the resulting unsigned
   * thought parts without mutating the original history.
   */
  targetAuthType?: AuthType;
  /** Target route base URL, used to resolve protocol dialects (Responses). */
  targetBaseUrl?: string;
  /**
   * When true, locally fold completed `functionCall`/`functionResponse` pairs
   * into plain text in the working copy before summarization (#20673).
   * Adjacent repeated calls sharing the same canonical name and arguments are
   * collapsed while preserving execution order, state changes, errors, the
   * latest result, and any non-tool turns. Never mutates the input history.
   */
  foldCompletedToolCalls?: boolean;
}

interface SlimStats {
  imagesStripped: number;
  documentsStripped: number;
  textPartsTruncated: number;
  thoughtsStripped: number;
  thoughtSignaturesStripped: number;
  unsentThoughtSignaturesDropped: number;
  foldedToolCalls: number;
}

/**
 * Strip inline media from compaction input. The returned array has the
 * same length and ordering as the input; identity-equal when nothing
 * changed.
 */
export function slimCompactionInput(
  history: Content[],
  supportedModalities?: InputModalities,
  options?: SlimOptions,
): SlimResult {
  const stats: SlimStats = {
    imagesStripped: 0,
    documentsStripped: 0,
    textPartsTruncated: 0,
    thoughtsStripped: 0,
    thoughtSignaturesStripped: 0,
    unsentThoughtSignaturesDropped: 0,
    foldedToolCalls: 0,
  };
  let anyChange = false;

  const slimmed = history.map((content) => {
    if (!content.parts || content.parts.length === 0) return content;

    let touched = false;
    let wireSilentThoughtDrops = 0;
    const newParts: Part[] = [];
    for (const source of content.parts) {
      let part = source;
      let strippedUnsentSignature = false;
      if (content.role === 'model' && source.thoughtSignature) {
        if (options?.stripThoughtSignatures) {
          part = { ...source };
          delete part.thoughtSignature;
          stats.thoughtSignaturesStripped += 1;
          touched = true;
        } else if (
          options?.targetAuthType !== undefined &&
          !isThoughtSignatureSentOnWire(
            source,
            options.targetAuthType,
            options.targetBaseUrl,
          )
        ) {
          part = { ...source };
          delete part.thoughtSignature;
          // The target wire never carries this signature, so dropping it
          // leaves the request bytes unchanged; keep it out of the
          // coldInputReduced accounting that `thoughtSignaturesStripped`
          // drives.
          stats.unsentThoughtSignaturesDropped += 1;
          strippedUnsentSignature = true;
          touched = true;
        }
      }
      if (
        options?.stripUnsignedThoughts &&
        part.thought === true &&
        // Only a pure thought part is dropped: one that also carries a tool
        // call or result must stay so tool_call/tool_response pairing survives.
        !part.functionCall &&
        !part.functionResponse &&
        !(
          typeof part.thoughtSignature === 'string' &&
          part.thoughtSignature.length > 0
        )
      ) {
        if (
          strippedUnsentSignature &&
          isOpenAiWireSilentThought(part, options?.targetAuthType)
        ) {
          wireSilentThoughtDrops += 1;
        } else {
          stats.thoughtsStripped++;
        }
        touched = true;
        continue;
      }
      const replacement = transformPart(
        part,
        stats,
        supportedModalities,
        options,
      );
      if (replacement !== part) {
        touched = true;
      }
      newParts.push(replacement);
    }

    if (!touched) return content;
    anyChange = true;
    // When every part was dropped, the placeholder itself becomes wire
    // content, so those drops are a real reduction after all.
    if (wireSilentThoughtDrops > 0 && newParts.length === 0) {
      stats.thoughtsStripped += wireSilentThoughtDrops;
    }
    return {
      ...content,
      parts:
        newParts.length > 0
          ? newParts
          : [{ text: OMITTED_THOUGHT_PLACEHOLDER }],
    };
  });

  const baseHistory = anyChange ? slimmed : history;
  if (options?.foldCompletedToolCalls) {
    const folded = foldCompletedToolCallsForCompaction(baseHistory);
    stats.foldedToolCalls = folded.foldedCallCount;
    return {
      slimmedHistory: folded.foldedHistory,
      stats,
    };
  }

  return {
    slimmedHistory: baseHistory,
    stats,
  };
}

/**
 * `history` with every media part priced above the flat `imageTokenEstimate`
 * replaced by its placeholder, and how far those parts were priced above it
 * in total, in tokens. Only a static image whose resolution charge exceeds
 * the flat estimate is priced above it, so an image the base priced the same
 * way stays (#17321). Identity-equal when no media part qualifies.
 */
export function replaceImagesPricedAboveFlat(
  history: Content[],
  imageTokenEstimate: number,
): { history: Content[]; pricedAboveFlat: number } {
  let pricedAboveFlat = 0;
  const stats: SlimStats = {
    imagesStripped: 0,
    documentsStripped: 0,
    textPartsTruncated: 0,
    thoughtsStripped: 0,
    thoughtSignaturesStripped: 0,
    unsentThoughtSignaturesDropped: 0,
    foldedToolCalls: 0,
  };
  const replace = (part: Part): Part => {
    if (part.inlineData || part.fileData) {
      const above =
        estimatePartChars(part, imageTokenEstimate, imageTokenEstimate) /
          TOKEN_TO_CHAR_RATIO -
        imageTokenEstimate;
      if (above <= 0) return part;
      pricedAboveFlat += above;
      return mediaPlaceholderPart(
        part.inlineData?.mimeType ?? part.fileData?.mimeType,
        stats,
      );
    }
    const nested = getFunctionResponseParts(part);
    if (!nested) return part;
    const newNested = nested.map(replace);
    if (newNested.every((inner, index) => inner === nested[index])) return part;
    return {
      ...part,
      functionResponse: {
        ...part.functionResponse!,
        parts: newNested,
      } as Part['functionResponse'],
    };
  };
  let anyChange = false;
  const replaced = history.map((content) => {
    if (!content.parts) return content;
    const newParts = content.parts.map(replace);
    if (newParts.every((part, index) => part === content.parts![index])) {
      return content;
    }
    anyChange = true;
    return { ...content, parts: newParts };
  });
  return { history: anyChange ? replaced : history, pricedAboveFlat };
}

function transformPart(
  part: Part,
  stats: SlimStats,
  supportedModalities?: InputModalities,
  options?: SlimOptions,
): Part {
  if (part.inlineData) {
    if (
      supportsMimeType(part.inlineData.mimeType, supportedModalities) === true
    ) {
      return part;
    }
    return mediaPlaceholderPart(part.inlineData.mimeType, stats);
  }
  if (part.fileData) {
    if (
      supportsMimeType(part.fileData.mimeType, supportedModalities) === true
    ) {
      return part;
    }
    return mediaPlaceholderPart(part.fileData.mimeType, stats);
  }
  // Walk into functionResponse.parts (qwen-code's nested-media carrier
  // for tool results — see `coreToolScheduler.createFunctionResponsePart`).
  // Without this, base64 images returned by read_file et al. leak into
  // the side-query payload.
  let nextPart: Part = part;
  const nested = getFunctionResponseParts(part);
  if (nested) {
    let touched = false;
    const newNested = nested.map((inner) => {
      const replacement = transformPart(
        inner,
        stats,
        supportedModalities,
        options,
      );
      if (replacement !== inner) {
        touched = true;
      }
      return replacement;
    });
    if (touched) {
      nextPart = {
        ...part,
        functionResponse: {
          ...part.functionResponse!,
          parts: newNested,
        } as Part['functionResponse'],
      };
    }
  }
  // Truncate oversized tool-result text on the payload-overflow compaction
  // path so the side-query itself fits under the gateway byte limit that
  // rejected the main request (#10380). Mirrors `estimatePartChars`, which
  // bills exactly these carriers for tool results. The scheduler appends
  // reminders after a tool's own text, so a cut can land inside one.
  const maxTextChars = options?.maxTextChars;
  const fr = nextPart.functionResponse;
  if (maxTextChars !== undefined && fr?.response) {
    const response = fr.response;
    let touched = false;
    const newResponse: Record<string, unknown> = { ...response };
    for (const key of ['output', 'error'] as const) {
      const value = response[key];
      if (typeof value !== 'string' || value.length <= maxTextChars) continue;
      const cut = truncateKeepingEnvelopes(value, maxTextChars);
      if (cut !== value) {
        newResponse[key] = cut;
        stats.textPartsTruncated++;
        touched = true;
      }
    }
    if (touched) {
      nextPart = {
        ...nextPart,
        functionResponse: {
          ...fr,
          response: newResponse,
        } as Part['functionResponse'],
      };
    }
  }
  // Truncate oversized string args on the payload-overflow path as well:
  // `write_file`/`edit` carry entire file contents in
  // `functionCall.args.content`, and `estimatePartChars` bills them through
  // the JSON.stringify fallthrough — left untouched they ride into the
  // side-query at full size (#10380). Bridge calls carry those same args one
  // level deeper under `tool_call.arguments`, so walk that envelope too. A
  // file's contents can quote a block, so the cut closes it as it does in
  // text (#15936 R8-1).
  const fc = nextPart.functionCall;
  if (maxTextChars !== undefined && fc?.args) {
    const args = fc.args;
    let argsTouched = false;
    const newArgs: Record<string, unknown> = { ...args };
    for (const [key, value] of Object.entries(args)) {
      if (typeof value !== 'string' || value.length <= maxTextChars) continue;
      const cut = truncateKeepingEnvelopes(value, maxTextChars);
      if (cut !== value) {
        newArgs[key] = cut;
        stats.textPartsTruncated++;
        argsTouched = true;
      }
    }
    const bridgedArgs = args['arguments'];
    if (
      fc.name === ToolNames.TOOL_CALL &&
      typeof bridgedArgs === 'object' &&
      bridgedArgs !== null &&
      !Array.isArray(bridgedArgs)
    ) {
      let bridgedArgsTouched = false;
      const newBridgedArgs: Record<string, unknown> = { ...bridgedArgs };
      for (const [key, value] of Object.entries(bridgedArgs)) {
        if (typeof value !== 'string' || value.length <= maxTextChars) continue;
        const cut = truncateKeepingEnvelopes(value, maxTextChars);
        if (cut !== value) {
          newBridgedArgs[key] = cut;
          stats.textPartsTruncated++;
          bridgedArgsTouched = true;
        }
      }
      if (bridgedArgsTouched) {
        newArgs['arguments'] = newBridgedArgs;
        argsTouched = true;
      }
    }
    if (argsTouched) {
      nextPart = {
        ...nextPart,
        functionCall: { ...fc, args: newArgs },
      };
    }
  }
  if (
    maxTextChars !== undefined &&
    // A signed thought is a replay unit: providers validate the signature
    // against the exact text, so truncating the text while keeping the
    // signature would silently relabel a mutated unit as intact. Keep signed
    // units byte-exact; the unsigned cap still applies to everything else.
    !(
      typeof nextPart.thoughtSignature === 'string' &&
      nextPart.thoughtSignature.length > 0
    ) &&
    typeof nextPart.text === 'string' &&
    nextPart.text.length > maxTextChars
  ) {
    const text = truncateKeepingEnvelopes(nextPart.text, maxTextChars);
    if (text !== nextPart.text) {
      stats.textPartsTruncated++;
      // Spread rather than rebuilding a bare `{ text }` so sibling properties
      // (`thought`, `thoughtSignature`, ...) survive truncation — the
      // converter pipeline keys reasoning parts off those flags (#10380).
      return { ...nextPart, text };
    }
  }
  return nextPart;
}

/**
 * Blocks the writers wrap whole. One opens a text part (the IDE context before
 * the prompt, hook context, a task notification) or ends a tool result (the
 * reminders appended after its output). Left open by a cut, one reads as open
 * over every part after it.
 */
const ENVELOPES = [
  { open: SYSTEM_REMINDER_OPEN, close: SYSTEM_REMINDER_CLOSE },
  {
    open: USER_PROMPT_SUBMIT_CONTEXT_OPEN,
    close: USER_PROMPT_SUBMIT_CONTEXT_CLOSE,
  },
  { open: TASK_NOTIFICATION_OPEN, close: TASK_NOTIFICATION_CLOSE },
] as const;

/** Where an envelope's body starts and where its closing tag starts. */
interface EnvelopeSpan {
  bodyAt: number;
  closeAt: number;
  close: string;
}

/**
 * The envelopes at the start and at the end of `value`, the two places a
 * writer puts one. Writers stack them there: the CLI prepends one reminder
 * over another, and a tool result can end with more than one, so each end
 * holds a run of envelopes apart only by whitespace (#15936 R3-3). The
 * writers escape tags inside an envelope's body, so the first closing tag
 * after a leading opening, and the last opening tag before a trailing closing
 * tag, are the envelope's own. The text around them, such as a file a tool
 * read or what the user typed, is not escaped, so a tag inside it is never
 * taken for an envelope.
 */
function envelopesAtEnds(value: string): EnvelopeSpan[] {
  const spans: EnvelopeSpan[] = [];
  let openAt = 0;
  for (;;) {
    const leading = ENVELOPES.find(({ open }) =>
      value.startsWith(open, openAt),
    );
    if (!leading) break;
    const closeAt = value.indexOf(leading.close, openAt + leading.open.length);
    if (closeAt === -1) break;
    spans.push({
      bodyAt: openAt + leading.open.length,
      closeAt,
      close: leading.close,
    });
    const next = closeAt + leading.close.length;
    openAt =
      next + (value.length - next - value.slice(next).trimStart().length);
  }
  let end = value.trimEnd().length;
  for (;;) {
    const text = value.slice(0, end);
    const trailing = ENVELOPES.find(({ close }) => text.endsWith(close));
    if (!trailing) break;
    const closeAt = end - trailing.close.length;
    const lastOpenAt = text.lastIndexOf(trailing.open, closeAt);
    if (lastOpenAt === -1) break;
    spans.push({
      bodyAt: lastOpenAt + trailing.open.length,
      closeAt,
      close: trailing.close,
    });
    end = value.slice(0, lastOpenAt).trimEnd().length;
  }
  return spans;
}

/**
 * The closing tags of the blocks that are open at `cutAt`, the inner one
 * first, read from the whole of `value`. Text that is not an envelope's body,
 * such as a file a tool read, can quote a block anywhere, so this pairs every
 * opening tag with its closing tag and keeps the pairs the cut falls between.
 * An opening tag with no closing tag after it has no pair, so a tag quoted
 * alone gets no close (#15936 R7-1).
 */
function closesOfBlocksOpenAt(value: string, cutAt: number): string[] {
  return ENVELOPES.flatMap(({ open, close }) => {
    const openAt: number[] = [];
    const cutBlocks: Array<{ openAt: number; close: string }> = [];
    let at = 0;
    let nextOpen = value.indexOf(open);
    let nextClose = value.indexOf(close);
    while (nextClose !== -1) {
      if (nextOpen !== -1 && nextOpen < nextClose) {
        openAt.push(nextOpen);
        at = nextOpen + open.length;
        nextOpen = value.indexOf(open, at);
        continue;
      }
      const pairedOpenAt = openAt.pop();
      if (
        pairedOpenAt !== undefined &&
        pairedOpenAt + open.length <= cutAt &&
        nextClose + close.length > cutAt
      ) {
        cutBlocks.push({ openAt: pairedOpenAt, close });
      }
      at = nextClose + close.length;
      nextClose = value.indexOf(close, at);
    }
    return cutBlocks;
  })
    .sort((a, b) => b.openAt - a.openAt)
    .map(({ close }) => close);
}

/**
 * Cuts text like other text, except where the cut lands in an envelope at its
 * start or its end: a cut inside the body closes the envelope again after the
 * marker, and a cut that would remove only the closing tag keeps the envelope
 * whole. An envelope can open a part without ending it, as the IDE context
 * does before the prompt, or end a tool result without opening it. A cut
 * before an envelope's body leaves nothing of it to close. A cut inside a
 * block that sits at neither end, as one quoted in a tool's output does,
 * closes that block after the marker too. Wherever the text ends, every block
 * open there is closed, the inner one first: an envelope can hold another
 * block, and a file's contents carried in a tool call's arguments are not
 * escaped the way an envelope's body is (#15936 R8-1).
 */
function truncateKeepingEnvelopes(value: string, maxTextChars: number): string {
  const span = envelopesAtEnds(value).find(
    ({ bodyAt, closeAt, close }) =>
      bodyAt <= maxTextChars && closeAt + close.length > maxTextChars,
  );
  if (!span) {
    const cut = truncateTextForSlimming(value, maxTextChars);
    return [cut, ...closesOfBlocksOpenAt(value, maxTextChars)].join('\n');
  }
  if (span.closeAt > maxTextChars) {
    const cut = truncateTextForSlimming(value, maxTextChars);
    const closes = closesOfBlocksOpenAt(value, maxTextChars);
    // The pairing gives a closing tag to the nearest opening tag before it,
    // so an opening tag of the same kind later in the text takes this
    // envelope's own. The envelope is still open at the cut, so its closing
    // tag is added unless the pairing already closes a block of that kind or
    // the kept text closed it (#15936 R11-1).
    const ownCloseMissing =
      !closes.includes(span.close) &&
      !value.slice(span.bodyAt, maxTextChars).includes(span.close);
    return [cut, ...closes, ...(ownCloseMissing ? [span.close] : [])].join(
      '\n',
    );
  }
  const closedAt = span.closeAt + span.close.length;
  if (value.slice(closedAt).trim() === '') return value;
  const kept = value.slice(0, closedAt) + SLIM_TEXT_TRUNCATION_MARKER;
  return [kept, ...closesOfBlocksOpenAt(value, closedAt)].join('\n');
}

function truncateTextForSlimming(value: string, maxTextChars: number): string {
  let end = maxTextChars;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end--;
  }
  return value.slice(0, end) + SLIM_TEXT_TRUNCATION_MARKER;
}

function supportsMimeType(
  mimeType: string | undefined,
  modalities: InputModalities | undefined,
): boolean | undefined {
  if (!modalities) return undefined;
  const mime = mimeType ?? DEFAULT_MIME;
  if (mime.startsWith('image/')) return modalities.image;
  if (mime === 'application/pdf') return modalities.pdf;
  if (mime.startsWith('audio/')) return modalities.audio;
  if (mime.startsWith('video/')) return modalities.video;
  return false;
}

function mediaPlaceholderPart(
  mimeType: string | undefined,
  stats: SlimStats,
): Part {
  const mime = mimeType ?? DEFAULT_MIME;
  if (isNonImageMime(mime)) {
    stats.documentsStripped++;
    return { text: documentPlaceholder(mime) };
  }
  stats.imagesStripped++;
  return { text: imagePlaceholder(mime) };
}

function isNonImageMime(mime: string): boolean {
  // Anything outside image/* is rendered with the `[document: ...]`
  // placeholder. audio/video are rare on qwen-code's tool surface and
  // the placeholder is purely informational, so the conservative
  // grouping is acceptable.
  return !mime.startsWith('image/');
}

function stableStringify(value: unknown, seen = new Set<unknown>()): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableStringify(item, seen)).join(',')}]`;
    }
    const keys = Object.keys(value as Record<string, unknown>).sort();
    const pairs = keys.map(
      (key) =>
        `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key], seen)}`,
    );
    return `{${pairs.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function summarizeFunctionResponseForFolding(part: Part): {
  resultText: string;
  isError: boolean;
} {
  const response = part.functionResponse?.response as
    | Record<string, unknown>
    | undefined;
  const isError =
    response?.['error'] !== undefined || response?.['isError'] === true;

  let mainText: string;
  if (typeof response?.['error'] === 'string') {
    mainText = response['error'];
  } else if (response?.['error'] !== undefined) {
    mainText = stableStringify(response['error']);
  } else if (typeof response?.['output'] === 'string') {
    mainText = response['output'];
  } else if (response !== undefined) {
    mainText = stableStringify(response);
  } else {
    mainText = '(empty)';
  }

  const nestedParts = getFunctionResponseParts(part);
  if (nestedParts && nestedParts.length > 0) {
    const nestedTexts = nestedParts
      .map((inner) => (typeof inner.text === 'string' ? inner.text.trim() : ''))
      .filter((t) => t.length > 0);
    if (nestedTexts.length > 0) {
      mainText = mainText
        ? `${mainText} ${nestedTexts.join(' ')}`
        : nestedTexts.join(' ');
    }
  }

  return { resultText: mainText.trim() || '(empty)', isError };
}

interface CompletedCallRecord {
  signature: string;
  resultText: string;
  isError: boolean;
}

/**
 * One folded segment item, kept in execution order so narration and calls
 * interleave the way they actually ran.
 */
type SegmentItem =
  | { kind: 'narration'; lines: string[] }
  | ({ kind: 'call' } & CompletedCallRecord);

/**
 * Locally folds completed `functionCall`/`functionResponse` pairs into plain
 * text in a fresh working copy for compaction side-queries (#20673).
 *
 * Calls and narration are emitted in execution order, and only adjacent calls
 * with identical canonical `(name, args)` collapse into an indexed run, so two
 * segments that end on different tool results never fold into the same text.
 * State changes, errors, the latest result, model narration, and non-tool
 * user turns are preserved. Unpaired calls/responses are left intact and the
 * input array is never mutated.
 */
export function foldCompletedToolCallsForCompaction(history: Content[]): {
  foldedHistory: Content[];
  foldedCallCount: number;
} {
  interface PendingCall {
    entryIdx: number;
    partIdx: number;
    id?: string;
    name: string;
    args: unknown;
  }

  const pending: PendingCall[] = [];
  const completedCalls = new Map<string, CompletedCallRecord>();
  const completedResponses = new Set<string>();

  for (let i = 0; i < history.length; i++) {
    const entry = history[i];
    if (!entry?.parts) continue;
    if (entry.role === 'model') {
      for (let p = 0; p < entry.parts.length; p++) {
        const fc = entry.parts[p]?.functionCall;
        if (!fc) continue;
        pending.push({
          entryIdx: i,
          partIdx: p,
          id: fc.id,
          name: fc.name ?? '',
          args: fc.args ?? {},
        });
      }
    } else if (entry.role === 'user') {
      for (let p = 0; p < entry.parts.length; p++) {
        const part = entry.parts[p];
        const fr = part?.functionResponse;
        if (!part || !fr) continue;
        const matchIdx = fr.id
          ? pending.findIndex((call) => call.id === fr.id)
          : pending.findIndex(
              (call) => !call.id && call.name === (fr.name ?? ''),
            );
        if (matchIdx < 0) continue;
        const [matched] = pending.splice(matchIdx, 1);
        const signature = `${matched.name}(${stableStringify(matched.args)})`;
        const { resultText, isError } =
          summarizeFunctionResponseForFolding(part);
        completedCalls.set(`${matched.entryIdx}:${matched.partIdx}`, {
          signature,
          resultText,
          isError,
        });
        completedResponses.add(`${i}:${p}`);
      }
    }
  }

  if (completedCalls.size === 0) {
    return { foldedHistory: history, foldedCallCount: 0 };
  }

  const output: Content[] = [];
  const pushMerged = (role: string | undefined, parts: Part[]) => {
    if (parts.length === 0) return;
    const last = output[output.length - 1];
    if (last && last.role === role) {
      output[output.length - 1] = {
        ...last,
        parts: [...(last.parts ?? []), ...parts],
      };
      return;
    }
    output.push({ role, parts: [...parts] });
  };

  let segment: SegmentItem[] = [];

  const renderCallRun = (
    signature: string,
    entries: CompletedCallRecord[],
    isLatestRun: boolean,
  ): string => {
    if (entries.length === 1) {
      const only = entries[0]!;
      return `[Completed tool call: ${signature}]${only.isError ? ' (error)' : ''} -> ${only.resultText}`;
    }
    const lines: string[] = [
      `[Folded completed tool calls: ${signature} (${entries.length} calls)]`,
    ];
    let runStart = 0;
    while (runStart < entries.length) {
      const current = entries[runStart]!;
      let runEnd = runStart;
      while (
        runEnd + 1 < entries.length &&
        entries[runEnd + 1]!.resultText === current.resultText &&
        entries[runEnd + 1]!.isError === current.isError
      ) {
        runEnd++;
      }
      const oneBasedStart = runStart + 1;
      const oneBasedEnd = runEnd + 1;
      const indexLabel =
        oneBasedStart === oneBasedEnd
          ? `#${oneBasedStart}`
          : `#${oneBasedStart}-#${oneBasedEnd}`;
      const tags: string[] = [];
      if (current.isError) tags.push('error');
      if (isLatestRun && oneBasedEnd === entries.length) tags.push('latest');
      const tagSuffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
      lines.push(`- ${indexLabel}${tagSuffix}: ${current.resultText}`);
      runStart = runEnd + 1;
    }
    return lines.join('\n');
  };

  const pushSegmentItems = (items: SegmentItem[]) => {
    for (const item of items) {
      const last = segment.at(-1);
      if (item.kind === 'narration' && last?.kind === 'narration') {
        for (const line of item.lines) {
          if (last.lines.at(-1) !== line) last.lines.push(line);
        }
        continue;
      }
      segment.push(item);
    }
  };

  const flushSegment = () => {
    if (segment.length === 0) return;
    const lastRunEndBySignature = new Map<string, number>();
    segment.forEach((item, index) => {
      if (item.kind === 'call') {
        lastRunEndBySignature.set(item.signature, index);
      }
    });
    const blocks: string[] = [];
    let cursor = 0;
    while (cursor < segment.length) {
      const item = segment[cursor]!;
      if (item.kind === 'narration') {
        blocks.push(item.lines.join('\n'));
        cursor++;
        continue;
      }
      let runEnd = cursor;
      while (runEnd + 1 < segment.length) {
        const next = segment[runEnd + 1]!;
        if (next.kind !== 'call' || next.signature !== item.signature) break;
        runEnd++;
      }
      const entries = segment
        .slice(cursor, runEnd + 1)
        .map((call) => call as { kind: 'call' } & CompletedCallRecord);
      blocks.push(
        renderCallRun(
          item.signature,
          entries,
          lastRunEndBySignature.get(item.signature) === runEnd,
        ),
      );
      cursor = runEnd + 1;
    }
    pushMerged('model', [{ text: blocks.join('\n\n') }]);
    segment = [];
  };

  for (let i = 0; i < history.length; i++) {
    const entry = history[i];
    if (!entry) continue;
    const parts = entry.parts ?? [];
    if (entry.role === 'model') {
      let hasCompletedCall = false;
      for (let p = 0; p < parts.length; p++) {
        if (completedCalls.has(`${i}:${p}`)) {
          hasCompletedCall = true;
          break;
        }
      }
      if (!hasCompletedCall) {
        flushSegment();
        pushMerged(entry.role, parts);
        continue;
      }
      const remainingParts: Part[] = [];
      const turnTexts: string[] = [];
      const turnItems: SegmentItem[] = [];
      for (let p = 0; p < parts.length; p++) {
        const part = parts[p]!;
        const completed = completedCalls.get(`${i}:${p}`);
        if (completed) {
          turnItems.push({ kind: 'call', ...completed });
          continue;
        }
        if (part.thought && !part.functionCall && !part.functionResponse) {
          continue;
        }
        if (
          typeof part.text === 'string' &&
          !part.thought &&
          !part.functionCall &&
          !part.functionResponse
        ) {
          const trimmed = part.text.trim();
          if (trimmed.length > 0) {
            turnTexts.push(trimmed);
            turnItems.push({ kind: 'narration', lines: [trimmed] });
          }
          continue;
        }
        remainingParts.push(part);
      }
      if (remainingParts.length > 0) {
        pushSegmentItems(
          turnItems.filter(
            (item): item is { kind: 'call' } & CompletedCallRecord =>
              item.kind === 'call',
          ),
        );
        flushSegment();
        const preserved: Part[] = [
          ...turnTexts.map((text) => ({ text })),
          ...remainingParts,
        ];
        pushMerged(entry.role, preserved);
      } else {
        pushSegmentItems(turnItems);
      }
    } else {
      const remainingParts: Part[] = [];
      for (let p = 0; p < parts.length; p++) {
        if (!completedResponses.has(`${i}:${p}`)) {
          remainingParts.push(parts[p]!);
        }
      }
      if (remainingParts.length === 0) {
        continue;
      }
      flushSegment();
      pushMerged(entry.role, remainingParts);
    }
  }
  flushSegment();

  return {
    foldedHistory: output,
    foldedCallCount: completedCalls.size,
  };
}
