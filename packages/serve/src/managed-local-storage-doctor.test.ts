/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openManagedLocalState } from './managed-local-state.js';
import {
  archiveAndResetManagedLocalDatabase,
  captureLogOffset,
  checkManagedLocalMySqlRestartCompatibility,
  computeRuntimeFileFingerprint,
  diagnoseManagedLocalStartupFailure,
  inspectManagedLocalStorageState,
  listManagedLocalBackups,
  prepareManagedLocalStorageForStartup,
  readManagedLocalStorageMeta,
  recordManagedLocalStorageReady,
  restoreManagedLocalBackup,
} from './managed-local-storage-doctor.js';

let temporary: string | undefined;

afterEach(async () => {
  if (temporary) {
    await rm(temporary, { recursive: true, force: true });
    temporary = undefined;
  }
});

async function createInitializedDataDir(
  initialDbContent?: Buffer,
): Promise<{ directory: string; stateContent: string }> {
  temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-local-doctor-'));
  const directory = path.join(temporary, 'managed-local');
  const opened = await openManagedLocalState(directory, {
    cliVersion: '0.29.0',
    runtimeFingerprint: 'sha256:jar-v1',
  });
  await opened.release();
  const stateContent = await readFile(
    path.join(directory, 'state.json'),
    'utf8',
  );
  if (initialDbContent) {
    const dbFile = path.join(directory, 'database', 'managed.mv.db');
    await writeFile(dbFile, initialDbContent, { mode: 0o600 });
  }
  return { directory, stateContent };
}

