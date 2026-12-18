/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, readdir } from 'node:fs/promises';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  autofixPrPaths,
  readGateCursorAsync,
  readStateAsync,
  sameRepository,
  type AutofixPrState,
} from '../../commands/autofix-pr/state.js';
import { expectedAutofixTask } from '../routes/pr-link-lifecycle.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { readGhConfiguredUsers } from './pr-watch-gh-hosts.js';
import { normalizeWatchHost } from './pr-watch-observation.js';
import { tryReadRuntimeWorktreeRoot } from './worktree-root.js';
import type {
  PrTransitionType,
  PrWatchIdentity,
  PrWatchRoleGroup,
} from './pr-watch-store.js';

/**
 * Repair- and feedback-oriented transitions owned by an active `/autofix-pr`
 * watch. Lifecycle terminal transitions (`state_change`) and informational
 * check summaries (`checks_passed`, `checks_awaiting_approval`, `no_checks`)
 * stay outside this set so `/autofix-pr` mutex never swallows them.
 */
export const AUTOFIX_MUTEX_TRANSITION_TYPES: ReadonlySet<PrTransitionType> =
  new Set<PrTransitionType>([
    'ci_failure',
    'merge_conflict',
    'head_change',
    'merge_queue_removed',
    'review_changes_requested',
    'unresolved_review_threads',
    'new_comment',
  ]);

/**
 * Only `fix` and `untyped` deliveries collide with an active `/autofix-pr`
 * watch; independent `review` and `verify` bindings keep receiving their
 * transitions.
 */
export function shouldSuppressForActiveAutofixWatch(
  type: PrTransitionType,
  roleGroup: PrWatchRoleGroup,
): boolean {
  if (!AUTOFIX_MUTEX_TRANSITION_TYPES.has(type)) return false;
  return roleGroup === 'fix' || roleGroup === 'untyped';
}

function splitOwnerRepo(
  repoFull: string,
): { owner: string; repo: string } | undefined {
  const slash = repoFull.indexOf('/');
  if (slash <= 0 || slash === repoFull.length - 1) return undefined;
  return {
    owner: repoFull.slice(0, slash),
    repo: repoFull.slice(slash + 1),
  };
}

/**
 * Compares an autofix state's repository against the watch identity. The watch
 * identity uses `pullRequestKey`, which drops a non-default port (and `www.`),
 * while an autofix state records the endpoint `host` gh was invoked for, so a
 * GHE watch on `host:8443` must still match the identity's bare `host`.
 */
function sameAutofixWatchRepository(
  state: Pick<AutofixPrState, 'host' | 'owner' | 'repo'>,
  pr: PrWatchIdentity,
  repoParts: { owner: string; repo: string },
): boolean {
  const toWatchHost = (host: string): string =>
    normalizeWatchHost(host.trim().replace(/:\d+$/, ''));
  return sameRepository(
    {
      host: toWatchHost(state.host),
      owner: state.owner,
      repo: state.repo,
    },
    {
      host: toWatchHost(pr.host),
      owner: repoParts.owner,
      repo: repoParts.repo,
    },
  );
}

async function isGateStoppedForCurrentWatch(
  gatePath: string,
  state: AutofixPrState,
): Promise<boolean> {
  try {
    const cursor = await readGateCursorAsync(gatePath);
    if (!cursor || cursor.stopped === null) return false;
    if (!state.preparedAt) return true;
    const preparedAtMs = Date.parse(state.preparedAt);
    if (!Number.isFinite(preparedAtMs)) return true;
    const st = await lstat(gatePath);
    return st.mtimeMs >= preparedAtMs;
  } catch {
    // An unreadable/malformed gate cursor cannot prove the watch is live;
    // fail open like every other read failure in this checker.
    return true;
  }
}

