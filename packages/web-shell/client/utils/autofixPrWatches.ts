/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonAutofixPrWatch,
  DaemonAutofixPrWatchList,
} from '../daemon/workspace/types';

/** What the prompt of a watch's scheduled task names (`qwen autofix-pr
 * schedule` writes `Run /autofix-pr tick <owner>/<repo>#<n> [--task <id>]…`). */
export interface AutofixPrTick {
  /** `<owner>/<repo>`. */
  repo: string;
  pr: number;
  task?: string;
}

const TICK_RE =
  /^Run \/autofix-pr tick ([\w.-]+\/[\w.-]+)#([1-9]\d{0,9})(?: --task ([0-9a-f]{12}))?(?=\s|$)/;

export function parseAutofixPrTick(prompt: string): AutofixPrTick | null {
  const match = TICK_RE.exec(prompt);
  if (!match) return null;
  const pr = Number(match[2]);
  if (!Number.isSafeInteger(pr)) return null;
  return {
    repo: match[1]!,
    pr,
    ...(match[3] ? { task: match[3] } : {}),
  };
}

/**
 * The watch a scheduled task drives, among the watches of its workspace's
 * clone. `stale` as the task's gate judges it: the watch ended, records no
 * task where the task has an id, or records another task — one a later
 * `schedule` replaced. Such a task stops at its next fire.
 */
export function watchOfTask(
  prompt: string,
  watches: readonly DaemonAutofixPrWatch[] | undefined,
): { watch: DaemonAutofixPrWatch; stale: boolean } | null {
  const tick = parseAutofixPrTick(prompt);
  if (!tick || !watches) return null;
  const watch = watches.find(
    (candidate) =>
      candidate.pr === tick.pr &&
      candidate.repo.toLowerCase() === tick.repo.toLowerCase(),
  );
  if (!watch) return null;
  const recorded = watch.watch?.task;
  return {
    watch,
    stale:
      watch.ended !== null ||
      (tick.task !== undefined && watch.watch === null) ||
      // A task with no id predates task ids: once one is recorded, it is
      // not the one recorded either.
      (recorded !== undefined && recorded !== tick.task),
  };
}

export function findWatchCronOwners(
  taskLists: ReadonlyArray<{
    cwd?: string;
    tasks?: ReadonlyArray<{
      enabled?: boolean;
      prompt: string;
      sessionId?: string | null;
    }> | null;
  } | null>,
  watch: DaemonAutofixPrWatch,
): Array<{ sessionId: string; cwd?: string }> {
  const owners: Array<{ sessionId: string; cwd?: string }> = [];
  for (const list of taskLists) {
    if (!list || !Array.isArray(list.tasks)) continue;
    for (const task of list.tasks) {
      if (task.enabled === false) continue;
      const match = watchOfTask(task.prompt, [watch]);
      if (
        match &&
        !match.stale &&
        task.sessionId &&
        task.sessionId === watch.session
      ) {
        owners.push({ sessionId: task.sessionId, cwd: list.cwd });
      }
    }
  }
  return owners;
}

/** Where a watch is, the first that holds in this order. */
export type AutofixPrWatchPhase =
  /** The gate saw the PR merged or closed: only a cleanup is left. */
  | 'merged'
  | 'closed'
  /** A `cleanup` that kept the worktree ended it. */
  | 'ended'
  /** No task drives it: a `--once` check's state, or a watch whose
   * scheduling did not finish. */
  | 'unscheduled'
  /** A fix agent works in the background, or its round has yet to claim it. */
  | 'fixing'
  /** A background fix its session left behind: the next round redoes it. */
  | 'abandonedFix'
  /** Its gate checked the PR within two intervals. */
  | 'watching'
  /** No check that recent: its session is gone or not running its task. */
  | 'idle';

export function watchPhase(watch: DaemonAutofixPrWatch): AutofixPrWatchPhase {
  if (watch.stopped) return watch.stopped;
  if (watch.ended) return 'ended';
  if (watch.health === 'completed') return 'ended';
  if (watch.health === 'fixing') return 'fixing';
  if (watch.health === 'initializing' || watch.health === 'watching') {
    return watch.fix?.fresh ? 'fixing' : 'watching';
  }
  if (
    isRecoverableAutofixWatchHealth(watch.health) ||
    watch.health === 'paused' ||
    watch.health === 'needs_human'
  ) {
    return watch.fix?.fresh ? 'fixing' : 'idle';
  }
  if (!watch.watch) return 'unscheduled';
  if (watch.fix?.fresh) return 'fixing';
  if (watch.fix) return 'abandonedFix';
  return watch.checkedRecently ? 'watching' : 'idle';
}