function createAlternateValidStateJson(portBase: number): string {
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
  'managed-local-storage-doctor',
  () => {
    it('skips backup on fresh empty database and backs up untracked existing database once', async () => {
      const { directory, stateContent } = await createInitializedDataDir();

      const emptyResult = await prepareManagedLocalStorageForStartup(
        directory,
        {
          cliVersion: '0.30.0',
        },
      );
      expect(emptyResult.backupCreated).toBe(false);
      expect(emptyResult.backupPath).toBeUndefined();

      const payload = Buffer.from('H2-V1-SNAPSHOT-DATA');
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        payload,
        {
          mode: 0o600,
        },
      );

      const firstBackup = await prepareManagedLocalStorageForStartup(
        directory,
        {
          cliVersion: '0.30.0',
          runtimeFingerprint: 'sha256:jar-v2',
          now: () => new Date('2026-12-15T00:01:00.000Z'),
        },
      );
      expect(firstBackup.backupCreated).toBe(true);
      expect(firstBackup.backupReason).toBe('untracked-existing-database');
      expect(firstBackup.backupPath).toBeDefined();
      expect(path.basename(firstBackup.backupPath!)).toMatch(/^pre-upgrade-/);

      // Permissions are owner-only (0700 dirs, 0600 files).
      expect((await stat(path.join(directory, 'backups'))).mode & 0o777).toBe(
        0o700,
      );
      expect((await stat(firstBackup.backupPath!)).mode & 0o777).toBe(0o700);
      const copiedDb = path.join(
        firstBackup.backupPath!,
        'database',
        'managed.mv.db',
      );
      expect((await stat(copiedDb)).mode & 0o777).toBe(0o600);
      expect(await readFile(copiedDb)).toEqual(payload);

      // Original state.json and database remain untouched.
      expect(await readFile(path.join(directory, 'state.json'), 'utf8')).toBe(
        stateContent,
      );
      expect(
        await readFile(path.join(directory, 'database', 'managed.mv.db')),
      ).toEqual(payload);

      // Manifest records SHA-256 digests and never leaks secrets from state.json.
      const manifestRaw = await readFile(
        path.join(firstBackup.backupPath!, 'backup-manifest.json'),
        'utf8',
      );
      const stateObj = JSON.parse(stateContent) as {
        publicToken: string;
        signingKey: string;
        brokerToken: string;
      };
      expect(manifestRaw).not.toContain(stateObj.publicToken);
      expect(manifestRaw).not.toContain(stateObj.signingKey);
      expect(manifestRaw).not.toContain(stateObj.brokerToken);
      const manifest = JSON.parse(manifestRaw) as {
        files: Array<{ relativePath: string; bytes: number; sha256: string }>;
      };
      const dbEntry = manifest.files.find(
        (item) => item.relativePath === 'database/managed.mv.db',
      );
      expect(dbEntry).toEqual({
        relativePath: 'database/managed.mv.db',
        bytes: payload.length,
        sha256: createHash('sha256').update(payload).digest('hex'),
      });

      // Recording readiness prevents redundant backups on same-version/same-fingerprint restart.
      await recordManagedLocalStorageReady(directory, {
        cliVersion: '0.30.0',
        runtimeFingerprint: 'sha256:jar-v2',
        backupPath: firstBackup.backupPath,
        backupReason: firstBackup.backupReason,
        now: () => new Date('2026-12-15T00:01:05.000Z'),
      });
      const sameRestart = await prepareManagedLocalStorageForStartup(
        directory,
        {
          cliVersion: '0.30.0',
          runtimeFingerprint: 'sha256:jar-v2',
        },
      );
      expect(sameRestart.backupCreated).toBe(false);
      expect(sameRestart.latestBackupPath).toBe(firstBackup.backupPath);

      // Recording readiness without a fingerprint preserves the existing lastSuccessfulRuntimeFingerprint.
      const preservedMeta = await recordManagedLocalStorageReady(directory, {
        cliVersion: '0.30.0',
        now: () => new Date('2026-12-15T00:01:10.000Z'),
      });
      expect(preservedMeta.lastSuccessfulRuntimeFingerprint).toBe(
        'sha256:jar-v2',
      );

      // Same CLI version with rebuilt server JAR triggers runtime-change backup.
      const runtimeChanged = await prepareManagedLocalStorageForStartup(
        directory,
        {
          cliVersion: '0.30.0',
          runtimeFingerprint: 'sha256:jar-v3',
          now: () => new Date('2026-12-15T00:02:00.000Z'),
        },
      );
      expect(runtimeChanged.backupCreated).toBe(true);
      expect(runtimeChanged.backupReason).toBe('runtime-change');

      // Version bump triggers version-upgrade backup.
      const versionUpgraded = await prepareManagedLocalStorageForStartup(
        directory,
        {
          cliVersion: '0.31.0',
          runtimeFingerprint: 'sha256:jar-v3',
          now: () => new Date('2026-12-15T00:03:00.000Z'),
        },
      );
      expect(versionUpgraded.backupCreated).toBe(true);
      expect(versionUpgraded.backupReason).toBe('version-upgrade');

      // Retrying the same failed upgrade reuses the original verified pre-upgrade
      // snapshot even when a partially applied migration mutated the DB file.
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-PARTIAL-V2-MUTATION'),
        { mode: 0o600 },
      );
      const retriedFailedUpgrade = await prepareManagedLocalStorageForStartup(
        directory,
        {
          cliVersion: '0.31.0',
          runtimeFingerprint: 'sha256:jar-v3',
          now: () => new Date('2026-12-15T00:04:00.000Z'),
        },
      );
      expect(retriedFailedUpgrade.backupCreated).toBe(false);
      expect(retriedFailedUpgrade.backupPath).toBe(versionUpgraded.backupPath);
      expect(retriedFailedUpgrade.latestBackupPath).toBe(
        versionUpgraded.backupPath,
      );
    });

    it('enforces bounded pre-upgrade retention, protects in-progress rollback points, and sweeps all .tmp-* dirs', async () => {
      const { directory } = await createInitializedDataDir(
        Buffer.from('H2-RETENTION-DATA'),
      );
      const backupsDir = path.join(directory, 'backups');
      await mkdir(backupsDir, { recursive: true, mode: 0o700 });

      // Misleadingly named directory without a valid manifest + stale tmp dirs for all kinds.
      const userMisleadingDir = path.join(backupsDir, 'pre-upgrade-user-keep');
      await mkdir(userMisleadingDir, { mode: 0o700 });
      await writeFile(
        path.join(userMisleadingDir, 'notes.txt'),
        'do not delete',
      );

      for (const staleTmp of [
        '.tmp-pre-upgrade-abandoned',
        '.tmp-pre-restore-abandoned',
        '.tmp-archived-reset-abandoned',
      ]) {
        await mkdir(path.join(backupsDir, staleTmp), { mode: 0o700 });
      }

      const resetResult = await archiveAndResetManagedLocalDatabase(directory, {
        now: () => new Date('2026-12-15T00:00:00.000Z'),
      });
      expect(resetResult.archivePath).toBeDefined();
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-AFTER-RESET'),
        { mode: 0o600 },
      );

      const createdPaths: string[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const prepared = await prepareManagedLocalStorageForStartup(directory, {
          cliVersion: `0.30.${i}`,
          maxBackups: 3,
          now: () => new Date(`2026-12-15T00:0${i}:00.000Z`),
        });
        expect(prepared.backupCreated).toBe(true);
        createdPaths.push(prepared.backupPath!);
        await recordManagedLocalStorageReady(directory, {
          cliVersion: `0.30.${i}`,
          backupPath: prepared.backupPath,
          backupReason: prepared.backupReason,
          now: () => new Date(`2026-12-15T00:0${i}:01.000Z`),
        });
      }

      // Repeated failed retries on the same target version (0.31.0) with DB mutations
      // must keep the original pre-migration snapshot on disk instead of evicting it.
      const originalBeforeFailedUpgrade = Buffer.from('H2-GENUINE-PRE-0.31.0');
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        originalBeforeFailedUpgrade,
        { mode: 0o600 },
      );
      const firstFailedAttempt = await prepareManagedLocalStorageForStartup(
        directory,
        {
          cliVersion: '0.31.0',
          maxBackups: 3,
          now: () => new Date('2026-12-15T00:10:00.000Z'),
        },
      );
      expect(firstFailedAttempt.backupCreated).toBe(true);
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await writeFile(
          path.join(directory, 'database', 'managed.mv.db'),
          Buffer.from(`H2-PARTIAL-FAIL-ATTEMPT-${attempt}`),
          { mode: 0o600 },
        );
        const retry = await prepareManagedLocalStorageForStartup(directory, {
          cliVersion: '0.31.0',
          maxBackups: 3,
          now: () => new Date(`2026-12-15T00:1${attempt}:00.000Z`),
        });
        expect(retry.backupCreated).toBe(false);
        expect(retry.backupPath).toBe(firstFailedAttempt.backupPath);
      }
      expect(
        await readFile(
          path.join(
            firstFailedAttempt.backupPath!,
            'database',
            'managed.mv.db',
          ),
        ),
      ).toEqual(originalBeforeFailedUpgrade);

      const backups = await listManagedLocalBackups(directory);
      const preUpgrades = backups.filter(
        (b) => b.manifest.kind === 'pre-upgrade',
      );
      expect(preUpgrades).toHaveLength(3);
      expect(preUpgrades.map((b) => b.path)).toEqual([
        firstFailedAttempt.backupPath,
        createdPaths[4],
        createdPaths[3],
      ]);

      // Misleadingly named user dir and archived-reset dir remain untouched; all .tmp-* dirs cleaned.
      const rawEntries = await readdir(backupsDir);
      expect(rawEntries).toContain('pre-upgrade-user-keep');
      expect(rawEntries).toContain(path.basename(resetResult.archivePath!));
      expect(rawEntries).not.toContain('.tmp-pre-upgrade-abandoned');
      expect(rawEntries).not.toContain('.tmp-pre-restore-abandoned');
      expect(rawEntries).not.toContain('.tmp-archived-reset-abandoned');
    });

    it('backs up when storage-meta.json is corrupt, refuses symlinks, and blocks interrupted swaps', async () => {
      const { directory } = await createInitializedDataDir(
        Buffer.from('H2-CORRUPT-META-TEST'),
      );
      await writeFile(
        path.join(directory, 'storage-meta.json'),
        '{not-valid-json',
        { mode: 0o600 },
      );
      const metaRead = await readManagedLocalStorageMeta(directory);
      expect(metaRead.corrupt).toBe(true);

      const prepared = await prepareManagedLocalStorageForStartup(directory, {
        cliVersion: '0.30.0',
      });
      expect(prepared.backupCreated).toBe(true);
      expect(prepared.backupReason).toBe('corrupt-metadata');

      // Retrying under corrupt metadata after a partially applied migration
      // mutated the live DB must reuse the original clean pre-migration snapshot
      // instead of minting a new snapshot of the mutated database.
      const originalBytes = Buffer.from('H2-CORRUPT-META-TEST');
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-PARTIALLY-MIGRATED-V2'),
        { mode: 0o600 },
      );
      const corruptRetry = await prepareManagedLocalStorageForStartup(
        directory,
        {
          cliVersion: '0.30.0',
        },
      );
      expect(corruptRetry.backupCreated).toBe(false);
      expect(corruptRetry.backupPath).toBe(prepared.backupPath);
      expect(
        await readFile(
          path.join(prepared.backupPath!, 'database', 'managed.mv.db'),
        ),
      ).toEqual(originalBytes);

      // Orphaned displaced dir beside a live database (swap completed) is swept.
      const orphanDisplaced = path.join(
        directory,
        '.tmp-displaced-db-orphan-live',
      );
      await mkdir(orphanDisplaced, { mode: 0o700 });
      await writeFile(
        path.join(orphanDisplaced, 'managed.mv.db'),
        Buffer.from('ORPHAN'),
        { mode: 0o600 },
      );
      await prepareManagedLocalStorageForStartup(directory, {
        cliVersion: '0.30.0',
      });
      await expect(stat(orphanDisplaced)).rejects.toThrow();

      // A symlink manifest inside an unrelated backups entry is skipped rather than
      // aborting listing and blocking startup.
      const suspiciousDir = path.join(
        directory,
        'backups',
        'pre-upgrade-suspicious',
      );
      await mkdir(suspiciousDir, { mode: 0o700 });
      await symlink(
        path.join(temporary!, 'outside-manifest.json'),
        path.join(suspiciousDir, 'backup-manifest.json'),
      );
      const listed = await listManagedLocalBackups(directory);
      expect(listed.map((entry) => entry.path)).toEqual([prepared.backupPath]);

      // Symlink inside database/ must fail closed.
      const outside = path.join(temporary!, 'outside.txt');
      await writeFile(outside, 'secret');
      await symlink(outside, path.join(directory, 'database', 'evil.mv.db'));
      await expect(
        prepareManagedLocalStorageForStartup(directory, {
          cliVersion: '0.31.0',
        }),
      ).rejects.toThrow(/symbolic link/i);

      // Missing database/ beside a leftover .tmp-displaced-db-* must fail closed
      // instead of letting Java silently initialize a fresh database.
      await rm(path.join(directory, 'database'), {
        recursive: true,
        force: true,
      });
      const displacedDir = path.join(
        directory,
        '.tmp-displaced-db-interrupted',
      );
      await mkdir(displacedDir, { mode: 0o700 });
      await writeFile(
        path.join(displacedDir, 'managed.mv.db'),
        Buffer.from('REAL-DB-SURVIVOR'),
        { mode: 0o600 },
      );
      await expect(
        prepareManagedLocalStorageForStartup(directory, {
          cliVersion: '0.31.0',
        }),
      ).rejects.toThrow(/Interrupted database swap detected/i);
    });

    it('diagnoses all 7 failure kinds using incremental log tail and cites only verified pre-upgrade snapshots', async () => {
      const { directory } = await createInitializedDataDir(
        Buffer.from('H2-DIAG-TEST'),
      );
      const preUpgrade = await prepareManagedLocalStorageForStartup(directory, {
        cliVersion: '0.30.0',
        now: () => new Date('2026-12-15T01:00:00.000Z'),
      });
      expect(preUpgrade.backupPath).toBeDefined();

      // Seed a NEWER archived-reset-* alongside the older pre-upgrade-* snapshot;
      // diagnosis and latestBackupPath must still cite the pre-upgrade snapshot.
      const archivedReset = await archiveAndResetManagedLocalDatabase(
        directory,
        {
          now: () => new Date('2026-12-15T02:00:00.000Z'),
        },
      );
      expect(archivedReset.archivePath).toBeDefined();
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-AFTER-RESET-DIAG'),
        { mode: 0o600 },
      );
      await recordManagedLocalStorageReady(directory, {
        cliVersion: '0.30.0',
        now: () => new Date('2026-12-15T02:01:00.000Z'),
      });
      const sameVersionPrep = await prepareManagedLocalStorageForStartup(
        directory,
        {
          cliVersion: '0.30.0',
        },
      );
      expect(sameVersionPrep.latestBackupPath).toBe(preUpgrade.backupPath);

      const logPath = path.join(directory, 'logs', 'server.log');
      await writeFile(
        logPath,
        '2026-12-14 ERROR Migration checksum mismatch for migration version 1\n',
        { mode: 0o600 },
      );
      const offsetAfterOldError = await captureLogOffset(logPath);

      // Unrelated failure after offset must NOT misdiagnose using historical log lines.
      await writeFile(
        logPath,
        '2026-12-14 ERROR Migration checksum mismatch for migration version 1\n' +
          '2026-12-15 ERROR Address already in use\n',
        { mode: 0o600 },
      );
      const unrelated = await diagnoseManagedLocalStartupFailure({
        dataDirectory: directory,
        logPath,
        logStartOffset: offsetAfterOldError,
      });
      expect(unrelated).toBeUndefined();

      const cases: Array<{
        kind: string;
        logLine: string;
        expectGenericRollback: boolean;
      }> = [
        {
          kind: 'flyway-checksum-mismatch',
          logLine:
            'Caused by: org.flywaydb.core.api.exception.FlywayValidateException: Validate failed: Migrations have failed validation\n' +
            'Migration checksum mismatch for migration version 1\n',
          expectGenericRollback: true,
        },
        {
          kind: 'schema-version-newer',
          logLine:
            'IllegalStateException: Database schema version 2 is newer than or unsupported by this server distribution (latest supported: 1)\n',
          expectGenericRollback: false,
        },
        {
          kind: 'history-only-catalog',
          logLine:
            'IllegalStateException: A history-only catalog is not a fresh Managed database\n',
          expectGenericRollback: true,
        },
        {
          kind: 'schema-validation-failed',
          logLine:
            'IllegalStateException: Managed schema validation failed: Managed schema column is missing: ma_session.local_note\n',
          expectGenericRollback: true,
        },
        {
          kind: 'flyway-migration-failed',
          logLine:
            'org.flywaydb.core.internal.command.DbMigrate$FlywayMigrateException: Migration V2__add_note.sql failed\n',
          expectGenericRollback: true,
        },
        {
          kind: 'database-locked',
          logLine:
            'org.h2.jdbc.JdbcSQLNonTransientConnectionException: Database may be already in use: locked by another process\n',
          expectGenericRollback: false,
        },
        {
          kind: 'h2-file-incompatible',
          logLine:
            'org.h2.mvstore.MVStoreException: Unsupported database file version or invalid file header\n',
          expectGenericRollback: true,
        },
      ];

      for (const testCase of cases) {
        const offset = await captureLogOffset(logPath);
        await writeFile(
          logPath,
          (await readFile(logPath, 'utf8')) + testCase.logLine,
          { mode: 0o600 },
        );
        const diag = await diagnoseManagedLocalStartupFailure({
          dataDirectory: directory,
          logPath,
          logStartOffset: offset,
          originalError: `server exited (1). See ${logPath}`,
        });
        expect(diag).toBeDefined();
        expect(diag!.kind).toBe(testCase.kind);
        expect(diag!.backupPath).toBe(preUpgrade.backupPath);
        expect(diag!.backupPath).not.toBe(archivedReset.archivePath);
        if (testCase.expectGenericRollback) {
          expect(diag!.formattedMessage).toContain('NOT deleted');
          expect(diag!.formattedMessage).toContain(
            `replace ${path.join(directory, 'database')} contents with ${path.join(preUpgrade.backupPath!, 'database')}`,
          );
          expect(diag!.formattedMessage).toContain('previous CLI version');
          expect(diag!.formattedMessage).toContain(
            `move ${path.join(directory, 'database')} and ${path.join(directory, 'workspaces')} (stale workspace storage markers block a fresh start) into ${path.join(directory, 'backups')}`,
          );
          expect(diag!.formattedMessage).toContain(
            '(created 2026-12-15T01:00:00.000Z, target CLI 0.30.0)',
          );
          expect(diag!.formattedMessage).toContain(
            'predates the last successful startup (2026-12-15T02:01:00.000Z)',
          );
        } else if (testCase.kind === 'schema-version-newer') {
          expect(diag!.formattedMessage).toContain(
            'newer Qwen Code CLI release',
          );
          expect(diag!.formattedMessage).not.toContain(
            `replace ${path.join(directory, 'database')} contents`,
          );
        }
      }

      // A preferred backupPath outside <dataDir>/backups is ignored in favor of the
      // verified pre-upgrade backup inside <dataDir>/backups.
      const outsideOffset = await captureLogOffset(logPath);
      await writeFile(
        logPath,
        (await readFile(logPath, 'utf8')) +
          'Migration checksum mismatch for migration version 1\n',
        { mode: 0o600 },
      );
      const boundedDiag = await diagnoseManagedLocalStartupFailure({
        dataDirectory: directory,
        logPath,
        logStartOffset: outsideOffset,
        backupPath: path.join(temporary!, 'outside-untrusted-backup'),
      });
      expect(boundedDiag?.backupPath).toBe(preUpgrade.backupPath);

      // Production startup V1 digest mismatch (requireFrozenBaseline before Flyway)
      // is classified under the checksum-mismatch diagnosis kind.
      const digestOffset = await captureLogOffset(logPath);
      await writeFile(
        logPath,
        (await readFile(logPath, 'utf8')) +
          'IllegalStateException: Frozen V1 Managed schema baseline digest mismatch: expected 8559, got deadbeef\n',
        { mode: 0o600 },
      );
      const digestDiag = await diagnoseManagedLocalStartupFailure({
        dataDirectory: directory,
        logPath,
        logStartOffset: digestOffset,
      });
      expect(digestDiag?.kind).toBe('flyway-checksum-mismatch');
      expect(digestDiag?.formattedMessage).toContain(preUpgrade.backupPath!);
    });

    it('supports verified non-destructive restore of database + state/meta and archive-reset while respecting launcher lock', async () => {
      const v1Bytes = Buffer.from('H2-V1-ORIGINAL-BYTES');
      const { directory, stateContent } =
        await createInitializedDataDir(v1Bytes);
      const prepared = await prepareManagedLocalStorageForStartup(directory, {
        cliVersion: '0.30.0',
        now: () => new Date('2026-12-15T01:00:00.000Z'),
      });
      expect(prepared.backupPath).toBeDefined();

      // Mutate live database, write a distinct valid 0600 state.json, and add storage-meta.json
      // (absent in the pre-upgrade snapshot) so restore exercises hasState and !hasMeta branches.
      const brokenBytes = Buffer.from('H2-BROKEN-UPGRADE-BYTES');
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        brokenBytes,
        { mode: 0o600 },
      );
      // Restore refuses when a recorded port accepts connections. Low ports are
      // never assigned to another test's server.
      const mutatedState = createAlternateValidStateJson(1);
      expect(mutatedState).not.toBe(stateContent);
      await writeFile(path.join(directory, 'state.json'), mutatedState, {
        mode: 0o600,
      });
      await recordManagedLocalStorageReady(directory, {
        cliVersion: '0.30.0',
        now: () => new Date('2026-12-15T01:02:00.000Z'),
      });

      // While launcher lock is held, both restore and archive-reset fail closed.
      const activeLock = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
      });
      await expect(
        restoreManagedLocalBackup(directory, prepared.backupPath!),
      ).rejects.toThrow(/already in use/i);
      await expect(
        archiveAndResetManagedLocalDatabase(directory),
      ).rejects.toThrow(/already in use/i);
      await activeLock.release();

      // Restore snapshots broken live state to pre-restore-* and restores V1 DB,
      // original state.json, and removes the post-snapshot storage-meta.json.
      const restored = await restoreManagedLocalBackup(
        directory,
        path.basename(prepared.backupPath!),
        { now: () => new Date('2026-12-15T01:05:00.000Z') },
      );
      expect(restored.restoredFrom).toBe(prepared.backupPath);
      expect(path.basename(restored.preRestoreBackupPath)).toMatch(
        /^pre-restore-/,
      );
      expect(
        await readFile(path.join(directory, 'database', 'managed.mv.db')),
      ).toEqual(v1Bytes);
      expect(await readFile(path.join(directory, 'state.json'), 'utf8')).toBe(
        stateContent,
      );
      expect(
        (await readManagedLocalStorageMeta(directory)).meta,
      ).toBeUndefined();
      expect(
        await readFile(
          path.join(restored.preRestoreBackupPath, 'database', 'managed.mv.db'),
        ),
      ).toEqual(brokenBytes);
      expect(
        await readFile(
          path.join(restored.preRestoreBackupPath, 'state.json'),
          'utf8',
        ),
      ).toBe(mutatedState);
      expect((await stat(path.join(directory, 'database'))).mode & 0o777).toBe(
        0o700,
      );
      expect(
        (await stat(path.join(directory, 'database', 'managed.mv.db'))).mode &
          0o777,
      ).toBe(0o600);

      // Restoring from pre-restore-* (which DOES include storage-meta.json) exercises hasMeta.
      await restoreManagedLocalBackup(
        directory,
        path.basename(restored.preRestoreBackupPath),
        { now: () => new Date('2026-12-15T01:06:00.000Z') },
      );
      expect(
        (await readManagedLocalStorageMeta(directory)).meta
          ?.lastSuccessfulCliVersion,
      ).toBe('0.30.0');
      expect(await readFile(path.join(directory, 'state.json'), 'utf8')).toBe(
        mutatedState,
      );

      // Restore back to V1 for remaining checks.
      await restoreManagedLocalBackup(
        directory,
        path.basename(prepared.backupPath!),
        { now: () => new Date('2026-12-15T01:07:00.000Z') },
      );

      // A verified manifest containing zero database/ entries is refused.
      const noDbBackup = path.join(directory, 'backups', 'pre-upgrade-no-db');
      await mkdir(noDbBackup, { mode: 0o700 });
      const stateBuf = Buffer.from(stateContent, 'utf8');
      await writeFile(path.join(noDbBackup, 'state.json'), stateBuf, {
        mode: 0o600,
      });
      await writeFile(
        path.join(noDbBackup, 'backup-manifest.json'),
        JSON.stringify({
          schemaVersion: 1,
          kind: 'pre-upgrade',
          reason: 'version-upgrade',
          createdAt: '2026-12-15T01:08:00.000Z',
          files: [
            {
              relativePath: 'state.json',
              bytes: stateBuf.length,
              sha256: createHash('sha256').update(stateBuf).digest('hex'),
            },
          ],
        }),
        { mode: 0o600 },
      );
      await expect(
        restoreManagedLocalBackup(directory, 'pre-upgrade-no-db'),
      ).rejects.toThrow(/no database files to restore/i);

      // Tampering with a backup file is rejected via SHA-256 verification without touching live DB.
      await writeFile(
        path.join(prepared.backupPath!, 'database', 'managed.mv.db'),
        Buffer.from('TAMPERED-BACKUP-DATA'),
        { mode: 0o600 },
      );
      await expect(
        restoreManagedLocalBackup(directory, prepared.backupPath!),
      ).rejects.toThrow(/size mismatch|checksum mismatch/i);
      expect(
        await readFile(path.join(directory, 'database', 'managed.mv.db')),
      ).toEqual(v1Bytes);

      // Path traversal outside backups/ is rejected.
      await expect(
        restoreManagedLocalBackup(directory, '../database'),
      ).rejects.toThrow(/direct snapshot directory/i);

      // Explicit archive-and-reset archives live DB and empties database/ while preserving state.json.
      const archived = await archiveAndResetManagedLocalDatabase(directory, {
        reasonNote: 'dogfood schema reset test',
        now: () => new Date('2026-12-15T01:10:00.000Z'),
      });
      expect(archived.databaseReset).toBe(true);
      expect(archived.archivePath).toBeDefined();
      expect(
        await readFile(
          path.join(archived.archivePath!, 'database', 'managed.mv.db'),
        ),
      ).toEqual(v1Bytes);
      expect(await readdir(path.join(directory, 'database'))).toEqual([]);
      expect(await readFile(path.join(directory, 'state.json'), 'utf8')).toBe(
        stateContent,
      );
    });

    it('enforces the documented default retention window of 5 pre-upgrade snapshots', async () => {
      const { directory } = await createInitializedDataDir(
        Buffer.from('H2-DEFAULT-RETENTION'),
      );
      const createdPaths: string[] = [];
      for (let i = 1; i <= 6; i += 1) {
        const prepared = await prepareManagedLocalStorageForStartup(directory, {
          cliVersion: `0.30.${i}`,
          now: () => new Date(`2026-12-15T00:0${i}:00.000Z`),
        });
        expect(prepared.backupCreated).toBe(true);
        createdPaths.push(prepared.backupPath!);
        await recordManagedLocalStorageReady(directory, {
          cliVersion: `0.30.${i}`,
          backupPath: prepared.backupPath,
          backupReason: prepared.backupReason,
          now: () => new Date(`2026-12-15T00:0${i}:01.000Z`),
        });
      }
      const backups = await listManagedLocalBackups(directory);
      const preUpgrades = backups.filter(
        (entry) => entry.manifest.kind === 'pre-upgrade',
      );
      expect(preUpgrades).toHaveLength(5);
      expect(preUpgrades.map((entry) => entry.path)).toEqual(
        createdPaths.slice(1).reverse(),
      );
    });

    it('computes SHA-256 fingerprint for regular and symlinked JAR files and returns undefined when missing', async () => {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-local-fp-'));
      const jar = path.join(temporary, 'server.jar');
      const content = Buffer.from('FAKE-JAR-CONTENT');
      await writeFile(jar, content);
      await chmod(jar, 0o600);
      const jarLink = path.join(temporary, 'server-link.jar');
      await symlink(jar, jarLink);

      const expected = `sha256:${createHash('sha256').update(content).digest('hex')}`;
      expect(await computeRuntimeFileFingerprint(jar)).toBe(expected);
      expect(await computeRuntimeFileFingerprint(jarLink)).toBe(expected);
      expect(
        await computeRuntimeFileFingerprint(
          path.join(temporary, 'missing.jar'),
        ),
      ).toBeUndefined();
      expect(await computeRuntimeFileFingerprint(undefined)).toBeUndefined();
    });

    it.each([
      [
        'newer',
        'Database schema version 15 is newer than or unsupported',
        'schema-version-newer',
      ],
      ['checksum', 'Migration checksum mismatch', 'flyway-checksum-mismatch'],
    ])(
      'blocks repeated MySQL startup only for the rejected jar: %s',
      async (marker, message, reason) => {
        const dir = (temporary = await mkdtemp(
          path.join(os.tmpdir(), 'schema-guard-'),
        ));
        const options = {
          databaseEngine: 'mysql' as const,
          databaseTarget: 'mysql://localhost/test',
          runtimeFingerprint: 'sha256:a',
          cliVersion: '1.0.0',
        };
        const logPath = path.join(dir, 'server.log');
        await writeFile(logPath, `secret\n${message}\n`);
        await diagnoseManagedLocalStartupFailure({
          ...options,
          dataDirectory: dir,
          logPath,
        });
        await prepareManagedLocalStorageForStartup(dir, options);
        await writeFile(
          logPath,
          `secret\nQWEN_SCHEMA_BLOCKED:${marker}:15:14\n${message}\n`,
        );
        await diagnoseManagedLocalStartupFailure({
          ...options,
          dataDirectory: dir,
          logPath,
        });
        const blocker = await readFile(
          path.join(dir, 'startup-blocker.json'),
          'utf8',
        );
        expect(blocker).not.toContain('secret');
        expect(JSON.parse(blocker)).toMatchObject({
          reason,
          databaseVersion: '15',
          runtimeVersion: '14',
        });
        await expect(
          prepareManagedLocalStorageForStartup(dir, options),
        ).rejects.toThrow(reason);
        const upgraded = { ...options, runtimeFingerprint: 'sha256:b' };
        await prepareManagedLocalStorageForStartup(dir, upgraded);
        await recordManagedLocalStorageReady(dir, upgraded);
        await expect(
          stat(path.join(dir, 'startup-blocker.json')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      },
    );

    it('diagnoses MySQL startup failures with MySQL guidance and redacts secrets', async () => {
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-mysql-diag-'),
      );
      const directory = path.join(temporary, 'data');
      await mkdir(path.join(directory, 'logs'), {
        recursive: true,
        mode: 0o700,
      });
      await chmod(directory, 0o700);
      const logPath = path.join(directory, 'logs', 'server.log');
      const target = 'mysql://127.0.0.1:3306/qwen_managed_agent';

      const cases = [
        [
          'mysql-auth-failed',
          'SQLException: Access denied for user qwen (using password: YES) leak=my-secret-pw\n',
        ],
        [
          'mysql-catalog-invalid',
          "SQLSyntaxErrorException: Unknown database 'qwen_managed_agent'\n",
        ],
        [
          'mysql-connection-failed',
          'com.mysql.cj.jdbc.exceptions.CommunicationsException: Communications link failure\n',
        ],
        [
          'mysql-session-requirements',
          'IllegalStateException: Managed schema requires READ COMMITTED transaction isolation\n',
        ],
        [
          'schema-version-newer',
          'IllegalStateException: Database schema version 99 is newer than or unsupported by this build\n',
        ],
      ] as const;

      for (const [expectedKind, logLine] of cases) {
        await writeFile(logPath, logLine, { mode: 0o600 });
        const diagnosis = await diagnoseManagedLocalStartupFailure({
          dataDirectory: directory,
          logPath,
          databaseEngine: 'mysql',
          databaseTarget: target,
          redactedSecrets: ['my-secret-pw'],
        });
        expect(diagnosis?.kind).toBe(expectedKind);
        expect(diagnosis?.title).not.toContain('H2');
        expect(diagnosis?.formattedMessage).not.toContain('my-secret-pw');
        expect(diagnosis?.formattedMessage).not.toContain('database/managed');
        if (expectedKind === 'mysql-auth-failed') {
          expect(diagnosis?.excerpt).toContain('[REDACTED]');
        }
      }

      await writeFile(logPath, cases[0][1], { mode: 0o600 });
      const withOriginal = await diagnoseManagedLocalStartupFailure({
        dataDirectory: directory,
        logPath,
        databaseEngine: 'mysql',
        databaseTarget: target,
        originalError: 'Java exited before readiness: password=my-secret-pw',
        redactedSecrets: ['my-secret-pw'],
      });
      const firstLine = withOriginal?.formattedMessage.split('\n')[0];
      expect(firstLine).toBe(
        'Java exited before readiness: password=[REDACTED]',
      );
      expect(withOriginal?.formattedMessage).not.toContain('my-secret-pw');
    });

    it('classifies MySQL SELECT privilege denial without schema name as mysql-catalog-invalid ahead of FlywaySqlException', async () => {
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-mysql-priv-diag-'),
      );
      const directory = path.join(temporary, 'data');
      await mkdir(path.join(directory, 'logs'), {
        recursive: true,
        mode: 0o700,
      });
      await chmod(directory, 0o700);
      const logPath = path.join(directory, 'logs', 'server.log');
      const target = 'mysql://127.0.0.1:3306/qwen_managed_agent';

      const realMySql84Log = [
        "Caused by: org.flywaydb.core.internal.exception.FlywaySqlException: Unable to determine value for 'foreign_key_checks' variable",
        '\tat org.flywaydb.database.mysql.MySQLConnection.getIntVariableValue(MySQLConnection.java:68)',
        'Caused by: java.sql.SQLException: connection disabled',
        '\tat org.flywaydb.database.mysql.MySQLConnection.<init>(MySQLConnection.java:57)',
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for table 'user_variables_by_thread'",
        '\tat org.flywaydb.core.internal.jdbc.JdbcTemplate.queryForStringList(JdbcTemplate.java:95)',
        '\tat org.flywaydb.database.mysql.MySQLConnection.hasUserVariableResetCapability(MySQLConnection.java:84)',
      ].join('\n');

      await writeFile(logPath, realMySql84Log, { mode: 0o600 });
      const diagnosis = await diagnoseManagedLocalStartupFailure({
        dataDirectory: directory,
        logPath,
        databaseEngine: 'mysql',
        databaseTarget: target,
      });
      expect(diagnosis?.kind).toBe('mysql-catalog-invalid');
      expect(diagnosis?.excerpt).toContain(
        "SELECT command denied to user 'qwen_managed'@'localhost' for table 'user_variables_by_thread'",
      );
      expect(diagnosis?.recoverySteps.join('\n')).toContain(
        'SELECT on performance_schema.user_variables_by_thread',
      );
      expect(diagnosis?.formattedMessage).toContain(
        'Diagnosis [mysql-catalog-invalid]',
      );

      // Also verify future Flyway read probes that emit a different table name.
      const otherReadProbeLog = [
        'Caused by: org.flywaydb.core.internal.exception.FlywaySqlException: Unable to check MySQL state',
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'127.0.0.1' for table 'session_variables'",
      ].join('\n');
      await writeFile(logPath, otherReadProbeLog, { mode: 0o600 });
      const otherDiagnosis = await diagnoseManagedLocalStartupFailure({
        dataDirectory: directory,
        logPath,
        databaseEngine: 'mysql',
        databaseTarget: target,
      });
      expect(otherDiagnosis?.kind).toBe('mysql-catalog-invalid');
      expect(otherDiagnosis?.excerpt).toContain(
        "SELECT command denied to user 'qwen_managed'@'127.0.0.1' for table 'session_variables'",
      );
      expect(otherDiagnosis?.recoverySteps.join('\n')).toContain(
        'SELECT on performance_schema.session_variables',
      );
      expect(otherDiagnosis?.recoverySteps.join('\n')).toContain(
        'performance_schema.user_variables_by_thread',
      );
      expect(otherDiagnosis?.recoverySteps.join('\n')).not.toContain(
        'Create the target application database',
      );

      // Application-schema table denial should not invent performance_schema.<table_name>
      // and should not ask the operator to create an already-existing database.
      const appTableDenialLog = [
        'Caused by: org.flywaydb.core.internal.exception.FlywaySqlException: Unable to query history',
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for table 'flyway_schema_history'",
      ].join('\n');
      await writeFile(logPath, appTableDenialLog, { mode: 0o600 });
      const appTableDiagnosis = await diagnoseManagedLocalStartupFailure({
        dataDirectory: directory,
        logPath,
        databaseEngine: 'mysql',
        databaseTarget: target,
      });
      expect(appTableDiagnosis?.kind).toBe('mysql-catalog-invalid');
      const appTableSteps = appTableDiagnosis?.recoverySteps.join('\n') ?? '';
      expect(appTableSteps).toContain(
        'qwen_managed_agent.flyway_schema_history',
      );
      expect(appTableSteps).not.toContain(
        'performance_schema.flyway_schema_history',
      );
      expect(appTableSteps).not.toContain(
        'Create the target application database',
      );
      expect(appTableSteps).toContain(
        'performance_schema.user_variables_by_thread',
      );

      // Column-level SELECT denial (ER_COLUMNACCESS_DENIED_ERROR) should name the column and table.
      const columnDenialLog =
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for column 'name' in table 'agents'\n";
      await writeFile(logPath, columnDenialLog, { mode: 0o600 });
      const columnDiagnosis = await diagnoseManagedLocalStartupFailure({
        dataDirectory: directory,
        logPath,
        databaseEngine: 'mysql',
        databaseTarget: target,
      });
      expect(columnDiagnosis?.kind).toBe('mysql-catalog-invalid');
      const columnSteps = columnDiagnosis?.recoverySteps.join('\n') ?? '';
      expect(columnSteps).toContain("column 'name'");
      expect(columnSteps).toContain('qwen_managed_agent.agents');
      expect(columnSteps).not.toContain('performance_schema.agents');
      expect(columnSteps).not.toContain(
        'Create the target application database',
      );
      expect(columnSteps).toContain(
        'performance_schema.user_variables_by_thread',
      );

      // Unparseable SELECT denial should emit generic table/column guidance plus the baseline prerequisite.
      const unparseableDenialLog =
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost'\n";
      await writeFile(logPath, unparseableDenialLog, { mode: 0o600 });
      const unparseableDiagnosis = await diagnoseManagedLocalStartupFailure({
        dataDirectory: directory,
        logPath,
        databaseEngine: 'mysql',
        databaseTarget: target,
      });
      expect(unparseableDiagnosis?.kind).toBe('mysql-catalog-invalid');
      const unparseableSteps =
        unparseableDiagnosis?.recoverySteps.join('\n') ?? '';
      expect(unparseableSteps).toContain(
        'table or column named in the log details',
      );
      expect(unparseableSteps).not.toContain(
        'Create the target application database',
      );
      expect(unparseableSteps).toContain(
        'performance_schema.user_variables_by_thread',
      );

      // Adjacent denial line before the matched user_variables_by_thread line must not hijack extraction.
      const adjacentDenialsLog = [
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for table 'agents'",
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for table 'user_variables_by_thread'",
      ].join('\n');
      await writeFile(logPath, adjacentDenialsLog, { mode: 0o600 });
      const adjacentDiagnosis = await diagnoseManagedLocalStartupFailure({
        dataDirectory: directory,
        logPath,
        databaseEngine: 'mysql',
        databaseTarget: target,
      });
      expect(adjacentDiagnosis?.kind).toBe('mysql-catalog-invalid');
      const adjacentSteps = adjacentDiagnosis?.recoverySteps.join('\n') ?? '';
      expect(adjacentSteps).toContain(
        'performance_schema.user_variables_by_thread',
      );
      expect(adjacentSteps).not.toContain('agents');
      expect(adjacentSteps).not.toContain(
        'Create the target application database',
      );
    });

    it('refuses H2 startup when storage metadata is corrupt and no H2 database files establish ownership', async () => {
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-corrupt-meta-'),
      );
      const directory = path.join(temporary, 'data');
      await mkdir(directory, { mode: 0o700 });
      await chmod(directory, 0o700);
      await writeFile(
        path.join(directory, 'storage-meta.json'),
        '{"schemaVersion":1,"databaseEngine":"mysql"',
        { mode: 0o600 },
      );

      await expect(
        prepareManagedLocalStorageForStartup(directory, {
          cliVersion: '0.31.0',
        }),
      ).rejects.toThrow(
        /corrupt and no embedded H2 database files exist to establish ownership/u,
      );
      await expect(stat(path.join(directory, 'database'))).rejects.toThrow();
    });

    it('refuses incomplete MySQL metadata before rewriting its missing databaseTarget', async () => {
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-incomplete-meta-'),
      );
      const directory = path.join(temporary, 'data');
      await mkdir(directory, { mode: 0o700 });
      await chmod(directory, 0o700);
      const metaPath = path.join(directory, 'storage-meta.json');
      const original = '{"schemaVersion":1,"databaseEngine":"mysql"}\n';
      await writeFile(metaPath, original, { mode: 0o600 });

      await expect(
        prepareManagedLocalStorageForStartup(directory, {
          cliVersion: '0.31.0',
          databaseEngine: 'mysql',
          databaseTarget: 'mysql://127.0.0.1:3306/qwen_a',
        }),
      ).rejects.toThrow(/without a databaseTarget/u);
      expect(await readFile(metaPath, 'utf8')).toBe(original);
      await expect(
        prepareManagedLocalStorageForStartup(directory, {
          cliVersion: '0.31.0',
        }),
      ).rejects.toThrow(/bound to MySQL/u);
    });

    it('fails MySQL startup preparation when the durable binding cannot be written', async (ctx) => {
      if (process.getuid?.() === 0) {
        ctx.skip();
        return;
      }
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-readonly-binding-'),
      );
      const directory = path.join(temporary, 'data');
      await mkdir(directory, { mode: 0o700 });
      await chmod(directory, 0o500);
      try {
        await expect(
          prepareManagedLocalStorageForStartup(directory, {
            cliVersion: '0.31.0',
            databaseEngine: 'mysql',
            databaseTarget: 'mysql://127.0.0.1:3306/qwen_a',
          }),
        ).rejects.toThrow(/EACCES|permission denied/u);
      } finally {
        await chmod(directory, 0o700);
      }
      await expect(
        stat(path.join(directory, 'storage-meta.json')),
      ).rejects.toThrow();
    });

    it('reads storage-meta.json with no-follow/size bounds and checks MySQL compatibility from one snapshot', async () => {
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-meta-bounds-'),
      );
      const directory = path.join(temporary, 'data');
      await mkdir(directory, { mode: 0o700 });
      const metaPath = path.join(directory, 'storage-meta.json');

      const externalMeta = path.join(temporary, 'external-meta.json');
      await writeFile(externalMeta, '{"schemaVersion":1}', { mode: 0o600 });
      await symlink(externalMeta, metaPath);
      await expect(readManagedLocalStorageMeta(directory)).rejects.toThrow(
        /symbolic links/u,
      );
      await rm(metaPath, { force: true });

      await mkdir(metaPath, { mode: 0o700 });
      await expect(readManagedLocalStorageMeta(directory)).rejects.toThrow(
        /regular file/u,
      );
      await rm(metaPath, { recursive: true, force: true });

      const target = 'mysql://127.0.0.1:3306/qwen_single_read';
      const boundaryMeta = JSON.stringify({
        schemaVersion: 1,
        databaseEngine: 'mysql',
        databaseTarget: target,
      });
      const paddedTo = (bytes: number) =>
        boundaryMeta + ' '.repeat(bytes - Buffer.byteLength(boundaryMeta));

      await writeFile(metaPath, paddedTo(70 * 1024), { mode: 0o600 });
      expect(await readManagedLocalStorageMeta(directory)).toEqual({
        meta: undefined,
        corrupt: true,
      });

      await writeFile(metaPath, paddedTo(64 * 1024 + 1), { mode: 0o600 });
      expect(await readManagedLocalStorageMeta(directory)).toEqual({
        meta: undefined,
        corrupt: true,
      });

      await writeFile(metaPath, paddedTo(64 * 1024), { mode: 0o600 });
      expect(await readManagedLocalStorageMeta(directory)).toEqual({
        meta: {
          schemaVersion: 1,
          databaseEngine: 'mysql',
          databaseTarget: target,
        },
        corrupt: false,
      });

      await writeFile(
        metaPath,
        JSON.stringify({
          schemaVersion: 1,
          databaseEngine: 'mysql',
          databaseTarget: target,
        }),
        { mode: 0o600 },
      );
      const snapshot = await inspectManagedLocalStorageState(directory);
      expect(snapshot?.binding).toEqual({ engine: 'mysql', target });
      await rm(directory, { recursive: true, force: true });
      expect(() =>
        checkManagedLocalMySqlRestartCompatibility(snapshot!, target),
      ).not.toThrow();
      expect(() =>
        checkManagedLocalMySqlRestartCompatibility(
          snapshot!,
          'mysql://127.0.0.1:3306/other_db',
        ),
      ).toThrow(/bound to MySQL database/u);
    });
  },
);
