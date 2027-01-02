/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedLocalState,
  resolveManagedLocalDataDirectory,
} from './managed-local-state.js';
import { managedLocalJavaEnvironment } from './managed-local-serve.js';
import { readManagedLocalStorageMeta } from './managed-local-storage-doctor.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    env: {
      PATH: process.env['PATH'],
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  });
  return stdout;
}

async function configureGitIdentity(cwd: string): Promise<void> {
  await runGit(cwd, ['config', 'user.name', 'Test']);
  await runGit(cwd, ['config', 'user.email', 'test@example.com']);
}

function extractRemediationCommand(message: string): string {
  const match = /\(for example, ([^)]+)\)/u.exec(message);
  if (!match?.[1]) {
    throw new Error(`No remediation command in error: ${message}`);
  }
  return match[1];
}

async function runRemediationCommand(
  fakeHome: string,
  message: string,
): Promise<void> {
  await execFileAsync('sh', ['-c', extractRemediationCommand(message)], {
    env: {
      PATH: process.env['PATH'],
      HOME: fakeHome,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  });
}

describe.skipIf(process.platform === 'win32')(
  'Managed local persistent state',
  () => {
    let temporary: string;
    beforeEach(async () => {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-local-state-'));
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(temporary, { recursive: true, force: true });
    });

    it('skips the front door and gateway ports on first launch and when adding an internal listener', async () => {
      const directory = path.join(temporary, 'data');
      const frontDoorPort = 4170;
      const gatewayPorts = {
        publicPort: 8780,
        providerPort: 8781,
        proxyPort: 8782,
      };
      // Keep real bind/close calls, but force collisions instead of relying on
      // the OS to happen to offer a reserved port.
      const open = async (
        requireInternalPort: boolean,
        ...candidates: number[]
      ) => {
        const address = vi.spyOn(Server.prototype, 'address');
        try {
          for (const port of [
            frontDoorPort,
            ...Object.values(gatewayPorts),
            ...candidates,
          ]) {
            address.mockReturnValueOnce({
              address: '127.0.0.1',
              family: 'IPv4',
              port,
            });
          }
          const local = await openManagedLocalState(directory, {
            frontDoorPort,
            gatewayPorts,
            requireInternalPort,
          });
          await local.release();
          return local.state;
        } finally {
          address.mockRestore();
        }
      };

      const first = await open(false, 5011, 5011, 5012);
      expect(first.javaPort).toBe(5011);
      expect(first.harnessPort).toBe(5012);
      expect(first.internalPort).toBeUndefined();

      const next = await open(true, first.javaPort, first.harnessPort, 5013);
      expect(next.internalPort).toBe(5013);
    });

    it('reuses instance gateway ports and replaces occupied and reserved assignments', async () => {
      const directory = path.join(temporary, 'data');
      const gatewayPorts = { publicPort: 0, providerPort: 0, proxyPort: 0 };
      const open = async (frontDoorPort = 0) => {
        const local = await openManagedLocalState(directory, {
          gatewayPorts,
          frontDoorPort,
          requireInternalPort: true,
        });
        await local.release();
        return local.state;
      };
      const first = await open();
      const ports = first.workerGatewayPorts!;
      expect(
        new Set([
          ...Object.values(ports),
          first.javaPort,
          first.harnessPort,
          first.internalPort,
        ]).size,
      ).toBe(6);
      expect((await open()).workerGatewayPorts).toEqual(ports);
      const busy = createServer();
      await new Promise<void>((resolve, reject) =>
        busy
          .once('error', reject)
          .listen(ports.providerPort, '127.0.0.1', resolve),
      );
      try {
        const reopened = await openManagedLocalState(directory, {
          gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
          frontDoorPort: ports.proxyPort,
          requireInternalPort: true,
        });
        await reopened.release();
        const next = reopened.state.workerGatewayPorts!;
        expect(next.publicPort).toBe(ports.publicPort);
        expect(Object.values(next)).not.toContain(ports.providerPort);
        expect(Object.values(next)).not.toContain(ports.proxyPort);
        expect((await open()).workerGatewayPorts).toEqual(next);
        const repointed = await openManagedLocalState(directory, {
          gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
          frontDoorPort: next.publicPort,
        });
        await repointed.release();
        expect(repointed.state.workerGatewayPorts!.publicPort).not.toBe(
          next.publicPort,
        );
        const partial = await openManagedLocalState(directory, {
          gatewayPorts: { publicPort: 18780, providerPort: 0, proxyPort: 0 },
        });
        await partial.release();
        expect(partial.state.workerGatewayPorts).toEqual(
          repointed.state.workerGatewayPorts,
        );
        for (const bad of [
          { ...next, providerPort: next.publicPort },
          { ...next, publicPort: first.javaPort },
        ]) {
          await writeFile(
            path.join(directory, 'state.json'),
            JSON.stringify({ ...first, workerGatewayPorts: bad }),
          );
          await expect(open()).rejects.toThrow(/Invalid local state/);
        }
      } finally {
        await new Promise<void>((resolve) => busy.close(() => resolve()));
      }
    });

    it('persists the trusted-local security profile across restarts without the env var', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory, {
        securityProfile: 'trusted-local',
      });
      await first.release();
      expect(first.state.securityProfile).toBe('trusted-local');

      const again = await openManagedLocalState(directory);
      await again.release();
      expect(again.state.securityProfile).toBe('trusted-local');

      const raw = JSON.parse(
        await readFile(path.join(directory, 'state.json'), 'utf8'),
      ) as Record<string, unknown>;
      await writeFile(
        path.join(directory, 'state.json'),
        JSON.stringify({ ...raw, securityProfile: 'enterprise' }),
      );
      await expect(openManagedLocalState(directory)).rejects.toThrow(
        /Invalid local state/,
      );
    });

    it('retains credentials, identity and ports on restart and excludes concurrent launchers', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      try {
        expect((await stat(directory)).mode & 0o777).toBe(0o700);
        expect(
          (await stat(path.join(directory, 'state.json'))).mode & 0o777,
        ).toBe(0o600);
        expect(first.state).not.toHaveProperty('brokerPort');
        expect(
          new Set([first.state.javaPort, first.state.harnessPort]).size,
        ).toBe(2);
        expect(
          JSON.parse(
            await readFile(path.join(directory, 'state.json'), 'utf8'),
          ),
        ).toEqual(first.state);
        expect(
          new Set([
            first.state.publicToken,
            first.state.harnessToken,
            first.state.brokerToken,
            first.state.signingKey,
            first.state.writerBindingKey,
            first.state.runtimeCredentialKey,
          ]).size,
        ).toBe(6);
        await expect(openManagedLocalState(directory)).rejects.toThrow(
          'already in use',
        );
      } finally {
        await first.release();
      }
      const second = await openManagedLocalState(directory);
      try {
        expect(second.state).toEqual(first.state);
      } finally {
        await second.release();
      }
    });

    it('accepts schema 1 state with a legacy broker port without using or rewriting it', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      await first.release();
      const statePath = path.join(directory, 'state.json');
      const current = JSON.parse(await readFile(statePath, 'utf8')) as Record<
        string,
        unknown
      >;
      const legacy = { ...current, brokerPort: current['javaPort'] };
      await writeFile(statePath, `${JSON.stringify(legacy, null, 2)}\n`, {
        mode: 0o600,
      });

      const reopened = await openManagedLocalState(directory);
      try {
        expect(reopened.state).toEqual(current);
        expect(reopened.state).not.toHaveProperty('brokerPort');
      } finally {
        await reopened.release();
      }
      expect(JSON.parse(await readFile(statePath, 'utf8'))).toEqual(legacy);
    });

    it('does not replace corrupted or missing state alongside persisted data', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      await first.release();
      const statePath = path.join(directory, 'state.json');
      const original = await readFile(statePath, 'utf8');
      await writeFile(statePath, '{"schemaVersion":1}', { mode: 0o600 });
      await expect(openManagedLocalState(directory)).rejects.toThrow(
        'Invalid local state',
      );
      expect(await readFile(statePath, 'utf8')).toBe('{"schemaVersion":1}');
      await writeFile(statePath, original, { mode: 0o600 });
      await rm(statePath);
      await expect(openManagedLocalState(directory)).rejects.toThrow(
        'restore the original',
      );
      await expect(stat(statePath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects public credential files and symbolic-link data directories', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      await first.release();
      await chmod(path.join(directory, 'state.json'), 0o644);
      await expect(openManagedLocalState(directory)).rejects.toThrow(
        'mode 0600',
      );
      const link = path.join(temporary, 'link');
      await symlink(directory, link);
      await expect(openManagedLocalState(link)).rejects.toThrow(
        'symbolic link',
      );
    });

    it('creates a pre-upgrade snapshot on version change and records readiness separately from state.json', async () => {
      const directory = path.join(temporary, 'upgrade-data');
      const first = await openManagedLocalState(directory, {
        cliVersion: '0.29.0',
        runtimeFingerprint: 'sha256:v1',
      });
      expect(first.storageBackup.backupCreated).toBe(false);
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-V1-DB'),
        { mode: 0o600 },
      );
      await first.markStartupReady();
      const stateBeforeUpgrade = await readFile(
        path.join(directory, 'state.json'),
        'utf8',
      );
      await first.release();

      const upgraded = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
        runtimeFingerprint: 'sha256:v2',
      });
      expect(upgraded.storageBackup.backupCreated).toBe(true);
      expect(upgraded.storageBackup.backupReason).toBe('version-upgrade');
      expect(upgraded.storageBackup.backupPath).toBeDefined();
      expect(await readFile(path.join(directory, 'state.json'), 'utf8')).toBe(
        stateBeforeUpgrade,
      );
      await upgraded.markStartupReady();
      await upgraded.release();

      const sameVersion = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
        runtimeFingerprint: 'sha256:v2',
      });
      expect(sameVersion.storageBackup.backupCreated).toBe(false);
      await sameVersion.release();
    });

    it('triggers a runtime-change snapshot when serverJarPath bytes change under the same CLI version', async () => {
      const directory = path.join(temporary, 'runtime-jar-data');
      const jarPath = path.join(temporary, 'server.jar');
      await writeFile(jarPath, Buffer.from('JAR-BUILD-1'), { mode: 0o600 });

      const first = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
        serverJarPath: jarPath,
      });
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-RUNTIME-TEST'),
        { mode: 0o600 },
      );
      await first.markStartupReady();
      await first.release();

      // Same JAR bytes under same CLI version takes no snapshot.
      const unchanged = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
        serverJarPath: jarPath,
      });
      expect(unchanged.storageBackup.backupCreated).toBe(false);
      await unchanged.release();

      // Rewriting server.jar triggers runtime-change backup.
      await writeFile(jarPath, Buffer.from('JAR-BUILD-2-RECOMPILED'), {
        mode: 0o600,
      });
      const rebuilt = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
        serverJarPath: jarPath,
      });
      expect(rebuilt.storageBackup.backupCreated).toBe(true);
      expect(rebuilt.storageBackup.backupReason).toBe('runtime-change');
      expect(rebuilt.storageBackup.backupPath).toBeDefined();
      await rebuilt.release();
    });

    it('skips database/ in MySQL mode and refuses cross-backend or cross-catalog data directory reuse', async () => {
      const mysqlDir = path.join(temporary, 'mysql-data');
      const mysqlA = {
        engine: 'mysql' as const,
        url: 'jdbc:mysql://127.0.0.1:3306/qwen_a',
        username: 'qwen',
        password: 'pw',
        displayTarget: 'mysql://127.0.0.1:3306/qwen_a',
        passwordSourceConfigured: true,
      };
      const mysqlB = {
        engine: 'mysql' as const,
        url: 'jdbc:mysql://127.0.0.1:3306/qwen_b',
        username: 'qwen',
        password: 'pw',
        displayTarget: 'mysql://127.0.0.1:3306/qwen_b',
        passwordSourceConfigured: true,
      };

      const opened = await openManagedLocalState(mysqlDir, {
        cliVersion: '0.31.0',
        database: mysqlA,
      });
      expect(opened.storageBackup.backupCreated).toBe(false);
      await expect(
        stat(path.join(opened.directory, 'database')),
      ).rejects.toThrow();
      const binding = await readManagedLocalStorageMeta(mysqlDir);
      expect(binding.corrupt).toBe(false);
      expect(binding.meta).toMatchObject({
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/qwen_a',
      });
      const meta = await opened.markStartupReady();
      expect(meta.databaseEngine).toBe('mysql');
      expect(meta.databaseTarget).toBe('mysql://127.0.0.1:3306/qwen_a');
      await opened.release();

      // Reopening with same MySQL target succeeds.
      const reopened = await openManagedLocalState(mysqlDir, {
        cliVersion: '0.31.0',
        database: mysqlA,
      });
      await reopened.release();

      // Switching to H2 on a MySQL-bound directory is rejected without creating database/.
      await expect(
        openManagedLocalState(mysqlDir, { cliVersion: '0.31.0' }),
      ).rejects.toThrow(/bound to MySQL/u);
      await expect(stat(path.join(mysqlDir, 'database'))).rejects.toThrow();

      // Switching to a different MySQL catalog on the same directory is rejected.
      await expect(
        openManagedLocalState(mysqlDir, {
          cliVersion: '0.31.0',
          database: mysqlB,
        }),
      ).rejects.toThrow(
        /bound to MySQL database mysql:\/\/127\.0\.0\.1:3306\/qwen_a/u,
      );

      // Opening an existing H2 directory in MySQL mode is rejected.
      const h2Dir = path.join(temporary, 'h2-data');
      const h2 = await openManagedLocalState(h2Dir, { cliVersion: '0.31.0' });
      await writeFile(
        path.join(h2.directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-DATA'),
        { mode: 0o600 },
      );
      await h2.markStartupReady();
      await h2.release();

      await expect(
        openManagedLocalState(h2Dir, {
          cliVersion: '0.31.0',
          database: mysqlA,
        }),
      ).rejects.toThrow(/already belongs to an embedded H2 database/u);
    });

    it('opens a MySQL-backed state in a directory whose name contains a semicolon', async () => {
      const mysqlDir = path.join(temporary, 'mysql;data');
      const mysql = {
        engine: 'mysql' as const,
        url: 'jdbc:mysql://127.0.0.1:3306/qwen_semi',
        username: 'qwen',
        password: 'pw',
        displayTarget: 'mysql://127.0.0.1:3306/qwen_semi',
        passwordSourceConfigured: true,
      };
      const opened = await openManagedLocalState(mysqlDir, {
        cliVersion: '0.31.0',
        database: mysql,
      });
      await opened.release();
      const binding = await readManagedLocalStorageMeta(mysqlDir);
      expect(binding.corrupt).toBe(false);
      expect(binding.meta).toMatchObject({
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/qwen_semi',
      });
    });

    it('rejects H2 startup in a directory whose name contains a semicolon', async () => {
      await expect(
        openManagedLocalState(path.join(temporary, 'h2;data'), {
          cliVersion: '0.31.0',
        }),
      ).rejects.toThrow('cannot contain ";"');
    });

    it('refuses ambiguous recovery from corrupt storage metadata without H2 files', async () => {
      const corruptDir = path.join(temporary, 'corrupt-meta-data');
      const created = await openManagedLocalState(corruptDir, {
        cliVersion: '0.31.0',
      });
      await created.release();
      await writeFile(
        path.join(corruptDir, 'storage-meta.json'),
        '{"schemaVersion":1,"databaseEngine":"mysql"',
        { mode: 0o600 },
      );

      const mysql = {
        engine: 'mysql' as const,
        url: 'jdbc:mysql://127.0.0.1:3306/qwen_a',
        username: 'qwen',
        password: 'pw',
        displayTarget: 'mysql://127.0.0.1:3306/qwen_a',
        passwordSourceConfigured: true,
      };
      await expect(
        openManagedLocalState(corruptDir, { cliVersion: '0.31.0' }),
      ).rejects.toThrow(/corrupt and no embedded H2 database files/u);
      await expect(
        openManagedLocalState(corruptDir, {
          cliVersion: '0.31.0',
          database: mysql,
        }),
      ).rejects.toThrow(/is corrupt/u);
    });

    it('expands leading tilde paths against HOME instead of resolving them inside cwd', async () => {
      const fakeHome = path.join(temporary, 'home');
      await mkdir(fakeHome, { recursive: true });
      vi.stubEnv('HOME', fakeHome);
      const canonicalHome = await realpath(fakeHome);

      expect(resolveManagedLocalDataDirectory('~/.qwen-managed-local')).toBe(
        path.join(fakeHome, '.qwen-managed-local'),
      );
      const opened = await openManagedLocalState('~/.qwen-managed-local', {
        cliVersion: '0.30.5',
      });
      try {
        expect(opened.directory).toBe(
          path.join(canonicalHome, '.qwen-managed-local'),
        );
        expect(opened.ambientGitAncestors).toEqual([]);
      } finally {
        await opened.release();
      }
    });

    it('rejects project Git worktrees before creating the target directory and reports the hit .git path', async () => {
      const project = path.join(temporary, 'project');
      await mkdir(project, { recursive: true });
      await runGit(project, ['init', '-q']);
      const canonicalProject = await realpath(project);
      const nestedTarget = path.join(project, 'nested', 'managed-data');

      await expect(
        openManagedLocalState(nestedTarget, { cliVersion: '0.30.5' }),
      ).rejects.toThrow(
        `Managed data directory "${path.join(canonicalProject, 'nested', 'managed-data')}" must be outside every Git worktree (found "${path.join(canonicalProject, '.git')}").`,
      );
      await expect(stat(path.join(project, 'nested'))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      const parentLink = path.join(temporary, 'link-to-project');
      await symlink(project, parentLink);
      await expect(
        openManagedLocalState(path.join(parentLink, 'linked-sub'), {
          cliVersion: '0.30.5',
        }),
      ).rejects.toThrow(path.join(canonicalProject, '.git'));
      await expect(
        stat(path.join(project, 'linked-sub')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects home and Qwen home roots as data directories and .git metadata paths', async () => {
      const plainHome = path.join(temporary, 'home-reserved-plain');
      await mkdir(plainHome, { recursive: true });
      vi.stubEnv('HOME', plainHome);
      vi.stubEnv('QWEN_HOME', '');
      await expect(
        openManagedLocalState('~', { cliVersion: '0.30.5' }),
      ).rejects.toThrow('cannot be the home or Qwen home directory itself');
      await expect(
        stat(path.join(plainHome, 'state.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await mkdir(path.join(plainHome, '.qwen'), { recursive: true });
      await expect(
        openManagedLocalState('~/.qwen', { cliVersion: '0.30.5' }),
      ).rejects.toThrow('cannot be the home or Qwen home directory itself');

      const fakeHome = path.join(temporary, 'home-reserved-git');
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q']);
      await mkdir(path.join(fakeHome, '.qwen'), { recursive: true });
      vi.stubEnv('HOME', fakeHome);
      await expect(
        openManagedLocalState('~/.qwen', { cliVersion: '0.30.5' }),
      ).rejects.toThrow('cannot be the home or Qwen home directory itself');
      await expect(
        openManagedLocalState(path.join(fakeHome, '.git', 'managed-local'), {
          cliVersion: '0.30.5',
        }),
      ).rejects.toThrow('cannot be inside a .git metadata directory');
      await runGit(path.join(fakeHome, '.qwen'), ['init', '-q']);
      await expect(
        openManagedLocalState(
          path.join(fakeHome, '.qwen', '.git', 'managed-local'),
          { cliVersion: '0.30.5' },
        ),
      ).rejects.toThrow('cannot be inside a .git metadata directory');

      const backupOpened = await openManagedLocalState(
        path.join(fakeHome, '.git-backup'),
        { cliVersion: '0.30.5' },
      );
      await backupOpened.release();
    });

    it('rejects a data directory containing the GIT_CEILING_DIRECTORIES path list delimiter', async () => {
      const fakeHome = path.join(temporary, 'home-delimiter');
      await mkdir(fakeHome, { recursive: true });
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const target = path.join(fakeHome, `.qwen${path.delimiter}backup`);
      await expect(
        openManagedLocalState(target, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('cannot contain');
      await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('allows untracked default and tilde data directories under an ambient $HOME/.git and isolates them with .gitignore', async () => {
      const fakeHome = path.join(temporary, 'home-with-git');
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q']);
      await writeFile(path.join(fakeHome, '.gitignore'), '!.qwen/**\n!*\n');
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const canonicalHome = await realpath(fakeHome);

      const defaultOpened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      try {
        expect(defaultOpened.directory).toBe(
          path.join(canonicalHome, '.qwen', 'managed-local'),
        );
        expect(defaultOpened.ambientGitAncestors).toEqual([canonicalHome]);
        const gitignorePath = path.join(defaultOpened.directory, '.gitignore');
        expect((await stat(gitignorePath)).mode & 0o777).toBe(0o600);
        expect(await readFile(gitignorePath, 'utf8')).toContain('\n*\n');

        await runGit(fakeHome, ['add', '-A']);
        expect(
          await runGit(fakeHome, ['ls-files', '--', '.qwen/managed-local']),
        ).toBe('');

        // Real git discovery under managed workspaces stops at GIT_CEILING_DIRECTORIES
        // instead of climbing out to $HOME/.git, while nested project repos still work.
        const javaEnv = managedLocalJavaEnvironment(
          defaultOpened.state,
          defaultOpened.directory,
          {
            java: '/package/jre/bin/java',
            serverJar: '/package/server.jar',
            cliEntry: '/package/cli.js',
          },
        );
        const workspaceChild = path.join(
          defaultOpened.directory,
          'workspaces',
          'ws-1',
        );
        await mkdir(workspaceChild, { recursive: true });
        await expect(
          execFileAsync(
            'git',
            ['-C', workspaceChild, 'rev-parse', '--show-toplevel'],
            {
              env: {
                PATH: process.env['PATH'],
                GIT_CEILING_DIRECTORIES: javaEnv['GIT_CEILING_DIRECTORIES'],
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_TERMINAL_PROMPT: '0',
                LC_ALL: 'C',
              },
            },
          ),
        ).rejects.toThrow(/not a git repository/u);

        const nestedProjectSubdir = path.join(fakeHome, 'git', 'app', 'src');
        await mkdir(nestedProjectSubdir, { recursive: true });
        await runGit(path.join(fakeHome, 'git', 'app'), ['init', '-q']);
        const { stdout: projectTop } = await execFileAsync(
          'git',
          ['-C', nestedProjectSubdir, 'rev-parse', '--show-toplevel'],
          {
            env: {
              PATH: process.env['PATH'],
              GIT_CEILING_DIRECTORIES: javaEnv['GIT_CEILING_DIRECTORIES'],
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_TERMINAL_PROMPT: '0',
              LC_ALL: 'C',
            },
          },
        );
        expect(await realpath(projectTop.trim())).toBe(
          await realpath(path.join(fakeHome, 'git', 'app')),
        );
      } finally {
        await defaultOpened.release();
      }

      // Explicit ~/.qwen-managed-local also succeeds under $HOME/.git.
      const explicitOpened = await openManagedLocalState(
        '~/.qwen-managed-local',
        { cliVersion: '0.30.5' },
      );
      try {
        expect(explicitOpened.directory).toBe(
          path.join(canonicalHome, '.qwen-managed-local'),
        );
        expect(explicitOpened.ambientGitAncestors).toEqual([canonicalHome]);
      } finally {
        await explicitOpened.release();
      }

      // Exact $HOME root and nested project repositories under $HOME/.git remain rejected.
      await expect(
        openManagedLocalState('~', { cliVersion: '0.30.5' }),
      ).rejects.toThrow('outside every Git worktree');

      const nestedRepo = path.join(fakeHome, 'git', 'qwen-code');
      await mkdir(nestedRepo, { recursive: true });
      await runGit(nestedRepo, ['init', '-q']);
      const canonicalNestedRepo = await realpath(nestedRepo);
      await expect(
        openManagedLocalState(path.join(nestedRepo, 'data'), {
          cliVersion: '0.30.5',
        }),
      ).rejects.toThrow(path.join(canonicalNestedRepo, '.git'));
      await expect(stat(path.join(nestedRepo, 'data'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('repairs tampered, equal-length, or readable .gitignore files on reopen under ambient $HOME/.git', async () => {
      const fakeHome = path.join(temporary, 'home-gitignore-tamper');
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q']);
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const first = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      const gitignorePath = path.join(first.directory, '.gitignore');
      await first.release();
      await writeFile(gitignorePath, '*\n!state.json\n', { mode: 0o600 });
      const reopened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      try {
        const repaired = await readFile(gitignorePath, 'utf8');
        expect(repaired).not.toContain('!state.json');
        expect(repaired).toContain('\n*\n');
      } finally {
        await reopened.release();
      }

      const canonicalIgnore = await readFile(gitignorePath, 'utf8');
      await chmod(gitignorePath, 0o644);
      const modeReopened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      try {
        expect((await stat(gitignorePath)).mode & 0o777).toBe(0o600);
      } finally {
        await modeReopened.release();
      }

      const equalLengthRewrite = canonicalIgnore.replace(
        'do not commit',
        'DO NOT COMMIT',
      );
      expect(Buffer.byteLength(equalLengthRewrite)).toBe(
        Buffer.byteLength(canonicalIgnore),
      );
      await writeFile(gitignorePath, equalLengthRewrite, { mode: 0o600 });
      const contentReopened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      try {
        expect(await readFile(gitignorePath, 'utf8')).toBe(canonicalIgnore);
        expect((await stat(gitignorePath)).mode & 0o777).toBe(0o600);
      } finally {
        await contentReopened.release();
      }
    });

    it('rejects staged data and prints a working unstaging remediation', async () => {
      const fakeHome = path.join(temporary, 'home-git-staged');
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q']);
      await configureGitIdentity(fakeHome);
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();

      await runGit(fakeHome, ['add', '-f', '.qwen/managed-local/state.json']);
      const stagedError = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      }).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(stagedError?.message).toContain('contains files tracked by');
      expect(stagedError?.message).toContain(
        'Remove them from the Git index (for example, git -C "',
      );
      expect(stagedError?.message).toContain('rm -r --cached --');
      expect(stagedError?.message).not.toContain('commit -m');

      await runRemediationCommand(fakeHome, stagedError!.message);
      const recovered = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await recovered.release();
    });

    it('rejects committed tracked data, prints an executable rm-and-commit removal, and still rejects reachable history', async () => {
      const fakeHome = path.join(temporary, 'home-git-committed');
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q']);
      await configureGitIdentity(fakeHome);
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();

      await runGit(fakeHome, ['add', '-f', '.qwen/managed-local/state.json']);
      await runGit(fakeHome, ['commit', '-q', '-m', 'Track managed data']);
      const trackedError = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      }).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(trackedError?.message).toContain('contains files tracked by');
      expect(trackedError?.message).toContain(
        'Remove them from Git tracking and commit the removal (for example, git -C "',
      );
      expect(trackedError?.message).toContain('rm -r --cached --');
      expect(trackedError?.message).toContain(
        'commit -m "Untrack managed local data"',
      );
      expect(trackedError?.message).toContain(
        'Removing current tracking does not erase reachable history',
      );

      await runRemediationCommand(fakeHome, trackedError!.message);
      expect(
        await runGit(fakeHome, ['ls-files', '--', '.qwen/managed-local']),
      ).toBe('');
      expect(
        await runGit(fakeHome, ['ls-tree', '-r', '--name-only', 'HEAD']),
      ).not.toContain('.qwen');
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('in reachable Git history');
    });

    it('rejects HEAD-only tracked data, prints an executable commit-only removal, and still rejects reachable history', async () => {
      const fakeHome = path.join(temporary, 'home-git-head-only');
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q']);
      await configureGitIdentity(fakeHome);
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();

      await runGit(fakeHome, ['add', '-f', '.qwen/managed-local/state.json']);
      await runGit(fakeHome, ['commit', '-q', '-m', 'Track managed data']);
      await runGit(fakeHome, [
        'rm',
        '-r',
        '--cached',
        '--',
        '.qwen/managed-local',
      ]);
      const headTrackedError = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      }).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(headTrackedError?.message).toContain('contains files tracked by');
      expect(headTrackedError?.message).toContain(
        ' in HEAD. Remove them from Git tracking and commit the removal (for example, git -C "',
      );
      expect(headTrackedError?.message).not.toContain('rm -r --cached');
      expect(headTrackedError?.message).toContain(
        'commit -m "Untrack managed local data"',
      );
      expect(headTrackedError?.message).toContain(
        'Removing current tracking does not erase reachable history',
      );

      await runRemediationCommand(fakeHome, headTrackedError!.message);
      expect(
        await runGit(fakeHome, ['ls-tree', '-r', '--name-only', 'HEAD']),
      ).not.toContain('.qwen');
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('in reachable Git history');
    });

    it('rejects data tracked only in another branch, tag, or remote ref', async () => {
      const cases = {
        branch: 'refs/heads/old',
        tag: 'refs/tags/old',
        remote: 'refs/remotes/origin/old',
      } as const;
      for (const kind of Object.keys(cases) as Array<keyof typeof cases>) {
        const fakeHome = path.join(temporary, `home-git-other-${kind}`);
        await mkdir(fakeHome, { recursive: true });
        await runGit(fakeHome, ['init', '-q']);
        await configureGitIdentity(fakeHome);
        vi.stubEnv('HOME', fakeHome);
        vi.stubEnv('QWEN_HOME', '');
        const opened = await openManagedLocalState(undefined, {
          cliVersion: '0.30.5',
        });
        await opened.release();

        await runGit(fakeHome, ['add', '-f', '.qwen/managed-local/state.json']);
        await runGit(fakeHome, ['commit', '-q', '-m', 'Track managed data']);
        const trackedCommit = (
          await runGit(fakeHome, ['rev-parse', 'HEAD'])
        ).trim();
        if (kind === 'branch') {
          await runGit(fakeHome, ['branch', 'old', trackedCommit]);
        } else if (kind === 'tag') {
          await runGit(fakeHome, [
            'tag',
            '-a',
            'old',
            trackedCommit,
            '-m',
            'old tracking',
          ]);
        } else {
          await runGit(fakeHome, [
            'update-ref',
            'refs/remotes/origin/old',
            trackedCommit,
          ]);
        }
        await runGit(fakeHome, [
          'rm',
          '-r',
          '--cached',
          '--',
          '.qwen/managed-local',
        ]);
        await runGit(fakeHome, ['commit', '-q', '-m', 'Untrack managed data']);

        await expect(
          openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
        ).rejects.toThrow(`in ${cases[kind]}`);
      }
    });

    it('rejects data tracked in ancestor history, ORIG_HEAD, or FETCH_HEAD', async () => {
      const fakeHome = path.join(temporary, 'home-git-history');
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q']);
      await configureGitIdentity(fakeHome);
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();
      await runGit(fakeHome, ['add', '-f', '.qwen/managed-local/state.json']);
      await runGit(fakeHome, ['commit', '-q', '-m', 'Track managed data']);
      const trackedCommit = (
        await runGit(fakeHome, ['rev-parse', 'HEAD'])
      ).trim();
      await runGit(fakeHome, [
        'rm',
        '-r',
        '--cached',
        '--',
        '.qwen/managed-local',
      ]);
      await runGit(fakeHome, ['commit', '-q', '-m', 'Untrack managed data']);

      const historyError = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      }).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(historyError?.message).toContain('in reachable Git history');

      await runGit(fakeHome, ['update-ref', 'ORIG_HEAD', trackedCommit]);
      const origHeadError = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      }).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(origHeadError?.message).toContain('in ORIG_HEAD');

      const fetchHome = path.join(temporary, 'home-git-fetch-head');
      await mkdir(fetchHome, { recursive: true });
      await runGit(fetchHome, ['init', '-q']);
      vi.stubEnv('HOME', fetchHome);
      const sourceRepo = path.join(temporary, 'fetch-source');
      await mkdir(path.join(sourceRepo, '.qwen', 'managed-local'), {
        recursive: true,
      });
      await writeFile(
        path.join(sourceRepo, '.qwen', 'managed-local', 'state.json'),
        'tracked source state\n',
      );
      await runGit(sourceRepo, ['init', '-q']);
      await configureGitIdentity(sourceRepo);
      await runGit(sourceRepo, ['add', '-f', '.qwen/managed-local/state.json']);
      await runGit(sourceRepo, ['commit', '-q', '-m', 'Tracked source']);
      await runGit(fetchHome, ['fetch', '-q', '--no-tags', sourceRepo, 'HEAD']);
      const fetchHeadError = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      }).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(fetchHeadError?.message).toContain('in FETCH_HEAD');
    });

    it('allows ambient home repositories with non-tree refs such as blob tags', async () => {
      const fakeHome = path.join(temporary, 'home-git-blob-tag');
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q']);
      await configureGitIdentity(fakeHome);
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      await writeFile(path.join(fakeHome, 'blob-source.txt'), 'blob content\n');
      const blob = (
        await runGit(fakeHome, ['hash-object', '-w', 'blob-source.txt'])
      ).trim();
      await runGit(fakeHome, ['update-ref', 'refs/tags/blobtag', blob]);

      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();
    });

    it('rejects HEAD-tracked data when the Git index is missing', async () => {
      const fakeHome = path.join(temporary, 'home-git-missing-index');
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q']);
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();
      await runGit(fakeHome, ['add', '-f', '.qwen/managed-local/state.json']);
      await runGit(fakeHome, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-q',
        '-m',
        'Track managed data',
      ]);
      await rm(path.join(fakeHome, '.git', 'index'), { force: true });
      const missingIndexError = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      }).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(missingIndexError?.message).toContain('contains files tracked by');
      expect(missingIndexError?.message).toContain(
        ' in HEAD, but the Git index is missing.',
      );
      expect(missingIndexError?.message).toContain('reset');
      expect(missingIndexError?.message).not.toContain(
        'commit -m "Untrack managed local data"',
      );
      expect(missingIndexError?.message).toContain(
        'Removing current tracking does not erase reachable history',
      );
    });

    it('fails closed when git is unavailable and .git has HEAD or index', async () => {
      const emptyBin = path.join(temporary, 'empty-bin');
      await mkdir(emptyBin, { recursive: true });
      vi.stubEnv('PATH', emptyBin);
      vi.stubEnv('QWEN_HOME', '');

      const emptyHome = path.join(temporary, 'home-empty-git-no-git');
      await mkdir(path.join(emptyHome, '.git'), { recursive: true });
      vi.stubEnv('HOME', emptyHome);
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();

      const headHome = path.join(temporary, 'home-head-git-no-git');
      await mkdir(path.join(headHome, '.git'), { recursive: true });
      await writeFile(
        path.join(headHome, '.git', 'HEAD'),
        'ref: refs/heads/main\n',
      );
      vi.stubEnv('HOME', headHome);
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('could not be verified as untracked');
    });

    it('allows untracked default data under a real ~/.qwen/.git but refuses symlinked ~/.qwen repos and project QWEN_HOME', async () => {
      const fakeHome = path.join(temporary, 'home-qwen-git');
      const realQwen = path.join(fakeHome, '.qwen');
      await mkdir(realQwen, { recursive: true });
      await runGit(realQwen, ['init', '-q']);
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const canonicalRealQwen = await realpath(realQwen);

      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      try {
        expect(opened.directory).toBe(
          path.join(canonicalRealQwen, 'managed-local'),
        );
        expect(opened.ambientGitAncestors).toEqual([canonicalRealQwen]);
        expect(
          await readFile(path.join(opened.directory, '.gitignore'), 'utf8'),
        ).toContain('\n*\n');
      } finally {
        await opened.release();
      }

      // Symlinking ~/.qwen into an external dotfiles repository is still rejected.
      const symlinkHome = path.join(temporary, 'home-symlink-qwen');
      const externalRepo = path.join(temporary, 'dotfiles-qwen');
      await mkdir(symlinkHome, { recursive: true });
      await mkdir(externalRepo, { recursive: true });
      await runGit(externalRepo, ['init', '-q']);
      await symlink(externalRepo, path.join(symlinkHome, '.qwen'));
      vi.stubEnv('HOME', symlinkHome);
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('outside every Git worktree');

      // Pointing QWEN_HOME at a project repository is also rejected.
      const projectRepo = path.join(temporary, 'project-qwen-home');
      await mkdir(projectRepo, { recursive: true });
      await runGit(projectRepo, ['init', '-q']);
      vi.stubEnv('QWEN_HOME', projectRepo);
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('outside every Git worktree');
    });

    it('refuses a symlink .gitignore inside an ambient-Git data directory', async () => {
      const fakeHome = path.join(temporary, 'home-symlink-gitignore');
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q']);
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');

      const first = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await first.release();
      const targetFile = path.join(temporary, 'outside-ignore');
      await writeFile(targetFile, '*\n');
      const gitignorePath = path.join(first.directory, '.gitignore');
      await rm(gitignorePath);
      await symlink(targetFile, gitignorePath);

      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('Managed .gitignore must be a private regular file.');
    });

    it('handles an empty non-repository $HOME/.git and rejects a dangling symlink parent', async () => {
      const fakeHome = path.join(temporary, 'home-empty-dotgit');
      await mkdir(path.join(fakeHome, '.git'), { recursive: true });
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const canonicalHome = await realpath(fakeHome);

      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      try {
        expect(opened.ambientGitAncestors).toEqual([canonicalHome]);
        expect(
          await readFile(path.join(opened.directory, '.gitignore'), 'utf8'),
        ).toContain('\n*\n');
      } finally {
        await opened.release();
      }

      const danglingLink = path.join(temporary, 'dangling-parent');
      await symlink(path.join(temporary, 'nonexistent-target'), danglingLink);
      await expect(
        openManagedLocalState(path.join(danglingLink, 'managed-data'), {
          cliVersion: '0.30.5',
        }),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });
  },
);
