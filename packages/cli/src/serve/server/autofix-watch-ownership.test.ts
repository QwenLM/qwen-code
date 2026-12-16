/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { upsertSessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { autofixPrPaths } from '../../commands/autofix-pr/state.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import {
  disableAutofixWatch,
  listAutofixWatchIntents,
  observeAutofixWatch,
  readAutofixWatch,
  registerAutofixWatch,
} from './autofix-watch-ownership.js';
import { createPrWatchDeps } from './pr-watch-deps.js';
import {
  createPrWatchDrainState,
  runPrWatchDrainTick,
} from './pr-watch-drain.js';
import { writePrWatchState, readPrWatchState } from './pr-watch-store.js';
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
  const summary = {
    workspaceCwd: dir,
    sessionId,
    ...(child
      ? {
          parentSessionId: randomUUID(),
          sourceType: 'sub_session',
          worktree: { path: root },
        }
      : { sourceType: 'default' }),
  };
  const runtime = {
    workspaceCwd: dir,
    workspaceId: 'ws',
    primary: true,
    trusted: true,
    routeFileSystemFactory: {},
    sessionRuntimeBaseDir: join(dir, 'home'),
    bridge: { getSessionSummary: () => summary },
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
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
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
