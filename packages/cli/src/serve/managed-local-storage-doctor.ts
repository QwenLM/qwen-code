/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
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
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';

const OWNER_DIRECTORY = 0o700;
const OWNER_FILE = 0o600;
const STORAGE_META_FILE = 'storage-meta.json';
const BACKUPS_DIR = 'backups';
const BACKUP_MANIFEST_FILE = 'backup-manifest.json';
const DEFAULT_MAX_PRE_UPGRADE_BACKUPS = 5;
const MAX_DIAGNOSTIC_LOG_BYTES = 64 * 1024;

export type ManagedLocalBackupKind =
  | 'pre-upgrade'
  | 'pre-restore'
  | 'archived-reset';

export type ManagedLocalBackupReason =
  | 'version-upgrade'
  | 'runtime-change'
  | 'untracked-existing-database'
  | 'corrupt-metadata'
  | 'pre-restore'
  | 'manual-reset';

export interface ManagedLocalStorageMeta {
  schemaVersion: 1;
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
  | 'h2-file-incompatible';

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
  backupPath?: string;
  originalError?: string;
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
  now: Date;
}

interface FailurePattern {
  kind: ManagedLocalFailureKind;
  title: string;
  patterns: RegExp[];
}

const FAILURE_PATTERNS: FailurePattern[] = [
  {
    kind: 'flyway-checksum-mismatch',
    title: 'Local H2 database failed Flyway checksum validation',
    patterns: [
      /Migration checksum mismatch/i,
      /Validate failed:\s*Migrations have failed validation/i,
      /Flyway migration validation failed before incremental upgrade/i,
    ],
  },
  {
    kind: 'schema-version-newer',
    title:
      'Local H2 database schema version is newer than this CLI distribution',
    patterns: [
      /Database schema version\s+\S+\s+is newer than or unsupported/i,
      /Detected applied migration not resolved locally/i,
    ],
  },
  {
    kind: 'history-only-catalog',
    title: 'Local H2 database contains only Flyway history without tables',
    patterns: [/A history-only catalog is not a fresh Managed database/i],
  },
  {
    kind: 'schema-validation-failed',
    title: 'Local H2 database schema does not match this server build',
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
    patterns: [
      /FlywayMigrateException/i,
      /FlywaySqlException/i,
      /Migration V[0-9._]+.*failed/i,
    ],
  },
  {
    kind: 'database-locked',
    title: 'Local H2 database file is locked by another process',
    patterns: [/Database may be already in use/i],
  },
  {
    kind: 'h2-file-incompatible',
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

async function resolveSafeDataDirectory(
  dataDirectory: string,
): Promise<string> {
  const resolved = path.resolve(dataDirectory);
  const info = await lstat(resolved);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(
      `Managed local data directory must be a non-symlink directory: ${resolved}`,
    );
  }
  return realpath(resolved);
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

export async function computeRuntimeFileFingerprint(
  filePath?: string,
): Promise<string | undefined> {
  if (!filePath) {
    return undefined;
  }
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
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
    await chmod(filePath, OWNER_FILE);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function parseStorageMeta(raw: unknown): ManagedLocalStorageMeta | undefined {
  if (!isObjectRecord(raw) || raw['schemaVersion'] !== 1) {
    return undefined;
  }
  const optionalString = (key: string): string | undefined => {
    const value = raw[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
  const meta: ManagedLocalStorageMeta = { schemaVersion: 1 };
  const lastSuccessfulCliVersion = optionalString('lastSuccessfulCliVersion');
  const lastSuccessfulRuntimeFingerprint = optionalString(
    'lastSuccessfulRuntimeFingerprint',
  );
  const lastSuccessfulStartupAt = optionalString('lastSuccessfulStartupAt');
  const lastBackupPath = optionalString('lastBackupPath');
  const lastBackupAt = optionalString('lastBackupAt');
  const lastBackupReason = optionalString('lastBackupReason');
  const lastArchiveResetPath = optionalString('lastArchiveResetPath');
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

export async function readManagedLocalStorageMeta(
  dataDirectory: string,
): Promise<{ meta?: ManagedLocalStorageMeta; corrupt: boolean }> {
  const metaPath = path.join(dataDirectory, STORAGE_META_FILE);
  const exists = await assertNotSymlinkIfExists(metaPath);
  if (!exists) {
    return { meta: undefined, corrupt: false };
  }
  try {
    const parsed = JSON.parse(await readFile(metaPath, 'utf8'));
    const meta = parseStorageMeta(parsed);
    if (!meta) {
      return { meta: undefined, corrupt: true };
    }
    return { meta, corrupt: false };
  } catch {
    return { meta: undefined, corrupt: true };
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
  const sha256 = await sha256File(destinationPath);
  return {
    relativePath,
    bytes: info.size,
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
    const dbFiles = await listDatabaseRegularFiles(params.dataDirectory);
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
    (kind !== 'pre-upgrade' &&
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

async function prunePreUpgradeBackups(
  dataDirectory: string,
  maxBackups: number,
  protectedName: string,
): Promise<string[]> {
  const backupsDir = path.join(dataDirectory, BACKUPS_DIR);
  if (!(await assertNotSymlinkIfExists(backupsDir))) {
    return [];
  }
  const entries = await readdir(backupsDir);
  for (const name of entries) {
    if (name.startsWith('.tmp-pre-upgrade-')) {
      await rm(path.join(backupsDir, name), {
        recursive: true,
        force: true,
      }).catch(() => {});
    }
  }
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
    await rm(entry.path, { recursive: true, force: true });
    pruned.push(entry.name);
  }
  return pruned;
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

export async function prepareManagedLocalStorageForStartup(
  dataDirectory: string,
  options: ManagedLocalStartupPrepareOptions,
): Promise<ManagedLocalStartupStorageResult> {
  const maxBackups = options.maxBackups ?? DEFAULT_MAX_PRE_UPGRADE_BACKUPS;
  if (!Number.isInteger(maxBackups) || maxBackups < 1) {
    throw new Error('maxBackups must be a positive integer.');
  }
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const dbFiles = await listDatabaseRegularFiles(canonical);
  const { meta, corrupt } = await readManagedLocalStorageMeta(canonical);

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
    return {
      backupCreated: false,
      latestBackupPath: existingBackups[0]?.path,
      previousCliVersion: meta?.lastSuccessfulCliVersion,
      previousRuntimeFingerprint: meta?.lastSuccessfulRuntimeFingerprint,
      prunedBackups: [],
    };
  }

  // Avoid creating duplicate identical snapshots when a failed upgrade is retried,
  // which would otherwise push older distinct pre-upgrade snapshots out of retention.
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
    backupPath?: string;
    backupCreatedAt?: string;
    backupReason?: ManagedLocalBackupReason;
    now?: () => Date;
  },
): Promise<ManagedLocalStorageMeta> {
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const { meta: previous } = await readManagedLocalStorageMeta(canonical);
  const timestamp = (options.now ?? (() => new Date()))().toISOString();
  const updated: ManagedLocalStorageMeta = {
    schemaVersion: 1,
    lastSuccessfulCliVersion: options.cliVersion,
    ...(options.runtimeFingerprint
      ? { lastSuccessfulRuntimeFingerprint: options.runtimeFingerprint }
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

function extractMatchingExcerpt(logText: string, pattern: RegExp): string {
  const lines = logText.split(/\r?\n/u);
  const index = lines.findIndex((line) => pattern.test(line));
  if (index < 0) {
    return '';
  }
  return lines
    .slice(Math.max(0, index - 1), Math.min(lines.length, index + 4))
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

function buildRecoverySteps(
  kind: ManagedLocalFailureKind,
  dataDirectory: string,
  backupPath?: string,
): string[] {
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
    `To start fresh without losing historical data: stop 'qwen serve --managed', move ${databasePath} into ${path.join(dataDirectory, 'backups')} (for example archived-reset-<timestamp>/), then restart; state.json keeps your installation identity and ports.`,
  );
  return steps;
}

export async function diagnoseManagedLocalStartupFailure(
  options: DiagnoseManagedLocalStartupFailureOptions,
): Promise<ManagedLocalStorageDiagnosis | undefined> {
  const logSlice = await readIncrementalLogTail(
    options.logPath,
    options.logStartOffset ?? 0,
  );
  if (!logSlice) {
    return undefined;
  }
  let matched: { pattern: FailurePattern; regex: RegExp } | undefined;
  for (const candidate of FAILURE_PATTERNS) {
    const regex = candidate.patterns.find((item) => item.test(logSlice));
    if (regex) {
      matched = { pattern: candidate, regex };
      break;
    }
  }
  if (!matched) {
    return undefined;
  }
  let backupPath = options.backupPath;
  if (!backupPath) {
    try {
      const backups = await listManagedLocalBackups(options.dataDirectory);
      backupPath = backups[0]?.path;
    } catch {
      backupPath = undefined;
    }
  }
  const excerpt = extractMatchingExcerpt(logSlice, matched.regex);
  const recoverySteps = buildRecoverySteps(
    matched.pattern.kind,
    options.dataDirectory,
    backupPath,
  );
  const lines = [
    options.originalError ? `${options.originalError}` : matched.pattern.title,
    `Diagnosis [${matched.pattern.kind}]: ${matched.pattern.title}.`,
    ...(excerpt ? [`Details:\n${excerpt}`] : []),
    `Log file: ${options.logPath}`,
    ...(backupPath ? [`Backup snapshot: ${backupPath}`] : []),
    'Recovery guidance:',
    ...recoverySteps.map((step, idx) => `  ${idx + 1}. ${step}`),
  ];
  return {
    kind: matched.pattern.kind,
    title: matched.pattern.title,
    excerpt,
    dataDirectory: options.dataDirectory,
    logPath: options.logPath,
    backupPath,
    recoverySteps,
    formattedMessage: lines.join('\n'),
  };
}

async function acquireExclusiveLauncherLock(
  canonicalDir: string,
): Promise<() => Promise<void>> {
  return lockfile
    .lock(canonicalDir, {
      realpath: true,
      retries: 0,
      stale: 120_000,
      lockfilePath: path.join(canonicalDir, '.launcher.lock'),
    })
    .catch(() => {
      throw new Error(
        `Managed local data directory is already in use: ${canonicalDir}. Stop qwen serve --managed before restoring or resetting the database.`,
      );
    });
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

async function replaceDatabaseDirectoryAtomically(
  canonicalDir: string,
  stagedDbDir: string,
): Promise<void> {
  const liveDbDir = path.join(canonicalDir, 'database');
  const displacedDbDir = path.join(
    canonicalDir,
    `.tmp-displaced-db-${randomUUID()}`,
  );
  const hasLiveDb = await assertNotSymlinkIfExists(liveDbDir);
  if (hasLiveDb) {
    await rename(liveDbDir, displacedDbDir);
  }
  try {
    await rename(stagedDbDir, liveDbDir);
    await chmod(liveDbDir, OWNER_DIRECTORY);
  } catch (error) {
    if (hasLiveDb) {
      await rename(displacedDbDir, liveDbDir).catch(() => {});
    }
    throw error;
  }
  if (hasLiveDb) {
    await rm(displacedDbDir, { recursive: true, force: true }).catch(() => {});
  }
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
    await chmod(targetPath, OWNER_FILE);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function restoreManagedLocalBackup(
  dataDirectory: string,
  backupNameOrPath: string,
  options?: { now?: () => Date },
): Promise<RestoreManagedLocalBackupResult> {
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const release = await acquireExclusiveLauncherLock(canonical);
  const stagedDbDir = path.join(canonical, `.tmp-restore-db-${randomUUID()}`);
  try {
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

    await mkdir(stagedDbDir, { mode: OWNER_DIRECTORY });
    await chmod(stagedDbDir, OWNER_DIRECTORY);
    for (const entry of dbEntries) {
      const fileName = entry.relativePath.slice('database/'.length);
      const source = path.join(backupDir, 'database', fileName);
      const dest = path.join(stagedDbDir, fileName);
      await copyFile(source, dest);
      await chmod(dest, OWNER_FILE);
    }

    await replaceDatabaseDirectoryAtomically(canonical, stagedDbDir);

    const hasState = manifest.files.some(
      (entry) => entry.relativePath === 'state.json',
    );
    if (hasState) {
      await copyFileAtomically(
        path.join(backupDir, 'state.json'),
        path.join(canonical, 'state.json'),
      );
    }
    const hasMeta = manifest.files.some(
      (entry) => entry.relativePath === STORAGE_META_FILE,
    );
    const liveMetaPath = path.join(canonical, STORAGE_META_FILE);
    if (hasMeta) {
      await copyFileAtomically(
        path.join(backupDir, STORAGE_META_FILE),
        liveMetaPath,
      );
    } else {
      await rm(liveMetaPath, { force: true }).catch(() => {});
    }

    return {
      restoredFrom: backupDir,
      preRestoreBackupPath: preRestore.path,
      restoredFiles: manifest.files.map((entry) => entry.relativePath),
    };
  } catch (error) {
    await rm(stagedDbDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    await release();
  }
}

export async function archiveAndResetManagedLocalDatabase(
  dataDirectory: string,
  options?: { reasonNote?: string; now?: () => Date },
): Promise<ArchiveAndResetManagedLocalDatabaseResult> {
  const canonical = await resolveSafeDataDirectory(dataDirectory);
  const release = await acquireExclusiveLauncherLock(canonical);
  const emptyDbDir = path.join(canonical, `.tmp-empty-db-${randomUUID()}`);
  try {
    const dbFiles = await listDatabaseRegularFiles(canonical);
    let archivePath: string | undefined;
    let archivedFiles: string[] = [];
    const now = (options?.now ?? (() => new Date()))();
    if (dbFiles.length > 0) {
      const snapshot = await createAtomicSnapshot({
        dataDirectory: canonical,
        kind: 'archived-reset',
        reason: 'manual-reset',
        note:
          options?.reasonNote ??
          'Explicit non-destructive database archive and reset',
        now,
      });
      await verifyBackupDirectoryIntegrity(snapshot.path);
      archivePath = snapshot.path;
      archivedFiles = snapshot.manifest.files.map(
        (entry) => entry.relativePath,
      );
    }

    await mkdir(emptyDbDir, { mode: OWNER_DIRECTORY });
    await chmod(emptyDbDir, OWNER_DIRECTORY);
    await replaceDatabaseDirectoryAtomically(canonical, emptyDbDir);

    const updatedMeta: ManagedLocalStorageMeta = {
      schemaVersion: 1,
      ...(archivePath
        ? {
            lastArchiveResetPath: archivePath,
            lastBackupPath: archivePath,
            lastBackupAt: now.toISOString(),
            lastBackupReason: 'manual-reset',
          }
        : {}),
    };
    await writeJsonAtomically(
      path.join(canonical, STORAGE_META_FILE),
      updatedMeta,
    );

    return {
      archivePath,
      archivedFiles,
      databaseReset: true,
    };
  } catch (error) {
    await rm(emptyDbDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    await release();
  }
}
