/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, randomUUID } from 'node:crypto';
import type * as FsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const faultState = vi.hoisted(() => ({
  failRenameToBasename: undefined as string | undefined,
  failRmPathSubstring: undefined as string | undefined,
  failRmBasenameOnce: undefined as string | undefined,
  failRmPathSubstringOnce: undefined as string | undefined,
  failRmPredicateOnce: undefined as
    | ((targetPath: string) => boolean)
    | undefined,
  failLockError: undefined as NodeJS.ErrnoException | undefined,
  compromiseAfterRenameBasename: undefined as string | undefined,
  lockOptions: undefined as
    | { onCompromised?: (error: Error) => void }
    | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: vi.fn(async (oldPath: string, newPath: string) => {
      if (
        faultState.failRenameToBasename &&
        path.basename(String(newPath)) === faultState.failRenameToBasename
      ) {
        const err = Object.assign(
          new Error(`ENOSPC: no space left on device, rename -> ${newPath}`),
          { code: 'ENOSPC' },
        );
        throw err;
      }
      const result = await actual.rename(oldPath, newPath);
      if (
        faultState.compromiseAfterRenameBasename &&
        path.basename(String(newPath)) ===
          faultState.compromiseAfterRenameBasename
      ) {
        faultState.lockOptions?.onCompromised?.(
          new Error('lock stolen by another process'),
        );
      }
      return result;
    }),
    rm: vi.fn(
      async (targetPath: string, options?: Parameters<typeof actual.rm>[1]) => {
        if (
          faultState.failRmBasenameOnce &&
          path.basename(String(targetPath)) === faultState.failRmBasenameOnce
        ) {
          faultState.failRmBasenameOnce = undefined;
          const err = Object.assign(
            new Error(`EIO: i/o error, unlink '${targetPath}'`),
            { code: 'EIO' },
          );
          throw err;
        }
        if (
          faultState.failRmPathSubstringOnce &&
          String(targetPath).includes(faultState.failRmPathSubstringOnce)
        ) {
          faultState.failRmPathSubstringOnce = undefined;
          const err = Object.assign(
            new Error(`EIO: i/o error, unlink '${targetPath}'`),
            { code: 'EIO' },
          );
          throw err;
        }
        if (faultState.failRmPredicateOnce?.(String(targetPath))) {
          faultState.failRmPredicateOnce = undefined;
          const err = Object.assign(
            new Error(`EIO: i/o error, unlink '${targetPath}'`),
            { code: 'EIO' },
          );
          throw err;
        }
        if (
          faultState.failRmPathSubstring &&
          String(targetPath).includes(faultState.failRmPathSubstring)
        ) {
          const err = Object.assign(
            new Error(`EACCES: permission denied, unlink '${targetPath}'`),
            { code: 'EACCES' },
          );
          throw err;
        }
        return actual.rm(targetPath, options);
      },
    ),
  };
});

vi.mock('proper-lockfile', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('proper-lockfile') & {
      default?: typeof import('proper-lockfile');
    }
  >();
  const target = actual.default ?? actual;
  const wrappedLock = vi.fn(async (...args: Parameters<typeof target.lock>) => {
    faultState.lockOptions = args[1] as
      | { onCompromised?: (error: Error) => void }
      | undefined;
    if (faultState.failLockError) {
      throw faultState.failLockError;
    }
    return target.lock(...args);
  });
  return {
    ...actual,
    lock: wrappedLock,
    default: {
      ...target,
      lock: wrappedLock,
    },
  };
});

import { createServer } from 'node:net';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { openManagedLocalState } from './managed-local-state.js';
import {
  archiveAndResetManagedLocalDatabase,
  prepareManagedLocalStorageForStartup,
  recordManagedLocalStorageReady,
  restoreManagedLocalBackup,
} from './managed-local-storage-doctor.js';

let temporary: string | undefined;

afterEach(async () => {
  faultState.failRenameToBasename = undefined;
  faultState.failRmPathSubstring = undefined;
  faultState.failRmBasenameOnce = undefined;
  faultState.failRmPathSubstringOnce = undefined;
  faultState.failRmPredicateOnce = undefined;
  faultState.failLockError = undefined;
  faultState.compromiseAfterRenameBasename = undefined;
  faultState.lockOptions = undefined;
  if (temporary) {
    await rm(temporary, { recursive: true, force: true });
    temporary = undefined;
  }
});

