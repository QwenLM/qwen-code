/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareAcpChildLaunch } from '@qwen-code/acp-bridge/spawnChannel';
import {
  buildRuntimeEnvironment,
  reloadEnvironment,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
import {
  MANAGED_LOCAL_ENV_EXCLUSIONS_ENV,
  readManagedLocalEnvExclusionsPredicate,
  serializeManagedLocalEnvExclusions,
} from '@qwen-code/settings/config/managed-env-exclusions.js';
import {
  isManagedLocalDatabaseEnvKey,
  managedLocalDatabaseEnvExclusionSpec,
  resolveManagedLocalDatabaseConfig,
} from './managed-local-database.js';
import {
  filterEnvironmentReloadResult,
  filterRuntimeEnvironmentSnapshot,
  scrubExcludedChildEnvKeys,
} from './runtime-env-exclusions.js';

describe('managed-local runtime environment database exclusions', () => {
  let root: string;
  let homeDir: string;
  let qwenHome: string;
  let workspace: string;

  beforeEach(async () => {
    root = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-managed-env-exclusions-'),
    );
    homeDir = path.join(root, 'home');
    qwenHome = path.join(root, 'qwen-home');
    workspace = path.join(root, 'workspace');
    await mkdir(homeDir, { recursive: true });
    await mkdir(qwenHome, { recursive: true });
    await mkdir(workspace, { recursive: true });
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('QWEN_HOME', qwenHome);
    resetEnvironmentTrackingForTesting();
  });

  afterEach(async () => {
    resetEnvironmentTrackingForTesting();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it('keeps database credentials from home env files out of the final ACP child environment', async () => {
    await writeFile(
      path.join(qwenHome, '.env'),
      [
        'OLD_MYSQL_PASSWORD=old-settings-secret',
        'QWEN_MANAGED_LOCAL_DB_PASSWORD=ambient-db-secret',
        'SPRING_DATASOURCE_PASSWORD=ambient-spring-secret',
        'KEEP_ME=kept',
        '',
      ].join('\n'),
    );
    const database = await resolveManagedLocalDatabaseConfig(
      {
        databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
        databaseUsername: 'qwen_user',
        databasePassword: 'cli-wins-secret',
      },
      {
        env: {},
        readSettings: () => ({
          url: 'jdbc:mysql://127.0.0.1:3306/settings_db',
          username: 'settings_user',
          passwordEnv: 'OLD_MYSQL_PASSWORD',
        }),
      },
    );
    expect(database.engine).toBe('mysql');
    if (database.engine !== 'mysql') throw new Error('expected MySQL config');
    expect(database.passwordEnvName).toBe('OLD_MYSQL_PASSWORD');
    const exclude = (name: string) =>
      isManagedLocalDatabaseEnvKey(name, database);
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: '/tmp/cli.js',
      OLD_MYSQL_PASSWORD: undefined,
    };
    scrubExcludedChildEnvKeys(baseEnv, exclude);

    const rawSnapshot = buildRuntimeEnvironment({}, workspace, baseEnv, false);
    expect(rawSnapshot.effectiveEnv['OLD_MYSQL_PASSWORD']).toBe(
      'old-settings-secret',
    );
    expect(rawSnapshot.effectiveEnv['KEEP_ME']).toBe('kept');

    const filtered = filterRuntimeEnvironmentSnapshot(rawSnapshot, exclude);
    expect(filtered.effectiveEnv['OLD_MYSQL_PASSWORD']).toBeUndefined();
    expect(
      filtered.effectiveEnv['QWEN_MANAGED_LOCAL_DB_PASSWORD'],
    ).toBeUndefined();
    expect(filtered.effectiveEnv['SPRING_DATASOURCE_PASSWORD']).toBeUndefined();
    expect(filtered.effectiveEnv['KEEP_ME']).toBe('kept');

    const launch = prepareAcpChildLaunch({ sourceEnv: filtered.effectiveEnv });
    expect(launch.childEnv['OLD_MYSQL_PASSWORD']).toBeUndefined();
    expect(launch.childEnv['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();
    expect(launch.childEnv['SPRING_DATASOURCE_PASSWORD']).toBeUndefined();
    expect(launch.childEnv['KEEP_ME']).toBe('kept');
  });

  it('matches settings exclusion markers by platform case and dotted keys', () => {
    const marker = serializeManagedLocalEnvExclusions({
      prefixes: ['QWEN_MANAGED_LOCAL_DB_', 'SPRING_DATASOURCE_'],
      names: ['OLD_MYSQL_PASSWORD'],
    });
    const win32 = readManagedLocalEnvExclusionsPredicate(
      { [MANAGED_LOCAL_ENV_EXCLUSIONS_ENV]: marker },
      'win32',
    );
    expect(win32).toBeDefined();
    expect(win32!('old_mysql_password')).toBe(true);
    expect(win32!('spring.datasource.password')).toBe(true);
    expect(win32!('qwen.managed.local.db.url')).toBe(true);
    const linux = readManagedLocalEnvExclusionsPredicate(
      { [MANAGED_LOCAL_ENV_EXCLUSIONS_ENV]: marker },
      'linux',
    );
    expect(linux).toBeDefined();
    expect(linux!('OLD_MYSQL_PASSWORD')).toBe(true);
    expect(linux!('old_mysql_password')).toBe(false);
    expect(linux!('spring.datasource.password')).toBe(true);
    expect(linux!('qwen.managed.local.db.url')).toBe(true);
    expect(linux!('UNRELATED_KEY')).toBe(false);
    expect(
      readManagedLocalEnvExclusionsPredicate(
        { [MANAGED_LOCAL_ENV_EXCLUSIONS_ENV]: 'not-json' },
        'linux',
      ),
    ).toBeUndefined();
    expect(readManagedLocalEnvExclusionsPredicate({}, 'linux')).toBeUndefined();
  });

  it('keeps CLI and settings exclusion predicates aligned on shared keys', () => {
    const database = {
      engine: 'mysql' as const,
      url: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
      username: 'qwen_user',
      password: 'p',
      displayTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
      passwordEnvName: 'OLD_MYSQL_PASSWORD',
      passwordSourceConfigured: true,
    };
    const marker = serializeManagedLocalEnvExclusions(
      managedLocalDatabaseEnvExclusionSpec(database),
    );
    const keys = [
      'QWEN_MANAGED_LOCAL_DB_PASSWORD',
      'QWEN_MANAGED_LOCAL_DB_URL',
      'qwen.managed.local.db.password',
      'SPRING_DATASOURCE_URL',
      'spring.datasource.password',
      'OLD_MYSQL_PASSWORD',
      'old_mysql_password',
      'OTHER_ENV',
    ];
    for (const platform of ['linux', 'win32'] as const) {
      const settingsPredicate = readManagedLocalEnvExclusionsPredicate(
        { [MANAGED_LOCAL_ENV_EXCLUSIONS_ENV]: marker },
        platform,
      );
      expect(settingsPredicate).toBeDefined();
      for (const key of keys) {
        expect(
          isManagedLocalDatabaseEnvKey(key, database, platform),
          `${platform}:${key}`,
        ).toBe(settingsPredicate!(key));
      }
    }
  });

  it('skips excluded database keys when ACP settings reloads with the managed marker', async () => {
    const inheritedMarker = serializeManagedLocalEnvExclusions({
      prefixes: ['QWEN_MANAGED_LOCAL_DB_', 'SPRING_DATASOURCE_'],
      names: ['OLD_MYSQL_PASSWORD'],
    });
    await writeFile(
      path.join(qwenHome, '.env'),
      [
        'OLD_MYSQL_PASSWORD=old-settings-secret',
        'QWEN_MANAGED_LOCAL_DB_PASSWORD=ambient-db-secret',
        'SPRING_DATASOURCE_PASSWORD=ambient-spring-secret',
        'KEEP_ME=kept',
        `${MANAGED_LOCAL_ENV_EXCLUSIONS_ENV}='${JSON.stringify({ prefixes: [], names: [] })}'`,
        '',
      ].join('\n'),
    );
    vi.stubEnv(MANAGED_LOCAL_ENV_EXCLUSIONS_ENV, inheritedMarker);
    delete process.env['OLD_MYSQL_PASSWORD'];
    delete process.env['QWEN_MANAGED_LOCAL_DB_PASSWORD'];
    delete process.env['SPRING_DATASOURCE_PASSWORD'];
    delete process.env['KEEP_ME'];
    resetEnvironmentTrackingForTesting();

    const result = reloadEnvironment({}, workspace, false);
    expect(process.env[MANAGED_LOCAL_ENV_EXCLUSIONS_ENV]).toBe(inheritedMarker);
    expect(process.env['OLD_MYSQL_PASSWORD']).toBeUndefined();
    expect(process.env['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();
    expect(process.env['SPRING_DATASOURCE_PASSWORD']).toBeUndefined();
    expect(process.env['KEEP_ME']).toBe('kept');
    expect(result.updatedKeys).not.toContain('OLD_MYSQL_PASSWORD');
    expect(result.updatedKeys).toContain('KEEP_ME');

    await writeFile(
      path.join(qwenHome, '.env'),
      [
        'OLD_MYSQL_PASSWORD=old-settings-secret',
        'QWEN_MANAGED_LOCAL_DB_PASSWORD=ambient-db-secret',
        'SPRING_DATASOURCE_PASSWORD=ambient-spring-secret',
        'KEEP_ME=kept',
        `${MANAGED_LOCAL_ENV_EXCLUSIONS_ENV}=not-json`,
        '',
      ].join('\n'),
    );
    reloadEnvironment({}, workspace, false);
    expect(process.env[MANAGED_LOCAL_ENV_EXCLUSIONS_ENV]).toBe(inheritedMarker);
    expect(process.env['OLD_MYSQL_PASSWORD']).toBeUndefined();
    expect(process.env['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBeUndefined();
    expect(process.env['SPRING_DATASOURCE_PASSWORD']).toBeUndefined();
    expect(process.env['KEEP_ME']).toBe('kept');
  });

  it('keeps excluded database keys out of a real ACP child after initialization', async () => {
    await writeFile(
      path.join(qwenHome, '.env'),
      [
        'OLD_MYSQL_PASSWORD=old-settings-secret',
        'QWEN_MANAGED_LOCAL_DB_PASSWORD=ambient-db-secret',
        'SPRING_DATASOURCE_PASSWORD=ambient-spring-secret',
        'KEEP_ME=kept',
        '',
      ].join('\n'),
    );
    const database = await resolveManagedLocalDatabaseConfig(
      {
        databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
        databaseUsername: 'qwen_user',
        databasePassword: 'cli-wins-secret',
      },
      {
        env: {},
        readSettings: () => ({
          url: 'jdbc:mysql://127.0.0.1:3306/settings_db',
          username: 'settings_user',
          passwordEnv: 'OLD_MYSQL_PASSWORD',
        }),
      },
    );
    expect(database.engine).toBe('mysql');
    const exclude = (name: string) =>
      isManagedLocalDatabaseEnvKey(name, database);
    const exclusions = serializeManagedLocalEnvExclusions(
      managedLocalDatabaseEnvExclusionSpec(database),
    );
    const cliEntry = path.resolve(
      import.meta.dirname,
      '../../cli/dist/index.js',
    );
    const probePath = path.join(root, 'env-probe.cjs');
    const reportPath = path.join(root, 'env-report.json');
    await writeFile(
      probePath,
      `const fs = require('node:fs');
const reportPath = process.env['QWEN_ENV_PROBE_REPORT'];
const keys = ['OLD_MYSQL_PASSWORD', 'QWEN_MANAGED_LOCAL_DB_PASSWORD', 'SPRING_DATASOURCE_PASSWORD', 'KEEP_ME'];
const snapshot = () => Object.fromEntries(keys.map((key) => [key, Object.hasOwn(process.env, key)]));
const before = snapshot();
const writeReport = () => {
  try {
    fs.writeFileSync(reportPath, JSON.stringify({ before, after: snapshot(), updatedAt: Date.now() }));
  } catch {}
};
writeReport();
setInterval(writeReport, 20).unref();
`,
    );
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: cliEntry,
    };
    delete baseEnv[MANAGED_LOCAL_ENV_EXCLUSIONS_ENV];
    scrubExcludedChildEnvKeys(baseEnv, exclude);
    baseEnv[MANAGED_LOCAL_ENV_EXCLUSIONS_ENV] = exclusions;
    const filtered = filterRuntimeEnvironmentSnapshot(
      buildRuntimeEnvironment({}, workspace, baseEnv, false),
      exclude,
    );
    expect(filtered.effectiveEnv[MANAGED_LOCAL_ENV_EXCLUSIONS_ENV]).toBe(
      exclusions,
    );
    const launch = prepareAcpChildLaunch({ sourceEnv: filtered.effectiveEnv });
    expect(launch.childEnv[MANAGED_LOCAL_ENV_EXCLUSIONS_ENV]).toBe(exclusions);

    const child: ChildProcess = spawn(
      process.execPath,
      ['--require', probePath, cliEntry, ...launch.cliArgs],
      {
        cwd: workspace,
        env: { ...launch.childEnv, QWEN_ENV_PROBE_REPORT: reportPath },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    try {
      child.stdin?.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {} },
        })}\n`,
      );
      const deadline = Date.now() + 30_000;
      while (
        Date.now() < deadline &&
        !stdout.includes('"id":1') &&
        child.exitCode === null
      ) {
        await delay(50);
      }
      if (!stdout.includes('"id":1')) {
        throw new Error(
          `ACP child did not answer initialize (code=${child.exitCode} signal=${child.signalCode})\nstdout=${stdout.slice(0, 2000)}\nstderr=${stderr.slice(0, 2000)}`,
        );
      }
      expect(stdout).toContain('"agentInfo"');
      const responseAt = Date.now();
      let report:
        | {
            before: Record<string, boolean>;
            after: Record<string, boolean>;
            updatedAt: number;
          }
        | undefined;
      const reportDeadline = Date.now() + 5_000;
      while (Date.now() < reportDeadline) {
        try {
          const candidate = JSON.parse(await readFile(reportPath, 'utf8'));
          if (candidate.updatedAt >= responseAt) {
            report = candidate;
            break;
          }
        } catch {
          // Probe report is still being rewritten.
        }
        await delay(20);
      }
      if (!report) {
        throw new Error(
          `ACP child probe report missing or stale\nstdout=${stdout.slice(0, 2000)}\nstderr=${stderr.slice(0, 2000)}`,
        );
      }
      const expected = {
        OLD_MYSQL_PASSWORD: false,
        QWEN_MANAGED_LOCAL_DB_PASSWORD: false,
        SPRING_DATASOURCE_PASSWORD: false,
        KEEP_ME: true,
      };
      expect(report.before).toEqual(expected);
      expect(report.after).toEqual(expected);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        const exited = new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
        });
        await Promise.race([exited, delay(3000)]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    }
  }, 45_000);

  it('scrubs database credentials reintroduced by reloading overrides', async () => {
    await writeFile(
      path.join(qwenHome, '.env'),
      'OLD_MYSQL_PASSWORD=old-settings-secret\nKEEP_ME=kept\n',
    );
    const database = {
      engine: 'mysql' as const,
      url: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
      username: 'qwen_user',
      password: 'cli-wins-secret',
      displayTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
      passwordEnvName: 'OLD_MYSQL_PASSWORD',
      passwordSourceConfigured: true,
    };
    const exclude = (name: string) =>
      isManagedLocalDatabaseEnvKey(name, database);
    delete process.env['OLD_MYSQL_PASSWORD'];
    delete process.env['KEEP_ME'];

    const rawResult = reloadEnvironment({}, workspace, false);
    expect(process.env['OLD_MYSQL_PASSWORD']).toBe('old-settings-secret');
    const result = filterEnvironmentReloadResult(
      rawResult,
      process.env,
      exclude,
    );
    expect(process.env['OLD_MYSQL_PASSWORD']).toBeUndefined();
    expect(process.env['KEEP_ME']).toBe('kept');
    expect(result.updatedKeys).not.toContain('OLD_MYSQL_PASSWORD');
    expect(result.updatedKeys).toContain('KEEP_ME');
    expect(
      scrubExcludedChildEnvKeys({ ...process.env }, exclude)['KEEP_ME'],
    ).toBe('kept');
  });
});
