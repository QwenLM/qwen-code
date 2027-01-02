/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { createHash } from 'node:crypto';

import type { ClearContextOnIdleSettings } from '../../config/config.js';
import { resolveDefaultToolResultsTotalCharsThreshold } from '../../config/clearContextDefaults.js';
import { sanitizeMimeForPlaceholder } from '../compactionInputSlimming.js';
import { isSystemReminderContent } from '../../core/environmentContext.js';
import { ToolNames, canonicalToolName } from '../../tools/tool-names.js';
import { isPersistedOutputStub } from '../../tools/truncation.js';
import {
  getToolOutputRecovery,
  setToolOutputRecovery,
} from '../../tools/tool-output-recovery.js';
import { getApiHistoryPromptId } from '../../utils/api-history-metadata.js';

export const MICROCOMPACT_CLEARED_MESSAGE = '[Old tool result content cleared]';
export const MICROCOMPACT_CLEARED_PREFIX = '[Old tool result content cleared:';
export const MICROCOMPACT_CLEARED_IMAGE_PREFIX = '[Old inline media cleared:';
export const MICROCOMPACT_PRUNED_PREFIX = '[Pruned]';
export const MAX_PRUNED_SUMMARY_CHARS = 300;
const MAX_CLEARED_PLACEHOLDER_DETAIL_CHARS = 160;
const MAX_CLEARED_FILE_NAME_CHARS = 80;
const MAX_CLEARED_RANGE_LABEL_CHARS = 48;

const PRUNED_TOOL_RESULT_RE = new RegExp(
  `^${MICROCOMPACT_PRUNED_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} [^\\r\\n]+$`,
);

const CLEARED_TOOL_RESULT_PLACEHOLDER_RE = new RegExp(
  `^${MICROCOMPACT_CLEARED_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} [^\\]\\r\\n\\t]+\\]$`,
);

const READ_FILE_LINES_HEADER_RE =
  /^Showing lines (\d+)-(\d+) of (?:at least )?\d+ total lines\./;

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  if (end > 0) {
    const lastUnit = text.charCodeAt(end - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function sliceUtf16TailSafe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let start = text.length - maxUnits;
  if (start < text.length) {
    const firstUnit = text.charCodeAt(start);
    if (firstUnit >= 0xdc00 && firstUnit <= 0xdfff) {
      start += 1;
    }
  }
  return text.slice(start);
}

export function isClearedToolResultPlaceholder(text: string): boolean {
  if (text === MICROCOMPACT_CLEARED_MESSAGE) {
    return true;
  }
  if (
    text.length >
      MICROCOMPACT_CLEARED_PREFIX.length +
        1 +
        MAX_CLEARED_PLACEHOLDER_DETAIL_CHARS +
        1 ||
    !CLEARED_TOOL_RESULT_PLACEHOLDER_RE.test(text)
  ) {
    return false;
  }
  const detail = text.slice(MICROCOMPACT_CLEARED_PREFIX.length + 1, -1);
  return detail.trim().length > 0;
}

function sanitizePlaceholderToken(raw: string): string {
  return raw
    .replace(/[\r\n\t[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractClearedFileDisplayName(filePath: string): string | undefined {
  const trimmed = filePath.trim().replace(/[\\/]+$/, '');
  const segments = trimmed.split(/[\\/]/).filter((s) => s.length > 0);
  const rawName = segments.at(-1) ?? trimmed;
  const cleaned = sanitizePlaceholderToken(rawName);
  if (!cleaned) return undefined;
  if (cleaned.length <= MAX_CLEARED_FILE_NAME_CHARS) {
    return cleaned;
  }
  return `…${sliceUtf16TailSafe(cleaned, MAX_CLEARED_FILE_NAME_CHARS - 1).trimStart()}`;
}

function extractReadFileRangeLabel(
  output: unknown,
  args?: Record<string, unknown>,
): string | undefined {
  if (typeof output === 'string') {
    const match = READ_FILE_LINES_HEADER_RE.exec(output);
    if (match) {
      return `lines ${match[1]}-${match[2]}`;
    }
  }
  if (!args) return undefined;
  const pages = args['pages'];
  if (typeof pages === 'string') {
    const cleanedPages = sanitizePlaceholderToken(pages.replace(/[()]+/g, ' '));
    if (cleanedPages) {
      const bounded =
        cleanedPages.length > MAX_CLEARED_RANGE_LABEL_CHARS - 6
          ? `${sliceUtf16Safe(cleanedPages, MAX_CLEARED_RANGE_LABEL_CHARS - 7).trimEnd()}…`
          : cleanedPages;
      return `pages ${bounded}`;
    }
  }
  const offset = args['offset'];
  const limit = args['limit'];
  const validOffset =
    typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0
      ? offset
      : undefined;
  const validLimit =
    typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0
      ? limit
      : undefined;
  if (validOffset !== undefined && validLimit !== undefined) {
    return `lines ${validOffset + 1}-${validOffset + validLimit}`;
  }
  if (validOffset !== undefined) {
    return `from line ${validOffset + 1}`;
  }
  if (validLimit !== undefined) {
    return `lines 1-${validLimit}`;
  }
  return undefined;
}

function formatClearedReadFilePlaceholder(
  part: Part,
  callIdentityById: ToolCallIdentityById,
): string | undefined {
  const id = part.functionResponse?.id;
  if (!id) return undefined;
  const identities = callIdentityById.get(id);
  if (!identities || identities.length === 0) return undefined;
  if (!identities.every((identity) => identity.name === ToolNames.READ_FILE)) {
    return undefined;
  }
  const paths = new Set<string>();
  for (const identity of identities) {
    const filePath = identity.args['file_path'];
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      return undefined;
    }
    paths.add(filePath);
  }
  if (paths.size !== 1) return undefined;
  const [onlyPath] = paths;
  const displayName = extractClearedFileDisplayName(onlyPath!);
  if (!displayName) return undefined;

  const rangeLabel = extractReadFileRangeLabel(
    part.functionResponse?.response?.['output'],
    identities.length === 1 ? identities[0]!.args : undefined,
  );
  const detail = rangeLabel
    ? `${ToolNames.READ_FILE} ${displayName} (${rangeLabel})`
    : `${ToolNames.READ_FILE} ${displayName}`;
  const candidate = `${MICROCOMPACT_CLEARED_PREFIX} ${detail}]`;
  return isClearedToolResultPlaceholder(candidate) ? candidate : undefined;
}

export function formatPrunedToolResultSummary(summary: string): string {
  const singleLine = summary
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (singleLine.length === 0) return '';
  const bounded =
    singleLine.length > MAX_PRUNED_SUMMARY_CHARS
      ? `${sliceUtf16Safe(singleLine, MAX_PRUNED_SUMMARY_CHARS - 1).trimEnd()}…`
      : singleLine;
  return `${MICROCOMPACT_PRUNED_PREFIX} ${bounded}`;
}

export function isPrunedToolResultPlaceholder(text: string): boolean {
  return (
    text.length <=
      MICROCOMPACT_PRUNED_PREFIX.length + 1 + MAX_PRUNED_SUMMARY_CHARS &&
    PRUNED_TOOL_RESULT_RE.test(text)
  );
}

// Matches the FULL placeholder shape this module emits
// (`${MICROCOMPACT_CLEARED_IMAGE_PREFIX} ${mime}]`; the mime is sanitized
// to contain no `]` and may be EMPTY — sanitizeMimeForPlaceholder returns
// '' for empty/whitespace-only/bracket-only mimeTypes, and the producer's
// `??` fallback only covers null/undefined), not just the prefix. The
// interior also rejects \r/\n/\t because sanitizeMimeForPlaceholder
// normalizes them to spaces, so the producer can never emit them inside
// the placeholder — accepting them would let multi-line user text that
// merely starts with the prefix be misclassified as a placeholder. Derived
// from the constant above so producer and consumer cannot drift. A genuine
// user prompt that merely *begins* with the prefix is NOT a placeholder and
// must keep counting as user text wherever this predicate is used.
const CLEARED_MEDIA_PLACEHOLDER_RE = new RegExp(
  `^${MICROCOMPACT_CLEARED_IMAGE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} [^\\]\\r\\n\\t]*\\]$`,
);

export function isClearedMediaPlaceholder(text: string): boolean {
  return CLEARED_MEDIA_PLACEHOLDER_RE.test(text);
}

// IMPORTANT: any new file-touching tool added here MUST also be added
// to FILE_PATH_TOOLS below, or microcompaction will blank its output
// without reporting the eviction — silently reintroducing issue #4239.
const COMPACTABLE_TOOLS = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.SHELL,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.WEB_FETCH,
  ToolNames.WEB_SEARCH,
  ToolNames.READ_MCP_RESOURCE,
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
  ToolNames.SKILL,
  ToolNames.SEARCH_MEMORY,
]);

export interface MemoryBodyVersion {
  memoryRef: string;
  mtimeMs: number;
}

interface MemoryBodySlice extends MemoryBodyVersion {
  start: number;
  end: number;
  total: number;
}

function getMemoryBodySlicesForResponse(
  part: Part | undefined,
  callIdentityById: ToolCallIdentityById,
): MemoryBodySlice[] | undefined {
  if (
    getResponseToolIdentity(part, callIdentityById)?.name !==
    ToolNames.SEARCH_MEMORY
  )
    return [];
  const output = part?.functionResponse?.response?.['output'];
  if (typeof output !== 'string') return undefined;
  try {
    const parsed = JSON.parse(output) as {
      mode?: unknown;
      results?: Array<{
        ref?: unknown;
        version?: unknown;
        content?: unknown;
        range?: { start?: unknown; end?: unknown; total?: unknown };
      }>;
    };
    if (
      (parsed.mode !== 'fetch' && parsed.mode !== 'search') ||
      !Array.isArray(parsed.results)
    ) {
      return [];
    }
    return parsed.results
      .filter(
        (result) =>
          typeof result.ref === 'string' &&
          typeof result.version === 'number' &&
          typeof result.content === 'string' &&
          result.content.length > 0 &&
          typeof result.range?.start === 'number' &&
          typeof result.range.end === 'number' &&
          typeof result.range.total === 'number',
      )
      .map((result) => ({
        memoryRef: result.ref as string,
        mtimeMs: result.version as number,
        start: result.range!.start as number,
        end: result.range!.end as number,
        total: result.range!.total as number,
      }));
  } catch {
    return undefined;
  }
}

function memoryBodyVersionKey(body: MemoryBodyVersion): string {
  return `${body.memoryRef}\0${body.mtimeMs}`;
}

export function collectResidentMemoryBodies(
  history: readonly Content[],
): MemoryBodyVersion[] {
  const slicesByVersion = new Map<string, MemoryBodySlice[]>();
  const callIdentityById = buildToolCallIdentityById(history);
  for (const content of history) {
    for (const part of content.parts ?? []) {
      for (const slice of getMemoryBodySlicesForResponse(
        part,
        callIdentityById,
      ) ?? []) {
        const key = memoryBodyVersionKey(slice);
        const slices = slicesByVersion.get(key) ?? [];
        slices.push(slice);
        slicesByVersion.set(key, slices);
      }
    }
  }
  const complete: MemoryBodyVersion[] = [];
  for (const slices of slicesByVersion.values()) {
    const sorted = [...slices].sort((a, b) => a.start - b.start);
    const first = sorted[0];
    if (!first || first.start !== 0) continue;
    let coveredUntil = 0;
    for (const slice of sorted) {
      if (slice.total !== first.total || slice.start > coveredUntil) break;
      coveredUntil = Math.max(coveredUntil, slice.end);
    }
    if (coveredUntil >= first.total) {
      complete.push({ memoryRef: first.memoryRef, mtimeMs: first.mtimeMs });
    }
  }
  return complete;
}

/**
 * Tools whose blanked output drops a file's bytes from history. We
 * report their path so the caller can disarm just that file's
 * fast-path (issue #4239) instead of wiping the whole cache. All three
 * take the target as a `file_path` arg.
 */
export const FILE_PATH_TOOLS = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
]);

