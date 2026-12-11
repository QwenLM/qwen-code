/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { resolveSessionScanner } from './session-scanner.js';
import {
  loadUsageHistoryWithLive,
  _resetReplayCacheForTest,
} from './usageHistoryService.js';
import {
  resetUsageScannerForTesting,
  setUsageScannerSpawnForTesting,
  summarizeUsageTranscriptsWithRust,
} from './usage-scanner.js';

const describeWithBinary =
  resolveSessionScanner() !== undefined ? describe : describe.skip;

function apiLine(
  sessionId: string,
  cwd: string,
  timestamp: string,
  model = 'm-test',
  executionId?: string,
): string {
  return JSON.stringify({
    uuid: `${sessionId}-${timestamp}-${model}`,
    sessionId,
    cwd,
    timestamp,
    type: 'system',
    subtype: 'ui_telemetry',
    systemPayload: {
      uiEvent: {
        'event.name': 'qwen-code.api_response',
        'event.timestamp': timestamp,
        ...(executionId ? { execution_id: executionId } : {}),
        model,
        duration_ms: 10,
        input_token_count: 10,
        output_token_count: 5,
        cached_content_token_count: 0,
        thoughts_token_count: 0,
        total_token_count: 15,
      },
    },
  });
}

function toolLine(sessionId: string, cwd: string, timestamp: string): string {
  return JSON.stringify({
    uuid: `tool-${timestamp}`,
    sessionId,
    cwd,
    timestamp,
    type: 'system',
    subtype: 'ui_telemetry',
    systemPayload: {
      uiEvent: {
        'event.name': 'qwen-code.tool_call',
        'event.timestamp': timestamp,
        function_name: 'run_shell_command',
        duration_ms: 7,
        success: true,
      },
    },
  });
}

