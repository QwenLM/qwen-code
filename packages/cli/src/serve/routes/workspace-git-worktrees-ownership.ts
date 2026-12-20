/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge';
import {
  realpathOnDiskOrSelfAsync,
  type GitWorktreeEntry,
} from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import { readSessionPrs } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  readSessionPromptTimeSidecarAsync,
  SESSION_PROMPT_TIME_SIDECAR_SUFFIX,
} from '@qwen-code/qwen-code-core/services/session-prompt-time-sidecar.js';
import {
  readSessionTitleSidecarAsync,
  SESSION_TITLE_SIDECAR_SUFFIX,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import { readWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { isValidSessionId } from '@qwen-code/serve/support/config/session-id.js';
import type {
  DaemonGitWorktreeSessionSummary,
  DaemonGitWorktreeTerminalPrState,
} from '@qwen-code/sdk/daemon';
import {
  resolveContainedWorktreeRoot,
  tryReadRuntimeWorktreeRoot,
} from '../server/worktree-root.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { workspaceChatsDirs } from '../workspace-runtime-storage.js';

const WORKTREE_SIDECAR_SUFFIX = '.worktree.json';
const PR_SIDECAR_SUFFIX = '.pr.json';
const TRANSCRIPT_SUFFIX = '.jsonl';
const SIDECAR_SESSION_ID = /^[0-9a-fA-F-]{32,36}$/;
const SIDECAR_READ_CONCURRENCY = 16;

interface PrLike {
  state?: 'open' | 'merged' | 'closed';
  source?: string;
}

interface SessionFact {
  sessionId: string;
  workspaceCwd: string;
  isArchived: boolean;
  isRunning: boolean;
  title?: string;
  activityAt?: string;
  activityMs: number | null;
  prs: readonly PrLike[];
}

interface IndexedWorktree {
  entry: GitWorktreeEntry;
  realPath: string;
  realKey: string;
}

interface WorkspaceMatchCandidate {
  workspaceCwd: string;
  exact: boolean;
  isCurrent: boolean;
  isInternal: boolean;
}

export interface WorktreeOwnershipInfo {
  isWorkspace: boolean;
  ownerWorkspaceCwd?: string;
  slug?: string;
  sessionSummary: DaemonGitWorktreeSessionSummary;
}

function normalizePathKey(target: string): string {
  const normalized = path.normalize(target);
  const root = path.parse(normalized).root;
  const trimmed =
    normalized.length > root.length && normalized.endsWith(path.sep)
      ? normalized.slice(0, -1)
      : normalized;
  return process.platform === 'win32' || process.platform === 'darwin'
    ? trimmed.toLowerCase()
    : trimmed;
}

function staysInside(relative: string): boolean {
  if (path.isAbsolute(relative)) return false;
  return relative.split(path.sep)[0] !== '..';
}

function relativeInside(base: string, target: string): string | null {
  const rel = path.relative(normalizePathKey(base), normalizePathKey(target));
  if (!staysInside(rel)) return null;
  return rel;
}

function parseIsoMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function pickLaterTimestamp(...candidates: Array<string | undefined>): {
  iso?: string;
  ms: number | null;
} {
  let bestIso: string | undefined;
  let bestMs: number | null = null;
  for (const candidate of candidates) {
    const ms = parseIsoMs(candidate);
    if (ms !== null && (bestMs === null || ms > bestMs)) {
      bestMs = ms;
      bestIso = candidate;
    }
  }
  return { iso: bestIso, ms: bestMs };
}

function isLiveSessionRunning(session: BridgeSessionSummary): boolean {
  return (
    session.hasActivePrompt === true ||
    (session.pendingPromptCount ?? 0) > 0 ||
    session.activeWorkState === 'active' ||
    session.hasRunningBackgroundTasks === true ||
    Boolean(session.backgroundTurn) ||
    session.isWaitingForPermission === true ||
    session.isWaitingForUserQuestion === true ||
    (session.pendingInteractionCount ?? 0) > 0
  );
}

function isAcceptedSessionId(id: string): boolean {
  return isValidSessionId(id) || SIDECAR_SESSION_ID.test(id);
}

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const workers = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (index < items.length) {
        const current = items[index++];
        if (current !== undefined) {
          await worker(current);
        }
      }
    }),
  );
}

