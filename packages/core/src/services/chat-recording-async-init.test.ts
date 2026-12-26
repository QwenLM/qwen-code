/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import { flushDeferredRecordingBarrier } from './chat-recording-async-init.js';
import { ChatRecordingService } from './chatRecordingService.js';

const SESSION_ID = '660e8400-e29b-41d4-a716-446655440099';

describe('ChatRecordingService async initial JSONL creation & flush barrier', () => {
  let root: string;
  let projectDir: string;
  const recorders: ChatRecordingService[] = [];

  function makeConfig(deferMcpDiscovery: boolean): Config {
    return {
      getSessionId: () => SESSION_ID,
      getProjectRoot: () => root,
      getCliVersion: () => '1.0.0',
      getModel: () => 'test-model',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFastModel: () => undefined,
      isInteractive: () => false,
      getDebugMode: () => false,
      getResumedSessionData: () => undefined,
      isDeferMcpDiscoveryEnabled: () => deferMcpDiscovery,
      storage: {
        getRuntimeBaseDir: () => path.join(root, '.qwen'),
        getProjectDir: () => projectDir,
        getProjectTempDir: () => path.join(root, '.qwen', 'tmp'),
      },
    } as unknown as Config;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-async-rec-'));
    projectDir = path.join(root, '.qwen', 'projects', 'p1');
  });

  afterEach(async () => {
    for (const r of recorders.splice(0)) {
      await r.flush().catch(() => {});
    }
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('defers chats/ dir and JSONL file creation off the synchronous recordUserMessage path when deferMcpDiscovery is true, then persists on flush', async () => {
    const service = new ChatRecordingService(
      makeConfig(true),
      undefined,
      false,
    );
    recorders.push(service);

    const chatsDir = path.join(projectDir, 'chats');
    const filePath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    service.recordUserMessage('hello deferred');
    expect(service.hasDeferredInitialWrite()).toBe(true);
    // Synchronously right after recordUserMessage, neither chats/ nor the JSONL file exists yet.
    expect(fs.existsSync(chatsDir)).toBe(false);
    expect(fs.existsSync(filePath)).toBe(false);

    await service.flush();
    expect(service.hasDeferredInitialWrite()).toBe(false);

    expect(fs.existsSync(filePath)).toBe(true);
    const lines = fs
      .readFileSync(filePath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (l) =>
          JSON.parse(l) as {
            type: string;
            message?: { parts?: Array<{ text?: string }> };
          },
      );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.type).toBe('user');
    expect(lines[0]?.message?.parts?.[0]?.text).toBe('hello deferred');
  });

  it('flushes deferred initial write before getExistingTranscriptPath returns', async () => {
    const service = new ChatRecordingService(
      makeConfig(true),
      undefined,
      false,
    );
    recorders.push(service);

    service.recordUserMessage('before transcript path read');
    expect(service.hasDeferredInitialWrite()).toBe(true);

    const resolved = await service.getExistingTranscriptPath();
    expect(service.hasDeferredInitialWrite()).toBe(false);
    expect(resolved).toBe(
      path.join(projectDir, 'chats', `${SESSION_ID}.jsonl`),
    );
    expect(fs.existsSync(resolved!)).toBe(true);
  });

  it('keeps synchronous initial creation unchanged in standard mode (deferMcpDiscovery=false)', async () => {
    const service = new ChatRecordingService(
      makeConfig(false),
      undefined,
      false,
    );
    recorders.push(service);

    service.recordUserMessage('hello sync');
    expect(service.hasDeferredInitialWrite()).toBe(false);
    const filePath = path.join(projectDir, 'chats', `${SESSION_ID}.jsonl`);
    expect(fs.existsSync(filePath)).toBe(true);
    await service.flush();
  });

  it('flushDeferredRecordingBarrier is a no-op when not deferred and catches flush errors', async () => {
    const noopFlush = vi.fn(async () => {});
    await flushDeferredRecordingBarrier({
      hasDeferredInitialWrite: () => false,
      flush: noopFlush,
    });
    expect(noopFlush).not.toHaveBeenCalled();

    const failFlush = vi.fn(async () => {
      throw new Error('disk full');
    });
    await expect(
      flushDeferredRecordingBarrier({
        hasDeferredInitialWrite: () => true,
        flush: failFlush,
      }),
    ).resolves.toBeUndefined();
    expect(failFlush).toHaveBeenCalledOnce();
  });
});
