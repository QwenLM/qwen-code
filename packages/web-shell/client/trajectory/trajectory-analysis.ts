/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseContextCompressionMeta } from '../utils/contextCompression';
import type { TrajectoryRow } from './types';

interface Point {
  key: string;
  label: string;
  value: number | undefined;
  compression?: string;
}

interface Insight {
  key: string;
  kind: 'read' | 'failure' | 'first' | 'growth';
  evidence: string;
}

function count(value: number | undefined) {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function analyzeTrajectory(rows: readonly TrajectoryRow[] = []) {
  const tokens: Point[] = [];
  const context: Point[] = [];
  const insights: Insight[] = [];
  const reads = new Map<string, number>();
  const failures = new Map<string, number>();
  let previous: number | undefined;

  for (const row of rows) {
    if (row.depth !== 0) continue;
    const { key } = row;
    if (row.kind === 'request') {
      const label = `#${row.requestIndex ?? '?'}`;
      const input =
        row.missingUsage === 'input' || row.missingUsage === 'both'
          ? undefined
          : count(row.usage?.inputTokens);
      const output =
        row.missingUsage === 'output' || row.missingUsage === 'both'
          ? undefined
          : count(row.usage?.outputTokens);
      tokens.push({
        key,
        label,
        value:
          input !== undefined && output !== undefined
            ? count(input + output)
            : undefined,
      });
      context.push({ key, label, value: input });
      const ms = row.timing.ttftMs;
      // A first-token wait longer than the whole request is contradictory; the
      // slow-call filter drops it, so the insight must not claim it either.
      if (
        ms !== undefined &&
        Number.isFinite(ms) &&
        ms >= 5000 &&
        ms <= row.timing.durationMs
      ) {
        insights.push({ key, kind: 'first', evidence: `${label} · ${ms} ms` });
      }
      if (
        input !== undefined &&
        previous !== undefined &&
        previous > 0 &&
        input >= previous * 2 &&
        input - previous >= 1000
      ) {
        insights.push({
          key,
          kind: 'growth',
          evidence: `${label} · ${previous} → ${input}`,
        });
      }
      previous = input;
    } else if (row.kind === 'message' && row.block.kind === 'assistant') {
      const meta = parseContextCompressionMeta(
        row.block.meta?.['contextCompression'],
      );
      if (meta?.phase !== 'done') continue;
      const result = meta.result;
      const before = `${result.originalTokenCountIsEstimated ? '~' : ''}${result.originalTokenCount}`;
      const after = `${result.newTokenCountIsEstimated ? '~' : ''}${result.newTokenCount}`;
      context.push({
        key,
        label: '↓',
        value: result.newTokenCount,
        compression: `${before} → ${after}`,
      });
    } else if (row.kind === 'tool') {
      const { rawInput, toolName } = row.block;
      if (!rawInput || typeof rawInput !== 'object') continue;
      const status = row.toolStatus ?? row.block.status;
      const read = toolName === 'read_file' && 'file_path' in rawInput;
      const target = read
        ? rawInput.file_path
        : toolName === 'run_shell_command' &&
            (status === 'failed' || status === 'error') &&
            'command' in rawInput
          ? rawInput.command
          : undefined;
      if (typeof target !== 'string' || !target.trim()) continue;
      const seen = read ? reads : failures;
      const times = (seen.get(target) ?? 0) + 1;
      seen.set(target, times);
      if (times > 1)
        insights.push({
          key,
          kind: read ? 'read' : 'failure',
          evidence: `×${times}`,
        });
    }
  }
  return { tokens, context, insights };
}