function selectPreferredWorkspaceOwner(
  candidates: readonly WorkspaceMatchCandidate[],
): string | undefined {
  if (candidates.length === 0) return undefined;
  const sorted = [...candidates].sort((a, b) => {
    if (a.isInternal !== b.isInternal) return a.isInternal ? 1 : -1;
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return a.workspaceCwd.localeCompare(b.workspaceCwd);
  });
  return sorted[0]?.workspaceCwd;
}

function aggregatePrState(facts: readonly SessionFact[]): {
  terminalPrState?: DaemonGitWorktreeTerminalPrState;
  hasOpenPr?: boolean;
} {
  const allPrs: PrLike[] = [];
  for (const fact of facts) {
    for (const pr of fact.prs) {
      allPrs.push(pr);
    }
  }
  if (allPrs.length === 0) return {};
  const ownedPrs = allPrs.filter((pr) => pr.source !== 'review');
  const relevant = ownedPrs.length > 0 ? ownedPrs : allPrs;
  if (relevant.some((pr) => pr.state === 'open')) {
    return { hasOpenPr: true };
  }
  let hasMerged = false;
  for (const pr of relevant) {
    if (pr.state === 'merged') {
      hasMerged = true;
    } else if (pr.state !== 'closed') {
      return {};
    }
  }
  return { terminalPrState: hasMerged ? 'merged' : 'closed' };
}

function buildSessionSummary(
  facts: readonly SessionFact[],
  currentWorkspaceCwd: string,
): DaemonGitWorktreeSessionSummary {
  if (facts.length === 0) {
    return {
      totalCount: 0,
      activeCount: 0,
      archivedCount: 0,
      runningCount: 0,
    };
  }

  let activeCount = 0;
  let archivedCount = 0;
  let runningCount = 0;
  const activeWorkspaces = new Set<string>();
  let latestActivityAt: string | undefined;
  let latestActivityMs: number | null = null;

  for (const fact of facts) {
    if (fact.isArchived) {
      archivedCount += 1;
    } else {
      activeCount += 1;
      activeWorkspaces.add(fact.workspaceCwd);
    }
    if (fact.isRunning) {
      runningCount += 1;
    }
    if (
      fact.activityMs !== null &&
      fact.activityAt !== undefined &&
      (latestActivityMs === null || fact.activityMs > latestActivityMs)
    ) {
      latestActivityMs = fact.activityMs;
      latestActivityAt = fact.activityAt;
    }
  }

  const ranked = [...facts].sort((a, b) => {
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
    if (a.activityMs !== b.activityMs) {
      if (a.activityMs === null) return 1;
      if (b.activityMs === null) return -1;
      return b.activityMs - a.activityMs;
    }
    const aIsCurrent = a.workspaceCwd === currentWorkspaceCwd;
    const bIsCurrent = b.workspaceCwd === currentWorkspaceCwd;
    if (aIsCurrent !== bIsCurrent) return aIsCurrent ? -1 : 1;
    return a.sessionId.localeCompare(b.sessionId);
  });
  const primary = ranked[0]!;
  const prAggregate = aggregatePrState(facts);
  const activeWorkspaceCwds =
    activeWorkspaces.size > 0 ? [...activeWorkspaces].sort() : undefined;

  return {
    totalCount: facts.length,
    activeCount,
    archivedCount,
    runningCount,
    ...(activeWorkspaceCwds ? { activeWorkspaceCwds } : {}),
    primarySessionId: primary.sessionId,
    primarySessionWorkspaceCwd: primary.workspaceCwd,
    ...(primary.title ? { primarySessionTitle: primary.title } : {}),
    ...(latestActivityAt ? { latestActivityAt } : {}),
    ...(prAggregate.terminalPrState
      ? { terminalPrState: prAggregate.terminalPrState }
      : {}),
    ...(prAggregate.hasOpenPr ? { hasOpenPr: true } : {}),
  };
}

