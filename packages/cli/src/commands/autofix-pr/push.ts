/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr push`: send the worktree's commits to the PR branch. Only
// a fast-forward of the head the watch knows goes out, with a lease on that
// head, so a push from anyone else in the meantime turns into `resync`
// instead of being overwritten. Pre-push hooks run; nothing is forced.

import type { CommandModule } from 'yargs';
import { execFileSync } from 'node:child_process';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { ensureLocalAuth, gh, setGhHost } from '../review/lib/gh.js';
import { git } from '../review/lib/git.js';
import { pushTargetFor } from './prepare.js';
import {
  assertWatching,
  TASK_OPTION,
  taskArg,
  autofixPrPaths,
  statePaths,
  isBranchName,
  isCommandSafeName,
  trustAnchor,
  resolveWatchRoot,
  requireState,
  withWatchLock,
  writeState,
  type AutofixPrPaths,
  type AutofixPrState,
} from './state.js';
import { resolveEffectiveMaxPushes } from './watch-profile.js';
import { assertNoFixInFlight, readRoundSnapshot } from './fix.js';
import {
  adoptableInCheckout,
  checkoutHoldsWork,
  createdInCheckout,
  hasUncommittedChanges,
  isAncestor,
  networkGitEnv,
  remoteRef,
  requireWorktree,
} from './worktree.js';
import { appendActivity } from './activity.js';
import { AutofixPrRefusal } from './refusal.js';

/**
 * Pre-push hooks may run a test suite; the 2-minute git default is short.
 * Nine minutes ends the push inside the shell tool's longest timeout (ten),
 * so the helper still records what happened.
 */
const PUSH_TIMEOUT_MS = 9 * 60_000;

/**
 * The smallest timeout `pushRef` gives a push. Starting one with less left
 * than this would hand it that timeout anyway and overrun the call's cap.
 */
const PUSH_MIN_MS = 1_000;

/**
 * Cap for the `ls-remote` check after a composite deadline kills `git push`.
 * Well inside the composite's 30 s safety margin, so a commit the remote
 * already took before the kill is still recorded (with `lastPush` for thread
 * resolution) without risking a 120 s `GIT_TIMEOUT_MS` overrun.
 */
const LANDED_CHECK_TIMEOUT_MS = 5_000;

const PUSH_BUDGET_REASON =
  'the call did not have time left to push; run it again in a fresh call';

interface LivePr {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  headRefName: string;
  baseRefName: string;
  isCrossRepository: boolean;
  headRepository: { name: string } | null;
  headRepositoryOwner: { login: string } | null;
}

/**
 * Asks GitHub for the PR and, while it is open, checks that its head branch
 * and the destination of pushes to it — found from this clone's remotes the
 * way `prepare` found them — are still the ones the state file names. The
 * state file alone must not redirect a push, nor a fetch into the worktree.
 */
export function liveDestination(
  state: AutofixPrState,
  prNumber: number,
): LivePr {
  setGhHost(state.host);
  ensureLocalAuth();
  const live = JSON.parse(
    gh(
      'pr',
      'view',
      String(prNumber),
      '-R',
      `${state.owner}/${state.repo}`,
      '--json',
      'state,headRefName,baseRefName,isCrossRepository,headRepository,headRepositoryOwner',
    ),
  ) as LivePr;
  if (live.state !== 'OPEN') return live;
  if (!live.headRepository || !live.headRepositoryOwner) {
    throw new Error(`PR #${prNumber}'s head repository no longer exists.`);
  }
  if (live.headRefName !== state.headRefName) {
    throw new Error(
      `PR #${prNumber}'s head branch is ${live.headRefName}, not the ${state.headRefName} this watch was prepared for.`,
    );
  }
  const target = pushTargetFor(
    git('remote', '-v'),
    state.host,
    live.headRepositoryOwner.login,
    live.headRepository.name,
  );
  if (target !== state.pushTarget) {
    throw new Error(
      `pushes to PR #${prNumber}'s head repository now go to ${target}, not the ${state.pushTarget} this watch was prepared with; ` +
        `run \`qwen autofix-pr cleanup ${prNumber}\` and prepare it again.`,
    );
  }
  return live;
}

/**
 * The state with the base branch GitHub names now: a PR can be retargeted
 * while a watch runs, and the round's brief merges the recorded base.
 */
