/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as path from 'node:path';
import * as jsonl from '../utils/jsonl-utils.js';
import type { ChatRecord, TitleSource } from './chatRecordingService.js';
import { SessionStorageEntryError } from './session-errors.js';
import {
  SessionTranscriptChangedError,
  SessionTranscriptIdentityUnavailableError,
} from './session-writer-lease.js';
import type { SessionArchiveState, SessionLocation } from './sessionService.js';
import {
  buildHarnessTitleEntry,
  countHarnessSessionsInDir,
  collectTitlesByPrefix,
  readHarnessTranscriptMetaAsync,
  type HarnessServiceHost,
} from './session-service-harness.js';
import { hasVerifiableInode } from '../utils/file-identity.js';
import { LITE_READ_BUF_SIZE } from '../utils/sessionStorageUtils.js';

export interface MaintainableFileIdentity {
  state: SessionArchiveState;
  filePath: string;
  isHarness?: boolean;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface MaintainableSnapshot {
  location: SessionLocation;
  identities: MaintainableFileIdentity[];
}

export interface ArchiveWriteLockHandle {
  assertHeld(): void;
  release(): Promise<void>;
}

export interface SessionArchiveLockGroup {
  assertHeld: () => void;
  advanceGeneration: (
    identities: ReadonlyArray<{ isHarness?: boolean }>,
  ) => void;
  release: () => Promise<void>;
}

export async function acquireSessionArchiveWriteLocks(
  legacyActivePath: string,
  harnessActivePath: string,
  acquireLock: (
    activePath: string,
  ) => Promise<ArchiveWriteLockHandle | undefined>,
  advanceGenerationForPath: (activePath: string) => void,
): Promise<SessionArchiveLockGroup | undefined> {
  const lockTargets = [legacyActivePath, harnessActivePath].sort();
  const acquired: Array<{ path: string; lock: ArchiveWriteLockHandle }> = [];
  try {
    for (const targetPath of lockTargets) {
      const lock = await acquireLock(targetPath);
      if (lock) acquired.push({ path: targetPath, lock });
    }
  } catch (error) {
    for (const { lock } of acquired) {
      await lock.release().catch(() => undefined);
    }
    throw error;
  }
  if (acquired.length === 0) return undefined;
  const lockedPaths = new Set(acquired.map((entry) => entry.path));
  return {
    assertHeld() {
      for (const { lock } of acquired) lock.assertHeld();
    },
    advanceGeneration(identities) {
      const hasLegacy = identities.some((identity) => !identity.isHarness);
      const hasHarness = identities.some((identity) =>
        Boolean(identity.isHarness),
      );
      if (hasLegacy && lockedPaths.has(legacyActivePath)) {
        advanceGenerationForPath(legacyActivePath);
      }
      if (hasHarness && lockedPaths.has(harnessActivePath)) {
        advanceGenerationForPath(harnessActivePath);
      }
    },
    async release() {
      let firstError: unknown;
      for (const { lock } of acquired) {
        try {
          await lock.release();
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
    },
  };
}

export function selectPrimaryMaintainableIdentity(
  snapshot: MaintainableSnapshot,
  resolvePreferredPath: (state: SessionArchiveState) => string,
): MaintainableFileIdentity | undefined {
  if (!snapshot.location || snapshot.location === 'conflict') {
    return undefined;
  }
  if (snapshot.identities.length === 1) {
    return snapshot.identities[0];
  }
  if (
    snapshot.identities.length === 0 ||
    snapshot.identities.some((identity) => identity.state !== snapshot.location)
  ) {
    return undefined;
  }
  const preferredPath = resolvePreferredPath(snapshot.location);
  return (
    snapshot.identities.find(
      (identity) => identity.filePath === preferredPath,
    ) ?? snapshot.identities[0]
  );
}

export function selectLegacyMaintainableIdentity(
  snapshot: MaintainableSnapshot,
): MaintainableFileIdentity | undefined {
  if (!snapshot.location || snapshot.location === 'conflict') {
    return undefined;
  }
  return snapshot.identities.find(
    (identity) => identity.state === snapshot.location && !identity.isHarness,
  );
}

export function planStateTransition(
  identities: readonly MaintainableFileIdentity[],
  direction: 'archive' | 'unarchive',
  targetPathFor: (
    identity: MaintainableFileIdentity,
    targetState: SessionArchiveState,
  ) => string,
): {
  sourceIdentities: MaintainableFileIdentity[];
  moves: Array<{ sourcePath: string; targetPath: string }>;
  removals: string[];
} {
  const sourceState: SessionArchiveState =
    direction === 'archive' ? 'active' : 'archived';
  const targetState: SessionArchiveState =
    direction === 'archive' ? 'archived' : 'active';
  const targetFormats = new Set(
    identities
      .filter((identity) => identity.state === targetState)
      .map((identity) => Boolean(identity.isHarness)),
  );
  const sourceIdentities: MaintainableFileIdentity[] = [];
  const moves: Array<{ sourcePath: string; targetPath: string }> = [];
  const removals: string[] = [];
  for (const identity of identities) {
    if (identity.state !== sourceState) continue;
    sourceIdentities.push(identity);
    if (targetFormats.has(Boolean(identity.isHarness))) {
      removals.push(identity.filePath);
    } else {
      const targetPath = targetPathFor(identity, targetState);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      moves.push({ sourcePath: identity.filePath, targetPath });
    }
  }
  return { sourceIdentities, moves, removals };
}

export function applyConflictIdentityResolution(
  plan: Readonly<{
    moves: ReadonlyArray<{ sourcePath: string; targetPath: string }>;
    removals: readonly string[];
  }>,
  removeFileIfExists: (filePath: string) => void,
): void {
  if (plan.moves.length > 0) {
    renameFilesWithRollback(plan.moves);
  }
  for (const filePath of plan.removals) {
    removeFileIfExists(filePath);
  }
}

export function renameFilesWithRollback(
  moves: ReadonlyArray<{ sourcePath: string; targetPath: string }>,
): void {
  const completed: Array<{ sourcePath: string; targetPath: string }> = [];
  try {
    for (const move of moves) {
      fs.renameSync(move.sourcePath, move.targetPath);
      completed.push(move);
    }
  } catch (error) {
    for (const move of completed.reverse()) {
      try {
        fs.renameSync(move.targetPath, move.sourcePath);
      } catch {
        // Best-effort rollback when a second format rename fails.
      }
    }
    throw error;
  }
}

export function buildMaintainableIdentity(
  sessionId: string,
  state: SessionArchiveState,
  filePath: string,
  stats: fs.Stats,
  isHarness = false,
): MaintainableFileIdentity {
  if (!stats.isFile()) {
    throw new SessionStorageEntryError(sessionId, 'non_regular');
  }
  if (!hasVerifiableInode(stats.ino)) {
    throw new SessionTranscriptIdentityUnavailableError();
  }
  return {
    state,
    filePath,
    isHarness,
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
  };
}

export function sameMaintainableIdentity(
  expected: MaintainableFileIdentity,
  actual: MaintainableFileIdentity,
): boolean {
  return (
    expected.state === actual.state &&
    expected.filePath === actual.filePath &&
    Boolean(expected.isHarness) === Boolean(actual.isHarness) &&
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.size === actual.size &&
    expected.mtimeMs === actual.mtimeMs &&
    expected.ctimeMs === actual.ctimeMs
  );
}

export function assertMaintainableIdentitiesUnchanged(
  sessionId: string,
  snapshot: MaintainableSnapshot,
  getLegacyPath: (state: SessionArchiveState) => string,
  getHarnessPath: (state: SessionArchiveState) => string,
): void {
  for (const state of ['active', 'archived'] as const) {
    const slots: Array<{ filePath: string; isHarness: boolean }> = [
      { filePath: getLegacyPath(state), isHarness: false },
      { filePath: getHarnessPath(state), isHarness: true },
    ];
    for (const { filePath, isHarness } of slots) {
      const expected = snapshot.identities.find(
        (identity) =>
          identity.state === state && Boolean(identity.isHarness) === isHarness,
      );
      let stats: fs.Stats;
      try {
        stats = fs.lstatSync(filePath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          if (!expected) continue;
          throw new SessionTranscriptChangedError();
        }
        throw error;
      }
      if (!expected) throw new SessionTranscriptChangedError();
      const actual = buildMaintainableIdentity(
        sessionId,
        state,
        filePath,
        stats,
        isHarness,
      );
      if (!sameMaintainableIdentity(expected, actual)) {
        throw new SessionTranscriptChangedError();
      }
    }
  }
}

export async function verifyMaintainableOwnership(params: {
  sessionId: string;
  filePath: string;
  size: number;
  isHarness: boolean;
  requireVerifiedProjectOwnership: boolean;
  belongsToProject: HarnessServiceHost['belongsToProject'];
  readFirstLegacyRecord: () => Promise<Partial<ChatRecord> | undefined>;
}): Promise<void> {
  const {
    sessionId,
    filePath,
    size,
    isHarness,
    requireVerifiedProjectOwnership,
    belongsToProject,
    readFirstLegacyRecord,
  } = params;
  if (isHarness) {
    if (size === 0) {
      if (requireVerifiedProjectOwnership) {
        throw new SessionStorageEntryError(sessionId, 'unknown_project');
      }
      return;
    }
    const meta = await readHarnessTranscriptMetaAsync(filePath, {
      throwOnReadError: true,
    });
    if (meta) {
      if (typeof meta.sessionId !== 'string' || typeof meta.cwd !== 'string') {
        throw new SessionStorageEntryError(sessionId, 'unknown_project');
      }
      if (meta.sessionId.toLowerCase() !== sessionId.toLowerCase()) {
        throw new SessionStorageEntryError(sessionId, 'foreign_project');
      }
      if (!(await belongsToProject(meta.sessionId, meta.cwd))) {
        throw new SessionStorageEntryError(sessionId, 'foreign_project');
      }
      return;
    }
  }

  const firstRecord = await readFirstLegacyRecord();
  if (!firstRecord) {
    if (requireVerifiedProjectOwnership) {
      throw new SessionStorageEntryError(sessionId, 'unknown_project');
    }
    return;
  }
  if (
    typeof firstRecord.sessionId !== 'string' ||
    typeof firstRecord.cwd !== 'string'
  ) {
    throw new SessionStorageEntryError(sessionId, 'unknown_project');
  }
  if (firstRecord.sessionId.toLowerCase() !== sessionId.toLowerCase()) {
    throw new SessionStorageEntryError(sessionId, 'foreign_project');
  }
  if (!(await belongsToProject(firstRecord.sessionId, firstRecord.cwd))) {
    throw new SessionStorageEntryError(sessionId, 'foreign_project');
  }
}

export async function prepareHarnessTitleWrite(
  host: Pick<HarnessServiceHost, 'belongsToProject'>,
  filePath: string,
  sessionId: string,
  title: string,
  titleSource: TitleSource,
): Promise<(() => void) | undefined> {
  const meta = await readHarnessTranscriptMetaAsync(filePath);
  if (!meta || typeof meta.cwd !== 'string') return undefined;
  if (
    typeof meta.sessionId === 'string' &&
    meta.sessionId.toLowerCase() !== sessionId.toLowerCase()
  ) {
    return undefined;
  }
  const resolvedSessionId = meta.sessionId ?? sessionId;
  if (!(await host.belongsToProject(resolvedSessionId, meta.cwd))) {
    return undefined;
  }
  const entry = buildHarnessTitleEntry(resolvedSessionId, title, titleSource);
  return () => {
    jsonl.writeLineSync(filePath, entry);
  };
}

export async function readHarnessDisplayName(
  host: Pick<HarnessServiceHost, 'belongsToProject' | 'truncatePrompt'>,
  filePath: string,
  sessionId: string,
): Promise<{ handled: boolean; name?: string }> {
  const meta = await readHarnessTranscriptMetaAsync(filePath);
  if (!meta || typeof meta.cwd !== 'string') return { handled: false };
  const resolvedId = meta.sessionId ?? sessionId;
  if (
    resolvedId.toLowerCase() !== sessionId.toLowerCase() ||
    !(await host.belongsToProject(resolvedId, meta.cwd))
  ) {
    return { handled: true, name: undefined };
  }
  if (meta.title) return { handled: true, name: meta.title };
  const rawPrompt = meta.firstPrompt ?? meta.lastPrompt;
  return {
    handled: true,
    name: rawPrompt ? host.truncatePrompt(rawPrompt) : undefined,
  };
}

export async function readHarnessUnarchiveTitle(
  host: Pick<HarnessServiceHost, 'truncatePrompt'>,
  filePath: string,
): Promise<string | undefined> {
  const meta = await readHarnessTranscriptMetaAsync(filePath);
  if (!meta) return undefined;
  if (meta.title) return meta.title;
  const rawPrompt = meta.firstPrompt ?? meta.lastPrompt;
  return rawPrompt ? host.truncatePrompt(rawPrompt) : undefined;
}

export async function checkHarnessSessionExists(
  host: Pick<HarnessServiceHost, 'belongsToProject'>,
  filePath: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const meta = await readHarnessTranscriptMetaAsync(filePath, { signal });
  signal?.throwIfAborted();
  if (!meta || typeof meta.cwd !== 'string') return false;
  const resolvedId = meta.sessionId ?? sessionId;
  if (resolvedId.toLowerCase() !== sessionId.toLowerCase()) return false;
  return host.belongsToProject(resolvedId, meta.cwd, signal);
}

export async function countSessionsInStateWithHarness(params: {
  host: Pick<HarnessServiceHost, 'belongsToProject'>;
  chatsDir: string;
  harnessDir: string;
  pattern: RegExp;
  maxFiles: number;
  excludeSourceTypes?: readonly string[];
  extractSourceType: (
    filePath: string,
    records: ChatRecord[],
    tailBuffer?: Buffer,
  ) => string | undefined;
}): Promise<{ count: number; truncated: boolean }> {
  const {
    host,
    chatsDir,
    harnessDir,
    pattern,
    maxFiles,
    excludeSourceTypes,
    extractSourceType,
  } = params;
  const seenLowerIds = new Set<string>();
  const harnessResult = await countHarnessSessionsInDir(
    host,
    harnessDir,
    pattern,
    maxFiles,
    seenLowerIds,
  );
  let fileNames: string[];
  try {
    fileNames = fs.readdirSync(chatsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { count: harnessResult.count, truncated: harnessResult.truncated };
    }
    throw error;
  }

  let count = harnessResult.count;
  let filesProcessed = harnessResult.processed;
  let truncated = harnessResult.truncated;
  const tailBuffer =
    excludeSourceTypes === undefined
      ? undefined
      : Buffer.alloc(LITE_READ_BUF_SIZE);

  for (const name of fileNames) {
    if (!pattern.test(name)) continue;
    if (seenLowerIds.has(name.slice(0, -'.jsonl'.length).toLowerCase())) {
      continue;
    }
    if (filesProcessed >= maxFiles) {
      truncated = true;
      break;
    }
    filesProcessed++;

    const filePath = path.join(chatsDir, name);
    try {
      const records = await jsonl.readLines<ChatRecord>(filePath, 1);
      if (records.length === 0) {
        truncated = true;
        continue;
      }
      const firstRecord = records[0]!;
      if (
        !(await host.belongsToProject(firstRecord.sessionId, firstRecord.cwd))
      ) {
        continue;
      }
      if (
        excludeSourceTypes !== undefined &&
        excludeSourceTypes.includes(
          extractSourceType(filePath, records, tailBuffer) ?? '',
        )
      ) {
        continue;
      }
      const lower = firstRecord.sessionId.toLowerCase();
      if (!seenLowerIds.has(lower)) {
        seenLowerIds.add(lower);
        count++;
      }
    } catch {
      truncated = true;
    }
  }
  return { count, truncated };
}

export async function findTitlesByPrefixInStateWithHarness(params: {
  host: Pick<HarnessServiceHost, 'belongsToProject' | 'truncatePrompt'>;
  chatsDir: string;
  harnessDir: string;
  normalizedPrefix: string;
  pattern: RegExp;
  maxFiles: number;
  readLegacyTitle: (
    sessionId: string,
    filePath: string,
  ) => { title?: string; source?: TitleSource };
  readLegacyDisplayNameOutcome: (
    filePath: string,
    titleInfo: { title?: string; source?: TitleSource },
  ) => Promise<
    | { status: 'name'; name: string }
    | { status: 'no-name' }
    | { status: 'not-member' }
  >;
}): Promise<string[]> {
  const {
    host,
    chatsDir,
    harnessDir,
    normalizedPrefix,
    pattern,
    maxFiles,
    readLegacyTitle,
    readLegacyDisplayNameOutcome,
  } = params;
  const seenLowerIds = new Set<string>();
  const harnessTitles = await collectTitlesByPrefix(
    host,
    harnessDir,
    normalizedPrefix,
    pattern,
    maxFiles,
    seenLowerIds,
  );
  const titles = harnessTitles.titles;
  let fileNames: string[];
  try {
    fileNames = fs.readdirSync(chatsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return titles;
    }
    throw error;
  }

  // Scope `maxFiles` per directory so a large Harness dir cannot starve legacy
  // title collision checks.
  let filesProcessed = 0;
  for (const name of fileNames) {
    if (!pattern.test(name)) continue;
    const sessionId = name.slice(0, -'.jsonl'.length);
    if (seenLowerIds.has(sessionId.toLowerCase())) continue;
    if (filesProcessed >= maxFiles) break;
    filesProcessed++;

    const filePath = path.join(chatsDir, name);
    const titleInfo = readLegacyTitle(sessionId, filePath);
    if (
      titleInfo.title &&
      !titleInfo.title.toLowerCase().trim().startsWith(normalizedPrefix)
    ) {
      continue;
    }
    try {
      const outcome = await readLegacyDisplayNameOutcome(filePath, titleInfo);
      if (outcome.status === 'not-member') continue;
      const displayName =
        titleInfo.title ??
        (outcome.status === 'name' ? outcome.name : undefined);
      if (!displayName) continue;
      if (!displayName.toLowerCase().trim().startsWith(normalizedPrefix)) {
        continue;
      }
      titles.push(displayName);
    } catch {
      continue;
    }
  }
  return titles;
}