interface ToolCallIdentity {
  name: string;
  args: Record<string, unknown>;
}

type ToolCallIdentityById = Map<string, ToolCallIdentity[]>;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function resolveTrackedToolName(name: string): string {
  // History parts are unvalidated: a malformed bridged entry may carry a
  // truthy non-string name, and canonical.toLowerCase() would throw on it.
  if (typeof name !== 'string' || name === '') return name;
  const canonical = canonicalToolName(name);
  const lower = canonical.toLowerCase();
  let match = canonical;
  for (const candidate of [...COMPACTABLE_TOOLS, ToolNames.TOOL_CALL]) {
    if (candidate.toLowerCase() === lower) {
      match = candidate;
    }
  }
  return match;
}

export function getFunctionCallIdentity(
  call: NonNullable<Part['functionCall']>,
): ToolCallIdentity | undefined {
  if (!call.name) return undefined;
  const name = resolveTrackedToolName(call.name);
  const args = asRecord(call.args);
  if (name !== ToolNames.TOOL_CALL) {
    return { name, args };
  }
  const targetName = args['name'];
  if (typeof targetName !== 'string') return undefined;
  return {
    name: resolveTrackedToolName(targetName),
    args: asRecord(args['arguments']),
  };
}

/**
 * Recorded for a call that has an id but whose identity could not be parsed.
 * Dropping it would let the unanimity check in getResponseToolIdentity pass
 * on incomplete evidence; the sentinel makes the check fail closed instead,
 * so a reused id with an unparseable sibling is never compacted on a guess
 * (the over-disarm rule above, issue #4239).
 */
const UNPARSEABLE_CALL_IDENTITY: ToolCallIdentity = {
  name: '__unparseable__',
  args: {},
};

function buildToolCallIdentityById(
  history: readonly Content[],
): ToolCallIdentityById {
  const map: ToolCallIdentityById = new Map();
  for (const content of history) {
    if (content.role !== 'model' || !content.parts) continue;
    for (const part of content.parts) {
      const call = part.functionCall;
      if (!call?.id) continue;
      const identity =
        getFunctionCallIdentity(call) ?? UNPARSEABLE_CALL_IDENTITY;
      const existing = map.get(call.id);
      if (existing) existing.push(identity);
      else map.set(call.id, [identity]);
    }
  }
  return map;
}

function getResponseToolIdentity(
  part: Part | undefined,
  callIdentityById: ToolCallIdentityById,
): ToolCallIdentity | undefined {
  const response = part?.functionResponse;
  if (!response?.name) return undefined;
  const name = resolveTrackedToolName(response.name);
  if (name !== ToolNames.TOOL_CALL) return { name, args: {} };
  if (response.id) {
    const identities = callIdentityById.get(response.id);
    if (
      identities?.length &&
      identities.every((identity) => identity.name === identities[0]!.name)
    ) {
      return identities[identities.length - 1];
    }
  }
  return undefined;
}

/**
 * Build a `callId → file_path[]` map for every file-tool call. The path
 * lives on the request-side tool args (inside `tool_call.arguments` for a
 * bridged call), not on the
 * `functionResponse` microcompaction blanks, so this is the only way
 * to recover which file a cleared result referred to. Calls missing an
 * id or file_path are absent (the caller treats that as unresolvable).
 *
 * Paths accumulate per id rather than overwrite: if a (malformed or
 * resumed) history reuses a `functionCall.id` across different files,
 * disarming *all* candidate paths is the safe choice — over-disarming
 * costs at most a redundant re-read, whereas keeping the wrong file
 * armed would resurrect the dangling-placeholder hazard (issue #4239).
 */