async function collectWorkspaceAutofixRoots(
  runtime: WorkspaceRuntime,
): Promise<string[]> {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined): void => {
    if (!candidate) return;
    const normalized = path.resolve(candidate);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    roots.push(candidate);
  };

  add(runtime.workspaceCwd);

  try {
    const sessions = runtime.bridge?.listWorkspaceSessions?.(
      runtime.workspaceCwd,
    );
    if (Array.isArray(sessions)) {
      for (const session of sessions) {
        add(session?.worktree?.path);
      }
    }
  } catch {
    // Bridge unavailable or threw; continue with workspace root and local worktrees.
  }

  try {
    const parsedRoot = tryReadRuntimeWorktreeRoot(runtime);
    const worktreesDir = path.join(
      runtime.workspaceCwd,
      ...(parsedRoot?.segments ?? ['.qwen', 'worktrees']),
    );
    const entries = await readdir(worktreesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        add(path.join(worktreesDir, entry.name));
      }
    }
  } catch {
    // Absent or unreadable worktrees directory is non-fatal.
  }

  return roots;
}

function gateHasTaskToken(gate: string | undefined, taskId: string): boolean {
  if (typeof gate !== 'string') return false;
  const marker = `--task ${taskId}`;
  let index = gate.indexOf(marker);
  while (index !== -1) {
    const before = index === 0 ? undefined : gate[index - 1];
    const after = gate[index + marker.length];
    const beforeBoundary = before === undefined || /\s/.test(before);
    const afterBoundary = after === undefined || /\s/.test(after);
    if (beforeBoundary && afterBoundary) return true;
    index = gate.indexOf(marker, index + 1);
  }
  return false;
}

async function hasActiveCronSchedule(
  runtime: WorkspaceRuntime,
  root: string,
  state: AutofixPrState,
): Promise<boolean> {
  const watch = state.watch;
  const taskId = watch?.task;
  if (!watch || !taskId) return false;
  const expected = expectedAutofixTask(state, watch);
  const taskScopes =
    path.resolve(root) === path.resolve(runtime.workspaceCwd)
      ? [runtime.workspaceCwd]
      : [runtime.workspaceCwd, root];
  for (const scopeCwd of taskScopes) {
    try {
      const tasks = await Storage.runWithResolvedRuntimeBaseDir(
        runtime.sessionRuntimeBaseDir,
        () => readCronTasks(scopeCwd),
      );
      const matching = tasks.filter(
        (task) =>
          (expected !== undefined &&
            task.gate === expected.gate &&
            task.prompt === expected.prompt) ||
          gateHasTaskToken(task.gate, taskId),
      );
      if (
        matching.some(
          (task) =>
            task.enabled !== false &&
            task.disabledByArchive !== true &&
            (task.prLink === undefined || task.prLink.state === 'active'),
        )
      ) {
        return true;
      }
    } catch {
      // Fail open on unreadable cron task storage for this scope.
    }
  }
  return false;
}

async function isAutofixWatchRootActive(
  runtime: WorkspaceRuntime,
  root: string,
  pr: PrWatchIdentity,
  repoParts: { owner: string; repo: string },
): Promise<boolean> {
  const paths = autofixPrPaths(root, pr.number);
  let state: AutofixPrState | null;
  try {
    state = await readStateAsync(paths.statePath);
  } catch {
    return false;
  }
  if (
    !state ||
    state.ended ||
    !state.watch?.task ||
    state.prNumber !== pr.number ||
    !sameAutofixWatchRepository(state, pr, repoParts)
  ) {
    return false;
  }
  if (await isGateStoppedForCurrentWatch(paths.gatePath, state)) {
    return false;
  }
  return hasActiveCronSchedule(runtime, root, state);
}

async function isWorkspaceAutofixWatchActive(
  runtime: WorkspaceRuntime,
  pr: PrWatchIdentity,
  repoParts: { owner: string; repo: string },
): Promise<boolean> {
  if (!runtime.trusted) return false;
  const roots = await collectWorkspaceAutofixRoots(runtime);
  for (const root of roots) {
    if (await isAutofixWatchRootActive(runtime, root, pr, repoParts)) {
      return true;
    }
  }
  return false;
}

export interface PrWatchSelfCommentContext {
  logins: readonly string[];
  commentIds: ReadonlySet<string>;
}

