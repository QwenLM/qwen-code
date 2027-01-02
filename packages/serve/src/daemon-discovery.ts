/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isZombie } from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import {
  getGlobalQwenDirLite,
  isFullyQualifiedPath,
  resolveConfigPathLite,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

export const DAEMON_DISCOVERY_VERSION = 1;

const DISCOVERY_DIR_NAME = 'daemon';
const RECORD_PREFIX = 'daemon-';
const RECORD_SUFFIX = '.json';

export type DaemonDiscoveryAuth = 'none' | 'bearer';

export type DaemonDiscoveryManagedLocalApprovalMode = 'default' | 'auto-edit';

export type DaemonDiscoveryManagedLocalDatabaseEngine = 'h2' | 'mysql';

/**
 * Non-secret metadata marking a fused `qwen serve --managed` front door.
 * Must never carry tokens, signing keys, or runtime credentials.
 */
export interface DaemonDiscoveryManagedLocal {
  enabled: true;
  dataDirectory?: string;
  approvalMode?: DaemonDiscoveryManagedLocalApprovalMode;
  managedOnly?: boolean;
  team?: boolean;
  databaseEngine?: DaemonDiscoveryManagedLocalDatabaseEngine;
  databaseTarget?: string;
  databasePasswordProtected?: boolean;
}

export interface BuildDaemonDiscoveryManagedLocalInput {
  dataDirectory?: string;
  approvalMode?: DaemonDiscoveryManagedLocalApprovalMode;
  managedOnly?: boolean;
  team?: boolean;
  databaseEngine?: DaemonDiscoveryManagedLocalDatabaseEngine;
  databaseTarget?: string;
  databasePasswordProtected?: boolean;
}

/**
 * A machine-readable record of one live `qwen serve` listener. It is written
 * by the daemon and read by `qwen daemon`. It deliberately carries no bearer
 * token: a served workspace can expose files the daemon owns, so a record
 * inside one must never be a credential store.
 */
export interface DaemonDiscoveryRecord {
  v: typeof DAEMON_DISCOVERY_VERSION;
  pid: number;
  port: number;
  hostname: string;
  url: string;
  workspaces: string[];
  primaryWorkspace: string;
  startedAt: string;
  /**
   * When the current service image started, if this PID was replaced in place
   * via `execve` self-update. `startedAt` retains the original process start
   * time for OS process-identity verification across in-place restarts.
   */
  serviceStartedAt?: string;
  auth: DaemonDiscoveryAuth;
  tokenGenerated?: boolean;
  /**
   * The explicit startup workspaces, without the persisted registrations the
   * daemon restored at boot. `workspaces` merges both, so only this list can
   * be replayed as `--workspace` without pinning a restored registration.
   * Absent on records written before this field existed.
   */
  startupWorkspaces?: string[];
  /** Explicit Managed-only imports, never the gateway's internal root. */
  managedOnlyWorkspaces?: string[];
  /** Resolved configured Conversations root, retained across daemon restart. */
  conversationsDir?: string;
  /** Whether the Web Shell was enabled at startup. */
  web?: boolean;
  /** Whether `--require-auth` was set at startup. */
  requireAuth?: boolean;
  logPath?: string;
  auditLogPath?: string;
  /**
   * The writer's PID namespace (`pid:[4026531836]`). A reader outside it
   * cannot resolve `pid`, so the number must not be read as proof of life
   * or death, and must never be signalled. Absent on kernels without PID
   * namespaces and on v1 records written before this field existed.
   */
  pidNamespace?: string;
  /**
   * Present when this front door was launched by `qwen serve --managed`.
   * Kept optional on v1 records for backward compatibility with older readers.
   */
  managedLocal?: DaemonDiscoveryManagedLocal;
}

export interface DaemonDiscoveryEntry {
  record: DaemonDiscoveryRecord;
  path: string;
}

export interface DaemonDiscoveryReadResult {
  entries: DaemonDiscoveryEntry[];
  invalid: Array<{ path: string; reason: string }>;
}

/**
 * Resolve the directory that holds discovery records. `QWEN_RUNTIME_DIR`
 * wins over `QWEN_HOME`, matching `Storage.getRuntimeBaseDir()` for the
 * standalone CLI case; a daemon started with a different environment writes
 * to a different namespace by design.
 */
export function resolveDaemonDiscoveryDir(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string {
  const runtimeDir = env['QWEN_RUNTIME_DIR'];
  const base = runtimeDir
    ? resolveConfigPathLite(runtimeDir)
    : getGlobalQwenDirLite(env);
  return path.join(base, DISCOVERY_DIR_NAME);
}

export function daemonDiscoveryFilePath(
  port: number,
  dir: string = resolveDaemonDiscoveryDir(),
): string {
  return path.join(dir, `${RECORD_PREFIX}${port}${RECORD_SUFFIX}`);
}

export function daemonDiscoveryIdentity(record: DaemonDiscoveryRecord): string {
  return JSON.stringify([
    record.port,
    record.pid,
    record.serviceStartedAt ?? record.startedAt,
    record.pidNamespace,
  ]);
}

export function daemonTokenFilePath(
  port: number,
  pid: number,
  dir: string = resolveDaemonDiscoveryDir(),
): string {
  return path.join(dir, `${RECORD_PREFIX}${port}-${pid}.token`);
}

/**
 * Opt-in token persistence. The file is scoped to the daemon instance's pid,
 * sits beside the 0600 discovery record, and is never referenced by the
 * record or written to the daemon log.
 */
export function writeDaemonToken(
  port: number,
  pid: number,
  token: string,
  dir: string = resolveDaemonDiscoveryDir(),
): string {
  if (token.length === 0) {
    throw new TypeError('A daemon token cannot be empty.');
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = daemonTokenFilePath(port, pid, dir);
  fs.writeFileSync(target, `${token}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // Filesystems without POSIX modes cannot enforce this.
    }
  }
  return target;
}

export function readDaemonToken(
  port: number,
  pid: number,
  dir: string = resolveDaemonDiscoveryDir(),
): string | undefined {
  try {
    return fs.readFileSync(daemonTokenFilePath(port, pid, dir), 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function removeDaemonToken(
  port: number,
  pid: number,
  dir: string = resolveDaemonDiscoveryDir(),
): boolean {
  try {
    fs.unlinkSync(daemonTokenFilePath(port, pid, dir));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Remove token sidecars for the same port that belong to other instances.
 * A new daemon on a reused port must not inherit the previous instance's
 * plaintext credential.
 */
export function removeStaleDaemonTokens(
  port: number,
  keepPid: number,
  dir: string = resolveDaemonDiscoveryDir(),
): string[] {
  const prefix = `${RECORD_PREFIX}${port}-`;
  const suffix = '.token';
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
    const pid = Number(name.slice(prefix.length, -suffix.length));
    if (!Number.isInteger(pid) || pid === keepPid) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
      removed.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return removed;
}

/**
 * The URL a local client can dial. A wildcard bind (`0.0.0.0` / `[::]`) is
 * reachable, but not addressable as written; probe it through loopback the
 * same way `--open` rewrites its browser URL.
 */
export function daemonDiscoveryUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.hostname === '0.0.0.0' || parsed.hostname === '[::]') {
    parsed.hostname = '127.0.0.1';
  }
  return parsed.toString().replace(/\/$/, '');
}

function isValidAbsoluteDirPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !value.includes('\0') &&
    isFullyQualifiedPath(value)
  );
}

const ALLOWED_MANAGED_LOCAL_KEYS = new Set([
  'enabled',
  'dataDirectory',
  'approvalMode',
  'managedOnly',
  'team',
  'databaseEngine',
  'databaseTarget',
  'databasePasswordProtected',
]);

const SANITIZED_MYSQL_TARGET_PREFIXES = ['mysql://', 'mysql+srv://'] as const;

export function isValidManagedLocalDatabaseTarget(
  value: unknown,
): value is string {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return false;
    }
  }
  const prefix = SANITIZED_MYSQL_TARGET_PREFIXES.find((candidate) =>
    value.startsWith(candidate),
  );
  if (!prefix) {
    return false;
  }
  const rest = value.slice(prefix.length);
  if (rest.includes('?') || rest.includes('#')) {
    return false;
  }
  const slashIndex = rest.indexOf('/');
  if (slashIndex <= 0) {
    return false;
  }
  const authority = rest.slice(0, slashIndex);
  const catalog = rest.slice(slashIndex + 1);
  if (
    authority.includes('@') ||
    catalog.length === 0 ||
    catalog.includes('/')
  ) {
    return false;
  }
  return true;
}

export function buildDaemonDiscoveryManagedLocal(
  input: BuildDaemonDiscoveryManagedLocalInput,
): DaemonDiscoveryManagedLocal {
  const mysqlValid =
    input.databaseEngine === 'mysql' &&
    isValidManagedLocalDatabaseTarget(input.databaseTarget);
  return {
    enabled: true,
    ...(input.dataDirectory ? { dataDirectory: input.dataDirectory } : {}),
    ...(input.approvalMode !== undefined
      ? { approvalMode: input.approvalMode }
      : {}),
    ...(input.managedOnly === true ? { managedOnly: true } : {}),
    ...(input.team ? { team: true } : {}),
    ...(input.databaseEngine === 'h2'
      ? { databaseEngine: 'h2' as const }
      : mysqlValid
        ? {
            databaseEngine: 'mysql' as const,
            databaseTarget: input.databaseTarget!,
            ...(input.databasePasswordProtected === true
              ? { databasePasswordProtected: true }
              : {}),
          }
        : {}),
  };
}

function isValidManagedLocal(
  value: unknown,
): value is DaemonDiscoveryManagedLocal {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_MANAGED_LOCAL_KEYS.has(key)) return false;
  }
  if (obj['enabled'] !== true) return false;
  if (
    obj['dataDirectory'] !== undefined &&
    !isValidAbsoluteDirPath(obj['dataDirectory'])
  ) {
    return false;
  }
  if (
    obj['approvalMode'] !== undefined &&
    obj['approvalMode'] !== 'default' &&
    obj['approvalMode'] !== 'auto-edit'
  ) {
    return false;
  }
  if (
    obj['managedOnly'] !== undefined &&
    typeof obj['managedOnly'] !== 'boolean'
  ) {
    return false;
  }
  if (obj['team'] !== undefined && obj['team'] !== true) return false;
  const engine = obj['databaseEngine'];
  if (engine !== undefined && engine !== 'h2' && engine !== 'mysql') {
    return false;
  }
  const target = obj['databaseTarget'];
  if (engine === 'mysql') {
    if (!isValidManagedLocalDatabaseTarget(target)) {
      return false;
    }
  } else if (target !== undefined) {
    return false;
  }
  const passwordProtected = obj['databasePasswordProtected'];
  if (passwordProtected !== undefined) {
    if (typeof passwordProtected !== 'boolean') {
      return false;
    }
    if (engine !== 'mysql') {
      return false;
    }
  }
  return true;
}

export function isValidDaemonDiscoveryRecord(
  value: unknown,
): value is DaemonDiscoveryRecord {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    record['v'] === DAEMON_DISCOVERY_VERSION &&
    typeof record['pid'] === 'number' &&
    Number.isInteger(record['pid']) &&
    record['pid'] > 0 &&
    typeof record['port'] === 'number' &&
    Number.isInteger(record['port']) &&
    record['port'] > 0 &&
    record['port'] <= 65535 &&
    typeof record['hostname'] === 'string' &&
    typeof record['url'] === 'string' &&
    Array.isArray(record['workspaces']) &&
    record['workspaces'].every(
      (workspace) => typeof workspace === 'string' && workspace.length > 0,
    ) &&
    typeof record['primaryWorkspace'] === 'string' &&
    typeof record['startedAt'] === 'string' &&
    (record['serviceStartedAt'] === undefined ||
      (typeof record['serviceStartedAt'] === 'string' &&
        Number.isFinite(Date.parse(record['serviceStartedAt'])))) &&
    (record['auth'] === 'none' || record['auth'] === 'bearer') &&
    (record['tokenGenerated'] === undefined ||
      typeof record['tokenGenerated'] === 'boolean') &&
    (record['startupWorkspaces'] === undefined ||
      (Array.isArray(record['startupWorkspaces']) &&
        record['startupWorkspaces'].every(
          (workspace) => typeof workspace === 'string' && workspace.length > 0,
        ))) &&
    (record['managedOnlyWorkspaces'] === undefined ||
      (Array.isArray(record['managedOnlyWorkspaces']) &&
        record['managedOnlyWorkspaces'].every(isValidAbsoluteDirPath))) &&
    (record['conversationsDir'] === undefined ||
      isValidAbsoluteDirPath(record['conversationsDir'])) &&
    (record['web'] === undefined || typeof record['web'] === 'boolean') &&
    (record['requireAuth'] === undefined ||
      typeof record['requireAuth'] === 'boolean') &&
    (record['logPath'] === undefined ||
      typeof record['logPath'] === 'string') &&
    (record['auditLogPath'] === undefined ||
      typeof record['auditLogPath'] === 'string') &&
    (record['pidNamespace'] === undefined ||
      typeof record['pidNamespace'] === 'string') &&
    (record['managedLocal'] === undefined ||
      isValidManagedLocal(record['managedLocal']))
  );
}

/**
 * This process's PID namespace identity, or undefined where the kernel has
 * none. `pid` only names a process inside the namespace it was read in.
 */
export function currentPidNamespace(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    return fs.readlinkSync('/proc/self/ns/pid');
  } catch {
    return undefined;
  }
}

/** Require a known matching namespace before treating a missing PID as exit. */
export function daemonPidNamespaceMatches(
  recordNamespace: string | undefined,
  currentNamespace: string | undefined,
): boolean {
  return (
    recordNamespace === currentNamespace &&
    (process.platform !== 'linux' || currentNamespace !== undefined)
  );
}

/**
 * Atomically publish `record` at `daemon-<port>.json`. The directory is
 * private (0700) and the file is private (0600) on POSIX. Returns the path
 * written so the daemon can remove exactly this record on shutdown.
 */
export function writeDaemonDiscovery(
  record: DaemonDiscoveryRecord,
  dir: string = resolveDaemonDiscoveryDir(),
): string {
  if (!isValidDaemonDiscoveryRecord(record)) {
    throw new TypeError('Invalid daemon discovery record.');
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // An existing directory on a filesystem without POSIX modes is usable.
    }
  }
  const target = daemonDiscoveryFilePath(record.port, dir);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  try {
    fs.writeFileSync(temporary, payload, { mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // The original error is the useful one.
    }
    throw error;
  }
  return target;
}

/**
 * Atomically refresh the workspace lists in a live discovery record after a
 * runtime addition or removal. Removing a startup workspace also drops it from
 * `startupWorkspaces` so `qwen daemon restart` does not resurrect it; adding a
 * dynamic workspace updates only `workspaces`.
 */
export function updateDaemonDiscoveryWorkspaces(
  record: DaemonDiscoveryRecord,
  workspaces: readonly string[],
  options: {
    removedWorkspace?: string;
    removedStartupWorkspaces?: ReadonlySet<string>;
    dir?: string;
    onError?: (error: unknown) => void;
  } = {},
): DaemonDiscoveryRecord {
  const nextWorkspaces =
    workspaces.length > 0 ? [...workspaces] : [record.primaryWorkspace];
  // Intersect with the freshly computed membership on every sync, not just on a
  // removal: a previous removal's write may have failed, so its path must not
  // survive in `startupWorkspaces` (or return when the path is re-added
  // dynamically). `removedStartupWorkspaces` carries the tracker's ledger of
  // paths removed during this daemon's lifetime.
  const nextStartupWorkspaces = record.startupWorkspaces?.filter(
    (cwd) =>
      cwd !== options.removedWorkspace &&
      !options.removedStartupWorkspaces?.has(cwd) &&
      nextWorkspaces.includes(cwd),
  );
  const nextRecord: DaemonDiscoveryRecord = {
    ...record,
    workspaces: nextWorkspaces,
    ...(nextStartupWorkspaces !== undefined
      ? {
          startupWorkspaces:
            nextStartupWorkspaces.length > 0
              ? nextStartupWorkspaces
              : [record.primaryWorkspace],
        }
      : {}),
  };
  try {
    writeDaemonDiscovery(nextRecord, options.dir);
    return nextRecord;
  } catch {
    // One retry: a removal is usually the last mutation before a restart, so a
    // transient write failure must not leave the removed path in the replay set.
    try {
      writeDaemonDiscovery(nextRecord, options.dir);
      return nextRecord;
    } catch (retryError) {
      if (options.onError) {
        options.onError(retryError);
        return record;
      }
      throw retryError;
    }
  }
}

/**
 * Workspace paths to record for a live daemon. Reads registry membership via
 * `listEntries()` (registered, including draining) rather than `list()` (active
 * only): a sync triggered while another workspace drains must not drop that
 * workspace, because its removal can still roll back before the commit point.
 */
export function discoveryWorkspaceCwds(
  registry: Pick<WorkspaceRegistry, 'listEntries'>,
  exclude?: string,
): string[] {
  return registry
    .listEntries()
    .map((entry) => entry.workspaceCwd)
    .filter((cwd) => cwd !== exclude);
}

/**
 * Startup workspace paths currently registered with a live daemon (primary
 * first, excluding removed, internal, and dynamically-added workspaces).
 * Mirrors `startupWorkspaces` in `daemon-<port>.json` so an in-place update
 * restart neither resurrects removed `--workspace` entries nor promotes
 * forgettable dynamic registrations to startup workspaces.
 */
export function startupWorkspaceCwds(
  registry: Pick<WorkspaceRegistry, 'listEntries'>,
): string[] {
  const entries = registry
    .listEntries()
    .filter(
      (entry) =>
        (entry.primary || entry.startup === true) &&
        !entry.internal &&
        entry.state !== 'removed',
    );
  const primary = entries.find((entry) => entry.primary);
  const secondaries = entries.filter((entry) => !entry.primary);
  return [
    ...(primary ? [primary.workspaceCwd] : []),
    ...secondaries.map((entry) => entry.workspaceCwd),
  ];
}

export interface DaemonDiscoveryTracker {
  publish(record: DaemonDiscoveryRecord): string;
  /** Returns false when the record could not be written after one retry. */
  syncWorkspaces(
    workspaces: readonly string[],
    removedWorkspace?: string,
  ): boolean;
  remove(options?: { preserveToken?: boolean }): void;
}

export function createDaemonDiscoveryTracker(options: {
  getPort: () => number;
  onSyncError?: (error: unknown) => void;
  dir?: string;
}): DaemonDiscoveryTracker {
  let recordPath: string | undefined;
  let published: DaemonDiscoveryRecord | undefined;
  const removedStartupPaths = new Set<string>();
  return {
    publish(record) {
      recordPath = writeDaemonDiscovery(record, options.dir);
      published = record;
      return recordPath;
    },
    syncWorkspaces(workspaces, removedWorkspace) {
      // No record published (hosted-harness, or already shut down): nothing to
      // write, and nothing to warn about.
      if (!recordPath || !published) return true;
      if (removedWorkspace !== undefined) {
        removedStartupPaths.add(removedWorkspace);
      }
      const next = updateDaemonDiscoveryWorkspaces(published, workspaces, {
        removedWorkspace,
        removedStartupWorkspaces: removedStartupPaths,
        dir: options.dir,
        onError: options.onSyncError,
      });
      const written = next !== published;
      published = next;
      return written;
    },
    remove(removeOptions) {
      if (!recordPath || !published) return;
      const record = published;
      recordPath = undefined;
      published = undefined;
      try {
        const port = options.getPort();
        const removed = removeDaemonDiscovery(port, {
          dir: options.dir,
          expectedRecord: record,
        });
        if (removed && !removeOptions?.preserveToken) {
          removeDaemonToken(port, record.pid, options.dir);
        }
      } catch {
        // Best-effort: a stale record is pruned by `qwen daemon status`.
      }
    },
  };
}

function readDiscoveryRecord(filePath: string): DaemonDiscoveryRecord {
  if (!fs.lstatSync(filePath).isFile()) throw new Error('not a regular file');
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!isValidDaemonDiscoveryRecord(parsed)) throw new Error('invalid record');
  return parsed;
}

export function readDaemonDiscovery(
  port: number,
  dir: string = resolveDaemonDiscoveryDir(),
): DaemonDiscoveryEntry | undefined {
  const filePath = daemonDiscoveryFilePath(port, dir);
  try {
    const record = readDiscoveryRecord(filePath);
    if (record.port === port) return { record, path: filePath };
  } catch {
    // A previous record is only useful when it can be read and validated.
  }
  return undefined;
}

export function readDaemonDiscoveries(
  dir: string = resolveDaemonDiscoveryDir(),
): DaemonDiscoveryReadResult {
  const entries: DaemonDiscoveryEntry[] = [];
  const invalid: Array<{ path: string; reason: string }> = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { entries, invalid };
    }
    throw error;
  }

  for (const name of names.sort()) {
    if (!name.startsWith(RECORD_PREFIX) || !name.endsWith(RECORD_SUFFIX)) {
      continue;
    }
    const filePath = path.join(dir, name);
    try {
      entries.push({ record: readDiscoveryRecord(filePath), path: filePath });
    } catch (error) {
      invalid.push({
        path: filePath,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  entries.sort((a, b) => a.record.port - b.record.port);
  return { entries, invalid };
}

/**
 * Remove the record for `port`. An expected record also distinguishes
 * replacement service images and PID namespaces that reuse the same PID.
 */
export function removeDaemonDiscovery(
  port: number,
  options: {
    dir?: string;
    expectedPid?: number;
    expectedRecord?: DaemonDiscoveryRecord;
  } = {},
): boolean {
  const dir = options.dir ?? resolveDaemonDiscoveryDir();
  const target = daemonDiscoveryFilePath(port, dir);
  const { expectedPid, expectedRecord } = options;
  if (expectedPid !== undefined || expectedRecord !== undefined) {
    try {
      const before = fs.lstatSync(target);
      if (!before.isFile()) return false;
      const parsed: unknown = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (
        !isValidDaemonDiscoveryRecord(parsed) ||
        (expectedPid !== undefined && parsed.pid !== expectedPid) ||
        (expectedRecord !== undefined &&
          daemonDiscoveryIdentity(parsed) !==
            daemonDiscoveryIdentity(expectedRecord))
      ) {
        return false;
      }
      const after = fs.lstatSync(target);
      if (before.dev !== after.dev || before.ino !== after.ino) return false;
    } catch {
      return false;
    }
  }
  try {
    fs.unlinkSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Treat an unconfirmed exit as alive for daemon cleanup. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // A permission or probe failure does not establish that the daemon exited.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
  return !isZombie(pid);
}