function createValidStateJson(portBase: number): string {
  const hex = () => randomBytes(32).toString('hex');
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      installationId: randomUUID(),
      publicToken: hex(),
      signingKey: hex(),
      harnessToken: hex(),
      brokerToken: hex(),
      writerBindingKey: hex(),
      runtimeCredentialKey: randomBytes(32).toString('base64'),
      capabilityDigest: `sha256:${hex()}`,
      javaPort: portBase,
      harnessPort: portBase + 1,
    },
    null,
    2,
  )}\n`;
}

describe.skipIf(process.platform === 'win32')(
  'managed-local-storage-doctor fault rollback and lock errors',
  () => {
    it('rolls back database swap when restoring state.json or storage-meta.json fails', async () => {
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-rollback-'),
      );
      const directory = path.join(temporary, 'managed-local');
      const opened = await openManagedLocalState(directory, {
        cliVersion: '0.29.0',
      });
      await opened.release();

      const v1Db = Buffer.from('H2-V1-SNAP');
      await writeFile(path.join(directory, 'database', 'managed.mv.db'), v1Db, {
        mode: 0o600,
      });
      await recordManagedLocalStorageReady(directory, {
        cliVersion: '0.29.0',
        now: () => new Date('2026-12-15T00:00:00.000Z'),
      });
      const snapshot = await prepareManagedLocalStorageForStartup(directory, {
        cliVersion: '0.30.0',
        now: () => new Date('2026-12-15T00:01:00.000Z'),
      });
      expect(snapshot.backupPath).toBeDefined();
      // Advance live metadata past the snapshot's recorded 0.29.0 metadata so
      // rollback must restore the pre-restore metadata rather than keep the
      // snapshot's metadata.
      await recordManagedLocalStorageReady(directory, {
        cliVersion: '0.30.0',
        now: () => new Date('2026-12-15T00:01:30.000Z'),
      });

      // Mutate live database + state.json to represent a distinct active pair.
      const liveDb = Buffer.from('H2-V2-LIVE');
      // Restore refuses when a recorded port accepts connections. Low ports are
      // never assigned to another test's server.
      const liveState = createValidStateJson(1);
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        liveDb,
        { mode: 0o600 },
      );
      await writeFile(path.join(directory, 'state.json'), liveState, {
        mode: 0o600,
      });
      const liveMetaBefore = await readFile(
        path.join(directory, 'storage-meta.json'),
        'utf8',
      );

      // 1. Failure writing state.json after swap must roll back database/.
      faultState.failRenameToBasename = 'state.json';
      await expect(
        restoreManagedLocalBackup(directory, snapshot.backupPath!, {
          now: () => new Date('2026-12-15T00:02:00.000Z'),
        }),
      ).rejects.toThrow(/ENOSPC/);
      expect(
        await readFile(path.join(directory, 'database', 'managed.mv.db')),
      ).toEqual(liveDb);
      expect(await readFile(path.join(directory, 'state.json'), 'utf8')).toBe(
        liveState,
      );

      // 2. Failure writing storage-meta.json after state.json succeeded must roll back BOTH.
      faultState.failRenameToBasename = 'storage-meta.json';
      await expect(
        restoreManagedLocalBackup(directory, snapshot.backupPath!, {
          now: () => new Date('2026-12-15T00:03:00.000Z'),
        }),
      ).rejects.toThrow(/ENOSPC/);
      expect(
        await readFile(path.join(directory, 'database', 'managed.mv.db')),
      ).toEqual(liveDb);
      expect(await readFile(path.join(directory, 'state.json'), 'utf8')).toBe(
        liveState,
      );
      expect(
        await readFile(path.join(directory, 'storage-meta.json'), 'utf8'),
      ).toBe(liveMetaBefore);

      // 3. Failure writing storage-meta.json during archive-and-reset must restore live database/, workspaces/, and meta without leaving orphan archives.
      const rollbackWsDir = path.join(directory, 'workspaces', 'ws-rollback');
      await mkdir(rollbackWsDir, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(rollbackWsDir, '.qwen-managed-storage.json'),
        '{"ws":"rollback"}',
        { mode: 0o600 },
      );
      const backupsBefore = await readdir(path.join(directory, 'backups'));
      faultState.failRenameToBasename = 'storage-meta.json';
      await expect(
        archiveAndResetManagedLocalDatabase(directory, {
          now: () => new Date('2026-12-15T00:04:00.000Z'),
        }),
      ).rejects.toThrow(/ENOSPC/);
      expect(
        await readFile(path.join(directory, 'database', 'managed.mv.db')),
      ).toEqual(liveDb);
      expect(
        await readFile(
          path.join(rollbackWsDir, '.qwen-managed-storage.json'),
          'utf8',
        ),
      ).toBe('{"ws":"rollback"}');
      expect(
        await readFile(path.join(directory, 'storage-meta.json'), 'utf8'),
      ).toBe(liveMetaBefore);
      expect(await readdir(path.join(directory, 'backups'))).toEqual(
        backupsBefore,
      );

      // 3b. EIO removing .reset-in-progress.json AFTER commit must keep the archive intact and let next startup clean the stale marker.
      faultState.failRenameToBasename = undefined;
      faultState.failRmBasenameOnce = '.reset-in-progress.json';
      await expect(
        archiveAndResetManagedLocalDatabase(directory, {
          now: () => new Date('2026-12-15T00:04:30.000Z'),
        }),
      ).rejects.toThrow(/EIO/u);
      expect(await readdir(path.join(directory, 'database'))).toEqual([]);
      expect(await readdir(path.join(directory, 'workspaces'))).toEqual([]);
      const postCommitMeta = JSON.parse(
        await readFile(path.join(directory, 'storage-meta.json'), 'utf8'),
      ) as { lastArchiveResetPath?: string };
      expect(postCommitMeta.lastArchiveResetPath).toBeDefined();
      expect(
        await readFile(
          path.join(
            postCommitMeta.lastArchiveResetPath!,
            'database',
            'managed.mv.db',
          ),
        ),
      ).toEqual(liveDb);
      expect(
        await readFile(
          path.join(
            postCommitMeta.lastArchiveResetPath!,
            'workspaces',
            'ws-rollback',
            '.qwen-managed-storage.json',
          ),
          'utf8',
        ),
      ).toBe('{"ws":"rollback"}');
      expect(
        (await readdir(directory)).includes('.reset-in-progress.json'),
      ).toBe(true);
      const afterMarkerClean = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
      });
      await afterMarkerClean.release();
      expect(
        (await readdir(directory)).includes('.reset-in-progress.json'),
      ).toBe(false);
      // Restore liveDb and liveMetaBefore for step 3c.
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        liveDb,
        {
          mode: 0o600,
        },
      );
      await writeFile(
        path.join(directory, 'storage-meta.json'),
        liveMetaBefore,
        {
          mode: 0o600,
        },
      );

      // 3c. EIO removing the newly displaced .tmp-displaced-db-* dir AFTER commit must keep both the archive and .reset-in-progress.json so retrying reset cleans it cleanly.
      faultState.failRmPathSubstringOnce = '.tmp-displaced-db-';
      await expect(
        archiveAndResetManagedLocalDatabase(directory, {
          now: () => new Date('2026-12-15T00:04:45.000Z'),
        }),
      ).rejects.toThrow(/EIO/u);
      expect(
        (await readdir(directory)).includes('.reset-in-progress.json'),
      ).toBe(true);
      expect(
        (await readdir(directory)).some((e) =>
          e.startsWith('.tmp-displaced-db-'),
        ),
      ).toBe(true);
      await expect(
        openManagedLocalState(directory, { cliVersion: '0.30.0' }),
      ).rejects.toThrow(/Interrupted local storage reset detected/u);
      const resumedAfterDisplacedEio =
        await archiveAndResetManagedLocalDatabase(directory, {
          now: () => new Date('2026-12-15T00:04:50.000Z'),
        });
      expect(resumedAfterDisplacedEio.archivePath).toBeDefined();
      expect(
        (await readdir(directory)).includes('.reset-in-progress.json'),
      ).toBe(false);
      expect(
        (await readdir(directory)).some((e) =>
          e.startsWith('.tmp-displaced-db-'),
        ),
      ).toBe(false);
      const reopenedAfterDisplacedClean = await openManagedLocalState(
        directory,
        { cliVersion: '0.30.0' },
      );
      await reopenedAfterDisplacedClean.release();

      // Restore liveDb and liveMetaBefore for step 4 below.
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        liveDb,
        {
          mode: 0o600,
        },
      );
      await writeFile(
        path.join(directory, 'storage-meta.json'),
        liveMetaBefore,
        {
          mode: 0o600,
        },
      );

      // 4. Launcher lock compromise during commit rolls back database/state/meta.
      faultState.failRenameToBasename = undefined;
      faultState.compromiseAfterRenameBasename = 'storage-meta.json';
      await expect(
        restoreManagedLocalBackup(directory, snapshot.backupPath!, {
          now: () => new Date('2026-12-15T00:05:00.000Z'),
        }),
      ).rejects.toThrow(/compromised/i);
      expect(
        await readFile(path.join(directory, 'database', 'managed.mv.db')),
      ).toEqual(liveDb);
      expect(await readFile(path.join(directory, 'state.json'), 'utf8')).toBe(
        liveState,
      );
      expect(
        await readFile(path.join(directory, 'storage-meta.json'), 'utf8'),
      ).toBe(liveMetaBefore);
      faultState.compromiseAfterRenameBasename = undefined;
      await rm(path.join(directory, '.launcher.lock'), {
        recursive: true,
        force: true,
      });
    });

    it('refuses restore/reset when an H2 lock file or live control-plane port is present', async () => {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-local-live-'));
      const directory = path.join(temporary, 'managed-local');
      const opened = await openManagedLocalState(directory, {
        cliVersion: '0.29.0',
      });
      await opened.release();
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-LIVE-WITNESS'),
        { mode: 0o600 },
      );
      const snapshot = await prepareManagedLocalStorageForStartup(directory, {
        cliVersion: '0.30.0',
        now: () => new Date('2026-12-15T00:01:00.000Z'),
      });
      expect(snapshot.backupPath).toBeDefined();

      // H2 lock file witness blocks both restore and archive-reset.
      const lockFile = path.join(directory, 'database', 'managed.lock.db');
      await writeFile(lockFile, 'lock', { mode: 0o600 });
      await expect(
        restoreManagedLocalBackup(directory, snapshot.backupPath!),
      ).rejects.toThrow(/lock file/i);
      await expect(
        archiveAndResetManagedLocalDatabase(directory),
      ).rejects.toThrow(/lock file/i);
      await rm(lockFile, { force: true });

      // A listening recorded Java port blocks restore before any irreversible swap.
      const server = createServer();
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        throw new Error('failed to bind live port witness');
      }
      try {
        const stateObj = JSON.parse(
          await readFile(path.join(directory, 'state.json'), 'utf8'),
        ) as Record<string, unknown>;
        stateObj['javaPort'] = address.port;
        await writeFile(
          path.join(directory, 'state.json'),
          `${JSON.stringify(stateObj, null, 2)}\n`,
          { mode: 0o600 },
        );
        await expect(
          restoreManagedLocalBackup(directory, snapshot.backupPath!),
        ).rejects.toThrow(/appears to be running/i);
        await expect(
          archiveAndResetManagedLocalDatabase(directory),
        ).rejects.toThrow(/appears to be running/i);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('reports underlying cause on non-contention launcher lock failures', async () => {
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-lockerr-'),
      );
      const directory = path.join(temporary, 'managed-local');
      const opened = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
      });
      await opened.release();

      faultState.failLockError = Object.assign(
        new Error('EROFS: read-only file system'),
        { code: 'EROFS' },
      );
      await expect(
        archiveAndResetManagedLocalDatabase(directory),
      ).rejects.toThrow(/Failed to acquire launcher lock[\s\S]*EROFS/);
    });

    it('keeps startup green when pruning an older pre-upgrade snapshot fails with EACCES', async () => {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-local-prune-'));
      const directory = path.join(temporary, 'managed-local');
      const opened = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
      });
      await opened.release();
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-PRUNE-TEST'),
        { mode: 0o600 },
      );

      const first = await prepareManagedLocalStorageForStartup(directory, {
        cliVersion: '0.30.1',
        maxBackups: 1,
        now: () => new Date('2026-12-15T00:01:00.000Z'),
      });
      expect(first.backupCreated).toBe(true);
      await recordManagedLocalStorageReady(directory, {
        cliVersion: '0.30.1',
        backupPath: first.backupPath,
        now: () => new Date('2026-12-15T00:01:05.000Z'),
      });

      faultState.failRmPathSubstring = path.basename(first.backupPath!);
      const second = await prepareManagedLocalStorageForStartup(directory, {
        cliVersion: '0.30.2',
        maxBackups: 1,
        now: () => new Date('2026-12-15T00:02:00.000Z'),
      });
      expect(second.backupCreated).toBe(true);
      expect(second.backupPath).toBeDefined();
      expect(second.prunedBackups).toEqual([]);
    });

    it('persists rewritten displacedDbName in .reset-in-progress.json on coexisting collision and legacy marker resume', async () => {
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-marker-rewrite-'),
      );
      const directory = path.join(temporary, 'managed-local');
      const opened = await openManagedLocalState(directory, {
        cliVersion: '0.30.9',
      });
      await opened.release();

      const liveDb = Buffer.from('MARKER-REWRITE-DB-V1');
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        liveDb,
        {
          mode: 0o600,
        },
      );
      const initial = await archiveAndResetManagedLocalDatabase(directory, {
        now: () => new Date('2026-12-21T00:01:00.000Z'),
      });
      expect(initial.archivePath).toBeDefined();
      const archivePath = initial.archivePath!;
      const markerPath = path.join(directory, '.reset-in-progress.json');

      // 1. Coexisting matching live database/ + ownDisplacedName: marker must be rewritten to the fresh displaced name before swap.
      const ownDisplacedName = '.tmp-displaced-db-own-collide';
      const ownDisplacedDir = path.join(directory, ownDisplacedName);
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        liveDb,
        {
          mode: 0o600,
        },
      );
      await mkdir(ownDisplacedDir, { mode: 0o700 });
      await writeFile(path.join(ownDisplacedDir, 'managed.mv.db'), liveDb, {
        mode: 0o600,
      });
      await writeFile(
        markerPath,
        JSON.stringify({
          schemaVersion: 1,
          archivePath,
          startedAt: '2026-12-21T00:01:00.000Z',
          hadDatabase: true,
          hadWorkspaces: false,
          displacedDbName: ownDisplacedName,
        }),
        { mode: 0o600 },
      );

      faultState.failRmPredicateOnce = (targetPath) => {
        const base = path.basename(targetPath);
        return (
          base.startsWith('.tmp-displaced-db-') && base !== ownDisplacedName
        );
      };
      await expect(
        archiveAndResetManagedLocalDatabase(directory, {
          now: () => new Date('2026-12-21T00:02:00.000Z'),
        }),
      ).rejects.toThrow(/EIO/u);

      const retainedMarker = JSON.parse(await readFile(markerPath, 'utf8')) as {
        archivePath: string;
        displacedDbName?: string;
      };
      expect(retainedMarker.archivePath).toBe(archivePath);
      expect(retainedMarker.displacedDbName).toMatch(/^\.tmp-displaced-db-/u);
      expect(retainedMarker.displacedDbName).not.toBe(ownDisplacedName);
      const entriesAfterCollision = await readdir(directory);
      expect(entriesAfterCollision).toContain(retainedMarker.displacedDbName);
      expect(entriesAfterCollision).not.toContain(ownDisplacedName);
      expect(
        await readFile(
          path.join(
            directory,
            retainedMarker.displacedDbName!,
            'managed.mv.db',
          ),
        ),
      ).toEqual(liveDb);

      const finishedCollision = await archiveAndResetManagedLocalDatabase(
        directory,
        { now: () => new Date('2026-12-21T00:02:05.000Z') },
      );
      expect(finishedCollision.archivePath).toBe(archivePath);
      expect(await readdir(directory)).not.toContain('.reset-in-progress.json');
      expect(
        (await readdir(directory)).some((entry) =>
          entry.startsWith('.tmp-displaced-db-'),
        ),
      ).toBe(false);

      // 2. Legacy marker (no displacedDbName) + matching live database/: marker must persist the planned displacedDbName.
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        liveDb,
        {
          mode: 0o600,
        },
      );
      await writeFile(
        markerPath,
        JSON.stringify({
          schemaVersion: 1,
          archivePath,
          startedAt: '2026-12-21T00:01:00.000Z',
          hadDatabase: true,
          hadWorkspaces: false,
        }),
        { mode: 0o600 },
      );
      faultState.failRmPathSubstringOnce = '.tmp-displaced-db-';
      await expect(
        archiveAndResetManagedLocalDatabase(directory, {
          now: () => new Date('2026-12-21T00:03:00.000Z'),
        }),
      ).rejects.toThrow(/EIO/u);

      const retainedLegacy = JSON.parse(await readFile(markerPath, 'utf8')) as {
        archivePath: string;
        displacedDbName?: string;
      };
      expect(retainedLegacy.archivePath).toBe(archivePath);
      expect(retainedLegacy.displacedDbName).toMatch(/^\.tmp-displaced-db-/u);
      expect(await readdir(directory)).toContain(
        retainedLegacy.displacedDbName,
      );

      const finishedLegacy = await archiveAndResetManagedLocalDatabase(
        directory,
        { now: () => new Date('2026-12-21T00:03:05.000Z') },
      );
      expect(finishedLegacy.archivePath).toBe(archivePath);
      expect(await readdir(directory)).not.toContain('.reset-in-progress.json');
      const reopened = await openManagedLocalState(directory, {
        cliVersion: '0.30.9',
      });
      await reopened.release();
    });
  },
);
