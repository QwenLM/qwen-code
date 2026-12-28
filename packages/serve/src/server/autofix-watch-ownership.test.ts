/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createAutofixWatchReconciler } from './autofix-watch-reconciler.js';
import { listAutofixPrWatches } from '../routes/autofix-pr-watches.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { writeCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  readSessionPrs,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { autofixPrPaths } from '../support/commands/autofix-pr/state.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import {
  confirmsAutofixOwner,
  disableAutofixWatch,
  listAutofixWatchIntents,
  observeAutofixWatch,
  peekRegisteredAutofixOwner,
  readAutofixWatch,
  registerAutofixWatch,
} from './autofix-watch-ownership.js';
import { createPrWatchDeps } from './pr-watch-deps.js';
import {
  createPrWatchDrainState,
  runPrWatchDrainTick,
} from './pr-watch-drain.js';
import {
  buildPrWatchOwnerRecord,
  defaultPrWatchDir,
  prWatchFileKey,
  prWatchOwnerPath,
  readPrWatchState,
  writePrWatchState,
} from './pr-watch-store.js';
import {
  resolvePrWatchSubscription,
  resolveSessionPrWatchConfig,
} from './pr-watch-config.js';

const pr = { host: 'github.com', repo: 'example/fixture', number: 42 };
const prUrl = 'https://github.com/example/fixture/pull/42';
const sessionId = randomUUID();
const task = 'abcdef123456';
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waf-owner-'));
  vi.stubEnv('QWEN_HOME', join(dir, 'home'));
  vi.stubEnv('QWEN_RUNTIME_DIR', join(dir, 'home'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function fixture(child = true, autonomous = false) {
  const root = child ? join(dir, 'child') : dir;
  await mkdir(join(root, '.qwen', 'tmp'), { recursive: true });
  const parentSessionId = randomUUID();
  const summary = {
    workspaceCwd: dir,
    sessionId,
    ...(child
      ? {
          parentSessionId,
          sourceType: 'sub_session',
          worktree: { path: root },
        }
      : { sourceType: 'default' }),
  };
  const parentSummary = {
    workspaceCwd: dir,
    sessionId: parentSessionId,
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
      getSessionSummary: (id: string) =>
        id === parentSessionId ? parentSummary : summary,
    },
  } as unknown as WorkspaceRuntime;
  const registry = {
    getEntryByWorkspaceCwd: () => ({
      state: 'active',
      current: { runtime, guard: { closed: false } },
    }),
    listAll: () => [runtime],
    resolveLiveSessionOwner: () => ({ kind: 'found', runtime }),
  } as unknown as WorkspaceRegistry;
  const sidecar = createWorkspaceRuntimeSessionService(
    runtime,
  ).getPrSessionPathForArchiveState(sessionId, 'active');
  await upsertSessionPr(sidecar, { number: 42, url: prUrl, role: 'fix' });
  const file = autofixPrPaths(root, 42).statePath;
  const state = {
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
    worktreePath: root,
    viewer: 'v',
    prAuthor: 'a',
    lastKnownHeadSha: 'a'.repeat(40),
    pushedShas: [] as string[],
    handledCommentIds: [] as string[],
    postedCommentIds: [] as string[],
    authorCanPush: true,
    ...(autonomous ? { autonomous: true } : {}),
    watch: { every: 2, reply: true, instructions: '', task },
  };
  const save = () => writeFile(file, JSON.stringify(state));
  await save();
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
  const driver = { registry, gate, admit };
  const input = {
    workspaceRegistry: registry,
    runtime,
    sessionId,
    task,
    prUrl,
    autonomous,
  };
  let time = Date.now() + 100000;
  const tick = (head = 'a', comment?: string) =>
    observeAutofixWatch(
      driver,
      runtime,
      prUrl,
      {
        state: 'open',
        headSha: head.repeat(40),
        checks: 'passing',
        unresolvedReviewThreads: 0,
        ...(comment
          ? {
              latestComment: {
                id: comment,
                createdAt: new Date().toISOString(),
              },
            }
          : {}),
      },
      ++time,
    );
  const idle = () =>
    vi.waitFor(() => expect(gate.getSnapshot().running).toHaveLength(0));
  return { input, gate, driver, admit, tick, idle, sidecar, state, save };
}

it.each([true, false])(
  'pins the requested session, preserves Ask/Auto and persists the consumed edge (child=%s)',
  async (child) => {
    const { input, tick, admit, idle, driver } = await fixture(child, !child);
    await tick();
    await tick('b');
    expect(await readAutofixWatch(pr)).toBeUndefined();
    await Promise.all([
      registerAutofixWatch(input),
      registerAutofixWatch(input),
    ]);
    expect(await readAutofixWatch(pr)).toMatchObject({
      workspaceId: 'ws',
      sessionId,
      task,
      disabled: false,
      autonomous: !child,
    });
    await tick();
    expect(admit).not.toHaveBeenCalled();
    await tick('b');
    await idle();
    expect(admit).toHaveBeenCalledWith(
      input.runtime,
      sessionId,
      `Run /autofix-pr tick example/fixture#42 --task ${task}${child ? '' : ' --autonomous'}`,
      expect.any(String),
      expect.any(Function),
    );
    driver.gate = new AutofixConcurrencyGate();
    await registerAutofixWatch(input);
    await tick('b');
    expect(
      await listAutofixWatchIntents(new AbortController().signal),
    ).toMatchObject([
      {
        pr,
        state: 'open',
        headSha: 'b'.repeat(40),
        autofix: { sessionId, task },
      },
    ]);
    expect(driver.gate.getSnapshot().running).toHaveLength(0);
    expect(admit).toHaveBeenCalledTimes(1);
  },
);

it('reconstructs native ownership after restart without cron, respects the lease and stops', async () => {
  const { input, gate, tick } = await fixture(false);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const registry = input.workspaceRegistry;
  Object.assign(registry, {
    list: () => [input.runtime],
    getByWorkspaceId: () => input.runtime,
    getEntryByWorkspaceId: registry.getEntryByWorkspaceCwd,
  });
  await registerAutofixWatch(input);
  await tick();
  const service = createAutofixWatchReconciler(registry, gate);
  await service.reconcile();
  const listing = await listAutofixPrWatches(dir);
  const watch = listing.watches[0]!;
  const evidence = () => service.evidence(watch, listing.root!);
  expect(evidence()).toEqual({
    status: 'present',
    nativeWorkspaceId: 'ws',
    lastCheck: expect.any(String),
    boundAt: expect.any(String),
  });
  expect(service.evidence({ ...watch, session: 'other' }, listing.root!)).toBe(
    'unknown',
  );
  const lease = gate.enqueue(
    {
      prKey: 'github.com/example/fixture#42',
      sessionId,
      workspaceCwd: dir,
      reason: 'start',
    },
    async () => {},
  );
  expect(evidence()).toMatchObject({
    status: 'fixing',
    nativeWorkspaceId: 'ws',
  });
  await lease.done;
  await disableAutofixWatch(input);
  await service.reconcile();
  expect(evidence()).toMatchObject({ status: 'completed' });
  expect(evidence()).not.toHaveProperty('nativeWorkspaceId');
  await service.stop();
});

it('retains a first observed head change across the start lease and terminates on merge without waking', async () => {
  const { input, tick, gate, driver, admit, idle } = await fixture();
  await registerAutofixWatch(input);
  let finish!: () => void;
  const busy = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const start = gate.enqueue(
    {
      prKey: 'github.com/example/fixture#42',
      sessionId,
      workspaceCwd: dir,
      reason: 'start',
    },
    () => busy,
  );
  await tick('b');
  expect(admit).not.toHaveBeenCalled();
  finish();
  await start.done;
  await tick('b');
  await idle();
  expect(admit).toHaveBeenCalledTimes(1);
  await observeAutofixWatch(
    driver,
    input.runtime,
    prUrl,
    { state: 'merged', headSha: 'b'.repeat(40), checks: 'passing' },
    Date.now() + 200000,
  );
  expect((await readAutofixWatch(pr))?.disabled).toBe(true);
  expect(admit).toHaveBeenCalledTimes(1);
});

it('skips a superseded legacy cron generation, rejects active ones, and fails closed without local state', async () => {
  const { input } = await fixture(false);
  const writeCron = (gateTask: string, cwd = dir, sid: string = sessionId) =>
    Storage.runWithResolvedRuntimeBaseDir(
      input.runtime.sessionRuntimeBaseDir,
      () =>
        writeCronTasks(cwd, [
          {
            id: 'job1',
            cron: '*/2 * * * *',
            prompt: 'Run /autofix-pr tick example/fixture#42',
            recurring: true,
            createdAt: Date.now(),
            lastFiredAt: null,
            sessionId: sid,
            gate: `qwen autofix-pr snapshot 42 --gate --repo example/fixture --host github.com --session ${sessionId} --task ${gateTask}`,
          },
        ]),
    );

  await writeCron('111111abcdef');
  await expect(registerAutofixWatch(input)).resolves.toBeUndefined();

  await writeCron(task);
  await expect(registerAutofixWatch(input)).rejects.toThrow(
    'active legacy schedule',
  );

  // Without any local watch state in the checked workspace, fail closed.
  await writeCron('111111abcdef');
  const foreignDir = await mkdtemp(join(tmpdir(), 'waf-foreign-cron-'));
  try {
    const foreignRt = {
      ...input.runtime,
      workspaceId: 'ws-foreign',
      workspaceCwd: foreignDir,
      bridge: {
        getSessionSummary: () => ({
          workspaceCwd: foreignDir,
          sessionId: 'foreign',
          sourceType: 'default',
        }),
      },
    } as unknown as WorkspaceRuntime;
    await writeCron('111111abcdef', foreignDir, 'foreign');
    await expect(
      registerAutofixWatch({
        ...input,
        workspaceRegistry: {
          ...input.workspaceRegistry,
          list: () => [input.runtime, foreignRt],
        } as unknown as WorkspaceRegistry,
      }),
    ).rejects.toThrow('active legacy schedule');
  } finally {
    await rm(foreignDir, { recursive: true, force: true });
  }
});

it('retries a failed native turn and does not acknowledge signals arriving during its successor', async () => {
  const { input, tick, admit, idle } = await fixture();
  await registerAutofixWatch(input);
  let finish!: () => void;
  const settled = new Promise<void>((done) => {
    finish = done;
  });
  admit
    .mockResolvedValueOnce({ failed: () => true })
    .mockResolvedValueOnce({ settled });
  await tick('b');
  await idle();
  await tick('b');
  expect(admit).toHaveBeenCalledTimes(1);
  // Advance past the persisted retry backoff without forging Date.now() ahead
  // of real filesystem mtime (which proper-lockfile uses for staleness checks).
  const intentStoreDir = `${defaultPrWatchDir()}-autofix`;
  const saved = await readPrWatchState(intentStoreDir, pr);
  expect(saved.kind).toBe('state');
  if (saved.kind === 'state' && saved.state.autofixRetry) {
    saved.state.autofixRetry.nextAt = new Date(Date.now() - 1000).toISOString();
    await writePrWatchState(intentStoreDir, pr, saved.state);
  }
  await tick('b');
  await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(2));
  expect(admit.mock.calls[1][3]).toBe(admit.mock.calls[0][3]);
  await tick('c', 'c1');
  finish();
  await idle();
  await tick('c', 'c1');
  await idle();
  await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(3));
  expect(admit.mock.calls[2][3]).not.toBe(admit.mock.calls[1][3]);
});

