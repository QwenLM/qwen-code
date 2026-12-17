/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionService } from './sessionService.js';
import { sessionTelemetrySidecarPathForTranscript } from './session-telemetry-sidecar.js';
import {
  aggregateUsage,
  loadUsageHistoryWithLive,
  _resetReplayCacheForTest,
  type UsageSummaryRecord,
} from './usageHistoryService.js';

const modelUsage = (
  requests: number,
  inputTokens: number,
  outputTokens: number,
  totalTokens: number,
  thoughtsTokens = 0,
) => ({
  requests,
  inputTokens,
  outputTokens,
  cachedTokens: 0,
  thoughtsTokens,
  totalTokens,
});

const totalTokensOf = (report: ReturnType<typeof aggregateUsage>) =>
  Object.values(report.models).reduce((sum, m) => sum + m.totalTokens, 0);

function writeTranscript(
  project: string,
  sessionId: string,
  opts: { cwd: string; day: string; durationMs: number; tokens: number },
): string {
  const dir = path.join(
    process.env['QWEN_HOME']!,
    'projects',
    project,
    'chats',
  );
  fs.mkdirSync(dir, { recursive: true });
  const at = (minute: number) => `${opts.day}T00:0${minute}:00.000Z`;
  const base = { sessionId, cwd: opts.cwd };
  const records: unknown[] = [
    {
      ...base,
      uuid: 'u1',
      parentUuid: null,
      timestamp: at(0),
      type: 'user',
      message: { role: 'user', content: 'hi' },
    },
    {
      ...base,
      uuid: 'u2',
      parentUuid: 'u1',
      timestamp: at(1),
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': at(1),
          response_id: 'r1',
          model: 'qwen-max',
          duration_ms: opts.durationMs,
          input_token_count: opts.tokens * 0.6,
          output_token_count: opts.tokens * 0.3,
          cached_content_token_count: 0,
          thoughts_token_count: opts.tokens * 0.1,
          total_token_count: opts.tokens,
          prompt_id: 'p1',
        },
      },
    },
    {
      ...base,
      uuid: 'u3',
      parentUuid: 'u2',
      timestamp: at(2),
      type: 'assistant',
      message: { role: 'assistant', content: 'ok' },
    },
  ];
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(
    filePath,
    records.map((r) => JSON.stringify(r)).join('\n') + '\n',
  );
  return filePath;
}

describe('loadUsageHistoryWithLive — telemetry sidecar replay invalidation', () => {
  let tmpHome: string;
  let originalQwenHome: string | undefined;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-sidecar-'));
    originalQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = path.join(tmpHome, '.qwen');
    fs.mkdirSync(process.env['QWEN_HOME'], { recursive: true });
    _resetReplayCacheForTest();
  });

  afterEach(() => {
    if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = originalQwenHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  const seedPersisted = (records: UsageSummaryRecord[]) => {
    fs.writeFileSync(
      path.join(process.env['QWEN_HOME']!, 'usage_record.jsonl'),
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
  };

  const persistedRec = (sessionId: string, totalTokens: number) => ({
    version: 1 as const,
    sessionId,
    timestamp: Date.parse('2026-06-11T00:02:00.000Z'),
    startTime: Date.parse('2026-06-11T00:00:00.000Z'),
    project: '/repro/project',
    durationMs: 60000,
    totalLatencyMs: 1200,
    models: {
      'qwen-max': modelUsage(1, totalTokens, 0, totalTokens),
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
  });

  const sidecarLine = (
    sessionId: string,
    tokens: number,
    responseId: string,
    minute: number,
  ) => {
    const timestamp = `2026-06-11T00:0${minute}:00.000Z`;
    return (
      JSON.stringify({
        sessionId,
        cwd: '/repro/project',
        uuid: `sidecar-${responseId}`,
        parentUuid: 'u3',
        timestamp,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': timestamp,
            response_id: responseId,
            model: 'qwen-max',
            duration_ms: 700,
            input_token_count: (tokens * 6) / 10,
            output_token_count: (tokens * 3) / 10,
            cached_content_token_count: 0,
            thoughts_token_count: tokens / 10,
            total_token_count: tokens,
            prompt_id: 'p2',
          },
        },
      }) + '\n'
    );
  };

  const writeSidecar = (filePath: string, sessionId: string) => {
    fs.writeFileSync(
      sessionTelemetrySidecarPathForTranscript(filePath),
      sidecarLine(sessionId, 500, 'sidecar-r1', 5),
    );
  };

  const plantSession = (sessionId: string) => {
    const filePath = new SessionService('/repro/project', {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(sessionId);
    writeTranscript(
      path.basename(path.dirname(path.dirname(filePath))),
      sessionId,
      {
        cwd: '/repro/project',
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 110,
      },
    );
    return filePath;
  };

  const seedCoveredSession = (sessionId: string) => {
    const filePath = plantSession(sessionId);
    seedPersisted([persistedRec(sessionId, 110)]);
    return filePath;
  };

  it('does not keep the covered-session early-exit when a telemetry sidecar appears after the cached load', async () => {
    const sessionId = 'covered-sidecar-appears';
    const filePath = seedCoveredSession(sessionId);

    const first = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(first, 'all'))).toBe(110);

    writeSidecar(filePath, sessionId);

    const second = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(second, 'all'))).toBe(610);

    fs.appendFileSync(
      sessionTelemetrySidecarPathForTranscript(filePath),
      sidecarLine(sessionId, 250, 'sidecar-r2', 6),
    );

    const third = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(third, 'all'))).toBe(860);
  });

  it('does not reuse a sidecar-derived summary after the telemetry sidecar is removed', async () => {
    const sessionId = 'covered-sidecar-removed';
    const filePath = seedCoveredSession(sessionId);
    writeSidecar(filePath, sessionId);

    const withSidecar = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(withSidecar, 'all'))).toBe(610);

    fs.rmSync(sessionTelemetrySidecarPathForTranscript(filePath));

    const afterRemoval = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(afterRemoval, 'all'))).toBe(110);
  });

  it('does not cache a non-covered session replay summary while its telemetry sidecar exists', async () => {
    const sessionId = 'uncovered-sidecar-removed';
    const filePath = plantSession(sessionId);
    writeSidecar(filePath, sessionId);

    const withSidecar = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(withSidecar, 'all'))).toBe(610);

    fs.rmSync(sessionTelemetrySidecarPathForTranscript(filePath));

    const afterRemoval = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(afterRemoval, 'all'))).toBe(110);
  });
});