function buildCallIdToFilePath(
  callIdentityById: ToolCallIdentityById,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const [callId, identities] of callIdentityById) {
    for (const identity of identities) {
      if (!FILE_PATH_TOOLS.has(identity.name)) continue;
      const filePath = identity.args['file_path'];
      if (typeof filePath === 'string' && filePath.length > 0) {
        const existing = map.get(callId);
        if (existing) existing.push(filePath);
        else map.set(callId, [filePath]);
      }
    }
  }
  return map;
}

// --- Trigger evaluation ---

/**
 * Check whether the time-based trigger should fire.
 *
 * A toolResultsThresholdMinutes of -1 means disabled (never clear).
 */
export function evaluateTimeBasedTrigger(
  lastApiCompletionTimestamp: number | null,
  settings: ClearContextOnIdleSettings,
): { gapMs: number } | null {
  const thresholdMin = settings.toolResultsThresholdMinutes ?? 60;
  // -1 means disabled
  if (thresholdMin < 0) {
    return null;
  }
  if (lastApiCompletionTimestamp === null) {
    return null;
  }
  const thresholdMs = thresholdMin * 60_000;
  const gapMs = Date.now() - lastApiCompletionTimestamp;
  if (!Number.isFinite(gapMs) || gapMs < thresholdMs) {
    return null;
  }
  return { gapMs };
}

// --- Collection ---

type PartKind = 'tool' | 'media' | 'nested-media';

export interface MicrocompactionEdit {
  source: string;
  promptId?: string;
  occurrence: number;
  kind: PartKind;
  /** Custom replacement output for model-pruned tool results. */
  replacementText?: string;
}

type MicrocompactionEditSource = Pick<
  MicrocompactionEdit,
  'source' | 'promptId'
>;

/** Pointer to a single compactable part. */
interface PartRef {
  contentIndex: number;
  partIndex: number;
  kind: PartKind;
}

interface CollectedRefs {
  tool: PartRef[];
  media: PartRef[];
  nestedMedia: PartRef[];
}

export type PreserveReadFileResult = (filePath: string) => boolean;

function refKey(r: PartRef): string {
  return `${r.contentIndex}:${r.partIndex}`;
}

function hasNestedMedia(part: Part): boolean {
  const nested = (part.functionResponse as { parts?: unknown } | undefined)
    ?.parts;
  if (!Array.isArray(nested)) return false;
  return (nested as Part[]).some((p) => !!(p.inlineData || p.fileData));
}

/**
 * Collect references to individual compactable parts across the
 * history, in encounter order, grouped by kind:
 *
 * - `tool`: functionResponse parts produced by compactable tools — the
 *   whole result (including any nested media) is cleared as a unit.
 * - `media`: top-level `inlineData` / `fileData` parts under user-role
 *   messages (e.g. attachments pasted via @reference).
 * - `nested-media`: `functionResponse` parts from NON-compactable tools
 *   that carry images / documents on `functionResponse.parts`. Only the
 *   nested media is dropped; the tool's text output is preserved.
 *
 * Per-part counting means keepRecent applies to individual results even
 * when multiple are batched into one Content message. Each kind has
 * its own `keepRecent` budget so configuring
 * `toolResultsNumToKeep: 1` keeps 1 tool result AND 1 media item, not
 * 1 entry total across the combined list.
 */
function collectCompactablePartRefs(
  history: Content[],
  callIdentityById: ToolCallIdentityById,
  preserveReadFileResult?: PreserveReadFileResult,
): CollectedRefs {
  const tool: PartRef[] = [];
  const media: PartRef[] = [];
  const nestedMedia: PartRef[] = [];
  for (let ci = 0; ci < history.length; ci++) {
    const content = history[ci]!;
    if (content.role !== 'user' || !content.parts) continue;
    for (let pi = 0; pi < content.parts.length; pi++) {
      const part = content.parts[pi]!;
      const fnName = getResponseToolIdentity(part, callIdentityById)?.name;
      if (fnName && COMPACTABLE_TOOLS.has(fnName)) {
        tool.push({ contentIndex: ci, partIndex: pi, kind: 'tool' });
      } else if (part.functionResponse && hasNestedMedia(part)) {
        // Non-compactable tool result with media attached — clear only
        // the nested media so the tool's text output survives.
        nestedMedia.push({
          contentIndex: ci,
          partIndex: pi,
          kind: 'nested-media',
        });
      } else if (part.inlineData || part.fileData) {
        media.push({ contentIndex: ci, partIndex: pi, kind: 'media' });
      }
    }
  }
  if (!preserveReadFileResult) {
    return { tool, media, nestedMedia };
  }

  const preservedRefs = buildPreservedReadRefs(
    history,
    tool,
    callIdentityById,
    preserveReadFileResult,
  );
  return {
    tool: tool.filter((ref) => !preservedRefs.has(refKey(ref))),
    media,
    nestedMedia,
  };
}

// --- Helpers ---

/** True when the functionResponse carries an error (not a success output). */
function isErrorResponse(part: Part): boolean {
  return part.functionResponse?.response?.['error'] !== undefined;
}

/**
 * Approximate "tokens saved" per cleared part. Used only for metadata
 * reporting (`MicrocompactMeta.tokensSaved`) and the
 * `if (tokensSaved === 0) return { history }` short-circuit, so the
 * value just needs to be roughly proportional to the part's real cost
 * — exactness is not required.
 *
 * Image/document parts use a fixed budget rather than base64 length
 * divided by 4: a 1 MB inline PNG occupies ~1,280 visual tokens on
 * Qwen-VL, not ~350K. Using base64 length would inflate `tokensSaved`
 * by orders of magnitude. The flat figure is an approximation: the
 * slimming module's `estimatePartChars` prices a parseable static image
 * by resolution, so a cleared image can be reported as more or fewer
 * tokens than the compression estimators charged for it.
 */
const MEDIA_PART_TOKEN_ESTIMATE = 1600;

function estimatePartTokens(part: Part): number {
  if (part.functionResponse?.response) {
    let total = 0;
    const output = part.functionResponse.response['output'];
    if (typeof output === 'string') {
      total += Math.ceil(output.length / 4);
    }
    // Tool results may carry nested media on `functionResponse.parts`
    // (see `coreToolScheduler.createFunctionResponsePart`).
    total += estimateNestedMediaTokens(part);
    return total;
  }
  if (part.inlineData || part.fileData) {
    return MEDIA_PART_TOKEN_ESTIMATE;
  }
  return 0;
}

/** Token estimate for the media nested on `functionResponse.parts`, excluding the text output. */
function estimateNestedMediaTokens(part: Part): number {
  const nested = (part.functionResponse as { parts?: unknown } | undefined)
    ?.parts;
  if (!Array.isArray(nested)) return 0;
  let total = 0;
  for (const inner of nested as Part[]) {
    if (inner.inlineData || inner.fileData) {
      total += MEDIA_PART_TOKEN_ESTIMATE;
    }
  }
  return total;
}

/** Defensive guard against re-clearing if a future change reshapes a cleared part into a collectable form. */
function isAlreadyCleared(part: Part): boolean {
  const output = part.functionResponse?.response?.['output'];
  return (
    typeof output === 'string' &&
    (isClearedToolResultPlaceholder(output) ||
      isPrunedToolResultPlaceholder(output))
  );
}

