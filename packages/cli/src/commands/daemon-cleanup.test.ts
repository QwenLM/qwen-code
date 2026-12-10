/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonDiscoveryEntry } from '../serve/daemon-discovery.js';
import {
  formatCleanupReportLines,
  runDaemonCleanupCommand,
  selectCleanupTarget,
  type DaemonCleanupHttpResponse,
} from './daemon-cleanup.js';

function makeEntry(
  port: number,
  auth: 'none' | 'bearer' = 'none',
): DaemonDiscoveryEntry {
  return {
    path: `/tmp/daemon-${port}.json`,
    record: {
      v: 1,
      pid: 12345,
      port,
      hostname: '127.0.0.1',
      url: `http://127.0.0.1:${port}`,
      auth,
      workspaces: ['/ws'],
      primaryWorkspace: '/ws',
      startedAt: '2026-12-10T00:00:00.000Z',
    },
  };
}

function makePayload(dryRun: boolean): DaemonCleanupHttpResponse {
  return {
    cleanup: {
      dryRun,
      reason: 'manual',
      startedAt: '2026-12-10T12:00:00.000Z',
      finishedAt: '2026-12-10T12:00:01.000Z',
      durationMs: 42,
      totalRemoved: 2,
      totalReclaimedBytes: 2 * 1024 * 1024,
      totalErrors: 0,
      categories: [
        {
          category: 'updates',
          removed: 2,
          reclaimedBytes: 2 * 1024 * 1024,
          errors: 0,
        },
      ],
    },
    housekeeping: {
      enabled: true,
      running: false,
      intervalMs: 21_600_000,
      lastRun: null,
    },
    disk: {
      level: 'soft',
      source: 'space',
      sampledAt: '2026-12-10T12:00:01.000Z',
      mounts: [
        {
          path: '/',
          labels: ['qwenHome'],
          level: 'soft',
          source: 'space',
          totalBytes: 100 * 1024 ** 3,
          freeBytes: 12 * 1024 ** 3,
          usedRatio: 0.88,
          totalInodes: 1000,
          freeInodes: 800,
          inodeUsedRatio: 0.2,
        },
      ],
    },
  };
}

describe('daemon cleanup command', () => {
  it('selects sole target or explicit --port and rejects ambiguous/missing targets', () => {
    expect(selectCleanupTarget([], undefined).error).toContain('No local');
    expect(
      selectCleanupTarget([makeEntry(4170), makeEntry(4171)], undefined).error,
    ).toContain('Multiple daemons');
    expect(
      selectCleanupTarget([makeEntry(4170), makeEntry(4171)], 4171).entry
        ?.record.port,
    ).toBe(4171);
    expect(selectCleanupTarget([makeEntry(4170)], 99999).error).toContain(
      '--port',
    );
  });

  it('sends POST /daemon/cleanup with verified sidecar token and formats human output', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify(makePayload(true)), { status: 200 }),
    ) as unknown as typeof fetch;

    const code = await runDaemonCleanupCommand(
      { dryRun: true, category: ['updates,tool-results'] },
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'bearer')] }),
        verifyListenerIdentity: () => true,
        readToken: () => 'sidecar-token',
        fetchImpl,
        env: {},
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [URL, RequestInit];
    expect(url.href).toBe('http://127.0.0.1:4170/daemon/cleanup');
    expect((init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer sidecar-token',
    );
    expect(JSON.parse(String(init.body))).toEqual({
      dryRun: true,
      categories: ['updates', 'tool-results'],
    });
    expect(out.join('\n')).toContain('dry run');
    expect(out.join('\n')).toContain('2.0 MiB');
    expect(out.join('\n')).toContain('[soft]');
  });

  it('refuses to send persisted token when listener identity is unverified', async () => {
    const err: string[] = [];
    const readToken = vi.fn(() => 'should-not-be-read');
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'bearer')] }),
        verifyListenerIdentity: () => false,
        readToken,
        fetchImpl,
        env: {},
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(readToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain('requires bearer auth');
  });

  it('rejects unknown categories and supports --json output', async () => {
    const err: string[] = [];
    const badCode = await runDaemonCleanupCommand(
      { category: ['bogus'] },
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170)] }),
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );
    expect(badCode).toBe(1);
    expect(err.join('\n')).toContain('unknown category');

    const out: string[] = [];
    const jsonCode = await runDaemonCleanupCommand(
      { json: true },
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170)] }),
        fetchImpl: vi.fn(
          async () =>
            new Response(JSON.stringify(makePayload(false)), { status: 200 }),
        ) as unknown as typeof fetch,
        env: {},
        stdout: (line) => out.push(line),
        stderr: () => {},
      },
    );
    expect(jsonCode).toBe(0);
    expect(JSON.parse(out.join('\n')).cleanup.totalRemoved).toBe(2);
    expect(formatCleanupReportLines(makePayload(false)).join('\n')).toContain(
      'Daemon cleanup completed',
    );
  });
});
