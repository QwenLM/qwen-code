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
  MANAGED_STOP_TIMEOUT_MS,
  buildManagedLocalRestartPlan,
  canonicalizeManagedDataDirForMatch,
  findConflictingManagedDaemon,
  formatManagedStartSummary,
  openNoFollowRegularFile,
  resolveDaemonManagedDataDir,
  resolveManagedLocalLogFile,
  validateManagedStartOptions,
} from './daemon-managed.js';
import { readTailText, tailLines } from './daemon.js';
import { MANAGED_CHILD_STOP_GRACE_MS } from '../serve/managed-local-serve.js';
import type {
  DaemonDiscoveryEntry,
  DaemonDiscoveryRecord,
} from '../serve/daemon-discovery.js';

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
          'managed-only': true,
          'scratch-root': '/tmp/scratch',
          web: true,
        }),
      ).toEqual({
        error: '--managed-only cannot be combined with --scratch-root.',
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
          scratchRoot: '/srv/scratch',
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
        '--scratch-root',
        '/srv/scratch',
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
});