it('does not consume a pending edge when the owner is busy at admission', async () => {
  const { input, tick, admit, idle } = await fixture();
  await registerAutofixWatch(input);
  await tick();
  admit.mockRejectedValueOnce(new Error('busy'));
  await tick('b');
  await idle();
  await tick('b');
  await idle();
  expect(admit).toHaveBeenCalledTimes(2);
  await tick('b');
  await idle();
  expect(admit).toHaveBeenCalledTimes(2);
});

it('rechecks the prompt inside the serialization boundary before changing ownership', async () => {
  const { input } = await fixture();
  const cancelled = {
    ...input,
    assertCallerPromptActive: () => {
      throw new Error('cancelled');
    },
  };
  await expect(registerAutofixWatch(cancelled)).rejects.toThrow('cancelled');
  expect(await readAutofixWatch(pr)).toBeUndefined();
  await registerAutofixWatch(input);
  await expect(disableAutofixWatch(cancelled)).rejects.toThrow('cancelled');
  expect((await readAutofixWatch(pr))?.disabled).toBe(false);
});

it('accepts human-launched workspace children but not scheduled tasks', async () => {
  const { input } = await fixture();
  const summary = input.runtime.bridge.getSessionSummary(sessionId);
  Object.assign(summary, { sourceType: 'scheduled_task' });
  await expect(registerAutofixWatch(input)).rejects.toThrow();
  Object.assign(summary, { sourceType: 'workspace_send' });
  await registerAutofixWatch(input);
  expect((await readAutofixWatch(pr))?.sessionId).toBe(sessionId);
});

