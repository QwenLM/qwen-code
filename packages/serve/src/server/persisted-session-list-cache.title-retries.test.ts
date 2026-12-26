/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import { PersistedSessionListCache } from './persisted-session-list-cache.js';

it.each([
  { count: 65, incremental: true },
  { count: 1, incremental: false },
])(
  'discards a cold scan with $count title retries (incremental: $incremental)',
  async ({ count, incremental }) => {
    const workspaceCwd = fs.mkdtempSync(path.join(tmpdir(), 'title-retries-'));
    const runtimeBaseDir = path.join(workspaceCwd, '.qwen');
    const scope = {
      workspaceCwd,
      runtimeBaseDir,
      archiveState: 'active' as const,
    };
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    // The one healthy row in a partial result would evict the sibling if cached.
    const cache = new PersistedSessionListCache(60_000, 1);
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      cache.clear();
      fs.rmSync(workspaceCwd, { recursive: true, force: true });
    });

    // Force the Node scanner so the fs.open fault also reaches large catalogs.
    vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '100');
    const makeTranscript = (index: number) => {
      const sessionId = `bbbbbbbb-cccc-4ddd-8eee-${String(index).padStart(12, '0')}`;
      const file = service.getSessionTranscriptPath(sessionId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const record = {
        sessionId,
        uuid: sessionId,
        parentUuid: null,
        cwd: workspaceCwd,
        timestamp: '2026-06-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Fallback' }] },
      };
      fs.writeFileSync(file, JSON.stringify(record) + '\n');
      const title = sessionTitleSidecarPath(path.dirname(file), sessionId);
      expect(writeSessionTitleSidecar(title, `Title ${index}`, 'manual')).toBe(
        true,
      );
      return title;
    };

    const scan = vi.fn(async () => {
      const page = await service.listSessions({ forCatalog: true, size: 100 });
      return {
        sessions: page.items.map((item) => ({
          sessionId: item.sessionId,
          workspaceCwd,
          createdAt: item.startTime,
          displayName: item.customTitle,
          clientCount: 0,
          hasActivePrompt: false,
        })),
        retryFilenames: new Set(page.retryFilenames),
        truncated: false,
        scanPages: 1,
        scanDurationMs: 0,
      };
    });

    makeTranscript(0);
    const sibling = {
      ...scope,
      workspaceCwd: path.join(workspaceCwd, 'sibling'),
    };
    const healthy = await scan();
    await (
      await cache.lookup(sibling, async () => healthy)
    ).promise;
    scan.mockClear();

    const failing = new Set(
      Array.from({ length: count }, (_, i) => makeTranscript(i + 1)),
    );
    const open = fs.promises.open.bind(fs.promises);
    const spy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (file, ...args) => {
        if (failing.has(String(file))) {
          throw Object.assign(new Error('Too many open files'), {
            code: 'EMFILE',
          });
        }
        return open(file, ...args);
      });
    const refreshFiles = vi.fn(async () => undefined);
    const options = incremental ? { refreshFiles } : {};
    const cold = await (await cache.lookup(scope, scan, options)).promise;
    expect(cold.sessions).toHaveLength(1);
    expect(cold.retryFilenames?.size).toBe(count);
    expect(cache.getSnapshotContentVersion(cold)).toBeUndefined();
    expect((await cache.lookup(sibling, async () => healthy)).status).toBe(
      'cache_hit',
    );

    spy.mockRestore();
    const next = await cache.lookup(scope, scan, options);
    expect(next.status).toBe('scan');
    const restored = await next.promise;
    expect(scan).toHaveBeenCalledTimes(2);
    expect(refreshFiles).not.toHaveBeenCalled();
    expect(restored.sessions.map((item) => item.displayName).sort()).toEqual(
      Array.from({ length: count + 1 }, (_, i) => `Title ${i}`).sort(),
    );
  },
);