export type AutofixPrWatchHealth = NonNullable<DaemonAutofixPrWatch['health']>;

export function isRecoverableAutofixWatchHealth(
  health: AutofixPrWatchHealth | undefined,
): boolean {
  return health === 'stalled' || health === 'degraded';
}

export function resolveConfirmedNativeWatchOwnerCwd(
  watch: DaemonAutofixPrWatch,
  listRoot: string | undefined,
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>,
  workspaces: ReadonlyArray<{
    id: string;
    cwd?: string;
    trusted?: boolean;
    primary?: boolean;
  }>,
  keyForWorkspaceId: (id: string | undefined) => string,
): string | undefined {
  const prKey = watchPrUrlKey(watch);
  if (
    !prKey ||
    !watch.nativeWorkspaceId?.trim() ||
    !watch.session.trim() ||
    !watch.watch?.task?.trim() ||
    !listRoot
  ) {
    return undefined;
  }
  const matches = workspaces.filter((ws) => ws.id === watch.nativeWorkspaceId);
  const ws = matches.length === 1 ? matches[0] : undefined;
  if (
    !ws?.trusted ||
    !ws.cwd ||
    workspaces.filter((w) => w.cwd === ws.cwd).length !== 1
  ) {
    return undefined;
  }
  const ownList = lists.get(keyForWorkspaceId(ws.primary ? undefined : ws.id));
  const candidates = ownList?.watches.filter((w) => watchPrUrlKey(w) === prKey);
  const candidate = candidates?.length === 1 ? candidates[0] : undefined;
  if (
    ownList?.available &&
    ownList.root === listRoot &&
    candidate?.nativeWorkspaceId === ws.id &&
    candidate.session === watch.session &&
    candidate.host === watch.host &&
    candidate.repo === watch.repo &&
    candidate.pr === watch.pr &&
    candidate.watch?.task === watch.watch.task
  ) {
    return ws.cwd;
  }
  return undefined;
}

/** What stops a watch in the session that owns it, as a user types it. */
export function stopCommand(watch: Pick<DaemonAutofixPrWatch, 'pr'>): string {
  return `/autofix-pr stop ${watch.pr}`;
}

/** What resumes an existing watch in the current session, as a user types it. */
export function resumeCommand(watch: Pick<DaemonAutofixPrWatch, 'pr'>): string {
  return `/autofix-pr resume ${watch.pr}`;
}

/** Allowed `--every` intervals accepted by `qwen autofix-pr schedule` (minutes). */
export const AUTOFIX_PR_WATCH_INTERVALS = [1, 2, 5, 10, 15, 30, 60] as const;

export const DEFAULT_AUTOFIX_PR_WATCH_EVERY = 2;

export function isValidAutofixPrWatchInterval(minutes: number): boolean {
  return (
    Number.isInteger(minutes) &&
    (AUTOFIX_PR_WATCH_INTERVALS as readonly number[]).includes(minutes)
  );
}

export type AutofixPrStartMode = 'watch' | 'once';

export interface AutofixPrStartOptions {
  pr: string | number;
  mode?: AutofixPrStartMode;
  /** Restart an existing in-place watch as a scheduled watch (`--in-place --watch`). */
  inPlaceWatch?: boolean;
  /** Polling interval in minutes (watch mode only; must be in `AUTOFIX_PR_WATCH_INTERVALS`). */
  every?: number;
  /** Suppress public PR comments (`--no-reply`). */
  noReply?: boolean;
  /** Keep fixed review threads open (`--no-resolve`). */
  noResolve?: boolean;
  /** Optional guidance appended to the command. */
  instructions?: string;
}