function stripNestedMedia(
  fnResp: NonNullable<Part['functionResponse']>,
): NonNullable<Part['functionResponse']> {
  // `parts` isn't declared on the standard FunctionResponse type but is
  // a qwen-code extension — see `coreToolScheduler.createFunctionResponsePart`.
  const { parts: _droppedNested, ...rest } = fnResp as typeof fnResp & {
    parts?: unknown;
  };
  return rest;
}

function clearPart(part: Part, kind: PartKind, replacementText?: string): Part {
  if (kind === 'media' && (part.inlineData || part.fileData)) {
    const mime =
      part.inlineData?.mimeType ??
      part.fileData?.mimeType ??
      'application/octet-stream';
    return {
      text: `${MICROCOMPACT_CLEARED_IMAGE_PREFIX} ${sanitizeMimeForPlaceholder(mime)}]`,
    };
  }
  if (part.functionResponse) {
    if (kind === 'tool') {
      return {
        functionResponse: {
          ...stripNestedMedia(part.functionResponse),
          response: { output: replacementText ?? MICROCOMPACT_CLEARED_MESSAGE },
        },
      };
    }
    if (kind === 'nested-media') {
      const stripped = {
        functionResponse: stripNestedMedia(part.functionResponse),
      };
      const recovery = getToolOutputRecovery(part);
      if (recovery) setToolOutputRecovery(stripped, recovery);
      return stripped;
    }
  }
  return part;
}

function editSource(
  content: Content,
  part: Part,
  includeAnonymousParts: boolean,
): MicrocompactionEditSource | undefined {
  if (part.functionResponse?.id) {
    return { source: `call:${part.functionResponse.id}` };
  }
  if (includeAnonymousParts) {
    const payload = part.functionResponse ?? part.inlineData ?? part.fileData;
    if (payload) {
      return {
        source: `part:${createHash('sha256')
          .update(JSON.stringify(payload))
          .digest('hex')}`,
        promptId: part.functionResponse
          ? undefined
          : getApiHistoryPromptId(content),
      };
    }
  }
  return undefined;
}

function editSourceKey(identity: MicrocompactionEditSource): string {
  const { source, promptId } = identity;
  return typeof promptId === 'string' ? `${source}:${promptId}` : source;
}

export function collectMicrocompactionEdits(
  before: readonly Content[],
  after: readonly Content[],
): MicrocompactionEdit[] {
  const includeAnonymousParts = before.some(
    (content, index) =>
      content !== after[index] &&
      content.parts?.some(
        (part, offset) =>
          part !== after[index]?.parts?.[offset] && !part.functionResponse?.id,
      ),
  );
  const occurrences = new Map<string, number>();
  const edits: MicrocompactionEdit[] = [];
  for (const [index, content] of before.entries()) {
    if (content.role !== 'user' || !content.parts) continue;
    for (const [offset, part] of content.parts.entries()) {
      const source = editSource(content, part, includeAnonymousParts);
      if (source === undefined) continue;
      const key = editSourceKey(source);
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      const replacement = after[index]?.parts?.[offset];
      if (replacement === undefined || replacement === part) continue;
      let kind: PartKind = 'media';
      let replacementText: string | undefined;
      if (part.functionResponse) {
        kind = isAlreadyCleared(replacement) ? 'tool' : 'nested-media';
        if (kind === 'tool') {
          const nextOutput = replacement.functionResponse?.response?.['output'];
          if (
            typeof nextOutput === 'string' &&
            nextOutput !== MICROCOMPACT_CLEARED_MESSAGE
          ) {
            replacementText = nextOutput;
          }
        }
      }
      edits.push({
        ...source,
        occurrence,
        kind,
        ...(replacementText !== undefined ? { replacementText } : {}),
      });
    }
  }
  return edits;
}

export function replayMicrocompactionEdits(
  history: Content[],
  edits: readonly MicrocompactionEdit[],
): void {
  const bySource = new Map<
    string,
    Map<number, { kind: PartKind; replacementText?: string }>
  >();
  for (const edit of edits) {
    if (!edit || typeof edit.source !== 'string') continue;
    const key = editSourceKey(edit);
    let occurrences = bySource.get(key);
    if (!occurrences) {
      occurrences = new Map();
      bySource.set(key, occurrences);
    }
    const replacementText =
      typeof edit.replacementText === 'string' &&
      (isPrunedToolResultPlaceholder(edit.replacementText) ||
        isClearedToolResultPlaceholder(edit.replacementText))
        ? edit.replacementText
        : undefined;
    occurrences.set(edit.occurrence, {
      kind: edit.kind,
      ...(replacementText !== undefined ? { replacementText } : {}),
    });
  }
  const includeAnonymousParts = [...bySource.keys()].some((key) =>
    key.startsWith('part:'),
  );
  const occurrences = new Map<string, number>();
  for (const [index, content] of history.entries()) {
    if (content.role !== 'user' || !content.parts) continue;
    let replacementParts: Part[] | undefined;
    for (const [offset, part] of content.parts.entries()) {
      const source = editSource(content, part, includeAnonymousParts);
      if (source === undefined) continue;
      const key = editSourceKey(source);
      const targets = bySource.get(key);
      if (!targets) continue;
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      const target = targets.get(occurrence);
      if (target === undefined) continue;
      replacementParts ??= [...content.parts];
      replacementParts[offset] = clearPart(
        part,
        target.kind,
        target.replacementText,
      );
    }
    if (replacementParts) {
      history[index] = { ...content, parts: replacementParts };
    }
  }
}

function getPart(history: Content[], ref: PartRef): Part | undefined {
  return history[ref.contentIndex]?.parts?.[ref.partIndex];
}

/**
 * The text output of a tool result this module may clear, and whether it is a
 * persisted-output stub. `persisted` separates a stub the truncation path
 * already paid to make small from an ordinary result: only the former is worth
 * protecting from clearing on the idle path, because no `keepRecent` slot is
 * reserved for it. Both kinds report their full resident length, so `chars` is
 * only safe to read as "reclaimable" when `persisted` is false.
 */
function getClearableToolOutput(
  part: Part | undefined,
  callIdentityById: ToolCallIdentityById,
): { chars: number; persisted: boolean } {
  const toolName = getResponseToolIdentity(part, callIdentityById)?.name;
  if (
    !part ||
    !toolName ||
    !COMPACTABLE_TOOLS.has(toolName) ||
    isErrorResponse(part) ||
    isAlreadyCleared(part)
  ) {
    return { chars: 0, persisted: false };
  }
  const output = part.functionResponse?.response?.['output'];
  if (typeof output !== 'string') return { chars: 0, persisted: false };
  // A persisted-output stub has already had its oversized content moved to
  // a file; the model keeps recovering it by paging that file back in. Clearing
  // the stub would destroy the only reference to the saved bytes, so its text
  // is never clearable. Protection keys on that reference, not on the resident
  // text being small: producers budget their own previews, and `web_fetch`'s
  // failed-summarizer fallback keeps as much as ~98K chars behind its saved-path
  // header. Whatever stays resident still joins the size trigger's total below,
  // so an oversized preview keeps the valve honest instead of hiding from it.
  // Truncations without a saved file keep no such reference and stay
  // clearable. Prefer the Part-aware recovery handle because it covers
  // every producer without recognizing their model-visible text. The string
  // fallback remains necessary after JSON serialization or resume drops the
  // non-enumerable handle.
  if (
    (getToolOutputRecovery(part)?.persistedOutputFiles?.length ?? 0) > 0 ||
    isPersistedOutputStub(output)
  ) {
    // It is not free, though: the preview its producer budgeted stays resident
    // in the prompt. Counting it as zero would take the largest results out of
    // the size trigger's total and let the valve go blind to them, so the
    // resident length is reported here and only the *clearability* differs.
    return { chars: output.length, persisted: true };
  }
  return { chars: output.length, persisted: false };
}

