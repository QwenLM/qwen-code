/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { getCronFilePath } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { SessionStorageEntryError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  runWithWorkspaceRuntimeStorage,
  workspaceChatsDirs,
} from '../workspace-runtime-storage.js';
import {
  isSessionLiveAcrossHolders,
  isSessionRetirementFencedAcrossHolders,
  type CoordinatedSharedRootContext,
  type RetentionScopeDescriptor,
} from './worktree-retention-shared-root.js';

const IDLE_BACKOFF_MAX_MULTIPLIER = 10;
const IDLE_BACKOFF_MAX_MS = 5 * 60 * 1000;

export function computeIdleBackoffDelayMs(
  intervalMs: number,
  idleStreak: number,
): number {
  const safeInterval = Math.max(1, intervalMs);
  const cap = Math.min(
    safeInterval * IDLE_BACKOFF_MAX_MULTIPLIER,
    Math.max(safeInterval, IDLE_BACKOFF_MAX_MS),
  );
  return Math.min(safeInterval * 2 ** idleStreak, cap);
}

export async function withIdleGuardReset<T>(
  guard: WorkspaceRetentionIdleGuard | undefined,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    guard?.reset();
    throw error;
  }
}

export interface WorkspaceRetentionFingerprintInput {
  readonly scope: RetentionScopeDescriptor & {
    readonly managedRoots: ReadonlySet<string>;
  };
  readonly registry: WorkspaceRegistry;
  readonly coordinated?: CoordinatedSharedRootContext;
}

async function statPathFingerprint(
  targetPath: string,
): Promise<string | undefined> {
  try {
    const stat = await fs.lstat(targetPath, { bigint: true });
    const linkToken = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    if (!stat.isSymbolicLink()) {
      return linkToken;
    }
    try {
      const targetStat = await fs.stat(targetPath, { bigint: true });
      return `l:${linkToken}|t:${targetStat.dev}:${targetStat.ino}:${targetStat.size}:${targetStat.mtimeNs}:${targetStat.ctimeNs}`;
    } catch (targetError) {
      if ((targetError as NodeJS.ErrnoException).code === 'ENOENT') {
        return `l:${linkToken}|t:missing`;
      }
      return undefined;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'missing';
    }
    return undefined;
  }
}

/**
 * Computes a cheap filesystem + scope + registry-topology fingerprint for a
 * workspace retention sweep. Returns `undefined` if any inspected path fails
 * with a non-ENOENT error so callers fail closed and run the full sweep.
 */
export async function computeWorkspaceRetentionFsFingerprint(
  input: WorkspaceRetentionFingerprintInput,
): Promise<string | undefined> {
  const { scope, registry, coordinated } = input;
  const effectiveHolders: readonly RetentionScopeDescriptor[] = coordinated
    ? coordinated.repoSiblings
    : [scope];

  const pathSet = new Set<string>();
  for (const holder of effectiveHolders) {
    const [activeChatsDir, archivedChatsDir] = workspaceChatsDirs(
      holder.runtime,
    );
    pathSet.add(activeChatsDir);
    pathSet.add(archivedChatsDir);
    const { pinStorePath, cronFilePath } = runWithWorkspaceRuntimeStorage(
      holder.runtime,
      () => ({
        pinStorePath: new SessionOrganizationService(
          holder.runtime.workspaceCwd,
        ).getStorePath(),
        cronFilePath: getCronFilePath(holder.runtime.workspaceCwd),
      }),
    );
    pathSet.add(pinStorePath);
    pathSet.add(cronFilePath);
  }
  for (const managedRoot of scope.managedRoots) {
    pathSet.add(managedRoot);
  }
  for (const extraDir of coordinated?.siblingSidecarDirs ?? []) {
    pathSet.add(extraDir);
  }

  const sortedPaths = [...pathSet].sort();
  const statParts = await Promise.all(
    sortedPaths.map(async (targetPath) => {
      const token = await statPathFingerprint(targetPath);
      return token === undefined ? undefined : `${targetPath}=${token}`;
    }),
  );
  if (statParts.some((part) => part === undefined)) {
    return undefined;
  }

  const topologyParts = registry
    .listEntries()
    .map(
      (entry) =>
        `${entry.workspaceId}:${entry.state}:${entry.workspaceCwd}:${entry.current?.runtime === scope.runtime ? '1' : '0'}`,
    )
    .sort();

  const coordinatedParts = coordinated
    ? coordinated.repoSiblings
        .map(
          (sibling) =>
            `${sibling.runtime.workspaceId}:${sibling.runtime.trusted ? '1' : '0'}:${sibling.root ?? ''}:${sibling.limit}:${sibling.cleanArchived ? '1' : '0'}`,
        )
        .sort()
    : [];

  return JSON.stringify({
    root: scope.root ?? null,
    repoTop: scope.repoTop ?? null,
    limit: scope.limit,
    cleanArchived: scope.cleanArchived === true,
    settingsError: scope.settingsError ?? null,
    sharedWithNonActive: scope.sharedWithNonActive === true,
    topology: topologyParts,
    coordinated: coordinatedParts,
    paths: statParts,
  });
}

