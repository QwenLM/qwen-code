/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isWorkspaceSubSessionSourceType } from '@qwen-code/acp-bridge/sessionSource';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readSessionPrs } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { isValidSessionId } from '@qwen-code/serve/support/config/session-id.js';
import {
  autofixPrPaths,
  readGateCursor,
  readState,
} from '../../commands/autofix-pr/state.js';
import { withChannelPidfileLockAsync } from '../../commands/channel/pidfile-lock.js';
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
  detectPrTransitions,
  prWatchIdentityFromUrl,
  type PrWatchObservation,
} from './pr-watch-observation.js';
import {
  defaultPrWatchDir,
  listPrWatchStateFiles,
  readPrWatchFile,
  type PrWatchState,
  prWatchFileKey,
  prWatchFilePath,
  readPrWatchState,
  writePrWatchState,
  type PrWatchIdentity,
} from './pr-watch-store.js';
import type { PrWatchWakeOutcome } from './pr-watch-drain.js';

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

function locked<T>(pr: PrWatchIdentity, run: () => Promise<T>) {
  return withChannelPidfileLockAsync(prWatchFilePath(intentDir(), pr), run, {
    dirMode: 0o700,
  });
}

async function readIntent(pr: PrWatchIdentity) {
  const result = await readPrWatchState(intentDir(), pr);
  if (result.kind === 'absent') return undefined;
  if (result.kind === 'error') throw result.error;
  requireMatch(result.kind === 'state' && result.state.autofix);
  return { ...result.state, autofix: result.state.autofix };
}

export async function readAutofixWatch(pr: PrWatchIdentity) {
  return (await readIntent(pr))?.autofix;
}

export async function listAutofixWatchIntents(signal: AbortSignal) {
  const dir = intentDir();
  const rows: PrWatchState[] = [];
  for (const name of await listPrWatchStateFiles(dir)) {
    signal.throwIfAborted();
    const path = join(dir, name);
    const result = await readPrWatchFile(path);
    if (result.kind === 'absent') continue;
    if (result.kind === 'error') throw result.error;
    requireMatch(result.kind === 'state');
    const { state } = result;
    requireMatch(state.autofix && prWatchFilePath(dir, state.pr) === path);
    rows.push(state);
  }
  return rows;
}

function assertRuntime(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  workspaceId: string,
) {
  const current = resolveStrictWorkspaceRuntime(registry, runtime.workspaceCwd);
  requireMatch(
    current.kind === 'ok' &&
      current.runtime === runtime &&
      runtime.workspaceId === workspaceId &&
      !isInternalWorkspaceRuntime(runtime) &&
      !runtime.routeFileSystemFactory.sshWorkspace,
  );
}

function liveOwner(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  sessionId: string,
) {
  assertRuntime(registry, runtime, runtime.workspaceId);
  const owner = registry.resolveLiveSessionOwner(sessionId);
  requireMatch(owner.kind === 'found' && owner.runtime === runtime);
  const summary = runtime.bridge.getSessionSummary(sessionId);
  requireMatch(
    summary.sessionId === sessionId &&
      summary.workspaceCwd === runtime.workspaceCwd &&
      (summary.sourceType === undefined ||
        summary.sourceType === 'default' ||
        isWorkspaceSubSessionSourceType(summary.sourceType)),
  );
  return summary.worktree?.path ?? runtime.workspaceCwd;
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
    (bound.state && bound.state !== 'open')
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
  requireMatch(
    realpathSync(join(root, '.qwen', 'tmp')) ===
      join(realpathSync(root), '.qwen', 'tmp'),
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
      lifecyclePrKey(
        `https://${state.host}/${state.owner}/${state.repo}/pull/${state.prNumber}`,
      ) === prWatchFileKey(pr),
  );
  const prompt = expectedAutofixTask(state, state.watch)?.prompt;
  requireMatch(prompt);
  return {
    prompt,
    digest: createHash('sha256')
      .update(JSON.stringify([realpathSync(root), state.worktreePath, prompt]))
      .digest('hex'),
    headSha: state.lastKnownHeadSha,
    pushed: state.pushedShas,
    posted: state.postedCommentIds,
  };
}

