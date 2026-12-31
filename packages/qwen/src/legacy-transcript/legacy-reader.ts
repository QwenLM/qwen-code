/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { AuthType } from '@qwen-code/resource';
import {
  normalizeLegacyModelId,
  normalizeProtocol,
} from '../legacy-settings-keys.js';
import type {
  LegacyApprovalMode,
  LegacyChatRecord,
  LegacyFileHistorySnapshot,
  LegacyTitleSidecar,
  LegacyWorktreeSidecar,
  ParsedLegacySession,
} from './types.js';

const HEAD_PROBE_BYTES = 4096;
/** Matches legacy `packages/core/src/services/file-history-limits.ts`. */
const MAX_SNAPSHOTS = 100;

const NON_CONVERSATION_SUBTYPES = new Set([
  'session_sources_snapshot',
  'generated_ui_state',
  'session_artifact_event',
  'session_artifact_snapshot',
  'managed_session_header_v1',
  'managed_session_event_v1',
  'managed_session_commit_v1',
  'managed_session_snapshot_base_v1',
]);

/**
 * Fast 4 KiB head check to detect Legacy Managed Session Journal files
 * (`qwen serve` / managed-runtime), which store external bodies under
 * `resources/<sessionId>/` and are skipped in Phase 1.
 *
 * Uses structured JSON record checks (`isManagedOwnerRecord`) instead of raw
 * substring matching so normal sessions mentioning managed marker strings in
 * prompts or tool arguments are never falsely skipped.
 */
export function isManagedSessionFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(HEAD_PROBE_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, HEAD_PROBE_BYTES, 0);
    if (bytesRead <= 0) {
      return false;
    }
    const head = buf.toString('utf8', 0, bytesRead);
    for (const line of head.split(/\r?\n/)) {
      for (const obj of parseJsonLineTolerant(line)) {
        if (isManagedOwnerRecord(obj)) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function isManagedOwnerRecord(obj: Record<string, unknown>): boolean {
  if (obj['type'] !== 'system') return false;
  const subtype = obj['subtype'];
  if (
    subtype === 'managed_session_header_v1' ||
    subtype === 'managed_session_event_v1' ||
    subtype === 'managed_session_commit_v1' ||
    subtype === 'managed_session_snapshot_base_v1'
  ) {
    return true;
  }
  if (subtype === 'session_execution_engine') {
    const payload = obj['systemPayload'];
    if (isPlainObject(payload) && payload['engine'] === 'managed') {
      return true;
    }
  }
  return false;
}

/**
 * Tolerant JSONL line parser that recovers concatenated `}{` JSON objects left
 * behind by process crashes and ignores malformed trailing fragments.
 */
export function parseJsonLineTolerant(
  line: string,
): Array<Record<string, unknown>> {
  const trimmed = line.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainObject(parsed) ? [parsed] : [];
  } catch {
    return recoverConcatenatedObjects(trimmed);
  }
}

function recoverConcatenatedObjects(
  text: string,
): Array<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) {
        start = i;
      }
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          const slice = text.slice(start, i + 1);
          try {
            const parsed: unknown = JSON.parse(slice);
            if (isPlainObject(parsed)) {
              results.push(parsed);
            }
          } catch {
            // Skip malformed slice.
          }
          start = -1;
        }
      }
    }
  }

  return results;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeRecordFragment(
  existing: LegacyChatRecord,
  fragment: LegacyChatRecord,
): LegacyChatRecord {
  const mergedParts = [
    ...(existing.message?.parts ?? []),
    ...(fragment.message?.parts ?? []),
  ];
  return {
    ...existing,
    ...fragment,
    // Keep first-seen parentUuid to preserve graph integrity.
    parentUuid: existing.parentUuid,
    message:
      existing.message || fragment.message
        ? {
            role: existing.message?.role ?? fragment.message?.role,
            parts: mergedParts,
          }
        : undefined,
    usageMetadata: fragment.usageMetadata ?? existing.usageMetadata,
    toolCallResult: fragment.toolCallResult ?? existing.toolCallResult,
    systemPayload: fragment.systemPayload ?? existing.systemPayload,
  };
}

