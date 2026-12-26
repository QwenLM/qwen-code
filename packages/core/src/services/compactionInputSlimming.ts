/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import type { ChatCompressionSettings } from '../config/config.js';
import type { InputModalities } from '../core/contentGenerator.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
  TASK_NOTIFICATION_CLOSE,
  TASK_NOTIFICATION_OPEN,
} from '../core/environmentContext.js';
import {
  USER_PROMPT_SUBMIT_CONTEXT_CLOSE,
  USER_PROMPT_SUBMIT_CONTEXT_OPEN,
} from '../utils/transcript-records.js';
import { isTypedPrompt, typedPromptPrefix } from '../utils/typed-prompt.js';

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
 * Approximate char count for a single `Part`, used by
 * `estimateContentChars` and by the slimming module's own budget
 * accounting. Binary parts get a fixed budget (in chars) derived from
 * the configured token estimate; this keeps base64 payloads from
 * skewing compression size estimation or token-budget math.
 */
export function estimatePartChars(
  part: Part,
  imageTokenEstimate: number,
): number {
  if (part.inlineData || part.fileData) {
    return imageTokenEstimate * TOKEN_TO_CHAR_RATIO;
  }
  if (typeof part.text === 'string') {
    // A thought's signature is replayed beside its text, so it takes room in
    // the request too (#9455). Other parts reach `JSON.stringify` below,
    // which already counts it.
    return part.text.length + (part.thoughtSignature?.length ?? 0);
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
        total += estimatePartChars(inner, imageTokenEstimate);
      }
    }
    // Add a small fixed floor for the wrapper metadata (id, name) so a
    // pure media-only response isn't reported as just the image budget.
    return total + 64;
  }
  return JSON.stringify(part ?? {}).length;
}

/**
 * Returns the nested-parts array from a `functionResponse`, if present.
 * qwen-code attaches media here (see
 * `coreToolScheduler.createFunctionResponsePart`); the standard
 * `@google/genai` FunctionResponse type does not declare it.
 *
 * Exported so post-compact image extraction/counting walks the SAME
 * carrier the slimmer strips — otherwise the two disagree on where tool
 * media lives and screenshots silently vanish from restoration.
 */
export function getFunctionResponseParts(part: Part): Part[] | undefined {
  const fr = part.functionResponse as { parts?: unknown } | undefined;
  return Array.isArray(fr?.parts) ? (fr.parts as Part[]) : undefined;
}

export function estimateContentChars(
  content: Content,
  imageTokenEstimate: number,
): number {
  if (!content.parts) return 0;
  let total = 0;
  for (const part of content.parts) {
    total += estimatePartChars(part, imageTokenEstimate);
  }
  return total;
}

interface SlimResult {
  slimmedHistory: Content[];
  stats: SlimStats;
}

/** Appended to text payloads truncated by `maxTextChars`. */
export const SLIM_TEXT_TRUNCATION_MARKER = '\n[...truncated for compaction]';

/**
 * Longest stretch of what a person typed that `keepTypedText` keeps. Past it
 * the text is cut here, by the rule any other cut text follows. The service
 * sends the kept request only while the characters it keeps beyond the plain
 * cut take at most half of the summary's output budget, itself at most 20,000
 * tokens, so today a message is kept up to about 14,000 characters and this
 * cap does not bind. It applies if that budget grows.
 */
export const TYPED_TEXT_MAX_CHARS = 32_000;

const OMITTED_THOUGHT_PLACEHOLDER = '[thought omitted]';

interface SlimOptionsBase {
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
   * When true, locally fold completed `functionCall`/`functionResponse` pairs
   * into plain text in the working copy before summarization (#20673).
   * Adjacent repeated calls sharing the same canonical name and arguments are
   * collapsed while preserving execution order, state changes, errors, the
   * latest result, and any non-tool turns. Never mutates the input history.
   */
  foldCompletedToolCalls?: boolean;
}

export type SlimOptions = SlimOptionsBase &
  (
    | { keepTypedText?: false }
    | {
        /**
         * A user part marked as what the person typed keeps that text up to
         * TYPED_TEXT_MAX_CHARS. Keeping is an exception to the text cap, so
         * it takes `maxTextChars`: what the client recorded putting in front
         * of the text, such as the IDE context, is cut to it like other
         * text, and unmarked parts are cut as before.
         */
        keepTypedText: true;
        maxTextChars: number;
      }
  );

interface SlimStats {
  imagesStripped: number;
  documentsStripped: number;
  textPartsTruncated: number;
  thoughtsStripped: number;
  thoughtSignaturesStripped: number;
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
    foldedToolCalls: 0,
  };
  let anyChange = false;