export function withLiveBase(
  state: AutofixPrState,
  live: LivePr,
  prNumber: number,
): AutofixPrState {
  if (live.state !== 'OPEN' || live.baseRefName === state.baseRefName) {
    return state;
  }
  if (!isBranchName(live.baseRefName) || !isCommandSafeName(live.baseRefName)) {
    throw new Error(
      `PR #${prNumber}'s base branch is now ${JSON.stringify(live.baseRefName)}, which cannot be named in a command as it is.`,
    );
  }
  return { ...state, baseRefName: live.baseRefName };
}

export interface PushOutcome {
  pushed: boolean;
  /** True when `--adopt` verified and recorded a commit already on the PR
   * branch (pushed outside `autofix-pr push`, or after a timed-out push)
   * without running `git push`. */
  adopted?: true;
  /** What the skill does next when nothing was pushed. */
  action?: 'resync' | 'stop' | 'budget';
  /** The `push --adopt` command this answer offers, set only where adoption
   * can succeed: a refusal that spells `--adopt` is not an offer, and reading
   * one out of `reason` prose sends the caller back into the same refusal. */
  adoptCommand?: string;
  sha?: string;
  pushes?: number;
  maxPushes?: number;
  reason?: string;
}

/**
 * One porcelain line of `git push --porcelain` per ref: `<flag>\t<from>:<to>\t<summary>`.
 * A lease that no longer holds is reported as `[rejected] (stale info)`.
 */
export function leaseRejected(porcelain: string): boolean {
  return porcelain
    .split('\n')
    .some((line) => line.startsWith('!\t') && line.includes('(stale info)'));
}

/** Whether the branch on the remote is no longer `known` (or is gone). */
export function remoteHeadMoved(
  worktreePath: string,
  target: string,
  headRef: string,
  known: string,
): boolean {
  const remote = remoteHead(worktreePath, target, headRef);
  return remote !== undefined && remote !== known;
}

/**
 * The branch's commit on the remote: `null` when the branch is gone,
 * `undefined` when the remote could not be asked.
 */
function remoteHead(
  worktreePath: string,
  target: string,
  headRef: string,
  timeoutMs?: number,
): string | null | undefined {
  return remoteRef(target, `refs/heads/${headRef}`, worktreePath, timeoutMs);
}

function pushRef(
  worktreePath: string,
  target: string,
  sha: string,
  headRef: string,
  expected: string,
  deadlineMs?: number,
): { ok: boolean; stdout: string; stderr: string; timedOut: boolean } {
  try {
    const stdout = execFileSync(
      'git',
      [
        '-C',
        worktreePath,
        'push',
        '--porcelain',
        // Only the one ref: `push.followTags` would send the annotated tags
        // the commit reaches, `push.recurseSubmodules` submodule branches.
        '--no-follow-tags',
        '--recurse-submodules=no',
        target,
        // The commit that was checked, not `HEAD`: the worktree may move
        // while GitHub is asked, and the lease alone would let a commit
        // that does not build on the known head through.
        `${sha}:refs/heads/${headRef}`,
        `--force-with-lease=refs/heads/${headRef}:${expected}`,
      ],
      {
        encoding: 'utf8',
        // A composite shares one call with other stages: the push gets what
        // the call has left, never more than its own budget.
        timeout:
          deadlineMs === undefined
            ? PUSH_TIMEOUT_MS
            : Math.max(
                1_000,
                Math.min(PUSH_TIMEOUT_MS, deadlineMs - Date.now()),
              ),
        // A hook that runs a test suite prints more than the 1 MiB default.
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: networkGitEnv(),
      },
    );
    return { ok: true, stdout, stderr: '', timedOut: false };
  } catch (err) {
    const { stdout, stderr } = err as { stdout?: unknown; stderr?: unknown };
    return {
      ok: false,
      stdout: typeof stdout === 'string' ? stdout : '',
      stderr:
        typeof stderr === 'string' ? stderr : ((err as Error).message ?? ''),
      // The same condition `ci-log` reads: a timeout kills the child and
      // leaves both streams empty, so the streams alone cannot tell it from
      // a push git refused.
      timedOut:
        (err as { killed?: boolean }).killed === true ||
        (err as { code?: unknown }).code === 'ETIMEDOUT',
    };
  }
}

const SNAPSHOT_ROUND_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function runPush(
  prNumber: number,
  task?: string,
  snapshotRound?: string,
  deadlineMs?: number,
  adopt = false,
): PushOutcome {
  if (snapshotRound !== undefined && !SNAPSHOT_ROUND_RE.test(snapshotRound)) {
    throw new TypeError(
      `--snapshot-round must be a valid round id; got ${JSON.stringify(snapshotRound)}.`,
    );
  }
  const root = resolveWatchRoot(prNumber);
  const paths = autofixPrPaths(root, prNumber);
  return withWatchLock(paths, prNumber, () =>
    pushLocked(paths, prNumber, root, task, snapshotRound, deadlineMs, adopt),
  );
}

