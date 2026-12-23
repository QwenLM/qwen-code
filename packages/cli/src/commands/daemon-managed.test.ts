/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DAEMON_DETAIL_AUTH_REQUIRED,
  DAEMON_DETAIL_INVALID_TOKEN,
  MANAGED_STOP_TIMEOUT_MS,
  buildManagedLocalRestartPlan,
  buildManagedLocalWorkerGatewayChildEnv,
  canonicalizeManagedDataDirForMatch,
  fetchManagedLocalOpsDetail,
  findConflictingManagedDaemon,
  formatManagedLocalOpsDetail,
  formatManagedStartSummary,
  openNoFollowRegularFile,
  resolveDaemonManagedDataDir,
  resolveManagedLocalLogFile,
  validateManagedStartOptions,
} from './daemon-managed.js';
import type { ManagedLocalOpsStatusResponse } from '@qwen-code/sdk/daemon';
import { readTailText, tailLines } from './daemon.js';
import { MANAGED_CHILD_STOP_GRACE_MS } from '@qwen-code/serve/managed-local-serve.js';
import type {
  DaemonDiscoveryEntry,
  DaemonDiscoveryRecord,
} from '@qwen-code/serve/daemon-discovery.js';

function makeManagedRecord(
  overrides: Partial<DaemonDiscoveryRecord> = {},
): DaemonDiscoveryRecord {
  const port = overrides.port ?? 4170;
  return {
    v: 1,
    pid: 2000 + port,
    port,
    hostname: '127.0.0.1',
    url: `http://127.0.0.1:${port}`,
    workspaces: [`/tmp/project-${port}`],
    startupWorkspaces: [`/tmp/project-${port}`],
    primaryWorkspace: `/tmp/project-${port}`,
    startedAt: '2026-12-18T00:00:00.000Z',
    auth: 'bearer',
    web: true,
    requireAuth: true,
    logPath: '/tmp/daemon.log',
    managedLocal: {
      enabled: true,
      dataDirectory: '/tmp/managed-local-data',
      approvalMode: 'default',
    },
    ...overrides,
  };
}