function normalizePendingContent(
  pendingContent: Content | Content[] | undefined,
): Content[] {
  if (!pendingContent) return [];
  return Array.isArray(pendingContent) ? pendingContent : [pendingContent];
}

function getToolResultsTotalCharsThreshold(
  settings: ClearContextOnIdleSettings,
  contextWindowTokens?: number,
): number {
  if (settings.toolResultsTotalCharsThreshold !== undefined) {
    return settings.toolResultsTotalCharsThreshold;
  }
  if ((settings.toolResultsThresholdMinutes ?? 0) < 0) {
    return -1;
  }
  return resolveDefaultToolResultsTotalCharsThreshold(contextWindowTokens);
}

function buildKeepRefs(refs: PartRef[], keepRecent: number): Set<string> {
  return new Set(refs.slice(-keepRecent).map(refKey));
}

function buildClearMap(
  clearRefs: PartRef[],
): Map<number, Map<number, PartKind>> {
  const clearMap = new Map<number, Map<number, PartKind>>();
  for (const ref of clearRefs) {
    let parts = clearMap.get(ref.contentIndex);
    if (!parts) {
      parts = new Map();
      clearMap.set(ref.contentIndex, parts);
    }
    parts.set(ref.partIndex, ref.kind);
  }
  return clearMap;
}

function getFilePathsForResponse(
  part: Part | undefined,
  callIdToFilePath: Map<string, string[]>,
  callIdentityById: ToolCallIdentityById,
): string[] | undefined {
  const response = part?.functionResponse;
  const toolName = getResponseToolIdentity(part, callIdentityById)?.name;
  if (!response?.id || !toolName || !FILE_PATH_TOOLS.has(toolName)) {
    return undefined;
  }
  const paths = callIdToFilePath.get(response.id);
  return paths && paths.length > 0 ? [...new Set(paths)] : undefined;
}

function buildPreservedReadRefs(
  history: Content[],
  refs: PartRef[],
  callIdentityById: ToolCallIdentityById,
  preserveReadFileResult: PreserveReadFileResult,
): Set<string> {
  const callIdToFilePath = buildCallIdToFilePath(callIdentityById);
  const preserved = new Set<string>();
  for (const ref of refs) {
    const part = getPart(history, ref);
    if (
      !part ||
      getResponseToolIdentity(part, callIdentityById)?.name !==
        ToolNames.READ_FILE ||
      isErrorResponse(part)
    ) {
      continue;
    }
    const paths = getFilePathsForResponse(
      part,
      callIdToFilePath,
      callIdentityById,
    );
    if (
      paths &&
      paths.length > 0 &&
      paths.every((filePath) => preserveReadFileResult(filePath))
    ) {
      preserved.add(refKey(ref));
    }
  }
  return preserved;
}

function buildKeptFilePaths(
  history: Content[],
  refs: PartRef[],
  keepRefs: Set<string>,
  callIdToFilePath: Map<string, string[]>,
  callIdentityById: ToolCallIdentityById,
): Set<string> {
  const kept = new Set<string>();
  for (const ref of refs) {
    if (!keepRefs.has(refKey(ref))) continue;
    const part = getPart(history, ref);
    if (!part || isErrorResponse(part) || isAlreadyCleared(part)) continue;
    // Only write_file results anchor the file's complete current bytes:
    // the functionCall carries the full `content` on a model-role part
    // microcompaction never blanks. read_file results can be cache-hit
    // placeholders or partial slices, and edit results carry only an
    // old/new snippet while still setting the cache's sticky full-read
    // flags — neither proves the file stays resident (issue #4239).
    if (
      getResponseToolIdentity(part, callIdentityById)?.name !==
      ToolNames.WRITE_FILE
    ) {
      continue;
    }
    const paths = getFilePathsForResponse(
      part,
      callIdToFilePath,
      callIdentityById,
    );
    // If an id maps to multiple possible paths, a kept result cannot prove
    // which file is still resident. Keep the #4239-safe behavior and do not
    // let it protect any candidate path from disarming.
    if (paths?.length === 1) {
      kept.add(paths[0]!);
    }
  }
  return kept;
}

interface SizeClearPlan {
  clearRefs: PartRef[];
  toolRefs: PartRef[];
  keepToolRefs: Set<string>;
  toolResultCharsBefore: number;
  toolResultCharsAfter: number;
  pendingToolResultChars: number;
  toolResultsTotalCharsThreshold: number;
  toolResultsLowWatermark: number;
}

function planSizeBasedClearing(
  history: Content[],
  settings: ClearContextOnIdleSettings,
  keepRecent: number,
  pendingContent: Content | Content[] | undefined,
  preserveReadFileResult?: PreserveReadFileResult,
  contextWindowTokens?: number,
): SizeClearPlan | null {
  const threshold = getToolResultsTotalCharsThreshold(
    settings,
    contextWindowTokens,
  );
  if (!Number.isFinite(threshold) || threshold < 0) {
    return null;
  }
  // Clear down to half the threshold, not just below it: stopping at the
  // threshold leaves the total riding the limit, so every subsequent turn
  // re-triggers and rewrites one more old result, breaking the provider
  // prompt-cache prefix on every request. The watermark is a best-effort
  // target — protected results may keep the total above it.
  const lowWatermark = Math.floor(threshold / 2);

  const pending = normalizePendingContent(pendingContent);
  const virtualHistory =
    pending.length > 0 ? [...history, ...pending] : history;
  const callIdentityById = buildToolCallIdentityById(virtualHistory);
  const { tool } = collectCompactablePartRefs(virtualHistory, callIdentityById);
  const charsByRef = new Map<string, number>();
  let totalChars = 0;
  let pendingChars = 0;
  for (const ref of tool) {
    const { chars, persisted } = getClearableToolOutput(
      getPart(virtualHistory, ref),
      callIdentityById,
    );
    if (chars <= 0) continue;
    // A persisted-output stub occupies the prompt like any other result, so it
    // joins the total the trigger reads; it just never joins `charsByRef`,
    // which is the set the clearing loop can spend.
    totalChars += chars;
    if (!persisted) {
      charsByRef.set(refKey(ref), chars);
    }
    if (ref.contentIndex >= history.length) {
      pendingChars += chars;
    }
  }
  if (totalChars <= threshold) {
    return null;
  }

  const preservedToolRefs = preserveReadFileResult
    ? buildPreservedReadRefs(
        virtualHistory,
        tool,
        callIdentityById,
        preserveReadFileResult,
      )
    : new Set<string>();
  const compactableToolRefs = tool.filter(
    (ref) => !preservedToolRefs.has(refKey(ref)),
  );
  // keepRecent protects the most-recent committed results that are
  // actually at risk of clearing — refs present in charsByRef (positive,
  // successful, uncleared output). Zero-char refs (errors, prior
  // placeholders, empty output) are never cleared, so letting them absorb
  // protection slots would strand real recent outputs unprotected.
  // Pending refs are excluded entirely: they are uncleared by
  // construction (contentIndex guard below), and a pending read_file
  // result may be a cache-hit placeholder rather than file bytes, so it
  // must not vouch for path residency either — an over-disarm only costs
  // a redundant re-read (issue #4239).
  const keepToolRefs = buildKeepRefs(
    compactableToolRefs.filter(
      (ref) => ref.contentIndex < history.length && charsByRef.has(refKey(ref)),
    ),
    keepRecent,
  );
  const clearRefs: PartRef[] = [];
  let remainingChars = totalChars;
  for (const ref of compactableToolRefs) {
    if (remainingChars <= lowWatermark) break;

    const key = refKey(ref);
    const chars = charsByRef.get(key) ?? 0;
    if (
      chars <= 0 ||
      ref.contentIndex >= history.length ||
      keepToolRefs.has(key)
    ) {
      continue;
    }

    clearRefs.push(ref);
    remainingChars -= chars;
  }

  // Persisted stubs are not spendable — their text is the only reference to
  // the saved bytes — but nested media on such a part is not part of that
  // reference and is re-sent on every request. The idle path reaches the
  // media-strip branch through the `hasNestedMedia` bypass; without these refs
  // the size trigger would keep reporting a total it refuses to reduce and the
  // inline bytes would stay resident until an idle pass. They add no
  // reclaimable chars, so the spend accounting above (and the reported
  // before/after totals) is unchanged; the clearing loop strips only the media
  // and leaves the stub text intact.
  for (const ref of compactableToolRefs) {
    const key = refKey(ref);
    if (ref.contentIndex >= history.length || keepToolRefs.has(key)) continue;
    const part = getPart(virtualHistory, ref);
    if (!part || !hasNestedMedia(part)) continue;
    if (!getClearableToolOutput(part, callIdentityById).persisted) continue;
    clearRefs.push(ref);
  }

  return {
    clearRefs,
    toolRefs: compactableToolRefs,
    keepToolRefs,
    toolResultCharsBefore: totalChars,
    toolResultCharsAfter: remainingChars - pendingChars,
    pendingToolResultChars: pendingChars,
    toolResultsTotalCharsThreshold: threshold,
    toolResultsLowWatermark: lowWatermark,
  };
}

