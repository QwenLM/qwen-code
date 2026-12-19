/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    isEnabled: () => false,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import {
  loadUsageHistoryWithLive,
  _resetReplayCacheForTest,
} from './usageHistoryService.js';
import { sessionTelemetrySidecarPath } from './session-telemetry-sidecar.js';

describe('usage history reads telemetry sidecar', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-sidecar-'));
    vi.stubEnv('QWEN_HOME', root);
    vi.stubEnv('QWEN_RUNTIME_DIR', root);
    vi.stubEnv('QWEN_SESSION_SCAN_DISABLE', '1');
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '0');
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_BYTES', '0');
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '0');
  });

  afterEach(() => {
    _resetReplayCacheForTest();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('aggregates api_response events written only to the telemetry sidecar', async () => {
    const chatsDir = path.join(root, 'projects', 'p', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const sessionId = 's1';
    const header = {
      sessionId,
      cwd: '/p',
      uuid: 'u1',
      parentUuid: null,
      timestamp: '2026-12-01T10:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hi' }] },
    };
    fs.writeFileSync(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify(header)}\n`,
    );
    const telemetry = {
      sessionId,
      cwd: '/p',
      uuid: 't1',
      parentUuid: 'u1',
      timestamp: '2026-12-01T10:00:05.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': '2026-12-01T10:00:05.000Z',
          execution_id: 'req-1',
          model: 'm',
          duration_ms: 100,
          input_token_count: 10,
          output_token_count: 5,
          cached_content_token_count: 0,
          thoughts_token_count: 0,
          total_token_count: 15,
        },
      },
    };
    fs.writeFileSync(
      sessionTelemetrySidecarPath(chatsDir, sessionId),
      `${JSON.stringify(telemetry)}\n`,
    );

    const records = await loadUsageHistoryWithLive({
      qwenHomeDir: root,
      sinceMs: 0,
    });
    expect(records).toHaveLength(1);
    expect(records[0]?.models['m']?.totalTokens).toBe(15);
  });

  it('includes a session whose main transcript predates sinceMs when its telemetry sidecar is newer', async () => {
    const chatsDir = path.join(root, 'projects', 'p2', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const sessionId = 's-old-main';
    const transcriptPath = path.join(chatsDir, `${sessionId}.jsonl`);
    const sidecarPath = sessionTelemetrySidecarPath(chatsDir, sessionId);
    const oldTs = '2026-12-01T10:00:00.000Z';
    const newTs = '2026-12-10T10:00:05.000Z';
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        sessionId,
        cwd: '/p2',
        uuid: 'u1',
        parentUuid: null,
        timestamp: oldTs,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hi' }] },
      })}\n`,
    );
    const oldTime = new Date(oldTs);
    fs.utimesSync(transcriptPath, oldTime, oldTime);

    fs.writeFileSync(
      sidecarPath,
      `${JSON.stringify({
        sessionId,
        cwd: '/p2',
        uuid: 't-new',
        parentUuid: 'u1',
        timestamp: newTs,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': newTs,
            execution_id: 'req-new',
            model: 'm-new',
            duration_ms: 50,
            input_token_count: 20,
            output_token_count: 10,
            cached_content_token_count: 0,
            thoughts_token_count: 0,
            total_token_count: 30,
          },
        },
      })}\n`,
    );
    const newTime = new Date(newTs);
    fs.utimesSync(sidecarPath, newTime, newTime);

    const records = await loadUsageHistoryWithLive({
      qwenHomeDir: root,
      sinceMs: Date.parse('2026-12-05T00:00:00.000Z'),
    });
    expect(records).toHaveLength(1);
    expect(records[0]?.models['m-new']?.totalTokens).toBe(30);
  });
});
