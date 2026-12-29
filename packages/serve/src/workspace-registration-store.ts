/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import { MAX_WORKSPACE_PATH_LENGTH } from '@qwen-code/acp-bridge/workspacePaths';
import { sanitizeCwd } from '@qwen-code/qwen-code-core/utils/paths.js';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import {
  MAX_REGISTERED_WORKSPACES,
  MAX_CONFIGURED_REGISTERED_WORKSPACES,
  resolveMaxRegisteredWorkspaces,
} from './workspace-inputs.js';

const SCHEMA_VERSION = 1;
const MAX_SECONDARY_WORKSPACES = MAX_CONFIGURED_REGISTERED_WORKSPACES - 1;
const MAX_STORE_BYTES = 8 * 1024 * 1024;
export const MAX_SNAPSHOT_CONSUMER_DIRECTORIES = 256;
export const MAX_WORKSPACE_DISPLAY_NAME_LENGTH = 256;
const LOCK_OPTIONS: lockfile.LockOptions = {
  realpath: false,
  stale: 10_000,
  update: 2_000,
  retries: {
    retries: 120,
    minTimeout: 10,
    maxTimeout: 100,
    factor: 1.2,
    randomize: true,
  },
};

export interface SnapshotConsumerDirectory {
  repoCommonDir: string;
  activeDir: string;
  archivedDir: string;
}

export interface SnapshotConsumerHistory {
  complete: boolean;
  directories: SnapshotConsumerDirectory[];
}

export interface WorkspaceRegistrationSnapshot {
  schemaVersion: 1;
  primaryWorkspace: string;
  workspaces: string[];
  historyBindings?: Record<string, string>;
  displayNames?: Record<string, string>;
  workspaceOrder?: string[];
  snapshotConsumerHistory?: SnapshotConsumerHistory;
}

export class WorkspaceDisplayNameValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceDisplayNameValidationError';
  }
}

function containsDisplayNameControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

export function normalizeWorkspaceDisplayName(
  value: unknown,
): string | undefined {
  if (typeof value !== 'string') {
    throw new WorkspaceDisplayNameValidationError(
      'Workspace display name must be a string',
    );
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_WORKSPACE_DISPLAY_NAME_LENGTH) {
    throw new WorkspaceDisplayNameValidationError(
      `Workspace display name exceeds ${MAX_WORKSPACE_DISPLAY_NAME_LENGTH} characters`,
    );
  }
  if (containsDisplayNameControlCharacter(trimmed)) {
    throw new WorkspaceDisplayNameValidationError(
      'Workspace display name contains control characters',
    );
  }
  return trimmed.length === 0 ? undefined : trimmed;
}

export class WorkspaceRegistrationStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceRegistrationStoreError';
  }
}

export class WorkspaceRegistrationStoreLimitError extends WorkspaceRegistrationStoreError {}

export class WorkspaceRegistrationStoreTooLargeError extends WorkspaceRegistrationStoreError {}

export class WorkspaceRegistrationStoreCommittedError extends WorkspaceRegistrationStoreError {}

export class WorkspaceOrderValidationError extends WorkspaceRegistrationStoreError {}

export function normalizeWorkspaceOrder(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_CONFIGURED_REGISTERED_WORKSPACES
  ) {
    throw new WorkspaceOrderValidationError(
      'Workspace order must be an array of at most 256 paths',
    );
  }
  const seen = new Set<string>();
  return Array.from(value, (entry, index) => {
    let cwd: string;
    try {
      cwd = validateWorkspacePath(entry, `workspaceOrder[${index}]`);
    } catch (err) {
      throw new WorkspaceOrderValidationError((err as Error).message);
    }
    const key = normalizedScopePath(cwd);
    if (seen.has(key)) {
      throw new WorkspaceOrderValidationError(
        'Workspace order contains duplicate paths',
      );
    }
    seen.add(key);
    return cwd;
  });
}

function normalizedScopePath(primaryWorkspace: string): string {
  return os.platform() === 'win32'
    ? primaryWorkspace.toLowerCase()
    : primaryWorkspace;
}

export function workspaceRegistrationScopeHash(
  primaryWorkspace: string,
): string {
  return createHash('sha256')
    .update(normalizedScopePath(primaryWorkspace))
    .digest('hex');
}