/**
 * Local file-only resolver collecting the daemon's own GitHub identity
 * (`gh` `hosts.yml` `user` per host, plus `viewer` and `postedCommentIds`
 * recorded in local `/autofix-pr` state files across trusted workspaces and
 * their linked worktrees) so self-authored comments do not trigger `new_comment`.
 */
export function createSelfCommentContextResolver(deps: {
  workspaceRegistry: Pick<WorkspaceRegistry, 'listAll'>;
  env?: Readonly<Record<string, string | undefined>>;
  log?: (message: string) => void;
}): (pr: PrWatchIdentity) => Promise<PrWatchSelfCommentContext> {
  return async (pr) => {
    const logins = new Set<string>();
    const commentIds = new Set<string>();

    try {
      const configuredUsers = readGhConfiguredUsers(deps.env ?? {}, deps.log);
      const hostKey = normalizeWatchHost(pr.host.trim().replace(/:\d+$/, ''));
      const ghUser = configuredUsers.get(hostKey);
      if (ghUser) logins.add(ghUser);
    } catch {
      // Fail open: keep checking local autofix state files.
    }

    const repoParts = splitOwnerRepo(pr.repo);
    if (repoParts) {
      try {
        const trustedRuntimes = deps.workspaceRegistry
          .listAll()
          .filter((runtime) => runtime.trusted);
        for (const runtime of trustedRuntimes) {
          const roots = await collectWorkspaceAutofixRoots(runtime);
          for (const root of roots) {
            let state: AutofixPrState | null;
            try {
              state = await readStateAsync(
                autofixPrPaths(root, pr.number).statePath,
              );
            } catch {
              continue;
            }
            if (
              !state ||
              state.prNumber !== pr.number ||
              !sameAutofixWatchRepository(state, pr, repoParts)
            ) {
              continue;
            }
            if (typeof state.viewer === 'string' && state.viewer.trim()) {
              logins.add(state.viewer.trim().toLowerCase());
            }
            if (Array.isArray(state.postedCommentIds)) {
              for (const id of state.postedCommentIds) {
                if (typeof id === 'string' && id.trim()) {
                  commentIds.add(id.trim());
                }
              }
            }
          }
        }
      } catch {
        // Fail open on workspace/fs errors.
      }
    }

    return {
      logins: [...logins],
      commentIds,
    };
  };
}

/**
 * Local file-only check (no git subprocesses, no network calls) determining
 * whether any trusted workspace currently holds an active `/autofix-pr` watch
 * for `pr` (checking both workspace root and linked session worktrees, and
 * requiring a live enabled cron schedule). Fails open (`false`) on read errors
 * so PR watch delivery never crashes or stalls.
 */
export function createActiveAutofixWatchChecker(deps: {
  workspaceRegistry: Pick<WorkspaceRegistry, 'listAll'>;
  log?: (message: string) => void;
}): (
  pr: PrWatchIdentity,
  candidateWorkspaceCwds?: readonly string[],
) => Promise<boolean> {
  return async (pr, candidateWorkspaceCwds) => {
    const repoParts = splitOwnerRepo(pr.repo);
    if (!repoParts) return false;
    try {
      const trustedRuntimes = deps.workspaceRegistry
        .listAll()
        .filter((runtime) => runtime.trusted);
      if (trustedRuntimes.length === 0) return false;

      // Prioritize workspaces that actually hold bindings for this PR so the
      // common case resolves in one stat/read.
      const preferredCwds = new Set(candidateWorkspaceCwds ?? []);
      const ordered = [
        ...trustedRuntimes.filter((r) => preferredCwds.has(r.workspaceCwd)),
        ...trustedRuntimes.filter((r) => !preferredCwds.has(r.workspaceCwd)),
      ];
      for (const runtime of ordered) {
        if (await isWorkspaceAutofixWatchActive(runtime, pr, repoParts)) {
          return true;
        }
      }
      return false;
    } catch (error) {
      deps.log?.(
        `PR watch: active autofix-pr check failed for ${pr.repo}#${pr.number}; proceeding without suppression: ${String(error)}`,
      );
      return false;
    }
  };
}
