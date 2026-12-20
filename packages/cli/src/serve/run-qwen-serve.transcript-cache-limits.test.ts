/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSessionTranscriptIndexCacheLimitsForTest,
  getSessionTranscriptPersistedIndexCachePathForTest,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { runQwenServe } from './run-qwen-serve.js';
import './server.js';
import './core-runtime.js';

vi.mock('./server/session-pr-refresh.js', () => {
  throw new Error('Cannot find module session-pr-refresh (test isolation)');
});

const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
  limits: {
    maxSessions: 20,
    maxPendingPromptsPerSession: 5,
    eventRingSize: 8_000,
    eventRingMaxBytes: 8 * 1024 * 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    journalGrowth: null,
    channelIdleTimeoutMs: 0,
    sessionIdleTimeoutMs: 1_800_000,
    sessionPromptSettledCloseGraceMs: 0,
  },
  sessionCount: 0,
  pendingPermissionCount: 0,
  channelLive: true,
  permissionPolicy: 'first-responder',
  sessions: [],
};

function makeFakeBridge(): HttpAcpBridge {
  return {
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    isChannelLive: vi.fn().mockReturnValue(true),
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(BASE_BRIDGE_SNAPSHOT),
  } as unknown as HttpAcpBridge;
}

describe('runQwenServe transcript index cache limits & shutdown flush', () => {
  let tmpDir: string;

  beforeEach(() => {
    resetSessionTranscriptIndexCacheForTest();
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-transcript-cache-')),
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () =>
        makeFakeBridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
  });

  afterEach(() => {
    resetSessionTranscriptIndexCacheForTest();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('configures bounded indexCache limits and debounced persistence on startup, and flushes pending writes on close', async () => {
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        maxSessions: 1,
        serveWebShell: false,
      },
      { resolveOnListen: true },
    );
    await handle.runtimeReady;

    const limits = getSessionTranscriptIndexCacheLimitsForTest();
    expect(limits.maxBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(limits.oversizedMaxBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
    expect(limits.persistedWriteDebounceMs).toBe(5_000);

    // Queue a debounced persisted index write and confirm handle.close() flushes it.
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(0);
    const runtimeDir = path.join(tmpDir, 'runtime');
    await fsp.mkdir(runtimeDir, { recursive: true });
    const sessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const reader = new SessionTranscriptReader(tmpDir, undefined, runtimeDir, {
      allowPersistedIndexCache: true,
    });
    const transcriptPath = reader.getSessionFilePath(sessionId);
    await fsp.mkdir(path.dirname(transcriptPath), { recursive: true });
    await fsp.writeFile(
      transcriptPath,
      `${[
        {
          uuid: 'u1',
          parentUuid: null,
          sessionId,
          timestamp: '2026-12-18T10:00:00.000Z',
          type: 'user',
          cwd: tmpDir,
          version: '0.30.6',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        },
        {
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId,
          timestamp: '2026-12-18T10:00:01.000Z',
          type: 'assistant',
          cwd: tmpDir,
          version: '0.30.6',
          message: { role: 'model', parts: [{ text: 'hi' }] },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );
    // Keep Storage isolated to tmpDir for cache path lookup.
    expect(new Storage(tmpDir, runtimeDir).getRuntimeBaseDir()).toBe(
      runtimeDir,
    );

    const cachePath = getSessionTranscriptPersistedIndexCachePathForTest(
      runtimeDir,
      transcriptPath,
    );
    await reader.readPage(sessionId, { limit: 10 });
    await expect(fsp.stat(cachePath)).rejects.toThrow();

    await handle.close();
    expect((await fsp.stat(cachePath)).isFile()).toBe(true);
  });

  it('tightens indexCache limits further under a low memory budget (<= 1024 MiB)', async () => {
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        maxSessions: 1,
        serveWebShell: false,
        memoryBudgetMb: 1024,
      },
      { resolveOnListen: true },
    );
    await handle.runtimeReady;
    try {
      expect(getSessionTranscriptIndexCacheLimitsForTest()).toEqual({
        maxBytes: 16 * 1024 * 1024,
        oversizedMaxBytes: 32 * 1024 * 1024,
        persistedWriteDebounceMs: 5_000,
      });
    } finally {
      await handle.close();
    }
  });
});