export function workspaceRegistrationId(workspace: string): string {
  return createHash('sha256').update(workspace).digest('hex').slice(0, 16);
}

export function historyBinding(
  cwd: string,
  runtimeBaseDir: string,
): string | undefined {
  try {
    const root = realpathSync.native(runtimeBaseDir);
    const stat = statSync(root, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) return undefined;
    return createHash('sha256')
      .update(JSON.stringify([cwd, root, String(stat.dev), String(stat.ino)]))
      .digest('hex');
  } catch {
    // An unprovable root does not prevent normal execution registration.
    return undefined;
  }
}

export function getWorkspaceRegistrationStorePath(
  primaryWorkspace: string,
  qwenHome = getGlobalQwenDirLite(),
): string {
  return path.join(
    qwenHome,
    'daemon',
    'workspaces',
    `${workspaceRegistrationScopeHash(primaryWorkspace)}.json`,
  );
}

function bindRegisteredHistory(
  snapshot: WorkspaceRegistrationSnapshot,
  cwd: string,
  runtimeBaseDir: string,
): boolean {
  const id = workspaceRegistrationId(cwd);
  if (
    snapshot.historyBindings?.[id] !== undefined ||
    !snapshot.workspaces.includes(cwd) ||
    snapshot.workspaces.some(
      (other) =>
        other !== cwd &&
        (workspaceRegistrationId(other) === id ||
          sanitizeCwd(other) === sanitizeCwd(cwd)),
    )
  )
    return false;
  try {
    if (realpathSync.native(cwd) !== cwd || !statSync(cwd).isDirectory())
      return false;
  } catch {
    return false;
  }
  const binding = historyBinding(cwd, runtimeBaseDir);
  if (!binding) return false;
  snapshot.historyBindings ??= {};
  snapshot.historyBindings[id] = binding;
  return true;
}

function emptySnapshot(
  primaryWorkspace: string,
): WorkspaceRegistrationSnapshot {
  return {
    schemaVersion: SCHEMA_VERSION,
    primaryWorkspace,
    workspaces: [],
  };
}

function validateWorkspacePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new WorkspaceRegistrationStoreError(
      `${label} must be an absolute path`,
    );
  }
  if (value.includes('\0') || value.length > MAX_WORKSPACE_PATH_LENGTH) {
    throw new WorkspaceRegistrationStoreError(`${label} is invalid`);
  }
  return value;
}

