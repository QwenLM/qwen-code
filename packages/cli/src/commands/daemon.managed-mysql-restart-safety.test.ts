/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDaemonRestartPlan,
  buildDaemonStartArgs,
  runDaemonRestart,
  type DaemonRestartDeps,
} from './daemon.js';
import {
  validateManagedLocalRestartDatabase,
  validateManagedStartOptions,
} from './daemon-managed.js';
import {
  MYSQL_TARGET,
  MYSQL_URL,
  makeFakeChild,
  makeManagedRecord,
  runDaemonCli,
} from './daemon.managed-mysql.test-helpers.js';
import type { DaemonDiscoveryRecord } from '../serve/daemon-discovery.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(() => {
    throw new Error('unexpected daemon spawn');
  }),
}));

const ENTRY = '/usr/local/bin/qwen';

describe('managed-local MySQL restart safety guards', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    for (const key of [
      'QWEN_MANAGED_LOCAL_DB_URL',
      'QWEN_MANAGED_LOCAL_DB_USERNAME',
      'QWEN_MANAGED_LOCAL_DB_PASSWORD',
      'QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE',
      'QWEN_SERVER_TOKEN',
    ]) {
      vi.stubEnv(key, '');
    }
  });

  afterEach(async () => {
    vi.mocked(spawn).mockReset();
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error('unexpected daemon spawn');
    });
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) {
      await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function writeOwnerOnlyPassword(
    dir: string,
    name = 'mysql.pw',
    secret = 'pw',
  ): Promise<string> {
    const file = path.join(dir, name);
    await fsp.writeFile(file, `${secret}\n`, { mode: 0o600 });
    if (process.platform !== 'win32') {
      await fsp.chmod(file, 0o600);
    }
    return file;
  }

  function captureStderr(): { text: () => string; restore: () => void } {
    const lines: string[] = [];
    const spy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        lines.push(String(chunk));
        return true;
      });
    return { text: () => lines.join(''), restore: () => spy.mockRestore() };
  }

  function restartDeps(
    record: DaemonDiscoveryRecord,
    run: ReturnType<typeof vi.fn>,
    settings?: unknown,
  ): DaemonRestartDeps {
    return {
      run,
      entries: () => [{ path: '/tmp/daemon-record.json', record }],
      hostedBy: () => false,
      validateWorkspaces: async () => undefined,
      rejectsToken: async () => false,
      validateManagedDatabase: (target, plan) =>
        validateManagedLocalRestartDatabase(target, plan, {
          env: plan.env ?? {},
          readSettings: () => settings,
        }),
    };
  }

  it('refuses current MySQL discovery restart before stop when on-disk metadata is truncated', async () => {
    const dataDir = await makeTempDir('qwen-restart-corrupt-');
    await fsp.writeFile(
      path.join(dataDir, 'storage-meta.json'),
      '{"schemaVersion": 1, "databaseEngine": "mysql"',
    );
    const record = makeManagedRecord({
      port: 4191,
      managedLocal: {
        enabled: true,
        dataDirectory: dataDir,
        approvalMode: 'default',
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
        databasePasswordProtected: true,
      },
    });
    const plan = buildDaemonRestartPlan(
      record,
      {
        'managed-db-url': MYSQL_URL,
        'managed-db-username': 'qwen_managed',
        'managed-db-password': 'pw',
      },
      ENTRY,
      [],
      {},
    );
    expect(plan.error).toBeUndefined();
    const run = vi.fn(() => ({ status: 0 }));
    const stderr = captureStderr();
    try {
      await expect(
        runDaemonRestart(record, plan, restartDeps(record, run)),
      ).resolves.toBe(1);
      expect(run).not.toHaveBeenCalled();
      expect(stderr.text()).toContain('is corrupt');
    } finally {
      stderr.restore();
    }
  });

  it('refuses MySQL restart before stop when valid metadata coexists with H2 database files', async () => {
    const dataDir = await makeTempDir('qwen-restart-h2files-');
    await fsp.writeFile(
      path.join(dataDir, 'storage-meta.json'),
      JSON.stringify({
        schemaVersion: 1,
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
      }),
    );
    await fsp.mkdir(path.join(dataDir, 'database'), { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'database', 'managed.mv.db'), 'h2');
    const record = makeManagedRecord({
      port: 4195,
      managedLocal: {
        enabled: true,
        dataDirectory: dataDir,
        approvalMode: 'default',
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
      },
    });
    const plan = buildDaemonRestartPlan(
      record,
      {
        'managed-db-url': MYSQL_URL,
        'managed-db-username': 'qwen_managed',
        'managed-db-password-file': await writeOwnerOnlyPassword(dataDir),
      },
      ENTRY,
      [],
      {},
    );
    expect(plan.error).toBeUndefined();
    const run = vi.fn(() => ({ status: 0 }));
    const stderr = captureStderr();
    try {
      await expect(
        runDaemonRestart(record, plan, restartDeps(record, run)),
      ).resolves.toBe(1);
      expect(run).not.toHaveBeenCalled();
      expect(stderr.text()).toContain(
        'already belongs to an embedded H2 database',
      );
    } finally {
      stderr.restore();
    }
  });

  it('refuses restart before stop when a password-protected daemon loses its password', async () => {
    const protectedRecord = makeManagedRecord({
      port: 4192,
      managedLocal: {
        enabled: true,
        approvalMode: 'default',
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
        databasePasswordProtected: true,
      },
    });
    const lostPlan = buildDaemonRestartPlan(
      protectedRecord,
      {
        'managed-db-url': MYSQL_URL,
        'managed-db-username': 'qwen_managed',
      },
      ENTRY,
      [],
      {},
    );
    expect(lostPlan.error).toBeUndefined();
    const run = vi.fn(() => ({ status: 0 }));
    const stderr = captureStderr();
    try {
      await expect(
        runDaemonRestart(
          protectedRecord,
          lostPlan,
          restartDeps(protectedRecord, run),
        ),
      ).resolves.toBe(1);
      expect(run).not.toHaveBeenCalled();
      expect(stderr.text()).toContain('is password-protected');
    } finally {
      stderr.restore();
    }

    const explicitEmptyProtectedPlan = buildDaemonRestartPlan(
      protectedRecord,
      {
        'managed-db-url': MYSQL_URL,
        'managed-db-username': 'qwen_managed',
        'managed-db-password': '',
      },
      ENTRY,
      [],
      {},
    );
    expect(explicitEmptyProtectedPlan.error).toBeUndefined();
    const emptyProtectedRun = vi.fn(() => ({ status: 0 }));
    const emptyProtectedStderr = captureStderr();
    try {
      await expect(
        runDaemonRestart(
          protectedRecord,
          explicitEmptyProtectedPlan,
          restartDeps(protectedRecord, emptyProtectedRun),
        ),
      ).resolves.toBe(1);
      expect(emptyProtectedRun).not.toHaveBeenCalled();
      expect(emptyProtectedStderr.text()).toContain('is password-protected');
    } finally {
      emptyProtectedStderr.restore();
    }

    const passwordlessRecord = makeManagedRecord({
      port: 4193,
      pid: 9001,
      managedLocal: {
        enabled: true,
        approvalMode: 'default',
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
      },
    });
    const passwordlessPlan = buildDaemonRestartPlan(
      passwordlessRecord,
      {
        'managed-db-url': MYSQL_URL,
        'managed-db-username': 'qwen_managed',
      },
      ENTRY,
      [],
      {},
    );
    expect(passwordlessPlan.error).toBeUndefined();
    const okRun = vi.fn(() => ({ status: 0 }));
    const restarted = { ...passwordlessRecord, pid: 9002 };
    await expect(
      runDaemonRestart(
        passwordlessRecord,
        passwordlessPlan,
        restartDeps(restarted, okRun),
      ),
    ).resolves.toBe(0);
    expect(okRun).toHaveBeenCalledTimes(2);
  });

  it('replays dash-prefixed usernames as a single argument for start and restart', async () => {
    const root = await makeTempDir('qwen-restart-dash-');
    const passwordFile = await writeOwnerOnlyPassword(root);
    const { args: startArgs } = buildDaemonStartArgs({
      entry: ENTRY,
      port: 4188,
      hostname: '127.0.0.1',
      workspaces: ['/tmp/ws'],
      web: true,
      requireAuth: true,
      managed: true,
      managedDbUrl: MYSQL_URL,
      managedDbUsername: '-ops',
      managedDbPasswordFile: passwordFile,
    });
    expect(startArgs).toContain('--managed-db-username=-ops');
    expect(startArgs).not.toContain('-ops');
    const parsed = validateManagedStartOptions(
      {
        managed: true,
        web: true,
        'managed-db-url': MYSQL_URL,
        'managed-db-username': '-ops',
      },
      {},
      root,
    );
    if (!('managed' in parsed) || !parsed.managed) {
      throw new Error('expected validated managed start options');
    }
    expect(parsed.databaseUsername).toBe('-ops');

    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'managed-data');
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(dataDir, { recursive: true });
    const record = makeManagedRecord({
      port: 4194,
      workspaces: [workspace],
      startupWorkspaces: [workspace],
      primaryWorkspace: workspace,
      managedLocal: {
        enabled: true,
        dataDirectory: dataDir,
        approvalMode: 'default',
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
      },
    });
    const restartPlan = buildDaemonRestartPlan(
      record,
      {
        'managed-db-url': MYSQL_URL,
        'managed-db-username': '-ops',
        'managed-db-password-file': passwordFile,
      },
      ENTRY,
      [],
      {},
      root,
    );
    expect(restartPlan.error).toBeUndefined();
    expect(restartPlan.startArgs).toContain('--managed-db-username=-ops');
    expect(restartPlan.startArgs).not.toContain('-ops');

    vi.stubEnv('QWEN_HOME', path.join(root, 'qwen-home'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'runtime'));
    const replayedStartArgs = restartPlan.startArgs;
    if (!replayedStartArgs) {
      throw new Error('expected restart start arguments');
    }
    const daemonIndex = replayedStartArgs.indexOf('daemon');
    const replayedArgs = replayedStartArgs.slice(daemonIndex + 1);
    const child = makeFakeChild(65002);
    Object.assign(child, { exitCode: 2 });
    vi.mocked(spawn).mockImplementationOnce(() => child);
    const result = await runDaemonCli(replayedArgs);
    expect(spawn).toHaveBeenCalledTimes(1);
    const spawnArgs = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
    expect(spawnArgs).toContain('--managed-db-username=-ops');
    expect(spawnArgs).not.toContain('-ops');
    expect(result.stderr).not.toContain('Not enough arguments following');
  });

  it('refuses disk-only legacy MySQL restart with an omitted password and allows an explicit empty password source', async () => {
    const dataDir = await makeTempDir('qwen-restart-legacy-');
    await fsp.writeFile(
      path.join(dataDir, 'storage-meta.json'),
      JSON.stringify({
        schemaVersion: 1,
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
      }),
    );
    const legacyRecord = makeManagedRecord({
      port: 4196,
      managedLocal: {
        enabled: true,
        dataDirectory: dataDir,
        approvalMode: 'default',
      },
    });
    const settings = { url: MYSQL_URL, username: 'qwen_managed' };
    const omittedPlan = buildDaemonRestartPlan(legacyRecord, {}, ENTRY, [], {});
    expect(omittedPlan.error).toBeUndefined();
    const run = vi.fn(() => ({ status: 0 }));
    const stderr = captureStderr();
    try {
      await expect(
        runDaemonRestart(
          legacyRecord,
          omittedPlan,
          restartDeps(legacyRecord, run, settings),
        ),
      ).resolves.toBe(1);
      expect(run).not.toHaveBeenCalled();
      expect(stderr.text()).toContain('only on disk');
      expect(stderr.text()).toContain('explicit empty password source');
    } finally {
      stderr.restore();
    }

    const explicitEmptyPlan = buildDaemonRestartPlan(
      legacyRecord,
      {
        'managed-db-url': MYSQL_URL,
        'managed-db-username': 'qwen_managed',
        'managed-db-password': '',
      },
      ENTRY,
      [],
      {},
    );
    expect(explicitEmptyPlan.error).toBeUndefined();
    const okRun = vi.fn(() => ({ status: 0 }));
    const restartedLegacy = { ...legacyRecord, pid: legacyRecord.pid + 1 };
    await expect(
      runDaemonRestart(
        legacyRecord,
        explicitEmptyPlan,
        restartDeps(restartedLegacy, okRun, settings),
      ),
    ).resolves.toBe(0);
    expect(okRun).toHaveBeenCalledTimes(2);
  });

  it('refuses restart before stop when the recorded data directory is a symlink or regular file', async () => {
    const root = await makeTempDir('qwen-restart-baddir-');
    const dataDir = path.join(root, 'moved-data');
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(
      path.join(dataDir, 'storage-meta.json'),
      JSON.stringify({
        schemaVersion: 1,
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
      }),
    );
    const cases: Array<{ name: string; dir: string }> = [];
    const linkPath = path.join(root, 'original-data');
    try {
      await fsp.symlink(dataDir, linkPath);
      cases.push({ name: 'symlink', dir: linkPath });
    } catch {
      // Symbolic link creation may be unavailable on Windows without privileges.
    }
    const filePath = path.join(root, 'file-data');
    await fsp.writeFile(filePath, 'not a directory');
    cases.push({ name: 'regular file', dir: filePath });

    for (const { dir } of cases) {
      const record = makeManagedRecord({
        port: 4197,
        managedLocal: {
          enabled: true,
          dataDirectory: dir,
          approvalMode: 'default',
          databaseEngine: 'mysql',
          databaseTarget: MYSQL_TARGET,
        },
      });
      const plan = buildDaemonRestartPlan(
        record,
        {
          'managed-db-url': MYSQL_URL,
          'managed-db-username': 'qwen_managed',
          'managed-db-password': 'pw',
        },
        ENTRY,
        [],
        {},
      );
      expect(plan.error).toBeUndefined();
      const run = vi.fn(() => ({ status: 0 }));
      const stderr = captureStderr();
      try {
        await expect(
          runDaemonRestart(record, plan, restartDeps(record, run)),
        ).resolves.toBe(1);
        expect(run).not.toHaveBeenCalled();
        expect(stderr.text()).toContain('non-symlink directory');
      } finally {
        stderr.restore();
      }
    }
  });

  it('rejects UTF-16LE password files with NUL bytes before stopping or spawning', async () => {
    const root = await makeTempDir('qwen-restart-utf16-');
    const utf16File = path.join(root, 'utf16.pw');
    await fsp.writeFile(utf16File, Buffer.from('utf16-secret\n', 'utf16le'), {
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      await fsp.chmod(utf16File, 0o600);
    }
    const dataDir = await makeTempDir('qwen-restart-utf16-data-');
    const record = makeManagedRecord({
      port: 4198,
      managedLocal: {
        enabled: true,
        dataDirectory: dataDir,
        approvalMode: 'default',
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
        databasePasswordProtected: true,
      },
    });
    const plan = buildDaemonRestartPlan(
      record,
      {
        'managed-db-url': MYSQL_URL,
        'managed-db-username': 'qwen_managed',
        'managed-db-password-file': utf16File,
      },
      ENTRY,
      [],
      {},
    );
    expect(plan.error).toBeUndefined();
    const run = vi.fn(() => ({ status: 0 }));
    const stderr = captureStderr();
    try {
      await expect(
        runDaemonRestart(record, plan, restartDeps(record, run)),
      ).resolves.toBe(1);
      expect(run).not.toHaveBeenCalled();
      expect(stderr.text()).toContain('must not contain NUL bytes');
      expect(stderr.text()).not.toContain('utf16-secret');
    } finally {
      stderr.restore();
    }

    vi.stubEnv('QWEN_HOME', path.join(root, 'qwen-home'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'runtime'));
    vi.stubEnv('QWEN_SERVER_TOKEN', '');
    const startRes = await runDaemonCli([
      'start',
      '--managed',
      '--managed-db-url',
      MYSQL_URL,
      '--managed-db-username',
      'qwen_managed',
      '--managed-db-password-file',
      utf16File,
      '--workspace',
      root,
    ]);
    expect(startRes.exitCode).toBe(1);
    expect(startRes.stderr).toContain('must not contain NUL bytes');
    expect(startRes.stderr).not.toContain('utf16-secret');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('refuses restart before stop when live discovery disagrees with on-disk storage metadata', async () => {
    const otherTarget = 'mysql://127.0.0.1:3306/other_managed_db';
    const cases: Array<{
      recordManaged: NonNullable<DaemonDiscoveryRecord['managedLocal']>;
      planArgv: Record<string, string>;
      setupDisk: (dir: string) => Promise<void>;
      expectedError: string;
    }> = [
      {
        recordManaged: {
          enabled: true,
          approvalMode: 'default',
          databaseEngine: 'mysql',
          databaseTarget: MYSQL_TARGET,
        },
        planArgv: {
          'managed-db-url': MYSQL_URL,
          'managed-db-username': 'qwen_managed',
          'managed-db-password': 'pw',
        },
        setupDisk: async (dir) => {
          await fsp.writeFile(
            path.join(dir, 'storage-meta.json'),
            JSON.stringify({ schemaVersion: 1, databaseEngine: 'h2' }),
          );
        },
        expectedError: 'records mysql storage but data directory',
      },
      {
        recordManaged: {
          enabled: true,
          approvalMode: 'default',
          databaseEngine: 'h2',
        },
        planArgv: {},
        setupDisk: async (dir) => {
          await fsp.writeFile(
            path.join(dir, 'storage-meta.json'),
            JSON.stringify({
              schemaVersion: 1,
              databaseEngine: 'mysql',
              databaseTarget: MYSQL_TARGET,
            }),
          );
        },
        expectedError: 'records h2 storage but data directory',
      },
      {
        recordManaged: {
          enabled: true,
          approvalMode: 'default',
          databaseEngine: 'mysql',
          databaseTarget: MYSQL_TARGET,
        },
        planArgv: {
          'managed-db-url': MYSQL_URL,
          'managed-db-username': 'qwen_managed',
          'managed-db-password': 'pw',
        },
        setupDisk: async (dir) => {
          await fsp.writeFile(
            path.join(dir, 'storage-meta.json'),
            JSON.stringify({
              schemaVersion: 1,
              databaseEngine: 'mysql',
              databaseTarget: otherTarget,
            }),
          );
        },
        expectedError: `is bound to MySQL database ${otherTarget}, not ${MYSQL_TARGET}`,
      },
      {
        recordManaged: {
          enabled: true,
          approvalMode: 'default',
          databaseEngine: 'mysql',
          databaseTarget: MYSQL_TARGET,
        },
        planArgv: {
          'managed-db-url': MYSQL_URL,
          'managed-db-username': 'qwen_managed',
          'managed-db-password': 'pw',
        },
        setupDisk: async (dir) => {
          await fsp.writeFile(
            path.join(dir, 'storage-meta.json'),
            JSON.stringify({ schemaVersion: 1, databaseEngine: 'mysql' }),
          );
        },
        expectedError:
          'records databaseEngine "mysql" without a databaseTarget',
      },
      {
        recordManaged: {
          enabled: true,
          approvalMode: 'default',
          databaseEngine: 'mysql',
          databaseTarget: MYSQL_TARGET,
        },
        planArgv: {
          'managed-db-url': MYSQL_URL,
          'managed-db-username': 'qwen_managed',
          'managed-db-password': 'pw',
        },
        setupDisk: async (dir) => {
          await fsp.mkdir(path.join(dir, 'database'), { recursive: true });
          await fsp.writeFile(
            path.join(dir, 'database', 'managed.mv.db'),
            'h2',
          );
        },
        expectedError: 'records mysql storage but data directory',
      },
    ];

    for (const testCase of cases) {
      const dataDir = await makeTempDir('qwen-restart-disagree-');
      await testCase.setupDisk(dataDir);
      const record = makeManagedRecord({
        port: 4199,
        managedLocal: {
          ...testCase.recordManaged,
          dataDirectory: dataDir,
        },
      });
      const plan = buildDaemonRestartPlan(
        record,
        testCase.planArgv,
        ENTRY,
        [],
        {},
      );
      expect(plan.error).toBeUndefined();
      const run = vi.fn(() => ({ status: 0 }));
      const stderr = captureStderr();
      try {
        await expect(
          runDaemonRestart(record, plan, restartDeps(record, run)),
        ).resolves.toBe(1);
        expect(run).not.toHaveBeenCalled();
        expect(stderr.text()).toContain(testCase.expectedError);
      } finally {
        stderr.restore();
      }
    }
  });

  it('refuses restart before stop when storage-meta.json is a symlink, directory, or oversized', async () => {
    const root = await makeTempDir('qwen-restart-meta-edge-');
    const externalMeta = path.join(root, 'external-meta.json');
    await fsp.writeFile(
      externalMeta,
      JSON.stringify({
        schemaVersion: 1,
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
      }),
    );

    const scenarios: Array<{
      setup: (dir: string) => Promise<boolean>;
      expectedError: string;
    }> = [
      {
        setup: async (dir) => {
          try {
            await fsp.symlink(
              externalMeta,
              path.join(dir, 'storage-meta.json'),
            );
            return true;
          } catch {
            return false;
          }
        },
        expectedError: 'symbolic links',
      },
      {
        setup: async (dir) => {
          await fsp.mkdir(path.join(dir, 'storage-meta.json'));
          return true;
        },
        expectedError: 'regular file',
      },
      {
        setup: async (dir) => {
          await fsp.writeFile(
            path.join(dir, 'storage-meta.json'),
            JSON.stringify({
              schemaVersion: 1,
              databaseEngine: 'mysql',
              databaseTarget: MYSQL_TARGET,
              pad: 'a'.repeat(70 * 1024),
            }),
          );
          return true;
        },
        expectedError: 'is corrupt',
      },
    ];

    for (const scenario of scenarios) {
      const dataDir = await makeTempDir('qwen-restart-meta-case-');
      if (!(await scenario.setup(dataDir))) {
        continue;
      }
      const record = makeManagedRecord({
        port: 4200,
        managedLocal: {
          enabled: true,
          dataDirectory: dataDir,
          approvalMode: 'default',
          databaseEngine: 'mysql',
          databaseTarget: MYSQL_TARGET,
        },
      });
      const plan = buildDaemonRestartPlan(
        record,
        {
          'managed-db-url': MYSQL_URL,
          'managed-db-username': 'qwen_managed',
          'managed-db-password': 'pw',
        },
        ENTRY,
        [],
        {},
      );
      expect(plan.error).toBeUndefined();
      const run = vi.fn(() => ({ status: 0 }));
      const stderr = captureStderr();
      try {
        await expect(
          runDaemonRestart(record, plan, restartDeps(record, run)),
        ).resolves.toBe(1);
        expect(run).not.toHaveBeenCalled();
        expect(stderr.text()).toContain(scenario.expectedError);
      } finally {
        stderr.restore();
      }
    }
  });
});
