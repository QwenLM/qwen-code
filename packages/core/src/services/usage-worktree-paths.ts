/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { Storage } from '../config/storage.js';
import { sanitizeCwd } from '../utils/paths.js';
import { extractWorktreeFromPath } from '../utils/worktree-root.js';
import {
  DISCOVERY_CONCURRENCY,
  withDiscoverySlot,
} from './usage-discovery-slots.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

/**
 * Walks outward through `.qwen/worktrees/<slug>` segments of `project` to
 * return candidate parent repository roots in innermost-first order.
 * Returns an empty array for non-worktree paths. Only the default worktree
 * layout is recognized; sessions under a configured `worktree.root` keep their
 * own project key because persisted records carry no worktree-root setting.
 */
export function worktreeAncestorProjects(project: string): string[] {
  if (!project) return [];
  const ancestors: string[] = [];
  let cursor = project;
  for (;;) {
    const extracted = extractWorktreeFromPath(cursor);
    if (!extracted || extracted.repoRoot === cursor) break;
    ancestors.push(extracted.repoRoot);
    cursor = extracted.repoRoot;
  }
  return ancestors;
}

/**
 * Resolves a transcript's canonical storage project root when its header `cwd`
 * points to a `.qwen/worktrees/<slug>` checkout whose transcript is anchored
 * under an ancestor repository's project directory (`<root>/projects/<dir>/chats/<sid>.jsonl`).
 * Standalone sessions whose transcript actually lives in the worktree's own
 * project directory keep `cwd` unchanged.
 */
export function resolveTranscriptStorageProject(
  cwd: string,
  transcriptFilePath: string,
): string {
  if (!cwd) return cwd;
  const chatsDir = path.dirname(transcriptFilePath);
  const activeChatsDir =
    path.basename(chatsDir) === 'archive' &&
    path.basename(path.dirname(chatsDir)) === 'chats'
      ? path.dirname(chatsDir)
      : chatsDir;
  const actualProjectDir = path.basename(path.dirname(activeChatsDir));
  if (!actualProjectDir || sanitizeCwd(cwd) === actualProjectDir) {
    return cwd;
  }
  for (const ancestor of worktreeAncestorProjects(cwd)) {
    if (sanitizeCwd(ancestor) === actualProjectDir) {
      return ancestor;
    }
  }
  return cwd;
}

/**
 * Finds an active (`chats/<sid>.jsonl`) or archived (`chats/archive/<sid>.jsonl`)
 * transcript file synchronously for a single `(project, sessionId, root)` tuple.
 */
