/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import { createAutofixWatchWiring } from './autofix-watch-wiring.js';

const mocks = vi.hoisted(() => ({
  register: vi.fn(async () => {}),
  disable: vi.fn(async () => {}),
  start: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  notifyChange: vi.fn(),
}));
vi.mock('./server/autofix-watch-ownership.js', () => ({
  registerAutofixWatch: mocks.register,
  disableAutofixWatch: mocks.disable,
}));
vi.mock('./server/autofix-watch-reconciler.js', () => ({
  createAutofixWatchReconciler: vi.fn(() => ({
    start: mocks.start,
    stop: mocks.stop,
    notifyChange: mocks.notifyChange,
  })),
}));
vi.mock('./server/session-pr-refresh.js', () => ({
  resolveSessionPrRefreshIntervalMs: () => 60_000,
}));

const bridge = { id: 'bridge-a' };
const prUrl = 'https://github.com/o/r/pull/7';
const task = 'abcdef123456';
const sessionId = 'sess-1';
const req = (action: 'register' | 'disable') => ({
  callerSessionId: sessionId,
  action,
  prUrl,
  task,
  autonomous: false,
  assertCallerPromptActive: vi.fn(),
});

async function setup(
  opts: {
    hostedHarness?: boolean;
    runtimeBaseEnv?: Record<string, string | undefined>;
    runtime?: WorkspaceRuntime;
    liveKind?: string;
    timerAvailable?: boolean;
    guard?: { assertOpen: () => void };
  } = {},
) {
  const runtime = (opts.runtime ?? {
    workspaceId: 'ws',
    trusted: true,
    bridge,
  }) as unknown as WorkspaceRuntime;
  const registry = {
    resolveLiveSessionOwner: vi.fn(() =>
      opts.liveKind === 'not_found'
        ? { kind: 'not_found' }
        : { kind: 'found', runtime },
    ),
  } as unknown as WorkspaceRegistry;
  const archive = {
    runSharedMany: vi.fn(async (_ids: string[], fn: () => Promise<void>) =>
      fn(),
    ),
  };
  const wiring = createAutofixWatchWiring({
    hostedHarness: opts.hostedHarness ?? false,
    runtimeBaseEnv: opts.runtimeBaseEnv ?? {},
    getWorkspaceRegistry: () => registry,
    getArchive: () => archive as never,
  });
  const drains: Array<() => Promise<void>> = [];
  await wiring.startReconciler({
    workspaceRegistry: registry,
    fleet: { getSnapshot: () => ({}) } as never,
    getSessionPrRefreshTimer: () => ({
      isRefreshAvailable: () => opts.timerAvailable ?? true,
      intervalMs: 60_000,
    }),
    runtimeReady: Promise.resolve(),
    addAppDrain: (drain) => drains.push(drain),
  });
  await Promise.resolve();
  const guard = opts.guard ?? { assertOpen: vi.fn() };
  return { handler: wiring.bind(() => bridge as never, guard), drains, guard };
}

beforeEach(() => {
  Object.values(mocks).forEach((fn) => fn.mockClear());
});

it('starts reconciler, wires drain, dispatches register and notifies reconciler', async () => {
  const { handler, drains } = await setup();
  expect(mocks.start).toHaveBeenCalledTimes(1);
  expect(drains).toEqual([mocks.stop]);
  const assertCallerPromptActive = vi.fn();
  await handler({
    ...req('register'),
    autonomous: true,
    assertCallerPromptActive,
  });
  expect(mocks.register).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId,
      prUrl,
      task,
      autonomous: true,
      assertCallerPromptActive,
    }),
  );
  expect(mocks.notifyChange).toHaveBeenCalledTimes(1);
});

it('rejects hosted-harness mode and gates register (not disable) on daemon PR refresh', async () => {
  const { handler: hosted } = await setup({ hostedHarness: true });
  await expect(hosted(req('register'))).rejects.toThrow(
    'unavailable in hosted-harness',
  );
  const { handler: noRefresh } = await setup({
    runtimeBaseEnv: { QWEN_SESSION_PR_REFRESH_MINUTES: '0' },
  });
  await expect(noRefresh(req('register'))).rejects.toThrow(
    'requires daemon PR refresh',
  );
  await noRefresh(req('disable'));
  expect(mocks.disable).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId, prUrl, task }),
  );
  const { handler: noTimer } = await setup({ timerAvailable: false });
  await expect(noTimer(req('register'))).rejects.toThrow(
    'requires daemon PR refresh',
  );
  expect(mocks.register).not.toHaveBeenCalled();
});

it('rejects missing, foreign, or untrusted live owners and aborts on guard/caller-prompt errors', async () => {
  for (const opts of [
    { liveKind: 'not_found' },
    {
      runtime: {
        workspaceId: 'ws',
        trusted: true,
        bridge: { id: 'bridge-b' },
      } as unknown as WorkspaceRuntime,
    },
    {
      runtime: {
        workspaceId: 'ws',
        trusted: false,
        bridge,
      } as unknown as WorkspaceRuntime,
    },
  ]) {
    const { handler } = await setup(opts);
    await expect(handler(req('register'))).rejects.toThrow(
      'requires its trusted live session',
    );
  }
  const { handler, guard } = await setup({
    guard: {
      assertOpen: vi.fn(() => {
        throw new Error('generation closed');
      }),
    },
  });
  await expect(handler(req('register'))).rejects.toThrow('generation closed');
  guard.assertOpen = vi.fn();
  const r = req('register');
  r.assertCallerPromptActive.mockImplementation(() => {
    throw new Error('caller closed');
  });
  await expect(handler(r)).rejects.toThrow('caller closed');
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.notifyChange).not.toHaveBeenCalled();
});
