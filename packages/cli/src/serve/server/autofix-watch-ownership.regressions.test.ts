/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { writeCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  readSessionPrs,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { autofixPrPaths } from '../../commands/autofix-pr/state.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import {
  observeAutofixWatch,
  readAutofixWatch,
  registerAutofixWatch,
} from './autofix-watch-ownership.js';
import {
  defaultPrWatchDir,
  readPrWatchState,
  writePrWatchState,
} from './pr-watch-store.js';

const pr = { host: 'github.com', repo: 'example/fixture', number: 42 };
const prUrl = 'https://github.com/example/fixture/pull/42';
const task = 'abcdef123456';
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waf-owner-reg-'));
  vi.stubEnv('QWEN_HOME', join(dir, 'home'));
  vi.stubEnv('QWEN_RUNTIME_DIR', join(dir, 'home'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function makeFixture(options: { withSidecar?: boolean } = {}) {
  const sessionId = randomUUID();
  await mkdir(join(dir, '.qwen', 'tmp'), { recursive: true });
  const summary = {
    workspaceCwd: dir,
    sessionId,
    sourceType: 'default',
  };
  const runtime = {
    workspaceCwd: dir,
    workspaceId: 'ws',
    primary: true,
    trusted: true,
    routeFileSystemFactory: {},
    sessionRuntimeBaseDir: join(dir, 'home'),
    bridge: {
      getSessionSummary: () => summary,
    },
  } as unknown as WorkspaceRuntime;
  const registry = {
    getEntryByWorkspaceCwd: () => ({
      state: 'active',
      current: { runtime, guard: { closed: false } },
    }),
    list: () => [runtime],
    listAll: () => [runtime],
    resolveLiveSessionOwner: () => ({ kind: 'found', runtime }),
  } as unknown as WorkspaceRegistry;
  const sidecar = createWorkspaceRuntimeSessionService(
    runtime,
  ).getPrSessionPathForArchiveState(sessionId, 'active');
  if (options.withSidecar !== false) {
    await upsertSessionPr(sidecar, { number: 42, url: prUrl, role: 'fix' });
  }
  const statePath = autofixPrPaths(dir, 42).statePath;
  const localState = {
    version: 1,
    sessionId,
    host: 'github.com',
    owner: 'example',
    repo: 'fixture',
    prNumber: 42,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'head',
    baseRefName: 'main',
    branch: 'b',
    worktreePath: dir,
    viewer: 'v',
    prAuthor: 'a',
    lastKnownHeadSha: 'a'.repeat(40),
    pushedShas: [] as string[],
    handledCommentIds: [] as string[],
    postedCommentIds: [] as string[],
    authorCanPush: true,
    watch: { every: 2, reply: true, instructions: '', task },
  };
  const saveLocalState = () => writeFile(statePath, JSON.stringify(localState));
  await saveLocalState();
  const gate = new AutofixConcurrencyGate();
  const admit = vi.fn(
    async (
      _runtime: WorkspaceRuntime,
      _id: string,
      _text: string,
      _key: string,
      guard: () => Promise<void>,
    ) => {
      await guard();
      return {};
    },
  );
  return {
    sessionId,
    runtime,
    registry,
    sidecar,
    statePath,
    localState,
    saveLocalState,
    gate,
    admit,
    driver: { registry, gate, admit },
    input: {
      workspaceRegistry: registry,
      runtime,
      sessionId,
      task,
      prUrl,
    },
  };
}

it('does not queue or trigger native repair rounds on informational check transitions', async () => {
  const { input, driver, runtime, gate, admit } = await makeFixture();
  await registerAutofixWatch(input);
  const enqueueSpy = vi.spyOn(gate, 'enqueue');

  let clock = Date.now() + 100_000;
  const headSha = 'a'.repeat(40);
  // First full observation baselines the pending CI state.
  await observeAutofixWatch(
    driver,
    runtime,
    prUrl,
    {
      state: 'open',
      headSha,
      checks: 'pending',
      pendingChecks: ['CI'],
      unresolvedReviewThreads: 0,
    },
    ++clock,
  );
  expect(enqueueSpy).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();

  // Transitioning pending -> passing emits checks_passed in the state machine;
  // native autofix must not enqueue or admit a repair round for it.
  await observeAutofixWatch(
    driver,
    runtime,
    prUrl,
    {
      state: 'open',
      headSha,
      checks: 'passing',
      checkEntries: [{ name: 'CI', status: 'success' }],
      unresolvedReviewThreads: 0,
    },
    ++clock,
  );
  await vi.waitFor(() => expect(gate.getSnapshot().running).toHaveLength(0));
  expect(enqueueSpy).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();

  const intentDir = `${defaultPrWatchDir()}-autofix`;
  const afterPassing = await readPrWatchState(intentDir, pr);
  expect(afterPassing.kind).toBe('state');
  if (afterPassing.kind === 'state') {
    expect(afterPassing.state.pending ?? []).toEqual([]);
  }

  // Transitioning to awaiting approval must also stay quiet.
  await observeAutofixWatch(
    driver,
    runtime,
    prUrl,
    {
      state: 'open',
      headSha,
      checks: 'pending',
      awaitingApprovalChecks: ['Approval'],
      checkEntries: [{ name: 'Approval', status: 'action-required' }],
      unresolvedReviewThreads: 0,
    },
    ++clock,
  );
  await vi.waitFor(() => expect(gate.getSnapshot().running).toHaveLength(0));
  expect(enqueueSpy).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();

  // Even a legacy persisted checks_passed pending entry is cleared without
  // admitting a repair round.
  const seeded = await readPrWatchState(intentDir, pr);
  expect(seeded.kind).toBe('state');
  if (seeded.kind === 'state') {
    seeded.state.pending = [
      {
        type: 'checks_passed',
        key: 'legacy-checks-passed',
        summary: 'All checks passed',
        detectedAt: new Date(++clock).toISOString(),
      },
    ];
    await writePrWatchState(intentDir, pr, seeded.state);
  }
  await observeAutofixWatch(
    driver,
    runtime,
    prUrl,
    {
      state: 'open',
      headSha,
      checks: 'passing',
      unresolvedReviewThreads: 0,
    },
    ++clock,
  );
  await vi.waitFor(() => expect(gate.getSnapshot().running).toHaveLength(0));
  expect(admit).not.toHaveBeenCalled();
  const afterDrain = await readPrWatchState(intentDir, pr);
  expect(afterDrain.kind).toBe('state');
  if (afterDrain.kind === 'state') {
    expect(afterDrain.state.pending ?? []).toEqual([]);
  }
});

it('drops handled comment keys on settlement so a mid-round self-reply does not trigger a spare round', async () => {
  const { input, driver, runtime, gate, admit, localState, saveLocalState } =
    await makeFixture();
  await registerAutofixWatch(input);

  let releaseTurn!: () => void;
  admit.mockImplementationOnce(async (_rt, _id, _prompt, _key, guard) => {
    await guard();
    return {
      settled: new Promise<void>((resolve) => {
        releaseTurn = resolve;
      }),
    };
  });

  let clock = Date.now() + 100_000;
  const headSha = 'a'.repeat(40);
  const observeComment = (commentId: string) =>
    observeAutofixWatch(
      driver,
      runtime,
      prUrl,
      {
        state: 'open',
        headSha,
        checks: 'passing',
        unresolvedReviewThreads: 0,
        latestComment: {
          id: commentId,
          createdAt: new Date(clock).toISOString(),
        },
      },
      ++clock,
    );

  // Baseline comment cursor, then trigger round 1 with human comment H1.
  await observeComment('H0');
  await observeComment('H1');
  await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));

  // While round 1 is still running, the fix posts its own reply C_SELF and the
  // observer sees it.
  localState.postedCommentIds.push('C_SELF');
  await saveLocalState();
  await observeComment('C_SELF');

  releaseTurn();
  await vi.waitFor(() => expect(gate.getSnapshot().running).toHaveLength(0));
  // Allow any follow-up queued round to run and settle.
  await new Promise((resolve) => setTimeout(resolve, 40));
  await vi.waitFor(() => expect(gate.getSnapshot().running).toHaveLength(0));
  expect(admit).toHaveBeenCalledTimes(1);

  // A subsequent human comment H2 still triggers normally.
  await observeComment('H2');
  await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(gate.getSnapshot().running).toHaveLength(0));
});