// --- Main entry point ---

export type MicrocompactTriggerReason = 'force' | 'idle' | 'size' | 'model';

export type ModelPruneRejectionReason =
  | 'empty_summary'
  | 'not_found'
  | 'outside_current_turn'
  | 'not_compactable'
  | 'error_response'
  | 'already_pruned'
  | 'protected'
  | 'not_smaller';

export interface ModelPruneRejection {
  reason: ModelPruneRejectionReason;
  message: string;
}

export interface ModelPruneTarget {
  callId: string;
  summary: string;
}

export interface MicrocompactOptions {
  force?: boolean;
  sizeOnly?: boolean;
  pendingContent?: Content | Content[];
  preserveReadFileResult?: PreserveReadFileResult;
  /** Model-initiated single-call prune targeting one `functionResponse.id`. */
  modelPrune?: ModelPruneTarget;
  /**
   * Active model's effective context window in tokens. Scales the default
   * cumulative tool-result char threshold when the user has not explicitly
   * configured `toolResultsTotalCharsThreshold`.
   */
  contextWindowTokens?: number;
}

export interface MicrocompactMeta {
  triggerReason: MicrocompactTriggerReason;
  prunedCallId?: string;
  replacementText?: string;
  gapMinutes: number;
  thresholdMinutes: number;
  toolResultCharsBefore?: number;
  toolResultCharsAfter?: number;
  pendingToolResultChars?: number;
  toolResultsTotalCharsThreshold?: number;
  toolResultsLowWatermark?: number;
  /** Count of `tool`-kind results cleared (compactable tool outputs). */
  toolsCleared: number;
  /** Count of media parts cleared (`media` top-level + `nested-media` under non-compactable tools). */
  mediaCleared: number;
  /** Count of `tool`-kind results retained (recent-budget protected). */
  toolsKept: number;
  /** Count of media parts retained across both media kinds. */
  mediaKept: number;
  keepRecent: number;
  tokensSaved: number;
  /** Recovered paths of files whose read/edit/write result was blanked; the caller disarms their fast-path (issue #4239). */
  evictedReadPaths: string[];
  /** Memory bodies whose last remaining search_memory result was blanked. */
  evictedMemoryBodies?: MemoryBodyVersion[];
  /**
   * Count of blanked file results whose path could NOT be recovered
   * (e.g. provider didn't populate `functionCall.id`). Non-zero means
   * the caller MUST fall back to the blanket wipe — an unrecovered
   * armed entry would serve a dangling placeholder.
   */
  unresolvedEvictedReads: number;
  /** Count of blanked search_memory results whose body refs could not be recovered. */
  unresolvedEvictedMemoryBodies: number;
}

function findCurrentTurnStartIndex(history: Content[]): number {
  for (let ci = history.length - 1; ci >= 0; ci--) {
    const content = history[ci]!;
    if (
      content.role !== 'user' ||
      !content.parts ||
      content.parts.length === 0
    ) {
      continue;
    }
    if (isSystemReminderContent(content)) {
      continue;
    }
    // A content mixing user text with tool responses still starts a turn, so
    // the boundary is the presence of a non-response part, not the absence of
    // responses.
    if (content.parts.every((part) => part.functionResponse !== undefined)) {
      continue;
    }
    return ci;
  }
  // No recognizable boundary: fail closed rather than open the whole history.
  return history.length;
}

function planModelPrune(
  history: Content[],
  callIdentityById: ToolCallIdentityById,
  target: ModelPruneTarget,
  preserveReadFileResult?: PreserveReadFileResult,
):
  | { ref: PartRef; replacementText: string; callId: string }
  | { rejection: ModelPruneRejection } {
  const replacementText = formatPrunedToolResultSummary(target.summary);
  if (!replacementText) {
    return {
      rejection: {
        reason: 'empty_summary',
        message: 'Pruning requires a non-empty one-line summary.',
      },
    };
  }
  const callId = target.callId.trim();
  if (!callId) {
    return {
      rejection: {
        reason: 'not_found',
        message: 'call_id must be a non-empty string.',
      },
    };
  }

  let match: PartRef | undefined;
  for (let ci = history.length - 1; ci >= 0 && !match; ci--) {
    const content = history[ci]!;
    if (content.role !== 'user' || !content.parts) continue;
    for (let pi = content.parts.length - 1; pi >= 0; pi--) {
      if (content.parts[pi]?.functionResponse?.id === callId) {
        match = { contentIndex: ci, partIndex: pi, kind: 'tool' };
        break;
      }
    }
  }
  if (!match) {
    return {
      rejection: {
        reason: 'not_found',
        message: `No tool result found for call_id "${callId}".`,
      },
    };
  }

  const currentTurnStart = findCurrentTurnStartIndex(history);
  if (match.contentIndex < currentTurnStart) {
    return {
      rejection: {
        reason: 'outside_current_turn',
        message: `Tool result "${callId}" is from an earlier turn; only current-turn tool results can be pruned so the cached prompt prefix stays intact.`,
      },
    };
  }

  const part = getPart(history, match)!;
  const toolName = getResponseToolIdentity(part, callIdentityById)?.name;
  if (!toolName || !COMPACTABLE_TOOLS.has(toolName)) {
    return {
      rejection: {
        reason: 'not_compactable',
        message: `Tool result "${callId}" (${part.functionResponse?.name ?? 'unknown'}) cannot be pruned.`,
      },
    };
  }

  if (isErrorResponse(part)) {
    return {
      rejection: {
        reason: 'error_response',
        message: `Error tool result "${callId}" cannot be pruned.`,
      },
    };
  }

  if (isAlreadyCleared(part)) {
    return {
      rejection: {
        reason: 'already_pruned',
        message: `Tool result "${callId}" was already pruned or cleared.`,
      },
    };
  }

  if (
    preserveReadFileResult &&
    toolName === ToolNames.READ_FILE &&
    buildPreservedReadRefs(
      history,
      [match],
      callIdentityById,
      preserveReadFileResult,
    ).has(refKey(match))
  ) {
    return {
      rejection: {
        reason: 'protected',
        message: `Tool result "${callId}" is protected and cannot be pruned.`,
      },
    };
  }

  const output = part.functionResponse?.response?.['output'];
  const outputChars = typeof output === 'string' ? output.length : 0;
  if (!hasNestedMedia(part) && replacementText.length >= outputChars) {
    return {
      rejection: {
        reason: 'not_smaller',
        message: `Summary (${replacementText.length} chars) is not shorter than the existing tool result (${outputChars} chars); skipping prune.`,
      },
    };
  }

  return { ref: match, replacementText, callId };
}

