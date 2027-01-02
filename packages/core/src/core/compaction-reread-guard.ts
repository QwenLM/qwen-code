/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Content, Part, PartUnion } from '@google/genai';

import type { ClearContextOnIdleSettings, Config } from '../config/config.js';
import { DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD } from '../config/clearContextDefaults.js';
import { isManagedMemoryPath } from '../memory/paths.js';
import {
  formatMicrocompactionLog,
  getFunctionCallIdentity,
  microcompactHistory,
  type MicrocompactMeta,
  type MicrocompactOptions,
} from '../services/microcompaction/microcompact.js';
import { ToolNames } from '../tools/tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { stripRuntimeSnapshotPrefix } from '../utils/runtimeModelPrefix.js';
import { wrapSystemReminder } from './environmentContext.js';
import { createUserContent } from './genai-compat.js';
import type { LlmChat } from './llm-chat.js';
import { applyMicrocompactionResult } from './microcompaction-apply.js';
import { tokenLimit } from './tokenLimits.js';

const debugLogger = createDebugLogger('CLIENT');

export const DEFAULT_MIN_SIZE_MICROCOMPACTIONS = 2;
export const DEFAULT_REREAD_AFTER_EVICTION_THRESHOLD = 4;
export const DEFAULT_REREAD_REMINDER_COOLDOWN = 4;
export const DEFAULT_MAX_REMINDERS_PER_TURN = 2;
const MAX_TRACKED_PROMPTS = 32;

export interface CompactionRereadGuardOptions {
  minSizeMicrocompactions?: number;
  rereadThreshold?: number;
  reminderCooldown?: number;
  maxRemindersPerTurn?: number;
}

interface ResolvedFileToolCall {
  name: string;
  filePath: string;
}

const TRACKED_FILE_TOOLS = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
]);

function normalizeTrackedPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  return path.resolve(trimmed);
}

function extractDisplayFileName(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
  const segments = trimmed
    .split(/[\\/]/)
    .filter((segment) => segment.length > 0);
  const name = segments.at(-1) ?? trimmed;
  return name.replace(/[\r\n\t]+/g, ' ').trim() || trimmed;
}

function isErrorToolResponse(part: Part): boolean {
  return part.functionResponse?.response?.['error'] !== undefined;
}

function resolveFileToolCallsById(
  history: readonly Content[],
  targetCallIds: ReadonlySet<string>,
): Map<string, ResolvedFileToolCall> {
  const candidatesById = new Map<string, Array<ResolvedFileToolCall | null>>();

  for (const content of history) {
    if (content.role !== 'model' || !content.parts) continue;
    for (const part of content.parts) {
      const call = part.functionCall;
      if (!call?.id || !targetCallIds.has(call.id)) continue;
      const identity = getFunctionCallIdentity(call);
      const rawPath = identity?.args['file_path'];
      const resolved =
        identity &&
        TRACKED_FILE_TOOLS.has(identity.name) &&
        typeof rawPath === 'string' &&
        rawPath.trim().length > 0
          ? { name: identity.name, filePath: rawPath }
          : null;
      const list = candidatesById.get(call.id);
      if (list) list.push(resolved);
      else candidatesById.set(call.id, [resolved]);
    }
  }

  const resolvedById = new Map<string, ResolvedFileToolCall>();
  for (const [callId, candidates] of candidatesById) {
    if (candidates.length === 0) continue;
    const first = candidates[0];
    if (!first) continue;
    const firstNorm = normalizeTrackedPath(first.filePath);
    if (!firstNorm) continue;
    const unanimous = candidates.every(
      (candidate) =>
        candidate !== null &&
        candidate.name === first.name &&
        normalizeTrackedPath(candidate.filePath) === firstNorm,
    );
    if (unanimous) {
      resolvedById.set(callId, first);
    }
  }

  return resolvedById;
}

/**
 * Turn-scoped detector for the compaction → amnesia → re-read thrashing loop.
 *
 * Tracks how many size-based microcompactions have occurred within a single
 * user turn and how many times previously evicted files are re-read via
 * `read_file`. Once both thresholds are crossed, emits a soft reminder body
 * (wrapped in `<system-reminder>` by the caller) urging the model to converge
 * instead of re-reading slices of the same files.
 */
