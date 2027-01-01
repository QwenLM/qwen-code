/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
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
  TOKEN_TO_CHAR_RATIO,
} from '@qwen-code/qwen-code-core/services/compactionInputSlimming.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import {
  consumeBilledSkillBody,
  estimateFunctionResponseTokens,
  resolveContextSnapshot,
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
  promptId?: string;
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

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_PREVIEW_CHARS = 240;

function compactPreview(text: string, limit = MAX_PREVIEW_CHARS): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(normalized);
  if (chars.length <= limit) return normalized;
  return `${chars.slice(0, limit - 1).join('')}…`;
}

function mediaTokenEstimate(part: Part, imageTokenEstimate: number): number {
  return Math.ceil(
    estimatePartChars(part, imageTokenEstimate) / TOKEN_TO_CHAR_RATIO,
  );
}

function mediaPlaceholder(part: Part, tokens: number): string {
  const mimeType =
    part.inlineData?.mimeType ?? part.fileData?.mimeType ?? 'binary';
  return `[media: ${mimeType}, ~${tokens} tokens (estimated)]`;
}

function functionResponseHasMedia(part: Part): boolean {
  const nested = (part.functionResponse as { parts?: unknown } | undefined)
    ?.parts;
  return (
    Array.isArray(nested) &&
    (nested as Part[]).some((inner) =>
      Boolean(inner.inlineData || inner.fileData),
    )
  );
}

function sanitizeFunctionResponse(
  part: Part,
  imageTokenEstimate: number,
): Record<string, unknown> {
  const response = part.functionResponse;
  if (!response) return {};
  const nested = (response as { parts?: unknown }).parts;
  const safe: Record<string, unknown> = {
    ...(response.id !== undefined ? { id: response.id } : {}),
    name: response.name,
    response: response.response,
  };
  if (Array.isArray(nested) && nested.length > 0) {
    safe['parts'] = (nested as Part[]).map((inner) => {
      if (inner.inlineData || inner.fileData) {
        return mediaPlaceholder(
          inner,
          mediaTokenEstimate(inner, imageTokenEstimate),
        );
      }
      if (typeof inner.text === 'string') return { text: inner.text };
      return '(omitted part)';
    });
  }
  return safe;
}

type PartKind = ContextMessagePartSummary['kind'];

interface ProjectedPart {
  original: Part;
  kind: PartKind;
  summary: ContextMessagePartSummary;
  messagesTokens: number;
}

interface ProjectedEntry {
  source: Content;
  summary: ContextMessageIndexEntry;
  parts: ProjectedPart[];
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

  if (typeof part.text === 'string') {
    if (isAutoMemoryRecallPart(part)) {
      kind = 'memory_recall';
      label = 'Memory recall';
    } else if (role === 'user' && isTaskNotificationEnvelope(part.text)) {
      kind = 'task_notification';
      label = 'Task notification';
    } else if (isWrappedSystemReminderPart(part)) {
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
    mimeType = part.inlineData?.mimeType ?? part.fileData?.mimeType;
    label = mimeType ? `Media (${mimeType})` : 'Media';
    estimatedTokens = mediaTokenEstimate(part, imageTokenEstimate);
    messagesTokens = estimatedTokens;
    previewText = mediaPlaceholder(part, estimatedTokens);
  } else if (part.functionCall) {
    kind = 'function_call';
    label = part.functionCall.name || 'Tool call';
    estimatedTokens = countText(JSON.stringify(part.functionCall));
    messagesTokens = estimatedTokens;
    previewText = compactPreview(
      `${label}(${JSON.stringify(part.functionCall.args ?? {})})`,
    );
  } else if (part.functionResponse) {
    kind = 'function_response';
    label = part.functionResponse.name || 'Tool response';
    estimatedTokens = estimateFunctionResponseTokens(
      part,
      imageTokenEstimate,
      countText,
    );
    if (
      part.functionResponse.name === ToolNames.SKILL &&
      consumeBilledSkillBody(part, ctx.remainingSkillBodies)
    ) {
      billedCategory = 'skills';
      messagesTokens = 0;
    } else {
      messagesTokens = estimatedTokens;
    }
    const output = (
      part.functionResponse.response as { output?: unknown } | undefined
    )?.output;
    previewText =
      typeof output === 'string'
        ? compactPreview(output)
        : compactPreview(
            JSON.stringify(sanitizeFunctionResponse(part, imageTokenEstimate)),
          );
  } else {
    kind = part.thought === true ? 'thought' : 'text';
    label = part.thought === true ? 'Thought' : 'Text';
    if (part.thoughtSignature) previewText = '(signature omitted)';
  }

  return {
    original: part,
    kind,
    messagesTokens,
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
  if (isSystemReminderContent(source)) return 'system_reminder';
  if (hasFunctionCall) return 'tool_call';
  if (hasFunctionResponse) return 'tool_response';
  return role;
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
      const hasMedia = parts.some(
        (part) =>
          part.kind === 'media' ||
          (part.kind === 'function_response' &&
            functionResponseHasMedia(part.original)),
      );
      const primary =
        parts.find(
          (part) =>
            part.summary.previewText &&
            part.kind !== 'system_reminder' &&
            part.kind !== 'memory_recall' &&
            part.kind !== 'task_notification',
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
        ...(promptId ? { promptId } : {}),
        hasMedia,
        ...(index < compressedPrefixCount ? { isCompressedPrefix: true } : {}),
      };
      return { source, summary, parts };
    },
  );
  const snapshotRevision = `v1:${resolved.history.length}:${resolved.conversationHistory.length}:${resolved.conversationTokens}:${compressedPrefixCount}`;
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
  const limit = Math.min(MAX_LIMIT, Math.max(1, opts.limit ?? DEFAULT_LIMIT));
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
): string {
  const original = part.original;
  let body: string;
  switch (part.kind) {
    case 'function_call': {
      const call = original.functionCall;
      body = JSON.stringify(
        {
          ...(call?.id !== undefined ? { id: call.id } : {}),
          name: call?.name ?? '',
          args: call?.args ?? {},
        },
        null,
        2,
      );
      break;
    }
    case 'function_response':
      body = JSON.stringify(
        sanitizeFunctionResponse(original, imageTokenEstimate),
        null,
        2,
      );
      break;
    case 'media':
      body = mediaPlaceholder(original, part.summary.estimatedTokens);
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
  return body;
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
    const content = renderPartBody(projectedPart, resolved.imageTokenEstimate);
    return {
      category: 'messages',
      itemKey,
      part,
      title: `Message #${index} · ${projectedPart.summary.label}`,
      subtitle: `role: ${entry.role} · kind: ${projectedPart.summary.kind} · ≈ ${projectedPart.summary.estimatedTokens} tokens`,
      format: json ? 'json' : 'text',
      content,
      estimatedTokens: projectedPart.summary.estimatedTokens,
      ...(projectedPart.summary.billedCategory === 'skills'
        ? { note: 'Billed under Skills, not Messages.' }
        : {}),
    };
  }

  const content = parts
    .map((projectedPart, partIndex) => {
      const json =
        projectedPart.kind === 'function_call' ||
        projectedPart.kind === 'function_response';
      const body = renderPartBody(projectedPart, resolved.imageTokenEstimate);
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
      return `${heading}\n\n${json ? `\`\`\`json\n${body}\n\`\`\`` : body}`;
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
  };
}
