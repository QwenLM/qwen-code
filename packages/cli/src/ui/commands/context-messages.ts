/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Content, Part } from '@google/genai';
import {
  DEFAULT_CONTEXT_MESSAGES_LIMIT,
  MAX_CONTEXT_MESSAGES_LIMIT,
} from '@qwen-code/acp-protocol/child/families/context-status.js';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  isSystemReminderContent,
  isWrappedSystemReminderPart,
} from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { isAutoMemoryRecallPart } from '@qwen-code/qwen-code-core/memory/request-context.js';
import {
  isDeliveredNotificationTurn,
  isTaskNotificationEnvelope,
} from '@qwen-code/qwen-code-core/services/api-user-prompt.js';
import {
  estimatePartChars,
  sanitizeMimeForPlaceholder,
  TOKEN_TO_CHAR_RATIO,
} from '@qwen-code/qwen-code-core/services/compactionInputSlimming.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import {
  consumeGuardedBudget,
  DEFAULT_GUARDED_JSON_NODES,
  safeArrayLength,
  safeIsArray,
  safeReadOwn,
  safeUnboxString,
  walkGuardedJson,
  type GuardedJsonBudget,
  type GuardedJsonPolicy,
} from './context-json-sanitize.js';
import {
  consumeBilledSkillBody,
  estimateFunctionResponseTokens,
  resolveContextSnapshot,
  safeJsonStringify,
  safeMediaPartForEstimate,
  type ResolvedContextSnapshot,
} from './contextCommand.js';

export type ContextMessageSort = 'order' | 'tokens_desc';
export type ContextMessageFilter =
  | 'all'
  | 'compressed'
  | 'reminder'
  | 'tool'
  | 'user_model';

export interface ContextMessagesOptions {
  offset?: number;
  limit?: number;
  sort?: ContextMessageSort;
  filter?: ContextMessageFilter;
}

export type ContextMessageKind =
  | 'compressed_summary'
  | 'post_compact_attachment'
  | 'system_reminder'
  | 'task_notification'
  | 'tool_call'
  | 'tool_response'
  | 'user'
  | 'model'
  | 'unknown';

export interface ContextMessagePartSummary {
  partIndex: number;
  kind:
    | 'text'
    | 'system_reminder'
    | 'memory_recall'
    | 'task_notification'
    | 'function_call'
    | 'function_response'
    | 'media'
    | 'thought';
  label: string;
  estimatedTokens: number;
  billedCategory?: 'skills';
  previewText: string;
  mimeType?: string;
}

export interface ContextMessageIndexEntry {
  index: number;
  role: 'user' | 'model' | 'unknown';
  kind: ContextMessageKind;
  estimatedTokens: number;
  messagesBilledTokens: number;
  previewText: string;
  partCount: number;
  parts: ContextMessagePartSummary[];
  hasMedia: boolean;
  isCompressedPrefix?: boolean;
}

export interface ContextMessagesStatus {
  snapshotRevision: string;
  totalEntries: number;
  filteredEntries: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  totalEstimatedTokens: number;
  compressedPrefixCount: number;
  entries: ContextMessageIndexEntry[];
}

const MAX_PREVIEW_CHARS = 240;
const MAX_PREVIEW_SCAN_CHARS = 16_384;
const MAX_PREVIEW_LEADING_WHITESPACE = 65_536;
const MAX_SANITIZE_CHARS = 128 * 1024;

function compactPreview(text: string, limit = MAX_PREVIEW_CHARS): string {
  let out = '';
  let count = 0;
  let scanned = 0;
  let skippedLeading = 0;
  let pendingSpace = false;
  let truncated = false;
  for (const ch of text) {
    const isSpace = /\s/.test(ch);
    if (count === 0 && isSpace) {
      skippedLeading += 1;
      if (skippedLeading > MAX_PREVIEW_LEADING_WHITESPACE) break;
      continue;
    }
    scanned += 1;
    if (scanned > MAX_PREVIEW_SCAN_CHARS) {
      truncated = count > 0;
      break;
    }
    if (isSpace) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      if (count >= limit) {
        truncated = true;
        break;
      }
      out += ' ';
      count += 1;
      pendingSpace = false;
    }
    if (count >= limit) {
      truncated = true;
      break;
    }
    out += ch;
    count += 1;
  }
  if (!truncated) return out;
  return `${Array.from(out)
    .slice(0, Math.max(0, limit - 1))
    .join('')}…`;
}

function clampMimeType(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const sanitized = sanitizeMimeForPlaceholder(raw);
  return sanitized.length > 0 ? sanitized : undefined;
}