it('fences queued signals, stale stops, silent rebinding and duplicate registration after stop', async () => {
  const { input, tick, gate, idle, admit, state, save, sidecar } =
    await fixture();
  await registerAutofixWatch(input);
  await tick();
  gate.pause();
  await tick('b');
  expect(gate.getSnapshot().queued).toHaveLength(1);
  await disableAutofixWatch(input);
  gate.resume();
  await idle();
  await expect(registerAutofixWatch(input)).rejects.toThrow();
  state.watch.task = 'aaaaaaaaaaaa';
  await save();
  await registerAutofixWatch({ ...input, task: state.watch.task });
  await expect(disableAutofixWatch(input)).rejects.toThrow();
  await tick('b');
  await rm(sidecar);
  await tick('c');
  await upsertSessionPr(sidecar, { number: 42, url: prUrl });
  await tick('d');
  await idle();
  expect(await readAutofixWatch(pr)).toMatchObject({
    disabled: true,
    task: state.watch.task,
  });
  expect(admit).not.toHaveBeenCalled();
});

it('rejects foreign owners, untrusted primary, mismatched permission and stale generations', async () => {
  const { input, tick, admit, state, save, idle } = await fixture();
  await expect(
    registerAutofixWatch({ ...input, autonomous: true }),
  ).rejects.toThrow();
  await expect(
    registerAutofixWatch({ ...input, sessionId: randomUUID() }),
  ).rejects.toThrow();
  await expect(
    registerAutofixWatch({
      ...input,
      prUrl: prUrl.replace('github.com', 'github.com:8443'),
    }),
  ).rejects.toThrow();
  await registerAutofixWatch(input);
  await tick();
  Object.assign(input.runtime, { trusted: false });
  await expect(tick('b')).rejects.toThrow();
  Object.assign(input.runtime, { trusted: true });
  state.watch.task = '000000000000';
  await save();
  await tick('b');
  await idle();
  expect(admit).not.toHaveBeenCalled();
});

