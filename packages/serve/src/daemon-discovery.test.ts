/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDaemonDiscoveryManagedLocal,
  createDaemonDiscoveryTracker,
  daemonDiscoveryFilePath,
  daemonDiscoveryUrl,
  daemonTokenFilePath,
  isProcessAlive,
  isValidManagedLocalDatabaseTarget,
  readDaemonDiscoveries,
  readDaemonDiscovery,
  readDaemonToken,
  removeDaemonDiscovery,
  removeDaemonToken,
  removeStaleDaemonTokens,
  resolveDaemonDiscoveryDir,
  updateDaemonDiscoveryWorkspaces,
  writeDaemonDiscovery,
  writeDaemonToken,
  type DaemonDiscoveryRecord,
} from './daemon-discovery.js';
import { validateAndFormatMySqlJdbcUrl } from './managed-local-database.js';

vi.mock('node:fs', { spy: true });

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-daemon-discovery-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function record(overrides: Partial<DaemonDiscoveryRecord> = {}) {
  return {
    v: 1,
    pid: process.pid,
    port: 4170,
    hostname: '127.0.0.1',
    url: 'http://127.0.0.1:4170',
    workspaces: ['/tmp/project'],
    primaryWorkspace: '/tmp/project',
    startedAt: '2026-10-19T00:00:00.000Z',
    auth: 'none',
    logPath: '/tmp/daemon.log',
    ...overrides,
  } satisfies DaemonDiscoveryRecord;
}

