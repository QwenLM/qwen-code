/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { checkReview } from './github-pr-review.js';
import { PrTaskFailure } from './github-pr-store.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PromptDeadlineExceededError } from '@qwen-code/acp-bridge/bridgeErrors';
import { SessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import { BridgeTimeoutError } from '@qwen-code/acp-bridge/status';
import type { BridgeSpawnRequest } from '@qwen-code/acp-bridge/bridgeTypes';
import type { WorkspaceEntry } from '../workspace-registry.js';
import { normalizeGitHubPrTask } from './events.js';
import {
  createGitHubPrExecutor,
  type GitHubPrExecutorDeps,
} from './github-pr-executor.js';

const git = vi.hoisted(() => vi.fn<() => string>());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (
    file: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
    done: (error: null, result: { stdout: string }) => void,
  ) => {
    expect(file).toBe('git');
    expect(args).toEqual([
      'config',
      '--local',
      '-z',
      '--get-all',
      'remote.origin.url',
    ]);
    expect(options.cwd).toBe('/secondary');
    expect(options.env).toMatchObject({ TEST_WORKSPACE: 'secondary' });
    expect(options.env['GIT_DIR']).toBeUndefined();
    done(null, { stdout: git() });
  },
}));

const repository = 'github.com/team/repo';
const headSha = 'b'.repeat(40);
const modelServiceId = 'operator-route-4';
const workspaceCwd = '/secondary';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(
  action: 'review' | 'verify-pr' = 'review',
  repositoryName = repository,
) {
  const task = {
    ...normalizeGitHubPrTask({
      kind: 'pr_push',
      deliveryId: 'untrusted --publish',
      repository: repositoryName,
      headSha,
      prNumber: 42,
      action,
      workspaceId: 'secondary',
    }),
    taskId: 'task-1',
    modelServiceId,
  };
  const control = new AbortController();
  const onSession = vi.fn(async (_id: string) => {});
  const child = {
    workspaceCwd,
    attached: false,
    modelApplied: true,
    startupConfigApplied: { modelServiceId },
  };
  const baseSha = 'a'.repeat(40);
  const report = JSON.stringify({
    headSha,
    baseSha,
    verdict: 'clean',
    summary: 'ok',
    findings: [],
  });
  const output = { report, complete: true };
  const dispatch = deferred<string>();
  const bridge = {
    getSessionLastEventId: vi.fn(() => 17),
    subscribeEvents: vi.fn(async function* () {
      const promptId = await dispatch.promise;
      const update = (text: string) => ({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      });
      yield {
        type: 'session_update',
        promptId: 'other',
        data: update('wrong'),
      };
      yield { type: 'turn_complete', promptId: 'other' };
      yield {
        type: 'session_update',
        promptId,
        data: { update: update(output.report.slice(0, 8)) },
      };
      yield {
        type: 'session_update',
        promptId,
        data: update(output.report.slice(8)),
      };
      if (output.complete) yield { type: 'turn_complete', data: { promptId } };
    }),
    spawnOrAttach: vi.fn(async ({ sessionId }: BridgeSpawnRequest) => ({
      ...child,
      sessionId,
    })),
    getConfirmedSessionContextStatus: vi.fn(async (sessionId: string) => ({
      sessionId,
      workspaceCwd,
      state: { models: { currentModelId: modelServiceId } },
    })),
    sendPrompt: vi.fn(
      async (
        _id: string,
        _request: { prompt: Array<{ text: string }> },
        _signal: AbortSignal,
        options: { promptId: string; deadlineMs?: number },
      ) => {
        dispatch.resolve(options.promptId);
        return { stopReason: 'end_turn' };
      },
    ),
    cancelSession: vi.fn(async (_id: string) => {}),
    closeSession: vi.fn(
      async (
        _id: string,
        _context?: unknown,
        _options?: {
          requireAgentClose?: boolean;
          agentCloseTimeoutMs?: number;
        },
      ) => true,
    ),
    hasSessionOrPendingRegistration: vi.fn(() => false),
    detachClient: vi.fn(),
  };
  const runtime = {
    workspaceCwd,
    workspaceId: 'secondary',
    trusted: true,
    sessionRuntimeBaseDir: '/secondary/runtime',
    bridge: { spawnOrAttach: vi.fn(), sendPrompt: vi.fn() },
    env: {
      mode: 'runtime-overlay',
      effectiveEnv: { TEST_WORKSPACE: 'secondary', GIT_DIR: '/primary' },
    },
  };
  const entry = {
    workspaceId: 'secondary',
    workspaceCwd,
    state: 'active',
    internal: false,
    current: {
      generationId: 1,
      policyRevision: 'boot',
      runtime,
      guard: { closed: false },
    },
  };
  const lookup = vi.fn((id: string) =>
    id === 'secondary' ? (entry as unknown as WorkspaceEntry) : undefined,
  );
  const lease = {
    bridge:
      bridge as unknown as import('../workspace-registry.js').WorkspaceRuntime['bridge'],
    isCurrent: vi.fn(() => true),
    reviewInstructions: 'Inspect the trusted diff.',
    confirmCompletion: vi.fn(async (text?: string) => {
      checkReview(
        {
          action: 'review',
          headSha,
          baseSha,
          baseRefName: 'release/1',
          baseRefOid: 'c'.repeat(40),
          modelServiceId,
          sessionId: onSession.mock.calls[0]![0],
          repository,
          prNumber: 42,
          publish: false,
        },
        text ?? '',
        'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+new',
      );
    }),
    dispose: vi.fn(async () => {}),
  };
  const prepareIsolation = vi.fn<
    NonNullable<GitHubPrExecutorDeps['prepareIsolation']>
  >(async () => lease);
  const deps: GitHubPrExecutorDeps = {
    workspaceRegistry: { getEntryByWorkspaceId: lookup },
    settings: {
      enabled: true,
      actions: { [action]: { enabled: true, modelServiceId } },
      repositories: { [repositoryName]: 'secondary' },
    },
    isEnabledFlash: vi.fn(() => true),
    prepareIsolation,
  };
  const run = () =>
    createGitHubPrExecutor(deps).run(task, control.signal, onSession);
  return {
    output,
    report,
    task,
    control,
    onSession,
    child,
    bridge,
    runtime,
    entry,
    lookup,
    lease,
    prepareIsolation,
    deps,
    run,
  };
}