describe('daemon-managed helpers', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe('validateManagedStartOptions & dataDir resolution', () => {
    it('rejects --managed-data-dir, --managed-approval-mode, and --managed-only without --managed', () => {
      expect(
        validateManagedStartOptions({
          managed: false,
          'managed-data-dir': '/tmp/data',
          web: true,
        }),
      ).toEqual({ error: '--managed-data-dir requires --managed.' });

      expect(
        validateManagedStartOptions({
          managed: false,
          'managed-approval-mode': 'auto-edit',
          web: true,
        }),
      ).toEqual({ error: '--managed-approval-mode requires --managed.' });

      expect(
        validateManagedStartOptions({
          managed: false,
          'managed-only': true,
          web: true,
        }),
      ).toEqual({ error: '--managed-only requires --managed.' });
    });

    it('rejects duplicate managed flags, --no-web, invalid approval modes, empty tokens, and --managed-only conflicts', () => {
      expect(
        validateManagedStartOptions({
          managed: true,
          'managed-data-dir': ['/tmp/a', '/tmp/b'],
          web: true,
        }),
      ).toEqual({ error: 'pass --managed-data-dir once.' });

      expect(
        validateManagedStartOptions({
          managed: true,
          'managed-approval-mode': ['default', 'auto-edit'],
          web: true,
        }),
      ).toEqual({ error: 'pass --managed-approval-mode once.' });

      expect(
        validateManagedStartOptions({
          managed: true,
          web: false,
        }),
      ).toEqual({
        error:
          '--no-web is not supported with --managed; --managed always serves the fused WebShell.',
      });

      const yoloRes = validateManagedStartOptions({
        managed: true,
        'managed-approval-mode': 'yolo',
        web: true,
      });
      expect('error' in yoloRes && yoloRes.error).toContain(
        '--managed-approval-mode=yolo is not supported',
      );

      const bogusRes = validateManagedStartOptions({
        managed: true,
        'managed-approval-mode': 'plan',
        web: true,
      });
      expect('error' in bogusRes && bogusRes.error).toContain(
        'expected "default" or "auto-edit"',
      );

      expect(
        validateManagedStartOptions({
          managed: true,
          'managed-only': true,
          workspace: '/tmp/ws',
          web: true,
        }),
      ).toEqual({
        error: '--managed-only cannot be combined with --workspace.',
      });

      expect(
        validateManagedStartOptions({
          managed: true,
          'managed-only': true,
          'conversations-dir': '/tmp/conv',
          web: true,
        }),
      ).toEqual({
        error: '--managed-only cannot be combined with --conversations-dir.',
      });

      expect(
        validateManagedStartOptions({
          managed: true,
          'managed-data-dir': '   ',
          web: true,
        }),
      ).toEqual({ error: '--managed-data-dir must not be empty.' });

      expect(
        validateManagedStartOptions({
          managed: true,
          'managed-data-dir': `/tmp/a${path.delimiter}/tmp/b`,
          web: true,
        }),
      ).toEqual({
        error: `--managed-data-dir must not contain "${path.delimiter}".`,
      });

      expect(
        validateManagedStartOptions({
          managed: true,
          'managed-data-dir': '/tmp/bad\0dir',
          web: true,
        }),
      ).toEqual({ error: '--managed-data-dir must not contain NUL bytes.' });

      expect(
        validateManagedStartOptions({
          managed: true,
          token: '   ',
          web: true,
        }),
      ).toEqual({ error: '--token must not be empty.' });
    });

    it('expands ~/ and resolves relative --managed-data-dir to absolute paths', () => {
      const tilde = resolveDaemonManagedDataDir('~/custom-managed');
      expect(tilde.explicit).toBe(path.join(os.homedir(), 'custom-managed'));
      expect(tilde.effective).toBe(tilde.explicit);

      const relative = resolveDaemonManagedDataDir(
        'rel/data',
        {},
        '/opt/launch',
      );
      expect(relative.explicit).toBe(path.resolve('/opt/launch', 'rel/data'));

      const defaultDir = resolveDaemonManagedDataDir(undefined, {
        QWEN_HOME: '/tmp/qwen-home-test',
      });
      expect(defaultDir.explicit).toBeUndefined();
      expect(defaultDir.effective).toBe(
        path.join('/tmp/qwen-home-test', 'managed-local'),
      );
    });

    it('canonicalizes symlinked parent paths and detects conflicts on default dataDirectory', async () => {
      const root = await makeTempDir('qwen-managed-canon-');
      const linkParent = path.join(root, 'link-parent');
      await fsp.symlink(root, linkParent);

      expect(
        canonicalizeManagedDataDirForMatch(
          path.join(linkParent, 'new-missing-leaf'),
        ),
      ).toBe(path.join(fs.realpathSync(root), 'new-missing-leaf'));

      const defaultDataDir = path.join(root, 'managed-local');
      const entries: DaemonDiscoveryEntry[] = [
        {
          path: '/tmp/daemon-4181.json',
          record: makeManagedRecord({
            pid: 9991,
            port: 4181,
            managedLocal: { enabled: true },
          }),
        },
      ];
      expect(
        findConflictingManagedDaemon(entries, defaultDataDir, {
          env: { QWEN_HOME: root },
          isLive: () => true,
        })?.record.port,
      ).toBe(4181);
      expect(
        findConflictingManagedDaemon(entries, defaultDataDir, {
          env: { QWEN_HOME: root },
          isLive: () => false,
        }),
      ).toBeUndefined();
    });
  });

  describe('resolveManagedLocalLogFile & openNoFollowRegularFile', () => {
    it.skipIf(process.platform === 'win32')(
      'refuses symlinked dataDirectory, logs directory, and server/harness log files',
      async () => {
        const root = await makeTempDir('qwen-managed-log-guard-');
        const secretFile = path.join(root, 'secret.txt');
        await fsp.writeFile(secretFile, 'TOP_SECRET\n');

        // 1. Symlinked server.log
        const data1 = path.join(root, 'data1');
        const symlinkLog = path.join(data1, 'logs', 'server.log');
        await fsp.mkdir(path.join(data1, 'logs'), { recursive: true });
        await fsp.symlink(secretFile, symlinkLog);
        const res1 = resolveManagedLocalLogFile(
          makeManagedRecord({
            managedLocal: { enabled: true, dataDirectory: data1 },
          }),
          'server',
        );
        expect(res1.ok).toBe(false);
        if (!res1.ok) expect(res1.error).toContain('symlinked server log');

        const noFollowRes = await openNoFollowRegularFile(symlinkLog);
        expect(noFollowRes).toEqual({
          ok: false,
          kind: 'refused',
          error: `refusing to read symlinked log file: ${symlinkLog}`,
        });

        // 2. Symlinked logs directory
        const data2 = path.join(root, 'data2');
        const outsideLogs = path.join(root, 'outside-logs');
        await fsp.mkdir(data2, { recursive: true });
        await fsp.mkdir(outsideLogs, { recursive: true });
        await fsp.writeFile(path.join(outsideLogs, 'harness.log'), 'LEAK\n');
        await fsp.symlink(outsideLogs, path.join(data2, 'logs'));
        const res2 = resolveManagedLocalLogFile(
          makeManagedRecord({
            managedLocal: { enabled: true, dataDirectory: data2 },
          }),
          'harness',
        );
        expect(res2.ok).toBe(false);
        if (!res2.ok) expect(res2.error).toContain('logs directory');

        // 3. Symlinked dataDirectory
        const realData3 = path.join(root, 'real-data3');
        const linkData3 = path.join(root, 'link-data3');
        await fsp.mkdir(path.join(realData3, 'logs'), { recursive: true });
        await fsp.symlink(realData3, linkData3);
        const res3 = resolveManagedLocalLogFile(
          makeManagedRecord({
            managedLocal: { enabled: true, dataDirectory: linkData3 },
          }),
          'server',
        );
        expect(res3.ok).toBe(false);
        if (!res3.ok) expect(res3.error).toContain('data directory');

        // 4. Non-regular log path (directory named server.log)
        const data4 = path.join(root, 'data4');
        const dirLog = path.join(data4, 'logs', 'server.log');
        await fsp.mkdir(dirLog, { recursive: true });
        const res4 = resolveManagedLocalLogFile(
          makeManagedRecord({
            managedLocal: { enabled: true, dataDirectory: data4 },
          }),
          'server',
        );
        expect(res4.ok).toBe(false);
        if (!res4.ok) expect(res4.error).toContain('non-regular server log');
        const dirOpen = await openNoFollowRegularFile(dirLog);
        expect(dirOpen.ok).toBe(false);
        if (!dirOpen.ok) expect(dirOpen.kind).toBe('refused');
      },
    );

    it('returns missing when log file does not yet exist under a valid logs directory', async () => {
      const root = await makeTempDir('qwen-managed-log-missing-');
      const dataDir = path.join(root, 'data');
      await fsp.mkdir(path.join(dataDir, 'logs'), { recursive: true });
      const resolved = resolveManagedLocalLogFile(
        makeManagedRecord({
          managedLocal: { enabled: true, dataDirectory: dataDir },
        }),
        'server',
      );
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(await openNoFollowRegularFile(resolved.file)).toEqual({
          ok: false,
          kind: 'missing',
        });
      }
    });
  });

  describe('formatManagedStartSummary & buildManagedLocalRestartPlan', () => {
    it('formats dual-path and managed-only summaries with --source server|harness hint', () => {
      const dualSummary = formatManagedStartSummary(
        makeManagedRecord({
          port: 4170,
          managedLocal: {
            enabled: true,
            dataDirectory: '/srv/managed',
            approvalMode: 'auto-edit',
          },
        }),
        '/tmp/daemon.log',
      );
      expect(dualSummary).toContain(
        'mode managed-local, approval=auto-edit, data=/srv/managed',
      );
      expect(dualSummary).toContain(
        'qwen daemon logs --port 4170 --source server|harness',
      );
      expect(dualSummary).toContain('workspace /tmp/project-4170');

      const onlySummary = formatManagedStartSummary(
        makeManagedRecord({
          port: 4171,
          managedLocal: {
            enabled: true,
            dataDirectory: '/srv/managed-only',
            managedOnly: true,
          },
        }),
        '/tmp/daemon.log',
      );
      expect(onlySummary).toContain('managed-local (managed-only)');
      expect(onlySummary).not.toContain('workspace /tmp/project-4171');
    });

    it('replays loopback managed-local settings, strips empty env token, and enforces override/auth rules', () => {
      const dual = buildManagedLocalRestartPlan(
        makeManagedRecord({
          port: 4180,
          conversationsDir: '/srv/conv',
          startupWorkspaces: ['/repo/a', '/repo/b'],
          managedLocal: {
            enabled: true,
            dataDirectory: '/srv/data',
            approvalMode: 'auto-edit',
          },
        }),
        {},
        '/opt/qwen',
        [],
        { QWEN_SERVER_TOKEN: '   ' },
      );
      expect(dual.error).toBeUndefined();
      expect(dual.env?.['QWEN_SERVER_TOKEN']).toBeUndefined();
      expect(dual.startArgs).toEqual([
        'daemon',
        'start',
        '--managed',
        '--port',
        '4180',
        '--hostname',
        '127.0.0.1',
        '--wait',
        '--managed-data-dir',
        '/srv/data',
        '--managed-approval-mode',
        'auto-edit',
        '--conversations-dir',
        '/srv/conv',
        '--workspace',
        '/repo/a',
        '--workspace',
        '/repo/b',
      ]);
      expect(dual.notices?.join('\n')).toContain('SQL writer lease');

      expect(
        buildManagedLocalRestartPlan(
          makeManagedRecord({ hostname: '0.0.0.0' }),
          {},
          '/opt/qwen',
          [],
          {},
        ).error,
      ).toContain('non-loopback managed-local daemon requires');

      expect(
        buildManagedLocalRestartPlan(
          makeManagedRecord(),
          { web: false },
          '/opt/qwen',
          [],
          {},
        ).error,
      ).toContain('--no-web is not supported');

      expect(
        buildManagedLocalRestartPlan(
          makeManagedRecord(),
          { requireAuth: false },
          '/opt/qwen',
          [],
          {},
        ).error,
      ).toContain('--no-require-auth is not supported');

      expect(
        buildManagedLocalRestartPlan(
          makeManagedRecord(),
          { token: '  ' },
          '/opt/qwen',
          [],
          {},
        ).error,
      ).toBe('--token must not be empty.');
    });

    it('keeps MANAGED_STOP_TIMEOUT_MS above the worst-case sequential two-child stopChild grace budget', () => {
      // Shutdown sequentially stops Hosted Harness then Java, each up to MANAGED_CHILD_STOP_GRACE_MS.
      expect(MANAGED_STOP_TIMEOUT_MS).toBeGreaterThanOrEqual(
        2 * MANAGED_CHILD_STOP_GRACE_MS + 5_000,
      );
    });

    it('replays a hostile-but-legal recorded data directory as one unmodified argv element', () => {
      const hostile = "/tmp/a b/$(echo pwn)/x'y";
      const plan = buildManagedLocalRestartPlan(
        makeManagedRecord({
          managedLocal: { enabled: true, dataDirectory: hostile },
        }),
        {},
        '/opt/qwen',
        [],
        {},
      );
      expect(plan.error).toBeUndefined();
      const args = plan.startArgs!;
      const flagAt = args.indexOf('--managed-data-dir');
      expect(flagAt).toBeGreaterThan(-1);
      expect(args[flagAt + 1]).toBe(hostile);
      expect(args.filter((arg) => arg === hostile)).toHaveLength(1);
      expect(plan.notices?.join('\n')).toContain('--allow-origin');
      expect(plan.notices?.join('\n')).toContain('--channel');
    });
  });

  describe('readTailText', () => {
    let dir: string | undefined;

    afterEach(async () => {
      if (dir) await fsp.rm(dir, { recursive: true, force: true });
      dir = undefined;
    });

    const openCounting = async (file: string) => {
      const opened = await openNoFollowRegularFile(file);
      if (!opened.ok) throw new Error('expected a regular log file');
      const counter = { bytesRead: 0 };
      const handle = {
        read: async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          counter.bytesRead += length;
          return opened.handle.read(buffer, offset, length, position);
        },
      } as unknown as fsp.FileHandle;
      return { opened, handle, counter };
    };

    it('reads only a bounded tail of a multi-chunk log, not the whole file', async () => {
      dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-tail-'));
      const file = path.join(dir, 'server.log');
      const lines = Array.from({ length: 12_000 }, (_, i) => `line-${i}`);
      const body =
        `${'x'.repeat(200)}\n`.repeat(6_000) +
        `${lines.join('\n')}\n尾部-end\n`;
      await fsp.writeFile(file, body);
      const size = (await fsp.stat(file)).size;
      expect(size).toBeGreaterThan(1024 * 1024);

      const { opened, handle, counter } = await openCounting(file);
      try {
        const text = await readTailText(handle, size, 50);
        expect(tailLines(text, 50)).toEqual([...lines.slice(-49), '尾部-end']);
        expect(counter.bytesRead).toBeLessThanOrEqual(2 * 64 * 1024);
        // `-n 0` keeps tailLines' whole-input contract rather than silently
        // narrowing to the last chunk.
        expect(await readTailText(handle, size, 0)).toBe(body);
      } finally {
        await opened.handle.close();
      }
    });

    it('decodes a multi-byte character that straddles a chunk boundary', async () => {
      dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-tail-'));
      const file = path.join(dir, 'harness.log');
      const short = Array.from({ length: 48 }, (_, i) => `head-${i}`);
      // 30k three-byte characters span >64 KiB, so the first chunk boundary
      // necessarily lands inside this line.
      const wide = '✅'.repeat(30_000);
      const body =
        `${'x'.repeat(200)}\n`.repeat(6_000) +
        `${short.join('\n')}\n${wide}\nlast-line\n`;
      await fsp.writeFile(file, body);
      const size = (await fsp.stat(file)).size;

      const { opened, handle } = await openCounting(file);
      try {
        const text = await readTailText(handle, size, 50);
        expect(tailLines(text, 50)).toEqual([...short, wide, 'last-line']);
      } finally {
        await opened.handle.close();
      }
    });
  });

  describe('fetchManagedLocalOpsDetail & formatManagedLocalOpsDetail', () => {
    function makeOpsPayload(
      overrides: Partial<ManagedLocalOpsStatusResponse> = {},
    ): ManagedLocalOpsStatusResponse {
      return {
        schemaVersion: 1,
        generatedAt: '2026-12-20T00:00:00.000Z',
        overallStatus: 'ok',
        dataDirectory: '/tmp/managed-local-data',
        runtime: { totalManagedRssBytes: 768 * 1024 * 1024 },
        controlPlane: {
          sessions: { active: 3, harnessPlaced: 2 },
          turns: { active: 2, actionParked: 1, recoveryBlocked: 1 },
          pendingActions: 1,
          recoveryBlockedHeads: 2,
          claimBacklog: { count: 2, oldestAgeMs: 25_000 },
          jvm: {
            uptimeMs: 120_000,
            heapUsedBytes: 128 * 1024 * 1024,
            heapCommittedBytes: 256 * 1024 * 1024,
            heapMaxBytes: 1024 * 1024 * 1024,
            nonHeapUsedBytes: 48 * 1024 * 1024,
            liveThreads: 40,
            gcCount: 5,
            gcTimeMs: 30,
          },
          dataSource: {
            active: 18,
            idle: 2,
            maxActive: 20,
            waitThreads: 2,
            connectErrors: 1,
          },
        },
        java: {
          status: 'up',
          ready: true,
          httpStatus: 200,
          pid: 1001,
          pidAlive: true,
          actuatorStatus: 'UP',
          components: { readinessState: 'UP', db: 'UP' },
          checkedAt: '2026-12-20T00:00:00.000Z',
          latencyMs: 4,
        },
        harness: {
          status: 'ok',
          pid: 1002,
          pidAlive: true,
          instanceId: 'local-1',
          state: 'ACCEPTING',
          pollStatus: 'ok',
          startedAt: '2026-12-20T00:00:00.000Z',
          lastPollAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-20T00:00:00.000Z',
          stale: false,
        },
        storage: {
          status: 'ok',
          dataDirectoryBytes: 4096,
          dataDirectoryBytesTruncated: false,
          databaseBytes: 2048,
          logsBytes: 1024,
          diskFreeBytes: 100_000,
          diskTotalBytes: 200_000,
          diskUsedPercent: 50,
        },
        workers: {
          status: 'ok',
          total: 2,
          alive: 1,
          ready: 1,
          retiring: 0,
          retired: 0,
          stale: 1,
          truncated: false,
          itemsTruncated: false,
          items: [],
        },
        takeover: {
          startedAt: '2026-12-20T00:00:00.000Z',
          uptimeMs: 20_000,
          writerLeaseDurationMs: 60_000,
          leaseTakeoverRemainingMs: 40_000,
          leaseTakeoverActive: true,
          phase: 'settling',
          adoptableWorkers: 1,
        },
        logs: { sources: [] },
        ...overrides,
      };
    }

    it('sends bearer token when identity is verified and parses valid v1 status', async () => {
      const seen: Array<{ url: string; auth: string | null }> = [];
      const payload = makeOpsPayload();
      const result = await fetchManagedLocalOpsDetail(
        makeManagedRecord(),
        true,
        'secret-tok',
        1_500,
        async (input, init) => {
          seen.push({
            url: String(input),
            auth: new Headers(init?.headers).get('authorization'),
          });
          return new Response(JSON.stringify(payload), { status: 200 });
        },
      );
      expect(seen).toEqual([
        {
          url: 'http://127.0.0.1:4170/managed/local/ops/status',
          auth: 'Bearer secret-tok',
        },
      ]);
      expect(result).toEqual(payload);
    });

    it('refuses to send bearer token when listener identity is unverified', async () => {
      let called = false;
      const result = await fetchManagedLocalOpsDetail(
        makeManagedRecord(),
        false,
        'secret-tok',
        1_500,
        async () => {
          called = true;
          return new Response('', { status: 200 });
        },
      );
      expect(called).toBe(false);
      expect(result).toBe(
        'listener identity unverified; not sending QWEN_SERVER_TOKEN',
      );
    });

    it('rejects a malformed bearer token before fetching without echoing it', async () => {
      const token = 'leaky-token-HEAD-f9e2\nleaky-SECRET-TAIL-4c71';
      let called = false;
      const result = await fetchManagedLocalOpsDetail(
        makeManagedRecord(),
        true,
        token,
        1_500,
        async () => {
          called = true;
          return new Response('{}', { status: 200 });
        },
      );
      expect(called).toBe(false);
      expect(result).toBe(DAEMON_DETAIL_INVALID_TOKEN);
      expect(String(result)).not.toContain('leaky-token-HEAD-f9e2');
      expect(String(result)).not.toContain('leaky-SECRET-TAIL-4c71');
    });

    it('rejects malformed numeric fields used by the summary', async () => {
      const base = makeOpsPayload();
      const malformed: Array<Record<string, unknown>> = [
        {
          ...base,
          controlPlane: {
            sessions: { active: '3\nforged', harnessPlaced: 1 },
          },
        },
        {
          ...base,
          controlPlane: {
            turns: { active: 1, actionParked: {}, recoveryBlocked: 0 },
          },
        },
        {
          ...base,
          controlPlane: { workloadUnavailable: 'yes' },
        },
        {
          ...base,
          controlPlane: { pendingActions: '1' },
        },
        {
          ...base,
          controlPlane: { recoveryBlockedHeads: {} },
        },
        {
          ...base,
          controlPlane: {
            claimBacklog: { count: 1, oldestAgeMs: '25' },
          },
        },
        {
          ...base,
          controlPlane: {
            jvm: { heapUsedBytes: '1', heapMaxBytes: 2 },
          },
        },
        {
          ...base,
          controlPlane: {
            jvm: { heapUsedBytes: 1, heapMaxBytes: '2' },
          },
        },
        {
          ...base,
          controlPlane: {
            dataSource: {
              active: 1,
              maxActive: 2,
              waitThreads: 0,
              connectErrors: '1',
            },
          },
        },
        {
          ...base,
          runtime: { totalManagedRssBytes: '768' },
        },
        {
          ...base,
          workers: { ...base.workers, total: '2' },
        },
        {
          ...base,
          takeover: { ...base.takeover, leaseTakeoverRemainingMs: '40' },
        },
      ];
      for (const payload of malformed) {
        await expect(
          fetchManagedLocalOpsDetail(
            makeManagedRecord(),
            true,
            'tok',
            1_500,
            async () => new Response(JSON.stringify(payload), { status: 200 }),
          ),
        ).resolves.toBe('invalid managed ops status response');
      }
    });

    it('returns undefined on 404, auth-required on 401/403, and rejects oversized or malformed bodies', async () => {
      expect(
        await fetchManagedLocalOpsDetail(
          makeManagedRecord(),
          true,
          'tok',
          1_500,
          async () => new Response('not found', { status: 404 }),
        ),
      ).toBeUndefined();

      expect(
        await fetchManagedLocalOpsDetail(
          makeManagedRecord(),
          true,
          undefined,
          1_500,
          async () => new Response('unauthorized', { status: 401 }),
        ),
      ).toBe(DAEMON_DETAIL_AUTH_REQUIRED);

      expect(
        await fetchManagedLocalOpsDetail(
          makeManagedRecord(),
          true,
          'tok',
          1_500,
          async () =>
            new Response(JSON.stringify({ schemaVersion: 2 }), { status: 200 }),
        ),
      ).toBe('invalid managed ops status response');

      expect(
        await fetchManagedLocalOpsDetail(
          makeManagedRecord(),
          true,
          'tok',
          1_500,
          async () => new Response('x'.repeat(130 * 1024), { status: 200 }),
        ),
      ).toContain('exceeded 128 KiB limit');
    });

    it('formats concise control-plane, JVM, pool, RSS, worker, takeover, and error summaries', () => {
      const record = makeManagedRecord({ port: 4170 });
      const line = formatManagedLocalOpsDetail(
        record,
        makeOpsPayload({ overallStatus: 'degraded' }),
        (v) => v,
      );
      expect(line).toBe(
        'qwen daemon: port 4170: managed=degraded java=up(UP) harness=ok(ACCEPTING) ' +
          'sessions=3(2placed) turns=2(parked=1,blocked=1) pendingActions=1 ' +
          'blockedHeads=2 claimQueue=2(25s) jvm=128MiB/1.0GiB ' +
          'pool=18/20(wait=2,err=1) rss=768MiB workers=1/2(stale=1) takeover=40s',
      );

      const workloadFailed = formatManagedLocalOpsDetail(
        record,
        makeOpsPayload({
          overallStatus: 'degraded',
          controlPlane: {
            workloadUnavailable: true,
            jvm: {
              uptimeMs: 1_000,
              heapUsedBytes: 64 * 1024 * 1024,
              heapCommittedBytes: 128 * 1024 * 1024,
              heapMaxBytes: null,
              nonHeapUsedBytes: 32 * 1024 * 1024,
              liveThreads: 20,
              gcCount: 1,
              gcTimeMs: 5,
            },
          },
          workers: {
            status: 'ok',
            total: 0,
            alive: 0,
            ready: 0,
            retiring: 0,
            retired: 0,
            stale: 0,
            truncated: false,
            itemsTruncated: false,
            items: [],
          },
          takeover: {
            startedAt: '2026-12-20T00:00:00.000Z',
            uptimeMs: 70_000,
            writerLeaseDurationMs: 60_000,
            leaseTakeoverRemainingMs: 0,
            leaseTakeoverActive: false,
            phase: 'steady',
            adoptableWorkers: 0,
          },
        }),
        (v) => v,
      );
      expect(workloadFailed).toContain('workload=unavailable');
      expect(workloadFailed).toContain('jvm=64.0MiB/unbounded');
      expect(workloadFailed).not.toContain('workers=');
      expect(workloadFailed).not.toContain('takeover=');

      expect(
        formatManagedLocalOpsDetail(record, DAEMON_DETAIL_AUTH_REQUIRED, (v) =>
          v.replace(/\n/g, ' '),
        ),
      ).toBe(
        `qwen daemon: port 4170: managed detail unavailable: ${DAEMON_DETAIL_AUTH_REQUIRED}`,
      );
    });

    it('supports opt-in worker-gateway child env forwarding and ops detail formatting while defaulting to off', async () => {
      expect(buildManagedLocalWorkerGatewayChildEnv({}, {})).toEqual({});
      expect(
        buildManagedLocalWorkerGatewayChildEnv(
          { workerGateway: false },
          { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true' },
        ),
      ).toEqual({ QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false' });
      expect(
        buildManagedLocalWorkerGatewayChildEnv({
          workerGatewayUrl: 'https://gw.example.com/',
        }),
      ).toEqual({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.com',
      });
      expect(
        buildManagedLocalWorkerGatewayChildEnv({ workerGateway: true }),
      ).toEqual({
        QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
      });
      expect(() =>
        buildManagedLocalWorkerGatewayChildEnv({
          workerGatewayUrl: 'ftp://gw.example.com',
        }),
      ).toThrow(/must use http:\/\/ or https:\/\//);

      expect(
        buildManagedLocalWorkerGatewayChildEnv(
          {},
          {
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false',
            QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'ftp://ignored.invalid',
          },
        ),
      ).toEqual({ QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false' });

      const record = makeManagedRecord();
      const restartWithValidGw = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.com///',
        },
      );
      expect('error' in restartWithValidGw).toBe(false);
      if (!('error' in restartWithValidGw)) {
        expect(
          restartWithValidGw.env?.['QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL'],
        ).toBe('https://gw.example.com');
      }

      const restartWithBadGw = buildManagedLocalRestartPlan(
        record,
        {},
        process.execPath,
        ['cli.js'],
        {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'ftp://bad.example.com',
        },
      );
      expect('error' in restartWithBadGw).toBe(true);

      const fetchedWithGw = await fetchManagedLocalOpsDetail(
        record,
        true,
        'tok',
        1_500,
        async () =>
          new Response(
            JSON.stringify({
              ...makeOpsPayload(),
              workerGateway: {
                enabled: true,
                mode: 'external',
                healthy: true,
                publicUrl: 'http://127.0.0.1:8780',
              },
            }),
            { status: 200 },
          ),
      );
      expect(typeof fetchedWithGw).toBe('object');
      const withGateway = formatManagedLocalOpsDetail(
        record,
        fetchedWithGw as ManagedLocalOpsStatusResponse,
        (v) => v,
      );
      expect(withGateway).toContain(
        'workerGateway=healthy(http://127.0.0.1:8780)',
      );

      const fetchedBadGw = await fetchManagedLocalOpsDetail(
        record,
        true,
        'tok',
        1_500,
        async () =>
          new Response(
            JSON.stringify({
              ...makeOpsPayload(),
              workerGateway: {
                enabled: true,
                mode: 'bogus',
                healthy: true,
              },
            }),
            { status: 200 },
          ),
      );
      expect(fetchedBadGw).toBe('invalid managed ops status response');
    });
  });
});