export class CompactionRereadGuard {
  private readonly minSizeMicrocompactions: number;
  private readonly rereadThreshold: number;
  private readonly reminderCooldown: number;
  private readonly maxRemindersPerTurn: number;

  private sizeMicrocompactionCount = 0;
  private remindersEmitted = 0;
  private readonly evictedReadPaths = new Map<string, string>();
  private readonly rereadsAfterEviction = new Map<string, number>();
  private readonly lastRemindedCountByPath = new Map<string, number>();

  constructor(options?: CompactionRereadGuardOptions) {
    this.minSizeMicrocompactions = Math.max(
      1,
      options?.minSizeMicrocompactions ?? DEFAULT_MIN_SIZE_MICROCOMPACTIONS,
    );
    this.rereadThreshold = Math.max(
      1,
      options?.rereadThreshold ?? DEFAULT_REREAD_AFTER_EVICTION_THRESHOLD,
    );
    this.reminderCooldown = Math.max(
      1,
      options?.reminderCooldown ?? DEFAULT_REREAD_REMINDER_COOLDOWN,
    );
    this.maxRemindersPerTurn = Math.max(
      1,
      options?.maxRemindersPerTurn ?? DEFAULT_MAX_REMINDERS_PER_TURN,
    );
  }

  recordSizeMicrocompaction(evictedReadPaths: readonly string[]): void {
    this.sizeMicrocompactionCount += 1;
    for (const rawPath of evictedReadPaths) {
      const normalized = normalizeTrackedPath(rawPath);
      if (!normalized) continue;
      if (!this.evictedReadPaths.has(normalized)) {
        this.evictedReadPaths.set(normalized, extractDisplayFileName(rawPath));
      }
    }
  }

  /**
   * Inspects pending `ToolResult` parts against committed model call history.
   * Returns a reminder body string when thrashing thresholds are met, or `null`.
   */
  observeToolResultParts(
    history: readonly Content[],
    pendingParts: readonly Part[],
  ): string | null {
    if (this.evictedReadPaths.size === 0 || pendingParts.length === 0) {
      return null;
    }

    const callIds = new Set<string>();
    for (const part of pendingParts) {
      const response = part.functionResponse;
      if (!response?.id || isErrorToolResponse(part)) continue;
      callIds.add(response.id);
    }
    if (callIds.size === 0) {
      return null;
    }

    const resolvedById = resolveFileToolCallsById(history, callIds);
    if (resolvedById.size === 0) {
      return null;
    }

    const touchedEvictedPaths = new Set<string>();
    for (const part of pendingParts) {
      const response = part.functionResponse;
      if (!response?.id || isErrorToolResponse(part)) continue;
      const call = resolvedById.get(response.id);
      if (!call) continue;
      const normalized = normalizeTrackedPath(call.filePath);
      if (!normalized) continue;

      if (call.name === ToolNames.EDIT || call.name === ToolNames.WRITE_FILE) {
        // Modifying the file represents forward progress; reset thrash tracking
        // for this path so post-edit verification reads are not flagged.
        this.evictedReadPaths.delete(normalized);
        this.rereadsAfterEviction.delete(normalized);
        this.lastRemindedCountByPath.delete(normalized);
        touchedEvictedPaths.delete(normalized);
        continue;
      }

      if (
        call.name === ToolNames.READ_FILE &&
        this.evictedReadPaths.has(normalized)
      ) {
        const nextCount = (this.rereadsAfterEviction.get(normalized) ?? 0) + 1;
        this.rereadsAfterEviction.set(normalized, nextCount);
        touchedEvictedPaths.add(normalized);
      }
    }

    if (
      this.sizeMicrocompactionCount < this.minSizeMicrocompactions ||
      this.remindersEmitted >= this.maxRemindersPerTurn ||
      touchedEvictedPaths.size === 0
    ) {
      return null;
    }

    const triggered: Array<{
      normalized: string;
      displayName: string;
      count: number;
    }> = [];
    for (const normalized of touchedEvictedPaths) {
      const count = this.rereadsAfterEviction.get(normalized) ?? 0;
      if (count < this.rereadThreshold) continue;
      const lastReminded = this.lastRemindedCountByPath.get(normalized);
      if (
        lastReminded !== undefined &&
        count - lastReminded < this.reminderCooldown
      ) {
        continue;
      }
      triggered.push({
        normalized,
        displayName:
          this.evictedReadPaths.get(normalized) ??
          extractDisplayFileName(normalized),
        count,
      });
    }

    if (triggered.length === 0) {
      return null;
    }

    this.remindersEmitted += 1;
    for (const item of triggered) {
      this.lastRemindedCountByPath.set(item.normalized, item.count);
    }

    const fileList = triggered
      .map(
        (item) =>
          `\`${item.displayName}\` (re-read ${item.count} times since eviction)`,
      )
      .join(', ');
    const fileNoun = triggered.length === 1 ? 'file' : 'files';
    return (
      `Context microcompaction has already cleared earlier tool results in this turn ` +
      `(${this.sizeMicrocompactionCount} times), including previous reads of ${fileList}. ` +
      `Do not keep re-reading slices of the same ${fileNoun} — repeated reads will trigger ` +
      `more microcompaction and drop earlier context again. ` +
      `Synthesize the information you already have, produce your conclusion, or proceed directly to making edits.`
    );
  }
}