describe('daemon discovery records', () => {
  it('round-trips a record through the discovery directory', () => {
    const written = writeDaemonDiscovery(record(), dir);
    expect(written).toBe(daemonDiscoveryFilePath(4170, dir));

    const { entries, invalid } = readDaemonDiscoveries(dir);
    expect(invalid).toEqual([]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.record).toEqual(record());
  });

  it('ignores a prior discovery record whose port does not match its filename', () => {
    const written = writeDaemonDiscovery(record(), dir);
    fs.renameSync(written, daemonDiscoveryFilePath(4171, dir));
    expect(readDaemonDiscovery(4171, dir)).toBeUndefined();
  });

  it('writes the record with private permissions on POSIX', () => {
    if (process.platform === 'win32') return;
    const written = writeDaemonDiscovery(record(), dir);
    expect(fs.statSync(written).mode & 0o777).toBe(0o600);
  });

  it('round-trips a pid-scoped token sidecar with private permissions', () => {
    const written = writeDaemonToken(4170, process.pid, 'secret', dir);
    expect(written).toBe(daemonTokenFilePath(4170, process.pid, dir));
    if (process.platform !== 'win32') {
      expect(fs.statSync(written).mode & 0o777).toBe(0o600);
    }
    expect(readDaemonToken(4170, process.pid, dir)).toBe('secret');
    expect(removeDaemonToken(4170, process.pid, dir)).toBe(true);
    expect(readDaemonToken(4170, process.pid, dir)).toBeUndefined();
  });

  it('removes token sidecars for other instances on the same port', () => {
    writeDaemonToken(4170, 111, 'old', dir);
    writeDaemonToken(4170, 222, 'current', dir);
    writeDaemonToken(4171, 333, 'other-port', dir);

    expect(removeStaleDaemonTokens(4170, 222, dir)).toEqual([
      'daemon-4170-111.token',
    ]);
    expect(fs.existsSync(daemonTokenFilePath(4170, 111, dir))).toBe(false);
    expect(fs.existsSync(daemonTokenFilePath(4170, 222, dir))).toBe(true);
    expect(fs.existsSync(daemonTokenFilePath(4171, 333, dir))).toBe(true);
  });

  it('skips malformed records without failing the whole listing', () => {
    writeDaemonDiscovery(record(), dir);
    fs.writeFileSync(path.join(dir, 'daemon-4171.json'), '{not json');
    fs.writeFileSync(
      path.join(dir, 'daemon-4172.json'),
      JSON.stringify({ ...record(), pid: 'nope' }),
    );

    const { entries, invalid } = readDaemonDiscoveries(dir);
    expect(entries.map((entry) => entry.record.port)).toEqual([4170]);
    expect(invalid.map((item) => path.basename(item.path))).toEqual([
      'daemon-4171.json',
      'daemon-4172.json',
    ]);
  });

  it('validates the restart fields while keeping them optional', () => {
    const restartable = record({
      startupWorkspaces: ['/tmp/project'],
      conversationsDir: path.join(dir, 'Conversations'),
      web: false,
      requireAuth: true,
    });
    writeDaemonDiscovery(restartable, dir);
    fs.writeFileSync(
      path.join(dir, 'daemon-4171.json'),
      JSON.stringify({ ...record(), port: 4171, startupWorkspaces: [''] }),
    );
    fs.writeFileSync(
      path.join(dir, 'daemon-4172.json'),
      JSON.stringify({ ...record(), port: 4172, web: 'yes' }),
    );
    fs.writeFileSync(
      path.join(dir, 'daemon-4173.json'),
      JSON.stringify({ ...record(), port: 4173, requireAuth: 1 }),
    );

    const { entries, invalid } = readDaemonDiscoveries(dir);
    expect(entries.map((entry) => entry.record)).toEqual([restartable]);
    expect(invalid.map((item) => path.basename(item.path))).toEqual([
      'daemon-4171.json',
      'daemon-4172.json',
      'daemon-4173.json',
    ]);
  });

  it.each(['', '.', 'relative/root', '~/Conversations', '/root\0suffix', 42])(
    'rejects an invalid Conversations root in a discovery record: %j',
    (conversationsDir) => {
      fs.writeFileSync(
        path.join(dir, 'daemon-4170.json'),
        JSON.stringify({ ...record(), conversationsDir }),
      );
      const { entries, invalid } = readDaemonDiscoveries(dir);
      expect(entries).toEqual([]);
      expect(invalid).toEqual([
        {
          path: path.join(dir, 'daemon-4170.json'),
          reason: 'invalid record',
        },
      ]);
    },
  );

  it('rejects malformed Managed-only replay lists', () => {
    for (const managedOnlyWorkspaces of [
      'bad',
      ['relative'],
      ['/a\0b'],
      [42],
    ]) {
      fs.writeFileSync(
        path.join(dir, 'daemon-4170.json'),
        JSON.stringify({ ...record(), managedOnlyWorkspaces }),
      );
      const { entries, invalid } = readDaemonDiscoveries(dir);
      expect(entries).toEqual([]);
      expect(invalid[0]?.reason).toBe('invalid record');
    }
  });

  it('removes a record only for the expected process', () => {
    const written = writeDaemonDiscovery(record(), dir);
    expect(
      removeDaemonDiscovery(4170, { dir, expectedPid: process.pid + 1 }),
    ).toBe(false);
    expect(fs.existsSync(written)).toBe(true);

    expect(removeDaemonDiscovery(4170, { dir, expectedPid: process.pid })).toBe(
      true,
    );
    expect(fs.existsSync(written)).toBe(false);
  });

  it.each([
    { pidNamespace: 'pid:[2]' },
    { serviceStartedAt: '2026-10-19T00:01:00.000Z' },
  ])('keeps a replaced record that still uses the same PID: %j', (changes) => {
    const previous = record({ pidNamespace: 'pid:[1]' });
    const file = writeDaemonDiscovery(previous, dir);
    const replacement = { ...previous, ...changes };
    writeDaemonDiscovery(replacement, dir);

    expect(
      removeDaemonDiscovery(previous.port, { dir, expectedRecord: previous }),
    ).toBe(false);
    expect(readDaemonDiscovery(replacement.port, dir)?.record).toEqual(
      replacement,
    );
    expect(fs.existsSync(file)).toBe(true);
  });

  it('resolves QWEN_RUNTIME_DIR before the global directory', () => {
    expect(resolveDaemonDiscoveryDir({ QWEN_RUNTIME_DIR: dir })).toBe(
      path.join(dir, 'daemon'),
    );
  });

  it('self-heals startupWorkspaces after a failed removal write, even when the path is re-added dynamically', () => {
    const initial = record({
      workspaces: ['/tmp/primary', '/tmp/startup-b'],
      startupWorkspaces: ['/tmp/primary', '/tmp/startup-b'],
      primaryWorkspace: '/tmp/primary',
    });
    const errors: unknown[] = [];
    const tracker = createDaemonDiscoveryTracker({
      getPort: () => 4170,
      dir,
      onSyncError: (error) => errors.push(error),
    });
    tracker.publish(initial);

    // The removal's own write fails for real: occupying the record path with a
    // directory makes renameSync fail, so the record keeps the old lists.
    const recordPath = daemonDiscoveryFilePath(4170, dir);
    fs.rmSync(recordPath, { force: true });
    fs.mkdirSync(recordPath);
    expect(tracker.syncWorkspaces(['/tmp/primary'], '/tmp/startup-b')).toBe(
      false,
    );
    expect(errors).toHaveLength(1);

    // A later, successful sync passes no removedWorkspace, and the removed
    // path is back in membership as a dynamic runtime. It must still stay out
    // of startupWorkspaces, or every restart replays it.
    fs.rmSync(recordPath, { recursive: true, force: true });
    expect(
      tracker.syncWorkspaces(['/tmp/primary', '/tmp/startup-b'], undefined),
    ).toBe(true);
    const healed = readDaemonDiscoveries(dir).entries[0]?.record;
    expect(healed?.workspaces).toEqual(['/tmp/primary', '/tmp/startup-b']);
    expect(healed?.startupWorkspaces).toEqual(['/tmp/primary']);
  });

  it('self-heals startupWorkspaces after a failed removal write when the path stays absent', () => {
    const initial = record({
      workspaces: ['/tmp/primary', '/tmp/startup-b'],
      startupWorkspaces: ['/tmp/primary', '/tmp/startup-b'],
      primaryWorkspace: '/tmp/primary',
    });
    writeDaemonDiscovery(initial, dir);

    // The removal's own write fails for real: occupying the record path with a
    // directory makes renameSync fail, so the record keeps the old lists.
    const blockedDir = path.join(dir, 'blocked');
    fs.mkdirSync(blockedDir, { recursive: true });
    fs.mkdirSync(path.join(blockedDir, `daemon-${initial.port}.json`));
    const errors: unknown[] = [];
    const failed = updateDaemonDiscoveryWorkspaces(initial, ['/tmp/primary'], {
      removedWorkspace: '/tmp/startup-b',
      dir: blockedDir,
      onError: (error) => errors.push(error),
    });
    expect(errors).toHaveLength(1);
    expect(failed).toBe(initial);

    // A later, successful sync passes no removedWorkspace. The departed path
    // must still drop out of startupWorkspaces, or restart replays it.
    const healed = updateDaemonDiscoveryWorkspaces(
      failed,
      ['/tmp/primary', '/tmp/dynamic-c'],
      { dir },
    );
    expect(healed.workspaces).toEqual(['/tmp/primary', '/tmp/dynamic-c']);
    expect(healed.startupWorkspaces).toEqual(['/tmp/primary']);
  });

  it('updates workspaces on addition without pinning dynamic paths into startupWorkspaces, and drops removed startup paths from both', () => {
    const initial = record({
      workspaces: ['/tmp/primary', '/tmp/startup-b'],
      startupWorkspaces: ['/tmp/primary', '/tmp/startup-b'],
      primaryWorkspace: '/tmp/primary',
    });
    writeDaemonDiscovery(initial, dir);

    const afterAdd = updateDaemonDiscoveryWorkspaces(
      initial,
      ['/tmp/primary', '/tmp/startup-b', '/tmp/dynamic-c'],
      { dir },
    );
    expect(afterAdd.workspaces).toEqual([
      '/tmp/primary',
      '/tmp/startup-b',
      '/tmp/dynamic-c',
    ]);
    expect(afterAdd.startupWorkspaces).toEqual([
      '/tmp/primary',
      '/tmp/startup-b',
    ]);

    const afterRemove = updateDaemonDiscoveryWorkspaces(
      afterAdd,
      ['/tmp/primary', '/tmp/dynamic-c'],
      { removedWorkspace: '/tmp/startup-b', dir },
    );
    expect(afterRemove.workspaces).toEqual(['/tmp/primary', '/tmp/dynamic-c']);
    expect(afterRemove.startupWorkspaces).toEqual(['/tmp/primary']);
    expect(readDaemonDiscoveries(dir).entries[0]?.record).toMatchObject({
      workspaces: ['/tmp/primary', '/tmp/dynamic-c'],
      startupWorkspaces: ['/tmp/primary'],
    });
  });

  it('rewrites wildcard binds to loopback for probing', () => {
    expect(daemonDiscoveryUrl('http://0.0.0.0:4170')).toBe(
      'http://127.0.0.1:4170',
    );
    expect(daemonDiscoveryUrl('http://[::]:4170')).toBe(
      'http://127.0.0.1:4170',
    );
    expect(daemonDiscoveryUrl('http://127.0.0.1:4170')).toBe(
      'http://127.0.0.1:4170',
    );
  });

  it('reports liveness for the current process', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it.each([
    ['EPERM', true],
    ['EACCES', true],
    ['EINVAL', true],
    ['ESRCH', false],
  ] as const)(
    'classifies a %s liveness probe conservatively',
    (code, alive) => {
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('fixture probe error'), { code });
      });
      expect(isProcessAlive(1001)).toBe(alive);
    },
  );

  it('recognizes a Linux zombie even if signal 0 succeeds', () => {
    const platform = process.platform;
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValueOnce('1001 (fixture) Z 1');
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      expect(isProcessAlive(1001)).toBe(false);
      expect(kill).toHaveBeenCalledExactlyOnceWith(1001, 0);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('retries a transient rename failure once and still syncs the removal', () => {
    const tracker = createDaemonDiscoveryTracker({
      getPort: () => 4170,
      dir,
    });
    tracker.publish(
      record({
        workspaces: ['/tmp/primary', '/tmp/startup-b'],
        startupWorkspaces: ['/tmp/primary', '/tmp/startup-b'],
      }),
    );
    const realRename = fs.renameSync;
    const rename = vi
      .spyOn(fs, 'renameSync')
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('EIO: transient rename failure'), {
          code: 'EIO',
        });
      })
      .mockImplementation(realRename);

    expect(tracker.syncWorkspaces(['/tmp/primary'], '/tmp/startup-b')).toBe(
      true,
    );
    expect(rename).toHaveBeenCalledTimes(2);
    expect(readDaemonDiscoveries(dir).entries[0]?.record).toMatchObject({
      workspaces: ['/tmp/primary'],
      startupWorkspaces: ['/tmp/primary'],
    });
    rename.mockRestore();
  });

  it('syncs nothing and reports success when no record was published', () => {
    // Hosted-harness mode, or a tracker already shut down: there is no record
    // to rewrite, and that is not a stale-record warning.
    const tracker = createDaemonDiscoveryTracker({
      getPort: () => 4170,
      dir,
    });

    expect(tracker.syncWorkspaces(['/tmp/primary'], '/tmp/removed')).toBe(true);
    expect(fs.existsSync(daemonDiscoveryFilePath(4170, dir))).toBe(false);
    expect(readDaemonDiscoveries(dir).entries).toEqual([]);
  });

  it('preserves the persisted token sidecar on request and removes it on normal tracker removal', () => {
    const tracker = createDaemonDiscoveryTracker({
      getPort: () => 4170,
      dir,
    });
    tracker.publish(record());
    writeDaemonToken(4170, process.pid, 'secret', dir);

    tracker.remove({ preserveToken: true });
    expect(fs.existsSync(daemonDiscoveryFilePath(4170, dir))).toBe(false);
    expect(readDaemonToken(4170, process.pid, dir)).toBe('secret');

    tracker.publish(record());
    tracker.remove();
    expect(readDaemonToken(4170, process.pid, dir)).toBeUndefined();
  });

  it('round-trips managedLocal metadata and rejects secret or malformed managedLocal fields', () => {
    const withDataDir = record({
      managedLocal: {
        enabled: true,
        dataDirectory: path.join(dir, 'managed-local'),
        approvalMode: 'auto-edit',
        managedOnly: true,
      },
    });
    const withoutDataDir = record({
      port: 4171,
      managedLocal: {
        enabled: true,
        approvalMode: 'default',
        managedOnly: false,
      },
    });
    const legacyMinimal = record({
      port: 4172,
      managedLocal: { enabled: true },
    });
    const withH2 = record({
      port: 4190,
      managedLocal: {
        enabled: true,
        dataDirectory: path.join(dir, 'managed-local-h2'),
        databaseEngine: 'h2',
      },
    });
    const withMySql = record({
      port: 4191,
      managedLocal: {
        enabled: true,
        dataDirectory: path.join(dir, 'managed-local-mysql'),
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
      },
    });
    const withMySqlSrv = record({
      port: 4192,
      managedLocal: {
        enabled: true,
        databaseEngine: 'mysql',
        databaseTarget: 'mysql+srv://db.example.internal/qwen_managed_agent',
      },
    });
    const withMySqlProtected = record({
      port: 4197,
      managedLocal: {
        enabled: true,
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
        databasePasswordProtected: true,
      },
    });
    writeDaemonDiscovery(withDataDir, dir);
    writeDaemonDiscovery(withoutDataDir, dir);
    writeDaemonDiscovery(legacyMinimal, dir);
    writeDaemonDiscovery(withH2, dir);
    writeDaemonDiscovery(withMySql, dir);
    writeDaemonDiscovery(withMySqlSrv, dir);
    writeDaemonDiscovery(withMySqlProtected, dir);

    // Invalid managedLocal variants: disabled, relative path, NUL byte,
    // invalid approvalMode, non-boolean managedOnly, malformed database fields,
    // or secret key.
    const invalidPayloads: Array<[number, unknown]> = [
      [4173, { enabled: false }],
      [4174, { enabled: true, dataDirectory: 'relative/path' }],
      [4175, { enabled: true, dataDirectory: '/tmp/bad\0dir' }],
      [4176, { enabled: true, dataDirectory: '~/managed-local' }],
      [4177, { enabled: true, approvalMode: 'yolo' }],
      [4178, { enabled: true, approvalMode: '' }],
      [4179, { enabled: true, approvalMode: 123 }],
      [4180, { enabled: true, managedOnly: 'true' }],
      [4181, { enabled: true, managedOnly: 1 }],
      [4182, { enabled: true, signingKey: 'must-never-be-stored' }],
      [4183, { enabled: true, publicToken: 'must-never-be-stored' }],
      [4184, { enabled: true, dbPassword: 'must-never-be-stored' }],
      [4185, { enabled: true, databaseEngine: 'sqlite' }],
      [4186, { enabled: true, databaseEngine: 'mysql' }],
      [
        4187,
        {
          enabled: true,
          databaseEngine: 'h2',
          databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
        },
      ],
      [
        4188,
        {
          enabled: true,
          databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
        },
      ],
      [
        4189,
        {
          enabled: true,
          databaseEngine: 'mysql',
          databaseTarget: 'mysql://user:pass@127.0.0.1:3306/qwen_managed_agent',
        },
      ],
      [
        4193,
        {
          enabled: true,
          databaseEngine: 'mysql',
          databaseTarget:
            'mysql://127.0.0.1:3306/qwen_managed_agent?password=secret',
        },
      ],
      [
        4194,
        {
          enabled: true,
          databaseEngine: 'mysql',
          databaseTarget: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
        },
      ],
      [
        4195,
        {
          enabled: true,
          databaseEngine: 'mysql',
          databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent\ninjected',
        },
      ],
      [
        4196,
        {
          enabled: true,
          databaseEngine: 'mysql',
          databaseTarget: 'mysql://127.0.0.1:3306/a/b',
        },
      ],
      [
        4198,
        {
          enabled: true,
          databaseEngine: 'mysql',
          databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
          databasePasswordProtected: 'true',
        },
      ],
      [
        4199,
        {
          enabled: true,
          databaseEngine: 'h2',
          databasePasswordProtected: true,
        },
      ],
      [
        4200,
        {
          enabled: true,
          databasePasswordProtected: true,
        },
      ],
    ];
    for (const [port, managedLocal] of invalidPayloads) {
      fs.writeFileSync(
        path.join(dir, `daemon-${port}.json`),
        JSON.stringify({ ...record({ port }), managedLocal }),
      );
    }

    const { entries, invalid } = readDaemonDiscoveries(dir);
    expect(entries.map((entry) => entry.record)).toEqual([
      withDataDir,
      withoutDataDir,
      legacyMinimal,
      withH2,
      withMySql,
      withMySqlSrv,
      withMySqlProtected,
    ]);
    expect(invalid.map((item) => path.basename(item.path)).sort()).toEqual(
      invalidPayloads.map(([port]) => `daemon-${port}.json`).sort(),
    );

    expect(
      isValidManagedLocalDatabaseTarget('mysql://127.0.0.1:3306/app_db'),
    ).toBe(true);
    expect(
      isValidManagedLocalDatabaseTarget('mysql://127.0.0.1:3306/app_db#frag'),
    ).toBe(false);
    expect(
      isValidManagedLocalDatabaseTarget(
        'mysql://127.0.0.1:3306/app_db\u009b31m',
      ),
    ).toBe(false);
    expect(
      buildDaemonDiscoveryManagedLocal({
        dataDirectory: '/tmp/data',
        approvalMode: 'auto-edit',
        managedOnly: true,
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/app_db',
      }),
    ).toEqual({
      enabled: true,
      dataDirectory: '/tmp/data',
      approvalMode: 'auto-edit',
      managedOnly: true,
      databaseEngine: 'mysql',
      databaseTarget: 'mysql://127.0.0.1:3306/app_db',
    });
    expect(
      buildDaemonDiscoveryManagedLocal({
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/app_db',
        databasePasswordProtected: true,
      }),
    ).toEqual({
      enabled: true,
      databaseEngine: 'mysql',
      databaseTarget: 'mysql://127.0.0.1:3306/app_db',
      databasePasswordProtected: true,
    });
    expect(
      buildDaemonDiscoveryManagedLocal({
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/app_db',
        databasePasswordProtected: false,
      }),
    ).toEqual({
      enabled: true,
      databaseEngine: 'mysql',
      databaseTarget: 'mysql://127.0.0.1:3306/app_db',
    });
    // Missing/invalid target on mysql omits databaseEngine rather than emitting an invalid record.
    expect(
      buildDaemonDiscoveryManagedLocal({
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://user:pw@127.0.0.1:3306/app_db',
      }),
    ).toEqual({ enabled: true });
    expect(
      buildDaemonDiscoveryManagedLocal({
        databaseEngine: 'h2',
        databaseTarget: 'mysql://127.0.0.1:3306/ignored',
      }),
    ).toEqual({ enabled: true, databaseEngine: 'h2' });
    // Every accepted JDBC URL display target must round-trip through the
    // discovery metadata contract instead of being silently dropped.
    for (const rawUrl of [
      'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
      'jdbc:mysql://127.0.0.1:3306/alpha%2Bbeta',
      'jdbc:mysql://127.0.0.1:3306/app%40db',
      'jdbc:mysql+srv://mysql.example.internal/qwen_local?useSSL=false',
      'jdbc:mysql://[::1]:3306/qwen_local',
    ]) {
      const { displayTarget } = validateAndFormatMySqlJdbcUrl(rawUrl);
      expect({
        rawUrl,
        valid: isValidManagedLocalDatabaseTarget(displayTarget),
      }).toEqual({ rawUrl, valid: true });
      expect(
        buildDaemonDiscoveryManagedLocal({
          databaseEngine: 'mysql',
          databaseTarget: displayTarget,
        }),
      ).toEqual({
        enabled: true,
        databaseEngine: 'mysql',
        databaseTarget: displayTarget,
      });
    }
  });

  it('persists a valid serviceStartedAt and rejects malformed serviceStartedAt records', () => {
    const withServiceStart = record({
      port: 4210,
      startedAt: '2026-12-23T01:00:00.000Z',
      serviceStartedAt: '2026-12-23T01:25:00.000Z',
    });
    writeDaemonDiscovery(withServiceStart, dir);
    expect(
      readDaemonDiscoveries(dir).entries.map((entry) => entry.record),
    ).toEqual([withServiceStart]);

    fs.writeFileSync(
      path.join(dir, 'daemon-4211.json'),
      JSON.stringify({
        ...record({ port: 4211 }),
        serviceStartedAt: 'not-a-timestamp',
      }),
    );
    fs.writeFileSync(
      path.join(dir, 'daemon-4212.json'),
      JSON.stringify({
        ...record({ port: 4212 }),
        serviceStartedAt: 12345,
      }),
    );
    expect(
      readDaemonDiscoveries(dir).entries.map((entry) => entry.record.port),
    ).toEqual([4210]);
  });
});