export function formatMicrocompactionLog(meta: MicrocompactMeta): string {
  if (meta.triggerReason === 'model') {
    const target = meta.prunedCallId ? ` call_id=${meta.prunedCallId}` : '';
    return (
      `[MODEL-PRUNE MC] pruned${target}, ` +
      `cleared ${meta.toolsCleared} tool result(s) (~${meta.tokensSaved} tokens)`
    );
  }
  if (meta.triggerReason === 'size') {
    const pendingNote =
      meta.pendingToolResultChars && meta.pendingToolResultChars > 0
        ? ` (+${meta.pendingToolResultChars} pending)`
        : '';
    const virtualAfter =
      (meta.toolResultCharsAfter ?? 0) + (meta.pendingToolResultChars ?? 0);
    const targetNote =
      meta.toolResultsLowWatermark !== undefined
        ? `, target ${meta.toolResultsLowWatermark}` +
          (virtualAfter > meta.toolResultsLowWatermark
            ? ' (soft-exceeded)'
            : '')
        : '';
    return (
      `[TOOL-RESULT MC] tool result chars ${meta.toolResultCharsBefore} > ` +
      `${meta.toolResultsTotalCharsThreshold}, cleared ${meta.toolsCleared} ` +
      `tool result(s) (~${meta.tokensSaved} tokens), history now ` +
      `${meta.toolResultCharsAfter}${pendingNote}${targetNote}, kept ` +
      `${meta.toolsKept} tool result(s)`
    );
  }
  return (
    `[TIME-BASED MC] gap ${meta.gapMinutes}min > ${meta.thresholdMinutes}min, ` +
    `cleared ${meta.toolsCleared} tool result(s) + ${meta.mediaCleared} media (~${meta.tokensSaved} tokens), ` +
    `kept ${meta.toolsKept} tool / ${meta.mediaKept} media`
  );
}

/**
 * Microcompact history: clear old compactable tool results and media when the
 * idle/force trigger fires, or clear old compactable tool results only when
 * the cumulative tool-result size trigger fires.
 *
 * Pass `opts.force: true` to skip trigger checks and always run the full
 * clearing logic (used by `/compress-fast`). Pass `opts.sizeOnly: true` with
 * optional `pendingContent` for ToolResult turns.
 *
 * Returns the (potentially modified) history and optional metadata
 * about what was cleared (for logging by the caller).
 */