export function resolveEffectiveContextWindowTokens(
  config: Config,
  modelOverride?: string,
): number {
  const cgConfig = config.getContentGeneratorConfig?.();
  const baseModel = config.getModel();
  const activeModel = modelOverride ?? baseModel;
  const useConfiguredWindow = !modelOverride || modelOverride === baseModel;
  const rawConfiguredWindow = useConfiguredWindow
    ? cgConfig?.contextWindowSize
    : undefined;
  const configuredWindow =
    typeof rawConfiguredWindow === 'number' &&
    Number.isFinite(rawConfiguredWindow) &&
    rawConfiguredWindow > 0
      ? rawConfiguredWindow
      : undefined;
  const modelWindow =
    configuredWindow ??
    tokenLimit(stripRuntimeSnapshotPrefix(activeModel), 'input', {
      baseUrl: cgConfig?.baseUrl,
    });
  const autoCompactLimit = config.autoCompactTokenLimit;
  if (
    autoCompactLimit !== undefined &&
    Number.isFinite(autoCompactLimit) &&
    autoCompactLimit > 0
  ) {
    return Math.min(modelWindow, autoCompactLimit);
  }
  return modelWindow;
}

export function resolveClearContextOnIdleForMicrocompact(
  config: Config,
): ClearContextOnIdleSettings {
  const raw = config.getClearContextOnIdle();
  if (!raw) return {};
  const isExplicit = config.hasExplicitToolResultsTotalCharsThreshold?.();
  if (
    isExplicit === false &&
    raw.toolResultsTotalCharsThreshold ===
      DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD
  ) {
    return {
      ...raw,
      toolResultsTotalCharsThreshold: undefined,
    };
  }
  return raw;
}

/**
 * Bounded per-`prompt_id` registry owned by `LlmClient` to coordinate
 * microcompaction window settings, eviction tracking, and soft reminder
 * injection across turns without bloating `client.ts`.
 */
export class CompactionRereadGuardRegistry {
  private readonly guards = new Map<string, CompactionRereadGuard>();

  beginTurn(promptId: string, reset: boolean): CompactionRereadGuard {
    if (reset) {
      this.guards.delete(promptId);
    }
    const existing = this.guards.get(promptId);
    if (existing) return existing;
    const guard = new CompactionRereadGuard();
    this.guards.set(promptId, guard);
    while (this.guards.size > MAX_TRACKED_PROMPTS) {
      const oldestKey = this.guards.keys().next().value;
      if (oldestKey === undefined) break;
      this.guards.delete(oldestKey);
    }
    return guard;
  }

  resolveSettings(config: Config): ClearContextOnIdleSettings {
    return resolveClearContextOnIdleForMicrocompact(config);
  }