function mediaPlaceholderFromSafe(safe: Part, tokens: number): string {
  const mimeType =
    clampMimeType(safe.inlineData?.mimeType ?? safe.fileData?.mimeType) ??
    'binary';
  return `[media: ${mimeType}, ~${tokens} tokens (estimated)]`;
}

function mediaPlaceholderForNormalized(
  normalized: Part,
  imageTokenEstimate: number,
): string {
  const tokens = Math.ceil(
    estimatePartChars(normalized, imageTokenEstimate) / TOKEN_TO_CHAR_RATIO,
  );
  return mediaPlaceholderFromSafe(normalized, tokens);
}

function stringifySanitized(value: unknown, space?: number): string {
  try {
    return JSON.stringify(value, null, space) ?? 'null';
  } catch {
    return '"(unserializable)"';
  }
}

function isMediaCarrierObject(
  value: unknown,
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || safeIsArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    safeUnboxString(safeReadOwn(record, 'mimeType')) !== undefined ||
    safeUnboxString(safeReadOwn(record, 'data')) !== undefined ||
    safeUnboxString(safeReadOwn(record, 'fileUri')) !== undefined
  );
}

function normalizeMediaCarrierEntry(
  kind: 'inlineData' | 'fileData',
  entry: Record<string, unknown>,
): Part {
  const rawMime = safeUnboxString(safeReadOwn(entry, 'mimeType'));
  const mimeType = rawMime && rawMime.length > 0 ? rawMime : 'binary';
  if (kind === 'inlineData') {
    const rawData = safeUnboxString(safeReadOwn(entry, 'data'));
    return {
      inlineData: {
        mimeType,
        ...(rawData !== undefined ? { data: rawData } : {}),
      },
    };
  }
  const rawUri = safeUnboxString(safeReadOwn(entry, 'fileUri'));
  return {
    fileData: {
      mimeType,
      ...(rawUri !== undefined ? { fileUri: rawUri } : {}),
    },
  };
}

function isStandaloneMediaWrapper(
  record: Record<string, unknown>,
  keys: readonly string[],
): {
  kind: 'inlineData' | 'fileData';
  carrier: Record<string, unknown>;
} | null {
  const hasInlineKey = keys.includes('inlineData');
  const hasFileKey = keys.includes('fileData');
  if (
    hasInlineKey === hasFileKey ||
    !keys.every(
      (key) =>
        key === 'inlineData' ||
        key === 'fileData' ||
        key === 'thoughtSignature' ||
        key === 'partMetadata',
    )
  ) {
    return null;
  }
  const kind = hasInlineKey ? 'inlineData' : 'fileData';
  const rawCarrier = safeReadOwn(record, kind);
  return isMediaCarrierObject(rawCarrier)
    ? { kind, carrier: rawCarrier }
    : null;
}

function createMediaRedactionPolicy(
  imageTokenEstimate: number,
  state: { hasMedia: boolean },
): GuardedJsonPolicy {
  return {
    replaceObject(record, keys, budget) {
      const standalone = isStandaloneMediaWrapper(record, keys);
      if (!standalone) return undefined;
      state.hasMedia = true;
      const normalized = normalizeMediaCarrierEntry(
        standalone.kind,
        standalone.carrier,
      );
      const placeholder = mediaPlaceholderForNormalized(
        normalized,
        imageTokenEstimate,
      );
      consumeGuardedBudget(budget, placeholder.length);
      return { replaced: true, value: placeholder };
    },
    replaceField(key, entry, budget) {
      if (
        (key === 'inlineData' || key === 'fileData') &&
        isMediaCarrierObject(entry)
      ) {
        state.hasMedia = true;
        const normalized = normalizeMediaCarrierEntry(key, entry);
        const placeholder = mediaPlaceholderForNormalized(
          normalized,
          imageTokenEstimate,
        );
        consumeGuardedBudget(budget, placeholder.length);
        return { replaced: true, value: placeholder };
      }
      if (key === 'thoughtSignature') {
        return { replaced: true, value: '(signature omitted)' };
      }
      return undefined;
    },
  };
}

function createMediaDetectionPolicy(state: {
  hasMedia: boolean;
}): GuardedJsonPolicy {
  return {
    stop: () => state.hasMedia,
    replaceObject(record, keys) {
      if (!isStandaloneMediaWrapper(record, keys)) return undefined;
      state.hasMedia = true;
      return { replaced: true, value: undefined };
    },
    replaceField(key, entry) {
      if (
        (key === 'inlineData' || key === 'fileData') &&
        isMediaCarrierObject(entry)
      ) {
        state.hasMedia = true;
        return { replaced: true, value: undefined };
      }
      return undefined;
    },
  };
}

