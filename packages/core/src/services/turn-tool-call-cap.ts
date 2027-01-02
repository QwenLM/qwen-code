/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServerLlmStreamEvent } from '../core/turn.js';
import { LlmEventType } from '../core/turn.js';
import { DEFAULT_MAX_TOOL_CALLS_PER_TURN } from '../config/config-constants.js';
import type { Config } from '../config/config.js';
import { logLoopDetected } from '../telemetry/loggers.js';
import {
  LoopDetectedEvent,
  LoopReason,
  LoopType,
  type LoopStopDetail,
} from '../telemetry/types.js';
import { ToolNames } from '../tools/tool-names.js';

const MAX_TRACKED_READ_PATHS = 2048;
const REPEATED_READ_THRESHOLD = 3;
const MAX_SUMMARY_TOOL_NAME_CHARS = 64;
const MAX_SUMMARY_BASENAME_CHARS = 80;

export interface ToolCallSummarySample {
  name?: string;
  args?: unknown;
}

export type TurnToolCallCapConfig = Pick<Config, 'getMaxToolCallsPerTurn'> &
  Partial<Pick<Config, 'isMaxToolCallsPerTurnExplicit'>>;

export function resolveTurnToolCallCapReason(
  config: TurnToolCallCapConfig,
  limit: number,
): LoopReason {
  const isExplicit =
    typeof config.isMaxToolCallsPerTurnExplicit === 'function'
      ? config.isMaxToolCallsPerTurnExplicit()
      : limit !== DEFAULT_MAX_TOOL_CALLS_PER_TURN;
  return isExplicit ? LoopReason.EXPLICIT_CAP : LoopReason.DEFAULT_CAP;
}

function extractReadFilePath(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const record = args as Record<string, unknown>;
  for (const key of ['file_path', 'absolute_path', 'path'] as const) {
    const candidate = record[key];
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
      }
    }
  }
  return undefined;
}

function sanitizeSummaryToken(
  raw: string,
  maxChars: number,
): string | undefined {
  let stripped = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      stripped += raw[i];
    }
  }
  const cleaned = stripped.trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars
    ? `${cleaned.slice(0, maxChars - 1)}…`
    : cleaned;
}

function formatSummaryBasename(normalizedPath: string): string | undefined {
  const idx = normalizedPath.lastIndexOf('/');
  const raw = idx >= 0 ? normalizedPath.slice(idx + 1) : normalizedPath;
  return sanitizeSummaryToken(raw, MAX_SUMMARY_BASENAME_CHARS);
}

function isWriteToolName(name: string): boolean {
  return name === ToolNames.EDIT || name === ToolNames.WRITE_FILE;
}

function formatStatsMaps(
  toolCounts: ReadonlyMap<string, number>,
  writeCount: number,
  readPathCounts: ReadonlyMap<string, number>,
): string | undefined {
  if (toolCounts.size === 0) return undefined;
  const topTools = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([name, count]) => `${name} ×${count}`);

  const parts = [
    ...topTools,
    `${writeCount} ${writeCount === 1 ? 'write' : 'writes'}`,
  ];

  let topReadPath: string | undefined;
  let topReadBasename: string | undefined;
  let topReadCount = 0;
  for (const [filePath, count] of readPathCounts.entries()) {
    if (count < REPEATED_READ_THRESHOLD) continue;
    const basename = formatSummaryBasename(filePath);
    if (!basename) continue;
    if (
      count > topReadCount ||
      (count === topReadCount &&
        topReadPath !== undefined &&
        filePath.localeCompare(topReadPath) < 0)
    ) {
      topReadPath = filePath;
      topReadBasename = basename;
      topReadCount = count;
    }
  }
  if (topReadBasename !== undefined) {
    parts.push(`repeated read: ${topReadBasename} ×${topReadCount}`);
  }
  return parts.join(', ');
}

export class TurnToolCallStats {
  private readonly toolCounts = new Map<string, number>();
  private readonly readPathCounts = new Map<string, number>();
  private writeCount = 0;