it('rolls back only the newly created fix sidecar on late failure without deleting a concurrent review binding', async () => {
  const { input, sidecar } = await makeFixture({ withSidecar: false });
  expect(await readSessionPrs(sidecar)).toBeNull();

  let promptChecks = 0;
  const concurrentReview = {
    number: 42,
    url: prUrl,
    role: 'review' as const,
    createdAt: new Date(Date.now() + 500).toISOString(),
  };

  // On the second check (after upsertSessionPr succeeded, before writePrWatchState),
  // simulate a concurrent review binding being written and cancel the registration.
  let injectedReview = false;
  await expect(
    registerAutofixWatch({
      ...input,
      assertCallerPromptActive: () => {
        promptChecks += 1;
        if (promptChecks === 2) {
          throw new Error('caller cancelled after upsert');
        }
      },
    }),
  ).rejects.toThrow('caller cancelled after upsert');

  // The fix sidecar created during the aborted registration must be removed and
  // no intent written.
  expect(await readSessionPrs(sidecar)).toEqual([]);
  expect(await readAutofixWatch(pr)).toBeUndefined();

  // Repeat with a concurrent review binding already persisted alongside the
  // newly created fix sidecar before rollback executes.
  const { input: input2, sidecar: sidecar2 } = await makeFixture({
    withSidecar: false,
  });
  await upsertSessionPr(sidecar2, {
    number: 99,
    url: 'https://github.com/example/fixture/pull/99',
    role: 'review',
  });

  let promptChecks2 = 0;
  await expect(
    registerAutofixWatch({
      ...input2,
      assertCallerPromptActive: () => {
        promptChecks2 += 1;
        if (promptChecks2 === 2) {
          injectedReview = true;
          const disk = JSON.parse(readFileSync(sidecar2, 'utf8')) as {
            prs: Array<Record<string, unknown>>;
          };
          disk.prs.push(concurrentReview);
          writeFileSync(sidecar2, JSON.stringify(disk));
          throw new Error('late cancel with concurrent review');
        }
      },
    }),
  ).rejects.toThrow('late cancel with concurrent review');
  expect(injectedReview).toBe(true);

  const remaining = (await readSessionPrs(sidecar2)) ?? [];
  expect(
    remaining.some((entry) => entry.number === 42 && entry.role === 'fix'),
  ).toBe(false);
  expect(
    remaining.some((entry) => entry.number === 42 && entry.role === 'review'),
  ).toBe(true);
  expect(
    remaining.some((entry) => entry.number === 99 && entry.role === 'review'),
  ).toBe(true);
});