function isCommitAncestor(
  worktree: string,
  ancestor: string,
  descendant: string,
): boolean {
  try {
    return isAncestor(worktree, ancestor, descendant);
  } catch {
    return false;
  }
}

function pushLocked(
  paths: AutofixPrPaths,
  prNumber: number,
  root: string,
  task: string | undefined,
  snapshotRound: string | undefined,
  deadlineMs?: number,
  adopt = false,
): PushOutcome {
  if (deadlineMs !== undefined && deadlineMs - Date.now() < PUSH_MIN_MS) {
    return { pushed: false, action: 'budget', reason: PUSH_BUDGET_REASON };
  }
  const state = requireState(paths.statePath, prNumber);
  assertWatching(state, task);
  assertNoFixInFlight(paths, prNumber);
  // An in-place watch works in the checkout the state names, not the
  // worktree path the PR number alone derives.
  paths = statePaths(root, state);
  // Require the caller to pass the `roundId` from the snapshot that supplied
  // this round's work, and verify it still matches the active snapshot on disk
  // before any network call or `git push` (which may pause in a pre-push hook).
  // If omitted or already replaced by a newer snapshot, withhold `lastPush` so
  // neither round can mis-authorize review thread resolution.
  const roundSnap = readRoundSnapshot(paths, prNumber);
  const authorizedSnapshotRoundId =
    snapshotRound !== undefined &&
    roundSnap.roundId !== null &&
    roundSnap.roundId === snapshotRound
      ? snapshotRound
      : null;
  const worktree = paths.worktreePath;
  const trustRoot = trustAnchor(state);
  requireWorktree(
    paths,
    prNumber,
    root,
    false,
    trustRoot,
    state.inPlace === true,
  );
  // An in-place checkout holds the watch's own files under .qwen/tmp:
  // they are not the user's work.
  const dirty =
    state.inPlace === true
      ? (checkoutHoldsWork(worktree) ?? true)
      : hasUncommittedChanges(worktree);
  if (dirty) {
    throw new AutofixPrRefusal(
      'worktree_dirty',
      `${worktree} has uncommitted changes; commit them, or discard what should not be pushed, before pushing.`,
    );
  }
  const head = git('-C', worktree, 'rev-parse', 'HEAD');
  const known = state.lastKnownHeadSha;
  const maxPushes = resolveEffectiveMaxPushes(state);
  const pushes = state.pushCount ?? 0;

  if (adopt) {
    if (snapshotRound === undefined) {
      return {
        pushed: false,
        reason:
          '--adopt requires --snapshot-round <roundId> matching the active round snapshot',
      };
    }
    if (authorizedSnapshotRoundId === null) {
      return {
        pushed: false,
        reason:
          'cannot adopt: --snapshot-round does not match the active round snapshot',
      };
    }
    if (roundSnap.headSha === null || roundSnap.headSha === head) {
      return {
        pushed: false,
        reason:
          'cannot adopt: HEAD has not advanced past the round snapshot head',
      };
    }
    if (!isCommitAncestor(worktree, roundSnap.headSha, head)) {
      return {
        pushed: false,
        reason: `cannot adopt: HEAD ${head.slice(0, 12)} does not build on the round snapshot head ${roundSnap.headSha.slice(0, 12)}`,
      };
    }
    if (head !== known && !isAncestor(worktree, known, head)) {
      throw new Error(
        `HEAD ${head.slice(0, 12)} does not build on the PR head ${known.slice(0, 12)}; autofix never rewrites a PR's history. ` +
          `Merge the PR head into the worktree instead of rebasing.`,
      );
    }
    const alreadyAdoptedThisRound =
      state.pushedShas.includes(head) &&
      state.lastPush?.sha === head &&
      state.lastPush?.snapshotRoundId === authorizedSnapshotRoundId;
    if (
      head === known &&
      state.alreadyOnRemoteSha !== head &&
      !alreadyAdoptedThisRound
    ) {
      return {
        pushed: false,
        reason: `cannot adopt: HEAD ${head.slice(0, 12)} was not already in this checkout when synced from the remote`,
      };
    }
    // Presence is not origin: a checkout another client moved onto someone
    // else's push — an IDE's pull, a second session, the user's own `git
    // pull` — satisfies the ancestry and remote checks above just as this
    // round's own commit does, and adopting it would let `reply` resolve
    // review threads on work this round never did. Authorship of the head
    // itself is asked of the reflog, the one witness that tells the two apart;
    // a range that only has to hold one local commit also holds the foreign
    // revert pushed on top of it. Dated to this round, since an earlier
    // round's own commit is a descendant of this snapshot head too and sits in
    // the reflog for as long as the checkout lives.
    if (
      !createdInCheckout(worktree, roundSnap.headSha, head, roundSnap.readAt)
    ) {
      return {
        pushed: false,
        reason: `cannot adopt: HEAD ${head.slice(0, 12)} was not created in this checkout in this round, so it is not this round's work`,
      };
    }
  } else {
    if (head === known) {
      if (
        state.alreadyOnRemoteSha === head &&
        roundSnap.headSha !== null &&
        roundSnap.headSha !== head &&
        roundSnap.roundId !== null &&
        // `alreadyOnRemoteSha` is presence: name the recovery command only
        // when this checkout could actually run it.
        adoptableInCheckout(
          paths,
          state,
          roundSnap.headSha,
          head,
          roundSnap.readAt,
        )
      ) {
        // The command names the active round's id, which a superseded caller
        // would then adopt this head under: a round that did not produce the
        // commit must not be the one authorized to resolve threads on it.
        if (snapshotRound !== undefined && authorizedSnapshotRoundId === null) {
          return {
            pushed: false,
            reason: `nothing to push: HEAD is already on the PR (pushed outside autofix-pr), but --snapshot-round ${snapshotRound} is superseded by the active round snapshot ${roundSnap.roundId}, and only the round that produced a commit may adopt it: take a fresh snapshot and let that round push its own fix`,
          };
        }
        const adoptCommand = `qwen autofix-pr push ${prNumber} --adopt --snapshot-round ${roundSnap.roundId}`;
        return {
          pushed: false,
          adoptCommand,
          reason: `nothing to push: HEAD is already on the PR (pushed outside autofix-pr); run \`${adoptCommand}\` to adopt it for thread resolution`,
        };
      }
      return { pushed: false, reason: 'nothing to push: HEAD is the PR head' };
    }
    if (!isAncestor(worktree, known, head)) {
      throw new Error(
        `HEAD ${head.slice(0, 12)} does not build on the PR head ${known.slice(0, 12)}; autofix never rewrites a PR's history. ` +
          `Merge the PR head into the worktree instead of rebasing.`,
      );
    }
    if (pushes >= maxPushes) {
      return {
        pushed: false,
        action: 'stop',
        pushes,
        maxPushes,
        reason: `this watch has used its ${maxPushes} pushes`,
      };
    }
  }

  const live = liveDestination(state, prNumber);
  if (live.state !== 'OPEN') {
    return {
      pushed: false,
      action: 'stop',
      reason: `PR #${prNumber} is ${live.state.toLowerCase()}`,
    };
  }
  const current = withLiveBase(state, live, prNumber);
  const slug = `${state.owner}/${state.repo}`;
  // Asked at push time, not trusted from `prepare`: the default branch can
  // be renamed while a watch runs.
  if (!live.isCrossRepository) {
    const defaultBranch = gh(
      'repo',
      'view',
      slug,
      '--json',
      'defaultBranchRef',
      '--jq',
      '.defaultBranchRef.name',
    );
    if (state.headRefName === defaultBranch) {
      throw new Error(
        `PR #${prNumber}'s head is the default branch (${defaultBranch}); autofix never pushes there.`,
      );
    }
  }

  const remote = remoteHead(worktree, state.pushTarget, state.headRefName);
  if (adopt) {
    if (remote === undefined) {
      return {
        pushed: false,
        reason: `cannot adopt: failed to verify the remote PR head for ${state.headRefName}`,
      };
    }
    if (remote !== head) {
      if (head !== known && remote === known) {
        return {
          pushed: false,
          // Naming the round id this call already validated: the push it
          // recommends records `lastPush` only when it carries one, and
          // without it `reply` would keep refusing to resolve.
          reason: `cannot adopt: HEAD ${head.slice(0, 12)} is not on the PR branch yet; run \`qwen autofix-pr push ${prNumber} --snapshot-round ${authorizedSnapshotRoundId}\` without --adopt`,
        };
      }
      return {
        pushed: false,
        action: 'resync',
        reason: `the PR head is ${remote ? remote.slice(0, 12) : 'missing'}, not ${head.slice(0, 12)}`,
      };
    }
    const {
      lastPush: _prevPush,
      alreadyOnRemoteSha: _prevAdopted,
      ...baseState
    } = current;
    const pushedShas = state.pushedShas.includes(head)
      ? state.pushedShas
      : [...state.pushedShas, head];
    writeState(paths.statePath, {
      ...baseState,
      lastKnownHeadSha: head,
      pushedShas,
      lastPush: { sha: head, snapshotRoundId: authorizedSnapshotRoundId! },
    });
    return {
      pushed: false,
      adopted: true,
      sha: head,
      pushes,
      maxPushes,
    };
  }

  // A commit the remote holds already was not pushed by this watch — the
  // worktree was moved onto someone else's push — so it is adopted through
  // `sync`, never recorded as a push (git would answer it "up to date").
  if (remote === head) {
    return {
      pushed: false,
      action: 'resync',
      reason: `the PR branch already holds ${head.slice(0, 12)}: it was pushed from elsewhere`,
    };
  }
  const result = pushRef(
    worktree,
    state.pushTarget,
    head,
    state.headRefName,
    known,
    deadlineMs,
  );
  // A push whose answer was lost (the connection dropped, or the composite's
  // deadline killed git after the remote already took the ref) is a push:
  // the remote already holds the commit. On a killed composite push the check
  // stays inside the safety margin instead of spending another full
  // GIT_TIMEOUT_MS.
  const killedAtDeadline = result.timedOut && deadlineMs !== undefined;
  const landed =
    !result.ok &&
    remoteHead(
      worktree,
      state.pushTarget,
      state.headRefName,
      killedAtDeadline ? LANDED_CHECK_TIMEOUT_MS : undefined,
    ) === head;
  if (!result.ok && !landed) {
    // A push the composite's deadline killed without landing is budget, not a
    // failed push: skip `remoteHeadMoved` so no further git timeout runs past
    // the cap; the fresh call retries (or adopts the commit through `sync` if
    // the short check itself timed out after the remote took it).
    if (killedAtDeadline) {
      return { pushed: false, action: 'budget', reason: PUSH_BUDGET_REASON };
    }
    // The porcelain summary is one witness; asking the remote is the other,
    // and does not depend on the language git prints in.
    if (
      leaseRejected(result.stdout) ||
      remoteHeadMoved(worktree, state.pushTarget, state.headRefName, known)
    ) {
      return {
        pushed: false,
        action: 'resync',
        reason: `the PR head is no longer ${known.slice(0, 12)}: someone else pushed`,
      };
    }
    const detail = (result.stderr || result.stdout).trim().split('\n');
    throw new AutofixPrRefusal(
      'push_failed',
      `git push to ${state.headRefName} failed:\n${detail.slice(-20).join('\n')}`,
    );
  }

  const {
    lastPush: _prevPush,
    alreadyOnRemoteSha: _prevAdopted,
    ...baseState
  } = current;
  writeState(paths.statePath, {
    ...baseState,
    activity: appendActivity(current.activity, 'pushed'),
    lastKnownHeadSha: head,
    pushedShas: [...state.pushedShas, head],
    pushCount: pushes + 1,
    ...(authorizedSnapshotRoundId
      ? { lastPush: { sha: head, snapshotRoundId: authorizedSnapshotRoundId } }
      : {}),
  });
  return {
    pushed: true,
    sha: head,
    pushes: pushes + 1,
    maxPushes,
  };
}

export const pushCommand: CommandModule = {
  command: 'push <pr>',
  describe:
    "Push the worktree's commits to the PR branch: fast-forward only, leased on the known head, never to the default branch",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('task', TASK_OPTION)
      .option('snapshot-round', {
        type: 'string',
        requiresArg: true,
        describe:
          'Round id from the initiating snapshot; required to authorize review thread resolution',
      })
      .option('adopt', {
        type: 'boolean',
        default: false,
        describe:
          'Adopt a commit already pushed to the PR branch outside autofix-pr (requires --snapshot-round matching the active round snapshot; fails closed)',
      }),
  handler: (argv) => {
    const snapshotRound =
      typeof argv['snapshot-round'] === 'string'
        ? argv['snapshot-round']
        : undefined;
    writeStdoutLine(
      JSON.stringify(
        runPush(
          Number(argv['pr']),
          taskArg(argv),
          snapshotRound,
          undefined,
          Boolean(argv['adopt']),
        ),
      ),
    );
  },
};