export function findSessionTranscriptPathSync(
  sessionId: string,
  project: string,
  qwenHomeDir: string,
): string | undefined {
  let chatsDir: string;
  try {
    chatsDir = path.join(
      new Storage(project, qwenHomeDir).getProjectDir(),
      'chats',
    );
  } catch {
    return undefined;
  }
  for (const candidate of [
    path.join(chatsDir, `${sessionId}.jsonl`),
    path.join(chatsDir, 'archive', `${sessionId}.jsonl`),
  ]) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

const realDateNow = Date.now;
const MAX_CACHED_TRANSCRIPT_DIRS = 4_096;
const RACY_DIR_MTIME_GUARD_MS = 2_000;

interface DirStamp {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface DirTranscriptIndexEntry {
  kind: 'present' | 'missing-dir' | 'missing-project';
  guardDir: string;
  guardStamp: DirStamp;
  indexedAtMs: number;
  regularJsonlFiles?: ReadonlySet<string>;
  verifyJsonlFiles?: ReadonlySet<string>;
}

type DirLookupResult =
  | {
      kind: 'present';
      regularJsonlFiles: ReadonlySet<string>;
      verifyJsonlFiles: ReadonlySet<string>;
    }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

type DirStatOutcome =
  | { kind: 'dir'; stamp: DirStamp }
  | { kind: 'missing' }
  | { kind: 'error' };

interface WorktreeLookupPassContext {
  dirStats: Map<string, Promise<DirStatOutcome>>;
  dirLookups: Map<string, Promise<DirLookupResult>>;
}

const dirTranscriptIndexCache = new Map<string, DirTranscriptIndexEntry>();

export function _resetWorktreeTranscriptIndexCacheForTest(): void {
  dirTranscriptIndexCache.clear();
}

function createWorktreeLookupPassContext(): WorktreeLookupPassContext {
  return {
    dirStats: new Map(),
    dirLookups: new Map(),
  };
}

function isDirGuardFresh(
  entry: DirTranscriptIndexEntry,
  current: DirStamp,
  nowMs: number,
): boolean {
  const dirMtimeMs = Number(current.mtimeNs / 1_000_000n);
  return (
    entry.guardStamp.dev === current.dev &&
    entry.guardStamp.ino === current.ino &&
    entry.guardStamp.mtimeNs === current.mtimeNs &&
    entry.guardStamp.ctimeNs === current.ctimeNs &&
    nowMs >= entry.indexedAtMs &&
    entry.indexedAtMs - dirMtimeMs > RACY_DIR_MTIME_GUARD_MS &&
    nowMs - dirMtimeMs > RACY_DIR_MTIME_GUARD_MS
  );
}

function setDirTranscriptIndexCache(
  dir: string,
  entry: DirTranscriptIndexEntry,
): void {
  dirTranscriptIndexCache.delete(dir);
  dirTranscriptIndexCache.set(dir, entry);
  if (dirTranscriptIndexCache.size > MAX_CACHED_TRANSCRIPT_DIRS) {
    const oldest = dirTranscriptIndexCache.keys().next().value;
    if (oldest !== undefined) dirTranscriptIndexCache.delete(oldest);
  }
}

function statDirectoryInPass(
  dir: string,
  ctx?: WorktreeLookupPassContext,
): Promise<DirStatOutcome> {
  const cached = ctx?.dirStats.get(dir);
  if (cached) return cached;
  const pending = (async (): Promise<DirStatOutcome> => {
    try {
      const st = await withDiscoverySlot(() =>
        fs.promises.stat(dir, { bigint: true }),
      );
      if (!st.isDirectory()) return { kind: 'missing' };
      return {
        kind: 'dir',
        stamp: {
          dev: st.dev,
          ino: st.ino,
          mtimeNs: st.mtimeNs,
          ctimeNs: st.ctimeNs,
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { kind: 'missing' };
      }
      return { kind: 'error' };
    }
  })();
  ctx?.dirStats.set(dir, pending);
  return pending;
}

function lookupDirTranscripts(
  dir: string,
  ctx?: WorktreeLookupPassContext,
): Promise<DirLookupResult> {
  const inPass = ctx?.dirLookups.get(dir);
  if (inPass) return inPass;
  const pending = (async (): Promise<DirLookupResult> => {
    const nowMs = realDateNow();
    const cached = dirTranscriptIndexCache.get(dir);
    if (cached) {
      const guardOutcome = await statDirectoryInPass(cached.guardDir, ctx);
      if (
        guardOutcome.kind === 'dir' &&
        isDirGuardFresh(cached, guardOutcome.stamp, nowMs)
      ) {
        dirTranscriptIndexCache.delete(dir);
        dirTranscriptIndexCache.set(dir, cached);
        return cached.kind === 'present'
          ? {
              kind: 'present',
              regularJsonlFiles: cached.regularJsonlFiles!,
              verifyJsonlFiles: cached.verifyJsonlFiles!,
            }
          : { kind: 'missing' };
      }
      dirTranscriptIndexCache.delete(dir);
    }

    const dirOutcome = await statDirectoryInPass(dir, ctx);
    if (dirOutcome.kind === 'error') {
      return { kind: 'unreadable' };
    }
    if (dirOutcome.kind === 'dir') {
      let entries: Array<fs.Dirent<string>>;
      try {
        entries = await withDiscoverySlot(() =>
          fs.promises.readdir(dir, { withFileTypes: true }),
        );
      } catch {
        return { kind: 'unreadable' };
      }
      const regularJsonlFiles = new Set<string>();
      const verifyJsonlFiles = new Set<string>();
      for (const entry of entries) {
        if (!entry.name.endsWith('.jsonl')) continue;
        if (entry.isFile()) {
          regularJsonlFiles.add(entry.name);
        } else if (!entry.isDirectory()) {
          verifyJsonlFiles.add(entry.name);
        }
      }
      setDirTranscriptIndexCache(dir, {
        kind: 'present',
        guardDir: dir,
        guardStamp: dirOutcome.stamp,
        indexedAtMs: nowMs,
        regularJsonlFiles,
        verifyJsonlFiles,
      });
      return { kind: 'present', regularJsonlFiles, verifyJsonlFiles };
    }

    const parentDir = path.dirname(dir);
    if (parentDir !== dir) {
      const parentOutcome = await statDirectoryInPass(parentDir, ctx);
      if (parentOutcome.kind === 'dir') {
        setDirTranscriptIndexCache(dir, {
          kind: 'missing-dir',
          guardDir: parentDir,
          guardStamp: parentOutcome.stamp,
          indexedAtMs: nowMs,
        });
      } else if (parentOutcome.kind === 'missing') {
        const grandParentDir = path.dirname(parentDir);
        if (grandParentDir !== parentDir) {
          const grandParentOutcome = await statDirectoryInPass(
            grandParentDir,
            ctx,
          );
          if (grandParentOutcome.kind === 'dir') {
            setDirTranscriptIndexCache(dir, {
              kind: 'missing-project',
              guardDir: grandParentDir,
              guardStamp: grandParentOutcome.stamp,
              indexedAtMs: nowMs,
            });
          }
        }
      }
    }
    return { kind: 'missing' };
  })();
  ctx?.dirLookups.set(dir, pending);
  return pending;
}

async function hasTranscriptInDirLookup(
  dir: string,
  fileName: string,
  lookup: DirLookupResult,
): Promise<string | undefined> {
  if (lookup.kind === 'missing') return undefined;
  const candidate = path.join(dir, fileName);
  if (lookup.kind === 'unreadable') {
    try {
      if (
        (await withDiscoverySlot(() => fs.promises.stat(candidate))).isFile()
      ) {
        return candidate;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (lookup.regularJsonlFiles.has(fileName)) {
    return candidate;
  }
  if (lookup.verifyJsonlFiles.has(fileName)) {
    try {
      if (
        (await withDiscoverySlot(() => fs.promises.stat(candidate))).isFile()
      ) {
        return candidate;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function findSessionTranscriptPathAsync(
  sessionId: string,
  project: string,
  qwenHomeDir: string,
  ctx?: WorktreeLookupPassContext,
): Promise<string | undefined> {
  let chatsDir: string;
  try {
    chatsDir = path.join(
      new Storage(project, qwenHomeDir).getProjectDir(),
      'chats',
    );
  } catch {
    return undefined;
  }
  const fileName = `${sessionId}.jsonl`;
  const chatsLookup = await lookupDirTranscripts(chatsDir, ctx);
  if (chatsLookup.kind === 'missing') {
    return undefined;
  }
  const activeHit = await hasTranscriptInDirLookup(
    chatsDir,
    fileName,
    chatsLookup,
  );
  if (activeHit) return activeHit;
  const archiveDir = path.join(chatsDir, 'archive');
  const archiveLookup = await lookupDirTranscripts(archiveDir, ctx);
  return hasTranscriptInDirLookup(archiveDir, fileName, archiveLookup);
}

/**
 * Resolves the owning storage project root for a persisted worktree record
 * inside `qwenHomeDir`. If the worktree itself owns `<sid>.jsonl` (active or
 * archived), returns `project` unchanged; otherwise returns the innermost
 * ancestor repository root that owns `<sid>.jsonl`, or `project` if none.
 */
export async function resolvePersistedWorktreeProject(
  sessionId: string,
  project: string,
  qwenHomeDir: string,
  ctx?: WorktreeLookupPassContext,
): Promise<{ project: string; transcriptPath?: string }> {
  const ancestors = worktreeAncestorProjects(project);
  if (ancestors.length === 0 || !sessionId) {
    return { project };
  }
  const ownPath = await findSessionTranscriptPathAsync(
    sessionId,
    project,
    qwenHomeDir,
    ctx,
  );
  if (ownPath) {
    return { project, transcriptPath: ownPath };
  }
  for (const ancestor of ancestors) {
    const ancestorPath = await findSessionTranscriptPathAsync(
      sessionId,
      ancestor,
      qwenHomeDir,
      ctx,
    );
    if (ancestorPath) {
      return { project: ancestor, transcriptPath: ancestorPath };
    }
  }
  return { project };
}

/**
 * Canonicalizes persisted worktree records whose transcript actually lives
 * under an ancestor repository directory in `qwenHomeDir` (or whose sibling
 * persisted records for the same session belong to that ancestor after
 * transcript deletion). Prevents splitting one session across `<repo>` and
 * `<repo>/.qwen/worktrees/<slug>` during replay scoping, deduplication, and
 * ledger coverage checks.
 */
export async function canonicalizeWorktreePersistedRecords(
  records: readonly UsageSummaryRecord[],
  qwenHomeDir?: string,
): Promise<UsageSummaryRecord[]> {
  const root = qwenHomeDir ?? Storage.getGlobalQwenDir();
  const uniqueWorktreePairs = new Map<
    string,
    { sessionId: string; project: string }
  >();
  for (const record of records) {
    if (!record.sessionId || !record.project) continue;
    if (worktreeAncestorProjects(record.project).length === 0) continue;
    const key = `${record.sessionId}\0${record.project}`;
    if (!uniqueWorktreePairs.has(key)) {
      uniqueWorktreePairs.set(key, {
        sessionId: record.sessionId,
        project: record.project,
      });
    }
  }
  if (uniqueWorktreePairs.size === 0) {
    return [...records];
  }
  const knownProjectsBySession = new Map<string, Set<string>>();
  for (const record of records) {
    if (!record.sessionId || !record.project) continue;
    const set = knownProjectsBySession.get(record.sessionId) ?? new Set();
    set.add(record.project);
    knownProjectsBySession.set(record.sessionId, set);
  }
  const entries = [...uniqueWorktreePairs.entries()];
  const resolvedByKey = new Map<string, string>();
  const lookupCtx = createWorktreeLookupPassContext();
  const concurrency = Math.min(DISCOVERY_CONCURRENCY, entries.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextIndex < entries.length) {
        const [key, pair] = entries[nextIndex++]!;
        const resolved = await resolvePersistedWorktreeProject(
          pair.sessionId,
          pair.project,
          root,
          lookupCtx,
        );
        if (resolved.project !== pair.project) {
          resolvedByKey.set(key, resolved.project);
        } else if (!resolved.transcriptPath) {
          const siblingProjects = knownProjectsBySession.get(pair.sessionId);
          if (siblingProjects) {
            for (const ancestor of worktreeAncestorProjects(pair.project)) {
              if (siblingProjects.has(ancestor)) {
                resolvedByKey.set(key, ancestor);
                break;
              }
            }
          }
        }
      }
    }),
  );
  if (resolvedByKey.size === 0) {
    return [...records];
  }
  return records.map((record) => {
    const resolvedProject = resolvedByKey.get(
      `${record.sessionId}\0${record.project}`,
    );
    return resolvedProject !== undefined
      ? { ...record, project: resolvedProject }
      : record;
  });
}

/**
 * Indexes archived transcript paths (`<chatsDir>/archive/<sid>.jsonl`) into
 * `pathsBySessionId` for ownership and ledger-coverage verification without
 * replaying archived files. Skips an archived entry when the active path in
 * the same `chatsDir` is already registered (transient overlap during archive
 * or unarchive) so one project never counts as two colliding paths.
 */
export async function indexArchivedTranscriptPaths(
  chatsDirs: readonly string[],
  pathsBySessionId: Map<string, Set<string>>,
  concurrencyLimit: number,
  scopedSessionIds?: ReadonlySet<string>,
): Promise<void> {
  if (chatsDirs.length === 0) return;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < chatsDirs.length) {
      const chatsDir = chatsDirs[cursor++]!;
      const archiveDir = path.join(chatsDir, 'archive');
      if (scopedSessionIds && scopedSessionIds.size > 0) {
        for (const fileSessionId of scopedSessionIds) {
          const name = `${fileSessionId}.jsonl`;
          const activePath = path.join(chatsDir, name);
          if (pathsBySessionId.get(fileSessionId)?.has(activePath)) continue;
          const archivedPath = path.join(archiveDir, name);
          try {
            if (
              !(
                await withDiscoverySlot(() => fs.promises.stat(archivedPath))
              ).isFile()
            ) {
              continue;
            }
          } catch {
            continue;
          }
          // Re-read after the await: another worker may have registered the
          // same session id from a different chatsDir.
          const paths =
            pathsBySessionId.get(fileSessionId) ?? new Set<string>();
          paths.add(archivedPath);
          pathsBySessionId.set(fileSessionId, paths);
        }
        continue;
      }
      let entries: Array<fs.Dirent<string>>;
      try {
        entries = await withDiscoverySlot(() =>
          fs.promises.readdir(archiveDir, {
            withFileTypes: true,
          }),
        );
      } catch {
        continue;
      }
      for (const entry of entries) {
        const name = entry.name;
        if (!name.endsWith('.jsonl') || name.endsWith('.ledger.jsonl')) {
          continue;
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const fileSessionId = name.slice(0, -'.jsonl'.length);
        const activePath = path.join(chatsDir, name);
        if (pathsBySessionId.get(fileSessionId)?.has(activePath)) continue;
        const archivedPath = path.join(archiveDir, name);
        if (entry.isSymbolicLink()) {
          try {
            if (
              !(
                await withDiscoverySlot(() => fs.promises.stat(archivedPath))
              ).isFile()
            ) {
              continue;
            }
          } catch {
            continue;
          }
        }
        // Re-read after the await: another worker may have registered the
        // same session id from a different chatsDir.
        const paths = pathsBySessionId.get(fileSessionId) ?? new Set<string>();
        paths.add(archivedPath);
        pathsBySessionId.set(fileSessionId, paths);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrencyLimit, chatsDirs.length) }, () =>
      worker(),
    ),
  );
}

/**
 * Checks whether `sessionId` has an active or archived transcript under
 * `project` or any of its `.qwen/worktrees/<slug>` ancestor repositories
 * inside `root`.
 */
export async function hasProjectOrWorktreeTranscriptInRoot(
  sessionId: string,
  project: string,
  root: string,
): Promise<boolean> {
  for (const candidateProject of [
    project,
    ...worktreeAncestorProjects(project),
  ]) {
    if (
      await findSessionTranscriptPathAsync(sessionId, candidateProject, root)
    ) {
      return true;
    }
  }
  return false;
}