/** Build the `/autofix-pr …` slash command for starting or re-starting a PR fix. */
export function buildAutofixPrStartCommand(
  options: AutofixPrStartOptions,
): string {
  const target = String(options.pr).trim();
  const parts = ['/autofix-pr', target];
  if (options.inPlaceWatch) {
    parts.push('--in-place', '--watch');
    if (
      options.every !== undefined &&
      isValidAutofixPrWatchInterval(options.every)
    ) {
      parts.push('--every', String(options.every));
    }
  } else {
    const mode = options.mode ?? 'watch';
    if (mode === 'once') {
      parts.push('--once');
    } else if (
      options.every !== undefined &&
      isValidAutofixPrWatchInterval(options.every)
    ) {
      parts.push('--every', String(options.every));
    }
  }
  if (options.noReply) {
    parts.push('--no-reply');
  }
  if (options.noResolve) {
    parts.push('--no-resolve');
  }
  const instructions = options.instructions?.replace(/\s+/g, ' ').trim();
  if (instructions) {
    parts.push(instructions);
  }
  return parts.join(' ');
}

/**
 * Build the restart command for an existing `ended` or `unscheduled` watch,
 * preserving `--in-place --watch` for in-place watches plus any recorded
 * interval (`--every`), reply/resolve opt-outs (`--no-reply`, `--no-resolve`),
 * and instructions — falling back to `lastWatch` preserved across `cleanup`.
 */
export function buildAutofixPrRestartCommand(
  watch: Pick<
    DaemonAutofixPrWatch,
    'url' | 'pr' | 'inPlace' | 'watch' | 'lastWatch'
  >,
): string {
  const config = watch.watch ?? watch.lastWatch;
  return buildAutofixPrStartCommand({
    pr: watch.url || watch.pr,
    ...(watch.inPlace ? { inPlaceWatch: true } : {}),
    ...(config && config.every !== DEFAULT_AUTOFIX_PR_WATCH_EVERY
      ? { every: config.every }
      : {}),
    ...(config && config.reply === false ? { noReply: true } : {}),
    ...(config && config.resolve === false ? { noResolve: true } : {}),
    ...(config?.instructions ? { instructions: config.instructions } : {}),
  });
}

/** Normalize an optional workspace cwd, treating empty/whitespace strings as absent. */
export function nonEmptyCwd(cwd?: string): string | undefined {
  const trimmed = cwd?.trim();
  return trimmed ? trimmed : undefined;
}

const PR_URL_PATH_RE = /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?=[/.]|$)/i;
const BARE_PR_NUMBER_RE = /^#?([1-9]\d*)$/;

