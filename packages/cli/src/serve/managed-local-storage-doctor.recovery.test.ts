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
  failLockError: undefined as NodeJS.ErrnoException | undefined,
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
      return actual.rename(oldPath, newPath);
    }),
    rm: vi.fn(
      async (targetPath: string, options?: Parameters<typeof actual.rm>[1]) => {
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

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  faultState.failLockError = undefined;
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

      // Mutate live database + state.json to represent a distinct active pair.
      const liveDb = Buffer.from('H2-V2-LIVE');
      const liveState = createValidStateJson(47100);
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        liveDb,
        { mode: 0o600 },
      );
      await writeFile(path.join(directory, 'state.json'), liveState, {
        mode: 0o600,
      });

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

      // 3. Failure writing storage-meta.json during archive-and-reset must restore live database/.
      faultState.failRenameToBasename = 'storage-meta.json';
      await expect(
        archiveAndResetManagedLocalDatabase(directory, {
          now: () => new Date('2026-12-15T00:04:00.000Z'),
        }),
      ).rejects.toThrow(/ENOSPC/);
      expect(
        await readFile(path.join(directory, 'database', 'managed.mv.db')),
      ).toEqual(liveDb);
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
  },
);