describeWithBinary('usage-scanner recovered rows and chunk boundaries', () => {
  let tmpHome: string;
  let qwenDir: string;
  let globalDirSpy: ReturnType<typeof vi.spyOn>;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-chunks-'));
    qwenDir = path.join(tmpHome, '.qwen');
    fs.mkdirSync(qwenDir, { recursive: true });
    globalDirSpy = vi
      .spyOn(Storage, 'getGlobalQwenDir')
      .mockReturnValue(qwenDir);
    savedEnv = {
      QWEN_DISABLE_RUST_USAGE_SCAN: process.env['QWEN_DISABLE_RUST_USAGE_SCAN'],
      QWEN_DISABLE_RUST_SESSION_SCAN:
        process.env['QWEN_DISABLE_RUST_SESSION_SCAN'],
      QWEN_USAGE_REPLAY_MIN_FILES: process.env['QWEN_USAGE_REPLAY_MIN_FILES'],
      QWEN_USAGE_REPLAY_MIN_BYTES: process.env['QWEN_USAGE_REPLAY_MIN_BYTES'],
      QWEN_USAGE_DISCOVERY_MIN_DIRS:
        process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'],
    };
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    delete process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'];
    process.env['QWEN_USAGE_REPLAY_MIN_FILES'] = '0';
    process.env['QWEN_USAGE_REPLAY_MIN_BYTES'] = '0';
    _resetReplayCacheForTest();
    resetUsageScannerForTesting();
  });

  afterEach(() => {
    globalDirSpy.mockRestore();
    resetUsageScannerForTesting();
    _resetReplayCacheForTest();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  function transcript(sessionId: string, lines: string[]): string {
    const chatsDir = path.join(qwenDir, 'projects', 'unused-project', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
    return filePath;
  }

  async function expectNativeParity(
    filePaths: string[],
    fallbackPaths: readonly string[] = [],
  ) {
    const direct = await summarizeUsageTranscriptsWithRust(
      filePaths.map((filePath) => ({
        filePath,
        size: fs.statSync(filePath).size,
      })),
    );
    for (const filePath of filePaths) {
      expect(direct?.get(filePath)?.status).toBe(
        fallbackPaths.includes(filePath) ? 'fallback' : 'ok',
      );
    }

    _resetReplayCacheForTest();
    const spawnSpy = vi.fn(spawn);
    setUsageScannerSpawnForTesting(spawnSpy as unknown as typeof spawn);
    let native;
    try {
      native = await loadUsageHistoryWithLive({ sinceMs: 0 });
    } finally {
      setUsageScannerSpawnForTesting(undefined);
    }
    expect(spawnSpy).toHaveBeenCalled();
    _resetReplayCacheForTest();
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    let js;
    try {
      js = await loadUsageHistoryWithLive({ sinceMs: 0 });
    } finally {
      delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    }
    expect(native).toEqual(js);
    return native;
  }

  it('replays a >16 MiB file in chunks without losing ordered effects or malformed rows', async () => {
    const sessionId = '50000000-0000-4000-8000-000000000001';
    const cwd = '/repo/chunked';
    const lines = [
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
      }),
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:00.500Z',
        type: 'user',
        nested: { forkedFrom: 'parent-session' },
      }),
    ];
    const filler = 'x'.repeat(700_000);
    for (let index = 0; index < 24; index++) {
      const timestamp = `2026-12-01T00:00:${String(index + 1).padStart(2, '0')}.000Z`;
      lines.push(
        apiLine(
          sessionId,
          cwd,
          timestamp,
          index % 2 === 0 ? 'm-alpha' : 'm-beta',
          `exec-${index}`,
        ),
      );
      if (index % 3 === 0) lines.push(toolLine(sessionId, cwd, timestamp));
      lines.push(
        JSON.stringify({
          sessionId,
          cwd,
          timestamp,
          type: 'user',
          text: `${filler}\u2028tail`,
        }),
      );
    }
    lines.push(
      apiLine(sessionId, cwd, '2026-12-01T00:00:25.000Z').replace(
        '"ui_telemetry"',
        '"ui\\u005ftelemetry"',
      ),
    );
    lines.push(
      `{"sessionId":"${sessionId}","cwd":"${cwd}","timestamp":"2026-12-01T00:00:26.000Z","type":"system","subtype":"ui_telemetry","payload":`,
    );
    const filePath = transcript(sessionId, lines);
    expect(fs.statSync(filePath).size).toBeGreaterThan(16 * 1024 * 1024);

    const nestedSplitPath = transcript('50000000-0000-4000-8000-000000000003', [
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
      }),
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:01.000Z',
        type: 'user',
        nested: { forkedFrom: 'parent-session' },
        text: 'before\u2028after',
      }),
    ]);
    const records = await expectNativeParity(
      [filePath, nestedSplitPath],
      [nestedSplitPath],
    );
    expect(records).toHaveLength(1);
    expect(
      Object.values(records[0]!.models).reduce(
        (sum, model) => sum + model.requests,
        0,
      ),
    ).toBe(24);
    expect(records[0]!.tools.totalCalls).toBe(8);
    expect(
      Object.values(records[0]!.models).reduce(
        (sum, model) => sum + model.totalTokens,
        0,
      ),
    ).toBe(360);
  });

  it('accepts a 70 MiB physical line while preserving the JS summary', async () => {
    const sessionId = '50000000-0000-4000-8000-000000000002';
    const cwd = '/repo/long-line';
    const paddedLine = JSON.stringify({
      sessionId,
      cwd,
      timestamp: '2026-12-01T00:00:01.000Z',
      type: 'user',
      text: 'x'.repeat(70 * 1024 * 1024),
    });
    const filePath = transcript(sessionId, [
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
      }),
      paddedLine,
      apiLine(sessionId, cwd, '2026-12-01T00:00:02.000Z'),
    ]);
    expect(Buffer.byteLength(paddedLine)).toBeGreaterThan(70 * 1024 * 1024);

    const records = await expectNativeParity([filePath]);
    expect(records).toHaveLength(1);
    expect(records[0]!.models['m-test']?.requests).toBe(1);
    expect(records[0]!.models['m-test']?.totalTokens).toBe(15);
  });
});