function readJsonSidecar<T>(filePath: string): T | undefined {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? (parsed as T) : undefined;
  } catch {
    return undefined;
  }
}

function parseTimestampMs(
  timestamp: string | undefined,
  fallbackMs: number,
): number {
  if (!timestamp) return fallbackMs;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/**
 * Accumulates `file_history_snapshot` records along the active branch in
 * `SessionFileHistoryAccumulator` order: upserts by `promptId` and caps at
 * `MAX_SNAPSHOTS` (100) with oldest-first eviction.
 */
function accumulateFileHistorySnapshots(
  activeChain: readonly LegacyChatRecord[],
): LegacyFileHistorySnapshot[] {
  const seenPromptIds = new Set<string>();
  const retainedPromptIds: string[] = [];
  const snapshotsByPromptId = new Map<string, LegacyFileHistorySnapshot>();

  for (const rec of activeChain) {
    if (rec.type !== 'system' || rec.subtype !== 'file_history_snapshot') {
      continue;
    }
    const snapshots = rec.systemPayload?.['snapshots'];
    if (!Array.isArray(snapshots)) continue;
    for (const item of snapshots) {
      if (!isValidLegacySnapshot(item)) continue;
      if (seenPromptIds.has(item.promptId)) {
        if (snapshotsByPromptId.has(item.promptId)) {
          snapshotsByPromptId.set(item.promptId, item);
        }
        continue;
      }
      seenPromptIds.add(item.promptId);
      retainedPromptIds.push(item.promptId);
      snapshotsByPromptId.set(item.promptId, item);
      if (retainedPromptIds.length > MAX_SNAPSHOTS) {
        const evicted = retainedPromptIds.shift()!;
        snapshotsByPromptId.delete(evicted);
      }
    }
  }

  return retainedPromptIds.map((id) => snapshotsByPromptId.get(id)!);
}

/**
 * Reads a Legacy `<sessionId>.jsonl` file (plus optional `.title.json` and
 * `.worktree.json` sidecars), aggregates multi-line UUID fragments, extracts
 * metadata, and walks the active `parentUuid` chain from the latest leaf.
 */
export function readLegacySession(
  filePath: string,
  options: {
    readonly sessionId: string;
    readonly sidecarDir?: string;
    readonly fallbackMtimeMs?: number;
  },
): ParsedLegacySession | null {
  if (isManagedSessionFile(filePath)) {
    return null;
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);

  const byUuid = new Map<string, LegacyChatRecord>();
  const fallbackMs = options.fallbackMtimeMs ?? Date.now();

  let detectedCwd: string | undefined;
  let lastConversationUuid: string | null = null;
  let titleFromTranscript:
    | { readonly text: string; readonly source: 'manual' | 'auto' }
    | undefined;
  let latestModel:
    | {
        readonly modelId?: string;
        readonly contextWindow?: number;
        readonly timestampMs: number;
      }
    | undefined;
  // Replies name the model that served them, which can differ from the one the
  // session is set to, so 0.x restores this record first.
  let sessionModel:
    | {
        readonly modelId: string;
        readonly authType?: string;
        readonly baseUrl?: string;
      }
    | undefined;
  let executionContext: LegacyChatRecord['executionContext'];
  let latestApprovalMode: LegacyApprovalMode | undefined;
  let latestWorkflowMode: 'coordinator' | 'normal' | undefined;
  let latestWorktree: LegacyWorktreeSidecar | undefined;

  for (const line of lines) {
    const objects = parseJsonLineTolerant(line);
    for (const obj of objects) {
      if (isManagedOwnerRecord(obj)) {
        return null;
      }
      if (typeof obj['uuid'] !== 'string' || typeof obj['type'] !== 'string') {
        continue;
      }
      const rec = obj as unknown as LegacyChatRecord;
      if (rec.parentUuid === undefined) {
        rec.parentUuid = null;
      }
      if (!detectedCwd && typeof rec.cwd === 'string' && rec.cwd.trim()) {
        detectedCwd = rec.cwd;
      }
      if (
        rec.type === 'user' &&
        typeof rec.executionContext?.modelId === 'string'
      ) {
        executionContext = rec.executionContext;
      }

      const existing = byUuid.get(rec.uuid);
      const merged = existing ? mergeRecordFragment(existing, rec) : rec;
      byUuid.set(rec.uuid, merged);

      if (!rec.subtype || !NON_CONVERSATION_SUBTYPES.has(rec.subtype)) {
        lastConversationUuid = rec.uuid;
      }

      // Track latest metadata across the file (tail-wins semantics).
      if (rec.type === 'system' && rec.subtype === 'custom_title') {
        const customTitle = rec.systemPayload?.['customTitle'];
        if (typeof customTitle === 'string' && customTitle.trim()) {
          const titleSource = rec.systemPayload?.['titleSource'];
          titleFromTranscript = {
            text: customTitle.trim(),
            source: titleSource === 'auto' ? 'auto' : 'manual',
          };
        }
      } else if (rec.type === 'system' && rec.subtype === 'session_model') {
        const modelId =
          (typeof rec.systemPayload?.['modelId'] === 'string'
            ? rec.systemPayload['modelId']
            : undefined) ??
          (typeof rec.systemPayload?.['model'] === 'string'
            ? rec.systemPayload['model']
            : undefined);
        const contextWindow =
          typeof rec.systemPayload?.['contextWindowSize'] === 'number'
            ? rec.systemPayload['contextWindowSize']
            : rec.contextWindowSize;
        if (modelId) {
          const { authType, baseUrl } = rec.systemPayload ?? {};
          sessionModel = {
            modelId,
            ...(typeof authType === 'string' ? { authType } : {}),
            ...(typeof baseUrl === 'string' ? { baseUrl } : {}),
          };
        }
        if (modelId || contextWindow) {
          latestModel = {
            modelId,
            contextWindow,
            timestampMs: parseTimestampMs(rec.timestamp, fallbackMs),
          };
        }
      } else if (
        rec.type === 'system' &&
        rec.subtype === 'session_approval_mode'
      ) {
        latestApprovalMode =
          readApprovalMode(rec.systemPayload) ?? latestApprovalMode;
      } else if (
        rec.type === 'system' &&
        rec.subtype === 'session_workflow_mode'
      ) {
        const enabled = rec.systemPayload?.['enabled'];
        if (typeof enabled === 'boolean') {
          latestWorkflowMode = enabled ? 'coordinator' : 'normal';
        }
      } else {
        const sessionModelId =
          rec.type === 'assistant' && typeof merged.sessionModelId === 'string'
            ? merged.sessionModelId.trim()
            : '';
        const requestedModel =
          rec.type === 'assistant' && rec.model
            ? executionContext?.modelId
            : undefined;
        const modelId =
          sessionModelId ||
          requestedModel ||
          (rec.model ?? rec.executionContext?.modelId);
        if (modelId) {
          latestModel = {
            modelId,
            contextWindow: rec.contextWindowSize ?? latestModel?.contextWindow,
            timestampMs: parseTimestampMs(rec.timestamp, fallbackMs),
          };
        }
      }
    }
  }

  if (byUuid.size === 0 || !lastConversationUuid) {
    return null;
  }

  // Walk active parentUuid chain from leaf to root (drops abandoned /rewind branches).
  const activeChain: LegacyChatRecord[] = [];
  const visited = new Set<string>();
  let cursor: string | null = lastConversationUuid;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const node = byUuid.get(cursor);
    if (!node) {
      break;
    }
    activeChain.push(node);
    cursor = typeof node.parentUuid === 'string' ? node.parentUuid : null;
  }
  activeChain.reverse();

  const fileHistorySnapshots = accumulateFileHistorySnapshots(activeChain);

  // Detect whether the active branch ends on a rewind anchor (no subsequent
  // user/assistant/tool_result turn after the rewind record).
  let endedAtRewind = false;
  let rewindTimestampMs: number | undefined;
  for (let i = activeChain.length - 1; i >= 0; i--) {
    const rec = activeChain[i];
    if (rec.type === 'system' && rec.subtype === 'rewind') {
      endedAtRewind = true;
      rewindTimestampMs = parseTimestampMs(rec.timestamp, fallbackMs);
      break;
    }
    if (
      rec.type === 'user' ||
      rec.type === 'assistant' ||
      rec.type === 'tool_result'
    ) {
      break;
    }
  }

  // Sidecar fallbacks (.title.json & .worktree.json).
  let resolvedTitle = titleFromTranscript;
  if (options.sidecarDir) {
    if (!resolvedTitle) {
      const titleSidecar = readJsonSidecar<LegacyTitleSidecar>(
        path.join(options.sidecarDir, `${options.sessionId}.title.json`),
      );
      if (titleSidecar?.displayName?.trim()) {
        // Legacy `'prompt'` is documented as "not a custom title" — only
        // explicit `'manual'` should suppress Harness title regeneration.
        resolvedTitle = {
          text: titleSidecar.displayName.trim(),
          source: titleSidecar.source === 'manual' ? 'manual' : 'auto',
        };
      }
    }
    const worktreeSidecar = readJsonSidecar<LegacyWorktreeSidecar>(
      path.join(options.sidecarDir, `${options.sessionId}.worktree.json`),
    );
    if (worktreeSidecar) {
      latestWorktree = worktreeSidecar;
    }
  }

  const { modelId: executionModelId, authType } = executionContext ?? {};
  const inferredAuthType =
    typeof latestModel?.modelId === 'string' &&
    executionModelId !== undefined &&
    normalizeLegacyModelId(latestModel.modelId) ===
      normalizeLegacyModelId(executionModelId)
      ? authType
      : undefined;
  const inferredProtocol = normalizeProtocol(inferredAuthType);
  const inferredRoute =
    inferredAuthType === AuthType.QWEN_SUBSCRIPTION
      ? { authType: inferredAuthType }
      : { ...(inferredProtocol && { inferredProtocol }) };

  if (!latestApprovalMode) {
    // A user snapshot can preserve Plan without importing execution permissions.
    const lastUserMode = activeChain.findLast(
      (rec) =>
        rec.type === 'user' &&
        typeof rec.executionContext?.approvalMode === 'string',
    )?.executionContext?.approvalMode;
    if (lastUserMode === 'plan') latestApprovalMode = { mode: 'plan' };
  }

  return {
    sessionId: options.sessionId,
    cwd: detectedCwd,
    activeChain,
    endedAtRewind,
    rewindTimestampMs,
    title: resolvedTitle,
    model: latestModel && {
      ...latestModel,
      ...(sessionModel ?? inferredRoute),
    },
    approvalMode: latestApprovalMode,
    workflowMode: latestWorkflowMode,
    worktree: latestWorktree,
    fileHistorySnapshots,
  };
}

function readApprovalMode(
  payload: Record<string, unknown> | undefined,
): LegacyApprovalMode | undefined {
  const mode = payload?.['mode'];
  if (typeof mode !== 'string') return undefined;
  if (mode !== 'plan') return { mode };
  const planExecutionMode =
    payload?.['planExecutionMode'] ?? payload?.['prePlanMode'];
  return typeof planExecutionMode === 'string'
    ? { mode, planExecutionMode }
    : { mode };
}

function isValidLegacySnapshot(
  value: unknown,
): value is LegacyFileHistorySnapshot {
  if (!isPlainObject(value)) return false;
  return (
    typeof value['promptId'] === 'string' &&
    isPlainObject(value['trackedFileBackups']) &&
    typeof value['timestamp'] === 'string'
  );
}
