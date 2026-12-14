/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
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
  computeRuntimeFileFingerprint,
  diagnoseManagedLocalStartupFailure,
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

describe('managed-local-storage-doctor', () => {
  it('skips backup on fresh empty database and backs up untracked existing database once', async () => {
    const { directory, stateContent } = await createInitializedDataDir();

    const emptyResult = await prepareManagedLocalStorageForStartup(directory, {
      cliVersion: '0.30.0',
    });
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

    const firstBackup = await prepareManagedLocalStorageForStartup(directory, {
      cliVersion: '0.30.0',
      runtimeFingerprint: 'sha256:jar-v2',
    });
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
    });
    const sameRestart = await prepareManagedLocalStorageForStartup(directory, {
      cliVersion: '0.30.0',
      runtimeFingerprint: 'sha256:jar-v2',
    });
    expect(sameRestart.backupCreated).toBe(false);
    expect(sameRestart.latestBackupPath).toBe(firstBackup.backupPath);

    // Same CLI version with rebuilt server JAR triggers runtime-change backup.
    const runtimeChanged = await prepareManagedLocalStorageForStartup(
      directory,
      {
        cliVersion: '0.30.0',
        runtimeFingerprint: 'sha256:jar-v3',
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
      },
    );
    expect(versionUpgraded.backupCreated).toBe(true);
    expect(versionUpgraded.backupReason).toBe('version-upgrade');

    // Retrying the same failed upgrade without DB changes reuses the identical
    // verified snapshot instead of churning retention slots.
    const retriedFailedUpgrade = await prepareManagedLocalStorageForStartup(
      directory,
      {
        cliVersion: '0.31.0',
        runtimeFingerprint: 'sha256:jar-v3',
      },
    );
    expect(retriedFailedUpgrade.backupCreated).toBe(false);
    expect(retriedFailedUpgrade.backupPath).toBe(versionUpgraded.backupPath);
    expect(retriedFailedUpgrade.latestBackupPath).toBe(
      versionUpgraded.backupPath,
    );
  });

  it('enforces bounded pre-upgrade retention while preserving user/other directories', async () => {
    const { directory } = await createInitializedDataDir(
      Buffer.from('H2-RETENTION-DATA'),
    );
    const backupsDir = path.join(directory, 'backups');
    await mkdir(backupsDir, { recursive: true, mode: 0o700 });

    // Misleadingly named directory without a valid manifest + non-pre-upgrade archive + stale tmp dir.
    const userMisleadingDir = path.join(backupsDir, 'pre-upgrade-user-keep');
    await mkdir(userMisleadingDir, { mode: 0o700 });
    await writeFile(path.join(userMisleadingDir, 'notes.txt'), 'do not delete');

    const staleTmpDir = path.join(backupsDir, '.tmp-pre-upgrade-abandoned');
    await mkdir(staleTmpDir, { mode: 0o700 });

    const resetResult = await archiveAndResetManagedLocalDatabase(directory, {
      now: () => new Date('2026-12-15T00:00:00.000Z'),
    });
    expect(resetResult.archivePath).toBeDefined();
    // Re-seed database after archive reset so pre-upgrade snapshots run.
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

    const backups = await listManagedLocalBackups(directory);
    const preUpgrades = backups.filter(
      (b) => b.manifest.kind === 'pre-upgrade',
    );
    expect(preUpgrades).toHaveLength(3);
    expect(preUpgrades.map((b) => b.path)).toEqual([
      createdPaths[4],
      createdPaths[3],
      createdPaths[2],
    ]);

    // Misleadingly named user dir and archived-reset dir remain untouched; stale .tmp dir cleaned.
    const rawEntries = await readdir(backupsDir);
    expect(rawEntries).toContain('pre-upgrade-user-keep');
    expect(rawEntries).toContain(path.basename(resetResult.archivePath!));
    expect(rawEntries).not.toContain('.tmp-pre-upgrade-abandoned');
  });

  it('backs up when storage-meta.json is corrupt and refuses symlinks in database/', async () => {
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
      prepareManagedLocalStorageForStartup(directory, { cliVersion: '0.31.0' }),
    ).rejects.toThrow(/symbolic link/i);
  });

  it('diagnoses schema/Flyway failures using only incremental log tail and includes backup guidance', async () => {
    const { directory } = await createInitializedDataDir(
      Buffer.from('H2-DIAG-TEST'),
    );
    const prepared = await prepareManagedLocalStorageForStartup(directory, {
      cliVersion: '0.30.0',
    });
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

    // New Flyway checksum failure after offset is accurately classified and cites backup path.
    const offsetBeforeUpgrade = await captureLogOffset(logPath);
    const existing = await readFile(logPath, 'utf8');
    await writeFile(
      logPath,
      existing +
        'Caused by: org.flywaydb.core.api.exception.FlywayValidateException: Validate failed: Migrations have failed validation\n' +
        'Migration checksum mismatch for migration version 1\n' +
        '-> Applied to database : 123456\n' +
        '-> Resolved locally    : 999999\n',
      { mode: 0o600 },
    );
    const diag = await diagnoseManagedLocalStartupFailure({
      dataDirectory: directory,
      logPath,
      logStartOffset: offsetBeforeUpgrade,
      originalError: `server exited (1). See ${logPath}`,
    });
    expect(diag).toBeDefined();
    expect(diag!.kind).toBe('flyway-checksum-mismatch');
    expect(diag!.backupPath).toBe(prepared.backupPath);
    expect(diag!.formattedMessage).toContain(prepared.backupPath!);
    expect(diag!.formattedMessage).toContain('NOT deleted');
    expect(diag!.formattedMessage).toContain(
      `replace ${path.join(directory, 'database')} contents with ${path.join(prepared.backupPath!, 'database')}`,
    );
    expect(diag!.formattedMessage).toContain('previous CLI version');
    expect(diag!.formattedMessage).toContain(
      `move ${path.join(directory, 'database')} into ${path.join(directory, 'backups')}`,
    );

    // Also verifies schema-version-newer and database-locked classification.
    const offset2 = await captureLogOffset(logPath);
    await writeFile(
      logPath,
      (await readFile(logPath, 'utf8')) +
        'IllegalStateException: Database schema version 2 is newer than or unsupported by this server distribution (latest supported: 1)\n',
      { mode: 0o600 },
    );
    const newerDiag = await diagnoseManagedLocalStartupFailure({
      dataDirectory: directory,
      logPath,
      logStartOffset: offset2,
    });
    expect(newerDiag?.kind).toBe('schema-version-newer');
    expect(newerDiag?.formattedMessage).toContain(prepared.backupPath!);
    expect(newerDiag?.formattedMessage).toContain(
      'newer Qwen Code CLI release',
    );
    expect(newerDiag?.formattedMessage).not.toContain(
      `replace ${path.join(directory, 'database')} contents`,
    );

    const offset3 = await captureLogOffset(logPath);
    await writeFile(
      logPath,
      (await readFile(logPath, 'utf8')) +
        'org.h2.jdbc.JdbcSQLNonTransientConnectionException: Database may be already in use: locked by another process\n',
      { mode: 0o600 },
    );
    const lockedDiag = await diagnoseManagedLocalStartupFailure({
      dataDirectory: directory,
      logPath,
      logStartOffset: offset3,
    });
    expect(lockedDiag?.kind).toBe('database-locked');
  });

  it('supports verified non-destructive restore and archive-reset while respecting launcher lock', async () => {
    const v1Bytes = Buffer.from('H2-V1-ORIGINAL-BYTES');
    const { directory, stateContent } = await createInitializedDataDir(v1Bytes);
    const prepared = await prepareManagedLocalStorageForStartup(directory, {
      cliVersion: '0.30.0',
      now: () => new Date('2026-12-15T01:00:00.000Z'),
    });
    expect(prepared.backupPath).toBeDefined();

    // Mutate live database to simulate a broken upgrade state.
    const brokenBytes = Buffer.from('H2-BROKEN-UPGRADE-BYTES');
    await writeFile(
      path.join(directory, 'database', 'managed.mv.db'),
      brokenBytes,
      { mode: 0o600 },
    );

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

    // Restore snapshots broken live state to pre-restore-* and restores V1 bytes cleanly.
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
    expect(
      await readFile(
        path.join(restored.preRestoreBackupPath, 'database', 'managed.mv.db'),
      ),
    ).toEqual(brokenBytes);
    expect((await stat(path.join(directory, 'database'))).mode & 0o777).toBe(
      0o700,
    );
    expect(
      (await stat(path.join(directory, 'database', 'managed.mv.db'))).mode &
        0o777,
    ).toBe(0o600);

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

  it('computes SHA-256 fingerprint for regular JAR files and returns undefined for missing files', async () => {
    temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-local-fp-'));
    const jar = path.join(temporary, 'server.jar');
    const content = Buffer.from('FAKE-JAR-CONTENT');
    await writeFile(jar, content);
    await chmod(jar, 0o600);

    const fp = await computeRuntimeFileFingerprint(jar);
    expect(fp).toBe(
      `sha256:${createHash('sha256').update(content).digest('hex')}`,
    );
    expect(
      await computeRuntimeFileFingerprint(path.join(temporary, 'missing.jar')),
    ).toBeUndefined();
    expect(await computeRuntimeFileFingerprint(undefined)).toBeUndefined();
  });
});