export function microcompactHistory(
  history: Content[],
  lastApiCompletionTimestamp: number | null,
  settings: ClearContextOnIdleSettings,
  opts?: MicrocompactOptions,
): {
  history: Content[];
  meta?: MicrocompactMeta;
  pruneRejection?: ModelPruneRejection;
} {
  const keepRecent = resolveKeepRecent(
    process.env['QWEN_MC_KEEP_RECENT'],
    settings.toolResultsNumToKeep,
  );

  let triggerReason: MicrocompactTriggerReason | undefined;
  let prunedCallId: string | undefined;
  let modelReplacementText: string | undefined;
  let gapMs = 0;
  let tool: PartRef[] = [];
  let media: PartRef[] = [];
  let nestedMedia: PartRef[] = [];
  let keepRefs = new Set<string>();
  let clearRefs: PartRef[] = [];
  let toolResultCharsBefore: number | undefined;
  let toolResultCharsAfter: number | undefined;
  let pendingToolResultChars: number | undefined;
  let toolResultsTotalCharsThreshold: number | undefined;
  let toolResultsLowWatermark: number | undefined;
  let keptPathHistory = history;
  let keptPathRefs: PartRef[] = [];
  let callIdentityById = buildToolCallIdentityById(history);

  if (opts?.modelPrune) {
    const plan = planModelPrune(
      history,
      callIdentityById,
      opts.modelPrune,
      opts.preserveReadFileResult,
    );
    if ('rejection' in plan) {
      return { history, pruneRejection: plan.rejection };
    }
    triggerReason = 'model';
    prunedCallId = plan.callId;
    modelReplacementText = plan.replacementText;
    ({ tool } = collectCompactablePartRefs(
      history,
      callIdentityById,
      opts.preserveReadFileResult,
    ));
    clearRefs = [plan.ref];
    const clearKey = refKey(plan.ref);
    keepRefs = new Set(tool.map(refKey).filter((k) => k !== clearKey));
    keptPathRefs = tool;
  } else if (opts?.force) {
    triggerReason = 'force';
  } else if (!opts?.sizeOnly) {
    const timeTrigger = evaluateTimeBasedTrigger(
      lastApiCompletionTimestamp,
      settings,
    );
    if (timeTrigger) {
      triggerReason = 'idle';
      gapMs = timeTrigger.gapMs;
    }
  }

  if (triggerReason === 'model') {
    // Already planned above.
  } else if (triggerReason === 'force' || triggerReason === 'idle') {
    ({ tool, media, nestedMedia } = collectCompactablePartRefs(
      history,
      callIdentityById,
      opts?.preserveReadFileResult,
    ));
    // Each kind gets its own keepRecent budget: setting
    // `toolResultsNumToKeep: 1` keeps 1 of each, not 1 total. This
    // matches what users typically expect when they configure the
    // threshold for "tool results".
    // Zero-char tool refs (errors, already-cleared placeholders, empty
    // output) are never clearable, so letting them absorb protection
    // slots would strand real recent outputs unprotected. Media-carrying
    // results (image/PDF reads) have empty text output but ARE clearable
    // on this path, so they must stay protection candidates. Media uses
    // the same budget by count but is always clearable.
    const keepToolRefs = buildKeepRefs(
      tool.filter((ref) => {
        const part = getPart(history, ref);
        const output = getClearableToolOutput(part, callIdentityById);
        // A persisted-output stub is never cleared, so spending a keepRecent
        // slot on it would strand an older ordinary result that the very same
        // pass then blanks.
        return (
          (output.chars > 0 && !output.persisted) ||
          (!!part && hasNestedMedia(part))
        );
      }),
      keepRecent,
    );
    keepRefs = new Set([
      ...keepToolRefs,
      ...media.slice(-keepRecent).map(refKey),
      ...nestedMedia.slice(-keepRecent).map(refKey),
    ]);
    const allRefs: PartRef[] = [...tool, ...media, ...nestedMedia];
    const toolKeys = new Set(tool.map(refKey));
    clearRefs = allRefs.filter((r) => {
      if (keepRefs.has(refKey(r))) return false;
      const part = getPart(history, r);
      // A persisted-output stub is resident but not reclaimable: clearing it
      // would destroy the only reference to the saved bytes. Zero-character
      // non-media tool refs are never clearable either (mirrors the size
      // path's skip). Both are excluded from keepRecent candidates above, so
      // without this guard they would be blanked here. The `hasNestedMedia`
      // bypass keeps a stub whose media alone is reclaimable in the list; the
      // clearing loop then drops the media and leaves the text untouched.
      if (toolKeys.has(refKey(r)) && !(part && hasNestedMedia(part))) {
        const { chars, persisted } = getClearableToolOutput(
          part,
          callIdentityById,
        );
        if (chars === 0 || persisted) {
          return false;
        }
      }
      return true;
    });
    keptPathRefs = tool;
  } else {
    const pending = normalizePendingContent(opts?.pendingContent);
    const sizePlan = planSizeBasedClearing(
      history,
      settings,
      keepRecent,
      pending,
      opts?.preserveReadFileResult,
      opts?.contextWindowTokens,
    );
    if (!sizePlan) {
      return { history };
    }
    triggerReason = 'size';
    tool = sizePlan.toolRefs.filter((r) => r.contentIndex < history.length);
    keptPathHistory =
      pending.length > 0 ? [...history, ...pending] : keptPathHistory;
    callIdentityById = buildToolCallIdentityById(keptPathHistory);
    keptPathRefs = sizePlan.toolRefs;
    keepRefs = sizePlan.keepToolRefs;
    clearRefs = sizePlan.clearRefs;
    toolResultCharsBefore = sizePlan.toolResultCharsBefore;
    toolResultCharsAfter = sizePlan.toolResultCharsAfter;
    pendingToolResultChars = sizePlan.pendingToolResultChars;
    toolResultsTotalCharsThreshold = sizePlan.toolResultsTotalCharsThreshold;
    toolResultsLowWatermark = sizePlan.toolResultsLowWatermark;
  }

  if (clearRefs.length === 0 && triggerReason !== 'size') {
    return { history };
  }

  const evictedReadPaths = new Set<string>();
  const clearedMemoryBodies = new Map<string, MemoryBodyVersion>();
  let unresolvedEvictedReads = 0;
  let unresolvedEvictedMemoryBodies = 0;

  let tokensSaved = 0;
  let toolsCleared = 0;
  let mediaCleared = 0;
  let result = history;

  if (clearRefs.length > 0) {
    const clearMap = buildClearMap(clearRefs);
    const callIdToFilePath = buildCallIdToFilePath(callIdentityById);
    const keptFilePaths = buildKeptFilePaths(
      keptPathHistory,
      keptPathRefs,
      keepRefs,
      callIdToFilePath,
      callIdentityById,
    );

    result = history.map((content, ci) => {
      const partsToClean = clearMap.get(ci);
      if (!partsToClean || !content.parts) return content;

      let touched = false;
      const newParts = content.parts.map((part, pi) => {
        const kind = partsToClean.get(pi);
        if (kind === undefined) return part;
        if (isAlreadyCleared(part)) return part;

        const toolName = getResponseToolIdentity(part, callIdentityById)?.name;
        if (
          kind === 'tool' &&
          part.functionResponse &&
          toolName &&
          COMPACTABLE_TOOLS.has(toolName) &&
          !isErrorResponse(part)
        ) {
          // Same predicate the plan counted with. The plan only sees refs it
          // can account for; re-checking here keeps a stub that reached the
          // clear list some other way from losing its saved-output reference.
          // Model-initiated prunes explicitly opted in to replace this result
          // with a summary, so persisted-output stubs remain prunable there.
          if (
            triggerReason !== 'model' &&
            getClearableToolOutput(part, callIdentityById).persisted
          ) {
            // The saved-path text must survive, but the nested media is not
            // part of that reference — and a stub only lands in the clear list
            // through the `hasNestedMedia` bypass, so refusing the whole ref
            // would leave the inline bytes resident for the rest of the
            // conversation. Strip the media, keep the text.
            if (!hasNestedMedia(part)) return part;
            tokensSaved += estimateNestedMediaTokens(part);
            mediaCleared++;
            touched = true;
            return clearPart(part, 'nested-media');
          }
          const replacement =
            triggerReason === 'model'
              ? modelReplacementText
              : toolName === ToolNames.READ_FILE
                ? formatClearedReadFilePlaceholder(part, callIdentityById)
                : undefined;
          const beforeTokens = estimatePartTokens(part);
          tokensSaved +=
            triggerReason === 'model' && replacement
              ? beforeTokens - Math.ceil(replacement.length / 4)
              : beforeTokens;
          toolsCleared++;
          touched = true;
          // Record the blanked file's path so the caller disarms its
          // fast-path unless a kept result for the same path is still
          // quotable from history. If unrecoverable, count it so the
          // caller falls back to the blanket wipe (issue #4239).
          if (FILE_PATH_TOOLS.has(toolName)) {
            const filePaths = getFilePathsForResponse(
              part,
              callIdToFilePath,
              callIdentityById,
            );
            if (filePaths && filePaths.length > 0) {
              for (const p of filePaths) {
                if (!keptFilePaths.has(p)) {
                  evictedReadPaths.add(p);
                }
              }
            } else {
              unresolvedEvictedReads++;
            }
          }
          if (toolName === ToolNames.SEARCH_MEMORY) {
            const bodies = getMemoryBodySlicesForResponse(
              part,
              callIdentityById,
            );
            if (!bodies) {
              unresolvedEvictedMemoryBodies++;
            } else {
              for (const body of bodies) {
                clearedMemoryBodies.set(memoryBodyVersionKey(body), body);
              }
            }
          }
          return clearPart(part, 'tool', replacement);
        }

        if (
          kind === 'nested-media' &&
          part.functionResponse &&
          !isErrorResponse(part)
        ) {
          // Non-compactable tool result: keep response.output, drop only
          // the nested media on functionResponse.parts.
          tokensSaved += estimateNestedMediaTokens(part);
          mediaCleared++;
          touched = true;
          return clearPart(part, 'nested-media');
        }

        if (kind === 'media' && (part.inlineData || part.fileData)) {
          tokensSaved += estimatePartTokens(part);
          mediaCleared++;
          touched = true;
          return clearPart(part, 'media');
        }

        return part;
      });

      if (!touched) return content;
      return { ...content, parts: newParts };
    });
  }

  // A model prune replaces one result on request, so it stays applied even
  // when the replacement estimates to the same token count.
  if (
    tokensSaved === 0 &&
    triggerReason !== 'size' &&
    triggerReason !== 'model'
  ) {
    return { history };
  }

  const thresholdMinutes = settings.toolResultsThresholdMinutes ?? 60;
  // Only count items that were actually protected by keepRecent, not
  // already-cleared items that were skipped during the clearing pass.
  const toolsKept = tool.filter((r) => keepRefs.has(refKey(r))).length;
  const mediaKept =
    triggerReason === 'size'
      ? 0
      : Math.min(media.length + nestedMedia.length, keepRecent);
  const residentMemoryBodies = new Set(
    collectResidentMemoryBodies(result).map(memoryBodyVersionKey),
  );

  return {
    history: result,
    meta: {
      triggerReason,
      ...(prunedCallId !== undefined ? { prunedCallId } : {}),
      ...(modelReplacementText !== undefined
        ? { replacementText: modelReplacementText }
        : {}),
      gapMinutes: Math.round(gapMs / 60_000),
      thresholdMinutes,
      toolResultCharsBefore,
      toolResultCharsAfter,
      pendingToolResultChars,
      toolResultsTotalCharsThreshold,
      toolResultsLowWatermark,
      toolsCleared,
      mediaCleared,
      toolsKept,
      mediaKept,
      keepRecent,
      tokensSaved,
      evictedReadPaths: [...evictedReadPaths],
      evictedMemoryBodies: [...clearedMemoryBodies.values()]
        .filter((body) => !residentMemoryBodies.has(memoryBodyVersionKey(body)))
        .map(({ memoryRef, mtimeMs }) => ({ memoryRef, mtimeMs })),
      unresolvedEvictedReads,
      unresolvedEvictedMemoryBodies,
    },
  };
}

function resolveKeepRecent(
  envValue: string | undefined,
  settingsValue: number | undefined,
): number {
  const normalize = (value: number | undefined): number | undefined => {
    if (value === undefined || !Number.isSafeInteger(value)) return undefined;
    return Math.max(1, value);
  };

  if (envValue !== undefined) {
    const trimmed = envValue.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const envKeep = normalize(Number(trimmed));
      if (envKeep !== undefined) return envKeep;
    }
  }

  return normalize(settingsValue) ?? 5;
}
