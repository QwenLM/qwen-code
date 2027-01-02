/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as loadUndiciModule from '../utils/load-undici.js';
import { describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import {
  readDaemonDiscovery,
  writeDaemonDiscovery,
  type DaemonDiscoveryEntry,
} from '../../daemon-discovery.js';
import {
  readDaemonOccupancy,
  startDaemonOccupancyPublisher,
} from '../../daemon-occupancy.js';
import { getSseOccupancy } from '../../sse-occupancy.js';
import {
  CLEANUP_DISPATCHER_TIMEOUT_MS,
  CLEANUP_REQUEST_TIMEOUT_MS,
  createDaemonCleanupCommand,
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
    cleanupStatus: {
      enabled: true,
      running: false,
      intervalMs: 21_600_000,
      lastRun: null,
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
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect((init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer sidecar-token',
    );
    expect(JSON.parse(String(init.body))).toEqual({
      dryRun: true,
      categories: ['updates', 'tool-results'],
    });
    expect(out.join('\n')).toContain('dry run');
    expect(out.join('\n')).toContain('2.0 MiB');
  });

  it('omits categories from the POST payload when --category is not supplied (R5-5)', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify(makePayload(false)), { status: 200 }),
    ) as unknown as typeof fetch;

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170)] }),
        fetchImpl,
        env: {},
        stdout: () => {},
        stderr: () => {},
      },
    );

    expect(code).toBe(0);
    const [, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [URL, RequestInit];
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    const parsedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(Object.keys(parsedBody)).toEqual(['dryRun']);
    expect(parsedBody).toEqual({ dryRun: false });
  });

  it('refuses empty category flags without triggering a full sweep (R4-3)', async () => {
    for (const category of [[], [' ', '']]) {
      const fetchImpl = vi.fn(
        async () =>
          new Response(JSON.stringify(makePayload(false)), { status: 200 }),
      ) as unknown as typeof fetch;
      const err: string[] = [];
      const code = await runDaemonCleanupCommand(
        { category },
        {
          readDiscoveries: () => ({ entries: [makeEntry(4170, 'bearer')] }),
          verifyListenerIdentity: () => true,
          fetchImpl,
          env: {},
          stdout: () => {},
          stderr: (line) => err.push(line),
        },
      );
      expect(code).toBe(1);
      expect(err.join('\n')).toContain('--category cannot be empty');
      expect(fetchImpl).not.toHaveBeenCalled();
    }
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
    expect(err.join('\n')).toContain('listener identity unverified');
  });

  it('never sends the ambient QWEN_SERVER_TOKEN to an unverified listener', async () => {
    const err: string[] = [];
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'bearer')] }),
        verifyListenerIdentity: () => false,
        fetchImpl,
        env: { QWEN_SERVER_TOKEN: 'ambient-secret' },
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain('not sending QWEN_SERVER_TOKEN');
  });

  it('prefers the verified ambient token over the persisted sidecar token', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify(makePayload(false)), { status: 200 }),
    ) as unknown as typeof fetch;
    const readToken = vi.fn(() => 'sidecar-token');

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'bearer')] }),
        verifyListenerIdentity: () => true,
        readToken,
        fetchImpl,
        env: { QWEN_SERVER_TOKEN: 'ambient-secret' },
        stdout: () => {},
        stderr: () => {},
      },
    );

    expect(code).toBe(0);
    expect(readToken).not.toHaveBeenCalled();
    const [, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [URL, RequestInit];
    expect((init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer ambient-secret',
    );
  });

  it('never attaches Authorization to an auth:none record even with an ambient token', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify(makePayload(false)), { status: 200 }),
    ) as unknown as typeof fetch;

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'none')] }),
        verifyListenerIdentity: () => false,
        fetchImpl,
        env: { QWEN_SERVER_TOKEN: 'ambient-secret' },
        stdout: () => {},
        stderr: () => {},
      },
    );

    expect(code).toBe(0);
    const [, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [URL, RequestInit];
    expect(
      (init.headers as Record<string, string>)['Authorization'],
    ).toBeUndefined();
  });

  it('removes a stale record and its sidecars after discovery removal succeeds', async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-cleanup-occupancy-'),
    );
    const { record } = makeEntry(4170);
    const entry = { record, path: writeDaemonDiscovery(record, dir) };
    const stop = startDaemonOccupancyPublisher(entry, getSseOccupancy, vi.fn());
    const probeHealth = vi.fn(async () => 'stale' as const);
    const removeToken = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>();
    const err: string[] = [];
    const deps = {
      readDiscoveries: () => ({ entries: [entry] }),
      probeHealth,
      removeToken,
      fetchImpl,
      env: {},
      stdout: () => {},
      stderr: (line: string) => err.push(line),
    };

    try {
      await vi.waitFor(() => expect(readDaemonOccupancy(entry)).toBeDefined());
      const sample = fs
        .readdirSync(dir)
        .find(
          (name) => name.startsWith('occupancy-') && name.endsWith('.json'),
        )!;
      const stage = path.join(
        dir,
        `${sample}.12345678-1234-4234-8234-123456789abc.tmp`,
      );
      fs.writeFileSync(stage, 'fixture');

      expect(await runDaemonCleanupCommand({ dryRun: true }, deps)).toBe(1);
      expect(readDaemonDiscovery(record.port, dir)?.record).toEqual(record);
      expect(readDaemonOccupancy(entry)).toBeDefined();
      expect(fs.existsSync(stage)).toBe(true);

      const replacement = {
        ...record,
        serviceStartedAt: '2026-10-19T00:01:00.000Z',
      };
      probeHealth.mockImplementationOnce(async () => {
        writeDaemonDiscovery(replacement, dir);
        return 'stale';
      });
      expect(await runDaemonCleanupCommand({}, deps)).toBe(1);
      expect(readDaemonDiscovery(record.port, dir)?.record).toEqual(
        replacement,
      );
      expect(removeToken).not.toHaveBeenCalled();
      expect(readDaemonOccupancy(entry)).toBeDefined();
      expect(fs.existsSync(stage)).toBe(true);

      writeDaemonDiscovery(record, dir);
      expect(await runDaemonCleanupCommand({}, deps)).toBe(1);
      expect(removeToken).toHaveBeenCalledTimes(1);
      expect(removeToken).toHaveBeenCalledWith(4170, 12345);
      expect(readDaemonOccupancy(entry)).toBeUndefined();
      expect(fs.existsSync(stage)).toBe(false);
      expect(fs.existsSync(entry.path)).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(err.join('\n')).toContain('removed stale discovery record');
    } finally {
      await stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not mutate a stale record under --dry-run (R2-5)', async () => {
    const err: string[] = [];
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const removeStaleDiscovery = vi.fn(() => true);
    const removeToken = vi.fn();

    const code = await runDaemonCleanupCommand(
      { dryRun: true },
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'none')] }),
        probeHealth: async () => 'stale',
        removeStaleDiscovery,
        removeToken,
        fetchImpl,
        env: {},
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(removeStaleDiscovery).not.toHaveBeenCalled();
    expect(removeToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain('would remove stale discovery record');
  });

  it('does not remove the token or claim success when the stale removal is refused (R2-5)', async () => {
    const err: string[] = [];
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const removeStaleDiscovery = vi.fn(() => false);
    const removeToken = vi.fn();
    const entry = makeEntry(4170, 'none');
    fs.writeFileSync(entry.path, '{}');

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [entry] }),
        probeHealth: async () => 'stale',
        removeStaleDiscovery,
        removeToken,
        fetchImpl,
        env: {},
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(removeToken).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain('republished or is unreadable');
    expect(err.join('\n')).not.toContain('removed stale discovery record');
    fs.rmSync(entry.path, { force: true });
  });

  it('reports the record as already gone (not republished) when it no longer exists (R3-6)', async () => {
    const err: string[] = [];
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const removeStaleDiscovery = vi.fn(() => false);
    const removeToken = vi.fn();

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'none')] }),
        probeHealth: async () => 'stale',
        removeStaleDiscovery,
        removeToken,
        fetchImpl,
        env: {},
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(removeToken).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain('already gone');
    expect(err.join('\n')).not.toContain('republished');
  });

  it('reports its own diagnostic when the stale removal throws (R3-5)', async () => {
    const err: string[] = [];
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'none')] }),
        probeHealth: async () => 'stale',
        removeStaleDiscovery: () => {
          throw Object.assign(new Error('permission denied'), {
            code: 'EACCES',
          });
        },
        fetchImpl,
        env: {},
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain(
      'could not remove the stale discovery record',
    );
    expect(err.join('\n')).not.toContain('yargs');
  });

  it('reports its own diagnostic when discovery enumeration throws (R3-5)', async () => {
    const err: string[] = [];
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => {
          throw Object.assign(new Error('permission denied'), {
            code: 'EACCES',
          });
        },
        fetchImpl,
        env: {},
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain(
      'could not read the daemon discovery records',
    );
  });

  it('reports a readable diagnostic when the token sidecar cannot be read (R2-8)', async () => {
    const err: string[] = [];
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'bearer')] }),
        verifyListenerIdentity: () => true,
        readToken: () => {
          throw Object.assign(new Error('EISDIR: illegal operation'), {
            code: 'EISDIR',
          });
        },
        fetchImpl,
        env: {},
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain('could not read the daemon token');
  });

  it('reports an unreachable daemon without sending a request', async () => {
    const err: string[] = [];
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'none')] }),
        probeHealth: async () => 'unreachable',
        fetchImpl,
        env: {},
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain('unreachable');
  });

  it('surfaces unreadable discovery records instead of hiding them', async () => {
    const err: string[] = [];
    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({
          entries: [],
          invalid: [
            { path: '/tmp/daemon-4170.json', reason: 'invalid record' },
          ],
        }),
        fetchImpl: vi.fn() as unknown as typeof fetch,
        env: {},
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(1);
    expect(err.join('\n')).toContain('ignoring /tmp/daemon-4170.json');
    expect(err.join('\n')).toContain('invalid record');
  });

  it('sanitizes daemon-reported skip reasons and server errors before printing', async () => {
    const out: string[] = [];
    const payload = makePayload(false);
    payload.cleanup.categories.push({
      category: 'tool-results',
      removed: 0,
      reclaimedBytes: 0,
      errors: 0,
      skipped: true,
      skipReason: 'skip\x1b[2J\x1b[H',
    });
    const lines = formatCleanupReportLines(payload).join('\n');
    expect(lines).toContain('skipped (skip)');
    expect(lines).not.toContain('\x1b');

    const err: string[] = [];
    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'none')] }),
        fetchImpl: vi.fn(
          async () =>
            new Response(JSON.stringify({ error: 'bad\x1b[2Jrequest' }), {
              status: 400,
            }),
        ) as unknown as typeof fetch,
        env: {},
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('badrequest');
    expect(err.join('\n')).not.toContain('\x1b');
  });

  it('rejects malformed daemon report fields instead of rendering them', async () => {
    const valid = makePayload(false);
    const malformedPayloads: unknown[] = [
      {
        ...valid,
        cleanup: { ...valid.cleanup, categories: [42] },
      },
      {
        ...valid,
        cleanup: { ...valid.cleanup, durationMs: '1\u001b[2J' },
      },
      {
        ...valid,
        cleanup: {
          ...valid.cleanup,
          categories: [{ ...valid.cleanup.categories[0]!, removed: '2' }],
        },
      },
      {
        ...valid,
        cleanup: {
          ...valid.cleanup,
          categories: [
            {
              ...valid.cleanup.categories[0]!,
              skipped: true,
              skipReason: 42,
            },
          ],
        },
      },
      {
        ...valid,
        cleanup: { ...valid.cleanup, totalErrors: Number.POSITIVE_INFINITY },
      },
    ];
    for (const payload of malformedPayloads) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runDaemonCleanupCommand(
        {},
        {
          readDiscoveries: () => ({ entries: [makeEntry(4170)] }),
          fetchImpl: vi.fn(
            async () => new Response(JSON.stringify(payload), { status: 200 }),
          ) as unknown as typeof fetch,
          env: {},
          stdout: (line) => out.push(line),
          stderr: (line) => err.push(line),
        },
      );
      expect(code).toBe(1);
      expect(err.join('\n')).toContain('unexpected response payload');
      expect(out).toEqual([]);
    }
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

  it('reports discovery removal separately when token sidecar removal fails (R5-7)', async () => {
    const err: string[] = [];
    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170, 'bearer')] }),
        probeHealth: async () => 'stale',
        removeStaleDiscovery: () => true,
        removeToken: () => {
          throw Object.assign(new Error('EACCES: permission denied'), {
            code: 'EACCES',
          });
        },
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );
    expect(code).toBe(1);
    const stderrText = err.join('\n');
    expect(stderrText).toContain('removed stale discovery record');
    expect(stderrText).toContain('could not remove the stale daemon token');
    expect(stderrText).not.toContain(
      'could not remove the stale discovery record',
    );
  });

  it('returns exit code 1 when cleanup reports errors in both human and --json modes (R5-8)', async () => {
    const failedPayload: DaemonCleanupHttpResponse = {
      ...makePayload(false),
      cleanup: {
        ...makePayload(false).cleanup,
        totalRemoved: 0,
        totalReclaimedBytes: 0,
        totalErrors: 2,
        categories: [
          {
            category: 'updates',
            removed: 0,
            reclaimedBytes: 0,
            errors: 2,
          },
        ],
      },
    };

    for (const json of [false, true]) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runDaemonCleanupCommand(
        { json },
        {
          readDiscoveries: () => ({ entries: [makeEntry(4170)] }),
          fetchImpl: vi.fn(
            async () =>
              new Response(JSON.stringify(failedPayload), { status: 200 }),
          ) as unknown as typeof fetch,
          env: {},
          stdout: (line) => out.push(line),
          stderr: (line) => err.push(line),
        },
      );
      expect(code).toBe(1);
      expect(err).toEqual([]);
      expect(out.join('\n')).toContain(
        json ? '"totalErrors": 2' : '2 error(s)',
      );
    }
  });

  it('uses an undici dispatcher configured beyond the 10-minute deadline and closes it on the default transport path (R5-6)', async () => {
    expect(CLEANUP_REQUEST_TIMEOUT_MS).toBeGreaterThan(300_000);
    expect(CLEANUP_DISPATCHER_TIMEOUT_MS).toBeGreaterThan(
      CLEANUP_REQUEST_TIMEOUT_MS,
    );

    const actualUndici = await loadUndiciModule.loadUndici();
    const observedAgentOptions: unknown[] = [];
    const createdAgents: Array<InstanceType<typeof actualUndici.Agent>> = [];
    class InstrumentedAgent extends actualUndici.Agent {
      constructor(opts?: ConstructorParameters<typeof actualUndici.Agent>[0]) {
        observedAgentOptions.push(opts);
        super(opts);
        createdAgents.push(this);
      }
    }
    const loadSpy = vi.spyOn(loadUndiciModule, 'loadUndici').mockResolvedValue({
      ...actualUndici,
      Agent: InstrumentedAgent,
    });

    const server = http.createServer((req, res) => {
      expect(req.method).toBe('POST');
      expect(req.url).toBe('/daemon/cleanup');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(makePayload(true)));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const out: string[] = [];
      const err: string[] = [];
      const code = await runDaemonCleanupCommand(
        { dryRun: true, json: true },
        {
          readDiscoveries: () => ({ entries: [makeEntry(port)] }),
          env: {},
          stdout: (line) => out.push(line),
          stderr: (line) => err.push(line),
        },
      );
      expect(code).toBe(0);
      expect(err).toEqual([]);
      expect(JSON.parse(out.join('\n')).cleanup.dryRun).toBe(true);
      expect(observedAgentOptions).toEqual([
        {
          headersTimeout: CLEANUP_DISPATCHER_TIMEOUT_MS,
          bodyTimeout: CLEANUP_DISPATCHER_TIMEOUT_MS,
        },
      ]);
      expect(createdAgents).toHaveLength(1);
      expect(createdAgents[0]!.closed).toBe(true);
    } finally {
      loadSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('accepts a populated lastRun and rejects malformed ones', async () => {
    // A real non-dry-run response carries a populated lastRun; the null branch
    // alone would leave the validator's populated arm unexercised.
    const populated = makePayload(false);
    populated.cleanupStatus.lastRun = {
      reason: 'scheduled',
      startedAt: '2026-12-10T11:00:00.000Z',
      finishedAt: '2026-12-10T11:00:01.000Z',
      durationMs: 1000,
      totalRemoved: 1,
      totalReclaimedBytes: 1024,
      totalErrors: 0,
    };
    const out: string[] = [];
    const code = await runDaemonCleanupCommand(
      { json: true },
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170)] }),
        fetchImpl: vi.fn(
          async () => new Response(JSON.stringify(populated), { status: 200 }),
        ) as unknown as typeof fetch,
        env: {},
        stdout: (line) => out.push(line),
        stderr: () => {},
      },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n')).cleanupStatus.lastRun.reason).toBe(
      'scheduled',
    );

    for (const mutate of [
      (lastRun: Record<string, unknown>) => {
        lastRun['reason'] = 'bogus';
      },
      (lastRun: Record<string, unknown>) => {
        lastRun['durationMs'] = -1;
      },
      (lastRun: Record<string, unknown>) => {
        lastRun['startedAt'] = 42;
      },
      (lastRun: Record<string, unknown>) => {
        lastRun['totalErrors'] = '0';
      },
      (lastRun: Record<string, unknown>) => {
        delete lastRun['finishedAt'];
      },
    ]) {
      const wire = JSON.parse(JSON.stringify(populated)) as {
        cleanupStatus: { lastRun: Record<string, unknown> };
      };
      mutate(wire.cleanupStatus.lastRun);
      const err: string[] = [];
      const badCode = await runDaemonCleanupCommand(
        {},
        {
          readDiscoveries: () => ({ entries: [makeEntry(4170)] }),
          fetchImpl: vi.fn(
            async () => new Response(JSON.stringify(wire), { status: 200 }),
          ) as unknown as typeof fetch,
          env: {},
          stdout: () => {},
          stderr: (line) => err.push(line),
        },
      );
      expect(badCode).toBe(1);
      expect(err.join('\n')).toContain('unexpected response payload');
    }
  });

  it('fails a pass whose every category was skipped even with zero errors', async () => {
    // A lock-contended updates sweep skips without raising an error, so
    // totalErrors alone would print "completed … 0 error(s)" and exit 0 while
    // nothing was reclaimed.
    const payload = makePayload(false);
    payload.cleanup.categories = [
      {
        category: 'updates',
        removed: 0,
        reclaimedBytes: 0,
        errors: 0,
        skipped: true,
        skipReason: 'managed_updates_lock_contended',
      },
    ];
    payload.cleanup.totalRemoved = 0;
    payload.cleanup.totalReclaimedBytes = 0;
    const out: string[] = [];
    const err: string[] = [];
    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170)] }),
        fetchImpl: vi.fn(
          async () => new Response(JSON.stringify(payload), { status: 200 }),
        ) as unknown as typeof fetch,
        env: {},
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    );
    expect(code).toBe(1);
    expect(out.join('\n')).toContain(
      'Daemon cleanup incomplete (every category was skipped):',
    );
    expect(out.join('\n')).not.toContain('Daemon cleanup completed');
  });

  it('still reports completion when only some categories were skipped', async () => {
    const payload = makePayload(false);
    payload.cleanup.categories = [
      ...payload.cleanup.categories,
      {
        category: 'tool-results',
        removed: 0,
        reclaimedBytes: 0,
        errors: 0,
        skipped: true,
        skipReason: 'enumeration_incomplete',
      },
    ];
    const out: string[] = [];
    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170)] }),
        fetchImpl: vi.fn(
          async () => new Response(JSON.stringify(payload), { status: 200 }),
        ) as unknown as typeof fetch,
        env: {},
        stdout: (line) => out.push(line),
        stderr: () => {},
      },
    );
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('Daemon cleanup completed in 42ms:');
  });

  it('reports a body-read failure as a failed request, not a protocol mismatch', async () => {
    // The client's own timeout abort lands here. Collapsing it to an empty
    // body would blame the daemon's version for a truncated transfer.
    const err: string[] = [];
    const code = await runDaemonCleanupCommand(
      {},
      {
        readDiscoveries: () => ({ entries: [makeEntry(4170)] }),
        fetchImpl: vi.fn(async () => ({
          ok: true,
          status: 200,
          text: async () => {
            throw new Error('terminated');
          },
        })) as unknown as typeof fetch,
        env: {},
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('failed: terminated');
    expect(err.join('\n')).not.toContain('unexpected response payload');
  });

  it('maps CLI options and sets process.exitCode through the yargs layer', async () => {
    const runtimeDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'qwen-cleanup-cmd-'),
    );
    const previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    const previousExitCode = process.exitCode;
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    process.exitCode = 0;

    const payload = makePayload(true);
    payload.cleanup.totalErrors = 2;
    payload.cleanup.categories[0]!.errors = 2;

    let requestBody: unknown;
    const server = http.createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        raw += chunk;
      });
      req.on('end', () => {
        requestBody = JSON.parse(raw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const discoveryDir = path.join(runtimeDir, 'daemon');
    fs.mkdirSync(discoveryDir, { recursive: true });
    fs.writeFileSync(
      path.join(discoveryDir, `daemon-${port}.json`),
      JSON.stringify({
        ...makeEntry(port).record,
        port,
        url: `http://127.0.0.1:${port}`,
      }),
    );
    const out: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: unknown,
      callback?: () => void,
    ) => {
      out.push(String(chunk));
      callback?.();
      return true;
    }) as never);
    try {
      await yargs([
        'cleanup',
        '--dry-run',
        '--json',
        '--category',
        'updates,agent-worktrees',
        '--port',
        String(port),
      ])
        .scriptName('qwen')
        .command(
          createDaemonCleanupCommand(
            () => false,
            async () => 'running',
          ),
        )
        .strict()
        .fail((message, error) => {
          throw error ?? new Error(message);
        })
        .parseAsync();

      expect(requestBody).toEqual({
        dryRun: true,
        categories: ['updates', 'agent-worktrees'],
      });
      expect(out.join('')).toContain('"totalErrors": 2');
      expect(process.exitCode).toBe(1);
    } finally {
      writeSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (previousRuntimeDir === undefined) {
        delete process.env['QWEN_RUNTIME_DIR'];
      } else {
        process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
      }
      process.exitCode = previousExitCode;
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