  const slimmed = history.map((content) => {
    if (!content.parts || content.parts.length === 0) return content;

    let touched = false;
    const keepTyped =
      options?.keepTypedText === true && content.role === 'user';
    const newParts: Part[] = [];
    for (const source of content.parts) {
      let part = source;
      if (
        options?.stripThoughtSignatures &&
        content.role === 'model' &&
        source.thoughtSignature
      ) {
        part = { ...source };
        delete part.thoughtSignature;
        stats.thoughtSignaturesStripped += 1;
        touched = true;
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
        stats.thoughtsStripped++;
        touched = true;
        continue;
      }
      const replacement =
        keepTyped && isTypedPrompt(part)
          ? keepTypedPart(part, options.maxTextChars, stats)
          : transformPart(part, stats, supportedModalities, options);
      if (replacement !== part) {
        touched = true;
      }
      newParts.push(replacement);
    }

    if (!touched) return content;
    anyChange = true;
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
 * holds a run of envelopes apart only by whitespace (#15936 R3-3). The first
 * closing tag after a leading opening, and the last opening tag before a
 * trailing closing tag, are taken as the envelope's own. That is exact where
 * the writer escapes tags inside the body, as the hook-context writer, the
 * task-notification writers and several reminder writers do. Not every
 * writer does: the reminder a todo-list result ends with holds the list as
 * JSON, unescaped, so an opening tag a todo quotes is taken for that
 * reminder's own (#15936 R11-1). The text around the envelopes, such as a
 * file a tool read or what the user typed, is not escaped either; an envelope
 * is read only from a tag at either end of `value`, so a tag in the middle of
 * such text is not taken for one.
 */
function envelopesAtEnds(value: string): EnvelopeSpan[] {
  const spans = leadingEnvelopes(value);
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

/** The run of envelopes `value` opens with, apart only by whitespace. */
function leadingEnvelopes(value: string): EnvelopeSpan[] {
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
  return spans;
}

/**
 * Where what the person typed begins in a marked part: after the prefix the
 * client recorded putting in front of it, such as the IDE context (#9455
 * R3-1). A part with no prefix recorded is all theirs, so a prompt that
 * itself opens with a reminder block is kept as typed. A recorded prefix the
 * text does not bear out, one that is not a run of whole envelopes and the
 * whitespace after them, is not trusted: the start is then read from the
 * envelopes leading the text, as it was before the prefix was recorded.
 */
function typedTextStart(part: Part, value: string): number {
  const prefix = typedPromptPrefix(part);
  if (prefix === undefined) return 0;
  const head = value.slice(0, prefix);
  const lastInHead = leadingEnvelopes(head).at(-1);
  const headEnd = lastInHead
    ? lastInHead.closeAt + lastInHead.close.length
    : undefined;
  // The whitespace closing the prefix stays with the typed text, as the cut
  // read from the text left it.
  if (headEnd !== undefined && head.slice(headEnd).trim() === '') {
    return headEnd;
  }
  const lastLeading = leadingEnvelopes(value).at(-1);
  return lastLeading ? lastLeading.closeAt + lastLeading.close.length : 0;
}

/**
 * A marked part in a reduced request: what the person typed is kept up to
 * TYPED_TEXT_MAX_CHARS. What the client put in front of it is not theirs,
 * so that run is cut to `maxTextChars` like other text first. Both cuts
 * follow `truncateKeepingEnvelopes`, so every block open where either one
 * ends is closed there.
 */
function keepTypedPart(
  part: Part,
  maxTextChars: number,
  stats: SlimStats,
): Part {
  const value = part.text ?? '';
  const typedAt = typedTextStart(part, value);
  const leading = value.slice(0, typedAt);
  const typed = value.slice(typedAt);
  const text =
    (leading.length > maxTextChars
      ? truncateKeepingEnvelopes(leading, maxTextChars)
      : leading) +
    (typed.length > TYPED_TEXT_MAX_CHARS
      ? truncateKeepingEnvelopes(typed, TYPED_TEXT_MAX_CHARS)
      : typed);
  if (text === value) return part;
  stats.textPartsTruncated++;
  return { ...part, text };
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
 * escaped the way most envelope bodies are (#15936 R8-1).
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