  resolveContextWindowTokens(config: Config, modelOverride?: string): number {
    return resolveEffectiveContextWindowTokens(config, modelOverride);
  }

  recordMicrocompaction(
    guard: CompactionRereadGuard | undefined,
    meta: MicrocompactMeta,
  ): void {
    // `evictedReadPaths` also includes edit/write evictions because it is
    // shared with the file-read cache disarm path. Keeping those paths is
    // conservative: only read_file sends increment reread counts, so it can
    // only open the history walk early, never emit a wrong reminder.
    if (guard && meta.triggerReason === 'size' && meta.toolsCleared > 0) {
      guard.recordSizeMicrocompaction(meta.evictedReadPaths);
    }
  }

  async runBeforeSend(params: {
    config: Config;
    chat: LlmChat;
    history: readonly Content[];
    lastCompletionTimestamp: number | null;
    opts?: MicrocompactOptions;
    modelOverride?: string;
    guard?: CompactionRereadGuard;
  }): Promise<boolean> {
    const {
      config,
      chat,
      lastCompletionTimestamp,
      opts,
      modelOverride,
      guard,
    } = params;
    try {
      const projectRoot = config.getProjectRoot();
      const targetDir = config.getTargetDir?.() ?? projectRoot;
      const owner = config.getProjectMemoryOwner?.();
      // Microcompaction replaces the entries it clears and keeps the rest.
      const history = [...params.history];
      const mcResult = microcompactHistory(
        history,
        lastCompletionTimestamp,
        this.resolveSettings(config),
        {
          ...opts,
          contextWindowTokens:
            opts?.contextWindowTokens ??
            this.resolveContextWindowTokens(config, modelOverride),
          preserveReadFileResult: (filePath) =>
            isManagedMemoryPath(filePath, projectRoot, targetDir, owner),
        },
      );
      if (!mcResult.meta) {
        return false;
      }

      const m = mcResult.meta;
      const changed = m.tokensSaved > 0;
      if (changed) {
        await applyMicrocompactionResult(
          config,
          chat,
          history,
          mcResult.history,
          m,
          'microcompaction',
          true,
        );
        this.recordMicrocompaction(guard, m);
      }
      debugLogger.info(formatMicrocompactionLog(m));
      return changed;
    } catch (err) {
      debugLogger.error(
        `[MICROCOMPACTION] microcompactHistory failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  async runToolResultCheckpoint(params: {
    config: Config;
    chat: LlmChat;
    peekHistory: () => readonly Content[];
    requestToSend: PartUnion[];
    promptId: string;
    guard: CompactionRereadGuard;
    modelOverride?: string;
  }): Promise<void> {
    const {
      config,
      chat,
      peekHistory,
      requestToSend,
      promptId,
      guard,
      modelOverride,
    } = params;
    await this.runBeforeSend({
      config,
      chat,
      history: peekHistory(),
      lastCompletionTimestamp: null,
      opts: {
        sizeOnly: true,
        pendingContent: createUserContent(requestToSend),
      },
      modelOverride,
      guard,
    });
    this.observeToolResultSend(guard, peekHistory(), requestToSend, promptId);
  }

  observeToolResultSend(
    guard: CompactionRereadGuard,
    history: readonly Content[],
    requestToSend: PartUnion[],
    promptId: string,
  ): void {
    const pendingToolParts = requestToSend.filter(
      (part): part is Part => typeof part === 'object' && part !== null,
    );
    const rereadReminder = guard.observeToolResultParts(
      history,
      pendingToolParts,
    );
    if (rereadReminder) {
      requestToSend.push({ text: wrapSystemReminder(rereadReminder) });
      debugLogger.info(
        `[MICROCOMPACTION] injected compaction-reread thrashing reminder for prompt ${promptId}`,
      );
    }
  }

  finishTurn(
    promptId: string,
    guard: CompactionRereadGuard,
    shouldClear: boolean,
  ): void {
    if (shouldClear && this.guards.get(promptId) === guard) {
      this.guards.delete(promptId);
    }
  }

  delete(promptId: string): void {
    this.guards.delete(promptId);
  }

  clear(): void {
    this.guards.clear();
  }
}