const DETECTION_CHAR_BUDGET = Number.MAX_SAFE_INTEGER;

function walkMediaDetection(value: unknown, seen: WeakSet<object>): boolean {
  const state = { hasMedia: false };
  walkGuardedJson(value, {
    budget: {
      remaining: DEFAULT_GUARDED_JSON_NODES,
      chars: DETECTION_CHAR_BUDGET,
    },
    seen,
    policy: createMediaDetectionPolicy(state),
  });
  return state.hasMedia;
}

function detectFunctionCallMedia(part: Part): boolean {
  const call = part.functionCall;
  if (!call || typeof call !== 'object') return false;
  const callRecord = call as unknown as Record<string, unknown>;
  const seen = new WeakSet<object>();
  for (const field of [
    safeReadOwn(callRecord, 'id'),
    safeReadOwn(callRecord, 'name'),
    safeReadOwn(callRecord, 'args'),
  ]) {
    if (field === undefined) continue;
    if (walkMediaDetection(field, seen)) return true;
  }
  return false;
}

function sanitizeFunctionCallWithMeta(
  part: Part,
  imageTokenEstimate: number,
): { safe: Record<string, unknown>; hasMedia: boolean; truncated: boolean } {
  const call = part.functionCall;
  if (!call || typeof call !== 'object') {
    return { safe: { name: '', args: {} }, hasMedia: false, truncated: false };
  }
  const callRecord = call as unknown as Record<string, unknown>;
  const seen = new WeakSet<object>();
  const budget: GuardedJsonBudget = {
    remaining: DEFAULT_GUARDED_JSON_NODES,
    chars: MAX_SANITIZE_CHARS,
  };
  const state = { hasMedia: false };
  const policy = createMediaRedactionPolicy(imageTokenEstimate, state);
  const rawId = safeReadOwn(callRecord, 'id');
  const rawName = safeReadOwn(callRecord, 'name');
  const rawArgs = safeReadOwn(callRecord, 'args');
  const safe: Record<string, unknown> = {
    ...(rawId !== undefined
      ? { id: walkGuardedJson(rawId, { budget, seen, policy }) }
      : {}),
    name: walkGuardedJson(rawName ?? '', { budget, seen, policy }),
    args: walkGuardedJson(rawArgs ?? {}, { budget, seen, policy }),
  };
  const truncated = budget.truncated === true;
  const hasMedia =
    state.hasMedia || (truncated && detectFunctionCallMedia(part));
  return { safe, hasMedia, truncated };
}

function sanitizeFunctionResponseWithMeta(
  part: Part,
  imageTokenEstimate: number,
): { safe: Record<string, unknown>; hasMedia: boolean; truncated: boolean } {
  const response = part.functionResponse;
  if (!response || typeof response !== 'object') {
    return { safe: {}, hasMedia: false, truncated: false };
  }
  const responseRecord = response as unknown as Record<string, unknown>;
  const seen = new WeakSet<object>();
  const responseBudget: GuardedJsonBudget = {
    remaining: DEFAULT_GUARDED_JSON_NODES,
    chars: MAX_SANITIZE_CHARS,
  };
  const responseState = { hasMedia: false };
  const responsePolicy = createMediaRedactionPolicy(
    imageTokenEstimate,
    responseState,
  );
  const rawId = safeReadOwn(responseRecord, 'id');
  const rawName = safeReadOwn(responseRecord, 'name');
  const payload = safeReadOwn(responseRecord, 'response');
  const nested = safeReadOwn(responseRecord, 'parts');
  const safe: Record<string, unknown> = {
    ...(rawId !== undefined
      ? {
          id: walkGuardedJson(rawId, {
            budget: responseBudget,
            seen,
            policy: responsePolicy,
          }),
        }
      : {}),
    name: walkGuardedJson(rawName, {
      budget: responseBudget,
      seen,
      policy: responsePolicy,
    }),
    response: walkGuardedJson(payload, {
      budget: responseBudget,
      seen,
      policy: responsePolicy,
    }),
  };
  let hasMedia = responseState.hasMedia;
  let truncated = responseBudget.truncated === true;
  if (safeIsArray(nested)) {
    const length = safeArrayLength(nested) ?? 0;
    if (length > 0) {
      const partsBudget: GuardedJsonBudget = {
        remaining: DEFAULT_GUARDED_JSON_NODES,
        chars: MAX_SANITIZE_CHARS,
      };
      const partsState = { hasMedia: false };
      const partsPolicy = createMediaRedactionPolicy(
        imageTokenEstimate,
        partsState,
      );
      const safeParts: unknown[] = [];
      for (let i = 0; i < length; i++) {
        if (!consumeGuardedBudget(partsBudget, 16)) {
          safeParts.push('(truncated)');
          break;
        }
        let inner: unknown;
        try {
          inner = nested[i];
        } catch {
          safeParts.push('(unreadable)');
          continue;
        }
        if (!inner || typeof inner !== 'object') {
          safeParts.push('(omitted part)');
          continue;
        }
        safeParts.push(
          walkGuardedJson(inner, {
            budget: partsBudget,
            seen,
            policy: partsPolicy,
          }),
        );
      }
      hasMedia = hasMedia || partsState.hasMedia;
      truncated = truncated || partsBudget.truncated === true;
      safe['parts'] = safeParts;
    }
  }
  if (truncated && !hasMedia) hasMedia = detectFunctionResponseMedia(part);
  return { safe, hasMedia, truncated };
}