it('keeps one review signal across quiet observations and skips a revoked queued wake', async () => {
  const { input, gate, tick, driver, idle, admit } = await fixture();
  await registerAutofixWatch(input);
  await tick();
  gate.pause();
  await tick('a', 'c1');
  await tick('a', 'c1');
  gate.resume();
  await idle();
  expect(admit).toHaveBeenCalledTimes(1);
  gate.pause();
  await tick('a', 'c2');
  await disableAutofixWatch(input);
  const wake = vi.fn();
  Object.assign(driver, { wake });
  Object.assign(driver.registry, {
    resolveLiveSessionOwner: () => ({ kind: 'not_found' }),
  });
  gate.resume();
  await idle();
  expect(wake).not.toHaveBeenCalled();
  expect(admit).toHaveBeenCalledTimes(1);
});

it('wires native observation with the global driver off and excludes the PR from legacy delivery', async () => {
  const { input, gate } = await fixture();
  const { watch, drain, drainEnabled } = createPrWatchDeps({
    workspaceRegistry: input.workspaceRegistry,
    autofixGate: gate,
    subscription: resolvePrWatchSubscription(
      resolveSessionPrWatchConfig(undefined, {}),
      [],
    ),
    wakeDormant: true,
    archiveCoordinator: () => undefined,
    restore: async () => ({ kind: 'cancelled' }),
    hostedGithubChannels: () => [],
  });
  expect(drainEnabled).toBe(false);
  expect(await drain.hasAutofixOwner!(pr)).toBe(false);
  await registerAutofixWatch(input);
  expect(await drain.hasAutofixOwner!(pr)).toBe(true);
  gate.pause();
  const now = Date.now() + 10000;
  for (const [i, checks] of (['passing', 'failing'] as const).entries())
    await watch.observeAutofix!(
      input.runtime,
      prUrl,
      { state: 'open', headSha: 'a'.repeat(40), checks },
      now + i,
    );
  expect(gate.getSnapshot().queued).toMatchObject([
    { sessionId, workspaceCwd: dir, prKey: 'github.com/example/fixture#42' },
  ]);
  gate.dispose();
  const handlePrWatchState = vi.fn();
  const admitPrompt = vi.fn();
  const pending = [
    {
      type: 'ci_failure' as const,
      key: 'ci',
      summary: 'failed',
      detectedAt: new Date().toISOString(),
    },
  ];
  await writePrWatchState(drain.watchDir, pr, { pr, pending });
  await runPrWatchDrainTick(
    [input.runtime],
    {
      ...drain,
      scanBindings: async () => ({
        partial: false,
        bindings: [
          { workspaceCwd: dir, sessionId, prs: [{ number: 42, url: prUrl }] },
        ],
      }),
      autofixCentralDriver: { isEnabled: () => true, handlePrWatchState },
      admitPrompt,
    },
    createPrWatchDrainState(),
  );
  expect(handlePrWatchState).not.toHaveBeenCalled();
  expect(admitPrompt).not.toHaveBeenCalled();
  const after = await readPrWatchState(drain.watchDir, pr);
  expect(after.kind === 'state' && !after.state.pending).toBe(true);
});

