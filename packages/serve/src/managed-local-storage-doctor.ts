/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import { createConnection } from 'node:net';
import path from 'node:path';
import { readRangeAsync } from '@qwen-code/qwen-code-core/noFollowOpen';
import lockfile from 'proper-lockfile';
import type { BackupStreamFile } from './backup/engine.js';
import { openNoFollowRegularFileForRead } from './no-follow-open.js';

const OWNER_DIRECTORY = 0o700;
const OWNER_FILE = 0o600;
export const STORAGE_META_FILE = 'storage-meta.json';
const RESET_IN_PROGRESS_FILE = '.reset-in-progress.json';
const BACKUPS_DIR = 'backups';
const BACKUP_MANIFEST_FILE = 'backup-manifest.json';
const DEFAULT_MAX_PRE_UPGRADE_BACKUPS = 5;
const MAX_DIAGNOSTIC_LOG_BYTES = 64 * 1024;
const MAX_CONTROL_FILE_BYTES = 16 * 1024;
const MAX_STORAGE_META_BYTES = 64 * 1024;

const DISPLACED_DB_DIR_NAME_PATTERN = /^\.tmp-displaced-db-[a-zA-Z0-9-]+$/u;

interface ResetInProgressMarker {
  schemaVersion: 1;
  archivePath: string;
  startedAt: string;
  hadDatabase: boolean;
  hadWorkspaces: boolean;
  displacedDbName?: string;
}

export type ManagedLocalBackupKind =
  | 'portable'
  | 'pre-upgrade'
  | 'pre-restore'
  | 'archived-reset';

export type ManagedLocalBackupReason =
  | 'portable'
  | 'version-upgrade'
  | 'runtime-change'
  | 'untracked-existing-database'
  | 'corrupt-metadata'
  | 'pre-restore'
  | 'manual-reset';

export interface ManagedLocalStorageMeta {
  schemaVersion: 1;
  databaseEngine?: 'h2' | 'mysql';
  databaseTarget?: string;
  lastSuccessfulCliVersion?: string;
  lastSuccessfulRuntimeFingerprint?: string;
  lastSuccessfulStartupAt?: string;
  lastBackupPath?: string;
  lastBackupAt?: string;
  lastBackupReason?: ManagedLocalBackupReason;
  lastArchiveResetPath?: string;
}

export interface ManagedLocalBackupFileEntry {
  relativePath: string;
  bytes: number;
  sha256: string;
}

export interface ManagedLocalBackupManifest {
  schemaVersion: 1;
  kind: ManagedLocalBackupKind;
  reason: ManagedLocalBackupReason;
  createdAt: string;
  previousCliVersion?: string;
  targetCliVersion?: string;
  previousRuntimeFingerprint?: string;
  targetRuntimeFingerprint?: string;
  note?: string;
  archivedWorkspaces?: boolean;
  files: ManagedLocalBackupFileEntry[];
}

export interface ManagedLocalBackupInfo {
  name: string;
  path: string;
  manifest: ManagedLocalBackupManifest;
}

export interface ManagedLocalStartupPrepareOptions {
  cliVersion: string;
  runtimeFingerprint?: string;
  databaseEngine?: 'h2' | 'mysql';
  databaseTarget?: string;
  maxBackups?: number;
  now?: () => Date;
}

export interface ManagedLocalStartupStorageResult {
  backupCreated: boolean;
  backupPath?: string;
  backupCreatedAt?: string;
  backupReason?: ManagedLocalBackupReason;
  latestBackupPath?: string;
  previousCliVersion?: string;
  previousRuntimeFingerprint?: string;
  prunedBackups: string[];
}

export type ManagedLocalFailureKind =
  | 'flyway-checksum-mismatch'
  | 'schema-version-newer'
  | 'history-only-catalog'
  | 'schema-validation-failed'
  | 'flyway-migration-failed'
  | 'database-locked'
  | 'h2-file-incompatible'
  | 'mysql-connection-failed'
  | 'mysql-auth-failed'
  | 'mysql-catalog-invalid'
  | 'mysql-session-requirements';

export interface ManagedLocalStorageDiagnosis {
  kind: ManagedLocalFailureKind;
  title: string;
  excerpt: string;
  dataDirectory: string;
  logPath: string;
  backupPath?: string;
  recoverySteps: string[];
  formattedMessage: string;
}

export interface DiagnoseManagedLocalStartupFailureOptions {
  dataDirectory: string;
  logPath: string;
  logStartOffset?: number;
  runtimeFingerprint?: string;
  backupPath?: string;
  originalError?: string;
  databaseEngine?: 'h2' | 'mysql';
  databaseTarget?: string;
  redactedSecrets?: readonly string[];
}

export interface RestoreManagedLocalBackupResult {
  restoredFrom: string;
  preRestoreBackupPath: string;
  restoredFiles: string[];
}

export interface ArchiveAndResetManagedLocalDatabaseResult {
  archivePath?: string;
  archivedFiles: string[];
  databaseReset: boolean;
  workspacesReset: boolean;
}

interface BackupSnapshotParams {
  dataDirectory: string;
  kind: ManagedLocalBackupKind;
  reason: ManagedLocalBackupReason;
  previousCliVersion?: string;
  targetCliVersion?: string;
  previousRuntimeFingerprint?: string;
  targetRuntimeFingerprint?: string;
  note?: string;
  archivedWorkspaces?: boolean;
  now: Date;
}

interface FailurePattern {
  kind: ManagedLocalFailureKind;
  title: string;
  mysqlTitle?: string;
  engine?: 'h2' | 'mysql';
  patterns: RegExp[];
}

