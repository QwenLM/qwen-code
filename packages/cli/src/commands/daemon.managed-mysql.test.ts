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

const sanitizeTerminalText = vi.hoisted(() =>
  vi.fn((value: string) => value.replace(/\p{Cc}/gu, '')),
);

vi.mock('../ui/utils/textUtils.js', () => ({ sanitizeTerminalText }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(() => {
    throw new Error('unexpected daemon spawn');
  }),
}));

const mockedProcessLiveness = vi.hoisted(() => ({
  alivePids: new Set<number>(),
}));

vi.mock('@qwen-code/serve/daemon-discovery.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/serve/daemon-discovery.js')
    >();
  return {
    ...actual,
    currentPidNamespace: () => 'pid:[1]',
    isProcessAlive: (pid: number) => mockedProcessLiveness.alivePids.has(pid),
  };
});

import {
  buildDaemonRestartPlan,
  buildDaemonStartArgs,
  buildDaemonStartEnv,
  runDaemonRestart,
  type DaemonRestartDeps,
} from './daemon.js';
import {
  MYSQL_TARGET,
  MYSQL_URL,
  makeFakeChild,
  makeManagedRecord,
  makeOpsPayload,
  runDaemonCli,
} from './daemon.managed-mysql.test-helpers.js';
import {
  MANAGED_DB_PASSWORD_ARGV_WARNING,
  applyManagedDatabaseChildEnv,
  fetchManagedLocalOpsDetail,
  formatManagedLocalOpsDetail,
  formatManagedStartSummary,
  prepareManagedStartChildEnv,
  validateManagedLocalRestartDatabase,
  validateManagedStartOptions,
} from './daemon-managed.js';
import {
  writeDaemonDiscovery,
  type DaemonDiscoveryRecord,
} from '@qwen-code/serve/daemon-discovery.js';
import {
  SUPPORTED_MANAGED_LOCAL_FLAGS,
  SUPPORTED_MANAGED_ONLY_FLAGS,
} from '@qwen-code/serve/managed-local-frontdoor-options.js';