it('tracks peekRegisteredAutofixOwner, blocks ineligible lineage, enforces take-over local cleanup and retires old tasks', async () => {
  const { input, state, save } = await fixture(false);
  const prKey = prWatchFileKey(pr);
  expect(peekRegisteredAutofixOwner(prKey)).toBeUndefined();
  await registerAutofixWatch(input);
  expect(peekRegisteredAutofixOwner(prKey)).toEqual({
    workspaceId: 'ws',
    sessionId,
    task,
    scheduler: 'native',
  });

  // Ineligible caller with sourceId cannot register or disable.
  const otherSessionId = randomUUID();
  const originalGetSummary = input.runtime.bridge.getSessionSummary;
  const sourceIdSummary = {
    workspaceCwd: dir,
    sessionId: otherSessionId,
    sourceType: 'default',
    sourceId: 'scheduled_task_run:t1',
  };
  input.runtime.bridge.getSessionSummary = ((id: string) =>
    id === otherSessionId
      ? sourceIdSummary
      : originalGetSummary(id)) as typeof originalGetSummary;
  await expect(
    disableAutofixWatch({
      ...input,
      sessionId: otherSessionId,
      takeOver: true,
    }),
  ).rejects.toThrow();

  // Legitimate peer session cannot take-over disable while local state is still live.
  const peerSessionId = randomUUID();
  const peerSummary = {
    workspaceCwd: dir,
    sessionId: peerSessionId,
    sourceType: 'default',
  };
  input.runtime.bridge.getSessionSummary = ((id: string) =>
    id === peerSessionId
      ? peerSummary
      : originalGetSummary(id)) as typeof originalGetSummary;
  await expect(
    disableAutofixWatch({
      ...input,
      sessionId: peerSessionId,
      takeOver: true,
    }),
  ).rejects.toThrow();

  // After local cleanup ends the watch, peer session takeOver disable succeeds.
  await rm(autofixPrPaths(dir, 42).statePath, { force: true });
  await disableAutofixWatch({
    ...input,
    sessionId: peerSessionId,
    takeOver: true,
  });
  expect(peekRegisteredAutofixOwner(prKey)).toBeUndefined();
  expect((await readAutofixWatch(pr))?.disabled).toBe(true);

  // Replaying the retired task is rejected, while a new task from peerSessionId succeeds.
  const nextTask = 'abcdef012345';
  state.sessionId = peerSessionId;
  state.watch = { ...state.watch, task };
  await save();
  await expect(
    registerAutofixWatch({ ...input, sessionId: peerSessionId, task }),
  ).rejects.toThrow();
  state.watch = { ...state.watch, task: nextTask };
  await save();
  await registerAutofixWatch({
    ...input,
    sessionId: peerSessionId,
    task: nextTask,
  });
  expect(peekRegisteredAutofixOwner(prKey)).toEqual({
    workspaceId: 'ws',
    sessionId: peerSessionId,
    task: nextTask,
    scheduler: 'native',
  });
});

