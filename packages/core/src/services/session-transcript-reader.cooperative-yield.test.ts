/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  setSessionTranscriptCooperativeReadBudgetForTest,
} from './session-transcript-reader.js';

describe('SessionTranscriptReader cooperative yield hook', () => {
  let runtimeDir: string | undefined;

  afterEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    Storage.setRuntimeBaseDir(null);
    if (runtimeDir) await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  it('awaits an async yield hook before resuming the scan', async () => {
    runtimeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-cooperative-yield-'),
    );
    const workspaceDir = path.join(runtimeDir, 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    Storage.setRuntimeBaseDir(runtimeDir, workspaceDir);

    const sessionId = '770e8400-e29b-41d4-a716-446655440000';
    const chatsDir = path.join(
      new Storage(workspaceDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    const line = (
      uuid: string,
      parentUuid: string | null,
      role: 'user' | 'model',
      text: string,
    ) =>
      JSON.stringify({
        uuid,
        parentUuid,
        sessionId,
        timestamp: '2026-01-01T00:00:00.000Z',
        type: role === 'user' ? 'user' : 'assistant',
        provenance: role === 'user' ? 'real_user' : 'assistant_output',
        cwd: workspaceDir,
        version: '1.0.0',
        message: { role, parts: [{ text }] },
      });
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${[
        line('u1', null, 'user', 'prompt'),
        line('a1', 'u1', 'model', 'answer'),
        line('u2', 'a1', 'user', 'second'),
      ].join('\n')}\n`,
      'utf8',
    );

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hookCalls = 0;
    setSessionTranscriptCooperativeReadBudgetForTest(1, 0, async () => {
      hookCalls += 1;
      await gate;
    });

    const reader = new SessionTranscriptReader(workspaceDir);
    let settled = false;
    const pending = reader.readTurnIndexPage(sessionId).then((page) => {
      settled = true;
      return page;
    });
    await vi.waitFor(
      () => {
        expect(hookCalls).toBeGreaterThan(0);
      },
      { timeout: 10_000, interval: 10 },
    );
    expect(hookCalls).toBe(1);
    // If the hook were fire-and-forget the scan would settle (and keep
    // yielding) promptly; while awaited it must stay parked on the gate.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(hookCalls).toBe(1);
    expect(settled).toBe(false);

    release();
    await expect(pending).resolves.toMatchObject({ totalTurns: 2 });
  });
});
