/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { resetServeHost, setServeHost } from '@qwen-code/serve/host.js';
import { serveCommand } from '../commands/serve.js';
import {
  buildManagedLocalServeOptionsFromArgv,
  validateManagedLocalFlags,
} from './managed-local-frontdoor-options.js';
import {
  openManagedLocalState,
  resetManagedLocalStorageBeforeStartup,
} from './managed-local-state.js';
import {
  archiveAndResetManagedLocalDatabase,
  diagnoseManagedLocalStartupFailure,
  listManagedLocalBackups,
  prepareManagedLocalStorageForStartup,
  recordManagedLocalStorageReady,
} from './managed-local-storage-doctor.js';
import type { ServeArgs } from './types.js';

let temporary: string | undefined;

afterEach(async () => {
  resetServeHost();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (temporary) {
    await rm(temporary, { recursive: true, force: true });
    temporary = undefined;
  }
});

describe.skipIf(process.platform === 'win32')(
  'Managed local --reset-local-storage safe archive and reset',
  () => {
    it('archives both database and workspaces together while preserving state.json, then allows clean re-open', async () => {
      setServeHost({ getVersion: async () => '0.30.9' });
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-reset-test-'));
      const dataDir = path.join(temporary, 'managed-local');

      const opened = await openManagedLocalState(dataDir, {
        cliVersion: '0.30.9',
      });
      const originalState = opened.state;
      await opened.release();

      const stateBefore = await readFile(
        path.join(dataDir, 'state.json'),
        'utf8',
      );
      const dbBytes = Buffer.from('H2-CORRUPT-OR-MISMATCHED-DB');
      await writeFile(
        path.join(dataDir, 'database', 'managed.mv.db'),
        dbBytes,
        {
          mode: 0o600,
        },
      );
      const wsDir = path.join(dataDir, 'workspaces', 'ws-default-1');
      await mkdir(wsDir, { recursive: true, mode: 0o700 });
      const markerContent = JSON.stringify({
        workspaceId: 'ws-default-1',
        storageId: 'stale-storage-id',
      });
      await writeFile(
        path.join(wsDir, '.qwen-managed-storage.json'),
        markerContent,
        { mode: 0o600 },
      );
      await writeFile(path.join(wsDir, 'notes.txt'), 'keep my notes', {
        mode: 0o600,
      });
      await recordManagedLocalStorageReady(dataDir, {
        cliVersion: '0.30.9',
        now: () => new Date('2026-12-21T01:00:00.000Z'),
      });

      const reset = await resetManagedLocalStorageBeforeStartup(dataDir, {
        now: () => new Date('2026-12-21T02:00:00.000Z'),
      });
      expect(reset.databaseReset).toBe(true);
      expect(reset.workspacesReset).toBe(true);
      expect(reset.archivePath).toBeDefined();
      expect(path.basename(reset.archivePath!)).toMatch(
        /^archived-reset-20261221T020000Z-/u,
      );

      // Both database and workspaces moved into archive, live directories emptied.
      expect(
        await readFile(
          path.join(reset.archivePath!, 'database', 'managed.mv.db'),
        ),
      ).toEqual(dbBytes);
      expect(
        await readFile(
          path.join(
            reset.archivePath!,
            'workspaces',
            'ws-default-1',
            '.qwen-managed-storage.json',
          ),
          'utf8',
        ),
      ).toBe(markerContent);
      expect(
        await readFile(
          path.join(
            reset.archivePath!,
            'workspaces',
            'ws-default-1',
            'notes.txt',
          ),
          'utf8',
        ),
      ).toBe('keep my notes');
      expect(await readdir(path.join(dataDir, 'database'))).toEqual([]);
      expect(await readdir(path.join(dataDir, 'workspaces'))).toEqual([]);

      // state.json is preserved byte-for-byte.
      expect(await readFile(path.join(dataDir, 'state.json'), 'utf8')).toBe(
        stateBefore,
      );

      // Manifest records archivedWorkspaces and is discoverable via listManagedLocalBackups.
      const backups = await listManagedLocalBackups(dataDir);
      const resetBackup = backups.find((b) => b.path === reset.archivePath);
      expect(resetBackup?.manifest.kind).toBe('archived-reset');
      expect(resetBackup?.manifest.archivedWorkspaces).toBe(true);

      // Re-opening after reset preserves installation identity & ports without redundant backup.
      const reopened = await openManagedLocalState(dataDir, {
        cliVersion: '0.30.9',
      });
      expect(reopened.state).toEqual(originalState);
      expect(reopened.storageBackup.backupCreated).toBe(false);
      await reopened.release();
    });

    it('archives orphaned workspaces markers even when database/ is already empty', async () => {
      setServeHost({ getVersion: async () => '0.30.9' });
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-reset-ws-'));
      const dataDir = path.join(temporary, 'managed-local');
      const opened = await openManagedLocalState(dataDir, {
        cliVersion: '0.30.9',
      });
      await opened.release();

      const wsDir = path.join(dataDir, 'workspaces', 'orphan-ws');
      await mkdir(wsDir, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(wsDir, '.qwen-managed-storage.json'),
        '{"orphan":true}',
        { mode: 0o600 },
      );

      const reset = await resetManagedLocalStorageBeforeStartup(dataDir);
      expect(reset.databaseReset).toBe(false);
      expect(reset.workspacesReset).toBe(true);
      expect(reset.archivePath).toBeDefined();
      expect(await readdir(path.join(dataDir, 'workspaces'))).toEqual([]);
      expect(
        await readFile(
          path.join(
            reset.archivePath!,
            'workspaces',
            'orphan-ws',
            '.qwen-managed-storage.json',
          ),
          'utf8',
        ),
      ).toBe('{"orphan":true}');
    });

    it('returns a safe no-op when data directory does not exist yet or has no database/workspaces', async () => {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-reset-noop-'));
      const missingDir = path.join(temporary, 'not-created-yet');
      const missingResult =
        await resetManagedLocalStorageBeforeStartup(missingDir);
      expect(missingResult.archivePath).toBeUndefined();
      expect(missingResult.databaseReset).toBe(false);
      expect(missingResult.workspacesReset).toBe(false);

      setServeHost({ getVersion: async () => '0.30.9' });
      const freshDir = path.join(temporary, 'fresh');
      const opened = await openManagedLocalState(freshDir, {
        cliVersion: '0.30.9',
      });
      await opened.release();
      const emptyResult = await resetManagedLocalStorageBeforeStartup(freshDir);
      expect(emptyResult.archivePath).toBeUndefined();
      expect(emptyResult.databaseReset).toBe(false);
      expect(emptyResult.workspacesReset).toBe(false);

      // Corrupt storage-meta.json on an otherwise empty data dir is archived and repaired so reopen succeeds.
      await writeFile(
        path.join(freshDir, 'storage-meta.json'),
        '{corrupt-json',
        { mode: 0o600 },
      );
      const repaired = await resetManagedLocalStorageBeforeStartup(freshDir);
      expect(repaired.archivePath).toBeDefined();
      expect(repaired.databaseReset).toBe(false);
      expect(repaired.workspacesReset).toBe(false);
      const reopenedAfterRepair = await openManagedLocalState(freshDir, {
        cliVersion: '0.30.9',
      });
      await reopenedAfterRepair.release();
    });

    it('fails closed on MySQL-bound directory, symlinked workspaces, active harnessPort, or missing state.json', async () => {
      setServeHost({ getVersion: async () => '0.30.9' });
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-reset-guards-'),
      );

      // 1. MySQL-bound directory refused.
      const mysqlDir = path.join(temporary, 'mysql-data');
      await mkdir(mysqlDir, { mode: 0o700 });
      await prepareManagedLocalStorageForStartup(mysqlDir, {
        cliVersion: '0.30.9',
        databaseEngine: 'mysql',
        databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed',
      });
      await expect(
        archiveAndResetManagedLocalDatabase(mysqlDir),
      ).rejects.toThrow(/bound to an external MySQL database/u);

      // 2. Non-empty directory missing state.json refused.
      const noStateDir = path.join(temporary, 'no-state');
      await mkdir(path.join(noStateDir, 'database'), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        path.join(noStateDir, 'database', 'managed.mv.db'),
        'data',
        { mode: 0o600 },
      );
      await expect(
        resetManagedLocalStorageBeforeStartup(noStateDir),
      ).rejects.toThrow(/Managed data has no state\.json/u);

      // 3. Symlinked workspaces refused.
      const symlinkDir = path.join(temporary, 'symlink-ws');
      const opened = await openManagedLocalState(symlinkDir, {
        cliVersion: '0.30.9',
      });
      await opened.release();
      await rm(path.join(symlinkDir, 'workspaces'), {
        recursive: true,
        force: true,
      });
      const outside = path.join(temporary, 'outside-ws');
      await mkdir(outside, { mode: 0o700 });
      await symlink(outside, path.join(symlinkDir, 'workspaces'));
      await expect(
        archiveAndResetManagedLocalDatabase(symlinkDir),
      ).rejects.toThrow(/symbolic link/i);

      // 4. Live listening harnessPort refused.
      const livePortDir = path.join(temporary, 'live-harness-port');
      const openedLive = await openManagedLocalState(livePortDir, {
        cliVersion: '0.30.9',
      });
      await openedLive.release();
      await writeFile(
        path.join(livePortDir, 'database', 'managed.mv.db'),
        'live-db',
        { mode: 0o600 },
      );
      const server = createServer();
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        throw new Error('Failed to bind test port');
      }
      try {
        const stateObj = JSON.parse(
          await readFile(path.join(livePortDir, 'state.json'), 'utf8'),
        ) as Record<string, unknown>;
        stateObj['harnessPort'] = addr.port;
        await writeFile(
          path.join(livePortDir, 'state.json'),
          `${JSON.stringify(stateObj, null, 2)}\n`,
          { mode: 0o600 },
        );
        await expect(
          archiveAndResetManagedLocalDatabase(livePortDir),
        ).rejects.toThrow(/hosted harness appears to be running/i);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('recommends --reset-local-storage in H2 startup failure diagnosis guidance', async () => {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-reset-diag-'));
      const dataDir = path.join(temporary, 'managed-local');
      await mkdir(path.join(dataDir, 'logs'), { recursive: true, mode: 0o700 });
      const logPath = path.join(dataDir, 'logs', 'server.log');
      await writeFile(
        logPath,
        'Migration checksum mismatch for migration version 1\n',
        { mode: 0o600 },
      );
      const diagnosis = await diagnoseManagedLocalStartupFailure({
        dataDirectory: dataDir,
        logPath,
      });
      expect(diagnosis?.kind).toBe('flyway-checksum-mismatch');
      expect(diagnosis?.formattedMessage).toContain(
        'qwen serve --managed --reset-local-storage',
      );
      expect(diagnosis?.formattedMessage).toContain(
        `--managed-data-dir ${dataDir}`,
      );
    });

    it('validates and forwards --reset-local-storage through CLI flags and rejects without --managed', () => {
      const parser = serveCommand.builder as (
        y: ReturnType<typeof yargs>,
      ) => ReturnType<typeof yargs>;
      const build = () => parser(yargs().exitProcess(false));

      expect(
        build().parseSync('--managed --reset-local-storage'),
      ).toMatchObject({
        managed: true,
        'reset-local-storage': true,
      });
      expect(build().parseSync('--managed')['reset-local-storage']).toBe(false);

      expect(() =>
        validateManagedLocalFlags([
          '--managed',
          '--reset-local-storage',
          '--port=0',
        ]),
      ).not.toThrow();
      expect(() =>
        validateManagedLocalFlags([
          '--managed',
          '--managed-only',
          '--reset-local-storage',
          '--port=0',
        ]),
      ).not.toThrow();

      const parsedDefault = build().parseSync(
        '--managed --reset-local-storage --port 0',
      ) as unknown as ServeArgs;
      expect(
        buildManagedLocalServeOptionsFromArgv(parsedDefault).resetLocalStorage,
      ).toBe(true);

      const parsedManagedOnly = build().parseSync(
        '--managed --managed-only --reset-local-storage --port 0',
      ) as unknown as ServeArgs;
      expect(
        buildManagedLocalServeOptionsFromArgv(parsedManagedOnly)
          .resetLocalStorage,
      ).toBe(true);
    });

    it('exits non-zero when --reset-local-storage is passed to serve handler without --managed', async () => {
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        throw new Error(`process.exit(${code}) called`);
      });
      const stderrWrites: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrWrites.push(String(chunk));
        return true;
      });
      const parser = serveCommand.builder as (
        y: ReturnType<typeof yargs>,
      ) => ReturnType<typeof yargs>;
      const argv = parser(yargs().exitProcess(false)).parseSync(
        '--reset-local-storage',
      );
      const handler = serveCommand.handler;
      if (!handler) throw new Error('serve handler missing');

      await expect(
        handler(argv as Parameters<typeof handler>[0]),
      ).rejects.toThrow('process.exit(1) called');
      expect(stderrWrites.join('')).toContain(
        'qwen serve: --reset-local-storage requires --managed.',
      );
    });

    it('rejects corrupt, incomplete, or world-readable state.json before touching database or workspaces', async () => {
      setServeHost({ getVersion: async () => '0.30.9' });
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-reset-bad-state-'),
      );
      const makeDirWithPayload = async (name: string) => {
        const dir = path.join(temporary!, name);
        const opened = await openManagedLocalState(dir, {
          cliVersion: '0.30.9',
        });
        await opened.release();
        await writeFile(
          path.join(dir, 'database', 'managed.mv.db'),
          'live-db',
          {
            mode: 0o600,
          },
        );
        await mkdir(path.join(dir, 'workspaces', 'ws-1'), {
          recursive: true,
          mode: 0o700,
        });
        await writeFile(
          path.join(dir, 'workspaces', 'ws-1', 'keep.txt'),
          'keep',
          { mode: 0o600 },
        );
        return dir;
      };

      // 1. Truncated JSON ("{") must fail before creating backups or moving live files.
      const truncatedDir = await makeDirWithPayload('truncated');
      await writeFile(path.join(truncatedDir, 'state.json'), '{', {
        mode: 0o600,
      });
      await expect(
        resetManagedLocalStorageBeforeStartup(truncatedDir),
      ).rejects.toThrow();
      expect(
        await readFile(
          path.join(truncatedDir, 'database', 'managed.mv.db'),
          'utf8',
        ),
      ).toBe('live-db');
      expect(
        await readFile(
          path.join(truncatedDir, 'workspaces', 'ws-1', 'keep.txt'),
          'utf8',
        ),
      ).toBe('keep');
      expect((await readdir(truncatedDir)).includes('backups')).toBe(false);

      // 2. Incomplete JSON missing required fields must fail before modifying live files.
      const incompleteDir = await makeDirWithPayload('incomplete');
      await writeFile(
        path.join(incompleteDir, 'state.json'),
        JSON.stringify({ schemaVersion: 1, javaPort: 18421 }),
        { mode: 0o600 },
      );
      await expect(
        resetManagedLocalStorageBeforeStartup(incompleteDir),
      ).rejects.toThrow(/Invalid local state/u);
      expect(
        await readFile(
          path.join(incompleteDir, 'workspaces', 'ws-1', 'keep.txt'),
          'utf8',
        ),
      ).toBe('keep');

      // 3. Permissive state.json mode (0644) must fail before modifying live files.
      const permDir = await makeDirWithPayload('bad-mode');
      await chmod(path.join(permDir, 'state.json'), 0o644);
      await expect(
        resetManagedLocalStorageBeforeStartup(permDir),
      ).rejects.toThrow(/private regular file \(mode 0600\)/u);
      expect(
        await readFile(path.join(permDir, 'database', 'managed.mv.db'), 'utf8'),
      ).toBe('live-db');
    });

    it('refuses to reset workspaces when storage-meta.json is corrupt and no H2 database files exist (MySQL ownership protection)', async () => {
      setServeHost({ getVersion: async () => '0.30.9' });
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-reset-mysql-corrupt-'),
      );
      const dir = path.join(temporary, 'mysql-corrupt');
      const opened = await openManagedLocalState(dir, {
        cliVersion: '0.30.9',
        database: {
          engine: 'mysql',
          url: 'jdbc:mysql://127.0.0.1:3306/qwen_managed',
          username: 'qwen',
          password: 'secret',
          displayTarget: 'mysql://127.0.0.1:3306/qwen_managed',
        },
      });
      await opened.release();
      await mkdir(path.join(dir, 'workspaces', 'ws-mysql'), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        path.join(dir, 'workspaces', 'ws-mysql', 'project.txt'),
        'mysql-owned',
        { mode: 0o600 },
      );
      // Corrupt storage-meta.json; without H2 database files, reset cannot assume ownership.
      await writeFile(path.join(dir, 'storage-meta.json'), '{corrupt', {
        mode: 0o600,
      });

      await expect(resetManagedLocalStorageBeforeStartup(dir)).rejects.toThrow(
        /cannot reset local storage.*corrupt.*confirm.*belongs to H2/iu,
      );
      expect(
        await readFile(
          path.join(dir, 'workspaces', 'ws-mysql', 'project.txt'),
          'utf8',
        ),
      ).toBe('mysql-owned');
      expect(await readFile(path.join(dir, 'storage-meta.json'), 'utf8')).toBe(
        '{corrupt',
      );
      await expect(
        openManagedLocalState(dir, { cliVersion: '0.30.9' }),
      ).rejects.toThrow(/storage metadata.*corrupt/iu);
    });

    it('blocks booting old database with emptied workspaces when reset crashes mid-way in a child process, and allows resuming reset cleanly', async () => {
      setServeHost({ getVersion: async () => '0.30.9' });
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-reset-crash-'));
      const dataDir = path.join(temporary, 'managed-local');
      const opened = await openManagedLocalState(dataDir, {
        cliVersion: '0.30.9',
      });
      const originalState = opened.state;
      await opened.release();

      const originalDb = Buffer.from('ORIGINAL-H2-CONTENT');
      await writeFile(
        path.join(dataDir, 'database', 'managed.mv.db'),
        originalDb,
        { mode: 0o600 },
      );
      const wsDir = path.join(dataDir, 'workspaces', 'ws-important');
      await mkdir(wsDir, { recursive: true, mode: 0o700 });
      await writeFile(path.join(wsDir, 'work.txt'), 'precious-work', {
        mode: 0o600,
      });
      await recordManagedLocalStorageReady(dataDir, {
        cliVersion: '0.30.9',
      });

      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const stateModulePath = path.join(currentDir, 'managed-local-state.ts');
      const cliPackageRoot = path.resolve(currentDir, '..', '..');
      const crashScript = `
        import fsPromises from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        import path from 'node:path';
        const origRename = fsPromises.rename;
        fsPromises.rename = async function (oldPath, newPath, ...rest) {
          const result = await origRename.call(this, oldPath, newPath, ...rest);
          if (
            path.basename(String(oldPath)) === 'workspaces' &&
            path.basename(String(newPath)) === 'workspaces'
          ) {
            process.exit(42);
          }
          return result;
        };
        syncBuiltinESMExports();
        const mod = await import(process.env.TARGET_STATE_MODULE);
        await mod.resetManagedLocalStorageBeforeStartup(process.env.TARGET_DATA_DIR);
      `;
      const child = spawnSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', crashScript],
        {
          cwd: cliPackageRoot,
          env: {
            ...process.env,
            TARGET_STATE_MODULE: stateModulePath,
            TARGET_DATA_DIR: dataDir,
          },
          encoding: 'utf8',
          timeout: 30_000,
        },
      );
      expect(child.status).toBe(42);

      // Simulate stale launcher lock expiration after the hard crash.
      const lockPath = path.join(dataDir, '.launcher.lock');
      const staleTime = new Date(Date.now() - 300_000);
      await utimes(lockPath, staleTime, staleTime).catch(() => {});

      // Marker must exist and block normal startup so old DB never pairs with empty workspaces.
      const entriesAfterCrash = await readdir(dataDir);
      expect(entriesAfterCrash).toContain('.reset-in-progress.json');
      const marker = JSON.parse(
        await readFile(path.join(dataDir, '.reset-in-progress.json'), 'utf8'),
      ) as { archivePath: string };
      expect(
        await readFile(path.join(dataDir, 'database', 'managed.mv.db')),
      ).toEqual(originalDb);
      expect(
        await readFile(
          path.join(
            marker.archivePath,
            'workspaces',
            'ws-important',
            'work.txt',
          ),
          'utf8',
        ),
      ).toBe('precious-work');

      await expect(
        openManagedLocalState(dataDir, { cliVersion: '0.30.9' }),
      ).rejects.toThrow(
        new RegExp(
          `Interrupted local storage reset detected.*${path.basename(marker.archivePath)}`,
          'u',
        ),
      );

      // Modifying or adding files in live database/ after an interrupted reset must fail closed instead of discarding them.
      await writeFile(
        path.join(dataDir, 'database', 'managed.mv.db'),
        Buffer.from('USER-RECOVERED-NEWER-DB'),
        { mode: 0o600 },
      );
      await expect(
        resetManagedLocalStorageBeforeStartup(dataDir),
      ).rejects.toThrow(/live database\/ diverged from archive/u);
      expect(
        await readFile(path.join(dataDir, 'database', 'managed.mv.db'), 'utf8'),
      ).toBe('USER-RECOVERED-NEWER-DB');
      expect(
        await readFile(
          path.join(marker.archivePath, 'database', 'managed.mv.db'),
        ),
      ).toEqual(originalDb);
      // Restore originalDb; an unarchived displaced db dir during resume must also be refused and preserved.
      await writeFile(
        path.join(dataDir, 'database', 'managed.mv.db'),
        originalDb,
        { mode: 0o600 },
      );
      const foreignDisplaced = path.join(dataDir, '.tmp-displaced-db-foreign');
      await mkdir(foreignDisplaced, { mode: 0o700 });
      await writeFile(
        path.join(foreignDisplaced, 'managed.mv.db'),
        'FOREIGN-UNARCHIVED-DB',
        { mode: 0o600 },
      );
      await expect(
        resetManagedLocalStorageBeforeStartup(dataDir),
      ).rejects.toThrow(/does not match archive/u);
      expect(
        await readFile(path.join(foreignDisplaced, 'managed.mv.db'), 'utf8'),
      ).toBe('FOREIGN-UNARCHIVED-DB');
      // Replace with a displaced copy that byte-matches the archive so resume cleans only verified copies.
      await writeFile(
        path.join(foreignDisplaced, 'managed.mv.db'),
        originalDb,
        { mode: 0o600 },
      );

      // Re-running --reset-local-storage resumes using the same archive and commits cleanly.
      const resumed = await resetManagedLocalStorageBeforeStartup(dataDir);
      expect(
        (await readdir(dataDir)).includes('.tmp-displaced-db-foreign'),
      ).toBe(false);
      expect(resumed.archivePath).toBe(marker.archivePath);
      expect(resumed.databaseReset).toBe(true);
      expect(resumed.workspacesReset).toBe(true);
      expect(await readdir(path.join(dataDir, 'database'))).toEqual([]);
      expect(await readdir(path.join(dataDir, 'workspaces'))).toEqual([]);
      expect((await readdir(dataDir)).includes('.reset-in-progress.json')).toBe(
        false,
      );
      expect(
        await readFile(
          path.join(marker.archivePath, 'database', 'managed.mv.db'),
        ),
      ).toEqual(originalDb);
      expect(
        await readFile(
          path.join(
            marker.archivePath,
            'workspaces',
            'ws-important',
            'work.txt',
          ),
          'utf8',
        ),
      ).toBe('precious-work');

      // Normal startup now succeeds with preserved installation identity.
      const reopened = await openManagedLocalState(dataDir, {
        cliVersion: '0.30.9',
      });
      expect(reopened.state).toEqual(originalState);
      await reopened.release();

      // If a crash left only a stale marker after full commit, normal startup cleans it and proceeds.
      await writeFile(
        path.join(dataDir, '.reset-in-progress.json'),
        JSON.stringify({
          schemaVersion: 1,
          archivePath: marker.archivePath,
          startedAt: new Date().toISOString(),
          hadDatabase: true,
          hadWorkspaces: true,
        }),
        { mode: 0o600 },
      );
      const cleaned = await openManagedLocalState(dataDir, {
        cliVersion: '0.30.9',
      });
      await cleaned.release();
      expect((await readdir(dataDir)).includes('.reset-in-progress.json')).toBe(
        false,
      );

      // A marker pointing at a non-reset backup directory must fail closed on both startup and reset.
      const fakePreUpgrade = path.join(
        dataDir,
        'backups',
        'pre-upgrade-20261221T000000Z-aaaa',
      );
      await mkdir(fakePreUpgrade, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(dataDir, '.reset-in-progress.json'),
        JSON.stringify({
          schemaVersion: 1,
          archivePath: fakePreUpgrade,
          startedAt: new Date().toISOString(),
          hadDatabase: true,
          hadWorkspaces: false,
        }),
        { mode: 0o600 },
      );
      await expect(
        openManagedLocalState(dataDir, { cliVersion: '0.30.9' }),
      ).rejects.toThrow(/\.reset-in-progress\.json is corrupt/u);
      await expect(
        resetManagedLocalStorageBeforeStartup(dataDir),
      ).rejects.toThrow(/\.reset-in-progress\.json is corrupt/u);

      // Without a reset marker, an empty database/ paired with .tmp-displaced-db-* from an interrupted swap must fail closed without deleting it.
      await rm(path.join(dataDir, '.reset-in-progress.json'), { force: true });
      const displacedDir = path.join(dataDir, '.tmp-displaced-db-interrupted');
      await mkdir(displacedDir, { mode: 0o700 });
      await writeFile(
        path.join(displacedDir, 'managed.mv.db'),
        'SOLE-COPY-OF-OLD-DB',
        { mode: 0o600 },
      );
      const wsKeepDir = path.join(dataDir, 'workspaces', 'ws-nonempty');
      await mkdir(wsKeepDir, { recursive: true, mode: 0o700 });
      await writeFile(path.join(wsKeepDir, 'keep.txt'), 'keep', {
        mode: 0o600,
      });
      const backupsBeforeDisplaced = await readdir(
        path.join(dataDir, 'backups'),
      );
      await expect(
        resetManagedLocalStorageBeforeStartup(dataDir),
      ).rejects.toThrow(/Interrupted database swap detected/u);
      expect(
        await readFile(path.join(displacedDir, 'managed.mv.db'), 'utf8'),
      ).toBe('SOLE-COPY-OF-OLD-DB');
      expect(await readFile(path.join(wsKeepDir, 'keep.txt'), 'utf8')).toBe(
        'keep',
      );
      expect(await readdir(path.join(dataDir, 'backups'))).toEqual(
        backupsBeforeDisplaced,
      );

      // Clean displacedDir and test real 0500 read-only database/ permissions on non-darwin (non-root):
      // displaced cleanup fails post-commit -> marker & archive stay -> restoring 0700 lets retry finish cleanly.
      // Newer macOS (e.g. 26.x) rejects rename() of a 0500 directory pre-commit with EACCES; macOS post-commit
      // cleanup-failure retention is pinned by the darwin-only chflags uchg test below.
      await rm(displacedDir, { recursive: true, force: true });
      if (process.getuid?.() !== 0 && process.platform !== 'darwin') {
        await writeFile(
          path.join(dataDir, 'database', 'managed.mv.db'),
          'READONLY-DB-BYTES',
          { mode: 0o600 },
        );
        await chmod(path.join(dataDir, 'database'), 0o500);
        try {
          await expect(
            resetManagedLocalStorageBeforeStartup(dataDir),
          ).rejects.toThrow(/EACCES|EPERM/u);
          const entriesAfterReadonly = await readdir(dataDir);
          expect(entriesAfterReadonly).toContain('.reset-in-progress.json');
          const stuckDisplaced = entriesAfterReadonly.find((entry) =>
            entry.startsWith('.tmp-displaced-db-'),
          );
          expect(stuckDisplaced).toBeDefined();
          await expect(
            openManagedLocalState(dataDir, { cliVersion: '0.30.9' }),
          ).rejects.toThrow(/Interrupted local storage reset detected/u);
          await chmod(path.join(dataDir, stuckDisplaced!), 0o700);
          const finished = await resetManagedLocalStorageBeforeStartup(dataDir);
          expect(finished.archivePath).toBeDefined();
          expect(
            await readFile(
              path.join(finished.archivePath!, 'database', 'managed.mv.db'),
              'utf8',
            ),
          ).toBe('READONLY-DB-BYTES');
          const entriesAfterFinish = await readdir(dataDir);
          expect(entriesAfterFinish).not.toContain('.reset-in-progress.json');
          expect(
            entriesAfterFinish.some((entry) =>
              entry.startsWith('.tmp-displaced-db-'),
            ),
          ).toBe(false);
          const okAfterReadonly = await openManagedLocalState(dataDir, {
            cliVersion: '0.30.9',
          });
          await okAfterReadonly.release();
        } finally {
          for (const entry of await readdir(dataDir).catch(
            () => [] as string[],
          )) {
            if (
              entry === 'database' ||
              entry.startsWith('.tmp-displaced-db-')
            ) {
              await chmod(path.join(dataDir, entry), 0o700).catch(() => {});
            }
          }
        }
      }
    });

    it('recovers from partial deletion of own post-commit displaced DB dir while still rejecting modified, added, foreign, pre-commit, or live-DB subsets', async () => {
      setServeHost({ getVersion: async () => '0.30.9' });
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-reset-partial-rm-'),
      );
      const dataDir = path.join(temporary, 'managed-local');
      const opened = await openManagedLocalState(dataDir, {
        cliVersion: '0.30.9',
      });
      await opened.release();

      const mvBytes = Buffer.from('MV-DB-CONTENT-V1');
      const traceBytes = Buffer.from('TRACE-DB-LOG-V1');
      await writeFile(
        path.join(dataDir, 'database', 'managed.mv.db'),
        mvBytes,
        {
          mode: 0o600,
        },
      );
      await writeFile(
        path.join(dataDir, 'database', 'managed.trace.db'),
        traceBytes,
        { mode: 0o600 },
      );

      // Perform a real committed reset first to obtain a valid 2-file archive + committed storage-meta.json.
      const baseReset = await resetManagedLocalStorageBeforeStartup(dataDir);
      expect(baseReset.archivePath).toBeDefined();
      const archivePath = baseReset.archivePath!;
      const ownDisplacedName = '.tmp-displaced-db-own-1111';
      const ownDisplacedDir = path.join(dataDir, ownDisplacedName);
      const markerPath = path.join(dataDir, '.reset-in-progress.json');
      const writeMarker = async (displacedDbName?: string) => {
        await writeFile(
          markerPath,
          JSON.stringify({
            schemaVersion: 1,
            archivePath,
            startedAt: new Date().toISOString(),
            hadDatabase: true,
            hadWorkspaces: false,
            ...(displacedDbName ? { displacedDbName } : {}),
          }),
          { mode: 0o600 },
        );
      };

      // Simulate partial rm: managed.mv.db was already unlinked, only managed.trace.db remains in ownDisplacedDir.
      await mkdir(ownDisplacedDir, { mode: 0o700 });
      await writeFile(
        path.join(ownDisplacedDir, 'managed.trace.db'),
        traceBytes,
        { mode: 0o600 },
      );
      await writeMarker(ownDisplacedName);

      // Negative 1: same-length modified file inside own displaced dir must still be refused.
      await writeFile(
        path.join(ownDisplacedDir, 'managed.trace.db'),
        Buffer.from('TRACE-DB-LOG-X9'),
        { mode: 0o600 },
      );
      await expect(
        resetManagedLocalStorageBeforeStartup(dataDir),
      ).rejects.toThrow(/SHA-256 digest mismatch/u);
      await writeFile(
        path.join(ownDisplacedDir, 'managed.trace.db'),
        traceBytes,
        { mode: 0o600 },
      );

      // Negative 2: unexpected extra file inside own displaced dir must still be refused.
      const extraFile = path.join(ownDisplacedDir, 'unarchived.mv.db');
      await writeFile(extraFile, 'extra', { mode: 0o600 });
      await expect(
        resetManagedLocalStorageBeforeStartup(dataDir),
      ).rejects.toThrow(/unexpected file "unarchived\.mv\.db"/u);
      await rm(extraFile, { force: true });

      // Negative 3: foreign displaced dir name holding a subset must still require exact file count.
      const foreignDir = path.join(dataDir, '.tmp-displaced-db-foreign-9999');
      await mkdir(foreignDir, { mode: 0o700 });
      await writeFile(path.join(foreignDir, 'managed.trace.db'), traceBytes, {
        mode: 0o600,
      });
      await expect(
        resetManagedLocalStorageBeforeStartup(dataDir),
      ).rejects.toThrow(/file count differs/u);
      await rm(foreignDir, { recursive: true, force: true });

      // Negative 4: pre-commit state (storage-meta.json not yet pointing at archivePath) must still reject subset.
      const committedMetaRaw = await readFile(
        path.join(dataDir, 'storage-meta.json'),
        'utf8',
      );
      await writeFile(
        path.join(dataDir, 'storage-meta.json'),
        JSON.stringify({ schemaVersion: 1 }),
        { mode: 0o600 },
      );
      await expect(
        resetManagedLocalStorageBeforeStartup(dataDir),
      ).rejects.toThrow(/file count differs/u);
      await writeFile(
        path.join(dataDir, 'storage-meta.json'),
        committedMetaRaw,
        { mode: 0o600 },
      );

      // Negative 5: live database/ holding only a subset (1 of 2 files) must still require exact match.
      await writeFile(
        path.join(dataDir, 'database', 'managed.trace.db'),
        traceBytes,
        { mode: 0o600 },
      );
      await expect(
        resetManagedLocalStorageBeforeStartup(dataDir),
      ).rejects.toThrow(/live database\/ diverged from archive/u);
      await rm(path.join(dataDir, 'database', 'managed.trace.db'), {
        force: true,
      });

      // Positive 1: committed reset + intact 1-of-2 subset in own displaced dir succeeds and cleans up.
      const recoveredSubset =
        await resetManagedLocalStorageBeforeStartup(dataDir);
      expect(recoveredSubset.archivePath).toBe(archivePath);
      expect((await readdir(dataDir)).includes(ownDisplacedName)).toBe(false);
      expect((await readdir(dataDir)).includes('.reset-in-progress.json')).toBe(
        false,
      );
      expect(
        await readFile(path.join(archivePath, 'database', 'managed.mv.db')),
      ).toEqual(mvBytes);
      expect(
        await readFile(path.join(archivePath, 'database', 'managed.trace.db')),
      ).toEqual(traceBytes);

      // Positive 2: committed reset + empty own displaced dir (all files unlinked, only rmdir failed) also succeeds.
      await mkdir(ownDisplacedDir, { mode: 0o700 });
      await writeMarker(ownDisplacedName);
      const recoveredEmpty =
        await resetManagedLocalStorageBeforeStartup(dataDir);
      expect(recoveredEmpty.archivePath).toBe(archivePath);
      expect((await readdir(dataDir)).includes(ownDisplacedName)).toBe(false);
      expect((await readdir(dataDir)).includes('.reset-in-progress.json')).toBe(
        false,
      );

      // Positive 2b (A5): coexisting matching live database/ AND matching ownDisplacedDir both present -> swaps to a fresh displaced name cleanly without ENOTEMPTY and cleans both after commit.
      await writeFile(
        path.join(dataDir, 'database', 'managed.mv.db'),
        mvBytes,
        {
          mode: 0o600,
        },
      );
      await writeFile(
        path.join(dataDir, 'database', 'managed.trace.db'),
        traceBytes,
        { mode: 0o600 },
      );
      await mkdir(ownDisplacedDir, { mode: 0o700 });
      await writeFile(path.join(ownDisplacedDir, 'managed.mv.db'), mvBytes, {
        mode: 0o600,
      });
      await writeFile(
        path.join(ownDisplacedDir, 'managed.trace.db'),
        traceBytes,
        { mode: 0o600 },
      );
      await writeMarker(ownDisplacedName);
      const recoveredCoexisting =
        await resetManagedLocalStorageBeforeStartup(dataDir);
      expect(recoveredCoexisting.archivePath).toBe(archivePath);
      expect(await readdir(path.join(dataDir, 'database'))).toEqual([]);
      expect((await readdir(dataDir)).includes(ownDisplacedName)).toBe(false);
      expect((await readdir(dataDir)).includes('.reset-in-progress.json')).toBe(
        false,
      );

      // Positive 3 (macOS real chflags uchg reproduction): only managed.trace.db immutable -> managed.mv.db unlinked, trace returns EPERM -> nouchg -> retry finishes & boots.
      if (process.platform === 'darwin') {
        await writeFile(
          path.join(dataDir, 'database', 'managed.mv.db'),
          mvBytes,
          { mode: 0o600 },
        );
        const tracePath = path.join(dataDir, 'database', 'managed.trace.db');
        await writeFile(tracePath, traceBytes, { mode: 0o600 });
        const lockFlag = spawnSync('chflags', ['uchg', tracePath]);
        if (lockFlag.status === 0) {
          let lockedDisplacedTrace: string | undefined;
          try {
            await expect(
              resetManagedLocalStorageBeforeStartup(dataDir),
            ).rejects.toThrow(/EPERM|EACCES/u);
            const entries = await readdir(dataDir);
            expect(entries).toContain('.reset-in-progress.json');
            const marker = JSON.parse(await readFile(markerPath, 'utf8')) as {
              archivePath: string;
              displacedDbName?: string;
            };
            expect(marker.displacedDbName).toBeDefined();
            const displacedPath = path.join(dataDir, marker.displacedDbName!);
            expect(await readdir(displacedPath)).toEqual(['managed.trace.db']);
            lockedDisplacedTrace = path.join(displacedPath, 'managed.trace.db');
            expect(
              spawnSync('chflags', ['nouchg', lockedDisplacedTrace]).status,
            ).toBe(0);
            lockedDisplacedTrace = undefined;
            const afterUchg =
              await resetManagedLocalStorageBeforeStartup(dataDir);
            expect(afterUchg.archivePath).toBe(marker.archivePath);
            expect(
              (await readdir(dataDir)).includes(marker.displacedDbName!),
            ).toBe(false);
            expect(
              (await readdir(dataDir)).includes('.reset-in-progress.json'),
            ).toBe(false);
            const reopenedAfterUchg = await openManagedLocalState(dataDir, {
              cliVersion: '0.30.9',
            });
            await reopenedAfterUchg.release();
          } finally {
            if (lockedDisplacedTrace) {
              spawnSync('chflags', ['nouchg', lockedDisplacedTrace]);
            }
            spawnSync('chflags', ['nouchg', tracePath]);
          }
        }
      }
    });
  },
);