it('defers round delivery when another daemon holds the cross-process PR lease', async () => {
  const { input, tick, admit, idle } = await fixture(false);
  await registerAutofixWatch(input);
  const leaseDir = join(
    `${defaultPrWatchDir()}-autofix`,
    'leases',
    createHash('sha1').update(prWatchFileKey(pr)).digest('hex'),
  );
  await mkdir(leaseDir, { recursive: true });
  await writeFile(
    prWatchOwnerPath(leaseDir),
    JSON.stringify({
      ...buildPrWatchOwnerRecord(),
      nonce: 'foreign-daemon-nonce',
    }),
    'utf-8',
  );
  await tick('b');
  await idle();
  expect(admit).not.toHaveBeenCalled();
});

it('wakes a child watch when its ordinary parent is cold using persisted creation metadata, and rejects cold channel parents', async () => {
  const { input, tick, admit, idle } = await fixture(true);
  const childSummary = input.runtime.bridge.getSessionSummary(sessionId);
  const parentId = childSummary.parentSessionId!;
  await registerAutofixWatch(input);
  await tick();

  // Simulate daemon restart where the parent session is cold (not live).
  const origResolve = input.workspaceRegistry.resolveLiveSessionOwner;
  input.workspaceRegistry.resolveLiveSessionOwner = ((id: string) =>
    id === parentId
      ? { kind: 'not_found' as const }
      : origResolve(id)) as typeof origResolve;
  const service = createWorkspaceRuntimeSessionService(input.runtime);
  const parentFile = service
    .getPrSessionPathForArchiveState(parentId, 'active')
    .replace(/\.pr\.json$/, '.jsonl');
  await mkdir(join(parentFile, '..'), { recursive: true });
  const writeParent = (systemPayload: Record<string, unknown>) =>
    writeFile(
      parentFile,
      [
        { type: 'system', subtype: 'session_source', systemPayload },
        { type: 'user' },
      ]
        .map((row) =>
          JSON.stringify({
            uuid: randomUUID(),
            parentUuid: null,
            sessionId: parentId,
            timestamp: new Date().toISOString(),
            cwd: dir,
            version: '0.30.3',
            ...row,
          }),
        )
        .join('\n') + '\n',
      'utf-8',
    );
  await writeParent({ sourceType: 'default' });
  await tick('b');
  await idle();
  expect(admit).toHaveBeenCalledTimes(1);

  // If the cold parent was created by a channel source, reject delivery.
  await writeParent({ sourceType: 'channel', sourceId: 'chan-1' });
  await tick('c');
  await idle();
  expect(admit).toHaveBeenCalledTimes(1);
});

it('does not clobber existing review sidecars and rolls back only created fix sidecar on late cancel', async () => {
  const { input, sidecar } = await fixture(false);
  await rm(sidecar, { force: true });
  await upsertSessionPr(sidecar, { number: 42, url: prUrl, role: 'review' });
  await expect(registerAutofixWatch(input)).rejects.toThrow();
  expect(
    (await readPrWatchState(`${defaultPrWatchDir()}-autofix`, pr)).kind,
  ).toBe('absent');

  await rm(sidecar, { force: true });
  await upsertSessionPr(sidecar, {
    number: 99,
    url: 'https://github.com/example/fixture/pull/99',
    role: 'review',
  });
  let checks = 0;
  await expect(
    registerAutofixWatch({
      ...input,
      assertCallerPromptActive: () => {
        if (++checks >= 2) {
          const disk = JSON.parse(readFileSync(sidecar, 'utf8')) as {
            prs: Array<Record<string, unknown>>;
          };
          disk.prs.push({
            number: 42,
            url: prUrl,
            role: 'review',
            createdAt: new Date(Date.now() + 500).toISOString(),
          });
          writeFileSync(sidecar, JSON.stringify(disk));
          throw new Error('late cancel');
        }
      },
    }),
  ).rejects.toThrow('late cancel');
  expect(await readAutofixWatch(pr)).toBeUndefined();
  const kept = (await readSessionPrs(sidecar)) ?? [];
  expect([
    kept.some((e) => e.number === 42 && e.role === 'fix'),
    kept.some((e) => e.number === 42 && e.role === 'review'),
    kept.some((e) => e.number === 99 && e.role === 'review'),
  ]).toEqual([false, true, true]);
});