const FAILURE_PATTERNS: FailurePattern[] = [
  {
    kind: 'mysql-auth-failed',
    engine: 'mysql',
    title: 'MySQL authentication or key retrieval failed',
    patterns: [
      /Access denied for user/i,
      /Public Key Retrieval is not allowed/i,
    ],
  },
  {
    kind: 'mysql-catalog-invalid',
    engine: 'mysql',
    title:
      'MySQL database catalog is missing, reserved, or lacks required privileges',
    patterns: [
      /Unknown database\s+'[^']+'/i,
      /Managed schema requires a dedicated application catalog/i,
      /SELECT command denied.*performance_schema/i,
      /SELECT command denied.*user_variables_by_thread/i,
      /SELECT command denied to user/i,
      /CREATE command denied to user/i,
    ],
  },
  {
    kind: 'mysql-session-requirements',
    engine: 'mysql',
    title:
      'MySQL server session configuration does not meet Managed schema requirements',
    patterns: [
      /Managed schema requires strict SQL mode/i,
      /Managed schema requires READ COMMITTED/i,
      /Managed schema requires MariaDB CHECK enforcement/i,
      /Managed schema requires MySQL/i,
    ],
  },
  {
    kind: 'mysql-connection-failed',
    engine: 'mysql',
    title: 'Cannot connect to the configured MySQL server',
    patterns: [
      /CommunicationsException/i,
      /Communications link failure/i,
      /SQLNonTransientConnectionException/i,
      /Could not create connection to database server/i,
      /java\.net\.ConnectException/i,
      /java\.net\.UnknownHostException/i,
    ],
  },
  {
    kind: 'flyway-checksum-mismatch',
    title: 'Local H2 database failed Flyway checksum validation',
    mysqlTitle: 'MySQL database failed Flyway checksum validation',
    patterns: [
      /Migration checksum mismatch/i,
      /Frozen V1 Managed schema baseline digest mismatch/i,
      /Validate failed:\s*Migrations have failed validation/i,
      /Flyway migration validation failed before incremental upgrade/i,
    ],
  },
  {
    kind: 'schema-version-newer',
    title:
      'Local H2 database schema version is newer than this CLI distribution',
    mysqlTitle:
      'MySQL database schema version is newer than this CLI distribution',
    patterns: [
      /Database schema version\s+\S+\s+is newer than or unsupported/i,
      /Detected applied migration not resolved locally/i,
    ],
  },
  {
    kind: 'history-only-catalog',
    title: 'Local H2 database contains only Flyway history without tables',
    mysqlTitle: 'MySQL database contains only Flyway history without tables',
    patterns: [/A history-only catalog is not a fresh Managed database/i],
  },
  {
    kind: 'schema-validation-failed',
    title: 'Local H2 database schema does not match this server build',
    mysqlTitle: 'MySQL database schema does not match this server build',
    patterns: [
      /Managed schema validation failed/i,
      /Managed schema must contain exactly/i,
      /Managed schema column/i,
      /Managed schema check differs/i,
      /Managed schema index differs/i,
      /Managed schema primary key differs/i,
    ],
  },
  {
    kind: 'flyway-migration-failed',
    title: 'Incremental Flyway migration failed on the local H2 database',
    mysqlTitle: 'Incremental Flyway migration failed on the MySQL database',
    patterns: [
      /FlywayMigrateException/i,
      /FlywaySqlException/i,
      /Migration V[0-9._]+.*failed/i,
    ],
  },
  {
    kind: 'database-locked',
    engine: 'h2',
    title: 'Local H2 database file is locked by another process',
    patterns: [/Database may be already in use/i],
  },
  {
    kind: 'h2-file-incompatible',
    engine: 'h2',
    title: 'Local H2 database file format is corrupted or incompatible',
    patterns: [
      /Unsupported database file version/i,
      /MVStoreException/i,
      /File corrupted while reading record/i,
    ],
  },
];

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function assertNotSymlinkIfExists(targetPath: string): Promise<boolean> {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new Error(
        `Managed local storage refuses symbolic links: ${targetPath}`,
      );
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function ensurePrivateDirectory(directoryPath: string): Promise<void> {
  const exists = await assertNotSymlinkIfExists(directoryPath);
  if (!exists) {
    await mkdir(directoryPath, { recursive: true, mode: OWNER_DIRECTORY });
  }
  const info = await lstat(directoryPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(
      `Managed local storage path must be a directory: ${directoryPath}`,
    );
  }
  await chmod(directoryPath, OWNER_DIRECTORY);
}

/**
 * Read-only inspection for a recorded managed-local data directory. Returns
 * undefined only when the path does not exist; symlinks, non-directories, and
 * inspection errors are rejected.
 */
export async function inspectManagedLocalDataDirectory(
  dataDirectory: string,
): Promise<string | undefined> {
  const resolved = path.resolve(dataDirectory);
  let info;
  try {
    info = await lstat(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(
      `Managed local data directory must be a non-symlink directory: ${resolved}`,
    );
  }
  return realpath(resolved);
}

async function resolveSafeDataDirectory(
  dataDirectory: string,
): Promise<string> {
  const canonical = await inspectManagedLocalDataDirectory(dataDirectory);
  if (!canonical) {
    throw new Error(
      `Managed local data directory does not exist: ${path.resolve(dataDirectory)}`,
    );
  }
  return canonical;
}

async function measureAndHashFile(
  filePath: string,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function sha256File(filePath: string): Promise<string> {
  return (await measureAndHashFile(filePath)).sha256;
}

export async function computeRuntimeFileFingerprint(
  filePath?: string,
): Promise<string | undefined> {
  if (!filePath) {
    return undefined;
  }
  try {
    // Follow symlinks for externally installed server JARs to match
    // resolveManagedLocalRuntime(), which validates server.jar with stat().
    const info = await stat(filePath);
    if (!info.isFile()) {
      return undefined;
    }
    return `sha256:${await sha256File(filePath)}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function formatUtcTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

async function writeJsonAtomically(
  filePath: string,
  payload: unknown,
): Promise<void> {
  const dir = path.dirname(filePath);
  const tempPath = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${randomUUID()}`,
  );
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  let handle;
  try {
    handle = await open(tempPath, 'wx', OWNER_FILE);
    await handle.writeFile(serialized, 'utf8');
    await handle.chmod(OWNER_FILE);
    await handle.close();
    handle = undefined;
    await rename(tempPath, filePath);
    await chmod(filePath, OWNER_FILE).catch(() => {});
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export function parseManagedLocalStorageMeta(
  raw: unknown,
): ManagedLocalStorageMeta | undefined {
  if (!isObjectRecord(raw) || raw['schemaVersion'] !== 1) {
    return undefined;
  }
  const optionalString = (key: string): string | undefined => {
    const value = raw[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
  const meta: ManagedLocalStorageMeta = { schemaVersion: 1 };
  const databaseEngine = optionalString('databaseEngine');
  const databaseTarget = optionalString('databaseTarget');
  const lastSuccessfulCliVersion = optionalString('lastSuccessfulCliVersion');
  const lastSuccessfulRuntimeFingerprint = optionalString(
    'lastSuccessfulRuntimeFingerprint',
  );
  const lastSuccessfulStartupAt = optionalString('lastSuccessfulStartupAt');
  const lastBackupPath = optionalString('lastBackupPath');
  const lastBackupAt = optionalString('lastBackupAt');
  const lastBackupReason = optionalString('lastBackupReason');
  const lastArchiveResetPath = optionalString('lastArchiveResetPath');
  if (databaseEngine === 'h2' || databaseEngine === 'mysql') {
    meta.databaseEngine = databaseEngine;
  }
  if (databaseTarget) {
    meta.databaseTarget = databaseTarget;
  }
  if (lastSuccessfulCliVersion) {
    meta.lastSuccessfulCliVersion = lastSuccessfulCliVersion;
  }
  if (lastSuccessfulRuntimeFingerprint) {
    meta.lastSuccessfulRuntimeFingerprint = lastSuccessfulRuntimeFingerprint;
  }
  if (lastSuccessfulStartupAt) {
    meta.lastSuccessfulStartupAt = lastSuccessfulStartupAt;
  }
  if (lastBackupPath) {
    meta.lastBackupPath = lastBackupPath;
  }
  if (lastBackupAt) {
    meta.lastBackupAt = lastBackupAt;
  }
  if (
    lastBackupReason === 'version-upgrade' ||
    lastBackupReason === 'runtime-change' ||
    lastBackupReason === 'untracked-existing-database' ||
    lastBackupReason === 'corrupt-metadata' ||
    lastBackupReason === 'pre-restore' ||
    lastBackupReason === 'manual-reset'
  ) {
    meta.lastBackupReason = lastBackupReason;
  }
  if (lastArchiveResetPath) {
    meta.lastArchiveResetPath = lastArchiveResetPath;
  }
  return meta;
}

export interface ManagedLocalStorageState {
  canonicalDataDirectory: string;
  meta?: ManagedLocalStorageMeta;
  corrupt: boolean;
  dbFiles: readonly string[];
  binding?: { engine: 'h2' | 'mysql'; target?: string };
}

function corruptMetadataWithoutH2Error(canonicalDir: string): Error {
  return new Error(
    `Managed local storage metadata (${path.join(canonicalDir, STORAGE_META_FILE)}) is corrupt and no embedded H2 database files exist to establish ownership; inspect or choose a fresh --managed-data-dir.`,
  );
}

export async function readManagedLocalStorageMeta(
  dataDirectory: string,
): Promise<{ meta?: ManagedLocalStorageMeta; corrupt: boolean }> {
  const metaPath = path.join(dataDirectory, STORAGE_META_FILE);
  const missing = { meta: undefined, corrupt: false };
  const corrupt = { meta: undefined, corrupt: true };
  const symlinkErr = () =>
    new Error(`Managed local storage refuses symbolic links: ${metaPath}`);
  const regularErr = () =>
    new Error(
      `Managed local storage metadata must be a regular file: ${metaPath}`,
    );

  let opened;
  try {
    opened = await openNoFollowRegularFileForRead(metaPath);
  } catch {
    return corrupt;
  }
  if (!opened.ok) {
    if (opened.kind === 'missing') return missing;
    if (opened.kind === 'symlink') throw symlinkErr();
    if (opened.kind === 'unverifiable') {
      throw new Error(
        `Managed local storage metadata file identity cannot be verified: ${metaPath}`,
      );
    }
    throw regularErr();
  }
  try {
    if (opened.stat.size > MAX_STORAGE_META_BYTES) return corrupt;
    const buf = Buffer.alloc(MAX_STORAGE_META_BYTES + 1);
    try {
      const offset = await readRangeAsync(opened.handle, buf, buf.length, 0);
      if (offset > MAX_STORAGE_META_BYTES) return corrupt;
      const meta = parseManagedLocalStorageMeta(
        JSON.parse(buf.subarray(0, offset).toString('utf8')),
      );
      return meta ? { meta, corrupt: false } : corrupt;
    } catch {
      return corrupt;
    }
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

async function listDatabaseRegularFiles(
  dataDirectory: string,
): Promise<string[]> {
  const dbDir = path.join(dataDirectory, 'database');
  const exists = await assertNotSymlinkIfExists(dbDir);
  if (!exists) {
    return [];
  }
  const dbInfo = await lstat(dbDir);
  if (!dbInfo.isDirectory()) {
    throw new Error(`Managed local database path is not a directory: ${dbDir}`);
  }
  const entries = (await readdir(dbDir)).sort();
  const files: string[] = [];
  for (const name of entries) {
    const fullPath = path.join(dbDir, name);
    const info = await lstat(fullPath);
    if (info.isSymbolicLink()) {
      throw new Error(
        `Managed local database refuses symbolic link: ${fullPath}`,
      );
    }
    if (!info.isFile()) {
      throw new Error(
        `Managed local database contains non-regular entry: ${fullPath}`,
      );
    }
    files.push(name);
  }
  return files;
}

async function copyFileSecure(
  sourcePath: string,
  destinationPath: string,
  relativePath: string,
): Promise<ManagedLocalBackupFileEntry> {
  const info = await lstat(sourcePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(
      `Managed local backup requires regular file: ${sourcePath}`,
    );
  }
  await copyFile(sourcePath, destinationPath);
  await chmod(destinationPath, OWNER_FILE);
  const destInfo = await lstat(destinationPath);
  if (destInfo.isSymbolicLink() || !destInfo.isFile()) {
    throw new Error(
      `Managed local backup destination is not a regular file: ${destinationPath}`,
    );
  }
  const { bytes, sha256 } = await measureAndHashFile(destinationPath);
  if (destInfo.size !== bytes) {
    throw new Error(
      `Managed local backup copy size changed during hashing: ${destinationPath}`,
    );
  }
  return {
    relativePath,
    bytes,
    sha256,
  };
}

async function createAtomicSnapshot(params: BackupSnapshotParams): Promise<{
  path: string;
  name: string;
  manifest: ManagedLocalBackupManifest;
}> {
  const backupsDir = path.join(params.dataDirectory, BACKUPS_DIR);
  await ensurePrivateDirectory(backupsDir);

  const shortId = randomUUID().slice(0, 8);
  const finalName = `${params.kind}-${formatUtcTimestamp(params.now)}-${shortId}`;
  const stagingDir = path.join(
    backupsDir,
    `.tmp-${params.kind}-${randomUUID()}`,
  );
  const finalDir = path.join(backupsDir, finalName);

  try {
    await mkdir(stagingDir, { mode: OWNER_DIRECTORY });
    await chmod(stagingDir, OWNER_DIRECTORY);
    const stagedDbDir = path.join(stagingDir, 'database');
    await mkdir(stagedDbDir, { mode: OWNER_DIRECTORY });
    await chmod(stagedDbDir, OWNER_DIRECTORY);

    const files: ManagedLocalBackupFileEntry[] = [];
    const dbFiles =
      params.kind === 'portable'
        ? ['managed.mv.db']
        : await listDatabaseRegularFiles(params.dataDirectory);
    for (const fileName of dbFiles) {
      files.push(
        await copyFileSecure(
          path.join(params.dataDirectory, 'database', fileName),
          path.join(stagedDbDir, fileName),
          `database/${fileName}`,
        ),
      );
    }

    const statePath = path.join(params.dataDirectory, 'state.json');
    if (await assertNotSymlinkIfExists(statePath)) {
      files.push(
        await copyFileSecure(
          statePath,
          path.join(stagingDir, 'state.json'),
          'state.json',
        ),
      );
    }

    const metaPath = path.join(params.dataDirectory, STORAGE_META_FILE);
    if (await assertNotSymlinkIfExists(metaPath)) {
      files.push(
        await copyFileSecure(
          metaPath,
          path.join(stagingDir, STORAGE_META_FILE),
          STORAGE_META_FILE,
        ),
      );
    }

    const manifest: ManagedLocalBackupManifest = {
      schemaVersion: 1,
      kind: params.kind,
      reason: params.reason,
      createdAt: params.now.toISOString(),
      ...(params.previousCliVersion
        ? { previousCliVersion: params.previousCliVersion }
        : {}),
      ...(params.targetCliVersion
        ? { targetCliVersion: params.targetCliVersion }
        : {}),
      ...(params.previousRuntimeFingerprint
        ? { previousRuntimeFingerprint: params.previousRuntimeFingerprint }
        : {}),
      ...(params.targetRuntimeFingerprint
        ? { targetRuntimeFingerprint: params.targetRuntimeFingerprint }
        : {}),
      ...(params.note ? { note: params.note } : {}),
      ...(params.archivedWorkspaces ? { archivedWorkspaces: true } : {}),
      files,
    };

    await writeJsonAtomically(
      path.join(stagingDir, BACKUP_MANIFEST_FILE),
      manifest,
    );
    await rename(stagingDir, finalDir);
    await chmod(finalDir, OWNER_DIRECTORY);
    return { path: finalDir, name: finalName, manifest };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function parseBackupManifest(raw: unknown): ManagedLocalBackupManifest | null {
  if (!isObjectRecord(raw) || raw['schemaVersion'] !== 1) {
    return null;
  }
  const kind = raw['kind'];
  const reason = raw['reason'];
  const createdAt = raw['createdAt'];
  const files = raw['files'];
  if (
    (kind !== 'portable' &&
      kind !== 'pre-upgrade' &&
      kind !== 'pre-restore' &&
      kind !== 'archived-reset') ||
    typeof reason !== 'string' ||
    typeof createdAt !== 'string' ||
    !Array.isArray(files)
  ) {
    return null;
  }
  const parsedFiles: ManagedLocalBackupFileEntry[] = [];
  for (const item of files) {
    if (
      !isObjectRecord(item) ||
      typeof item['relativePath'] !== 'string' ||
      typeof item['bytes'] !== 'number' ||
      !Number.isInteger(item['bytes']) ||
      item['bytes'] < 0 ||
      typeof item['sha256'] !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(item['sha256'])
    ) {
      return null;
    }
    parsedFiles.push({
      relativePath: item['relativePath'],
      bytes: item['bytes'],
      sha256: item['sha256'],
    });
  }
  return {
    schemaVersion: 1,
    kind,
    reason: reason as ManagedLocalBackupReason,
    createdAt,
    ...(typeof raw['previousCliVersion'] === 'string'
      ? { previousCliVersion: raw['previousCliVersion'] }
      : {}),
    ...(typeof raw['targetCliVersion'] === 'string'
      ? { targetCliVersion: raw['targetCliVersion'] }
      : {}),
    ...(typeof raw['previousRuntimeFingerprint'] === 'string'
      ? { previousRuntimeFingerprint: raw['previousRuntimeFingerprint'] }
      : {}),
    ...(typeof raw['targetRuntimeFingerprint'] === 'string'
      ? { targetRuntimeFingerprint: raw['targetRuntimeFingerprint'] }
      : {}),
    ...(typeof raw['note'] === 'string' ? { note: raw['note'] } : {}),
    ...(raw['archivedWorkspaces'] === true ? { archivedWorkspaces: true } : {}),
    files: parsedFiles,
  };
}

function assertSafeBackupRelativePath(relativePath: string): void {
  if (relativePath === 'state.json' || relativePath === STORAGE_META_FILE) {
    return;
  }
  if (
    relativePath.startsWith('database/') &&
    relativePath.length > 'database/'.length
  ) {
    const fileName = relativePath.slice('database/'.length);
    if (
      !fileName.includes('/') &&
      !fileName.includes('\\') &&
      fileName !== '.' &&
      fileName !== '..'
    ) {
      return;
    }
  }
  throw new Error(
    `Backup manifest contains disallowed relative path: ${relativePath}`,
  );
}

async function verifyBackupDirectoryIntegrity(
  backupDir: string,
): Promise<ManagedLocalBackupManifest> {
  const dirInfo = await lstat(backupDir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`Backup path is not a regular directory: ${backupDir}`);
  }
  const manifestPath = path.join(backupDir, BACKUP_MANIFEST_FILE);
  if (!(await assertNotSymlinkIfExists(manifestPath))) {
    throw new Error(`Backup manifest is missing: ${manifestPath}`);
  }
  const manifest = parseBackupManifest(
    JSON.parse(await readFile(manifestPath, 'utf8')),
  );
  if (!manifest) {
    throw new Error(`Backup manifest is invalid: ${manifestPath}`);
  }
  for (const entry of manifest.files) {
    assertSafeBackupRelativePath(entry.relativePath);
    const filePath = path.join(backupDir, ...entry.relativePath.split('/'));
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Backup entry is not a regular file: ${filePath}`);
    }
    if (info.size !== entry.bytes) {
      throw new Error(
        `Backup file size mismatch for ${entry.relativePath}: expected ${entry.bytes}, got ${info.size}`,
      );
    }
    const actualHash = await sha256File(filePath);
    if (actualHash !== entry.sha256) {
      throw new Error(
        `Backup SHA-256 checksum mismatch for ${entry.relativePath}`,
      );
    }
  }
  return manifest;
}

export async function listManagedLocalBackups(
  dataDirectory: string,
): Promise<ManagedLocalBackupInfo[]> {
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const backupsDir = path.join(canonical, BACKUPS_DIR);
  if (!(await assertNotSymlinkIfExists(backupsDir))) {
    return [];
  }
  const entries = await readdir(backupsDir);
  const found: ManagedLocalBackupInfo[] = [];
  for (const name of entries) {
    if (name.startsWith('.tmp-')) {
      continue;
    }
    const entryPath = path.join(backupsDir, name);
    const info = await lstat(entryPath);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      continue;
    }
    const manifestPath = path.join(entryPath, BACKUP_MANIFEST_FILE);
    try {
      if (!(await assertNotSymlinkIfExists(manifestPath))) {
        continue;
      }
      const manifest = parseBackupManifest(
        JSON.parse(await readFile(manifestPath, 'utf8')),
      );
      if (manifest) {
        found.push({ name, path: entryPath, manifest });
      }
    } catch {
      continue;
    }
  }
  found.sort((left, right) => {
    const byDate = right.manifest.createdAt.localeCompare(
      left.manifest.createdAt,
    );
    return byDate !== 0 ? byDate : right.name.localeCompare(left.name);
  });
  return found;
}

async function cleanupAbandonedBackupTemps(backupsDir: string): Promise<void> {
  if (!(await assertNotSymlinkIfExists(backupsDir))) {
    return;
  }
  let entries: string[];
  try {
    entries = await readdir(backupsDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith('.tmp-')) {
      continue;
    }
    const candidate = path.join(backupsDir, name);
    try {
      const info = await lstat(candidate);
      if (!info.isSymbolicLink()) {
        await rm(candidate, { recursive: true, force: true });
      }
    } catch {
      // Best-effort sweep of abandoned staging entries.
    }
  }
}

type ParsedResetMarkerResult =
  | { kind: 'absent' }
  | { kind: 'corrupt'; markerPath: string }
  | { kind: 'valid'; markerPath: string; marker: ResetInProgressMarker };

async function readResetInProgressMarker(
  canonicalDir: string,
): Promise<ParsedResetMarkerResult> {
  const markerPath = path.join(canonicalDir, RESET_IN_PROGRESS_FILE);
  if (!(await assertNotSymlinkIfExists(markerPath))) {
    return { kind: 'absent' };
  }
  try {
    const info = await lstat(markerPath);
    if (!info.isFile() || info.size > MAX_CONTROL_FILE_BYTES) {
      return { kind: 'corrupt', markerPath };
    }
    const parsed: unknown = JSON.parse(await readFile(markerPath, 'utf8'));
    if (!isObjectRecord(parsed) || parsed['schemaVersion'] !== 1) {
      return { kind: 'corrupt', markerPath };
    }
    const archivePath = parsed['archivePath'];
    const startedAt = parsed['startedAt'];
    const hadDatabase = parsed['hadDatabase'];
    const hadWorkspaces = parsed['hadWorkspaces'];
    const displacedDbName = parsed['displacedDbName'];
    if (
      typeof archivePath !== 'string' ||
      !archivePath.trim() ||
      typeof startedAt !== 'string' ||
      !startedAt.trim() ||
      typeof hadDatabase !== 'boolean' ||
      typeof hadWorkspaces !== 'boolean' ||
      (displacedDbName !== undefined &&
        (typeof displacedDbName !== 'string' ||
          !DISPLACED_DB_DIR_NAME_PATTERN.test(displacedDbName)))
    ) {
      return { kind: 'corrupt', markerPath };
    }
    const resolvedArchive = resolveBackupTarget(canonicalDir, archivePath);
    if (
      resolvedArchive !== path.resolve(archivePath) ||
      !path.basename(resolvedArchive).startsWith('archived-reset-')
    ) {
      return { kind: 'corrupt', markerPath };
    }
    return {
      kind: 'valid',
      markerPath,
      marker: {
        schemaVersion: 1,
        archivePath: resolvedArchive,
        startedAt,
        hadDatabase,
        hadWorkspaces,
        ...(displacedDbName !== undefined ? { displacedDbName } : {}),
      },
    };
  } catch {
    return { kind: 'corrupt', markerPath };
  }
}

async function checkInterruptedResetMarker(
  canonicalDir: string,
  liveMeta: ManagedLocalStorageMeta | undefined,
  dbFiles: string[],
): Promise<void> {
  const parsed = await readResetInProgressMarker(canonicalDir);
  if (parsed.kind === 'absent') {
    return;
  }
  if (parsed.kind === 'corrupt') {
    throw new Error(
      `Interrupted local storage reset detected (${parsed.markerPath} is corrupt); refusing to start. Inspect ${path.join(canonicalDir, BACKUPS_DIR)} before restarting.`,
    );
  }
  const { markerPath, marker } = parsed;
  const entries = await readdir(canonicalDir);
  const hasDisplacedDb = entries.some((name) =>
    name.startsWith('.tmp-displaced-db-'),
  );
  const workspacesDir = path.join(canonicalDir, 'workspaces');
  const hasWorkspacesDir = await assertNotSymlinkIfExists(workspacesDir);
  let workspacesEmpty = true;
  if (hasWorkspacesDir) {
    const wsInfo = await lstat(workspacesDir);
    workspacesEmpty =
      wsInfo.isDirectory() && (await readdir(workspacesDir)).length === 0;
  }
  // If both directories and storage-meta.json were already committed and the
  // process died right before removing the marker, clean up the stale marker.
  if (
    liveMeta?.lastArchiveResetPath === marker.archivePath &&
    dbFiles.length === 0 &&
    !hasDisplacedDb &&
    workspacesEmpty
  ) {
    for (const name of entries) {
      if (
        name.startsWith('.tmp-empty-db-') ||
        name.startsWith('.tmp-empty-workspaces-')
      ) {
        await rm(path.join(canonicalDir, name), {
          recursive: true,
          force: true,
        }).catch(() => {});
      }
    }
    await rm(markerPath, { force: true });
    return;
  }
  throw new Error(
    `Interrupted local storage reset detected (archive: ${marker.archivePath}); refusing to start with potentially mismatched database and workspaces. ` +
      `Re-run 'qwen serve --managed --reset-local-storage' to finish the reset, or restore database/ and workspaces/ from ${marker.archivePath} and remove ${markerPath}.`,
  );
}

async function checkInterruptedDatabaseSwap(
  canonicalDir: string,
  dbFiles: string[],
  corruptMetadata = false,
): Promise<void> {
  const entries = await readdir(canonicalDir);
  const displaced: string[] = [];
  const staging: string[] = [];
  for (const name of entries) {
    if (name.startsWith('.tmp-displaced-db-')) {
      const fullPath = path.join(canonicalDir, name);
      const info = await lstat(fullPath);
      if (!info.isSymbolicLink() && info.isDirectory()) {
        displaced.push(fullPath);
      }
    } else if (
      name.startsWith('.tmp-restore-db-') ||
      name.startsWith('.tmp-empty-db-') ||
      name.startsWith('.tmp-empty-workspaces-')
    ) {
      const fullPath = path.join(canonicalDir, name);
      const info = await lstat(fullPath);
      if (!info.isSymbolicLink() && info.isDirectory()) {
        staging.push(fullPath);
      }
    }
  }
  if (dbFiles.length === 0 && displaced.length > 0) {
    throw new Error(
      `Interrupted database swap detected (${displaced.join(', ')}) while database/ is empty; ` +
        'refusing to initialize a fresh database. Inspect or restore the displaced directory before restarting.',
    );
  }
  if (dbFiles.length === 0 && corruptMetadata) {
    throw corruptMetadataWithoutH2Error(canonicalDir);
  }
  if (dbFiles.length > 0) {
    for (const stale of displaced) {
      await rm(stale, { recursive: true, force: true }).catch(() => {});
    }
  }
  for (const stale of staging) {
    await rm(stale, { recursive: true, force: true }).catch(() => {});
  }
}

async function findLatestVerifiedPreUpgradeBackup(
  backups: ManagedLocalBackupInfo[],
): Promise<ManagedLocalBackupInfo | undefined> {
  for (const entry of backups) {
    if (entry.manifest.kind !== 'pre-upgrade') {
      continue;
    }
    try {
      await verifyBackupDirectoryIntegrity(entry.path);
      return entry;
    } catch {
      continue;
    }
  }
  return undefined;
}

async function prunePreUpgradeBackups(
  dataDirectory: string,
  maxBackups: number,
  protectedName: string,
): Promise<string[]> {
  const backupsDir = path.join(dataDirectory, BACKUPS_DIR);
  if (!(await assertNotSymlinkIfExists(backupsDir))) {
    return [];
  }
  await cleanupAbandonedBackupTemps(backupsDir);
  const all = await listManagedLocalBackups(dataDirectory);
  const preUpgrade = all.filter(
    (entry) =>
      entry.name.startsWith('pre-upgrade-') &&
      entry.manifest.kind === 'pre-upgrade',
  );
  if (preUpgrade.length <= maxBackups) {
    return [];
  }
  const kept = new Set<string>([protectedName]);
  for (const entry of preUpgrade) {
    if (kept.size >= maxBackups) {
      break;
    }
    kept.add(entry.name);
  }
  const pruned: string[] = [];
  for (const entry of preUpgrade) {
    if (kept.has(entry.name)) {
      continue;
    }
    try {
      await rm(entry.path, { recursive: true, force: true });
      pruned.push(entry.name);
    } catch {
      // Retention cleanup is best-effort; never fail startup after a verified snapshot succeeded.
    }
  }
  return pruned;
}

async function findReusablePreUpgradeBackup(
  backups: ManagedLocalBackupInfo[],
  meta: ManagedLocalStorageMeta | undefined,
  targetCliVersion: string,
  targetRuntimeFingerprint?: string,
): Promise<ManagedLocalBackupInfo | undefined> {
  // Search oldest-first so retries after a partially applied migration keep the
  // original pre-migration rollback snapshot rather than overwriting or evicting it.
  const oldestFirst = [...backups]
    .filter((entry) => entry.manifest.kind === 'pre-upgrade')
    .reverse();
  for (const entry of oldestFirst) {
    if (
      entry.manifest.targetCliVersion !== targetCliVersion ||
      entry.manifest.targetRuntimeFingerprint !== targetRuntimeFingerprint ||
      entry.manifest.previousCliVersion !== meta?.lastSuccessfulCliVersion ||
      entry.manifest.previousRuntimeFingerprint !==
        meta?.lastSuccessfulRuntimeFingerprint
    ) {
      continue;
    }
    if (
      meta?.lastSuccessfulStartupAt &&
      entry.manifest.createdAt < meta.lastSuccessfulStartupAt
    ) {
      continue;
    }
    try {
      await verifyBackupDirectoryIntegrity(entry.path);
      return entry;
    } catch {
      continue;
    }
  }
  return undefined;
}

async function backupMatchesCurrentFiles(
  backup: ManagedLocalBackupInfo,
  canonicalDir: string,
  dbFiles: string[],
  targetCliVersion: string,
  targetRuntimeFingerprint?: string,
): Promise<boolean> {
  if (
    backup.manifest.kind !== 'pre-upgrade' ||
    backup.manifest.targetCliVersion !== targetCliVersion ||
    backup.manifest.targetRuntimeFingerprint !== targetRuntimeFingerprint
  ) {
    return false;
  }
  const expectedRelPaths = new Set<string>(
    dbFiles.map((fileName) => `database/${fileName}`),
  );
  const statePath = path.join(canonicalDir, 'state.json');
  if (await assertNotSymlinkIfExists(statePath)) {
    expectedRelPaths.add('state.json');
  }
  const manifestComparable = backup.manifest.files.filter(
    (entry) => entry.relativePath !== STORAGE_META_FILE,
  );
  if (manifestComparable.length !== expectedRelPaths.size) {
    return false;
  }
  for (const entry of manifestComparable) {
    if (!expectedRelPaths.has(entry.relativePath)) {
      return false;
    }
    const livePath = path.join(canonicalDir, ...entry.relativePath.split('/'));
    const liveInfo = await lstat(livePath);
    if (liveInfo.isSymbolicLink() || !liveInfo.isFile()) {
      return false;
    }
    if (liveInfo.size !== entry.bytes) {
      return false;
    }
    if ((await sha256File(livePath)) !== entry.sha256) {
      return false;
    }
  }
  try {
    await verifyBackupDirectoryIntegrity(backup.path);
    return true;
  } catch {
    return false;
  }
}

async function persistManagedLocalMySqlBinding(
  canonical: string,
  previous: ManagedLocalStorageMeta | undefined,
  databaseTarget: string | undefined,
): Promise<void> {
  if (
    previous?.databaseEngine === 'mysql' &&
    (databaseTarget === undefined || previous.databaseTarget === databaseTarget)
  ) {
    return;
  }
  const updated: ManagedLocalStorageMeta = {
    ...previous,
    schemaVersion: 1,
    databaseEngine: 'mysql',
    ...(databaseTarget ? { databaseTarget } : {}),
  };
  await writeJsonAtomically(path.join(canonical, STORAGE_META_FILE), updated);
}

function isManagedLocalH2Storage(
  meta: ManagedLocalStorageMeta | undefined,
  dbFiles: readonly string[],
): boolean {
  return dbFiles.length > 0 || meta?.databaseEngine === 'h2';
}

function inferManagedLocalStorageBinding(
  meta: ManagedLocalStorageMeta | undefined,
  dbFiles: readonly string[],
): ManagedLocalStorageState['binding'] {
  if (meta?.databaseEngine === 'mysql') {
    const target = meta.databaseTarget?.trim() || undefined;
    return { engine: 'mysql', ...(target ? { target } : {}) };
  }
  return isManagedLocalH2Storage(meta, dbFiles) ? { engine: 'h2' } : undefined;
}

function assertManagedLocalMySqlStorageCompatible(
  canonical: string,
  dbFiles: readonly string[],
  meta: ManagedLocalStorageMeta | undefined,
  corrupt: boolean,
  databaseTarget: string,
): void {
  if (isManagedLocalH2Storage(meta, dbFiles)) {
    throw new Error(
      `Managed local data directory (${canonical}) already belongs to an embedded H2 database. Use a separate --managed-data-dir for MySQL so H2 sessions, workspaces, and durable workers are not mixed with MySQL.`,
    );
  }
  if (corrupt) {
    throw new Error(
      `Managed local storage metadata (${path.join(canonical, STORAGE_META_FILE)}) is corrupt; inspect or choose a fresh --managed-data-dir before starting in MySQL mode.`,
    );
  }
  if (meta?.databaseEngine === 'mysql' && !meta.databaseTarget?.trim()) {
    throw new Error(
      `Managed local storage metadata (${path.join(canonical, STORAGE_META_FILE)}) records databaseEngine "mysql" without a databaseTarget; inspect or choose a fresh --managed-data-dir.`,
    );
  }
  if (
    meta?.databaseEngine === 'mysql' &&
    meta.databaseTarget !== databaseTarget
  ) {
    throw new Error(
      `Managed local data directory (${canonical}) is bound to MySQL database ${meta.databaseTarget}, not ${databaseTarget}. Use a separate --managed-data-dir for each MySQL catalog.`,
    );
  }
}

export async function inspectManagedLocalStorageState(
  dataDirectory: string,
): Promise<ManagedLocalStorageState | undefined> {
  const canonical = await inspectManagedLocalDataDirectory(dataDirectory);
  if (!canonical) return undefined;
  const dbFiles = await listDatabaseRegularFiles(canonical);
  const { meta, corrupt } = await readManagedLocalStorageMeta(canonical);
  const binding = inferManagedLocalStorageBinding(meta, dbFiles);
  if (!binding && corrupt) throw corruptMetadataWithoutH2Error(canonical);
  return {
    canonicalDataDirectory: canonical,
    ...(meta ? { meta } : {}),
    corrupt,
    dbFiles,
    ...(binding ? { binding } : {}),
  };
}

export function checkManagedLocalMySqlRestartCompatibility(
  state: ManagedLocalStorageState,
  databaseTarget: string,
): void {
  assertManagedLocalMySqlStorageCompatible(
    state.canonicalDataDirectory,
    state.dbFiles,
    state.meta,
    state.corrupt,
    databaseTarget,
  );
}

const STARTUP_BLOCKER = 'startup-blocker.json';

async function checkSchemaBlocker(
  directory: string,
  target: string,
  fingerprint: string,
) {
  const file = path.join(directory, STARTUP_BLOCKER);
  const opened = await openNoFollowRegularFileForRead(file);
  if (!opened.ok) return;
  try {
    if (opened.stat.size > MAX_CONTROL_FILE_BYTES) return;
    const bytes = Buffer.alloc(MAX_CONTROL_FILE_BYTES);
    const size = await readRangeAsync(opened.handle, bytes, bytes.length, 0);
    const record: unknown = JSON.parse(bytes.toString('utf8', 0, size));
    if (
      !isObjectRecord(record) ||
      record['databaseTarget'] !== target ||
      record['runtimeFingerprint'] !== fingerprint
    )
      return;
    const reason = record['reason'];
    if (
      reason === 'schema-version-newer' ||
      reason === 'flyway-checksum-mismatch'
    ) {
      throw new Error(
        `Managed MySQL startup blocked [${reason}]. Use a compatible runtime or remove ${file} after resolving the schema incompatibility to retry.`,
      );
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  } finally {
    await opened.handle.close();
  }
}

export async function prepareManagedLocalStorageForStartup(
  dataDirectory: string,
  options: ManagedLocalStartupPrepareOptions,
): Promise<ManagedLocalStartupStorageResult> {
  const maxBackups = options.maxBackups ?? DEFAULT_MAX_PRE_UPGRADE_BACKUPS;
  if (!Number.isInteger(maxBackups) || maxBackups < 1) {
    throw new Error('maxBackups must be a positive integer.');
  }
  const databaseEngine = options.databaseEngine ?? 'h2';
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const dbFiles = await listDatabaseRegularFiles(canonical);
  const { meta, corrupt } = await readManagedLocalStorageMeta(canonical);

  await checkInterruptedResetMarker(canonical, meta, dbFiles);

  if (databaseEngine === 'mysql') {
    if (!options.databaseTarget) {
      throw new Error(
        'Managed local MySQL startup preparation requires a database target binding.',
      );
    }
    assertManagedLocalMySqlStorageCompatible(
      canonical,
      dbFiles,
      meta,
      corrupt,
      options.databaseTarget,
    );
    if (options.runtimeFingerprint) {
      await checkSchemaBlocker(
        canonical,
        options.databaseTarget,
        options.runtimeFingerprint,
      );
    }
    await persistManagedLocalMySqlBinding(
      canonical,
      meta,
      options.databaseTarget,
    );
    return {
      backupCreated: false,
      previousCliVersion: meta?.lastSuccessfulCliVersion,
      previousRuntimeFingerprint: meta?.lastSuccessfulRuntimeFingerprint,
      prunedBackups: [],
    };
  }

  if (meta?.databaseEngine === 'mysql') {
    const targetDetail = meta.databaseTarget ? ` (${meta.databaseTarget})` : '';
    throw new Error(
      `Managed local data directory (${canonical}) is bound to MySQL${targetDetail}. Provide the MySQL configuration again, or use a separate --managed-data-dir for the embedded H2 database.`,
    );
  }

  await checkInterruptedDatabaseSwap(canonical, dbFiles, corrupt);
  await cleanupAbandonedBackupTemps(path.join(canonical, BACKUPS_DIR));

  let backupReason: ManagedLocalBackupReason | undefined;
  if (dbFiles.length > 0) {
    if (corrupt) {
      backupReason = 'corrupt-metadata';
    } else if (!meta?.lastSuccessfulCliVersion) {
      backupReason = 'untracked-existing-database';
    } else if (meta.lastSuccessfulCliVersion !== options.cliVersion) {
      backupReason = 'version-upgrade';
    } else if (
      options.runtimeFingerprint &&
      meta.lastSuccessfulRuntimeFingerprint !== options.runtimeFingerprint
    ) {
      backupReason = 'runtime-change';
    }
  }

  const existingBackups = await listManagedLocalBackups(canonical);
  if (!backupReason) {
    const latestVerified =
      await findLatestVerifiedPreUpgradeBackup(existingBackups);
    return {
      backupCreated: false,
      latestBackupPath: latestVerified?.path,
      previousCliVersion: meta?.lastSuccessfulCliVersion,
      previousRuntimeFingerprint: meta?.lastSuccessfulRuntimeFingerprint,
      prunedBackups: [],
    };
  }

  // Reuse an existing verified pre-upgrade snapshot for the same in-progress
  // target upgrade so repeated failed retries (even after partial DB writes)
  // never overwrite or evict the original pre-migration rollback point. This
  // applies to corrupt-metadata retries too: corrupt meta yields undefined
  // previous version fields, which match the snapshot manifest recorded on the
  // first attempt and keep a single rollback point across retries.
  const reusable = await findReusablePreUpgradeBackup(
    existingBackups,
    meta,
    options.cliVersion,
    options.runtimeFingerprint,
  );
  if (reusable) {
    return {
      backupCreated: false,
      backupPath: reusable.path,
      backupCreatedAt: reusable.manifest.createdAt,
      backupReason,
      latestBackupPath: reusable.path,
      previousCliVersion: meta?.lastSuccessfulCliVersion,
      previousRuntimeFingerprint: meta?.lastSuccessfulRuntimeFingerprint,
      prunedBackups: [],
    };
  }
  if (backupReason === 'corrupt-metadata') {
    const latestPreUpgrade = existingBackups.find(
      (entry) => entry.manifest.kind === 'pre-upgrade',
    );
    if (
      latestPreUpgrade &&
      (await backupMatchesCurrentFiles(
        latestPreUpgrade,
        canonical,
        dbFiles,
        options.cliVersion,
        options.runtimeFingerprint,
      ))
    ) {
      return {
        backupCreated: false,
        backupPath: latestPreUpgrade.path,
        backupCreatedAt: latestPreUpgrade.manifest.createdAt,
        backupReason,
        latestBackupPath: latestPreUpgrade.path,
        previousCliVersion: meta?.lastSuccessfulCliVersion,
        previousRuntimeFingerprint: meta?.lastSuccessfulRuntimeFingerprint,
        prunedBackups: [],
      };
    }
  }

  const now = (options.now ?? (() => new Date()))();
  const snapshot = await createAtomicSnapshot({
    dataDirectory: canonical,
    kind: 'pre-upgrade',
    reason: backupReason,
    previousCliVersion: meta?.lastSuccessfulCliVersion,
    targetCliVersion: options.cliVersion,
    previousRuntimeFingerprint: meta?.lastSuccessfulRuntimeFingerprint,
    targetRuntimeFingerprint: options.runtimeFingerprint,
    now,
  });
  const prunedBackups = await prunePreUpgradeBackups(
    canonical,
    maxBackups,
    snapshot.name,
  );
  return {
    backupCreated: true,
    backupPath: snapshot.path,
    backupCreatedAt: snapshot.manifest.createdAt,
    backupReason,
    latestBackupPath: snapshot.path,
    previousCliVersion: meta?.lastSuccessfulCliVersion,
    previousRuntimeFingerprint: meta?.lastSuccessfulRuntimeFingerprint,
    prunedBackups,
  };
}

export async function recordManagedLocalStorageReady(
  dataDirectory: string,
  options: {
    cliVersion: string;
    runtimeFingerprint?: string;
    databaseEngine?: 'h2' | 'mysql';
    databaseTarget?: string;
    backupPath?: string;
    backupCreatedAt?: string;
    backupReason?: ManagedLocalBackupReason;
    now?: () => Date;
  },
): Promise<ManagedLocalStorageMeta> {
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const { meta: previous } = await readManagedLocalStorageMeta(canonical);
  const timestamp = (options.now ?? (() => new Date()))().toISOString();
  const resolvedRuntimeFingerprint =
    options.runtimeFingerprint ?? previous?.lastSuccessfulRuntimeFingerprint;
  const resolvedDatabaseEngine =
    options.databaseEngine ?? previous?.databaseEngine;
  const resolvedDatabaseTarget =
    resolvedDatabaseEngine === 'mysql'
      ? (options.databaseTarget ?? previous?.databaseTarget)
      : undefined;
  const updated: ManagedLocalStorageMeta = {
    schemaVersion: 1,
    ...(resolvedDatabaseEngine
      ? { databaseEngine: resolvedDatabaseEngine }
      : {}),
    ...(resolvedDatabaseTarget
      ? { databaseTarget: resolvedDatabaseTarget }
      : {}),
    lastSuccessfulCliVersion: options.cliVersion,
    ...(resolvedRuntimeFingerprint
      ? { lastSuccessfulRuntimeFingerprint: resolvedRuntimeFingerprint }
      : {}),
    lastSuccessfulStartupAt: timestamp,
    ...(options.backupPath
      ? {
          lastBackupPath: options.backupPath,
          lastBackupAt: options.backupCreatedAt ?? timestamp,
          ...(options.backupReason
            ? { lastBackupReason: options.backupReason }
            : {}),
        }
      : previous?.lastBackupPath
        ? {
            lastBackupPath: previous.lastBackupPath,
            ...(previous.lastBackupAt
              ? { lastBackupAt: previous.lastBackupAt }
              : {}),
            ...(previous.lastBackupReason
              ? { lastBackupReason: previous.lastBackupReason }
              : {}),
          }
        : {}),
    ...(previous?.lastArchiveResetPath
      ? { lastArchiveResetPath: previous.lastArchiveResetPath }
      : {}),
  };
  await writeJsonAtomically(path.join(canonical, STORAGE_META_FILE), updated);
  if (resolvedDatabaseEngine === 'mysql') {
    await rm(path.join(canonical, STARTUP_BLOCKER), { force: true }).catch(
      () => {},
    );
  }
  return updated;
}

export async function captureLogOffset(logPath: string): Promise<number> {
  try {
    const info = await stat(logPath);
    return info.isFile() ? info.size : 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    throw error;
  }
}

async function readIncrementalLogTail(
  logPath: string,
  startOffset: number,
): Promise<string> {
  let handle;
  try {
    handle = await open(logPath, 'r');
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) {
      return '';
    }
    const base = info.size >= startOffset ? startOffset : 0;
    const available = info.size - base;
    if (available <= 0) {
      return '';
    }
    const length = Math.min(available, MAX_DIAGNOSTIC_LOG_BYTES);
    const readFrom = info.size - length;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, readFrom);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return '';
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function extractMatchingExcerpt(
  logText: string,
  pattern: RegExp,
): { excerpt: string; matchedLine: string } {
  const lines = logText.split(/\r?\n/u);
  const index = lines.findIndex((line) => pattern.test(line));
  if (index < 0) {
    return { excerpt: '', matchedLine: '' };
  }
  const matchedLine = lines[index]?.trim() ?? '';
  const excerpt = lines
    .slice(Math.max(0, index - 1), Math.min(lines.length, index + 4))
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
  return { excerpt, matchedLine };
}

function redactExactSecrets(text: string, secrets?: readonly string[]): string {
  if (!text || !secrets || secrets.length === 0) {
    return text;
  }
  let sanitized = text;
  for (const secret of secrets) {
    if (secret && sanitized.includes(secret)) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }
  return sanitized;
}

const PERFORMANCE_SCHEMA_PROBE_TABLES = new Set([
  'user_variables_by_thread',
  'session_variables',
]);

const BASELINE_PERFORMANCE_SCHEMA_TABLE =
  'performance_schema.user_variables_by_thread';

interface DeniedSelectTarget {
  table?: string;
  column?: string;
}

function extractDatabaseSchema(databaseTarget?: string): string | undefined {
  if (!databaseTarget) {
    return undefined;
  }
  const normalized = databaseTarget.trim();
  if (!normalized) {
    return undefined;
  }
  const rest = normalized.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '');
  const slash = rest.indexOf('/');
  const schema =
    slash <= 0
      ? undefined
      : rest
          .slice(slash + 1)
          .split(/[/?#]/u)[0]
          ?.trim();
  return schema || undefined;
}

function isSelectCommandDenied(matchedLine?: string): boolean {
  return Boolean(matchedLine && /SELECT command denied\b/i.test(matchedLine));
}

function extractDeniedSelectTarget(
  matchedLine?: string,
): DeniedSelectTarget | undefined {
  if (!matchedLine || !isSelectCommandDenied(matchedLine)) {
    return undefined;
  }
  const columnMatch =
    /SELECT command denied\b[^\r\n]*\bfor column\s+'([^'\r\n]+)'\s+in table\s+'([^'\r\n]+)'/i.exec(
      matchedLine,
    );
  if (columnMatch) {
    const column = columnMatch[1]?.trim();
    const table = columnMatch[2]?.trim();
    if (column && table) {
      return { table, column };
    }
  }
  const tableMatch =
    /SELECT command denied\b[^\r\n]*\bfor table\s+'([^'\r\n]+)'/i.exec(
      matchedLine,
    );
  if (tableMatch) {
    const table = tableMatch[1]?.trim();
    if (table) {
      return { table };
    }
  }
  return {};
}

function formatDeniedSelectTable(
  table: string,
  databaseTarget?: string,
): string {
  if (table.includes('.')) {
    return table;
  }
  if (PERFORMANCE_SCHEMA_PROBE_TABLES.has(table.toLowerCase())) {
    return `performance_schema.${table}`;
  }
  const targetSchema = extractDatabaseSchema(databaseTarget);
  return targetSchema ? `${targetSchema}.${table}` : `table '${table}'`;
}

function buildMySqlRecoverySteps(
  kind: ManagedLocalFailureKind,
  databaseTarget?: string,
  matchedLine?: string,
): string[] {
  const target = databaseTarget ? ` (${databaseTarget})` : '';
  if (kind === 'mysql-connection-failed') {
    return [
      `Verify the MySQL server${target} is running and reachable from this machine.`,
      'Check host, port, firewall/network rules, and TLS/SSL query parameters in your JDBC URL, then retry.',
    ];
  }
  if (kind === 'mysql-auth-failed') {
    return [
      `Verify the MySQL username and password for${target || ' your configured database'}.`,
      'If connecting to a local MySQL 8 server without TLS and seeing "Public Key Retrieval is not allowed", enable TLS or append allowPublicKeyRetrieval=true to the JDBC URL.',
    ];
  }
  if (kind === 'mysql-catalog-invalid') {
    const deniedSelect = extractDeniedSelectTarget(matchedLine);
    if (deniedSelect) {
      if (deniedSelect.table) {
        const formattedTable = formatDeniedSelectTable(
          deniedSelect.table,
          databaseTarget,
        );
        const isBaselineTable =
          formattedTable.toLowerCase() === BASELINE_PERFORMANCE_SCHEMA_TABLE;
        if (deniedSelect.column) {
          if (isBaselineTable) {
            return [
              `Grant SELECT on column '${deniedSelect.column}' of ${BASELINE_PERFORMANCE_SCHEMA_TABLE} (or full SELECT on ${BASELINE_PERFORMANCE_SCHEMA_TABLE}, plus privileges on the target application database${target}) to your MySQL user, then retry.`,
            ];
          }
          return [
            `Grant SELECT on column '${deniedSelect.column}' of ${formattedTable} (and ensure privileges on the target application database${target} plus SELECT on ${BASELINE_PERFORMANCE_SCHEMA_TABLE}) to your MySQL user, then retry.`,
          ];
        }
        if (isBaselineTable) {
          return [
            `Grant privileges on the target application database${target} plus SELECT on ${BASELINE_PERFORMANCE_SCHEMA_TABLE} to your MySQL user, then retry.`,
          ];
        }
        return [
          `Grant SELECT on ${formattedTable} (and ensure privileges on the target application database${target} plus SELECT on ${BASELINE_PERFORMANCE_SCHEMA_TABLE}) to your MySQL user, then retry.`,
        ];
      }
      return [
        `Grant SELECT on the table or column named in the log details (and ensure privileges on the target application database${target} plus SELECT on ${BASELINE_PERFORMANCE_SCHEMA_TABLE}) to your MySQL user, then retry.`,
      ];
    }
    return [
      `Create the target application database${target} in MySQL before starting qwen serve --managed.`,
      `Grant privileges on that database plus SELECT on ${BASELINE_PERFORMANCE_SCHEMA_TABLE} to your MySQL user, then retry.`,
    ];
  }
  if (kind === 'mysql-session-requirements') {
    return [
      `Confirm the server${target} is MySQL 8+ (or a compatible server supporting STRICT_TRANS_TABLES, READ COMMITTED, and CHECK constraints).`,
      'Review the log file for the exact server variable mismatch and adjust server configuration before retrying.',
    ];
  }
  if (kind === 'schema-version-newer') {
    return [
      `Your MySQL database${target} was NOT modified or deleted.`,
      'This CLI version is older than the MySQL schema. Restart with the newer Qwen Code CLI release that created this schema (downgrades are not supported).',
    ];
  }
  return [
    `Your MySQL database${target} was NOT deleted.`,
    'Back up the catalog with mysqldump before making manual changes, inspect the log file for the failing migration/validation detail, or point a fresh --managed-data-dir at an empty MySQL database.',
  ];
}

function buildRecoverySteps(
  kind: ManagedLocalFailureKind,
  dataDirectory: string,
  backupPath?: string,
  backupManifest?: ManagedLocalBackupManifest,
  meta?: ManagedLocalStorageMeta,
  databaseEngine: 'h2' | 'mysql' = 'h2',
  databaseTarget?: string,
  matchedLine?: string,
): string[] {
  if (databaseEngine === 'mysql') {
    return buildMySqlRecoverySteps(kind, databaseTarget, matchedLine);
  }
  const databasePath = path.join(dataDirectory, 'database');
  if (kind === 'database-locked') {
    return [
      `Stop any existing 'qwen serve --managed' or Java process holding ${databasePath}.`,
      'Retry starting qwen serve --managed once the previous process exits cleanly.',
    ];
  }
  const steps: string[] = [];
  if (backupPath) {
    steps.push(
      `Your database was NOT deleted. A verified snapshot is available at: ${backupPath}`,
    );
    const snapshotTime = backupManifest
      ? Date.parse(backupManifest.createdAt)
      : Number.NaN;
    const startupTime = meta?.lastSuccessfulStartupAt
      ? Date.parse(meta.lastSuccessfulStartupAt)
      : Number.NaN;
    if (
      backupManifest &&
      Number.isFinite(snapshotTime) &&
      Number.isFinite(startupTime) &&
      snapshotTime < startupTime
    ) {
      steps.push(
        `Warning: this snapshot (${backupManifest.createdAt}) predates the last successful startup (${meta!.lastSuccessfulStartupAt}); rolling back to it would discard data written since that startup.`,
      );
    }
  } else {
    steps.push(`Your database under ${databasePath} was NOT deleted.`);
  }
  if (kind === 'schema-version-newer') {
    steps.push(
      'This CLI version is older than the database schema. Restart with the newer Qwen Code CLI release that created this schema (the existing database is intact), or restore an older compatible backup if you need to stay on this version.',
    );
    return steps;
  }
  if (backupPath) {
    steps.push(
      `To roll back: stop 'qwen serve --managed', replace ${databasePath} contents with ${path.join(backupPath, 'database')} (state.json was not modified by the upgrade), then restart with the previous CLI version.`,
    );
  }
  steps.push(
    `To start fresh without losing historical data: stop 'qwen serve --managed' and run 'qwen serve --managed --reset-local-storage' (add '--managed-data-dir ${dataDirectory}' if using a custom data directory), or manually move ${databasePath} and ${path.join(dataDirectory, 'workspaces')} (stale workspace storage markers block a fresh start) into ${path.join(dataDirectory, 'backups')} (for example archived-reset-<timestamp>-<shortId>/), then restart; state.json keeps your installation identity and ports.`,
  );
  return steps;
}

async function resolveVerifiedPreUpgradeBackup(
  dataDirectory: string,
  preferredBackupPath?: string,
): Promise<{ path: string; manifest: ManagedLocalBackupManifest } | undefined> {
  if (preferredBackupPath) {
    try {
      const canonical = await resolveSafeDataDirectory(dataDirectory);
      const bounded = resolveBackupTarget(canonical, preferredBackupPath);
      const manifest = await verifyBackupDirectoryIntegrity(bounded);
      if (manifest.kind === 'pre-upgrade') {
        return { path: bounded, manifest };
      }
    } catch {
      // Fall back to scanning verified pre-upgrade snapshots below.
    }
  }
  try {
    const backups = await listManagedLocalBackups(dataDirectory);
    const latest = await findLatestVerifiedPreUpgradeBackup(backups);
    return latest
      ? { path: latest.path, manifest: latest.manifest }
      : undefined;
  } catch {
    return undefined;
  }
}

export async function diagnoseManagedLocalStartupFailure(
  options: DiagnoseManagedLocalStartupFailureOptions,
): Promise<ManagedLocalStorageDiagnosis | undefined> {
  const databaseEngine = options.databaseEngine ?? 'h2';
  const logSlice = await readIncrementalLogTail(
    options.logPath,
    options.logStartOffset ?? 0,
  );
  if (!logSlice) {
    return undefined;
  }
  let matched: { pattern: FailurePattern; regex: RegExp } | undefined;
  for (const candidate of FAILURE_PATTERNS) {
    if (candidate.engine && candidate.engine !== databaseEngine) {
      continue;
    }
    const regex = candidate.patterns.find((item) => item.test(logSlice));
    if (regex) {
      matched = { pattern: candidate, regex };
      break;
    }
  }
  if (!matched) {
    return undefined;
  }
  const blocked =
    /^QWEN_SCHEMA_BLOCKED:(newer|checksum):([\d.]+):([\d.]+)$/mu.exec(logSlice);
  if (
    databaseEngine === 'mysql' &&
    options.databaseTarget &&
    options.runtimeFingerprint &&
    blocked &&
    matched.pattern.kind ===
      (blocked[1] === 'newer'
        ? 'schema-version-newer'
        : 'flyway-checksum-mismatch')
  ) {
    await writeJsonAtomically(
      path.join(options.dataDirectory, STARTUP_BLOCKER),
      {
        reason: matched.pattern.kind,
        databaseTarget: options.databaseTarget,
        runtimeFingerprint: options.runtimeFingerprint,
        databaseVersion: blocked[2],
        runtimeVersion: blocked[3],
      },
    ).catch(() => {});
  }
  const title =
    databaseEngine === 'mysql' && matched.pattern.mysqlTitle
      ? matched.pattern.mysqlTitle
      : matched.pattern.title;
  const resolvedBackup =
    databaseEngine === 'h2'
      ? await resolveVerifiedPreUpgradeBackup(
          options.dataDirectory,
          options.backupPath,
        )
      : undefined;
  const backupPath = resolvedBackup?.path;
  const backupManifest = resolvedBackup?.manifest;
  let meta: ManagedLocalStorageMeta | undefined;
  try {
    meta = (await readManagedLocalStorageMeta(options.dataDirectory)).meta;
  } catch {
    meta = undefined;
  }
  const rawMatch = extractMatchingExcerpt(logSlice, matched.regex);
  const excerpt = redactExactSecrets(rawMatch.excerpt, options.redactedSecrets);
  const matchedLine = redactExactSecrets(
    rawMatch.matchedLine,
    options.redactedSecrets,
  );
  const recoverySteps = buildRecoverySteps(
    matched.pattern.kind,
    options.dataDirectory,
    backupPath,
    backupManifest,
    meta,
    databaseEngine,
    options.databaseTarget,
    matchedLine,
  );
  const backupDetail =
    backupPath && backupManifest
      ? `${backupPath} (created ${backupManifest.createdAt}${
          backupManifest.targetCliVersion
            ? `, target CLI ${backupManifest.targetCliVersion}`
            : ''
        })`
      : backupPath;
  const safeOriginalError = options.originalError
    ? redactExactSecrets(options.originalError, options.redactedSecrets)
    : undefined;
  const lines = [
    safeOriginalError ? safeOriginalError : title,
    `Diagnosis [${matched.pattern.kind}]: ${title}.`,
    ...(excerpt ? [`Details:\n${excerpt}`] : []),
    `Log file: ${options.logPath}`,
    ...(backupDetail ? [`Backup snapshot: ${backupDetail}`] : []),
    'Recovery guidance:',
    ...recoverySteps.map((step, idx) => `  ${idx + 1}. ${step}`),
  ];
  return {
    kind: matched.pattern.kind,
    title,
    excerpt,
    dataDirectory: options.dataDirectory,
    logPath: options.logPath,
    backupPath,
    recoverySteps,
    formattedMessage: lines.join('\n'),
  };
}

interface ExclusiveLauncherLock {
  release(): Promise<void>;
  assertHeld(): void;
}

async function acquireExclusiveLauncherLock(
  canonicalDir: string,
): Promise<ExclusiveLauncherLock> {
  let compromisedError: Error | undefined;
  const rawRelease = await lockfile
    .lock(canonicalDir, {
      realpath: true,
      retries: 0,
      stale: 120_000,
      lockfilePath: path.join(canonicalDir, '.launcher.lock'),
      onCompromised: (error: Error) => {
        compromisedError = error;
      },
    })
    .catch((error: unknown) => {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as NodeJS.ErrnoException).code)
          : undefined;
      if (code === 'ELOCKED') {
        throw new Error(
          `Managed local data directory is already in use: ${canonicalDir}. Stop qwen serve --managed before restoring or resetting the database.`,
          { cause: error },
        );
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to acquire launcher lock for ${canonicalDir}: ${detail}`,
        { cause: error },
      );
    });
  return {
    assertHeld() {
      if (compromisedError) {
        throw new Error(
          `Launcher lock for ${canonicalDir} was compromised during storage operation: ${compromisedError.message}`,
          { cause: compromisedError },
        );
      }
    },
    async release() {
      if (compromisedError) {
        return;
      }
      await rawRelease().catch(() => {});
    },
  };
}

function probeTcpPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (listening: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(500);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function assertNoLiveDatabaseUser(
  canonicalDir: string,
  options?: {
    validatedPorts?: {
      javaPort: number;
      harnessPort: number;
      internalPort?: number;
    };
  },
): Promise<void> {
  const dbDir = path.join(canonicalDir, 'database');
  if (await assertNotSymlinkIfExists(dbDir)) {
    const entries = await readdir(dbDir).catch(() => [] as string[]);
    const lockFiles = entries.filter((name) => name.endsWith('.lock.db'));
    if (lockFiles.length > 0) {
      throw new Error(
        `Managed local database lock file(s) present (${lockFiles.join(', ')}); stop qwen serve --managed before restoring or resetting the database.`,
      );
    }
  }
  const portsToProbe: Array<{ port: number; label: string }> = [];
  if (options?.validatedPorts) {
    portsToProbe.push(
      { port: options.validatedPorts.javaPort, label: 'control plane' },
      { port: options.validatedPorts.harnessPort, label: 'hosted harness' },
    );
    if (options.validatedPorts.internalPort !== undefined) {
      portsToProbe.push({
        port: options.validatedPorts.internalPort,
        label: 'channels internal server',
      });
    }
  } else {
    const statePath = path.join(canonicalDir, 'state.json');
    if (!(await assertNotSymlinkIfExists(statePath))) {
      return;
    }
    const stateInfo = await lstat(statePath);
    if (!stateInfo.isFile() || stateInfo.size > MAX_CONTROL_FILE_BYTES) {
      throw new Error(
        `Managed state.json must be a regular file at ${statePath}; refusing to modify local storage.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(statePath, 'utf8'));
    } catch {
      throw new Error(
        `Managed state.json is corrupt or unreadable at ${statePath}; refusing to modify local storage.`,
      );
    }
    if (!isObjectRecord(parsed)) {
      throw new Error(
        `Managed state.json is invalid at ${statePath}; refusing to modify local storage.`,
      );
    }
    for (const [portKey, label] of [
      ['javaPort', 'control plane'],
      ['harnessPort', 'hosted harness'],
      ['internalPort', 'channels internal server'],
    ] as const) {
      const port = parsed[portKey];
      if (port === undefined) {
        continue;
      }
      if (
        typeof port !== 'number' ||
        !Number.isInteger(port) ||
        port <= 0 ||
        port > 65535
      ) {
        throw new Error(
          `Managed state.json has invalid ${portKey} at ${statePath}; refusing to modify local storage.`,
        );
      }
      portsToProbe.push({ port, label });
    }
  }
  for (const { port, label } of portsToProbe) {
    if (await probeTcpPort(port)) {
      throw new Error(
        `Managed local ${label} appears to be running on 127.0.0.1:${port}; stop qwen serve --managed before restoring or resetting the database.`,
      );
    }
  }
}

function resolveBackupTarget(
  canonicalDir: string,
  backupNameOrPath: string,
): string {
  const backupsDir = path.join(canonicalDir, BACKUPS_DIR);
  const candidate = path.isAbsolute(backupNameOrPath)
    ? path.resolve(backupNameOrPath)
    : path.resolve(backupsDir, backupNameOrPath);
  const rel = path.relative(backupsDir, candidate);
  if (
    !rel ||
    rel.startsWith('..') ||
    path.isAbsolute(rel) ||
    rel.includes(path.sep)
  ) {
    throw new Error(
      `Backup target must be a direct snapshot directory under ${backupsDir}: ${backupNameOrPath}`,
    );
  }
  return candidate;
}

async function replaceDatabaseDirectoryWithRollback(
  canonicalDir: string,
  stagedDbDir: string,
  commitMetadata: () => Promise<void>,
  rollbackMetadata?: () => Promise<void>,
  options?: { deferDisplacedCleanup?: boolean; displacedDbName?: string },
): Promise<{ displacedDbDir?: string }> {
  const liveDbDir = path.join(canonicalDir, 'database');
  const displacedDbDir = path.join(
    canonicalDir,
    options?.displacedDbName ?? `.tmp-displaced-db-${randomUUID()}`,
  );
  const hasLiveDb = await assertNotSymlinkIfExists(liveDbDir);
  if (hasLiveDb) {
    await rename(liveDbDir, displacedDbDir);
  }
  let swapped = false;
  try {
    await rename(stagedDbDir, liveDbDir);
    swapped = true;
    await chmod(liveDbDir, OWNER_DIRECTORY);
    await commitMetadata();
  } catch (error) {
    if (rollbackMetadata) {
      await rollbackMetadata().catch(() => {});
    }
    if (swapped) {
      await rename(liveDbDir, stagedDbDir).catch(() => {});
    }
    if (hasLiveDb) {
      await rename(displacedDbDir, liveDbDir).catch(() => {});
    }
    throw error;
  }
  if (hasLiveDb && !options?.deferDisplacedCleanup) {
    await rm(displacedDbDir, { recursive: true, force: true }).catch(() => {});
  }
  return { displacedDbDir: hasLiveDb ? displacedDbDir : undefined };
}

async function copyFileAtomically(
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  const tempPath = path.join(
    path.dirname(targetPath),
    `.tmp-${path.basename(targetPath)}-${randomUUID()}`,
  );
  try {
    await copyFile(sourcePath, tempPath);
    await chmod(tempPath, OWNER_FILE);
    await rename(tempPath, targetPath);
    await chmod(targetPath, OWNER_FILE).catch(() => {});
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeRawFileAtomically(
  targetPath: string,
  bytes: Buffer,
): Promise<void> {
  const tempPath = path.join(
    path.dirname(targetPath),
    `.tmp-${path.basename(targetPath)}-${randomUUID()}`,
  );
  let handle;
  try {
    handle = await open(tempPath, 'wx', OWNER_FILE);
    await handle.writeFile(bytes);
    await handle.chmod(OWNER_FILE);
    await handle.close();
    handle = undefined;
    await rename(tempPath, targetPath);
    await chmod(targetPath, OWNER_FILE).catch(() => {});
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

const PORTABLE_DB = 'database/managed.mv.db';
const PORTABLE_LIMIT = 256 * 1024 * 1024;
const PORTABLE_STREAM_LIMIT = 1024 ** 4;
const portableFiles = new Map([
  [PORTABLE_DB, PORTABLE_STREAM_LIMIT],
  ['state.json', MAX_CONTROL_FILE_BYTES],
  [STORAGE_META_FILE, MAX_STORAGE_META_BYTES],
  [BACKUP_MANIFEST_FILE, MAX_CONTROL_FILE_BYTES],
]);

function checkPortableSize(
  name: string,
  size: number,
  total: number,
  limit = PORTABLE_LIMIT,
) {
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > (portableFiles.get(name) ?? 0) ||
    total > limit
  ) {
    throw new Error('Invalid managed backup file or size');
  }
}

export async function snapshotManagedLocalH2(dataDirectory: string) {
  const result = new Map<string, Uint8Array>();
  for await (const file of portableSnapshot(dataDirectory, PORTABLE_LIMIT)) {
    const data = Buffer.alloc(file.size);
    let offset = 0;
    for await (const chunk of file.chunks) {
      data.set(chunk, offset);
      offset += chunk.length;
    }
    result.set(file.path, data);
  }
  return result;
}

export async function* streamPortableManagedH2(
  dataDirectory: string,
  validateState: (state: unknown) => void,
): AsyncIterable<BackupStreamFile> {
  yield* portableSnapshot(dataDirectory, PORTABLE_STREAM_LIMIT, validateState);
}

async function* portableSnapshot(
  dataDirectory: string,
  limit: number,
  validateState?: (state: unknown) => void,
): AsyncGenerator<BackupStreamFile> {
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const lock = await acquireExclusiveLauncherLock(canonical);
  try {
    await assertNoLiveDatabaseUser(canonical);
    const { meta } = await readManagedLocalStorageMeta(canonical);
    if (meta?.databaseEngine === 'mysql' || meta?.databaseTarget) {
      throw new Error('Managed backup requires H2 storage metadata, not MySQL');
    }
    if (!meta) {
      throw new Error('Managed backup requires existing H2 storage metadata');
    }
    if (
      await assertNotSymlinkIfExists(
        path.join(canonical, RESET_IN_PROGRESS_FILE),
      )
    ) {
      throw new Error('Cannot back up an interrupted managed reset');
    }
    const names = await listDatabaseRegularFiles(canonical);
    if (
      !names.includes('managed.mv.db') ||
      names.some(
        (name) => name !== 'managed.mv.db' && name !== 'managed.trace.db',
      )
    ) {
      throw new Error('Expected a single offline managed H2 database');
    }
    const originals = new Map<string, Stats>();
    let total = 0;
    for (const name of portableFiles.keys()) {
      if (name === BACKUP_MANIFEST_FILE) continue;
      const info = await lstat(path.join(canonical, name));
      if (!info.isFile() || info.nlink !== 1)
        throw new Error('Expected unlinked regular managed files');
      total += info.size;
      checkPortableSize(name, info.size, total, limit);
      originals.set(name, info);
    }
    const backupsDir = path.join(canonical, BACKUPS_DIR);
    for (const name of await readdir(backupsDir).catch(() => [] as string[])) {
      if (!/^portable-\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(name)) continue;
      const candidate = path.join(backupsDir, name);
      const info = await lstat(candidate).catch(() => undefined);
      if (info && !info.isSymbolicLink()) {
        await rm(candidate, { recursive: true, force: true }).catch(() => {});
      }
    }
    const snapshot = await createAtomicSnapshot({
      dataDirectory: canonical,
      kind: 'portable',
      reason: 'portable',
      now: new Date(),
    });
    try {
      const controls = await readPortableControls(snapshot.path);
      const database = snapshot.manifest.files.find(
        (entry) => entry.relativePath === PORTABLE_DB,
      )!;
      checkPortableSize(
        PORTABLE_DB,
        database.bytes,
        database.bytes +
          Array.from(controls.values()).reduce(
            (sum, data) => sum + data.length,
            0,
          ),
        limit,
      );
      const state = validatePortableControls(controls, database);
      validateState?.(state);
      let complete = false;
      async function* chunks() {
        const opened = await openNoFollowRegularFileForRead(
          path.join(snapshot.path, PORTABLE_DB),
        );
        if (!opened.ok) throw new Error('Invalid managed database snapshot');
        try {
          const hash = createHash('sha256');
          let bytes = 0;
          for await (const chunk of opened.handle.createReadStream({
            highWaterMark: 1024 * 1024,
          })) {
            bytes += chunk.length;
            hash.update(chunk);
            yield chunk as Uint8Array;
          }
          if (
            bytes !== database.bytes ||
            hash.digest('hex') !== database.sha256
          )
            throw new Error('Managed database snapshot checksum mismatch');
          complete = true;
        } finally {
          await opened.handle.close();
        }
      }
      const stream = chunks();
      try {
        yield {
          source: 'managed',
          path: PORTABLE_DB,
          size: database.bytes,
          chunks: stream,
        };
        if (!complete) throw new Error('Incomplete managed database stream');
      } finally {
        await stream.return(undefined);
      }
      for (const [name, data] of controls) {
        yield {
          source: 'managed',
          path: name,
          size: data.length,
          chunks: (async function* () {
            yield data;
          })(),
        };
      }
      for (const [name, before] of originals) {
        const after = await lstat(path.join(canonical, name));
        if (
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.ctimeMs !== after.ctimeMs
        ) {
          throw new Error('Managed source changed during backup');
        }
      }
      await assertNoLiveDatabaseUser(canonical);
      lock.assertHeld();
    } finally {
      await rm(snapshot.path, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await lock.release();
  }
}

export function validatePortableManagedH2(
  files: ReadonlyMap<string, Uint8Array>,
) {
  if (files.size !== portableFiles.size)
    throw new Error('Incomplete managed backup');
  let total = 0;
  for (const [name, data] of files) {
    if (!(data instanceof Uint8Array))
      throw new Error('Invalid managed backup data');
    total += data.byteLength;
    checkPortableSize(name, data.byteLength, total);
  }
  const data = files.get(PORTABLE_DB)!;
  return validatePortableControls(files, {
    bytes: data.byteLength,
    sha256: createHash('sha256').update(data).digest('hex'),
  });
}

async function readPortableControls(directory: string) {
  const controls = new Map<string, Uint8Array>();
  for (const name of portableFiles.keys()) {
    if (name === PORTABLE_DB) continue;
    const file = path.join(directory, name);
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1)
      throw new Error('Invalid managed control file');
    checkPortableSize(name, info.size, info.size);
    controls.set(name, await readFile(file));
  }
  return controls;
}

function validatePortableControls(
  files: ReadonlyMap<string, Uint8Array>,
  database: { bytes: number; sha256: string },
) {
  const parse = (name: string): unknown => {
    try {
      return JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          files.get(name),
        ),
      );
    } catch {
      throw new Error(`Invalid managed backup JSON: ${name}`);
    }
  };
  const meta = parse(STORAGE_META_FILE);
  if (
    !isObjectRecord(meta) ||
    !parseManagedLocalStorageMeta(meta) ||
    (meta['databaseEngine'] !== undefined && meta['databaseEngine'] !== 'h2') ||
    meta['databaseTarget'] !== undefined
  ) {
    throw new Error('Managed backup requires H2 storage metadata, not MySQL');
  }
  const manifest = parseBackupManifest(parse(BACKUP_MANIFEST_FILE));
  const expected = new Set(portableFiles.keys());
  expected.delete(BACKUP_MANIFEST_FILE);
  if (
    !manifest ||
    manifest.kind !== 'portable' ||
    manifest.reason !== 'portable' ||
    manifest.files.length !== expected.size ||
    manifest.files.some(({ relativePath, bytes, sha256 }) => {
      if (!expected.delete(relativePath)) return true;
      if (relativePath === PORTABLE_DB)
        return database.bytes !== bytes || database.sha256 !== sha256;
      const data = files.get(relativePath);
      return (
        !data ||
        data.byteLength !== bytes ||
        createHash('sha256').update(data).digest('hex') !== sha256
      );
    })
  )
    throw new Error('Invalid managed backup manifest or checksum');
  return parse('state.json');
}

export async function restorePortableManagedH2(
  dataDirectory: string,
  files: ReadonlyMap<string, Uint8Array>,
  validateState: (state: unknown) => void,
  validateTargetDirectory: (canonical: string) => Promise<void>,
) {
  validateState(validatePortableManagedH2(files));
  // Pin the verified manifest across async writes; staged files are rehashed.
  const manifest = Uint8Array.from(files.get(BACKUP_MANIFEST_FILE)!);
  async function* entries() {
    for (const name of portableFiles.keys()) {
      const data = name === BACKUP_MANIFEST_FILE ? manifest : files.get(name)!;
      yield {
        source: 'managed',
        path: `managed/${name}`,
        size: data.byteLength,
        chunks: (async function* () {
          yield data;
        })(),
      };
    }
  }
  await restorePortableManagedH2Stream(
    dataDirectory,
    entries(),
    validateState,
    validateTargetDirectory,
  );
}

export async function restorePortableManagedH2Stream(
  dataDirectory: string,
  files: AsyncIterable<BackupStreamFile>,
  validateState: (state: unknown) => void,
  validateTargetDirectory: (canonical: string) => Promise<void>,
) {
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const lock = await acquireExclusiveLauncherLock(canonical);
  try {
    if ((await readdir(canonical)).some((name) => name !== '.launcher.lock')) {
      throw new Error('Managed restore requires an empty directory');
    }
    await validateTargetDirectory(canonical);
    const backups = path.join(canonical, BACKUPS_DIR);
    await mkdir(backups, { mode: OWNER_DIRECTORY });
    const staging = path.join(backups, `.tmp-portable-${randomUUID()}`);
    try {
      await mkdir(staging, { mode: OWNER_DIRECTORY });
      await mkdir(path.join(staging, 'database'), { mode: OWNER_DIRECTORY });
      const remaining = new Set(portableFiles.keys());
      let total = 0;
      const received = new Map<string, { bytes: number; sha256: string }>();
      for await (const file of files) {
        const { source, path: key, size, chunks } = file;
        const name = key.slice('managed/'.length);
        if (
          source !== 'managed' ||
          !key.startsWith('managed/') ||
          !remaining.delete(name)
        )
          throw new Error('Invalid or duplicate managed backup source or path');
        total += size;
        checkPortableSize(name, size, total, PORTABLE_STREAM_LIMIT);
        const handle = await open(path.join(staging, name), 'wx', OWNER_FILE);
        try {
          const hash = createHash('sha256');
          let bytes = 0;
          for await (const chunk of chunks) {
            if (!(chunk instanceof Uint8Array) || chunk.length > size - bytes)
              throw new Error('Invalid managed backup chunk');
            bytes += chunk.length;
            hash.update(chunk);
            await handle.writeFile(chunk);
          }
          if (bytes !== size) throw new Error('Incomplete managed backup file');
          received.set(name, { bytes, sha256: hash.digest('hex') });
        } finally {
          await handle.close();
        }
      }
      if (remaining.size) throw new Error('Incomplete managed backup');
      const controls = await readPortableControls(staging);
      for (const [name, data] of controls) {
        if (
          createHash('sha256').update(data).digest('hex') !==
          received.get(name)!.sha256
        )
          throw new Error('Managed control file checksum mismatch');
      }
      validateState(
        validatePortableControls(controls, received.get(PORTABLE_DB)!),
      );
      const target = path.join(backups, `portable-${randomUUID()}`);
      if (
        (await readdir(canonical)).some(
          (name) => name !== '.launcher.lock' && name !== BACKUPS_DIR,
        )
      )
        throw new Error('Managed restore requires an empty directory');
      lock.assertHeld();
      await rename(staging, target);
      await restoreUnderLock(canonical, target, lock);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      const entriesAfter = await readdir(canonical).catch(() => ['.unknown']);
      const liveResidue = entriesAfter.some(
        (name) => name !== '.launcher.lock' && name !== BACKUPS_DIR,
      );
      if (!liveResidue) {
        await rm(backups, { recursive: true, force: true }).catch(() => {});
      }
      await rmdir(backups).catch(() => {});
      throw error;
    }
  } finally {
    await lock.release();
  }
}

export async function restoreManagedLocalBackup(
  dataDirectory: string,
  backupNameOrPath: string,
  options?: { now?: () => Date },
): Promise<RestoreManagedLocalBackupResult> {
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const lock = await acquireExclusiveLauncherLock(canonical);
  try {
    return await restoreUnderLock(canonical, backupNameOrPath, lock, options);
  } finally {
    await lock.release();
  }
}

async function restoreUnderLock(
  canonical: string,
  backupNameOrPath: string,
  lock: ExclusiveLauncherLock,
  options?: { now?: () => Date },
): Promise<RestoreManagedLocalBackupResult> {
  const stagedDbDir = path.join(canonical, `.tmp-restore-db-${randomUUID()}`);
  try {
    await assertNoLiveDatabaseUser(canonical);
    const liveDbFiles = await listDatabaseRegularFiles(canonical);
    const { meta: liveMeta } = await readManagedLocalStorageMeta(canonical);
    await checkInterruptedResetMarker(canonical, liveMeta, liveDbFiles);
    const backupDir = resolveBackupTarget(canonical, backupNameOrPath);
    const manifest = await verifyBackupDirectoryIntegrity(backupDir);
    const dbEntries = manifest.files.filter((entry) =>
      entry.relativePath.startsWith('database/'),
    );
    if (dbEntries.length === 0) {
      throw new Error(
        `Backup contains no database files to restore: ${backupDir}`,
      );
    }

    const now = (options?.now ?? (() => new Date()))();
    const preRestore = await createAtomicSnapshot({
      dataDirectory: canonical,
      kind: 'pre-restore',
      reason: 'pre-restore',
      note: `Snapshot before restoring ${path.basename(backupDir)}`,
      now,
    });
    await verifyBackupDirectoryIntegrity(preRestore.path);
    lock.assertHeld();

    await mkdir(stagedDbDir, { mode: OWNER_DIRECTORY });
    await chmod(stagedDbDir, OWNER_DIRECTORY);
    for (const entry of dbEntries) {
      const fileName = entry.relativePath.slice('database/'.length);
      const source = path.join(backupDir, 'database', fileName);
      const dest = path.join(stagedDbDir, fileName);
      const copied = await copyFileSecure(source, dest, entry.relativePath);
      if (copied.bytes !== entry.bytes || copied.sha256 !== entry.sha256) {
        throw new Error(
          `Restored database file does not match backup manifest: ${entry.relativePath}`,
        );
      }
    }

    const hasState = manifest.files.some(
      (entry) => entry.relativePath === 'state.json',
    );
    const hasMeta = manifest.files.some(
      (entry) => entry.relativePath === STORAGE_META_FILE,
    );
    const preRestoreHasState = preRestore.manifest.files.some(
      (entry) => entry.relativePath === 'state.json',
    );
    const preRestoreHasMeta = preRestore.manifest.files.some(
      (entry) => entry.relativePath === STORAGE_META_FILE,
    );
    const liveStatePath = path.join(canonical, 'state.json');
    const liveMetaPath = path.join(canonical, STORAGE_META_FILE);
    let stateMutated = false;
    let metaMutated = false;

    lock.assertHeld();
    await replaceDatabaseDirectoryWithRollback(
      canonical,
      stagedDbDir,
      async () => {
        if (hasState) {
          stateMutated = true;
          await copyFileAtomically(
            path.join(backupDir, 'state.json'),
            liveStatePath,
          );
        }
        metaMutated = true;
        if (hasMeta) {
          await copyFileAtomically(
            path.join(backupDir, STORAGE_META_FILE),
            liveMetaPath,
          );
        } else {
          await rm(liveMetaPath, { force: true });
        }
        lock.assertHeld();
      },
      async () => {
        if (stateMutated) {
          if (preRestoreHasState) {
            await copyFileAtomically(
              path.join(preRestore.path, 'state.json'),
              liveStatePath,
            );
          } else {
            await rm(liveStatePath, { force: true }).catch(() => {});
          }
        }
        if (metaMutated) {
          if (preRestoreHasMeta) {
            await copyFileAtomically(
              path.join(preRestore.path, STORAGE_META_FILE),
              liveMetaPath,
            );
          } else {
            await rm(liveMetaPath, { force: true }).catch(() => {});
          }
        }
      },
    );

    return {
      restoredFrom: backupDir,
      preRestoreBackupPath: preRestore.path,
      restoredFiles: manifest.files.map((entry) => entry.relativePath),
    };
  } catch (error) {
    await rm(stagedDbDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function listDisplacedDatabaseDirs(
  canonicalDir: string,
): Promise<string[]> {
  const entries = await readdir(canonicalDir);
  const displaced: string[] = [];
  for (const name of entries) {
    if (!name.startsWith('.tmp-displaced-db-')) {
      continue;
    }
    const fullPath = path.join(canonicalDir, name);
    const info = await lstat(fullPath);
    if (!info.isSymbolicLink() && info.isDirectory()) {
      displaced.push(fullPath);
    }
  }
  return displaced;
}

async function compareDatabaseDirectoryToArchive(
  dirPath: string,
  manifest: ManagedLocalBackupManifest,
  options?: { allowSubset?: boolean },
): Promise<{ matches: boolean; reason?: string }> {
  const expected = new Map<string, { bytes: number; sha256: string }>();
  for (const entry of manifest.files) {
    if (entry.relativePath.startsWith('database/')) {
      expected.set(entry.relativePath.slice('database/'.length), {
        bytes: entry.bytes,
        sha256: entry.sha256,
      });
    }
  }
  const actualEntries = (await readdir(dirPath)).sort();
  if (!options?.allowSubset && actualEntries.length !== expected.size) {
    return {
      matches: false,
      reason: `file count differs (directory has ${actualEntries.length}, archive has ${expected.size})`,
    };
  }
  for (const name of actualEntries) {
    const expectedFile = expected.get(name);
    if (!expectedFile) {
      return {
        matches: false,
        reason: `unexpected file "${name}" not present in archive`,
      };
    }
    const fullPath = path.join(dirPath, name);
    const info = await lstat(fullPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      return {
        matches: false,
        reason: `non-regular or symlink entry "${name}"`,
      };
    }
    if (info.size !== expectedFile.bytes) {
      return {
        matches: false,
        reason: `size mismatch for "${name}" (${info.size} bytes vs archive ${expectedFile.bytes} bytes)`,
      };
    }
    const { bytes, sha256 } = await measureAndHashFile(fullPath);
    if (bytes !== expectedFile.bytes || sha256 !== expectedFile.sha256) {
      return {
        matches: false,
        reason: `SHA-256 digest mismatch for "${name}"`,
      };
    }
  }
  return { matches: true };
}

export async function archiveAndResetManagedLocalDatabase(
  dataDirectory: string,
  options?: {
    reasonNote?: string;
    now?: () => Date;
    validateStateBeforeReset?: (canonicalDir: string) => Promise<{
      javaPort: number;
      harnessPort: number;
      internalPort?: number;
    }>;
  },
): Promise<ArchiveAndResetManagedLocalDatabaseResult> {
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const lock = await acquireExclusiveLauncherLock(canonical);
  const emptyDbDir = path.join(canonical, `.tmp-empty-db-${randomUUID()}`);
  const emptyWorkspacesDir = path.join(
    canonical,
    `.tmp-empty-workspaces-${randomUUID()}`,
  );
  const workspacesDir = path.join(canonical, 'workspaces');
  const markerPath = path.join(canonical, RESET_IN_PROGRESS_FILE);
  let archivePath: string | undefined;
  let createdArchiveInThisAttempt = false;
  let markerWrittenInThisAttempt = false;
  let workspacesMovedToArchive = false;
  let workspacesReplacedWithEmpty = false;
  let metadataRollbackOk = true;
  let committed = false;

  const rollbackWorkspaces = async (): Promise<boolean> => {
    if (!workspacesMovedToArchive || !archivePath) {
      return true;
    }
    const archivedWorkspacesPath = path.join(archivePath, 'workspaces');
    try {
      if (workspacesReplacedWithEmpty) {
        await rm(workspacesDir, { recursive: true, force: true });
        workspacesReplacedWithEmpty = false;
      }
      await rename(archivedWorkspacesPath, workspacesDir);
      workspacesMovedToArchive = false;
      return true;
    } catch {
      return false;
    }
  };

  try {
    const validatedPorts = options?.validateStateBeforeReset
      ? await options.validateStateBeforeReset(canonical)
      : undefined;
    await assertNoLiveDatabaseUser(canonical, { validatedPorts });
    const { meta: existingMeta, corrupt: metaCorrupt } =
      await readManagedLocalStorageMeta(canonical);
    if (existingMeta?.databaseEngine === 'mysql') {
      throw new Error(
        `Cannot reset local storage: data directory ${canonical} is bound to an external MySQL database. --reset-local-storage only applies to the embedded local H2 database.`,
      );
    }

    const dbFiles = await listDatabaseRegularFiles(canonical);
    const displacedDbDirs = await listDisplacedDatabaseDirs(canonical);
    const hasWorkspacesDir = await assertNotSymlinkIfExists(workspacesDir);
    let hasWorkspacesContent = false;
    if (hasWorkspacesDir) {
      const workspacesInfo = await lstat(workspacesDir);
      if (!workspacesInfo.isDirectory()) {
        throw new Error(
          `Managed local workspaces path is not a directory: ${workspacesDir}`,
        );
      }
      hasWorkspacesContent = (await readdir(workspacesDir)).length > 0;
    }

    const interruptedMarker = await readResetInProgressMarker(canonical);
    if (interruptedMarker.kind === 'corrupt') {
      throw new Error(
        `Interrupted local storage reset detected (${interruptedMarker.markerPath} is corrupt); refusing to reset. Inspect ${path.join(canonical, BACKUPS_DIR)} manually.`,
      );
    }

    const now = (options?.now ?? (() => new Date()))();
    let archivedFiles: string[] = [];
    let archiveHasMeta = false;
    let previousMetaRaw: Buffer | undefined;
    let shouldMoveWorkspaces = hasWorkspacesContent;
    let archivedWorkspacesAlreadyPresent = false;
    let hadDatabaseForReturn = dbFiles.length > 0;
    let hadWorkspacesForReturn = hasWorkspacesContent;
    const verifiedDisplacedDirsToClean: string[] = [];

    if (interruptedMarker.kind === 'valid') {
      // Resume an interrupted reset using the already-verified archive rather
      // than taking a second snapshot over a half-emptied directory.
      const existingArchive = interruptedMarker.marker.archivePath;
      const manifest = await verifyBackupDirectoryIntegrity(existingArchive);
      if (manifest.kind !== 'archived-reset') {
        throw new Error(
          `Interrupted local storage reset marker points to a non-reset backup (${existingArchive}); refusing to resume.`,
        );
      }
      if (dbFiles.length > 0) {
        const liveDbMatch = await compareDatabaseDirectoryToArchive(
          path.join(canonical, 'database'),
          manifest,
        );
        if (!liveDbMatch.matches) {
          throw new Error(
            `Interrupted local storage reset cannot resume because live database/ diverged from archive ${existingArchive} (${liveDbMatch.reason}). Refusing to discard modified or newly added database files; reconcile database/ manually before retrying.`,
          );
        }
      }
      const resetAlreadyCommitted =
        existingMeta?.lastArchiveResetPath === existingArchive &&
        dbFiles.length === 0 &&
        !hasWorkspacesContent;
      for (const displacedDir of displacedDbDirs) {
        const isOwnDisplacedDir =
          interruptedMarker.marker.displacedDbName !== undefined &&
          path.basename(displacedDir) ===
            interruptedMarker.marker.displacedDbName;
        // Only allow a verified subset (including empty dir after partial rm)
        // when the reset was already committed and this directory is the exact
        // displaced DB recorded for this reset; pre-commit and foreign dirs
        // still require an exact 1:1 file-set match.
        const displacedMatch = await compareDatabaseDirectoryToArchive(
          displacedDir,
          manifest,
          { allowSubset: resetAlreadyCommitted && isOwnDisplacedDir },
        );
        if (!displacedMatch.matches) {
          throw new Error(
            `Interrupted local storage reset found displaced database directory ${displacedDir} that does not match archive ${existingArchive} (${displacedMatch.reason}); refusing to delete unarchived database files.`,
          );
        }
        verifiedDisplacedDirsToClean.push(displacedDir);
      }
      archivePath = existingArchive;
      archivedFiles = manifest.files.map((entry) => entry.relativePath);
      archiveHasMeta = manifest.files.some(
        (entry) => entry.relativePath === STORAGE_META_FILE,
      );
      const archivedWorkspacesPath = path.join(existingArchive, 'workspaces');
      archivedWorkspacesAlreadyPresent = await assertNotSymlinkIfExists(
        archivedWorkspacesPath,
      );
      if (archivedWorkspacesAlreadyPresent && hasWorkspacesContent) {
        throw new Error(
          `Interrupted local storage reset has non-empty workspaces in both ${workspacesDir} and ${archivedWorkspacesPath}; resolve the conflict manually before retrying.`,
        );
      }
      if (!interruptedMarker.marker.hadWorkspaces && hasWorkspacesContent) {
        throw new Error(
          `Interrupted local storage reset originally had no workspaces, but ${workspacesDir} now contains files; inspect ${existingArchive} and ${workspacesDir} before retrying.`,
        );
      }
      shouldMoveWorkspaces =
        hasWorkspacesContent && !archivedWorkspacesAlreadyPresent;
      hadDatabaseForReturn =
        interruptedMarker.marker.hadDatabase || dbFiles.length > 0;
      hadWorkspacesForReturn =
        interruptedMarker.marker.hadWorkspaces ||
        archivedWorkspacesAlreadyPresent ||
        hasWorkspacesContent;
    } else {
      if (displacedDbDirs.length > 0) {
        throw new Error(
          `Interrupted database swap detected (${displacedDbDirs.join(', ')}); ` +
            'refusing to reset while an unarchived displaced database directory is present. Inspect or restore the displaced directory before resetting.',
        );
      }
      if (metaCorrupt && dbFiles.length === 0 && hasWorkspacesContent) {
        throw new Error(
          `Cannot reset local storage: ${path.join(canonical, STORAGE_META_FILE)} is corrupt and no embedded H2 database files exist to confirm that ${workspacesDir} belongs to H2 rather than an external MySQL database. Restore ${STORAGE_META_FILE} before resetting.`,
        );
      }

      if (dbFiles.length === 0 && !hasWorkspacesContent && !metaCorrupt) {
        return {
          archivePath: undefined,
          archivedFiles: [],
          databaseReset: false,
          workspacesReset: false,
        };
      }

      const snapshot = await createAtomicSnapshot({
        dataDirectory: canonical,
        kind: 'archived-reset',
        reason: 'manual-reset',
        note:
          options?.reasonNote ??
          'Explicit non-destructive local storage archive and reset',
        archivedWorkspaces: hasWorkspacesContent,
        now,
      });
      await verifyBackupDirectoryIntegrity(snapshot.path);
      archivePath = snapshot.path;
      createdArchiveInThisAttempt = true;
      archivedFiles = snapshot.manifest.files.map(
        (entry) => entry.relativePath,
      );
      archiveHasMeta = snapshot.manifest.files.some(
        (entry) => entry.relativePath === STORAGE_META_FILE,
      );
    }

    if (!archiveHasMeta) {
      const metaPath = path.join(canonical, STORAGE_META_FILE);
      if (await assertNotSymlinkIfExists(metaPath)) {
        const info = await lstat(metaPath);
        if (info.isFile()) {
          previousMetaRaw = await readFile(metaPath);
        }
      }
    }

    lock.assertHeld();
    const existingDisplacedNames = new Set(
      verifiedDisplacedDirsToClean.map((dir) => path.basename(dir)),
    );
    const markerDisplacedName =
      interruptedMarker.kind === 'valid'
        ? interruptedMarker.marker.displacedDbName
        : undefined;
    const plannedDisplacedDbName =
      dbFiles.length > 0
        ? markerDisplacedName &&
          !existingDisplacedNames.has(markerDisplacedName)
          ? markerDisplacedName
          : `.tmp-displaced-db-${randomUUID()}`
        : undefined;
    if (interruptedMarker.kind === 'absent') {
      const marker: ResetInProgressMarker = {
        schemaVersion: 1,
        archivePath,
        startedAt: now.toISOString(),
        hadDatabase: dbFiles.length > 0,
        hadWorkspaces: hasWorkspacesContent,
        ...(plannedDisplacedDbName
          ? { displacedDbName: plannedDisplacedDbName }
          : {}),
      };
      await writeJsonAtomically(markerPath, marker);
      markerWrittenInThisAttempt = true;
    } else if (
      plannedDisplacedDbName &&
      interruptedMarker.marker.displacedDbName !== plannedDisplacedDbName
    ) {
      await writeJsonAtomically(markerPath, {
        ...interruptedMarker.marker,
        displacedDbName: plannedDisplacedDbName,
      });
    }

    await mkdir(emptyDbDir, { mode: OWNER_DIRECTORY });
    await chmod(emptyDbDir, OWNER_DIRECTORY);
    if (shouldMoveWorkspaces) {
      await mkdir(emptyWorkspacesDir, { mode: OWNER_DIRECTORY });
      await chmod(emptyWorkspacesDir, OWNER_DIRECTORY);
      await rename(workspacesDir, path.join(archivePath, 'workspaces'));
      workspacesMovedToArchive = true;
      await rename(emptyWorkspacesDir, workspacesDir);
      workspacesReplacedWithEmpty = true;
      await chmod(workspacesDir, OWNER_DIRECTORY);
    } else if (!hasWorkspacesDir) {
      await mkdir(workspacesDir, { recursive: true, mode: OWNER_DIRECTORY });
      await chmod(workspacesDir, OWNER_DIRECTORY);
    }

    const updatedMeta: ManagedLocalStorageMeta = {
      schemaVersion: 1,
      lastArchiveResetPath: archivePath,
      lastBackupPath: archivePath,
      lastBackupAt: now.toISOString(),
      lastBackupReason: 'manual-reset',
    };
    let metaMutated = false;
    const liveMetaPath = path.join(canonical, STORAGE_META_FILE);
    const commitMetadata = async () => {
      await writeJsonAtomically(liveMetaPath, updatedMeta);
      metaMutated = true;
      lock.assertHeld();
    };
    const rollbackAll = async () => {
      if (metaMutated) {
        try {
          if (archivePath && archiveHasMeta) {
            await copyFileAtomically(
              path.join(archivePath, STORAGE_META_FILE),
              liveMetaPath,
            );
          } else if (previousMetaRaw) {
            await writeRawFileAtomically(liveMetaPath, previousMetaRaw);
          } else {
            await rm(liveMetaPath, { force: true });
          }
        } catch {
          metadataRollbackOk = false;
        }
      }
      await rollbackWorkspaces();
    };

    let currentDisplacedDbDir: string | undefined;
    if (dbFiles.length > 0) {
      const swapped = await replaceDatabaseDirectoryWithRollback(
        canonical,
        emptyDbDir,
        commitMetadata,
        rollbackAll,
        {
          deferDisplacedCleanup: true,
          displacedDbName: plannedDisplacedDbName,
        },
      );
      currentDisplacedDbDir = swapped.displacedDbDir;
    } else {
      await ensurePrivateDirectory(path.join(canonical, 'database'));
      try {
        await commitMetadata();
      } catch (error) {
        await rollbackAll().catch(() => {});
        throw error;
      }
    }
    // Past this point database/, workspaces/, and storage-meta.json are all
    // atomically committed. Any subsequent cleanup error (removing the displaced
    // old database directory or .reset-in-progress.json) must preserve archivePath
    // and keep the marker so a subsequent reset/startup can recover cleanly.
    committed = true;

    if (currentDisplacedDbDir) {
      verifiedDisplacedDirsToClean.push(currentDisplacedDbDir);
    }
    for (const staleDisplaced of verifiedDisplacedDirsToClean) {
      await rm(staleDisplaced, { recursive: true, force: true });
    }
    await rm(emptyDbDir, { recursive: true, force: true }).catch(() => {});
    for (const entry of await readdir(canonical)) {
      if (
        entry.startsWith('.tmp-empty-db-') ||
        entry.startsWith('.tmp-empty-workspaces-')
      ) {
        const candidate = path.join(canonical, entry);
        const info = await lstat(candidate).catch(() => undefined);
        if (info && !info.isSymbolicLink() && info.isDirectory()) {
          const children = await readdir(candidate).catch(() => ['non-empty']);
          if (children.length === 0) {
            await rm(candidate, { recursive: true, force: true }).catch(
              () => {},
            );
          }
        }
      }
    }
    await rm(markerPath, { force: true });

    return {
      archivePath,
      archivedFiles: [
        ...archivedFiles,
        ...(hadWorkspacesForReturn ? ['workspaces/'] : []),
      ],
      databaseReset: hadDatabaseForReturn,
      workspacesReset: hadWorkspacesForReturn,
    };
  } catch (error) {
    if (!committed) {
      const workspacesSafelyRestored = await rollbackWorkspaces();
      const remainingEntries = await readdir(canonical).catch(
        () => [] as string[],
      );
      const hasDisplacedDb = remainingEntries.some((entry) =>
        entry.startsWith('.tmp-displaced-db-'),
      );
      if (
        createdArchiveInThisAttempt &&
        workspacesSafelyRestored &&
        metadataRollbackOk &&
        !hasDisplacedDb
      ) {
        if (markerWrittenInThisAttempt) {
          await rm(markerPath, { force: true }).catch(() => {});
        }
        if (archivePath) {
          await rm(archivePath, { recursive: true, force: true }).catch(
            () => {},
          );
        }
      }
    }
    await rm(emptyDbDir, { recursive: true, force: true }).catch(() => {});
    await rm(emptyWorkspacesDir, { recursive: true, force: true }).catch(
      () => {},
    );
    throw error;
  } finally {
    await lock.release();
  }
}