async function checkCron(runtime: WorkspaceRuntime, pr: PrWatchIdentity) {
  const tasks = await Storage.runWithResolvedRuntimeBaseDir(
    runtime.sessionRuntimeBaseDir,
    () => readCronTasks(runtime.workspaceCwd),
  );
  for (const task of tasks) {
    if (!task.gate) continue;
    const gate = parseAutofixGate(task.gate);
    requireMatch(
      gate.kind !== 'unknown' &&
        !(gate.kind === 'snapshot' && gate.pr === pr.number),
    );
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
  liveOwner(workspaceRegistry, runtime, sessionId);
  await locked(pr, async () => {
    const previous = await readAutofixWatch(pr);
    const bound = await binding(runtime, sessionId, pr);
    requireMatch(bound && (!bound.state || bound.state === 'open'));
    await checkCron(runtime, pr);
    const root = liveOwner(workspaceRegistry, runtime, sessionId);
    const { digest, headSha } = watchPrompt(
      root,
      pr,
      sessionId,
      task,
      autonomous,
    );
    input.assertCallerPromptActive?.();
    if (previous) {
      requireMatch(
        previous.workspaceId === runtime.workspaceId &&
          previous.sessionId === sessionId,
      );
      if (previous.task === task) {
        requireMatch(
          !previous.disabled &&
            previous.boundAt === bound.createdAt &&
            previous.promptDigest === digest &&
            previous.autonomous === autonomous,
        );
        return;
      }
    }
    await writePrWatchState(intentDir(), pr, {
      pr,
      headSha,
      lastBoundAt: new Date().toISOString(),
      autofix: {
        workspaceId: runtime.workspaceId,
        sessionId,
        task,
        autonomous,
        disabled: false,
        boundAt: bound.createdAt,
        promptDigest: digest,
      },
    });
  });
}

export async function disableAutofixWatch(input: Registration) {
  const { workspaceRegistry, runtime, sessionId, prUrl, task } = input;
  const pr = prWatchIdentityFromUrl(prUrl);
  requireMatch(pr && lifecyclePrKey(prUrl) === prWatchFileKey(pr));
  await locked(pr, async () => {
    const state = await readIntent(pr);
    liveOwner(workspaceRegistry, runtime, sessionId);
    requireMatch(
      state &&
        state.autofix.workspaceId === runtime.workspaceId &&
        state.autofix.sessionId === sessionId &&
        state.autofix.task === task,
    );
    input.assertCallerPromptActive?.();
    state.autofix.disabled = true;
    await writePrWatchState(intentDir(), pr, state);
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
  ) => Promise<{ settled?: Promise<void>; failed?: () => boolean }>;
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
  await locked(pr, async () => {
    const previous = await readIntent(pr);
    if (
      !previous ||
      previous.autofix.disabled ||
      previous.autofix.task !== task ||
      startedAt <= Date.parse(previous.observedAt ?? previous.lastBoundAt!)
    )
      return;
    const bound = await binding(runtime, sessionId, pr);
    if (bound?.createdAt !== owner.boundAt) {
      previous.autofix.disabled = true;
      await writePrWatchState(intentDir(), pr, previous);
      return;
    }
    assertRuntime(driver.registry, runtime, owner.workspaceId);
    const { state } = detectPrTransitions(
      pr,
      previous,
      observation,
      new Date(startedAt).toISOString(),
    );
    state.autofix = owner;
    if (state.state !== 'open') {
      owner.disabled = true;
      delete state.pending;
      delete state.commentsChangedAt;
      await writePrWatchState(intentDir(), pr, state);
      return;
    }
    state.commentsChangedAt = previous.commentsChangedAt;
    if (
      previous.headSha &&
      ((state.latestComment &&
        state.latestComment.id !== previous.latestComment?.id) ||
        (state.unresolvedReviewThreads ?? 0) >
          (previous.unresolvedReviewThreads ?? 0) ||
        (state.reviewDecision === 'changes_requested' &&
          previous.reviewDecision !== state.reviewDecision))
    )
      state.commentsChangedAt = state.observedAt;
    await writePrWatchState(intentDir(), pr, state);
    if (!state.pending?.length && !state.commentsChangedAt) return;
    driver.gate.enqueue(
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
        const live = driver.registry.resolveLiveSessionOwner(sessionId);
        const wake =
          live.kind === 'not_found'
            ? await driver.wake?.(runtime, sessionId)
            : undefined;
        if (live.kind === 'not_found' && wake?.kind !== 'restored') return;
        try {
          const batch = await locked(pr, async () => {
            const current = await readIntent(pr);
            if (
              !current ||
              current.autofix.disabled ||
              current.autofix.task !== task ||
              (!current.pending?.length && !current.commentsChangedAt)
            )
              return;
            await checkCron(runtime, pr);
            requireMatch(
              (await binding(runtime, sessionId, pr))?.createdAt ===
                owner.boundAt,
            );
            const validate = () => {
              requireMatch(!lease.isReleased());
              const root = liveOwner(driver.registry, runtime, sessionId);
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
            const { prompt, pushed, posted } = validate();
            const actionable =
              (current.commentsChangedAt &&
                (!current.latestComment ||
                  !posted.includes(current.latestComment.id))) ||
              current.pending?.some(
                (entry) =>
                  entry.type !== 'head_change' ||
                  !entry.headSha ||
                  !pushed.includes(entry.headSha),
              );
            const keys = new Set(current.pending?.map((p) => p.key));
            const comments = current.commentsChangedAt;
            const digest = createHash('sha256')
              .update(JSON.stringify([[...keys], comments]))
              .digest('hex');
            const receipt = actionable
              ? await driver.admit(
                  runtime,
                  sessionId,
                  prompt,
                  `autofix:${task}:${digest}`,
                  async () => {
                    requireMatch(
                      (await binding(runtime, sessionId, pr))?.createdAt ===
                        owner.boundAt,
                    );
                    validate();
                  },
                )
              : undefined;
            return { keys, comments, receipt };
          });
          if (!batch) return;
          // Release the file lock during the turn so new observations can accumulate.
          await batch.receipt?.settled;
          if (batch.receipt?.failed?.()) return;
          await locked(pr, async () => {
            const latest = await readIntent(pr);
            if (
              !latest ||
              latest.autofix.disabled ||
              latest.autofix.task !== task
            )
              return;
            latest.pending = latest.pending?.filter(
              (p) => !batch.keys.has(p.key),
            );
            if (!latest.pending?.length) delete latest.pending;
            if (latest.commentsChangedAt === batch.comments)
              delete latest.commentsChangedAt;
            await writePrWatchState(intentDir(), pr, latest);
          });
        } finally {
          if (wake?.kind === 'restored') await wake.release();
        }
      },
    );
  });
}