function detectFunctionResponseMedia(part: Part): boolean {
  const response = part.functionResponse;
  if (!response || typeof response !== 'object') return false;
  const responseRecord = response as unknown as Record<string, unknown>;
  const seen = new WeakSet<object>();
  const nested = safeReadOwn(responseRecord, 'parts');
  if (safeIsArray(nested)) {
    const length = safeArrayLength(nested) ?? 0;
    if (length > 0) {
      const partsBudget = {
        remaining: DEFAULT_GUARDED_JSON_NODES,
        chars: DETECTION_CHAR_BUDGET,
      };
      const partsState = { hasMedia: false };
      const partsPolicy = createMediaDetectionPolicy(partsState);
      for (let i = 0; i < length; i++) {
        if (partsState.hasMedia || !consumeGuardedBudget(partsBudget, 16)) {
          break;
        }
        let inner: unknown;
        try {
          inner = nested[i];
        } catch {
          continue;
        }
        if (!inner || typeof inner !== 'object') continue;
        walkGuardedJson(inner, {
          budget: partsBudget,
          seen,
          policy: partsPolicy,
        });
      }
      if (partsState.hasMedia) return true;
    }
  }
  const responseBudget = {
    remaining: DEFAULT_GUARDED_JSON_NODES,
    chars: DETECTION_CHAR_BUDGET,
  };
  const responseState = { hasMedia: false };
  const responsePolicy = createMediaDetectionPolicy(responseState);
  for (const field of [
    safeReadOwn(responseRecord, 'id'),
    safeReadOwn(responseRecord, 'name'),
    safeReadOwn(responseRecord, 'response'),
  ]) {
    if (field === undefined) continue;
    walkGuardedJson(field, {
      budget: responseBudget,
      seen,
      policy: responsePolicy,
    });
    if (responseState.hasMedia) return true;
  }
  return false;
}

type PartKind = ContextMessagePartSummary['kind'];

interface ProjectedPart {
  original: Part;
  kind: PartKind;
  summary: ContextMessagePartSummary;
  messagesTokens: number;
  hasMedia: boolean;
  sanitizedJson?: Record<string, unknown>;
  bodyTruncated?: boolean;
}

interface ProjectedEntry {
  source: Content;
  summary: ContextMessageIndexEntry;
  parts: ProjectedPart[];
  promptId?: string;
}

interface ProjectionContext {
  resolved: ResolvedContextSnapshot;
  remainingSkillBodies: Set<string>;
}