  record(sample: ToolCallSummarySample): void {
    const name =
      typeof sample.name === 'string'
        ? sanitizeSummaryToken(sample.name, MAX_SUMMARY_TOOL_NAME_CHARS)
        : undefined;
    if (!name) return;
    this.toolCounts.set(name, (this.toolCounts.get(name) ?? 0) + 1);
    if (isWriteToolName(name)) {
      this.writeCount++;
    }
    if (name === ToolNames.READ_FILE) {
      const normalizedPath = extractReadFilePath(sample.args);
      if (normalizedPath) {
        const existing = this.readPathCounts.get(normalizedPath);
        if (
          existing !== undefined ||
          this.readPathCounts.size < MAX_TRACKED_READ_PATHS
        ) {
          this.readPathCounts.set(normalizedPath, (existing ?? 0) + 1);
        }
      }
    }
  }

  merge(other: TurnToolCallStats): void {
    for (const [name, count] of other.toolCounts.entries()) {
      this.toolCounts.set(name, (this.toolCounts.get(name) ?? 0) + count);
    }
    this.writeCount += other.writeCount;
    for (const [filePath, count] of other.readPathCounts.entries()) {
      const existing = this.readPathCounts.get(filePath);
      if (
        existing !== undefined ||
        this.readPathCounts.size < MAX_TRACKED_READ_PATHS
      ) {
        this.readPathCounts.set(filePath, (existing ?? 0) + count);
      }
    }
  }

  clear(): void {
    this.toolCounts.clear();
    this.readPathCounts.clear();
    this.writeCount = 0;
  }

  format(): string | undefined {
    return formatStatsMaps(
      this.toolCounts,
      this.writeCount,
      this.readPathCounts,
    );
  }

  static formatCombined(
    committed: TurnToolCallStats,
    attempt: TurnToolCallStats,
  ): string | undefined {
    if (committed.toolCounts.size === 0) return attempt.format();
    if (attempt.toolCounts.size === 0) return committed.format();
    const combined = new TurnToolCallStats();
    combined.merge(committed);
    combined.merge(attempt);
    return combined.format();
  }
}

/**
 * Counts a turn's tool calls against `model.maxToolCallsPerTurn`.
 * The turn stops on the first call past the cap; without a cap it never stops.
 */
export class TurnToolCallCap {
  private promptId = '';
  private total = 0;
  // The total as of the last finished model response: a retry re-streams the
  // failed attempt's calls, so it rolls back to here.
  private committed = 0;
  private readonly committedStats = new TurnToolCallStats();
  private readonly attemptStats = new TurnToolCallStats();
  private stop: LoopStopDetail | undefined;

  constructor(private readonly config: Config) {}

  reset(promptId: string, initialCount = 0): void {
    this.promptId = promptId;
    this.total = initialCount;
    this.committed = initialCount;
    this.committedStats.clear();
    this.attemptStats.clear();
    this.stop = undefined;
  }

  /** Feeds one stream event; true once the turn has gone past the cap. */
  check(event: ServerLlmStreamEvent): boolean {
    if (this.stop) return true;
    if (event.type === LlmEventType.Finished) {
      this.committed = this.total;
      this.committedStats.merge(this.attemptStats);
      this.attemptStats.clear();
      return false;
    }
    if (event.type === LlmEventType.Retry) {
      this.total = this.committed;
      this.attemptStats.clear();
      return false;
    }
    if (event.type !== LlmEventType.ToolCallRequest) return false;
    this.total++;
    this.attemptStats.record({
      name: event.value.name,
      args: event.value.args,
    });
    const limit = this.config.getMaxToolCallsPerTurn();
    if (this.total <= limit) return false;
    const loopReason = resolveTurnToolCallCapReason(this.config, limit);
    const toolCallSummary = TurnToolCallStats.formatCombined(
      this.committedStats,
      this.attemptStats,
    );
    this.stop = {
      loopReason,
      toolCallCount: this.total,
      toolCallLimit: limit,
      ...(toolCallSummary ? { toolCallSummary } : {}),
    };
    logLoopDetected(
      this.config,
      new LoopDetectedEvent(
        LoopType.TURN_TOOL_CALL_CAP,
        this.promptId,
        this.stop,
      ),
    );
    return true;
  }

  /** The stop, once `check` returned true. */
  getStop(): LoopStopDetail | undefined {
    return this.stop;
  }
}