it('fails closed on a legacy cron task when no local watch state exists for that PR in any checked root', async () => {
  const { input, runtime, sessionId } = await makeFixture();
  // Seed a legacy cron task for PR #42 on an unrelated workspace that has no
  // local autofix state file for PR #42.
  const foreignDir = await mkdtemp(join(tmpdir(), 'waf-foreign-cron-'));
  try {
    const foreignRuntime = {
      ...runtime,
      workspaceId: 'ws-foreign',
      workspaceCwd: foreignDir,
      bridge: {
        getSessionSummary: () => ({
          workspaceCwd: foreignDir,
          sessionId: 'foreign-session',
          sourceType: 'default',
        }),
      },
    } as unknown as WorkspaceRuntime;
    const registry = {
      ...input.workspaceRegistry,
      list: () => [runtime, foreignRuntime],
      listAll: () => [runtime, foreignRuntime],
    } as unknown as WorkspaceRegistry;

    await Storage.runWithResolvedRuntimeBaseDir(
      foreignRuntime.sessionRuntimeBaseDir,
      () =>
        writeCronTasks(foreignDir, [
          {
            id: 'legacy-job',
            cron: '*/2 * * * *',
            prompt: 'Run /autofix-pr tick example/fixture#42',
            recurring: true,
            createdAt: Date.now(),
            lastFiredAt: null,
            sessionId: 'foreign-session',
            gate: `qwen autofix-pr snapshot 42 --gate --repo example/fixture --host github.com --session ${sessionId} --task 111111abcdef`,
          },
        ]),
    );

    // foreignDir has no local watch state file for PR #42, so cronGateSuperseded
    // must fail closed (sawState === false -> return false) and reject.
    await expect(
      registerAutofixWatch({ ...input, workspaceRegistry: registry }),
    ).rejects.toThrow('active legacy schedule');
  } finally {
    await rm(foreignDir, { recursive: true, force: true });
  }
});