function validateStoredDisplayName(value: unknown, label: string): string {
  let displayName: string | undefined;
  try {
    displayName = normalizeWorkspaceDisplayName(value);
  } catch (err) {
    throw new WorkspaceRegistrationStoreError(
      `${label} is invalid: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (displayName === undefined) {
    throw new WorkspaceRegistrationStoreError(`${label} must not be empty`);
  }
  return displayName;
}

function setSnapshotDisplayName(
  snapshot: WorkspaceRegistrationSnapshot,
  registrationId: string,
  displayName: string | undefined,
): boolean {
  if (displayName === undefined) {
    if (
      !snapshot.displayNames ||
      !Object.hasOwn(snapshot.displayNames, registrationId)
    ) {
      return false;
    }
    delete snapshot.displayNames[registrationId];
    if (Object.keys(snapshot.displayNames).length === 0) {
      delete snapshot.displayNames;
    }
    return true;
  }
  if (snapshot.displayNames?.[registrationId] === displayName) return false;
  snapshot.displayNames ??= {};
  snapshot.displayNames[registrationId] = displayName;
  return true;
}

function validateSnapshotConsumerDirectory(
  repoCommonDir: unknown,
  activeDir: unknown,
  archivedDir: unknown,
  label: string,
): SnapshotConsumerDirectory {
  const validatedRepoCommonDir = validateWorkspacePath(
    repoCommonDir,
    `${label}.repoCommonDir`,
  );
  const validatedActiveDir = validateWorkspacePath(
    activeDir,
    `${label}.activeDir`,
  );
  const validatedArchivedDir = validateWorkspacePath(
    archivedDir,
    `${label}.archivedDir`,
  );
  if (
    path.dirname(validatedArchivedDir) !== validatedActiveDir ||
    path.basename(validatedArchivedDir) !== 'archive'
  ) {
    throw new WorkspaceRegistrationStoreError(
      'Workspace snapshot consumer directories must be an active/archive pair',
    );
  }
  return {
    repoCommonDir: validatedRepoCommonDir,
    activeDir: validatedActiveDir,
    archivedDir: validatedArchivedDir,
  };
}

function parseSnapshotConsumerHistory(value: unknown): SnapshotConsumerHistory {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkspaceRegistrationStoreError(
      'Workspace snapshot consumer history must be an object',
    );
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record['complete'] !== 'boolean' ||
    !Array.isArray(record['directories'])
  ) {
    throw new WorkspaceRegistrationStoreError(
      'Workspace snapshot consumer history has invalid fields',
    );
  }
  if (record['directories'].length > MAX_SNAPSHOT_CONSUMER_DIRECTORIES) {
    throw new WorkspaceRegistrationStoreError(
      `Workspace snapshot consumer history exceeds ${MAX_SNAPSHOT_CONSUMER_DIRECTORIES} directories`,
    );
  }
  const directories = record['directories'].map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new WorkspaceRegistrationStoreError(
        `Workspace snapshot consumer directory ${index} is invalid`,
      );
    }
    const directory = entry as Record<string, unknown>;
    return validateSnapshotConsumerDirectory(
      directory['repoCommonDir'],
      directory['activeDir'],
      directory['archivedDir'],
      `snapshotConsumerHistory.directories[${index}]`,
    );
  });
  return {
    complete: record['complete'],
    directories,
  };
}

function activeDirMatchesWorkspace(
  activeDir: string,
  workspaceCwd: string,
): boolean {
  const suffix = path.join('projects', sanitizeCwd(workspaceCwd), 'chats');
  return activeDir === suffix || activeDir.endsWith(`${path.sep}${suffix}`);
}

function parseSnapshot(
  raw: string,
  primaryWorkspace: string,
): WorkspaceRegistrationSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new WorkspaceRegistrationStoreError(
      'Workspace registration store contains malformed JSON',
    );
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkspaceRegistrationStoreError(
      'Workspace registration store root must be an object',
    );
  }
  const record = value as Record<string, unknown>;
  if (record['schemaVersion'] !== SCHEMA_VERSION) {
    throw new WorkspaceRegistrationStoreError(
      `Unsupported workspace registration schema ${String(record['schemaVersion'])}`,
    );
  }
  const storedPrimary = validateWorkspacePath(
    record['primaryWorkspace'],
    'primaryWorkspace',
  );
  if (
    normalizedScopePath(storedPrimary) !== normalizedScopePath(primaryWorkspace)
  ) {
    throw new WorkspaceRegistrationStoreError(
      'Workspace registration store primary does not match this daemon',
    );
  }
  if (!Array.isArray(record['workspaces'])) {
    throw new WorkspaceRegistrationStoreError(
      'Workspace registration store workspaces must be an array',
    );
  }
  if (record['workspaces'].length > MAX_SECONDARY_WORKSPACES) {
    throw new WorkspaceRegistrationStoreError(
      `Workspace registration store exceeds ${MAX_SECONDARY_WORKSPACES} entries`,
    );
  }
  const seen = new Set<string>();
  const workspaces = record['workspaces'].map((entry, index) => {
    const workspace = validateWorkspacePath(entry, `workspaces[${index}]`);
    const normalizedWorkspace = normalizedScopePath(workspace);
    if (normalizedWorkspace === normalizedScopePath(primaryWorkspace)) {
      throw new WorkspaceRegistrationStoreError(
        'Primary workspace cannot be stored as a secondary registration',
      );
    }
    if (seen.has(normalizedWorkspace)) {
      throw new WorkspaceRegistrationStoreError(
        'Workspace registration store contains duplicate paths',
      );
    }
    seen.add(normalizedWorkspace);
    return workspace;
  });
  const bindings = record['historyBindings'];
  const historyBindings: Record<string, string> = {};
  if (bindings && typeof bindings === 'object' && !Array.isArray(bindings)) {
    for (const id of workspaces.map(workspaceRegistrationId)) {
      const value = (bindings as Record<string, unknown>)[id];
      if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) {
        historyBindings[id] = value;
      }
    }
  }
  const rawDisplayNames = record['displayNames'];
  let displayNames: Record<string, string> | undefined;
  if (rawDisplayNames !== undefined) {
    if (
      typeof rawDisplayNames !== 'object' ||
      rawDisplayNames === null ||
      Array.isArray(rawDisplayNames)
    ) {
      throw new WorkspaceRegistrationStoreError(
        'Workspace registration store displayNames must be an object',
      );
    }
    const registrationIds = new Set(workspaces.map(workspaceRegistrationId));
    for (const [registrationId, value] of Object.entries(rawDisplayNames)) {
      if (!registrationIds.has(registrationId)) {
        throw new WorkspaceRegistrationStoreError(
          `Workspace registration store displayNames contains unknown registration id ${JSON.stringify(registrationId)}`,
        );
      }
      displayNames ??= {};
      displayNames[registrationId] = validateStoredDisplayName(
        value,
        `displayNames[${JSON.stringify(registrationId)}]`,
      );
    }
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    primaryWorkspace,
    workspaces,
    ...(Object.keys(historyBindings).length ? { historyBindings } : {}),
    ...(displayNames ? { displayNames } : {}),
    ...(record['workspaceOrder'] !== undefined
      ? { workspaceOrder: normalizeWorkspaceOrder(record['workspaceOrder']) }
      : {}),
    ...(record['snapshotConsumerHistory'] !== undefined
      ? {
          snapshotConsumerHistory: parseSnapshotConsumerHistory(
            record['snapshotConsumerHistory'],
          ),
        }
      : {}),
  };
}

const updateChains = new Map<string, Promise<unknown>>();

async function withInProcessLock<T>(
  filePath: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = updateChains.get(filePath) ?? Promise.resolve();
  const next = previous.then(work, work);
  const settled = next
    .catch(() => undefined)
    .finally(() => {
      if (updateChains.get(filePath) === settled) updateChains.delete(filePath);
    });
  updateChains.set(filePath, settled);
  return next;
}

interface AcquiredFileLock {
  assertOwned(): void;
  release(): Promise<void>;
}

function compromisedLockError(): WorkspaceRegistrationStoreError {
  return new WorkspaceRegistrationStoreError(
    'Workspace registration store lock was compromised',
  );
}

async function acquireFileLock(filePath: string): Promise<AcquiredFileLock> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  let compromised = false;
  const release = await lockfile.lock(filePath, {
    ...LOCK_OPTIONS,
    onCompromised: () => {
      compromised = true;
    },
  });
  return {
    assertOwned: () => {
      if (compromised) throw compromisedLockError();
    },
    release: async () => {
      try {
        await release();
      } catch (err) {
        if (!compromised) throw err;
      }
      if (compromised) throw compromisedLockError();
    },
  };
}

export class WorkspaceRegistrationStore {
  readonly filePath: string;

  constructor(
    readonly primaryWorkspace: string,
    qwenHome?: string,
  ) {
    validateWorkspacePath(primaryWorkspace, 'primaryWorkspace');
    this.filePath = getWorkspaceRegistrationStorePath(
      primaryWorkspace,
      qwenHome,
    );
  }

  private async writeSnapshotConsumerHistoryMarker(
    atomicWriteFile: typeof import('@qwen-code/qwen-code-core/atomicFileWrite').atomicWriteFile,
    state: 'pending' | 'legacy' | 'recorded',
  ): Promise<void> {
    await atomicWriteFile(
      `${this.filePath}.consumer-history-initialized`,
      `${JSON.stringify({ schemaVersion: 1, state })}\n`,
      { mode: 0o600, forceMode: true, noFollow: true },
    );
  }

  private async reserveFirstSnapshotConsumerHistory(
    atomicWriteFile: typeof import('@qwen-code/qwen-code-core/atomicFileWrite').atomicWriteFile,
    freshStore: boolean,
    legacyHistory: boolean,
  ): Promise<boolean> {
    const markerPath = `${this.filePath}.consumer-history-initialized`;
    try {
      const entry = await fs.lstat(markerPath);
      if (entry.isSymbolicLink() || !entry.isFile()) {
        throw new WorkspaceRegistrationStoreError(
          'Consumer history initialization marker must be a regular file',
        );
      }
      let markerState: unknown;
      try {
        const value: unknown = JSON.parse(
          await fs.readFile(markerPath, 'utf8'),
        );
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value) &&
          (value as Record<string, unknown>)['schemaVersion'] === 1
        ) {
          markerState = (value as Record<string, unknown>)['state'];
        }
      } catch {
        // Unknown marker state never authorizes first-history initialization.
      }
      if ((freshStore || legacyHistory) && markerState === 'pending') {
        await this.writeSnapshotConsumerHistoryMarker(
          atomicWriteFile,
          'legacy',
        );
      }
      return !freshStore && !legacyHistory && markerState === 'pending';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (freshStore && !legacyHistory) {
      // Fresh provenance is provisional until a mutation writes the store.
      return true;
    }
    await this.writeSnapshotConsumerHistoryMarker(atomicWriteFile, 'legacy');
    return false;
  }

  /** Returns an unlocked point-in-time snapshot; mutations re-read under lock. */
  async read(): Promise<WorkspaceRegistrationSnapshot> {
    try {
      const entry = await fs.lstat(this.filePath);
      if (entry.isSymbolicLink() || !entry.isFile()) {
        throw new WorkspaceRegistrationStoreError(
          'Workspace registration store must be a regular file',
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptySnapshot(this.primaryWorkspace);
      }
      throw err;
    }
    let file: Awaited<ReturnType<typeof fs.open>>;
    try {
      // Where O_NOFOLLOW does not exist (Windows) the helper compensates
      // with an lstat/open/fstat identity check instead of collapsing to a
      // plain open that follows symlinks (#8227).
      file = await openNoFollow(this.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptySnapshot(this.primaryWorkspace);
      }
      if (isUnverifiableIdentityError(err)) {
        // inode-0 volume: the store could not be proven identical to the
        // file the pre-open check saw. Fail closed, but do not claim it
        // "must be a regular file" — the lstat gate above already proved
        // it is one (#8227 follow-up).
        throw new WorkspaceRegistrationStoreError(
          'Workspace registration store identity could not be verified',
        );
      }
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new WorkspaceRegistrationStoreError(
          'Workspace registration store must be a regular file',
        );
      }
      throw err;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile()) {
        throw new WorkspaceRegistrationStoreError(
          'Workspace registration store must be a regular file',
        );
      }
      if (stat.size > MAX_STORE_BYTES) {
        throw new WorkspaceRegistrationStoreTooLargeError(
          `Workspace registration store exceeds ${MAX_STORE_BYTES} bytes`,
        );
      }
      let buffer = Buffer.alloc(
        Math.max(1, Math.min(stat.size + 1, MAX_STORE_BYTES + 1)),
      );
      let totalBytesRead = 0;
      for (;;) {
        if (totalBytesRead === buffer.length) {
          if (totalBytesRead > MAX_STORE_BYTES) break;
          const grown = Buffer.alloc(
            Math.min(
              MAX_STORE_BYTES + 1,
              Math.max(buffer.length * 2, totalBytesRead + 1),
            ),
          );
          buffer.copy(grown, 0, 0, totalBytesRead);
          buffer = grown;
        }
        const { bytesRead } = await file.read(
          buffer,
          totalBytesRead,
          buffer.length - totalBytesRead,
          totalBytesRead,
        );
        if (bytesRead === 0) break;
        totalBytesRead += bytesRead;
      }
      if (totalBytesRead > MAX_STORE_BYTES) {
        throw new WorkspaceRegistrationStoreTooLargeError(
          `Workspace registration store exceeds ${MAX_STORE_BYTES} bytes`,
        );
      }
      return parseSnapshot(
        buffer.toString('utf8', 0, totalBytesRead),
        this.primaryWorkspace,
      );
    } finally {
      await file.close();
    }
  }

  async add(
    workspace: string,
    displayName?: string,
    maxRegisteredWorkspaces = MAX_REGISTERED_WORKSPACES,
    assertReady?: () => void,
    sessionRuntimeBaseDir?: string,
  ): Promise<boolean> {
    const maxSecondaries =
      resolveMaxRegisteredWorkspaces(maxRegisteredWorkspaces, {}) - 1;
    validateWorkspacePath(workspace, 'workspace');
    const normalizedDisplayName =
      displayName === undefined
        ? undefined
        : normalizeWorkspaceDisplayName(displayName);
    if (
      normalizedScopePath(workspace) ===
      normalizedScopePath(this.primaryWorkspace)
    ) {
      throw new WorkspaceRegistrationStoreError(
        'Primary workspace cannot be stored as a secondary registration',
      );
    }
    let added = false;
    await this.update((snapshot) => {
      const normalizedWorkspace = normalizedScopePath(workspace);
      if (
        snapshot.workspaces.some(
          (stored) => normalizedScopePath(stored) === normalizedWorkspace,
        )
      ) {
        if (!sessionRuntimeBaseDir) return false;
        assertReady?.();
        return bindRegisteredHistory(
          snapshot,
          workspace,
          sessionRuntimeBaseDir,
        );
      }
      if (snapshot.workspaces.length >= maxSecondaries) {
        throw new WorkspaceRegistrationStoreLimitError(
          `Workspace registration store limit of ${maxSecondaries} reached`,
        );
      }
      assertReady?.();
      snapshot.workspaces.push(workspace);
      added = true;
      if (sessionRuntimeBaseDir)
        bindRegisteredHistory(snapshot, workspace, sessionRuntimeBaseDir);
      if (normalizedDisplayName !== undefined) {
        snapshot.displayNames ??= {};
        snapshot.displayNames[workspaceRegistrationId(workspace)] =
          normalizedDisplayName;
      }
      return true;
    });
    return added;
  }

  async backfillHistoryBinding(
    cwd: string,
    root: string,
    stillActive: () => boolean,
  ): Promise<void> {
    await this.update(
      (snapshot) => stillActive() && bindRegisteredHistory(snapshot, cwd, root),
    );
  }

  async removeById(id: string): Promise<boolean> {
    return (await this.removeByIds([id])) > 0;
  }

  async readSnapshotConsumerHistory(): Promise<SnapshotConsumerHistory> {
    try {
      await fs.lstat(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { complete: false, directories: [] };
      }
      throw error;
    }
    return (
      (await this.read()).snapshotConsumerHistory ?? {
        complete: false,
        directories: [],
      }
    );
  }

  async recordSnapshotConsumerDirectories(
    repoCommonDir: string,
    directories: readonly [activeDir: string, archivedDir: string],
  ): Promise<void> {
    const directory = validateSnapshotConsumerDirectory(
      repoCommonDir,
      directories[0],
      directories[1],
      'snapshotConsumerDirectories',
    );
    await this.update((snapshot, { initializeConsumerHistory }) => {
      const previous = snapshot.snapshotConsumerHistory;
      const existing = previous?.directories ?? [];
      const nextKey = JSON.stringify([
        directory.repoCommonDir,
        directory.activeDir,
        directory.archivedDir,
      ]);
      const known = new Set(
        existing.map((entry) =>
          JSON.stringify([
            entry.repoCommonDir,
            entry.activeDir,
            entry.archivedDir,
          ]),
        ),
      );
      if (known.has(nextKey)) return false;
      let directories = [...existing, directory];
      let complete = previous?.complete || initializeConsumerHistory;
      if (directories.length > MAX_SNAPSHOT_CONSUMER_DIRECTORIES) {
        const registered = [snapshot.primaryWorkspace, ...snapshot.workspaces];
        const retained = directories.filter(
          (entry) =>
            entry === directory ||
            registered.some((cwd) =>
              activeDirMatchesWorkspace(entry.activeDir, cwd),
            ),
        );
        directories = retained.slice(
          Math.max(0, retained.length - MAX_SNAPSHOT_CONSUMER_DIRECTORIES),
        );
        complete = false;
      }
      snapshot.snapshotConsumerHistory = { complete, directories };
      return true;
    });
  }

  async recordSnapshotConsumerHistoryUnavailable(): Promise<void> {
    await this.update((snapshot, { freshStore }) => {
      // A failed first registration has not created legacy consumer history.
      // Leave the first-success initialization marker available for a retry.
      if (freshStore) return false;
      if (snapshot.snapshotConsumerHistory?.complete === false) return false;
      snapshot.snapshotConsumerHistory = {
        complete: false,
        directories: snapshot.snapshotConsumerHistory?.directories ?? [],
      };
      return true;
    }, true);
  }

  async setDisplayNameByIds(
    ids: readonly string[],
    displayName?: string,
  ): Promise<number> {
    const normalizedDisplayName =
      displayName === undefined
        ? undefined
        : normalizeWorkspaceDisplayName(displayName);
    const requested = new Set(ids);
    if (requested.size === 0) return 0;
    let matched = 0;
    await this.update((snapshot) => {
      let changed = false;
      for (const workspace of snapshot.workspaces) {
        const registrationId = workspaceRegistrationId(workspace);
        if (!requested.has(registrationId)) continue;
        matched++;
        changed =
          setSnapshotDisplayName(
            snapshot,
            registrationId,
            normalizedDisplayName,
          ) || changed;
      }
      return changed;
    });
    return matched;
  }

  async removeByIds(ids: readonly string[]): Promise<number> {
    const requested = new Set(ids);
    if (requested.size === 0) return 0;
    let removed = 0;
    await this.update((snapshot) => {
      const removedIds = new Set<string>();
      const retained = snapshot.workspaces.filter((workspace) => {
        const registrationId = workspaceRegistrationId(workspace);
        if (!requested.has(registrationId)) return true;
        removed++;
        removedIds.add(registrationId);
        return false;
      });
      if (removed === 0) return false;
      snapshot.workspaces.splice(0, snapshot.workspaces.length, ...retained);
      for (const registrationId of removedIds) {
        delete snapshot.historyBindings?.[registrationId];
        setSnapshotDisplayName(snapshot, registrationId, undefined);
      }
      return true;
    });
    return removed;
  }

  async setWorkspaceOrder(cwds: readonly string[]): Promise<void> {
    const order = normalizeWorkspaceOrder(cwds);
    await this.update((snapshot) => {
      if (JSON.stringify(snapshot.workspaceOrder) === JSON.stringify(order))
        return false;
      snapshot.workspaceOrder = order;
      return true;
    });
  }

  private async update(
    mutate: (
      snapshot: WorkspaceRegistrationSnapshot,
      context: { freshStore: boolean; initializeConsumerHistory: boolean },
    ) => boolean,
    retireConsumerHistoryPending = false,
  ): Promise<boolean> {
    const { atomicWriteFile } = await import(
      '@qwen-code/qwen-code-core/atomicFileWrite'
    );
    return withInProcessLock(this.filePath, async () => {
      const lock = await acquireFileLock(this.filePath);
      let committed = false;
      let changed = false;
      let workError: unknown;
      try {
        let freshStore = false;
        try {
          await fs.lstat(this.filePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          freshStore = true;
        }
        const snapshot = await this.read();
        if (freshStore && snapshot.snapshotConsumerHistory === undefined) {
          snapshot.snapshotConsumerHistory = {
            complete: false,
            directories: [],
          };
        }
        const initializeConsumerHistory =
          !(freshStore && retireConsumerHistoryPending) &&
          (await this.reserveFirstSnapshotConsumerHistory(
            atomicWriteFile,
            freshStore,
            retireConsumerHistoryPending ||
              (!freshStore && snapshot.snapshotConsumerHistory === undefined),
          ));
        lock.assertOwned();
        changed = mutate(snapshot, { freshStore, initializeConsumerHistory });
        if (changed) {
          const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
          if (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_BYTES) {
            throw new WorkspaceRegistrationStoreTooLargeError(
              `Workspace registration store exceeds ${MAX_STORE_BYTES} bytes`,
            );
          }
          lock.assertOwned();
          await atomicWriteFile(this.filePath, serialized, {
            mode: 0o600,
            forceMode: true,
            noFollow: true,
          });
          committed = true;
          if (initializeConsumerHistory) {
            if (snapshot.snapshotConsumerHistory?.complete) {
              // A pending first record must never be replayed after store loss.
              await this.writeSnapshotConsumerHistoryMarker(
                atomicWriteFile,
                'recorded',
              );
            } else if (freshStore) {
              await this.writeSnapshotConsumerHistoryMarker(
                atomicWriteFile,
                'pending',
              );
            }
          }
        }
      } catch (err) {
        workError = err;
      }
      let releaseError: unknown;
      try {
        await lock.release();
      } catch (err) {
        releaseError = committed
          ? new WorkspaceRegistrationStoreCommittedError(
              `Workspace registration update committed but lock release failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            )
          : err;
      }
      if (
        workError instanceof Error &&
        releaseError !== undefined &&
        workError.cause === undefined
      ) {
        workError.cause = releaseError;
      }
      if (workError !== undefined) throw workError;
      if (releaseError !== undefined) throw releaseError;
      return changed;
    });
  }
}