export function canonicalKey(key: string) {
  return key
    .replace(/^([^/:]+)\.(?=[:/])/, '$1')
    .replace(/^www\.github\.com\//, 'github.com/');
}

/**
 * Canonical `host/owner/repo#number` key for a GitHub-style pull request URL.
 * Returns null for non-http(s) URLs or paths that do not name a PR.
 */
export function normalizePrUrlKey(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const match = PR_URL_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const pr = Number(match[3]);
  if (!Number.isSafeInteger(pr)) return null;
  return `${parsed.host.toLowerCase()}/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${pr}`;
}

const PR_KEY_HOST_RE = /^([^/#\s]+)\/([^/#\s]+)\/([^/#\s]+)#([1-9]\d*)$/;
const PR_KEY_SHORT_RE = /^([^/#\s]+)\/([^/#\s]+)#([1-9]\d*)$/;

export interface AutofixPrKeyParts {
  host: string;
  repo: string;
  number: number;
}

/** Parse an anchored `host/owner/repo#number` or `owner/repo#number` key. */
export function parseAutofixPrKeyParts(
  prKey: string,
): AutofixPrKeyParts | null {
  const trimmed = prKey.trim();
  if (!trimmed) return null;
  const hostMatch = PR_KEY_HOST_RE.exec(trimmed);
  if (hostMatch) {
    const number = Number(hostMatch[4]);
    if (!Number.isSafeInteger(number)) return null;
    return {
      host: hostMatch[1]!,
      repo: `${hostMatch[2]!}/${hostMatch[3]!}`,
      number,
    };
  }
  const shortMatch = PR_KEY_SHORT_RE.exec(trimmed);
  if (shortMatch) {
    const number = Number(shortMatch[3]);
    if (!Number.isSafeInteger(number)) return null;
    return {
      host: 'github.com',
      repo: `${shortMatch[1]!}/${shortMatch[2]!}`,
      number,
    };
  }
  return null;
}

/** Canonical `host/owner/repo#number` key for a PR key, or null if invalid. */
export function canonicalizeAutofixPrKey(prKey: string): string | null {
  const parts = parseAutofixPrKeyParts(prKey);
  return parts
    ? `${parts.host.toLowerCase()}/${parts.repo.toLowerCase()}#${parts.number}`
    : null;
}

/** Derive a PR URL from a canonical `host/owner/repo#number` or short key. */
export function prKeyToPrUrl(prKey: string): string | undefined {
  const parts = parseAutofixPrKeyParts(prKey);
  if (!parts) return undefined;
  return `https://${parts.host}/${parts.repo}/pull/${parts.number}`;
}

export type ParsedAutofixPrInput =
  | { kind: 'url'; url: string; number: number }
  | { kind: 'number'; number: number };

/** Parse a user-typed PR URL or bare `#N` / `N` PR reference. */
export function parseAutofixPrInput(raw: string): ParsedAutofixPrInput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bare = BARE_PR_NUMBER_RE.exec(trimmed);
  if (bare) {
    const number = Number(bare[1]);
    return Number.isSafeInteger(number) ? { kind: 'number', number } : null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const match = PR_URL_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number)) return null;
  return {
    kind: 'url',
    url: `${parsed.origin}/${match[1]}/${match[2]}/pull/${number}`,
    number,
  };
}

/** Canonical key of a daemon watch entry. */
export function watchPrUrlKey(
  watch: Pick<DaemonAutofixPrWatch, 'url' | 'host' | 'repo' | 'pr'>,
): string | null {
  const fromUrl = watch.url ? normalizePrUrlKey(watch.url) : null;
  if (fromUrl) return fromUrl;
  if (!watch.host || !watch.repo || !Number.isSafeInteger(watch.pr)) {
    return null;
  }
  return `${watch.host.toLowerCase()}/${watch.repo.toLowerCase()}#${watch.pr}`;
}

/** Whether a watch is currently actively running/scheduled. */
export function isWatchActivePhase(phase: AutofixPrWatchPhase): boolean {
  return phase === 'watching' || phase === 'fixing' || phase === 'abandonedFix';
}

/** Whether a PR state allows launching or resuming `/autofix-pr`. */
export function isPrOpenForAutofix(state?: string): boolean {
  return state !== 'merged' && state !== 'closed';
}

export interface IndexedAutofixPrWatch {
  watch: DaemonAutofixPrWatch;
  strictInOtherClone?: boolean;
  cloneHeadMismatch?: boolean;
  phase: AutofixPrWatchPhase;
  workspaceKey: string;
  workspaceCwd?: string;
  /** Clone main worktree reported by the daemon for the winning watch list. */
  listRoot?: string;
  /** Pending `needsHuman` items summed across distinct clones watching this PR. */
  needsHumanCount: number;
  /** Each clone with pending decisions, not just the winning watch. */
  needsHumanByWorkspace?: readonly { cwd?: string; count: number }[];
  /** Distinct clones currently in an active phase for this PR. */
  activeCloneCount: number;
  /** Whether any non-terminal `idle` clone has completed at least one check. */
  idleCheckedOnce: boolean;
}

const PHASE_PRIORITY: Record<AutofixPrWatchPhase, number> = {
  // PR-level terminal states outrank every per-clone live state so a merged or
  // closed PR observed by one clone is never reported as live by a lagging one.
  merged: 9,
  closed: 8,
  fixing: 7,
  watching: 6,
  abandonedFix: 5,
  idle: 4,
  unscheduled: 3,
  ended: 2,
};

function isTerminalWatchPhase(phase: AutofixPrWatchPhase): boolean {
  return phase === 'merged' || phase === 'closed';
}

function watchPendingNeedsHumanCount(watch: DaemonAutofixPrWatch): number {
  if (
    watch.ended !== null ||
    watch.stopped !== null ||
    watch.health === 'completed'
  ) {
    return 0;
  }
  if (watch.health !== undefined) {
    return watch.needsHuman.filter((n) => n.sha === watch.headSha).length;
  }
  return watch.needsHuman.length;
}

/**
 * Index all watches across operable workspaces by canonical PR URL key so
 * every PR surface can look up live watch state in O(1). Linked checkouts
 * sharing the same clone `root` are deduplicated, while independent clones of
 * the same repository retain the higher-priority phase winner and accumulate
 * `needsHumanCount` and `activeCloneCount` across distinct clones (zeroed
 * whenever any clone observes the PR as merged or closed).
 */
export function indexAutofixPrWatches(
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>,
  workspaceCwdByKey?: ReadonlyMap<string, string>,
): ReadonlyMap<string, IndexedAutofixPrWatch> {
  const index = new Map<string, IndexedAutofixPrWatch>();
  const seenClones = new Set<string>();
  for (const [workspaceKey, list] of lists.entries()) {
    const workspaceCwd = nonEmptyCwd(workspaceCwdByKey?.get(workspaceKey));
    const listRoot = nonEmptyCwd(list.root);
    const cloneRoot = listRoot ?? workspaceKey;
    for (const watch of list.watches) {
      const key = watchPrUrlKey(watch);
      if (!key) continue;
      const cloneIdentity = `${cloneRoot}\n${key}`;
      const isNewClone = !seenClones.has(cloneIdentity);
      seenClones.add(cloneIdentity);
      const phase = watchPhase(watch);
      const cloneNeedsHuman = isNewClone
        ? watchPendingNeedsHumanCount(watch)
        : 0;
      const cloneActive = isNewClone && isWatchActivePhase(phase) ? 1 : 0;
      const cloneIdleCheckedOnce = phase === 'idle' && Boolean(watch.lastCheck);
      const existing = index.get(key);
      const needsHumanByWorkspace = existing?.needsHumanByWorkspace ?? [];
      const humanSources = cloneNeedsHuman
        ? [
            ...needsHumanByWorkspace,
            { cwd: workspaceCwd, count: cloneNeedsHuman },
          ]
        : needsHumanByWorkspace;
      if (!existing) {
        const terminal = isTerminalWatchPhase(phase);
        index.set(key, {
          watch,
          phase,
          workspaceKey,
          ...(workspaceCwd ? { workspaceCwd } : {}),
          ...(listRoot ? { listRoot } : {}),
          needsHumanCount: terminal ? 0 : cloneNeedsHuman,
          ...(humanSources.length
            ? { needsHumanByWorkspace: humanSources }
            : {}),
          activeCloneCount: terminal ? 0 : cloneActive,
          idleCheckedOnce: terminal ? false : cloneIdleCheckedOnce,
        });
      } else {
        const winningPhase =
          PHASE_PRIORITY[phase] > PHASE_PRIORITY[existing.phase]
            ? phase
            : existing.phase;
        const terminal = isTerminalWatchPhase(winningPhase);
        const totalNeedsHuman = terminal
          ? 0
          : existing.needsHumanCount + cloneNeedsHuman;
        const totalActiveClones = terminal
          ? 0
          : existing.activeCloneCount + cloneActive;
        const totalIdleCheckedOnce = terminal
          ? false
          : existing.idleCheckedOnce || cloneIdleCheckedOnce;
        const cloneHeadMismatch =
          existing.cloneHeadMismatch ||
          !existing.watch.headSha ||
          !watch.headSha ||
          existing.watch.headSha !== watch.headSha;
        const strictInOtherClone =
          existing.strictInOtherClone ||
          (PHASE_PRIORITY[phase] > PHASE_PRIORITY[existing.phase]
            ? existing.watch.strict === true
            : watch.strict === true);
        if (PHASE_PRIORITY[phase] > PHASE_PRIORITY[existing.phase]) {
          index.set(key, {
            watch,
            phase,
            workspaceKey,
            ...(workspaceCwd ? { workspaceCwd } : {}),
            ...(listRoot ? { listRoot } : {}),
            ...(strictInOtherClone ? { strictInOtherClone } : {}),
            ...(cloneHeadMismatch ? { cloneHeadMismatch } : {}),
            needsHumanCount: totalNeedsHuman,
            ...(humanSources.length
              ? { needsHumanByWorkspace: terminal ? [] : humanSources }
              : {}),
            activeCloneCount: totalActiveClones,
            idleCheckedOnce: totalIdleCheckedOnce,
          });
        } else {
          index.set(key, {
            ...existing,
            ...(strictInOtherClone ? { strictInOtherClone } : {}),
            ...(cloneHeadMismatch ? { cloneHeadMismatch } : {}),
            needsHumanCount: totalNeedsHuman,
            ...(humanSources.length
              ? { needsHumanByWorkspace: terminal ? [] : humanSources }
              : {}),
            activeCloneCount: totalActiveClones,
            idleCheckedOnce: totalIdleCheckedOnce,
          });
        }
      }
    }
  }
  return index;
}

export function findWatchForPr(
  index: ReadonlyMap<string, IndexedAutofixPrWatch>,
  prUrl: string,
): IndexedAutofixPrWatch | undefined {
  const key = normalizePrUrlKey(prUrl);
  return key ? index.get(key) : undefined;
}

export interface OwnAutofixPrWatch {
  watch: DaemonAutofixPrWatch;
  phase: AutofixPrWatchPhase;
}

/**
 * The watch a particular session prepared in its own workspace's watch list,
 * found by canonical PR key. Reading the session's own list rather than the
 * single representative elected by the index avoids both clone election-order
 * dependence and offering a watch belonging to another workspace after a
 * session was moved there.
 */
export function findOwnAutofixPrWatch(
  list: DaemonAutofixPrWatchList | undefined,
  prUrl: string,
  sessionId: string,
): OwnAutofixPrWatch | undefined {
  if (!list?.available) return undefined;
  const key = normalizePrUrlKey(prUrl);
  if (!key || !sessionId) return undefined;
  let best: OwnAutofixPrWatch | undefined;
  for (const watch of list.watches) {
    if (watchPrUrlKey(watch) !== key || watch.session !== sessionId) continue;
    const phase = watchPhase(watch);
    if (!best || PHASE_PRIORITY[phase] > PHASE_PRIORITY[best.phase]) {
      best = { watch, phase };
    }
  }
  return best;
}

export type SessionAutofixPrActionDecision =
  | { kind: 'open'; entry: IndexedAutofixPrWatch }
  | { kind: 'resume'; watch: DaemonAutofixPrWatch; prompt: string }
  | { kind: 'start'; prompt: string };

export interface ResolveSessionAutofixPrActionInput {
  prUrl: string;
  prState?: string;
  sessionId: string;
  /** Workspace cwd of the target session, used with `sessionId` to form the
   * composite session identity when checking whether an unavailable row owns an
   * active watch. */
  sessionWorkspaceCwd?: string;
  /** True when active-route load of this session would fail (archived or worktree removed). */
  sessionUnavailable?: boolean;
  watchIndex: ReadonlyMap<string, IndexedAutofixPrWatch>;
  sessionWatchList: DaemonAutofixPrWatchList | undefined;
  watchStateReady: boolean;
  canStartInWorkspace: boolean;
  /** Global fleet pause blocks targeted resume dispatch as well. */
  fleetPaused?: boolean;
  resolveNativeWatchOwnerCwd?: (
    watch: DaemonAutofixPrWatch,
    listRoot?: string,
  ) => string | undefined;
}

function isSameWatchOwnerSession(
  entry: IndexedAutofixPrWatch,
  ownEntry: OwnAutofixPrWatch | undefined,
  normalizedSessionId: string,
  sessionWorkspaceCwd: string | undefined,
  sessionWatchList: DaemonAutofixPrWatchList | undefined,
): boolean {
  if (entry.watch.session !== normalizedSessionId) return false;
  const entryRoot = nonEmptyCwd(entry.listRoot);
  const sessionRoot = nonEmptyCwd(sessionWatchList?.root);
  if (entryRoot && sessionRoot) {
    return entryRoot === sessionRoot;
  }
  const entryCwd = nonEmptyCwd(entry.workspaceCwd);
  const targetCwd = nonEmptyCwd(sessionWorkspaceCwd);
  if (entryCwd && targetCwd) {
    return entryCwd === targetCwd;
  }
  if (sessionWatchList !== undefined) {
    return ownEntry !== undefined && isWatchActivePhase(ownEntry.phase);
  }
  return true;
}

/**
 * Shared decision for session-owned `/autofix-pr` surfaces (session hover
 * details, chat header details, action sheet details, and session overflow
 * menu). Actionable items dispatch into the target session in place for fresh
 * starts and keep the recorded mode when restarting an existing watch; active
 * watches open the owning session (even from an unavailable row, unless that
 * row itself is the owner).
 */
export function resolveSessionAutofixPrAction({
  prUrl,
  prState,
  sessionId,
  sessionWorkspaceCwd,
  sessionUnavailable = false,
  watchIndex,
  sessionWatchList,
  watchStateReady,
  canStartInWorkspace,
  fleetPaused = false,
  resolveNativeWatchOwnerCwd,
}: ResolveSessionAutofixPrActionInput): SessionAutofixPrActionDecision | null {
  if (!isPrOpenForAutofix(prState)) return null;
  const parsedPrUrl = parseAutofixPrInput(prUrl);
  if (!parsedPrUrl || parsedPrUrl.kind !== 'url') return null;
  // Fail closed when sessionId is absent so callers never fall back to an
  // unbound run against whichever chat happens to be active.
  const normalizedSessionId = sessionId.trim();
  if (!normalizedSessionId) return null;
  const canonicalPrUrl = parsedPrUrl.url;
  const entry = findWatchForPr(watchIndex, canonicalPrUrl);
  // Ownership must come from THIS session's watch in THIS session's workspace
  // list, not from the clone the index elected.
  const ownEntry = findOwnAutofixPrWatch(
    sessionWatchList,
    canonicalPrUrl,
    normalizedSessionId,
  );
  if (entry && isWatchActivePhase(entry.phase)) {
    if (
      sessionUnavailable &&
      isSameWatchOwnerSession(
        entry,
        ownEntry,
        normalizedSessionId,
        sessionWorkspaceCwd,
        sessionWatchList,
      )
    ) {
      return null;
    }
    return { kind: 'open', entry };
  }
  if (entry && (entry.phase === 'merged' || entry.phase === 'closed')) {
    return null;
  }
  if (sessionUnavailable) return null;
  // Somebody else's watch cannot be resumed or restarted from this session.
  // Do not fall back to the index-elected entry.
  if (entry && !ownEntry) return null;
  // Unready watch state (such as a failed refresh that retained stale entries)
  // withholds resume and restart too. A fresh in-place start also requires a
  // git repository (`available: true`) so `prepare` is not rejected on
  // `git rev-parse --show-toplevel`.
  if (!watchStateReady || !sessionWatchList?.available) {
    return null;
  }
  if (!canStartInWorkspace) return null;
  if (ownEntry && ownEntry.phase === 'idle') {
    if (fleetPaused) return null;
    const ownHealth = ownEntry.watch.health;
    if (ownHealth) {
      if (!isRecoverableAutofixWatchHealth(ownHealth)) return null;
      const watchKey = normalizePrUrlKey(ownEntry.watch.url);
      const identity =
        `${ownEntry.watch.host}/${ownEntry.watch.repo}#${ownEntry.watch.pr}`.toLowerCase();
      if (
        !ownEntry.watch.watch?.task ||
        !watchKey ||
        watchKey !== normalizePrUrlKey(canonicalPrUrl) ||
        watchKey !== identity
      ) {
        return null;
      }
      if (ownEntry.watch.nativeWorkspaceId !== undefined) {
        const ownerCwd = resolveNativeWatchOwnerCwd?.(
          ownEntry.watch,
          sessionWatchList?.root,
        );
        if (
          !ownerCwd ||
          nonEmptyCwd(ownerCwd) !== nonEmptyCwd(sessionWorkspaceCwd)
        ) {
          return null;
        }
      }
    }
    return {
      kind: 'resume',
      watch: ownEntry.watch,
      prompt: resumeCommand(ownEntry.watch),
    };
  }
  if (fleetPaused) return null;
  if (ownEntry?.watch.health !== undefined && ownEntry.watch.ended === null)
    return null;
  // A fresh start fixes this session's own checkout in place. Restarting an
  // existing watch keeps its recorded mode and saved options (including
  // `lastWatch` preserved across `cleanup`): an in-place prepare refuses to
  // convert a worktree watch, so forcing it would dead-end.
  const prompt = ownEntry
    ? buildAutofixPrRestartCommand({
        pr: ownEntry.watch.pr,
        url: ownEntry.watch.url || canonicalPrUrl,
        inPlace: ownEntry.watch.inPlace === true,
        watch: ownEntry.watch.watch,
        lastWatch: ownEntry.watch.lastWatch,
      })
    : buildAutofixPrStartCommand({
        pr: canonicalPrUrl,
        inPlaceWatch: true,
      });
  return { kind: 'start', prompt };
}

export type AutofixPrActiveStatus =
  | 'needsHuman'
  | 'fixing'
  | 'retrying'
  | 'watching';

export interface AutofixPrActiveStatusInfo {
  status: AutofixPrActiveStatus;
  needsHumanCount: number;
}

const SESSION_PRIORITY = {
  needsHuman: 6,
  retrying: 5,
  overdue: 4,
  fixing: 3,
  watching: 2,
  pending: 1,
};

type SessionWatchInfo = {
  status: keyof typeof SESSION_PRIORITY;
  needsHumanCount: number;
};

/**
 * Highest-signal status badge for a watch that is either waiting for human
 * input (while not ended/stopped) or actively running.
 */
export function getWatchActiveStatus(
  watch: DaemonAutofixPrWatch,
  phase: AutofixPrWatchPhase = watchPhase(watch),
  needsHumanCountOverride?: number,
): AutofixPrActiveStatusInfo | null {
  const pendingNeedsHuman =
    needsHumanCountOverride ?? watchPendingNeedsHumanCount(watch);
  if (pendingNeedsHuman > 0) {
    return { status: 'needsHuman', needsHumanCount: pendingNeedsHuman };
  }
  if (
    watch.health === 'paused' ||
    isRecoverableAutofixWatchHealth(watch.health) ||
    watch.health === 'completed' ||
    watch.health === 'initializing'
  ) {
    return null;
  }
  if (watch.health === 'needs_human') {
    return { status: 'needsHuman', needsHumanCount: 1 };
  }
  if (phase === 'fixing') return { status: 'fixing', needsHumanCount: 0 };
  if (phase === 'abandonedFix') {
    return { status: 'retrying', needsHumanCount: 0 };
  }
  if (phase === 'watching') return { status: 'watching', needsHumanCount: 0 };
  return null;
}

/**
 * Aggregate the highest-priority watch indicator across a session's open PRs.
 */
export function summarizeSessionPrWatchStatus(
  index: ReadonlyMap<string, IndexedAutofixPrWatch>,
  prs: ReadonlyArray<{ url: string; state?: string }>,
): SessionWatchInfo | null {
  let best: SessionWatchInfo | null = null;
  let totalNeedsHuman = 0;
  const seenPrKeys = new Set<string>();
  for (const pr of prs) {
    if (!isPrOpenForAutofix(pr.state)) continue;
    const prKey = normalizePrUrlKey(pr.url);
    if (!prKey || seenPrKeys.has(prKey)) continue;
    seenPrKeys.add(prKey);
    const entry = index.get(prKey);
    if (!entry) continue;
    let info: SessionWatchInfo | null = getWatchActiveStatus(
      entry.watch,
      entry.phase,
      entry.needsHumanCount,
    );
    if (!info && entry.phase === 'idle' && entry.watch.health === undefined) {
      info = {
        status: entry.idleCheckedOnce ? 'overdue' : 'pending',
        needsHumanCount: 0,
      };
    }
    if (!info) continue;
    if (info.status === 'needsHuman') {
      totalNeedsHuman += info.needsHumanCount;
    }
    if (
      !best ||
      SESSION_PRIORITY[info.status] > SESSION_PRIORITY[best.status]
    ) {
      best = info;
    }
  }
  if (best?.status === 'needsHuman') {
    return { status: 'needsHuman', needsHumanCount: totalNeedsHuman };
  }
  return best;
}

export interface AutofixPrWatchesSummary {
  /** Distinct clone watches in an active phase (`watching`, `fixing`, or `abandonedFix`). */
  activeCount: number;
  /** Total pending `needsHuman` items across non-ended, non-stopped watches. */
  needsHumanCount: number;
}

/** Aggregate active watch and `needsHuman` counts for sidebar navigation badges. */
export function summarizeAutofixPrWatches(
  index: ReadonlyMap<string, IndexedAutofixPrWatch>,
): AutofixPrWatchesSummary {
  let activeCount = 0;
  let needsHumanCount = 0;
  for (const entry of index.values()) {
    activeCount += entry.activeCloneCount;
    needsHumanCount += entry.needsHumanCount;
  }
  return { activeCount, needsHumanCount };
}