async function readChatsDirectoryIndex(chatsDir: string): Promise<{
  fileNames: Set<string>;
  worktreeSidecars: Array<{ sessionId: string; filePath: string }>;
}> {
  const fileNames = new Set<string>();
  const worktreeSidecars: Array<{ sessionId: string; filePath: string }> = [];
  let dirents;
  try {
    dirents = await fsPromises.readdir(chatsDir, { withFileTypes: true });
  } catch {
    return { fileNames, worktreeSidecars };
  }
  for (const dirent of dirents) {
    if (dirent.isDirectory()) continue;
    fileNames.add(dirent.name);
    if (
      !dirent.isSymbolicLink() &&
      dirent.isFile() &&
      dirent.name.endsWith(WORKTREE_SIDECAR_SUFFIX)
    ) {
      const sessionId = dirent.name.slice(0, -WORKTREE_SIDECAR_SUFFIX.length);
      if (isAcceptedSessionId(sessionId)) {
        worktreeSidecars.push({
          sessionId,
          filePath: path.join(chatsDir, dirent.name),
        });
      }
    }
  }
  return { fileNames, worktreeSidecars };
}

async function readSessionAuxSidecars(options: {
  chatsDir: string;
  fileNames: ReadonlySet<string>;
  sessionId: string;
  live?: BridgeSessionSummary;
  fallbackStatPath?: string;
}): Promise<{
  title?: string;
  prs: readonly PrLike[];
  activityAt?: string;
  activityMs: number | null;
}> {
  const { chatsDir, fileNames, sessionId, live, fallbackStatPath } = options;
  const liveTitle = live?.displayName?.trim() || undefined;
  const needTitle = liveTitle === undefined;
  const needPrs = live?.prs === undefined;

  const titleName = `${sessionId}${SESSION_TITLE_SIDECAR_SUFFIX}`;
  const prName = `${sessionId}${PR_SIDECAR_SUFFIX}`;
  const promptTimeName = `${sessionId}${SESSION_PROMPT_TIME_SIDECAR_SUFFIX}`;
  const transcriptName = `${sessionId}${TRANSCRIPT_SUFFIX}`;

  const [titleSidecar, diskPrs, promptTimeSidecar] = await Promise.all([
    needTitle && fileNames.has(titleName)
      ? readSessionTitleSidecarAsync(path.join(chatsDir, titleName)).catch(
          () => undefined,
        )
      : Promise.resolve(undefined),
    needPrs && fileNames.has(prName)
      ? readSessionPrs(path.join(chatsDir, prName)).catch(() => null)
      : Promise.resolve(null),
    fileNames.has(promptTimeName)
      ? readSessionPromptTimeSidecarAsync(
          path.join(chatsDir, promptTimeName),
        ).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  const liveTime = pickLaterTimestamp(
    live?.recencyAt,
    live?.lastUserPromptAt,
    live?.updatedAt,
    live?.createdAt,
  );
  let activity = pickLaterTimestamp(
    liveTime.iso,
    promptTimeSidecar?.lastUserPromptAt ?? undefined,
    promptTimeSidecar?.lastUpdated,
  );

  if (activity.ms === null) {
    const statTarget = fileNames.has(transcriptName)
      ? path.join(chatsDir, transcriptName)
      : fallbackStatPath;
    if (statTarget) {
      try {
        const stat = await fsPromises.stat(statTarget);
        const mtimeIso = stat.mtime.toISOString();
        activity = pickLaterTimestamp(mtimeIso);
      } catch {
        // Best-effort fallback only.
      }
    }
  }

  return {
    title: liveTitle ?? (titleSidecar?.displayName?.trim() || undefined),
    prs: live?.prs ?? diskPrs ?? [],
    activityAt: activity.iso,
    activityMs: activity.ms,
  };
}

/**
 * Resolves multi-workspace `isWorkspace`, `ownerWorkspaceCwd`, managed `slug`,
 * and authoritative cross-workspace + active/archived `sessionSummary` for every
 * entry returned by `GET /workspaces/:workspace/git/worktrees`.
 */
export async function resolveWorktreesOwnership(options: {
  entries: readonly GitWorktreeEntry[];
  currentRuntime: WorkspaceRuntime;
  workspaceRegistry: WorkspaceRegistry;
}): Promise<Map<string, WorktreeOwnershipInfo>> {
  const { entries, currentRuntime, workspaceRegistry } = options;
  const result = new Map<string, WorktreeOwnershipInfo>();
  if (entries.length === 0) return result;

  const realpathCache = new Map<string, Promise<string>>();
  const cachedRealpath = (target: string): Promise<string> => {
    let pending = realpathCache.get(target);
    if (!pending) {
      pending = realpathOnDiskOrSelfAsync(target);
      realpathCache.set(target, pending);
    }
    return pending;
  };

  const [indexed, currentRealPath] = await Promise.all([
    Promise.all(
      entries.map(async (entry): Promise<IndexedWorktree> => {
        const realPath = await cachedRealpath(entry.path);
        return {
          entry,
          realPath,
          realKey: normalizePathKey(realPath),
        };
      }),
    ),
    cachedRealpath(currentRuntime.workspaceCwd),
  ]);
  const currentRealKey = normalizePathKey(currentRealPath);

  const entryByRealKey = new Map<string, IndexedWorktree>();
  for (const item of indexed) {
    entryByRealKey.set(item.realKey, item);
  }
  const entriesByDepthDesc = [...indexed].sort(
    (a, b) => b.realKey.length - a.realKey.length,
  );

  // 1. Registered workspace ownership (matches POST /remove's listAllEntries guard).
  const isWorkspaceByPath = new Map<string, boolean>();
  const workspaceCandidatesByPath = new Map<
    string,
    WorkspaceMatchCandidate[]
  >();
  const nestedWorkspaceByPath = new Map<string, string>();
  const allEntries: readonly WorkspaceEntry[] =
    workspaceRegistry.listAllEntries();

  await Promise.all(
    allEntries.map(async (reg) => {
      const realRegCwd = await cachedRealpath(reg.workspaceCwd);
      const isCurrent = normalizePathKey(realRegCwd) === currentRealKey;
      let deepestAssigned = false;
      for (const item of entriesByDepthDesc) {
        const rel = relativeInside(item.realPath, realRegCwd);
        if (rel === null) continue;
        if (!deepestAssigned) {
          deepestAssigned = true;
          isWorkspaceByPath.set(item.entry.path, true);
          let list = workspaceCandidatesByPath.get(item.entry.path);
          if (!list) {
            list = [];
            workspaceCandidatesByPath.set(item.entry.path, list);
          }
          list.push({
            workspaceCwd: reg.workspaceCwd,
            exact: rel === '',
            isCurrent,
            isInternal: reg.internal,
          });
        } else if (!item.entry.isMain) {
          // Non-main outer worktree enclosing a nested registered workspace is
          // also refused by POST /remove; mark isWorkspace so UI protects it.
          isWorkspaceByPath.set(item.entry.path, true);
          if (!nestedWorkspaceByPath.has(item.entry.path)) {
            nestedWorkspaceByPath.set(item.entry.path, reg.workspaceCwd);
          }
        }
      }
    }),
  );

  // 2. Gather live bridge sessions across ALL managed runtimes (in-memory only)
  // and identify all sibling runtimes sharing this Git repository.
  const managedRuntimes = workspaceRegistry.listManaged();
  const internalWorkspaceCwds = new Set(
    allEntries.filter((entry) => entry.internal).map((e) => e.workspaceCwd),
  );
  const liveByRuntime = new Map<
    WorkspaceRuntime,
    Map<string, BridgeSessionSummary>
  >();
  const repoRuntimes = new Map<string, WorkspaceRuntime>();
  repoRuntimes.set(currentRuntime.workspaceCwd, currentRuntime);

  await Promise.all(
    managedRuntimes.map(async (rt) => {
      const realRtCwd = await cachedRealpath(rt.workspaceCwd);
      let sharesRepo = normalizePathKey(realRtCwd) === currentRealKey;
      if (!sharesRepo) {
        for (const item of entriesByDepthDesc) {
          if (relativeInside(item.realPath, realRtCwd) !== null) {
            sharesRepo = true;
            break;
          }
        }
      }

      const liveList =
        rt.bridge?.listWorkspaceSessions?.(rt.workspaceCwd) ?? [];
      const liveMap = new Map<string, BridgeSessionSummary>();
      for (const live of liveList) {
        liveMap.set(live.sessionId, live);
        if (!sharesRepo && live.worktree?.path) {
          const wtReal = await cachedRealpath(live.worktree.path);
          if (entryByRealKey.has(normalizePathKey(wtReal))) {
            sharesRepo = true;
          }
        }
      }
      liveByRuntime.set(rt, liveMap);
      if (sharesRepo) {
        repoRuntimes.set(rt.workspaceCwd, rt);
      }
    }),
  );

  // 3. Managed worktree root resolution across same-repo non-internal workspaces.
  const managedRoots: Array<{
    workspaceCwd: string;
    realManagedDir: string;
    realManagedKey: string;
    isCurrent: boolean;
  }> = [];

  await Promise.all(
    [...repoRuntimes.values()].map(async (rt) => {
      if (internalWorkspaceCwds.has(rt.workspaceCwd)) return;
      const parsedRoot = tryReadRuntimeWorktreeRoot(rt);
      if (!parsedRoot) return;
      let managedDir: string;
      try {
        managedDir = resolveContainedWorktreeRoot(rt.workspaceCwd, parsedRoot);
      } catch {
        return;
      }
      const realManagedDir = await cachedRealpath(managedDir);
      managedRoots.push({
        workspaceCwd: rt.workspaceCwd,
        realManagedDir,
        realManagedKey: normalizePathKey(realManagedDir),
        isCurrent:
          normalizePathKey(await cachedRealpath(rt.workspaceCwd)) ===
          currentRealKey,
      });
    }),
  );

  const managedMatchByPath = new Map<
    string,
    { ownerWorkspaceCwd: string; slug: string }
  >();
  for (const item of indexed) {
    let best:
      | {
          ownerWorkspaceCwd: string;
          slug: string;
          depth: number;
          isCurrent: boolean;
        }
      | undefined;
    for (const root of managedRoots) {
      const normRel = relativeInside(root.realManagedDir, item.realPath);
      if (!normRel) continue;
      const rawRel = path.relative(root.realManagedDir, item.realPath);
      const slug = (rawRel && staysInside(rawRel) ? rawRel : normRel).split(
        path.sep,
      )[0];
      if (!slug) continue;
      const depth = root.realManagedKey.length;
      if (
        !best ||
        depth > best.depth ||
        (depth === best.depth && root.isCurrent && !best.isCurrent)
      ) {
        best = {
          ownerWorkspaceCwd: root.workspaceCwd,
          slug,
          depth,
          isCurrent: root.isCurrent,
        };
      }
    }
    if (best) {
      managedMatchByPath.set(item.entry.path, {
        ownerWorkspaceCwd: best.ownerWorkspaceCwd,
        slug: best.slug,
      });
    }
  }

  // 4. Scan active + archived worktree sidecars & merge live state for every
  // sibling runtime sharing this repository.
  const factsByWorktreePath = new Map<string, SessionFact[]>();
  const addFact = (worktreePath: string, fact: SessionFact) => {
    let list = factsByWorktreePath.get(worktreePath);
    if (!list) {
      list = [];
      factsByWorktreePath.set(worktreePath, list);
    }
    list.push(fact);
  };

  await Promise.all(
    [...repoRuntimes.values()].map(async (rt) => {
      const liveMap = liveByRuntime.get(rt) ?? new Map();
      const seenSessionIds = new Set<string>();
      const [activeChatsDir, archivedChatsDir] = workspaceChatsDirs(rt);
      const [activeIndex, archivedIndex] = await Promise.all([
        readChatsDirectoryIndex(activeChatsDir),
        readChatsDirectoryIndex(archivedChatsDir),
      ]);

      const scanState = async (
        state: 'active' | 'archived',
        chatsDir: string,
        dirIndex: {
          fileNames: Set<string>;
          worktreeSidecars: Array<{ sessionId: string; filePath: string }>;
        },
      ) => {
        await runBounded(
          dirIndex.worktreeSidecars,
          SIDECAR_READ_CONCURRENCY,
          async ({ sessionId, filePath }) => {
            if (seenSessionIds.has(sessionId)) return;
            const live = liveMap.get(sessionId);
            // Ignore orphan sidecars without a transcript unless still live in memory.
            if (
              !live &&
              !dirIndex.fileNames.has(`${sessionId}${TRANSCRIPT_SUFFIX}`)
            ) {
              return;
            }
            const record = await readWorktreeSession(filePath).catch(
              () => null,
            );
            if (!record?.worktreePath) return;
            const wtReal = await cachedRealpath(record.worktreePath);
            const matched = entryByRealKey.get(normalizePathKey(wtReal));
            if (!matched) return;

            seenSessionIds.add(sessionId);
            const aux = await readSessionAuxSidecars({
              chatsDir,
              fileNames: dirIndex.fileNames,
              sessionId,
              live,
              fallbackStatPath: filePath,
            });
            addFact(matched.entry.path, {
              sessionId,
              workspaceCwd: rt.workspaceCwd,
              isArchived: live ? false : state === 'archived',
              isRunning: live ? isLiveSessionRunning(live) : false,
              title: aux.title,
              activityAt: aux.activityAt,
              activityMs: aux.activityMs,
              prs: aux.prs,
            });
          },
        );
      };

      // Active first so a session present in both active and archived resolves as active.
      await scanState('active', activeChatsDir, activeIndex);
      await scanState('archived', archivedChatsDir, archivedIndex);

      // Include live-only sessions whose worktree path is known in memory even
      // before a `.worktree.json` sidecar exists on disk.
      for (const live of liveMap.values()) {
        if (seenSessionIds.has(live.sessionId) || !live.worktree?.path)
          continue;
        const wtReal = await cachedRealpath(live.worktree.path);
        const matched = entryByRealKey.get(normalizePathKey(wtReal));
        if (!matched) continue;
        seenSessionIds.add(live.sessionId);
        const aux = await readSessionAuxSidecars({
          chatsDir: activeChatsDir,
          fileNames: activeIndex.fileNames,
          sessionId: live.sessionId,
          live,
        });
        addFact(matched.entry.path, {
          sessionId: live.sessionId,
          workspaceCwd: rt.workspaceCwd,
          isArchived: false,
          isRunning: isLiveSessionRunning(live),
          title: aux.title,
          activityAt: aux.activityAt,
          activityMs: aux.activityMs,
          prs: aux.prs,
        });
      }
    }),
  );

  // Also check live sessions in non-repo runtimes that entered a worktree via
  // sidecar without populating `live.worktree.path`.
  await Promise.all(
    managedRuntimes.map(async (rt) => {
      if (repoRuntimes.has(rt.workspaceCwd)) return;
      const liveMap = liveByRuntime.get(rt);
      if (!liveMap || liveMap.size === 0) return;
      const [activeChatsDir] = workspaceChatsDirs(rt);
      for (const live of liveMap.values()) {
        if (live.worktree?.path || !isAcceptedSessionId(live.sessionId)) {
          continue;
        }
        const sidecarPath = path.join(
          activeChatsDir,
          `${live.sessionId}${WORKTREE_SIDECAR_SUFFIX}`,
        );
        const record = await readWorktreeSession(sidecarPath).catch(() => null);
        if (!record?.worktreePath) continue;
        const wtReal = await cachedRealpath(record.worktreePath);
        const matched = entryByRealKey.get(normalizePathKey(wtReal));
        if (!matched) continue;
        const liveTime = pickLaterTimestamp(
          live.recencyAt,
          live.lastUserPromptAt,
          live.updatedAt,
          live.createdAt,
        );
        addFact(matched.entry.path, {
          sessionId: live.sessionId,
          workspaceCwd: rt.workspaceCwd,
          isArchived: false,
          isRunning: isLiveSessionRunning(live),
          title: live.displayName?.trim() || undefined,
          activityAt: liveTime.iso,
          activityMs: liveTime.ms,
          prs: live.prs ?? [],
        });
      }
    }),
  );

  // 5. Assemble final ownership record per listed worktree.
  for (const item of indexed) {
    const wtPath = item.entry.path;
    const isWorkspace = isWorkspaceByPath.get(wtPath) === true;
    const registeredOwnerCwd = selectPreferredWorkspaceOwner(
      workspaceCandidatesByPath.get(wtPath) ?? [],
    );
    const managed = managedMatchByPath.get(wtPath);
    const facts = factsByWorktreePath.get(wtPath) ?? [];
    const sessionSummary = buildSessionSummary(
      facts,
      currentRuntime.workspaceCwd,
    );
    const ownerWorkspaceCwd =
      registeredOwnerCwd ??
      managed?.ownerWorkspaceCwd ??
      sessionSummary.primarySessionWorkspaceCwd ??
      nestedWorkspaceByPath.get(wtPath);

    result.set(wtPath, {
      isWorkspace,
      ...(ownerWorkspaceCwd !== undefined ? { ownerWorkspaceCwd } : {}),
      ...(managed?.slug ? { slug: managed.slug } : {}),
      sessionSummary,
    });
  }

  return result;
}