function projectPart(
  part: Part,
  partIndex: number,
  role: ContextMessageIndexEntry['role'],
  ctx: ProjectionContext,
): ProjectedPart {
  const { resolved } = ctx;
  const countText = resolved.countText;
  const imageTokenEstimate = resolved.imageTokenEstimate;
  let kind: PartKind;
  let label: string;
  let estimatedTokens = 0;
  let messagesTokens = 0;
  let billedCategory: 'skills' | undefined;
  let previewText = '';
  let mimeType: string | undefined;
  let hasMedia = false;
  let sanitizedJson: Record<string, unknown> | undefined;
  let bodyTruncated = false;

  if (typeof part.text === 'string') {
    if (isAutoMemoryRecallPart(part)) {
      kind = 'memory_recall';
      label = 'Memory recall';
    } else if (role === 'user' && isTaskNotificationEnvelope(part.text)) {
      kind = 'task_notification';
      label = 'Task notification';
    } else if (role === 'user' && isWrappedSystemReminderPart(part)) {
      kind = 'system_reminder';
      label = 'System reminder';
    } else if (part.thought === true) {
      kind = 'thought';
      label = 'Thought';
    } else {
      kind = 'text';
      label = 'Text';
    }
    estimatedTokens = countText(part.text);
    if (resolved.skills.billedListingTexts.has(part.text)) {
      billedCategory = 'skills';
      messagesTokens = 0;
    } else {
      messagesTokens = estimatedTokens;
    }
    previewText = compactPreview(part.text);
  } else if (part.inlineData || part.fileData) {
    kind = 'media';
    hasMedia = true;
    const safeMedia = safeMediaPartForEstimate(part);
    const rawMime =
      safeMedia.inlineData?.mimeType ?? safeMedia.fileData?.mimeType;
    mimeType =
      rawMime && rawMime !== 'binary' ? clampMimeType(rawMime) : undefined;
    label = mimeType ? `Media (${mimeType})` : 'Media';
    estimatedTokens = Math.ceil(
      estimatePartChars(safeMedia, imageTokenEstimate) / TOKEN_TO_CHAR_RATIO,
    );
    messagesTokens = estimatedTokens;
    previewText = mediaPlaceholderFromSafe(safeMedia, estimatedTokens);
  } else if (part.functionCall) {
    kind = 'function_call';
    const callRecord = part.functionCall as unknown as Record<string, unknown>;
    const rawName = safeReadOwn(callRecord, 'name');
    label = typeof rawName === 'string' && rawName ? rawName : 'Tool call';
    estimatedTokens = countText(safeJsonStringify(part.functionCall));
    messagesTokens = estimatedTokens;
    const sanitized = sanitizeFunctionCallWithMeta(part, imageTokenEstimate);
    hasMedia = sanitized.hasMedia;
    sanitizedJson = sanitized.safe;
    bodyTruncated = sanitized.truncated;
    previewText = compactPreview(
      `${label}(${stringifySanitized(sanitized.safe['args'] ?? {})})`,
    );
  } else if (part.functionResponse) {
    kind = 'function_response';
    const respRecord = part.functionResponse as unknown as Record<
      string,
      unknown
    >;
    const rawName = safeReadOwn(respRecord, 'name');
    label = typeof rawName === 'string' && rawName ? rawName : 'Tool response';
    estimatedTokens = estimateFunctionResponseTokens(
      part,
      imageTokenEstimate,
      countText,
    );
    if (
      rawName === ToolNames.SKILL &&
      consumeBilledSkillBody(part, ctx.remainingSkillBodies)
    ) {
      billedCategory = 'skills';
      messagesTokens = 0;
    } else {
      messagesTokens = estimatedTokens;
    }
    const responseObj = safeReadOwn(respRecord, 'response');
    const output =
      responseObj && typeof responseObj === 'object'
        ? safeReadOwn(responseObj as Record<string, unknown>, 'output')
        : undefined;
    if (typeof output === 'string') {
      previewText = compactPreview(output);
      hasMedia = detectFunctionResponseMedia(part);
    } else {
      const sanitized = sanitizeFunctionResponseWithMeta(
        part,
        imageTokenEstimate,
      );
      hasMedia = sanitized.hasMedia;
      sanitizedJson = sanitized.safe;
      bodyTruncated = sanitized.truncated;
      previewText = compactPreview(stringifySanitized(sanitized.safe));
    }
  } else {
    kind = part.thought === true ? 'thought' : 'text';
    label = part.thought === true ? 'Thought' : 'Text';
    if (part.thoughtSignature) previewText = '(signature omitted)';
  }

  return {
    original: part,
    kind,
    messagesTokens,
    hasMedia,
    bodyTruncated,
    ...(sanitizedJson ? { sanitizedJson } : {}),
    summary: {
      partIndex,
      kind,
      label,
      estimatedTokens,
      ...(billedCategory ? { billedCategory } : {}),
      previewText,
      ...(mimeType ? { mimeType } : {}),
    },
  };
}

function classifyEntry(
  index: number,
  role: 'user' | 'model' | 'unknown',
  source: Content,
  parts: readonly ProjectedPart[],
  compressedPrefixLength: number,
): ContextMessageKind {
  const hasFunctionCall = parts.some((p) => p.kind === 'function_call');
  const hasFunctionResponse = parts.some((p) => p.kind === 'function_response');
  if (index < compressedPrefixLength) {
    if (index < 2) return 'compressed_summary';
    if (hasFunctionCall) return 'tool_call';
    if (hasFunctionResponse) return 'tool_response';
    return 'post_compact_attachment';
  }
  if (role === 'user' && isDeliveredNotificationTurn(source)) {
    return 'task_notification';
  }
  if (role === 'user' && isSystemReminderContent(source)) {
    return 'system_reminder';
  }
  if (hasFunctionCall) return 'tool_call';
  if (hasFunctionResponse) return 'tool_response';
  return role;
}