it('tombstones an active native intent when its local watch state disappears', async () => {
  const { input, tick, admit } = await fixture();
  await registerAutofixWatch(input);
  await rm(autofixPrPaths(join(dir, 'child'), 42).statePath, { force: true });
  await tick('b');
  expect((await readAutofixWatch(pr))?.disabled).toBe(true);
  expect(peekRegisteredAutofixOwner(prWatchFileKey(pr))).toBeUndefined();
  expect(admit).not.toHaveBeenCalled();
});

it('does not wake a dormant owner for a retry-backoff native watch', async () => {
  const { input, tick, admit, idle, driver, gate } = await fixture();
  await registerAutofixWatch(input);
  admit.mockResolvedValueOnce({ failed: () => true });
  await tick('b');
  await idle();
  expect(admit).toHaveBeenCalledTimes(1);
  const wake = vi.fn(async () => ({
    kind: 'restored' as const,
    release: vi.fn(async () => undefined),
  }));
  (driver as { wake?: typeof wake }).wake = wake;
  (
    input.workspaceRegistry as unknown as {
      resolveLiveSessionOwner: () => { kind: 'not_found' };
    }
  ).resolveLiveSessionOwner = () => ({ kind: 'not_found' });
  await tick('b');
  await vi.waitFor(() => expect(gate.getSnapshot().running).toHaveLength(0));
  expect(admit).toHaveBeenCalledTimes(1);
  expect(wake).not.toHaveBeenCalled();
});

it('does not confirm or tombstone a watch whose local state is unreadable', async () => {
  const { input, tick, admit } = await fixture();
  await registerAutofixWatch(input);
  const gatePath = autofixPrPaths(join(dir, 'child'), 42).gatePath;
  await writeFile(gatePath, '{not-json');
  await tick('b');
  const intents = await listAutofixWatchIntents(new AbortController().signal);
  expect(intents[0]?.autofix?.disabled).toBe(false);
  expect(
    await confirmsAutofixOwner(
      input.workspaceRegistry,
      input.runtime,
      intents[0]!,
    ),
  ).toBe(false);
  expect(admit).not.toHaveBeenCalled();
});

it('does not tombstone an active watch when its recorded worktree root disappears', async () => {
  const { input, tick, admit } = await fixture();
  await registerAutofixWatch(input);
  await rename(join(dir, 'child'), join(dir, 'moved-child'));
  await tick();
  await tick('b');
  const intents = await listAutofixWatchIntents(new AbortController().signal);
  expect(intents[0]?.autofix?.disabled).toBe(false);
  expect(admit).not.toHaveBeenCalled();
});

it('fails closed for cross-session take-over while the recorded root is unreachable', async () => {
  const { input } = await fixture();
  await registerAutofixWatch(input);
  const peerSessionId = randomUUID();
  const peerSummary = {
    workspaceCwd: dir,
    sessionId: peerSessionId,
    sourceType: 'default',
  };
  const originalGetSummary = input.runtime.bridge.getSessionSummary;
  input.runtime.bridge.getSessionSummary = ((id: string) =>
    id === peerSessionId
      ? peerSummary
      : originalGetSummary(id)) as typeof originalGetSummary;
  await rename(join(dir, 'child'), join(dir, 'moved-child'));
  await expect(
    disableAutofixWatch({
      ...input,
      sessionId: peerSessionId,
      takeOver: true,
    }),
  ).rejects.toThrow();
  expect((await readAutofixWatch(pr))?.disabled).toBe(false);
});