export function snapshotProtectedBridgeStates(
  effectiveHolders: readonly RetentionScopeDescriptor[],
  sessionIds: readonly string[],
): string {
  if (sessionIds.length === 0) return '';
  const sorted = [...new Set(sessionIds)].sort();
  return sorted
    .map(
      (id) =>
        `${id}:${isSessionLiveAcrossHolders(effectiveHolders, id) ? '1' : '0'}:${isSessionRetirementFencedAcrossHolders(effectiveHolders, id) ? '1' : '0'}`,
    )
    .join('|');
}

interface SavedIdleState {
  readonly fsFingerprint: string;
  readonly protectedBridgeIds: readonly string[];
  readonly protectedBridgeSignature: string;
  readonly idleStreak: number;
  readonly nextForcedRescanAt: number;
}

export class WorkspaceRetentionIdleGuard {
  private saved: SavedIdleState | undefined;

  constructor(private readonly intervalMs: number) {}

  shouldSkip(
    fsFingerprint: string,
    effectiveHolders: readonly RetentionScopeDescriptor[],
    now: number,
  ): boolean {
    const saved = this.saved;
    if (!saved) return false;
    if (now >= saved.nextForcedRescanAt) return false;
    if (saved.fsFingerprint !== fsFingerprint) return false;
    const currentBridgeSignature = snapshotProtectedBridgeStates(
      effectiveHolders,
      saved.protectedBridgeIds,
    );
    return currentBridgeSignature === saved.protectedBridgeSignature;
  }

  recordIdle(
    fsFingerprint: string,
    protectedBridgeIds: readonly string[],
    protectedBridgeSignature: string,
    now: number,
  ): void {
    const sortedIds = [...new Set(protectedBridgeIds)].sort();
    const sameAsPrevious =
      this.saved !== undefined &&
      this.saved.fsFingerprint === fsFingerprint &&
      this.saved.protectedBridgeSignature === protectedBridgeSignature;
    const idleStreak = sameAsPrevious ? this.saved!.idleStreak + 1 : 1;
    const delayMs = computeIdleBackoffDelayMs(this.intervalMs, idleStreak);
    this.saved = {
      fsFingerprint,
      protectedBridgeIds: sortedIds,
      protectedBridgeSignature,
      idleStreak,
      nextForcedRescanAt: now + delayMs,
    };
  }

  async finalizeAfterSweep(params: {
    readonly canEnterIdle: boolean;
    readonly preFsFingerprint: string | undefined;
    readonly fingerprintInput: WorkspaceRetentionFingerprintInput;
    readonly effectiveHolders: readonly RetentionScopeDescriptor[];
    readonly protectedBridgeIds: readonly string[];
    readonly protectedBridgeCheckedStates: ReadonlyMap<string, string>;
    readonly now?: number;
  }): Promise<void> {
    if (!params.canEnterIdle || params.preFsFingerprint === undefined) {
      this.reset();
      return;
    }
    const postFsFingerprint = await computeWorkspaceRetentionFsFingerprint(
      params.fingerprintInput,
    );
    const expectedBridgeSignature = params.protectedBridgeIds
      .map((id) => `${id}:${params.protectedBridgeCheckedStates.get(id) ?? ''}`)
      .join('|');
    const postBridgeSignature = snapshotProtectedBridgeStates(
      params.effectiveHolders,
      params.protectedBridgeIds,
    );
    if (
      postFsFingerprint !== undefined &&
      postFsFingerprint === params.preFsFingerprint &&
      postBridgeSignature === expectedBridgeSignature
    ) {
      this.recordIdle(
        postFsFingerprint,
        params.protectedBridgeIds,
        postBridgeSignature,
        params.now ?? Date.now(),
      );
    } else {
      this.reset();
    }
  }

  reset(): void {
    this.saved = undefined;
  }
}

const SINGLE_ENTRY_FS_ERROR_CODES = new Set([
  'ELOOP',
  'EACCES',
  'EPERM',
  'EISDIR',
  'ENOTDIR',
  'EIO',
]);

export class InvalidPersistedSessionTimestampError extends Error {}

export function isSingleEntrySessionError(error: unknown): boolean {
  if (error instanceof SessionStorageEntryError) {
    return true;
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && SINGLE_ENTRY_FS_ERROR_CODES.has(code);
}