function feedPrefixed(hash: ReturnType<typeof createHash>, raw: unknown) {
  let value: string;
  if (typeof raw === 'string') {
    value = raw;
  } else if (raw === null || raw === undefined) {
    value = '';
  } else if (typeof raw === 'object') {
    value = safeJsonStringify(raw);
  } else if (typeof raw === 'function') {
    value = '(function)';
  } else {
    try {
      value = String(raw);
    } catch {
      value = '(unreadable)';
    }
  }
  hash.update(`${value.length}:`);
  hash.update(value);
  hash.update(';');
}

function computeSnapshotRevision(
  entries: readonly ProjectedEntry[],
  resolved: ResolvedContextSnapshot,
  compressedPrefixCount: number,
): string {
  const hash = createHash('sha256');
  feedPrefixed(
    hash,
    `${resolved.history.length}:${resolved.conversationHistory.length}:${resolved.conversationTokens}:${compressedPrefixCount}`,
  );
  for (const entry of entries) {
    feedPrefixed(hash, entry.summary.role);
    feedPrefixed(hash, entry.summary.kind);
    feedPrefixed(hash, entry.promptId ?? '');
    feedPrefixed(hash, String(entry.parts.length));
    for (const projectedPart of entry.parts) {
      const part = projectedPart.original;
      feedPrefixed(hash, projectedPart.kind);
      feedPrefixed(hash, projectedPart.summary.billedCategory ?? '');
      if (typeof part.text === 'string') {
        feedPrefixed(hash, part.thought === true ? 'tt' : 't');
        feedPrefixed(hash, part.text);
      } else if (part.inlineData || part.fileData) {
        feedPrefixed(hash, 'm');
        if (part.inlineData) {
          feedPrefixed(hash, 'i');
          feedPrefixed(
            hash,
            typeof part.inlineData === 'object'
              ? safeReadOwn(
                  part.inlineData as unknown as Record<string, unknown>,
                  'mimeType',
                )
              : part.inlineData,
          );
          feedPrefixed(
            hash,
            typeof part.inlineData === 'object'
              ? safeReadOwn(
                  part.inlineData as unknown as Record<string, unknown>,
                  'data',
                )
              : undefined,
          );
        }
        if (part.fileData) {
          feedPrefixed(hash, 'f');
          feedPrefixed(
            hash,
            typeof part.fileData === 'object'
              ? safeReadOwn(
                  part.fileData as unknown as Record<string, unknown>,
                  'mimeType',
                )
              : part.fileData,
          );
          feedPrefixed(
            hash,
            typeof part.fileData === 'object'
              ? safeReadOwn(
                  part.fileData as unknown as Record<string, unknown>,
                  'fileUri',
                )
              : undefined,
          );
        }
      } else if (part.functionCall) {
        feedPrefixed(hash, 'c');
        feedPrefixed(hash, safeJsonStringify(part.functionCall));
      } else if (part.functionResponse) {
        const respRecord = part.functionResponse as unknown as Record<
          string,
          unknown
        >;
        feedPrefixed(hash, 'r');
        feedPrefixed(
          hash,
          safeJsonStringify({
            id: safeReadOwn(respRecord, 'id'),
            name: safeReadOwn(respRecord, 'name'),
            response: safeReadOwn(respRecord, 'response'),
          }),
        );
        const nestedParts = safeReadOwn(respRecord, 'parts');
        if (nestedParts !== undefined) {
          feedPrefixed(hash, 'rp');
          feedPrefixed(hash, safeJsonStringify(nestedParts));
        }
      } else {
        feedPrefixed(hash, part.thought === true ? 'et' : 'e');
      }
      if (part.thoughtSignature) {
        feedPrefixed(hash, 's');
        feedPrefixed(hash, part.thoughtSignature);
      }
    }
  }
  const digest = hash.digest('hex').slice(0, 16);
  return `v2:${resolved.history.length}:${resolved.conversationHistory.length}:${digest}`;
}

