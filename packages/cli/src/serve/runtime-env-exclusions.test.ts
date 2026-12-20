/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareAcpChildLaunch } from '@qwen-code/acp-bridge/spawnChannel';
import {
  buildRuntimeEnvironment,
  reloadEnvironment,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
import {
  isManagedLocalDatabaseEnvKey,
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
