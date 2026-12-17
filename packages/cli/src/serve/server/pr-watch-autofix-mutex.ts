/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat } from 'node:fs/promises';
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
    return false;
  }
}

async function isCronScheduleExplicitlyDisabled(
  runtime: WorkspaceRuntime,
  state: AutofixPrState,
): Promise<boolean> {
  const watch = state.watch;
  if (!watch?.task) return false;
  const expected = expectedAutofixTask(state, watch);
  const taskToken = `--task ${watch.task}`;
  try {
    const tasks = await Storage.runWithResolvedRuntimeBaseDir(
      runtime.sessionRuntimeBaseDir,
      () => readCronTasks(runtime.workspaceCwd),
    );
    const matching = tasks.filter(
      (task) =>
        (expected !== undefined &&
          task.gate === expected.gate &&
          task.prompt === expected.prompt) ||
        (typeof task.gate === 'string' && task.gate.includes(taskToken)),
    );
    if (matching.length === 0) return false;
    return matching.every(
      (task) =>
        task.enabled === false ||
        task.disabledByArchive === true ||
        (task.prLink !== undefined && task.prLink.state !== 'active'),
    );
  } catch {
    return false;
  }
}

async function isWorkspaceAutofixWatchActive(
  runtime: WorkspaceRuntime,
  pr: PrWatchIdentity,
  repoParts: { owner: string; repo: string },
): Promise<boolean> {
  if (!runtime.trusted) return false;
  const paths = autofixPrPaths(runtime.workspaceCwd, pr.number);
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
    !sameRepository(state, {
      host: pr.host,
      owner: repoParts.owner,
      repo: repoParts.repo,
    })
  ) {
    return false;
  }
  if (await isGateStoppedForCurrentWatch(paths.gatePath, state)) {
    return false;
  }
  if (await isCronScheduleExplicitlyDisabled(runtime, state)) {
    return false;
  }
  return true;
}

/**
 * Local file-only check (no git subprocesses, no network calls) determining
 * whether any trusted workspace currently holds an active `/autofix-pr` watch
 * for `pr`. Fails open (`false`) on read errors so PR watch delivery never
 * crashes or stalls.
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