describe('qwen daemon managed-local MySQL parity', () => {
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
    mockedProcessLiveness.alivePids.clear();
    vi.mocked(spawn).mockReset();
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error('unexpected daemon spawn');
    });
    vi.unstubAllGlobals();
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

  async function writePasswordFile(
    dir: string,
    name: string,
    secret: string,
    mode = 0o600,
  ): Promise<string> {
    const file = path.join(dir, name);
    await fsp.writeFile(file, `${secret}\n`, { mode });
    if (process.platform !== 'win32') {
      await fsp.chmod(file, mode);
    }
    return file;
  }

  describe('start option validation, args, and child env hygiene', () => {
    it('rejects --managed-db-* without --managed, duplicates, NUL/empty values, mutual exclusion, and unsafe URLs', () => {
      for (const [key, flag] of [
        ['managed-db-url', '--managed-db-url'],
        ['managed-db-username', '--managed-db-username'],
        ['managed-db-password', '--managed-db-password'],
        ['managed-db-password-file', '--managed-db-password-file'],
      ] as const) {
        expect(
          validateManagedStartOptions({
            managed: false,
            web: true,
            [key]: 'val',
          }),
        ).toEqual({ error: `${flag} requires --managed.` });

        expect(
          validateManagedStartOptions({
            managed: true,
            web: true,
            [key]: ['a', 'b'],
          }),
        ).toEqual({ error: `pass ${flag} once.` });

        expect(
          validateManagedStartOptions({
            managed: true,
            web: true,
            [key]: 'bad\0val',
          }),
        ).toEqual({ error: `${flag} must not contain NUL bytes.` });
      }

      expect(
        validateManagedStartOptions({
          managed: true,
          web: true,
          'managed-db-url': '   ',
        }),
      ).toEqual({ error: '--managed-db-url must not be empty.' });

      expect(
        validateManagedStartOptions({
          managed: true,
          web: true,
          'managed-db-username': '  ',
        }),
      ).toEqual({ error: '--managed-db-username must not be empty.' });

      expect(
        validateManagedStartOptions({
          managed: true,
          web: true,
          'managed-db-password-file': '   ',
        }),
      ).toEqual({ error: '--managed-db-password-file must not be empty.' });

      expect(
        validateManagedStartOptions({
          managed: true,
          web: true,
          'managed-db-password': 'pw',
          'managed-db-password-file': '/tmp/mysql.pw',
        }),
      ).toEqual({
        error:
          '--managed-db-password and --managed-db-password-file cannot be used together.',
      });

      const credsInUrl = validateManagedStartOptions({
        managed: true,
        web: true,
        'managed-db-url': 'jdbc:mysql://user:pw@127.0.0.1:3306/app_db',
      });
      expect('error' in credsInUrl && credsInUrl.error).toContain(
        'must not embed credentials',
      );

      const sysCatalog = validateManagedStartOptions({
        managed: true,
        web: true,
        'managed-db-url': 'jdbc:mysql://127.0.0.1:3306/mysql',
      });
      expect('error' in sysCatalog && sysCatalog.error).toContain(
        'system catalog',
      );
    });

    it('resolves relative --managed-db-password-file against caller cwd and emits only supported flags without password in argv', () => {
      const validated = validateManagedStartOptions(
        {
          managed: true,
          web: true,
          'managed-db-url': MYSQL_URL,
          'managed-db-username': 'qwen_managed',
          'managed-db-password-file': './secrets/mysql.pw',
        },
        {},
        '/caller/dir',
      );
      expect('managed' in validated && validated.managed).toBe(true);
      if (!('managed' in validated) || !validated.managed) {
        throw new Error('expected validated managed options');
      }
      expect(validated.databasePasswordFile).toBe(
        path.resolve('/caller/dir', './secrets/mysql.pw'),
      );
      expect(validated.databaseDisplayTarget).toBe(MYSQL_TARGET);

      const { args: dualArgs } = buildDaemonStartArgs({
        entry: '/usr/local/bin/qwen',
        port: 4175,
        hostname: '127.0.0.1',
        workspaces: ['/repo/a'],
        web: true,
        requireAuth: true,
        managed: true,
        managedDataDir: '/var/lib/qwen-managed',
        managedDbUrl: validated.databaseUrl,
        managedDbUsername: validated.databaseUsername,
        managedDbPasswordFile: validated.databasePasswordFile,
      });
      expect(dualArgs).toContain('--managed-db-url');
      expect(dualArgs).toContain('--managed-db-username');
      expect(dualArgs).toContain('--managed-db-password-file');
      expect(dualArgs).not.toContain('--managed-db-password');
      for (const flag of dualArgs.filter((arg) => arg.startsWith('--'))) {
        expect(SUPPORTED_MANAGED_LOCAL_FLAGS.has(flag)).toBe(true);
      }

      const { args: onlyArgs } = buildDaemonStartArgs({
        entry: '/usr/local/bin/qwen',
        port: 4176,
        hostname: '127.0.0.1',
        workspaces: [],
        web: true,
        requireAuth: true,
        managed: true,
        managedOnly: true,
        managedDbUrl: validated.databaseUrl,
        managedDbUsername: validated.databaseUsername,
        managedDbPasswordFile: validated.databasePasswordFile,
      });
      for (const flag of onlyArgs.filter((arg) => arg.startsWith('--'))) {
        expect(SUPPORTED_MANAGED_ONLY_FLAGS.has(flag)).toBe(true);
      }
    });

    it('resolves relative QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE and clears superseded env password sources', () => {
      const envFromRelative: NodeJS.ProcessEnv = {
        PATH: '/usr/bin',
        QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE: './rel.pw',
      };
      applyManagedDatabaseChildEnv(envFromRelative, {}, '/launch/cwd');
      expect(envFromRelative['QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE']).toBe(
        path.resolve('/launch/cwd', './rel.pw'),
      );

      const envBlank: NodeJS.ProcessEnv = {
        PATH: '/usr/bin',
        QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE: '   ',
      };
      applyManagedDatabaseChildEnv(envBlank, {}, '/launch/cwd');
      expect(envBlank['QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE']).toBe('');

      const envTilde: NodeJS.ProcessEnv = {
        PATH: '/usr/bin',
        QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE: '~/mysql.pw',
      };
      applyManagedDatabaseChildEnv(envTilde, {}, '/launch/cwd');
      expect(envTilde['QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE']).toBe(
        '~/mysql.pw',
      );

      const cliPasswordEnv: NodeJS.ProcessEnv = {
        QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE: '/old/mysql.pw',
      };
      applyManagedDatabaseChildEnv(cliPasswordEnv, {
        databasePassword: 'cli-secret',
      });
      expect(cliPasswordEnv['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBe(
        'cli-secret',
      );
      expect(
        cliPasswordEnv['QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE'],
      ).toBeUndefined();

      const cliFileEnv: NodeJS.ProcessEnv = {
        QWEN_MANAGED_LOCAL_DB_PASSWORD: 'ambient-secret',
        QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE: '/old/mysql.pw',
      };
      applyManagedDatabaseChildEnv(cliFileEnv, {
        databasePasswordFile: '/new/mysql.pw',
      });
      expect(cliFileEnv['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();
      expect(cliFileEnv['QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE']).toBeUndefined();
    });
  });

  describe('daemon start --managed CLI MySQL pre-spawn checks and secret forwarding', () => {
    it('fails fast before spawning on partial MySQL config or unreadable password file', async () => {
      const root = await makeTempDir('qwen-daemon-mysql-start-fail-');
      vi.stubEnv('QWEN_HOME', root);
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      vi.stubEnv('QWEN_SERVER_TOKEN', '');

      const missingUser = await runDaemonCli([
        'start',
        '--managed',
        '--managed-db-url',
        MYSQL_URL,
        '--workspace',
        root,
      ]);
      expect(missingUser.exitCode).toBe(1);
      expect(missingUser.stderr).toContain('requires a username');
      expect(spawn).not.toHaveBeenCalled();

      const missingFile = await runDaemonCli([
        'start',
        '--managed',
        '--managed-db-url',
        MYSQL_URL,
        '--managed-db-username',
        'qwen_managed',
        '--managed-db-password-file',
        path.join(root, 'does-not-exist.pw'),
        '--workspace',
        root,
      ]);
      expect(missingFile.exitCode).toBe(1);
      expect(missingFile.stderr).toContain('password file does not exist');
      expect(spawn).not.toHaveBeenCalled();

      if (process.platform !== 'win32') {
        const wideFile = await writePasswordFile(
          root,
          'wide.pw',
          'secret-pw',
          0o644,
        );
        const wideRes = await runDaemonCli([
          'start',
          '--managed',
          '--managed-db-url',
          MYSQL_URL,
          '--managed-db-username',
          'qwen_managed',
          '--managed-db-password-file',
          wideFile,
          '--workspace',
          root,
        ]);
        expect(wideRes.exitCode).toBe(1);
        expect(wideRes.stderr).toContain('owner-only');
        expect(spawn).not.toHaveBeenCalled();
      }
    });

    it('forwards --managed-db-password via child env instead of argv and warns without echoing the secret', async () => {
      const root = await makeTempDir('qwen-daemon-mysql-start-pw-');
      const secret = 'super-secret-mysql-pw-9988';
      vi.stubEnv('QWEN_HOME', root);
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      vi.stubEnv('QWEN_SERVER_TOKEN', '');
      vi.stubEnv('QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE', '/stale/file.pw');

      const child = makeFakeChild(65001);
      vi.mocked(spawn).mockImplementationOnce(() => {
        Object.assign(child, { exitCode: 2 });
        return child;
      });

      const res = await runDaemonCli([
        'start',
        '--managed',
        '--managed-db-url',
        MYSQL_URL,
        '--managed-db-username',
        'qwen_managed',
        '--managed-db-password',
        secret,
        '--workspace',
        root,
      ]);
      expect(spawn).toHaveBeenCalledTimes(1);
      const spawnArgs = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
      const spawnOpts = vi.mocked(spawn).mock.calls[0]?.[2] as {
        env?: NodeJS.ProcessEnv;
      };
      expect(spawnArgs).toContain('--managed-db-url');
      expect(spawnArgs).toContain(MYSQL_URL);
      expect(spawnArgs).toContain('--managed-db-username');
      expect(spawnArgs).toContain('qwen_managed');
      expect(spawnArgs).not.toContain('--managed-db-password');
      expect(spawnArgs).not.toContain(secret);
      expect(spawnOpts.env?.['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBe(secret);
      expect(
        spawnOpts.env?.['QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE'],
      ).toBeUndefined();
      expect(res.stderr).toContain(MANAGED_DB_PASSWORD_ARGV_WARNING);
      expect(res.stderr).not.toContain(secret);
    });

    it('resolves relative managed.database.passwordFile against the detached child cwd', async () => {
      const root = await makeTempDir('qwen-daemon-mysql-cwd-');
      const callerCwd = path.join(root, 'caller');
      const workspace = path.join(root, 'workspace');
      await fsp.mkdir(callerCwd, { recursive: true });
      await fsp.mkdir(workspace, { recursive: true });
      await writePasswordFile(workspace, 'mysql.pw', 'settings-file-secret');
      const settings = {
        url: MYSQL_URL,
        username: 'qwen_managed',
        passwordFile: 'mysql.pw',
      };
      const managedConfig = validateManagedStartOptions(
        { managed: true, web: true },
        {},
        callerCwd,
      );
      if (!('managed' in managedConfig) || !managedConfig.managed) {
        throw new Error('expected validated managed options');
      }
      const env = buildDaemonStartEnv(
        { PATH: '/usr/bin', QWEN_SERVER_TOKEN: '   ' },
        undefined,
        callerCwd,
      );
      await expect(
        prepareManagedStartChildEnv(env, managedConfig, undefined, workspace, {
          readSettings: () => settings,
        }),
      ).resolves.toBeUndefined();
      expect(env['QWEN_SERVER_TOKEN']).toBeUndefined();

      const record = makeManagedRecord({
        port: 4186,
        workspaces: [workspace],
        startupWorkspaces: [workspace],
        primaryWorkspace: workspace,
        managedLocal: {
          enabled: true,
          dataDirectory: path.join(root, 'data'),
          approvalMode: 'default',
          databaseEngine: 'mysql',
          databaseTarget: MYSQL_TARGET,
        },
      });
      await expect(
        validateManagedLocalRestartDatabase(
          record,
          { workspaces: [workspace], env: {} },
          { env: {}, readSettings: () => settings },
        ),
      ).resolves.toBeUndefined();
    });

    it('prints db=mysql(...) and db=h2 in formatManagedStartSummary', () => {
      const mysqlSummary = formatManagedStartSummary(
        makeManagedRecord({ port: 4170 }),
        '/tmp/daemon.log',
      );
      expect(mysqlSummary).toContain(
        `mode managed-local, approval=default, db=mysql(${MYSQL_TARGET}), data=/tmp/managed-local-mysql`,
      );

      const h2Summary = formatManagedStartSummary(
        makeManagedRecord({
          port: 4171,
          managedLocal: {
            enabled: true,
            dataDirectory: '/tmp/managed-local-h2',
            databaseEngine: 'h2',
          },
        }),
        '/tmp/daemon.log',
      );
      expect(h2Summary).toContain(
        'mode managed-local, db=h2, data=/tmp/managed-local-h2',
      );
    });
  });

  describe('daemon status --detail storage database display and validation', () => {
    it('renders db=mysql(...) (sanitized) and db=h2 even without controlPlane metrics', () => {
      const record = makeManagedRecord({ port: 4170 });
      const mysqlLine = formatManagedLocalOpsDetail(
        record,
        makeOpsPayload({
          storage: {
            ...makeOpsPayload().storage,
            databaseEngine: 'mysql',
            databaseTarget: `${MYSQL_TARGET}\nforged`,
          },
        }),
        (value) => value.replace(/\nforged/g, ''),
      );
      expect(mysqlLine).toBe(
        `qwen daemon: port 4170: managed=ok java=up(UP) harness=ok(ACCEPTING) db=mysql(${MYSQL_TARGET}) workers=1/1`,
      );

      const blankTargetLine = formatManagedLocalOpsDetail(
        record,
        makeOpsPayload({
          storage: {
            ...makeOpsPayload().storage,
            databaseEngine: 'mysql',
            databaseTarget: '   \n  ',
          },
        }),
        (value) => value.replace(/\n/g, ''),
      );
      expect(blankTargetLine).toBe(
        'qwen daemon: port 4170: managed=ok java=up(UP) harness=ok(ACCEPTING) db=mysql workers=1/1',
      );

      const h2Line = formatManagedLocalOpsDetail(
        record,
        makeOpsPayload({
          storage: {
            ...makeOpsPayload().storage,
            databaseEngine: 'h2',
            databaseTarget: undefined,
            databaseBytes: 1024,
          },
        }),
        (value) => value,
      );
      expect(h2Line).toBe(
        'qwen daemon: port 4170: managed=ok java=up(UP) harness=ok(ACCEPTING) db=h2 workers=1/1',
      );
    });

    it('rejects malformed storage.databaseEngine or storage.databaseTarget in /managed/local/ops/status', async () => {
      const base = makeOpsPayload();
      for (const storage of [
        { ...base.storage, databaseEngine: 'postgres' },
        { ...base.storage, databaseTarget: 12345 },
      ]) {
        await expect(
          fetchManagedLocalOpsDetail(
            makeManagedRecord(),
            true,
            'tok',
            1_500,
            async () =>
              new Response(JSON.stringify({ ...base, storage }), {
                status: 200,
              }),
          ),
        ).resolves.toBe('invalid managed ops status response');
      }
    });
  });

  describe('daemon restart MySQL planning and pre-stop safety guards', () => {
    const cli = '/opt/qwen/index.js';

    it('rejects --managed-db-* on plain daemons, on H2 daemons, and on mismatched MySQL targets', () => {
      const plainRecord: DaemonDiscoveryRecord = {
        ...makeManagedRecord(),
        managedLocal: undefined,
      };
      expect(
        buildDaemonRestartPlan(
          plainRecord,
          { 'managed-db-url': MYSQL_URL },
          cli,
          [],
          {},
        ).error,
      ).toContain('only supported when restarting a managed-local daemon');

      const h2Record = makeManagedRecord({
        managedLocal: {
          enabled: true,
          dataDirectory: '/tmp/h2-data',
          databaseEngine: 'h2',
        },
      });
      expect(
        buildDaemonRestartPlan(
          h2Record,
          { 'managed-db-url': MYSQL_URL },
          cli,
          [],
          {},
        ).error,
      ).toContain('bound to embedded H2 storage');

      expect(
        buildDaemonRestartPlan(
          makeManagedRecord(),
          {
            'managed-db-url': 'jdbc:mysql://127.0.0.1:3306/different_database',
          },
          cli,
          [],
          {},
        ).error,
      ).toContain('bound to "mysql://127.0.0.1:3306/qwen_managed_agent"');
    });

    it('refuses restart BEFORE stopping when a MySQL daemon has no replacement MySQL config or mismatched target', async () => {
      const root = await makeTempDir('qwen-daemon-mysql-restart-guard-');
      vi.stubEnv('QWEN_HOME', root);

      const record = makeManagedRecord({ port: 4178 });
      const restartPlan = buildDaemonRestartPlan(record, {}, cli, [], {});
      expect(restartPlan.error).toBeUndefined();

      const run = vi.fn(() => ({ status: 0 }));
      const stderrLines: string[] = [];
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk) => {
          stderrLines.push(String(chunk));
          return true;
        });
      try {
        const deps: DaemonRestartDeps = {
          run,
          entries: () => [],
          hostedBy: () => false,
          validateWorkspaces: async () => undefined,
          rejectsToken: async () => false,
        };
        await expect(runDaemonRestart(record, restartPlan, deps)).resolves.toBe(
          1,
        );
        expect(run).not.toHaveBeenCalled();
        expect(stderrLines.join('')).toContain(
          `restarting MySQL-backed managed-local daemon on port 4178 (${MYSQL_TARGET}) requires MySQL configuration`,
        );

        stderrLines.length = 0;
        const mismatchPlan = buildDaemonRestartPlan(record, {}, cli, [], {
          QWEN_MANAGED_LOCAL_DB_URL: 'jdbc:mysql://127.0.0.1:3306/other_db',
          QWEN_MANAGED_LOCAL_DB_USERNAME: 'qwen_managed',
          QWEN_MANAGED_LOCAL_DB_PASSWORD: 'pw',
        });
        await expect(
          runDaemonRestart(record, mismatchPlan, deps),
        ).resolves.toBe(1);
        expect(run).not.toHaveBeenCalled();
        expect(stderrLines.join('')).toContain('does not match port 4178');
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it('inspects legacy storage-meta.json and H2 database files when discovery omits databaseEngine', async () => {
      const root = await makeTempDir('qwen-daemon-mysql-legacy-meta-');
      const mysqlDataDir = path.join(root, 'mysql-data');
      await fsp.mkdir(mysqlDataDir, { recursive: true });
      await fsp.writeFile(
        path.join(mysqlDataDir, 'storage-meta.json'),
        JSON.stringify({
          schemaVersion: 1,
          databaseEngine: 'mysql',
          databaseTarget: MYSQL_TARGET,
        }),
      );
      const legacyMysqlRecord = makeManagedRecord({
        port: 4179,
        managedLocal: {
          enabled: true,
          dataDirectory: mysqlDataDir,
        },
      });
      await expect(
        validateManagedLocalRestartDatabase(
          legacyMysqlRecord,
          { env: {} },
          { env: {}, readSettings: () => undefined },
        ),
      ).rejects.toThrow(`requires MySQL configuration`);

      const incompleteDataDir = path.join(root, 'mysql-data-incomplete');
      await fsp.mkdir(incompleteDataDir, { recursive: true });
      await fsp.writeFile(
        path.join(incompleteDataDir, 'storage-meta.json'),
        JSON.stringify({ schemaVersion: 1, databaseEngine: 'mysql' }),
      );
      await expect(
        validateManagedLocalRestartDatabase(
          makeManagedRecord({
            port: 4181,
            managedLocal: {
              enabled: true,
              dataDirectory: incompleteDataDir,
            },
          }),
          {
            managedDatabaseCli: {
              databaseUrl: MYSQL_URL,
              databaseUsername: 'qwen_managed',
              databasePassword: 'pw',
            },
            env: {},
          },
          { readSettings: () => undefined },
        ),
      ).rejects.toThrow(
        'records databaseEngine "mysql" without a databaseTarget',
      );

      const h2DataDir = path.join(root, 'h2-data');
      await fsp.mkdir(path.join(h2DataDir, 'database'), { recursive: true });
      await fsp.writeFile(
        path.join(h2DataDir, 'database', 'managed.mv.db'),
        'h2',
      );
      const legacyH2Record = makeManagedRecord({
        port: 4180,
        managedLocal: {
          enabled: true,
          dataDirectory: h2DataDir,
        },
      });
      await expect(
        validateManagedLocalRestartDatabase(
          legacyH2Record,
          {
            env: {
              QWEN_MANAGED_LOCAL_DB_URL: MYSQL_URL,
              QWEN_MANAGED_LOCAL_DB_USERNAME: 'qwen_managed',
              QWEN_MANAGED_LOCAL_DB_PASSWORD: 'pw',
            },
          },
          { readSettings: () => undefined },
        ),
      ).rejects.toThrow('bound to embedded H2 storage');

      const corruptDataDir = path.join(root, 'corrupt-meta');
      await fsp.mkdir(corruptDataDir, { recursive: true });
      await fsp.writeFile(
        path.join(corruptDataDir, 'storage-meta.json'),
        '{"schemaVersion": 1, "databaseEngine": "mysql"',
      );
      await expect(
        validateManagedLocalRestartDatabase(
          makeManagedRecord({
            port: 4183,
            managedLocal: {
              enabled: true,
              dataDirectory: corruptDataDir,
            },
          }),
          { env: {} },
          { env: {}, readSettings: () => undefined },
        ),
      ).rejects.toThrow(
        'is corrupt and no embedded H2 database files exist to establish ownership',
      );

      const corruptWithH2 = path.join(root, 'corrupt-meta-h2');
      await fsp.mkdir(path.join(corruptWithH2, 'database'), {
        recursive: true,
      });
      await fsp.writeFile(path.join(corruptWithH2, 'storage-meta.json'), '{');
      await fsp.writeFile(
        path.join(corruptWithH2, 'database', 'managed.mv.db'),
        'h2',
      );
      await expect(
        validateManagedLocalRestartDatabase(
          makeManagedRecord({
            port: 4184,
            managedLocal: {
              enabled: true,
              dataDirectory: corruptWithH2,
            },
          }),
          {
            env: {
              QWEN_MANAGED_LOCAL_DB_URL: MYSQL_URL,
              QWEN_MANAGED_LOCAL_DB_USERNAME: 'qwen_managed',
              QWEN_MANAGED_LOCAL_DB_PASSWORD: 'pw',
            },
          },
          { readSettings: () => undefined },
        ),
      ).rejects.toThrow('bound to embedded H2 storage');

      const emptyDataDir = path.join(root, 'no-probes');
      await fsp.mkdir(emptyDataDir, { recursive: true });
      const unclassifiableRecord = makeManagedRecord({
        port: 4187,
        managedLocal: {
          enabled: true,
          dataDirectory: emptyDataDir,
        },
      });
      await expect(
        validateManagedLocalRestartDatabase(
          unclassifiableRecord,
          { env: {} },
          { env: {}, readSettings: () => undefined },
        ),
      ).resolves.toBeUndefined();
      await expect(
        validateManagedLocalRestartDatabase(
          unclassifiableRecord,
          {
            managedDatabaseCli: {
              databaseUrl: MYSQL_URL,
              databaseUsername: 'qwen_managed',
              databasePassword: 'pw',
            },
            env: {},
          },
          { readSettings: () => undefined },
        ),
      ).resolves.toBeUndefined();
    });

    it('replays matching CLI password-file, passes CLI password via env only, and accepts settings-backed MySQL restarts', async () => {
      const root = await makeTempDir('qwen-daemon-mysql-restart-ok-');
      vi.stubEnv('QWEN_HOME', root);
      const pwFile = await writePasswordFile(root, 'mysql.pw', 'file-secret');
      const record = makeManagedRecord({ port: 4182, pid: 8100 });
      const restarted = { ...record, pid: 8101 };

      const filePlan = buildDaemonRestartPlan(
        record,
        {
          'managed-db-url': MYSQL_URL,
          'managed-db-username': 'qwen_managed',
          'managed-db-password-file': './mysql.pw',
        },
        cli,
        [],
        { QWEN_MANAGED_LOCAL_DB_PASSWORD: 'ambient-ignored' },
        root,
      );
      expect(filePlan.error).toBeUndefined();
      expect(filePlan.startArgs).toContain('--managed-db-url');
      expect(filePlan.startArgs).toContain('--managed-db-username');
      expect(filePlan.startArgs).toContain('--managed-db-password-file');
      expect(filePlan.startArgs).toContain(pwFile);
      expect(filePlan.startArgs).not.toContain('--managed-db-password');
      expect(filePlan.env?.['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();

      const run = vi.fn(() => ({ status: 0 }));
      const stderrLines: string[] = [];
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk) => {
          stderrLines.push(String(chunk));
          return true;
        });
      try {
        await expect(
          runDaemonRestart(record, filePlan, {
            run,
            entries: () => [
              { path: '/tmp/daemon-4182.json', record: restarted },
            ],
            hostedBy: () => false,
            validateWorkspaces: async () => undefined,
            rejectsToken: async () => false,
          }),
        ).resolves.toBe(0);
        expect(run).toHaveBeenCalledTimes(2);

        run.mockClear();
        stderrLines.length = 0;
        const secret = 'restart-cli-secret-7711';
        const pwPlan = buildDaemonRestartPlan(
          record,
          {
            'managed-db-url': MYSQL_URL,
            'managed-db-username': 'qwen_managed',
            'managed-db-password': secret,
          },
          cli,
          [],
          {},
        );
        expect(pwPlan.error).toBeUndefined();
        expect(pwPlan.startArgs).not.toContain('--managed-db-password');
        expect(pwPlan.startArgs).not.toContain(secret);
        expect(pwPlan.env?.['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBe(secret);
        expect(pwPlan.notices?.join('\n')).toContain(
          MANAGED_DB_PASSWORD_ARGV_WARNING,
        );
        expect(pwPlan.notices?.join('\n')).not.toContain(secret);

        await expect(
          runDaemonRestart(record, pwPlan, {
            run,
            entries: () => [
              { path: '/tmp/daemon-4182.json', record: restarted },
            ],
            hostedBy: () => false,
            validateWorkspaces: async () => undefined,
            rejectsToken: async () => false,
          }),
        ).resolves.toBe(0);
        expect(run).toHaveBeenCalledTimes(2);
        expect(stderrLines.join('')).not.toContain(secret);

        run.mockClear();
        await fsp.writeFile(
          path.join(root, 'settings.json'),
          JSON.stringify({
            managed: {
              database: {
                url: MYSQL_URL,
                username: 'qwen_managed',
                passwordFile: pwFile,
              },
            },
          }),
        );
        const settingsPlan = buildDaemonRestartPlan(record, {}, cli, [], {});
        await expect(
          runDaemonRestart(record, settingsPlan, {
            run,
            entries: () => [
              { path: '/tmp/daemon-4182.json', record: restarted },
            ],
            hostedBy: () => false,
            validateWorkspaces: async () => undefined,
            rejectsToken: async () => false,
          }),
        ).resolves.toBe(0);
        expect(run).toHaveBeenCalledTimes(2);
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it('parses --managed-db-* flags through daemon restart CLI and refuses mismatched targets before stopping', async () => {
      const root = await makeTempDir('qwen-daemon-mysql-restart-cli-');
      vi.stubEnv('QWEN_HOME', root);
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      mockedProcessLiveness.alivePids.add(process.pid);
      writeDaemonDiscovery(
        makeManagedRecord({
          pid: process.pid,
          port: 4185,
          workspaces: [root],
          startupWorkspaces: [root],
          primaryWorkspace: root,
          managedLocal: {
            enabled: true,
            dataDirectory: path.join(root, 'managed-local-mysql'),
            approvalMode: 'default',
            databaseEngine: 'mysql',
            databaseTarget: MYSQL_TARGET,
          },
        }),
      );

      const mismatch = await runDaemonCli([
        'restart',
        '--port',
        '4185',
        '--managed-db-url',
        'jdbc:mysql://127.0.0.1:3306/wrong_catalog',
        '--managed-db-username',
        'qwen_managed',
      ]);
      expect(mismatch.exitCode).toBe(1);
      expect(mismatch.stderr).toContain(`bound to "${MYSQL_TARGET}"`);

      const missingConfig = await runDaemonCli(['restart', '--port', '4185']);
      expect(missingConfig.exitCode).toBe(1);
      expect(missingConfig.stderr).toContain(
        `restarting MySQL-backed managed-local daemon on port 4185 (${MYSQL_TARGET}) requires MySQL configuration`,
      );
    });
  });
});