function projectContextMessages(resolved: ResolvedContextSnapshot): {
  entries: ProjectedEntry[];
  compressedPrefixCount: number;
  snapshotRevision: string;
} {
  const ctx: ProjectionContext = {
    resolved,
    remainingSkillBodies: new Set(resolved.skills.loadedContentNames.keys()),
  };
  const compressedPrefixCount = Math.min(
    resolved.compressedPrefixLength,
    resolved.conversationHistory.length,
  );
  const entries: ProjectedEntry[] = resolved.conversationHistory.map(
    (source, index) => {
      const role =
        source.role === 'user'
          ? 'user'
          : source.role === 'model'
            ? 'model'
            : 'unknown';
      const parts = (source.parts ?? []).map((part, partIndex) =>
        projectPart(part, partIndex, role, ctx),
      );
      const kind = classifyEntry(
        index,
        role,
        source,
        parts,
        compressedPrefixCount,
      );
      const estimatedTokens = parts.reduce(
        (sum, part) => sum + part.summary.estimatedTokens,
        0,
      );
      const messagesBilledTokens = parts.reduce(
        (sum, part) => sum + part.messagesTokens,
        0,
      );
      const hasMedia = parts.some((part) => part.hasMedia);
      const primary =
        parts.find(
          (part) =>
            part.summary.previewText &&
            part.kind !== 'system_reminder' &&
            part.kind !== 'memory_recall' &&
            part.kind !== 'task_notification' &&
            part.kind !== 'thought',
        ) ?? parts.find((part) => part.summary.previewText);
      const promptId = getApiHistoryPromptId(source);
      const summary: ContextMessageIndexEntry = {
        index,
        role,
        kind,
        estimatedTokens,
        messagesBilledTokens,
        previewText: primary?.summary.previewText ?? '',
        partCount: parts.length,
        parts: parts.map((part) => part.summary),
        hasMedia,
        ...(index < compressedPrefixCount ? { isCompressedPrefix: true } : {}),
      };
      return { source, summary, parts, ...(promptId ? { promptId } : {}) };
    },
  );
  const snapshotRevision = computeSnapshotRevision(
    entries,
    resolved,
    compressedPrefixCount,
  );
  return { entries, compressedPrefixCount, snapshotRevision };
}

function matchesFilter(
  entry: ContextMessageIndexEntry,
  filter: ContextMessageFilter,
): boolean {
  switch (filter) {
    case 'compressed':
      return entry.isCompressedPrefix === true;
    case 'reminder':
      return (
        entry.kind === 'system_reminder' ||
        entry.kind === 'task_notification' ||
        entry.parts.some(
          (part) =>
            part.kind === 'system_reminder' ||
            part.kind === 'task_notification' ||
            part.kind === 'memory_recall',
        )
      );
    case 'tool':
      return entry.kind === 'tool_call' || entry.kind === 'tool_response';
    case 'user_model':
      return entry.kind === 'user' || entry.kind === 'model';
    default:
      return true;
  }
}

export function buildContextMessagesStatus(
  resolved: ResolvedContextSnapshot,
  opts: ContextMessagesOptions = {},
): ContextMessagesStatus {
  const { entries, compressedPrefixCount, snapshotRevision } =
    projectContextMessages(resolved);
  const summaries = entries.map((entry) => entry.summary);
  const totalEstimatedTokens = summaries.reduce(
    (sum, entry) => sum + entry.estimatedTokens,
    0,
  );
  const filter = opts.filter ?? 'all';
  const sort = opts.sort ?? 'order';
  const filtered = summaries.filter((entry) => matchesFilter(entry, filter));
  const sorted =
    sort === 'tokens_desc'
      ? [...filtered].sort(
          (a, b) => b.estimatedTokens - a.estimatedTokens || a.index - b.index,
        )
      : filtered;
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.min(
    MAX_CONTEXT_MESSAGES_LIMIT,
    Math.max(1, opts.limit ?? DEFAULT_CONTEXT_MESSAGES_LIMIT),
  );
  const page = sorted.slice(offset, offset + limit);
  return {
    snapshotRevision,
    totalEntries: summaries.length,
    filteredEntries: sorted.length,
    offset,
    limit,
    hasMore: offset + page.length < sorted.length,
    totalEstimatedTokens,
    compressedPrefixCount,
    entries: page,
  };
}

export async function readContextUsageMessages(
  config: Config,
  opts: ContextMessagesOptions = {},
): Promise<ContextMessagesStatus> {
  const resolved = await resolveContextSnapshot(config);
  return buildContextMessagesStatus(resolved, opts);
}

function renderPartBody(
  part: ProjectedPart,
  imageTokenEstimate: number,
): { content: string; truncated: boolean } {
  const original = part.original;
  let body: string;
  let truncated = part.bodyTruncated === true;
  switch (part.kind) {
    case 'function_call': {
      if (part.sanitizedJson) {
        body = stringifySanitized(part.sanitizedJson, 2);
      } else {
        const sanitized = sanitizeFunctionCallWithMeta(
          original,
          imageTokenEstimate,
        );
        body = stringifySanitized(sanitized.safe, 2);
        truncated = sanitized.truncated;
      }
      break;
    }
    case 'function_response': {
      if (part.sanitizedJson) {
        body = stringifySanitized(part.sanitizedJson, 2);
      } else {
        const sanitized = sanitizeFunctionResponseWithMeta(
          original,
          imageTokenEstimate,
        );
        body = stringifySanitized(sanitized.safe, 2);
        truncated = sanitized.truncated;
      }
      break;
    }
    case 'media':
      body = mediaPlaceholderFromSafe(
        safeMediaPartForEstimate(original),
        part.summary.estimatedTokens,
      );
      break;
    case 'thought':
      body = typeof original.text === 'string' ? original.text : '';
      if (original.thoughtSignature) {
        body = body ? `${body}\n(signature omitted)` : '(signature omitted)';
      } else if (!body) {
        body = '(empty thought)';
      }
      break;
    default:
      body = typeof original.text === 'string' ? original.text : '';
      if (original.thoughtSignature) {
        body = body ? `${body}\n(signature omitted)` : '(signature omitted)';
      }
      break;
  }
  return { content: body, truncated };
}

