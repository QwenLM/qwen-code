/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MYSQL_TARGET,
  MYSQL_URL,
  makeManagedRecord,
} from './daemon.managed-mysql.test-helpers.js';
import {
  prepareManagedStartChildEnv,
  validateManagedLocalRestartDatabase,
  validateManagedStartOptions,
} from './daemon-managed.js';

const SETTINGS = {
  url: MYSQL_URL,
  username: 'qwen_managed',
  passwordFile: 'secrets/mysql.pw',
};

describe('managed-local MySQL settings passwordFile cwd alignment', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeFixture(): Promise<{
    root: string;
    caller: string;
    workspace: string;
    callerFile: string;
    workspaceFile: string;
  }> {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-settings-cwd-'),
    );
    tempDirs.push(root);
    const caller = path.join(root, 'caller');
    const workspace = path.join(root, 'workspace');
    await fsp.mkdir(path.join(caller, 'secrets'), { recursive: true });
    await fsp.mkdir(path.join(workspace, 'secrets'), { recursive: true });
    return {
      root,
      caller,
      workspace,
      callerFile: path.join(caller, 'secrets', 'mysql.pw'),
      workspaceFile: path.join(workspace, 'secrets', 'mysql.pw'),
    };
  }

  async function writePassword(file: string, mode: number): Promise<void> {
    await fsp.writeFile(file, 'settings-password\n', { mode });
    if (process.platform !== 'win32') {
      await fsp.chmod(file, mode);
    }
  }

  function managedRecord(workspace: string) {
    return makeManagedRecord({
      port: 4190,
      workspaces: [workspace],
      startupWorkspaces: [workspace],
      primaryWorkspace: workspace,
      managedLocal: {
        enabled: true,
        dataDirectory: path.join(path.dirname(workspace), 'managed-data'),
        approvalMode: 'default',
        databaseEngine: 'mysql',
        databaseTarget: MYSQL_TARGET,
      },
    });
  }

  it('refuses dual-track restart before stop when settings relative passwordFile exists only in caller cwd', async () => {
    const { root, workspace, callerFile, workspaceFile } = await makeFixture();
    await writePassword(callerFile, 0o600);

    await expect(
      validateManagedLocalRestartDatabase(
        managedRecord(workspace),
        { workspaces: [workspace], env: {} },
        { env: {}, readSettings: () => SETTINGS },
      ),
    ).rejects.toThrow(`password file does not exist: ${workspaceFile}`);

    // Positive control: moving the file into the workspace makes the same
    // guard and start preflight accept it.
    await fsp.rename(callerFile, workspaceFile);
    await expect(
      validateManagedLocalRestartDatabase(
        managedRecord(workspace),
        { workspaces: [workspace], env: {} },
        { env: {}, readSettings: () => SETTINGS },
      ),
    ).resolves.toBeUndefined();
    const managedConfig = validateManagedStartOptions(
      { managed: true, web: true },
      {},
      root,
    );
    if (!('managed' in managedConfig) || !managedConfig.managed) {
      throw new Error('expected validated managed options');
    }
    await expect(
      prepareManagedStartChildEnv(
        { PATH: '/usr/bin' },
        managedConfig,
        undefined,
        workspace,
        { readSettings: () => SETTINGS },
      ),
    ).resolves.toBeUndefined();
  });

  it('rejects dual-track start preflight when settings relative passwordFile exists only in caller cwd', async () => {
    const { root, workspace, callerFile, workspaceFile } = await makeFixture();
    await writePassword(callerFile, 0o600);
    const managedConfig = validateManagedStartOptions(
      { managed: true, web: true },
      {},
      root,
    );
    if (!('managed' in managedConfig) || !managedConfig.managed) {
      throw new Error('expected validated managed options');
    }
    await expect(
      prepareManagedStartChildEnv(
        { PATH: '/usr/bin' },
        managedConfig,
        undefined,
        workspace,
        { readSettings: () => SETTINGS },
      ),
    ).rejects.toThrow(`password file does not exist: ${workspaceFile}`);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses dual-track restart before stop when workspace passwordFile fails owner-only permissions',
    async () => {
      const { workspace, callerFile, workspaceFile } = await makeFixture();
      await writePassword(callerFile, 0o600);
      await writePassword(workspaceFile, 0o644);

      await expect(
        validateManagedLocalRestartDatabase(
          managedRecord(workspace),
          { workspaces: [workspace], env: {} },
          { env: {}, readSettings: () => SETTINGS },
        ),
      ).rejects.toThrow('owner-only permissions');
    },
  );
});
