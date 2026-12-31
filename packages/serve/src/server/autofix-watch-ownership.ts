/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isWorkspaceSubSessionSourceType } from '@qwen-code/acp-bridge/sessionSource';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  readSessionPrs,
  replaceSessionPrs,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { isValidSessionId } from '../support/config/session-id.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import {
  autofixPrPaths,
  readGateCursor,
  readState,
} from '../support/commands/autofix-pr/state.js';
import { withChannelPidfileLockAsync } from '../support/commands/channel/pidfile-lock.js';
import { cloneWorktreesOf } from '../routes/autofix-pr-watches.js';
import {
  expectedAutofixTask,
  lifecyclePrKey,
  parseAutofixGate,
} from '../routes/pr-link-lifecycle.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { resolveStrictWorkspaceRuntime } from './autofix-central-driver.js';
import type { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import {
  cacheAutofixWatchOwner,
  peekRegisteredAutofixOwner,
  pruneAutofixWatchOwnerCache,
} from './autofix-watch-owner-cache.js';
import {
  detectPrTransitions,
  prWatchIdentityFromUrl,
  type PrWatchObservation,
} from './pr-watch-observation.js';
import {
  claimPrWatchOwnership,
  defaultPrWatchDir,
  listPrWatchStateFiles,
  readPrWatchFile,
  releasePrWatchOwnership,
  type AutofixWatchOwner,
  type PrTransitionType,
  type PrWatchOwnerRecord,
  type PrWatchState,
  prWatchFileKey,
  prWatchFilePath,
  readPrWatchState,
  writePrWatchState,
  type PrWatchIdentity,
} from './pr-watch-store.js';
import type { PrWatchWakeOutcome } from './pr-watch-drain.js';

// Informational check transitions (`checks_passed`, `checks_awaiting_approval`,
// `no_checks`) advance the evaluator baseline without queuing repair rounds.
const NATIVE_AUTOFIX_EVENTS: ReadonlySet<PrTransitionType> = new Set([
  'ci_failure',
  'merge_conflict',
  'head_change',
  'state_change',
  'merge_queue_removed',
]);

export class AutofixOwnershipConflict extends Error {}

function requireMatch(value: unknown): asserts value {
  if (!value)
    throw new AutofixOwnershipConflict(
      'Watch owner, binding or generation does not match',
    );
}

function intentDir() {
  return `${defaultPrWatchDir()}-autofix`;
}

function prLeaseDir(pr: PrWatchIdentity) {
  return join(
    intentDir(),
    'leases',
    createHash('sha1').update(prWatchFileKey(pr)).digest('hex'),
  );
}

type LocalWatchCheck = 'present' | 'missing' | 'unreadable';

function inspectLocalWatchRoot(
  owner: AutofixWatchOwner,
  pr: PrWatchIdentity,
  root: string,
): LocalWatchCheck {
  try {
    const paths = autofixPrPaths(root, pr.number);
    const state = readState(paths.statePath);
    if (!state) return 'missing';
    return state.prNumber === pr.number &&
      state.sessionId === owner.sessionId &&
      state.watch?.task === owner.task &&
      !state.ended &&
      !readGateCursor(paths.gatePath)?.stopped
      ? 'present'
      : 'missing';
  } catch {
    return 'unreadable';
  }
}

function localWatchMatchesOwner(
  owner: AutofixWatchOwner,
  pr: PrWatchIdentity,
): LocalWatchCheck {
  if (!owner.watchRoot) return 'present';
  // A missing directory can mean the worktree moved or the filesystem is
  // temporarily unavailable; do not tombstone on that ambiguity. A directory
  // that exists without a matching live state is a deleted local watch.
  if (!existsSync(owner.watchRoot)) return 'unreadable';
  return inspectLocalWatchRoot(owner, pr, owner.watchRoot);
}

function autofixRoundDigest(state: PrWatchState): string {
  const keys = new Set(state.pending?.map((entry) => entry.key));
  const comments = state.commentsChangedAt;
  const commentKeys = state.commentSignalKeys ?? [];
  return createHash('sha256')
    .update(
      JSON.stringify([[...keys].sort(), comments, [...commentKeys].sort()]),
    )
    .digest('hex');
}

async function disableIntent(pr: PrWatchIdentity, state: PrWatchState) {
  if (!state.autofix) return;
  state.autofix.disabled = true;
  delete state.pending;
  delete state.commentsChangedAt;
  delete state.commentSignalKeys;
  delete state.autofixRetry;
  delete state.autofixBlockedDigest;
  const dir = intentDir();
  await writePrWatchState(dir, pr, state);
  cacheAutofixWatchOwner(dir, pr, state.autofix);
}

// Tracks cross-process PR leases whose unlink/release failed transiently so
// the same process can retry releasing them on the next round instead of
// staying stuck on `retained`.
const pendingLeaseReleases = new Map<string, PrWatchOwnerRecord>();

export { peekRegisteredAutofixOwner };

function locked<T>(pr: PrWatchIdentity, run: () => Promise<T>) {
  return withChannelPidfileLockAsync(prWatchFilePath(intentDir(), pr), run, {
    dirMode: 0o700,
  });
}

export function withAutofixWatchIdentityLock<T>(
  pr: PrWatchIdentity,
  run: () => Promise<T>,
) {
  return locked(pr, run);
}

async function readIntent(pr: PrWatchIdentity) {
  const dir = intentDir();
  const result = await readPrWatchState(dir, pr);
  if (result.kind === 'absent') {
    cacheAutofixWatchOwner(dir, pr, undefined);
    return undefined;
  }
  if (result.kind === 'error') throw result.error;
  requireMatch(result.kind === 'state' && result.state.autofix);
  cacheAutofixWatchOwner(dir, pr, result.state.autofix);
  return { ...result.state, autofix: result.state.autofix };
}

export async function readAutofixWatch(pr: PrWatchIdentity) {
  return (await readIntent(pr))?.autofix;
}

export async function listAutofixWatchIntents(signal: AbortSignal) {
  const dir = intentDir();
  const rows: PrWatchState[] = [];
  const seen = new Set<string>();
  for (const name of await listPrWatchStateFiles(dir)) {
    signal.throwIfAborted();
    const path = join(dir, name);
    const result = await readPrWatchFile(path).catch(() => ({
      kind: 'error' as const,
    }));
    if (result.kind === 'absent') continue;
    if (result.kind === 'error') continue;
    if (result.kind !== 'state') continue;
    const { state } = result;
    if (!state.autofix || prWatchFilePath(dir, state.pr) !== path) continue;
    cacheAutofixWatchOwner(dir, state.pr, state.autofix);
    seen.add(`${dir}\0${prWatchFileKey(state.pr)}`);
    rows.push(state);
  }
  pruneAutofixWatchOwnerCache(`${dir}\0`, seen);
  return rows;
}

function assertRuntime(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  workspaceId: string,
) {
  runtime.generationGuard?.assertOpen();
  const current = resolveStrictWorkspaceRuntime(registry, runtime.workspaceCwd);
  requireMatch(
    current.kind === 'ok' &&
      current.runtime === runtime &&
      runtime.workspaceId === workspaceId &&
      runtime.trusted &&
      !isInternalWorkspaceRuntime(runtime) &&
      !runtime.routeFileSystemFactory.sshWorkspace,
  );
}

async function readPersistedParentMetadata(
  registry: WorkspaceRegistry,
  preferredRuntime: WorkspaceRuntime,
  parentId: string,
): Promise<
  | {
      runtime: WorkspaceRuntime;
      parentSessionId?: string;
      sourceType?: string;
      sourceId?: string;
    }
  | undefined
> {
  const candidates = new Map<string, WorkspaceRuntime>();
  if (
    preferredRuntime.trusted &&
    !isInternalWorkspaceRuntime(preferredRuntime)
  ) {
    candidates.set(preferredRuntime.workspaceId, preferredRuntime);
  }
  for (const rt of registry.list?.() ?? []) {
    if (rt.trusted && !isInternalWorkspaceRuntime(rt)) {
      candidates.set(rt.workspaceId, rt);
    }
  }
  for (const rt of candidates.values()) {
    const service = createWorkspaceRuntimeSessionService(rt);
    for (const archiveState of ['active', 'archived'] as const) {
      const meta = await service
        .readCreationMetadataIfReadable(parentId, archiveState)
        .catch(() => undefined);
      if (meta) {
        return {
          runtime: rt,
          parentSessionId: meta.parentSessionId,
          sourceType: meta.sourceType,
          sourceId: meta.sourceId,
        };
      }
    }
  }
  return undefined;
}

async function isEligibleSessionSource(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  summary: {
    sessionId: string;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  },
  seen = new Set<string>(),
): Promise<boolean> {
  if (summary.sourceId !== undefined) return false;
  const ordinary =
    summary.sourceType === undefined || summary.sourceType === 'default';
  if (ordinary && summary.parentSessionId === undefined) return true;
  if (!isWorkspaceSubSessionSourceType(summary.sourceType)) return false;
  const parentId = summary.parentSessionId;
  if (!parentId || seen.has(parentId) || seen.size >= 16) return false;
  seen.add(parentId);
  const resolved = registry.resolveLiveSessionOwner(parentId);
  if (resolved.kind === 'found') {
    if (
      !resolved.runtime.trusted ||
      isInternalWorkspaceRuntime(resolved.runtime)
    )
      return false;
    const parent = resolved.runtime.bridge.getSessionSummary(parentId);
    return isEligibleSessionSource(registry, resolved.runtime, parent, seen);
  }
  if (resolved.kind !== 'not_found') return false;
  // After a daemon restart or parent eviction, only the child session may be
  // woken. Verify the cold parent's persisted creation metadata rather than
  // blindly rejecting or blindly trusting it.
  const persisted = await readPersistedParentMetadata(
    registry,
    runtime,
    parentId,
  );
  if (!persisted) return false;
  return isEligibleSessionSource(
    registry,
    persisted.runtime,
    {
      sessionId: parentId,
      parentSessionId: persisted.parentSessionId,
      sourceType: persisted.sourceType,
      sourceId: persisted.sourceId,
    },
    seen,
  );
}

function sessionWatchRoot(dir: string): string {
  let current = realpathSync(dir);
  for (;;) {
    try {
      statSync(join(current, '.git'));
      return current;
    } catch {
      const parent = dirname(current);
      if (parent === current) return realpathSync(dir);
      current = parent;
    }
  }
}

async function liveOwner(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  sessionId: string,
): Promise<string> {
  assertRuntime(registry, runtime, runtime.workspaceId);
  const owner = registry.resolveLiveSessionOwner(sessionId);
  requireMatch(owner.kind === 'found' && owner.runtime === runtime);
  const summary = runtime.bridge.getSessionSummary(sessionId);
  requireMatch(
    summary.sessionId === sessionId &&
      summary.workspaceCwd === runtime.workspaceCwd &&
      (await isEligibleSessionSource(registry, runtime, summary)),
  );
  const worktree = summary.worktree?.path;
  return worktree
    ? realpathSync(worktree)
    : sessionWatchRoot(runtime.workspaceCwd);
}

async function binding(
  runtime: WorkspaceRuntime,
  sessionId: string,
  pr: PrWatchIdentity,
) {
  requireMatch(isValidSessionId(sessionId));
  const path = createWorkspaceRuntimeSessionService(
    runtime,
  ).getPrSessionPathForArchiveState(sessionId, 'active');
  const prs = await readSessionPrs(path);
  return prs?.find(
    (p) =>
      p.number === pr.number &&
      lifecyclePrKey(p.url) === prWatchFileKey(pr) &&
      (!p.role || p.role === 'fix'),
  );
}

export async function confirmsAutofixOwner(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  state: PrWatchState,
) {
  const owner = state.autofix;
  if (!owner || owner.disabled) return false;
  const bound = await binding(runtime, owner.sessionId, state.pr);
  if (
    bound?.createdAt !== owner.boundAt ||
    (bound.state && bound.state !== 'open') ||
    localWatchMatchesOwner(owner, state.pr) !== 'present'
  )
    return false;
  assertRuntime(registry, runtime, owner.workspaceId);
  const live = registry.resolveLiveSessionOwner(owner.sessionId);
  return (
    live.kind === 'not_found' ||
    (live.kind === 'found' && live.runtime === runtime)
  );
}

function watchPrompt(
  root: string,
  pr: PrWatchIdentity,
  sessionId: string,
  task: string,
  autonomous: boolean,
) {
  const paths = autofixPrPaths(root, pr.number);
  const realRoot = realpathSync(root);
  requireMatch(
    realpathSync(join(root, '.qwen', 'tmp')) === join(realRoot, '.qwen', 'tmp'),
  );
  const state = readState(paths.statePath);
  requireMatch(
    state?.watch?.task === task &&
      !state.ended &&
      !readGateCursor(paths.gatePath)?.stopped &&
      state.sessionId === sessionId &&
      (!autonomous || state.authorCanPush === true) &&
      (state.autonomous ?? false) === autonomous &&
      state.prNumber === pr.number &&
      typeof state.worktreePath === 'string' &&
      existsSync(state.worktreePath) &&
      isWithinRoot(realpathSync(state.worktreePath), realRoot) &&
      lifecyclePrKey(
        `https://${state.host}/${state.owner}/${state.repo}/pull/${state.prNumber}`,
      ) === prWatchFileKey(pr),
  );
  const prompt = expectedAutofixTask(state, state.watch)?.prompt;
  requireMatch(prompt);
  return {
    prompt,
    digest: createHash('sha256')
      .update(
        JSON.stringify([realRoot, realpathSync(state.worktreePath), prompt]),
      )
      .digest('hex'),
    headSha: state.lastKnownHeadSha,
    pushed: state.pushedShas,
    posted: state.postedCommentIds,
  };
}

function sameCronPr(
  gate: Extract<ReturnType<typeof parseAutofixGate>, { kind: 'snapshot' }>,
  pr: PrWatchIdentity,
): boolean {
  if (gate.pr !== pr.number) return false;
  if (gate.repo && gate.repo.toLowerCase() !== `${pr.repo}`.toLowerCase())
    return false;
  const norm = (h: string) =>
    h
      .toLowerCase()
      .replace(/:443$/, '')
      .replace(/\.$/, '')
      .replace(/^www\.github\.com$/, 'github.com');
  if (gate.host && norm(gate.host) !== norm(pr.host)) return false;
  return true;
}

async function cronGateSuperseded(
  target: WorkspaceRuntime,
  gate: Extract<ReturnType<typeof parseAutofixGate>, { kind: 'snapshot' }>,
  pr: PrWatchIdentity,
): Promise<boolean> {
  if (!gate.session) return false;
  const roots = new Set<string>([target.workspaceCwd]);
  try {
    const ownerWorktree = target.bridge.getSessionSummary(gate.session).worktree
      ?.path;
    if (ownerWorktree) roots.add(ownerWorktree);
  } catch {
    // Original owner session may already be cold/evicted.
  }
  try {
    for (const wt of await cloneWorktreesOf(target.workspaceCwd)) roots.add(wt);
  } catch {
    // Not a git checkout (or worktree enumeration failed): the workspace root
    // is still checked, and an unseen state fails closed below.
  }
  let sawState = false;
  for (const root of roots) {
    let state: ReturnType<typeof readState>;
    try {
      state = readState(autofixPrPaths(root, pr.number).statePath);
    } catch {
      return false;
    }
    if (!state || state.prNumber !== pr.number) continue;
    sawState = true;
    const live =
      !state.ended &&
      state.sessionId === gate.session &&
      (gate.task === undefined
        ? state.watch?.task === undefined
        : state.watch?.task === gate.task);
    if (live) return false;
  }
  return sawState;
}

async function checkCron(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  pr: PrWatchIdentity,
) {
  const runtimes = new Map<string, WorkspaceRuntime>();
  runtimes.set(runtime.workspaceId, runtime);
  for (const candidate of registry.list?.() ?? []) {
    if (candidate.trusted && !isInternalWorkspaceRuntime(candidate)) {
      runtimes.set(candidate.workspaceId, candidate);
    }
  }
  for (const target of runtimes.values()) {
    const tasks = await Storage.runWithResolvedRuntimeBaseDir(
      target.sessionRuntimeBaseDir,
      () => readCronTasks(target.workspaceCwd),
    ).catch(() => []);
    for (const task of tasks) {
      if (!task.gate) continue;
      if (task.enabled === false || task.disabledByArchive === true) continue;
      const gate = parseAutofixGate(task.gate);
      if (gate.kind === 'none') continue;
      if (gate.kind === 'snapshot' && sameCronPr(gate, pr)) {
        if (await cronGateSuperseded(target, gate, pr)) continue;
        throw new AutofixOwnershipConflict(
          'Watch conflicts with an active legacy schedule for this PR',
        );
      }
    }
  }
}

interface Registration {
  assertCallerPromptActive?: () => void;
  workspaceRegistry: WorkspaceRegistry;
  runtime: WorkspaceRuntime;
  sessionId: string;
  prUrl: string;
  task: string;
  autonomous?: boolean;
  takeOver?: boolean;
}

export async function registerAutofixWatch(input: Registration) {
  const {
    workspaceRegistry,
    runtime,
    sessionId,
    prUrl,
    task,
    autonomous = false,
  } = input;
  const pr = prWatchIdentityFromUrl(prUrl);
  requireMatch(
    pr &&
      lifecyclePrKey(prUrl) === prWatchFileKey(pr) &&
      /^[a-f0-9]{12}$/.test(task),
  );
  await liveOwner(workspaceRegistry, runtime, sessionId);
  await locked(pr, async () => {
    const previousResult = await readPrWatchState(intentDir(), pr);
    if (previousResult.kind === 'error') throw previousResult.error;
    const previousState =
      previousResult.kind === 'state' ? previousResult.state : undefined;
    const previous = previousState?.autofix;
    const sidecar = createWorkspaceRuntimeSessionService(
      runtime,
    ).getPrSessionPathForArchiveState(sessionId, 'active');
    const existingPrs = (await readSessionPrs(sidecar)) ?? [];
    let bound = existingPrs.find(
      (p) =>
        p.number === pr.number &&
        lifecyclePrKey(p.url) === prWatchFileKey(pr) &&
        (!p.role || p.role === 'fix'),
    );
    if (bound?.state && bound.state !== 'open') {
      throw new AutofixOwnershipConflict('PR binding is no longer open');
    }
    if (!bound) {
      // Never overwrite an existing review/verify or other-repo binding of the
      // same PR number when backfilling a missing fix sidecar.
      const conflictingPr = existingPrs.find((p) => p.number === pr.number);
      if (conflictingPr) {
        throw new AutofixOwnershipConflict(
          'Session already holds a different PR binding for this number',
        );
      }
    }
    const root = await liveOwner(workspaceRegistry, runtime, sessionId);
    const { digest, headSha } = watchPrompt(
      root,
      pr,
      sessionId,
      task,
      autonomous,
    );
    await checkCron(workspaceRegistry, runtime, pr);
    if (previous) {
      if (previous.task === task) {
        requireMatch(
          !previous.disabled &&
            previous.workspaceId === runtime.workspaceId &&
            previous.sessionId === sessionId &&
            bound !== undefined &&
            previous.boundAt === bound.createdAt &&
            previous.promptDigest === digest &&
            previous.autonomous === autonomous,
        );
        cacheAutofixWatchOwner(intentDir(), pr, previous);
        return;
      }
      requireMatch(!previous.retiredTasks?.includes(task));
    }
    const watchDirRead = await readPrWatchState(defaultPrWatchDir(), pr);
    const snapshot =
      watchDirRead.kind === 'state' ? watchDirRead.state : undefined;
    const sameHead = snapshot?.headSha === headSha;

    // Re-check live runtime and active caller prompt right before mutating
    // durable sidecar / intent state so late cancellations cannot commit.
    assertRuntime(workspaceRegistry, runtime, runtime.workspaceId);
    input.assertCallerPromptActive?.();

    const canonicalUrl = `https://${pr.host}/${pr.repo}/pull/${pr.number}`;
    let createdSidecarAt: string | undefined;
    let nextOwner!: AutofixWatchOwner;
    const dir = intentDir();
    try {
      if (!bound) {
        const afterUpsert = await upsertSessionPr(sidecar, {
          number: pr.number,
          url: canonicalUrl,
          role: 'fix',
        });
        const inserted = afterUpsert.find(
          (p) =>
            p.number === pr.number &&
            p.url === canonicalUrl &&
            p.role === 'fix',
        );
        createdSidecarAt = inserted?.createdAt;
        bound = await binding(runtime, sessionId, pr);
        requireMatch(bound && (!bound.state || bound.state === 'open'));
      }
      const retiredTasks = previous
        ? [...(previous.retiredTasks ?? []), previous.task].slice(-32)
        : undefined;
      const carry =
        previousState && !previous?.disabled ? previousState : undefined;
      nextOwner = {
        workspaceId: runtime.workspaceId,
        sessionId,
        task,
        autonomous,
        disabled: false,
        boundAt: bound.createdAt,
        promptDigest: digest,
        watchRoot: realpathSync(root),
        ...(retiredTasks ? { retiredTasks } : {}),
      };
      assertRuntime(workspaceRegistry, runtime, runtime.workspaceId);
      input.assertCallerPromptActive?.();
      await writePrWatchState(dir, pr, {
        ...(sameHead
          ? {
              state: snapshot.state,
              title: snapshot.title,
              checks: snapshot.checks,
              failingChecks: snapshot.failingChecks,
              mergeable: snapshot.mergeable,
              latestComment: snapshot.latestComment,
              unresolvedReviewThreads: snapshot.unresolvedReviewThreads,
              unresolvedReviewThreadsTruncated:
                snapshot.unresolvedReviewThreadsTruncated,
              unresolvedReviewThreadAuthors:
                snapshot.unresolvedReviewThreadAuthors,
              unresolvedReviewThreadAuthorsTotal:
                snapshot.unresolvedReviewThreadAuthorsTotal,
              reviewDecision: snapshot.reviewDecision,
              approvedBy: snapshot.approvedBy,
              approvedByTotal: snapshot.approvedByTotal,
              changesRequestedBy: snapshot.changesRequestedBy,
              changesRequestedByTotal: snapshot.changesRequestedByTotal,
              observedAt: snapshot.observedAt,
              detailObservedAt: snapshot.detailObservedAt,
              commentsObservedAt: snapshot.commentsObservedAt,
              ciFired: snapshot.ciFired,
            }
          : {}),
        ...(carry
          ? {
              pending: carry.pending,
              commentsChangedAt: carry.commentsChangedAt,
              commentSignalKeys: carry.commentSignalKeys,
              state: carry.state,
              title: carry.title,
              checks: carry.checks,
              failingChecks: carry.failingChecks,
              mergeable: carry.mergeable,
              latestComment: carry.latestComment,
              unresolvedReviewThreads: carry.unresolvedReviewThreads,
              unresolvedReviewThreadsTruncated:
                carry.unresolvedReviewThreadsTruncated,
              unresolvedReviewThreadAuthors:
                carry.unresolvedReviewThreadAuthors,
              unresolvedReviewThreadAuthorsTotal:
                carry.unresolvedReviewThreadAuthorsTotal,
              reviewDecision: carry.reviewDecision,
              approvedBy: carry.approvedBy,
              approvedByTotal: carry.approvedByTotal,
              changesRequestedBy: carry.changesRequestedBy,
              changesRequestedByTotal: carry.changesRequestedByTotal,
              observedAt: carry.observedAt,
              detailObservedAt: carry.detailObservedAt,
              commentsObservedAt: carry.commentsObservedAt,
              ciFired: carry.ciFired,
            }
          : {}),
        pr,
        headSha,
        lastBoundAt: new Date().toISOString(),
        autofix: nextOwner,
      });
    } catch (writeErr) {
      if (createdSidecarAt !== undefined) {
        await replaceSessionPrs(sidecar, (currentPrs) => {
          const restored = currentPrs.filter(
            (p) =>
              !(
                p.number === pr.number &&
                p.url === canonicalUrl &&
                p.createdAt === createdSidecarAt &&
                p.role === 'fix'
              ),
          );
          return restored.length !== currentPrs.length ? restored : null;
        }).catch(() => {});
      }
      throw writeErr;
    }
    cacheAutofixWatchOwner(dir, pr, nextOwner);
  });
}

async function hasLiveLocalWatch(
  runtime: WorkspaceRuntime,
  fallbackRoot: string,
  ownerSessionId: string,
  recordedWatchRoot: string | undefined,
  prNumber: number,
  task: string,
): Promise<boolean> {
  const roots = new Set<string>([fallbackRoot]);
  if (recordedWatchRoot) roots.add(recordedWatchRoot);
  try {
    const ownerWorktree =
      runtime.bridge.getSessionSummary(ownerSessionId).worktree?.path;
    if (ownerWorktree) roots.add(ownerWorktree);
  } catch {
    // Original owner session may already be cold/evicted; fall back to recorded
    // watchRoot and git worktree enumeration.
  }
  let worktrees: string[] | null = null;
  try {
    worktrees = await cloneWorktreesOf(runtime.workspaceCwd);
  } catch {
    worktrees = null;
  }
  // If we neither have the verified watchRoot recorded at registration nor a
  // non-empty git worktree enumeration, fail closed so cross-session takeOver
  // cannot bypass an unseen linked worktree.
  if (!recordedWatchRoot && (!worktrees || worktrees.length === 0)) {
    return true;
  }
  if (recordedWatchRoot && !existsSync(recordedWatchRoot)) {
    return true;
  }
  for (const wt of worktrees ?? []) roots.add(wt);
  for (const candidate of roots) {
    try {
      const state = readState(autofixPrPaths(candidate, prNumber).statePath);
      if (
        state &&
        state.prNumber === prNumber &&
        !state.ended &&
        state.watch?.task === task
      ) {
        return true;
      }
    } catch {
      // Unreadable state file: fail closed so take-over disable cannot bypass
      // an active local watch whose state cannot be verified as stopped.
      return true;
    }
  }
  return false;
}

export async function disableAutofixWatch(input: Registration) {
  const { workspaceRegistry, runtime, sessionId, prUrl, task, takeOver } =
    input;
  const pr = prWatchIdentityFromUrl(prUrl);
  requireMatch(pr && lifecyclePrKey(prUrl) === prWatchFileKey(pr));
  await locked(pr, async () => {
    const root = await liveOwner(workspaceRegistry, runtime, sessionId);
    input.assertCallerPromptActive?.();
    const dir = intentDir();
    const result = await readPrWatchState(dir, pr);
    if (result.kind === 'absent') {
      cacheAutofixWatchOwner(dir, pr, undefined);
      return;
    }
    if (result.kind === 'error') throw result.error;
    if (result.kind !== 'state' || !result.state.autofix) {
      throw new AutofixOwnershipConflict('Watch ownership is unreadable');
    }
    const state = result.state;
    const autofix = state.autofix;
    if (!autofix) {
      throw new AutofixOwnershipConflict('Watch ownership is unreadable');
    }
    requireMatch(
      autofix.workspaceId === runtime.workspaceId && autofix.task === task,
    );
    if (autofix.sessionId !== sessionId) {
      // Cross-session cleanup (--take-over) may tombstone another session's
      // watch in the same trusted workspace only after local cleanup actually
      // ended or removed that generation on disk.
      requireMatch(takeOver === true);
      requireMatch(
        !(await hasLiveLocalWatch(
          runtime,
          root,
          autofix.sessionId,
          autofix.watchRoot,
          pr.number,
          task,
        )),
      );
    }
    assertRuntime(workspaceRegistry, runtime, runtime.workspaceId);
    input.assertCallerPromptActive?.();
    autofix.disabled = true;
    delete state.pending;
    delete state.commentsChangedAt;
    delete state.commentSignalKeys;
    delete state.autofixRetry;
    delete state.autofixBlockedDigest;
    await writePrWatchState(dir, pr, state);
    cacheAutofixWatchOwner(dir, pr, autofix);
  });
}

interface Driver {
  registry: WorkspaceRegistry;
  gate: AutofixConcurrencyGate;
  wake?: (runtime: WorkspaceRuntime, id: string) => Promise<PrWatchWakeOutcome>;
  admit: (
    runtime: WorkspaceRuntime,
    id: string,
    prompt: string,
    key: string,
    guard: () => Promise<void>,
  ) => Promise<{
    settled?: Promise<void>;
    failed?: () => boolean;
    cancelled?: () => boolean;
    deduplicated?: boolean;
  }>;
}

export async function observeAutofixWatch(
  driver: Driver,
  runtime: WorkspaceRuntime,
  url: string,
  observation: PrWatchObservation,
  startedAt: number,
) {
  const pr = prWatchIdentityFromUrl(url);
  if (!pr || lifecyclePrKey(url) !== prWatchFileKey(pr)) return;
  const owner = await readAutofixWatch(pr);
  if (!owner || owner.disabled || owner.workspaceId !== runtime.workspaceId)
    return;
  assertRuntime(driver.registry, runtime, owner.workspaceId);
  const { sessionId, task } = owner;
  let shouldRunRound = false;
  await locked(pr, async () => {
    const previous = await readIntent(pr);
    const watermark = Math.max(
      Date.parse(previous?.observedAt ?? '') || 0,
      Date.parse(previous?.lastBoundAt ?? '') || 0,
    );
    if (
      !previous ||
      previous.autofix.disabled ||
      previous.autofix.task !== task ||
      startedAt <= watermark
    )
      return;
    const bound = await binding(runtime, sessionId, pr);
    const local = localWatchMatchesOwner(previous.autofix, pr);
    if (bound?.createdAt !== owner.boundAt || local === 'missing') {
      await disableIntent(pr, previous);
      return;
    }
    if (local === 'unreadable') return;
    assertRuntime(driver.registry, runtime, owner.workspaceId);
    const { state } = detectPrTransitions(
      pr,
      previous,
      observation,
      new Date(startedAt).toISOString(),
      NATIVE_AUTOFIX_EVENTS,
    );
    state.autofix = owner;
    if (state.state !== 'open') {
      await disableIntent(pr, state);
      return;
    }
    state.commentsChangedAt = previous.commentsChangedAt;
    state.commentSignalKeys = previous.commentSignalKeys;
    state.autofixRetry = previous.autofixRetry;
    state.autofixBlockedDigest = previous.autofixBlockedDigest;
    if (previous.observedAt !== undefined && previous.headSha) {
      const signalKeys = new Set(
        previous.commentsChangedAt ? (previous.commentSignalKeys ?? []) : [],
      );
      let commentEdge = false;
      const commentsBaselined = previous.commentsObservedAt !== undefined;
      if (
        commentsBaselined &&
        state.latestComment &&
        state.latestComment.id !== previous.latestComment?.id
      ) {
        commentEdge = true;
        signalKeys.add(`comment:${state.latestComment.id}`);
      }
      if (
        commentsBaselined &&
        (state.unresolvedReviewThreads ?? 0) >
          (previous.unresolvedReviewThreads ?? 0)
      ) {
        commentEdge = true;
        signalKeys.add(`threads:${state.observedAt}`);
      }
      if (
        state.reviewDecision === 'changes_requested' &&
        previous.reviewDecision !== state.reviewDecision
      ) {
        commentEdge = true;
        signalKeys.add(`review:${state.observedAt}`);
      }
      if (commentEdge) {
        state.commentsChangedAt = state.observedAt;
        state.commentSignalKeys = [...signalKeys].slice(-32);
      }
    }
    await writePrWatchState(intentDir(), pr, state);
    shouldRunRound = Boolean(state.pending?.length || state.commentsChangedAt);
  });
  if (shouldRunRound) {
    const enqueueRound = () => {
      let more = false;
      const enqueued = driver.gate.enqueue(
        {
          prKey: prWatchFileKey(pr),
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          reason: 'autofix-watch',
        },
        async (lease) => {
          assertRuntime(driver.registry, runtime, owner.workspaceId);
          const active = await readAutofixWatch(pr);
          if (
            !active ||
            active.disabled ||
            active.task !== task ||
            lease.isReleased()
          )
            return;
          const preflight = await locked(pr, async () => {
            const current = await readIntent(pr);
            if (
              !current ||
              current.autofix.disabled ||
              current.autofix.task !== task ||
              (!current.pending?.length && !current.commentsChangedAt)
            ) {
              return false;
            }
            const local = localWatchMatchesOwner(current.autofix, pr);
            if (local === 'missing') {
              await disableIntent(pr, current);
              return false;
            }
            if (local === 'unreadable') return false;
            const digest = autofixRoundDigest(current);
            if (current.autofixBlockedDigest === digest) return false;
            const retry = current.autofixRetry;
            if (
              retry?.digest === digest &&
              Date.parse(retry.nextAt) > Date.now()
            ) {
              return false;
            }
            return true;
          });
          if (!preflight) return;
          // Cross-process per-PR lease so two daemons sharing HOME never
          // deliver concurrent rounds for the same PR. Retry any prior
          // transient release failure for this process before claiming.
          const leaseDir = prLeaseDir(pr);
          const staleOwn = pendingLeaseReleases.get(leaseDir);
          if (staleOwn) {
            if (await releasePrWatchOwnership(leaseDir, staleOwn)) {
              pendingLeaseReleases.delete(leaseDir);
            } else {
              return;
            }
          }
          const processLease = await claimPrWatchOwnership(leaseDir);
          if (processLease.kind !== 'claimed') return;
          let wake: PrWatchWakeOutcome | undefined;
          try {
            const live = driver.registry.resolveLiveSessionOwner(sessionId);
            wake =
              live.kind === 'not_found'
                ? await driver.wake?.(runtime, sessionId)
                : undefined;
            if (live.kind === 'not_found' && wake?.kind !== 'restored') return;
            const prepared = await locked(pr, async () => {
              const current = await readIntent(pr);
              if (
                !current ||
                current.autofix.disabled ||
                current.autofix.task !== task ||
                (!current.pending?.length && !current.commentsChangedAt)
              )
                return;
              await checkCron(driver.registry, runtime, pr);
              requireMatch(
                (await binding(runtime, sessionId, pr))?.createdAt ===
                  owner.boundAt,
              );
              const validate = async () => {
                requireMatch(!lease.isReleased());
                const root = await liveOwner(
                  driver.registry,
                  runtime,
                  sessionId,
                );
                const candidate = watchPrompt(
                  root,
                  pr,
                  sessionId,
                  task,
                  owner.autonomous,
                );
                requireMatch(candidate.digest === owner.promptDigest);
                return candidate;
              };
              const { prompt, pushed, posted } = await validate();
              const commentKeys = current.commentSignalKeys ?? [];
              const commentActionable =
                (current.commentsChangedAt &&
                  (!current.latestComment ||
                    !posted.includes(current.latestComment.id))) ||
                commentKeys.some(
                  (entry) =>
                    !entry.startsWith('comment:') ||
                    !posted.includes(entry.slice('comment:'.length)),
                );
              const actionable =
                commentActionable ||
                current.pending?.some(
                  (entry) =>
                    NATIVE_AUTOFIX_EVENTS.has(entry.type) &&
                    (entry.type !== 'head_change' ||
                      !entry.headSha ||
                      !pushed.includes(entry.headSha)),
                );
              const keys = new Set(current.pending?.map((p) => p.key));
              const comments = current.commentsChangedAt;
              const digest = autofixRoundDigest(current);
              if (current.autofixBlockedDigest === digest)
                return { blocked: true as const };
              const retry = current.autofixRetry;
              if (
                retry?.digest === digest &&
                Date.parse(retry.nextAt) > Date.now()
              )
                return { blocked: true as const };
              return {
                prompt,
                actionable: Boolean(actionable),
                keys,
                comments,
                commentKeys,
                digest,
                validate,
              };
            });
            if (!prepared || 'blocked' in prepared) return;
            let receipt: Awaited<ReturnType<Driver['admit']>> | undefined;
            if (prepared.actionable) {
              receipt = await driver.admit(
                runtime,
                sessionId,
                prepared.prompt,
                `autofix:${task}:${prepared.digest}`,
                async () => {
                  requireMatch(!lease.isReleased());
                  const current = await readAutofixWatch(pr);
                  requireMatch(
                    current &&
                      !current.disabled &&
                      current.task === task &&
                      current.workspaceId === owner.workspaceId &&
                      current.sessionId === sessionId,
                  );
                  requireMatch(
                    (await binding(runtime, sessionId, pr))?.createdAt ===
                      owner.boundAt,
                  );
                  await prepared.validate();
                },
              );
              if (receipt.deduplicated) return;
              await receipt.settled;
              if (receipt.failed?.()) {
                const cancelled = receipt.cancelled?.() === true;
                await locked(pr, async () => {
                  const latest = await readIntent(pr);
                  if (
                    !latest ||
                    latest.autofix.disabled ||
                    latest.autofix.task !== task
                  )
                    return;
                  if (cancelled) {
                    latest.autofixBlockedDigest = prepared.digest;
                    delete latest.autofixRetry;
                  } else {
                    const attempts =
                      (latest.autofixRetry?.digest === prepared.digest
                        ? latest.autofixRetry.attempts
                        : 0) + 1;
                    if (attempts >= 3) {
                      latest.autofixBlockedDigest = prepared.digest;
                      delete latest.autofixRetry;
                    } else {
                      latest.autofixRetry = {
                        digest: prepared.digest,
                        attempts,
                        nextAt: new Date(
                          Date.now() + 60_000 * 2 ** (attempts - 1),
                        ).toISOString(),
                      };
                    }
                  }
                  await writePrWatchState(intentDir(), pr, latest);
                });
                return;
              }
            }
            // Release the file lock while the turn runs so new signals can accumulate.
            await locked(pr, async () => {
              const latest = await readIntent(pr);
              if (
                !latest ||
                latest.autofix.disabled ||
                latest.autofix.task !== task
              )
                return;
              latest.pending = latest.pending?.filter(
                (p) => !prepared.keys.has(p.key),
              );
              if (!latest.pending?.length) delete latest.pending;
              if (latest.commentsChangedAt === prepared.comments) {
                delete latest.commentsChangedAt;
                delete latest.commentSignalKeys;
              } else if (
                latest.commentSignalKeys?.length &&
                prepared.commentKeys.length > 0
              ) {
                const handledComments = new Set(prepared.commentKeys);
                const remainingComments = latest.commentSignalKeys.filter(
                  (entry) => !handledComments.has(entry),
                );
                if (remainingComments.length > 0) {
                  latest.commentSignalKeys = remainingComments;
                } else {
                  delete latest.commentSignalKeys;
                }
              }
              delete latest.autofixRetry;
              delete latest.autofixBlockedDigest;
              more = Boolean(
                latest.pending?.length || latest.commentsChangedAt,
              );
              await writePrWatchState(intentDir(), pr, latest);
            });
          } finally {
            if (wake?.kind === 'restored') await wake.release();
            const released = await releasePrWatchOwnership(
              leaseDir,
              processLease.record,
            );
            if (!released) {
              pendingLeaseReleases.set(leaseDir, processLease.record);
            }
          }
        },
      );
      void enqueued.done.finally(() => {
        if (more) enqueueRound();
      });
    };
    enqueueRound();
  }
}