export interface ContextMessagePreview {
  category: 'messages';
  itemKey: string;
  part?: string;
  title: string;
  subtitle: string;
  format: 'markdown' | 'json' | 'text';
  content: string;
  estimatedTokens: number;
  note?: string;
  /** Internal marker: sanitizer elided part of the body. */
  truncated?: boolean;
}

export function readContextMessagePreview(
  resolved: ResolvedContextSnapshot,
  itemKey: string | undefined,
  part: string | undefined,
  expectedSnapshotRevision?: string,
): ContextMessagePreview | undefined {
  if (itemKey === undefined || !/^(0|[1-9]\d*)$/.test(itemKey)) {
    return undefined;
  }
  const index = Number(itemKey);
  if (!Number.isSafeInteger(index)) return undefined;
  const { entries, snapshotRevision } = projectContextMessages(resolved);
  if (
    expectedSnapshotRevision !== undefined &&
    expectedSnapshotRevision !== snapshotRevision
  ) {
    return undefined;
  }
  const projected = entries[index];
  if (!projected) return undefined;
  const { summary: entry, parts } = projected;

  if (part !== undefined) {
    if (!/^(0|[1-9]\d*)$/.test(part)) return undefined;
    const partIndex = Number(part);
    if (!Number.isSafeInteger(partIndex)) return undefined;
    const projectedPart = parts[partIndex];
    if (!projectedPart) return undefined;
    const json =
      projectedPart.kind === 'function_call' ||
      projectedPart.kind === 'function_response';
    const rendered = renderPartBody(projectedPart, resolved.imageTokenEstimate);
    return {
      category: 'messages',
      itemKey,
      part,
      title: `Message #${index} · ${projectedPart.summary.label}`,
      subtitle: `role: ${entry.role} · kind: ${projectedPart.summary.kind} · ≈ ${projectedPart.summary.estimatedTokens} tokens`,
      format: json ? 'json' : 'text',
      content: rendered.content,
      estimatedTokens: projectedPart.summary.estimatedTokens,
      ...(projectedPart.summary.billedCategory === 'skills'
        ? { note: 'Billed under Skills, not Messages.' }
        : {}),
      ...(rendered.truncated ? { truncated: true } : {}),
    };
  }

  let bodyTruncated = false;
  const content = parts
    .map((projectedPart, partIndex) => {
      const json =
        projectedPart.kind === 'function_call' ||
        projectedPart.kind === 'function_response';
      const rendered = renderPartBody(
        projectedPart,
        resolved.imageTokenEstimate,
      );
      bodyTruncated = bodyTruncated || rendered.truncated;
      const heading = `## Part ${partIndex} · ${projectedPart.kind}${
        projectedPart.summary.label &&
        projectedPart.summary.label !== projectedPart.kind
          ? ` · ${projectedPart.summary.label}`
          : ''
      } · ≈ ${projectedPart.summary.estimatedTokens} tokens${
        projectedPart.summary.billedCategory === 'skills'
          ? ' · billed under Skills'
          : ''
      }`;
      return `${heading}\n\n${json ? `\`\`\`json\n${rendered.content}\n\`\`\`` : rendered.content}`;
    })
    .join('\n\n');
  const billedDelta = entry.estimatedTokens - entry.messagesBilledTokens;
  return {
    category: 'messages',
    itemKey,
    title: `Message #${index} · ${entry.kind}`,
    subtitle: `role: ${entry.role} · ${entry.partCount} parts · ≈ ${entry.estimatedTokens} tokens`,
    format: 'markdown',
    content,
    estimatedTokens: entry.estimatedTokens,
    ...(billedDelta > 0
      ? {
          note: `Includes ${billedDelta} tokens billed under Skills; Messages counts ${entry.messagesBilledTokens} tokens.`,
        }
      : {}),
    ...(bodyTruncated ? { truncated: true } : {}),
  };
}