it('ignores informational check transitions and clears legacy pending entries without repair', async () => {
  const { input, driver, gate, admit, idle } = await fixture(false);
  await registerAutofixWatch(input);
  const enqueueSpy = vi.spyOn(gate, 'enqueue');
  let clock = Date.now() + 100_000;
  const obs = (extra: Record<string, unknown>) =>
    observeAutofixWatch(
      driver,
      input.runtime,
      prUrl,
      {
        state: 'open',
        headSha: 'a'.repeat(40),
        unresolvedReviewThreads: 0,
        ...extra,
      } as never,
      ++clock,
    );
  await obs({ checks: 'pending', pendingChecks: ['CI'] });
  await obs({
    checks: 'passing',
    checkEntries: [{ name: 'CI', status: 'success' }],
  });
  await obs({
    checks: 'pending',
    awaitingApprovalChecks: ['Approval'],
    checkEntries: [{ name: 'Approval', status: 'action-required' }],
  });
  expect(enqueueSpy).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();
  const dirIntent = `${defaultPrWatchDir()}-autofix`;
  const seeded = await readPrWatchState(dirIntent, pr);
  if (seeded.kind === 'state') {
    seeded.state.pending = [
      {
        type: 'checks_passed',
        key: 'legacy-pass',
        summary: 'ok',
        detectedAt: new Date(++clock).toISOString(),
      },
    ];
    await writePrWatchState(dirIntent, pr, seeded.state);
  }
  await obs({ checks: 'passing' });
  await idle();
  expect(admit).not.toHaveBeenCalled();
  const after = await readPrWatchState(dirIntent, pr);
  expect(after.kind === 'state' ? (after.state.pending ?? []) : null).toEqual(
    [],
  );
});

it('drops handled comment keys on settlement so mid-round self-replies skip spare rounds', async () => {
  const { input, tick, admit, idle, state, save } = await fixture(false);
  await registerAutofixWatch(input);
  let release!: () => void;
  admit.mockImplementationOnce(async (_rt, _id, _p, _k, guard) => {
    await guard();
    return {
      settled: new Promise<void>((r) => {
        release = r;
      }),
    };
  });
  await tick('a', 'H0');
  await tick('a', 'H1');
  await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));
  state.postedCommentIds.push('C_SELF');
  await save();
  await tick('a', 'C_SELF');
  release();
  await idle();
  await new Promise((r) => setTimeout(r, 40));
  await idle();
  expect(admit).toHaveBeenCalledTimes(1);
  await tick('a', 'H2');
  await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(2));
  await idle();
});

it('preserves PR reviewer attribution and thread truncation when seeding autofix intent state', async () => {
  const { input } = await fixture(false);
  const now = new Date().toISOString();
  await writePrWatchState(defaultPrWatchDir(), pr, {
    pr,
    state: 'open',
    headSha: 'a'.repeat(40),
    checks: 'passing',
    reviewDecision: 'changes_requested',
    approvedBy: ['alice'],
    approvedByTotal: 6,
    changesRequestedBy: ['qwen-code-review-bot'],
    changesRequestedByTotal: 6,
    unresolvedReviewThreads: 13,
    unresolvedReviewThreadsTruncated: true,
    unresolvedReviewThreadAuthors: [
      { author: 'qwen-code-review-bot', count: 11 },
      { author: 'alice', count: 2 },
    ],
    unresolvedReviewThreadAuthorsTotal: 6,
    observedAt: now,
    detailObservedAt: now,
    commentsObservedAt: now,
  });
  await registerAutofixWatch(input);
  const intent = await readPrWatchState(`${defaultPrWatchDir()}-autofix`, pr);
  expect(intent.kind).toBe('state');
  if (intent.kind !== 'state') throw new Error('expected intent state');
  expect(intent.state.approvedBy).toEqual(['alice']);
  expect(intent.state.approvedByTotal).toBe(6);
  expect(intent.state.changesRequestedBy).toEqual(['qwen-code-review-bot']);
  expect(intent.state.changesRequestedByTotal).toBe(6);
  expect(intent.state.unresolvedReviewThreadsTruncated).toBe(true);
  expect(intent.state.unresolvedReviewThreadAuthors).toEqual([
    { author: 'qwen-code-review-bot', count: 11 },
    { author: 'alice', count: 2 },
  ]);
  expect(intent.state.unresolvedReviewThreadAuthorsTotal).toBe(6);
});