describe('GitHub PR fresh session executor', () => {
  it.each(['channel factory', 'initialize', 'newSession'])(
    'classifies a %s startup timeout',
    async (label) => {
      const { bridge, run, lease } = fixture();
      bridge.spawnOrAttach.mockRejectedValueOnce(
        new BridgeTimeoutError(label, 30000),
      );
      await expect(run()).rejects.toMatchObject({
        code: 'container_start_timeout',
      });
      expect(lease.dispose).toHaveBeenCalledOnce();
    },
  );
  it.each([
    [
      'rejected startup config',
      () =>
        new SessionStartupConfigError(
          'startup_config_rejected',
          'rejected',
          'session',
        ),
    ],
    [
      'config option timeout',
      () => new BridgeTimeoutError('setSessionConfigOption', 60_000),
    ],
  ])('classifies %s as model unavailability', async (_name, create) => {
    const { bridge, run, lease } = fixture();
    bridge.spawnOrAttach.mockRejectedValueOnce(create());
    await expect(run()).rejects.toMatchObject({ code: 'model_unavailable' });
    expect(lease.dispose).toHaveBeenCalledOnce();
  });
  it('classifies an unavailable Flash route', async () => {
    const { deps, run } = fixture();
    deps.isEnabledFlash = () => false;
    await expect(run()).rejects.toMatchObject({ code: 'model_unavailable' });
  });
  beforeEach(() => {
    git.mockReset().mockReturnValue('git@github.com:Team/Repo.git\0');
  });

  it('rejects a lease backed by the workspace host bridge', async () => {
    const { runtime, lease, run, bridge } = fixture();
    Object.assign(runtime, { bridge });
    await expect(run()).rejects.toThrow('Isolated PR session bridge required');
    expect(bridge.spawnOrAttach).not.toHaveBeenCalled();
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it.each(['   ', 'bad\nmodel', 'x'.repeat(257)])(
    'refuses invalid model route %j before isolation',
    async (modelServiceId) => {
      const { run, prepareIsolation, task } = fixture();
      task.modelServiceId = modelServiceId;
      await expect(run()).rejects.toThrow('Invalid PR task');
      expect(prepareIsolation).not.toHaveBeenCalled();
    },
  );

  it('refuses verify-pr even when explicitly enabled', async () => {
    const { run, prepareIsolation, runtime, bridge } = fixture('verify-pr');
    await expect(run()).rejects.toThrow('Invalid PR task');
    expect(prepareIsolation).not.toHaveBeenCalled();
    expect(runtime.bridge.spawnOrAttach).not.toHaveBeenCalled();
    expect(bridge.sendPrompt).not.toHaveBeenCalled();
  });

  it('records a locked review session before dispatch and waits for settlement', async () => {
    const action = 'review';
    const {
      task,
      control,
      onSession,
      bridge,
      runtime,
      lease,
      prepareIsolation,
      run,
    } = fixture(action);
    const recorded = deferred<void>();
    const turn = deferred<{ stopReason: string }>();
    onSession.mockReturnValue(recorded.promise);
    const send = bridge.sendPrompt.getMockImplementation()!;
    bridge.sendPrompt.mockImplementation(async (...args) => {
      await send(...args);
      return turn.promise;
    });
    const result = run();
    await vi.waitFor(() => expect(onSession).toHaveBeenCalledOnce());
    const id = onSession.mock.calls[0]![0];
    expect(prepareIsolation).toHaveBeenCalledWith(
      runtime,
      {
        sessionId: id,
        repository,
        prNumber: 42,
        action,
        headSha,
        modelServiceId,
        publish: false,
      },
      control.signal,
    );
    expect(bridge.spawnOrAttach).toHaveBeenCalledWith({
      workspaceCwd,
      sessionScope: 'thread',
      sessionId: id,
      automaticMemory: 'off',
      startupConfig: { modelServiceId },
      sourceType: 'github_pr_task',
      sourceId: task.taskId,
      onFailedSpawnTeardown: expect.any(Function),
    });
    expect(bridge.sendPrompt).not.toHaveBeenCalled();
    task.payload.headSha = 'new-head';
    task.payload.prNumber = 999;
    recorded.resolve();
    await vi.waitFor(() => expect(bridge.sendPrompt).toHaveBeenCalledOnce());
    expect(bridge.getConfirmedSessionContextStatus).toHaveBeenCalledWith(id);
    const text = bridge.sendPrompt.mock.calls[0]![1].prompt[0]!.text;
    expect(text.split('\n')[0]).toBe('Review this pull request offline.');
    expect(text).toContain(lease.reviewInstructions);
    expect(bridge.subscribeEvents).toHaveBeenCalledWith(id, {
      lastEventId: 17,
      signal: expect.any(AbortSignal),
    });
    expect(text).toContain(`${repository}#42 at head ${headSha}`);
    expect(text).not.toMatch(/--publish|new-head|operator-route/);
    expect(bridge.sendPrompt).toHaveBeenCalledWith(
      id,
      expect.anything(),
      control.signal,
      {
        dispatchSignal: control.signal,
        promptId: expect.any(String),
        deadlineMs: expect.any(Number),
      },
    );
    expect(bridge.closeSession).not.toHaveBeenCalled();
    expect(lease.dispose).not.toHaveBeenCalled();
    turn.resolve({ stopReason: 'end_turn' });
    await result;
    expect(bridge.closeSession).toHaveBeenCalledWith(id, undefined, {
      requireAgentClose: true,
      agentCloseTimeoutMs: expect.any(Number),
    });
    expect(lease.dispose).toHaveBeenCalledOnce();
    control.abort();
    expect(bridge.cancelSession).not.toHaveBeenCalled();
  });

  it.each([
    'missing',
    'draining',
    'removed',
    'closed guard',
    'untrusted',
    'wrong workspace',
    'no isolation',
    'ambiguous',
    'wrong action route',
    'disabled',
    'not Flash',
    'closed PR',
    'invalid sha',
    'invalid action',
    'pre-abort',
  ])('refuses %s without spawn or primary lookup', async (reason) => {
    const { deps, entry, lookup, runtime, task, bridge, control, run } =
      fixture();
    switch (reason) {
      case 'missing':
        lookup.mockReturnValue(undefined);
        break;
      case 'draining':
      case 'removed':
        entry.state = reason;
        break;
      case 'closed guard':
        entry.current.guard.closed = true;
        break;
      case 'untrusted':
        runtime.trusted = false;
        break;
      case 'wrong workspace':
        runtime.workspaceId = 'primary';
        break;
      case 'no isolation':
        delete deps.prepareIsolation;
        break;
      case 'ambiguous':
        deps.settings.repositories![repository] = 'primary';
        break;
      case 'wrong action route':
        task.modelServiceId = 'other';
        break;
      case 'disabled':
        deps.settings.actions!.review!.enabled = false;
        break;
      case 'not Flash':
        deps.isEnabledFlash = () => false;
        break;
      case 'closed PR':
        task.kind = 'pr_closed';
        break;
      case 'invalid sha':
        task.payload.headSha = 'abc --publish';
        break;
      case 'invalid action':
        Object.assign(task.payload, { action: 'review --publish' });
        break;
      case 'pre-abort':
        control.abort();
        break;
      default:
        throw new Error(reason);
    }
    await expect(run()).rejects.toThrow();
    expect(lookup.mock.calls.every(([id]) => id === 'secondary')).toBe(true);
    expect(bridge.spawnOrAttach).not.toHaveBeenCalled();
  });

  it.each([
    'https://github.com/team/repo',
    'HTTPS://GitHub.com/Team/Repo/',
    ' github.com/team/repo/ ',
  ])('normalizes a configured repository key %s', async (key) => {
    const { deps, run } = fixture();
    deps.settings.repositories = { [key]: 'secondary' };
    await run();
  });

  it.each([
    'https://github.com/team/repo',
    'https://github.com/team/repo/',
    'https://github.com/team/repo.git',
    'HTTPS://GitHub.com/Team/Repo/',
    'https://github.com./team/repo',
    'https://github.com:443/team/repo',
    'ssh://git@github.com/team/repo',
    'ssh://git@github.com:22/team/repo.git',
    'SSH://GIT@GITHUB.COM:22/Team/Repo.git',
    'git@github.com:team/repo',
    'git@github.com:/team/repo.git',
  ])('accepts configured origin %s', async (url) => {
    git.mockReturnValue(`${url}\0`);
    const { run, prepareIsolation } = fixture();
    await run();
    expect(prepareIsolation).toHaveBeenCalledOnce();
  });

  it('accepts an equivalent Aone origin host', async () => {
    git.mockReturnValue('git@gitlab.alibaba-inc.com:team/repo.git\0');
    const { run, prepareIsolation } = fixture(
      'review',
      'code.alibaba-inc.com/team/repo',
    );
    await run();
    expect(prepareIsolation).toHaveBeenCalledOnce();
  });

  it.each([
    'https://other.com/team/repo',
    'https://github.com/team/repo/sub',
    'https://github.com/team/repo\nhttps://github.com/team/other',
    'http://github.com/team/repo',
    'https://github.com/team/repo?x=1',
    'github.com/team/repo.git',
    'https://secret@github.com/team/repo.git',
    'ssh://secret@github.com/team/repo.git',
    'ssh://git:secret@github.com/team/repo.git',
    'git@secret@github.com:team/repo',
  ])('rejects mismatched or ambiguous origin %s', async (url) => {
    git.mockReturnValue(`${url}\0`);
    const { run, prepareIsolation } = fixture();
    await expect(run()).rejects.toThrow('PR workspace origin mismatch');
    expect(prepareIsolation).not.toHaveBeenCalled();
  });

  it('rejects multiple configured origin URLs even when each matches', async () => {
    git.mockReturnValue(
      'git@github.com:team/repo\0ssh://git@github.com/team/repo\0',
    );
    const { run, prepareIsolation } = fixture();
    await expect(run()).rejects.toThrow('PR workspace origin mismatch');
    expect(prepareIsolation).not.toHaveBeenCalled();
  });

  it.each([
    'fallback',
    'wrong model',
    'missing confirmation',
    'reused',
    'wrong session id',
    'wrong child workspace',
  ])('does not hand off a %s session', async (reason) => {
    const { child, run, onSession, bridge, lease } = fixture();
    if (reason === 'fallback') child.modelApplied = false;
    if (reason === 'wrong model')
      child.startupConfigApplied.modelServiceId = 'default';
    if (reason === 'missing confirmation')
      Reflect.deleteProperty(child, 'startupConfigApplied');
    if (reason === 'reused') child.attached = true;
    if (reason === 'wrong child workspace') child.workspaceCwd = '/other';
    if (reason === 'wrong session id') {
      const spawn = bridge.spawnOrAttach.getMockImplementation()!;
      bridge.spawnOrAttach.mockImplementation(async (req) => ({
        ...(await spawn(req)),
        sessionId: 'other',
      }));
    }
    await expect(run()).rejects.toThrow();
    expect(onSession).not.toHaveBeenCalled();
    expect(bridge.sendPrompt).not.toHaveBeenCalled();
    expect(bridge.closeSession).toHaveBeenCalledTimes(
      reason === 'reused' ? 0 : 1,
    );
    if (reason === 'wrong session id') {
      expect(bridge.closeSession).toHaveBeenCalledWith(
        'other',
        undefined,
        expect.anything(),
      );
    }
    expect(bridge.detachClient).toHaveBeenCalledTimes(
      reason === 'reused' ? 1 : 0,
    );
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('continues dispatch after a policy revision on the same generation', async () => {
    const { run, entry, onSession, bridge, lease } = fixture();
    onSession.mockImplementation(async () => {
      entry.current = { ...entry.current, policyRevision: 'advanced' };
    });
    await run();
    expect(bridge.sendPrompt).toHaveBeenCalledOnce();
    expect(lease.confirmCompletion).toHaveBeenCalledOnce();
  });

  it.each([
    'record failed',
    'abort',
    'generation',
    'guard',
    'closed guard',
    'runtime',
    'bridge',
    'origin',
    'model',
    'status session',
    'status workspace',
    'isolation',
  ])('rechecks after onSession: %s', async (reason) => {
    const { run, entry, onSession, bridge, control, lease } = fixture();
    onSession.mockImplementation(async () => {
      if (reason === 'record failed') throw new Error('stale task');
      if (reason === 'abort') control.abort();
      if (reason === 'generation')
        entry.current = { ...entry.current, generationId: 2 };
      if (reason === 'guard')
        entry.current = { ...entry.current, guard: { closed: false } };
      if (reason === 'closed guard') entry.current.guard.closed = true;
      if (reason === 'runtime')
        entry.current = {
          ...entry.current,
          runtime: { ...entry.current.runtime },
        };
      if (reason === 'bridge')
        entry.current.runtime.bridge = { ...entry.current.runtime.bridge };
      if (reason === 'origin')
        git.mockReturnValue('https://github.com/other/repo\0');
      if (reason === 'model')
        bridge.getConfirmedSessionContextStatus.mockImplementation(
          async (sessionId) => ({
            sessionId,
            workspaceCwd,
            state: { models: { currentModelId: 'default' } },
          }),
        );
      if (reason === 'status session')
        bridge.getConfirmedSessionContextStatus.mockImplementation(
          async () => ({
            sessionId: 'other',
            workspaceCwd,
            state: { models: { currentModelId: modelServiceId } },
          }),
        );
      if (reason === 'status workspace')
        bridge.getConfirmedSessionContextStatus.mockImplementation(
          async (sessionId) => ({
            sessionId,
            workspaceCwd: '/other',
            state: { models: { currentModelId: modelServiceId } },
          }),
        );
      if (reason === 'isolation') lease.isCurrent.mockReturnValue(false);
    });
    await expect(run()).rejects.toThrow();
    expect(onSession).toHaveBeenCalledOnce();
    expect(bridge.sendPrompt).not.toHaveBeenCalled();
    expect(bridge.closeSession).toHaveBeenCalledWith(
      onSession.mock.calls[0]![0],
      undefined,
      {
        requireAgentClose: true,
        agentCloseTimeoutMs: expect.any(Number),
      },
    );
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    'cancels during spawn, registered: %s',
    async (registered) => {
      const { run, bridge, control, onSession, lease } = fixture();
      const ready = deferred<void>();
      const spawn = bridge.spawnOrAttach.getMockImplementation()!;
      bridge.spawnOrAttach.mockImplementation(async (req) => {
        await ready.promise;
        return spawn(req);
      });
      bridge.hasSessionOrPendingRegistration.mockReturnValue(registered);
      const result = run();
      await vi.waitFor(() =>
        expect(bridge.spawnOrAttach).toHaveBeenCalledOnce(),
      );
      const id = bridge.spawnOrAttach.mock.calls[0]![0].sessionId;
      control.abort();
      expect(bridge.cancelSession).toHaveBeenCalledTimes(registered ? 1 : 0);
      expect(lease.dispose).not.toHaveBeenCalled();
      ready.resolve();
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      expect(bridge.cancelSession).toHaveBeenCalledWith(id);
      expect(bridge.closeSession).toHaveBeenCalledWith(id, undefined, {
        requireAgentClose: true,
        agentCloseTimeoutMs: expect.any(Number),
      });
      expect(onSession).not.toHaveBeenCalled();
      expect(lease.dispose).toHaveBeenCalledOnce();
    },
  );

  it('cancels immediately but drains the actual turn before cleanup', async () => {
    const { run, bridge, control, lease, onSession } = fixture();
    const turn = deferred<{ stopReason: string }>();
    bridge.sendPrompt.mockReturnValue(turn.promise);
    const result = run();
    await vi.waitFor(() => expect(bridge.sendPrompt).toHaveBeenCalledOnce());
    control.abort();
    expect(bridge.cancelSession).toHaveBeenCalledWith(
      onSession.mock.calls[0]![0],
    );
    expect(bridge.closeSession).not.toHaveBeenCalled();
    expect(lease.dispose).not.toHaveBeenCalled();
    turn.resolve({ stopReason: 'end_turn' });
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(bridge.closeSession).toHaveBeenCalledOnce();
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('waits for asynchronous failed-spawn teardown', async () => {
    const { run, bridge, lease } = fixture();
    const stopped = deferred<boolean>();
    bridge.spawnOrAttach.mockImplementation(async (req) => {
      req.onFailedSpawnTeardown!(stopped.promise);
      throw new Error('startup failed');
    });
    const result = run();
    await vi.waitFor(() => expect(bridge.spawnOrAttach).toHaveBeenCalledOnce());
    expect(lease.dispose).not.toHaveBeenCalled();
    stopped.resolve(true);
    await expect(result).rejects.toThrow('startup failed');
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('bounds failed-spawn teardown wait and disposes the lease', async () => {
    vi.useFakeTimers();
    try {
      const { run, bridge, lease } = fixture();
      const never = new Promise<boolean>(() => {});
      bridge.spawnOrAttach.mockImplementation(async (req) => {
        req.onFailedSpawnTeardown?.(never);
        throw new Error('startup failed');
      });
      const result = run();
      const outcome = result.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(lease.dispose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(lease.dispose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await outcome) as Error).toHaveProperty(
        'message',
        'PR spawn teardown unconfirmed',
      );
      expect(lease.dispose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects unconfirmed failed-spawn teardown and closes pending session', async () => {
    const { run, bridge, lease } = fixture();
    bridge.hasSessionOrPendingRegistration.mockReturnValue(true);
    bridge.spawnOrAttach.mockImplementation(async (req) => {
      req.onFailedSpawnTeardown?.(Promise.resolve(false));
      throw new Error('startup failed');
    });
    await expect(run()).rejects.toThrow('PR spawn teardown unconfirmed');
    const id = bridge.spawnOrAttach.mock.calls[0]![0].sessionId;
    expect(bridge.closeSession).toHaveBeenCalledWith(id, undefined, {
      requireAgentClose: true,
      agentCloseTimeoutMs: expect.any(Number),
    });
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('treats rejected failed-spawn teardown as unconfirmed and cleans up', async () => {
    const { run, bridge, lease } = fixture();
    bridge.hasSessionOrPendingRegistration.mockReturnValue(true);
    bridge.spawnOrAttach.mockImplementation(async (req) => {
      req.onFailedSpawnTeardown?.(Promise.reject(new Error('teardown failed')));
      throw new Error('startup failed');
    });
    await expect(run()).rejects.toThrow('PR spawn teardown unconfirmed');
    const id = bridge.spawnOrAttach.mock.calls[0]![0].sessionId;
    expect(bridge.closeSession).toHaveBeenCalledWith(id, undefined, {
      requireAgentClose: true,
      agentCloseTimeoutMs: expect.any(Number),
    });
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('bounds cancellation wait and still disposes the lease', async () => {
    const { run, bridge, control, lease, onSession } = fixture();
    const turn = deferred<{ stopReason: string }>();
    bridge.sendPrompt.mockReturnValue(turn.promise);
    bridge.cancelSession.mockReturnValue(new Promise<void>(() => {}));
    const result = run();
    await vi.waitFor(() => expect(bridge.sendPrompt).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    try {
      const outcome = result.then(
        () => undefined,
        (error: unknown) => error,
      );
      control.abort();
      expect(bridge.cancelSession).toHaveBeenCalledWith(
        onSession.mock.calls[0]![0],
      );
      turn.resolve({ stopReason: 'end_turn' });
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.closeSession).not.toHaveBeenCalled();
      expect(lease.dispose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await outcome) as Error).toHaveProperty('name', 'AbortError');
      expect(bridge.closeSession).toHaveBeenCalledOnce();
      expect(lease.dispose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('detaches abort cancellation once cleanup starts', async () => {
    const { run, lease, bridge, control } = fixture();
    lease.confirmCompletion.mockRejectedValue(
      new PrTaskFailure('invalid_report'),
    );
    const close = deferred<boolean>();
    bridge.closeSession.mockReturnValue(close.promise);
    const result = run();
    await vi.waitFor(() => expect(bridge.closeSession).toHaveBeenCalledOnce());
    control.abort();
    expect(bridge.cancelSession).not.toHaveBeenCalled();
    close.resolve(true);
    await expect(result).rejects.toMatchObject({ code: 'invalid_report' });
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('binds the original report to the dispatched prompt only', async () => {
    const { run, lease, report, runtime } = fixture();
    await run();
    expect(lease.confirmCompletion).toHaveBeenCalledExactlyOnceWith(report);
    expect(runtime.bridge.sendPrompt).not.toHaveBeenCalled();
  });

  it.each(['missing', 'partial', 'malformed'])(
    'rejects %s output despite end_turn',
    async (reason) => {
      const { run, output, lease, bridge } = fixture();
      if (reason === 'partial') output.complete = false;
      else output.report = reason === 'missing' ? ' ' : 'not JSON';
      await expect(run()).rejects.toMatchObject({ code: 'invalid_report' });
      expect(lease.confirmCompletion).toHaveBeenCalledTimes(
        reason === 'malformed' ? 1 : 0,
      );
      expect(bridge.closeSession).toHaveBeenCalledOnce();
      expect(lease.dispose).toHaveBeenCalledOnce();
    },
  );

  it.each([
    'request_budget_exceeded',
    'token_budget_exceeded',
    'usage_unknown',
  ] as const)('preserves %s after the channel closes', async (code) => {
    const { run, lease, bridge } = fixture();
    bridge.sendPrompt.mockRejectedValue(new Error('ACP connection closed'));
    lease.dispose.mockRejectedValue(new PrTaskFailure(code));
    await expect(run()).rejects.toMatchObject({ code });
    expect(bridge.closeSession).toHaveBeenCalledOnce();
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('rejects a nominal end_turn without a completed pinned action', async () => {
    const { run, lease, bridge } = fixture();
    lease.confirmCompletion.mockRejectedValue(
      new Error('missing pinned result'),
    );
    await expect(run()).rejects.toThrow('missing pinned result');
    expect(bridge.closeSession).toHaveBeenCalledOnce();
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('releases the sandbox even when session close fails', async () => {
    const { run, lease, bridge } = fixture();
    bridge.closeSession.mockRejectedValue(new Error('close refused'));
    await expect(run()).rejects.toThrow('close refused');
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('bounds session close and still disposes the lease', async () => {
    const { run, lease, bridge } = fixture();
    bridge.closeSession.mockImplementation(async (_id, _context, options) => {
      const timeout = options?.agentCloseTimeoutMs;
      if (!timeout || !Number.isFinite(timeout) || timeout <= 0)
        throw new Error('unbounded close');
      await new Promise((_resolve, reject) =>
        setTimeout(
          () => reject(new BridgeTimeoutError('closeSession', timeout)),
          5,
        ),
      );
      return true;
    });
    await expect(run()).rejects.toThrow('closeSession timed out');
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('bounds the review turn and cleans up when the deadline expires', async () => {
    const { run, bridge, lease } = fixture();
    bridge.sendPrompt.mockImplementation(
      (_id, _request, _signal, options) =>
        new Promise<{ stopReason: string }>((_resolve, reject) => {
          const deadlineMs = options.deadlineMs;
          if (!deadlineMs || !Number.isFinite(deadlineMs) || deadlineMs <= 0)
            return reject(new Error('missing deadline'));
          setTimeout(
            () => reject(new PromptDeadlineExceededError(deadlineMs)),
            5,
          );
        }),
    );
    await expect(run()).rejects.toMatchObject({ code: 'model_unavailable' });
    expect(bridge.closeSession).toHaveBeenCalledOnce();
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('preserves a task failure when cleanup also rejects', async () => {
    const { run, lease, bridge } = fixture();
    lease.confirmCompletion.mockRejectedValue(
      new PrTaskFailure('invalid_report'),
    );
    bridge.closeSession.mockRejectedValue(new Error('shutdown failed'));
    lease.dispose.mockRejectedValue(new Error('shutdown failed'));
    await expect(run()).rejects.toMatchObject({ code: 'invalid_report' });
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it('lets a disposal budget failure replace a task failure outcome', async () => {
    const { run, lease } = fixture();
    lease.confirmCompletion.mockRejectedValue(
      new PrTaskFailure('invalid_report'),
    );
    lease.dispose.mockRejectedValue(
      new PrTaskFailure('request_budget_exceeded'),
    );
    await expect(run()).rejects.toMatchObject({
      code: 'request_budget_exceeded',
    });
  });

  it('drains and disposes a lease that arrives after cancellation', async () => {
    const { run, lease, bridge, prepareIsolation, control } = fixture();
    prepareIsolation.mockImplementation(async () => {
      control.abort();
      return lease;
    });
    await expect(run()).rejects.toMatchObject({ name: 'AbortError' });
    expect(bridge.spawnOrAttach).not.toHaveBeenCalled();
    expect(lease.dispose).toHaveBeenCalledOnce();
  });

  it.each(['cancelled', 'max_tokens', 'refusal'])(
    'does not report %s as success',
    async (stopReason) => {
      const { run, bridge, lease } = fixture();
      bridge.sendPrompt.mockResolvedValue({ stopReason });
      await expect(run()).rejects.toThrow('PR turn did not complete');
      expect(lease.dispose).toHaveBeenCalledOnce();
    },
  );
});
