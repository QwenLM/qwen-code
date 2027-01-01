/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';

const counters = ['inputTokens', 'outputTokens', 'cachedReadTokens'];

export function observe(run) {
  const failed = new Set();
  const waiting = new Map();
  return ({ type, data, createdAt }) => {
    if (type.startsWith('turn.') && data.usage) {
      for (const key of counters) {
        const value = data.usage[key];
        if (Number.isSafeInteger(value) && value >= 0) run[key] = value;
      }
    }
    if (type === 'turn.failed' && /^[a-z_]{1,80}$/u.test(data.code ?? ''))
      run.code = data.code;
    if (type !== 'item.tool_call.updated') return;
    const { toolCallId, status, kind } = data;
    run.toolFailures ??= 0;
    if (status === 'failed') {
      failed.add(toolCallId ?? Symbol());
      run.toolFailures = failed.size;
    }
    if (!toolCallId || !Number.isSafeInteger(createdAt)) return;
    if (kind === 'tool_call_update' && status === 'queued') {
      if (waiting.has(toolCallId)) return;
      waiting.set(toolCallId, createdAt);
      run.workspaceWaits = (run.workspaceWaits ?? 0) + 1;
    } else if (waiting.has(toolCallId)) {
      const start = waiting.get(toolCallId);
      waiting.delete(toolCallId);
      if (createdAt >= start)
        run.workspaceWaitMs = (run.workspaceWaitMs ?? 0) + createdAt - start;
    }
  };
}

export function modelDuration(dir, sessionId) {
  if (!dir || !/^[a-f0-9-]{36}$/iu.test(sessionId)) return;
  try {
    const file = path.join(dir, 'telemetry', 'sessions', `${sessionId}.jsonl`);
    const rows = fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse)
      .filter((row) => row.sessionId === sessionId && row.source === 'main');
    if (
      rows.length &&
      rows.every(
        (row) => Number.isFinite(row.durationMs) && row.durationMs >= 0,
      )
    ) {
      return rows.reduce((sum, row) => sum + row.durationMs, 0);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Model timings unavailable');
  }
}

export function summary(dirs) {
  const rows = [];
  const totals = { runs: 0, failures: 0, cleanupFailures: 0 };
  for (const dir of new Set(dirs.map((d) => fs.realpathSync.native(d)))) {
    const run = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
    if (run.version !== 1) throw new Error('Unsupported run record');
    totals.runs++;
    if (run.turn !== 'passed' || run.cleanup !== 'closed' || run.errorStage)
      totals.failures++;
    if (run.cleanup === 'failed') totals.cleanupFailures++;
    for (const key of [...counters, 'toolFailures', 'workspaceWaits']) {
      if (Number.isFinite(run[key]))
        totals[key] = (totals[key] ?? 0) + run[key];
    }
    rows.push({
      worker: run.nodeId ?? '-',
      task: run.task,
      turn: run.turn,
      cleanup: run.cleanup,
      stage: run.errorStage ?? '-',
      code: run.code ?? '-',
      ms: run.durationMs ?? '-',
      modelMs: run.modelMs ?? '-',
      waitMs: run.workspaceWaitMs ?? '-',
      toolFailures: run.toolFailures ?? '-',
    });
  }
  return { rows, totals };
}
