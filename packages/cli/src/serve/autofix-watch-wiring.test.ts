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

function fixture(
  options: {
    hostedHarness?: boolean;
    runtimeBaseEnv?: Record<string, string | undefined>;
    runtime?: WorkspaceRuntime;
    liveKind?: string;
    timerAvailable?: boolean;
  } = {},
) {
  const runtime = (options.runtime ?? {
    workspaceId: 'ws',
    trusted: true,
    bridge,
  }) as unknown as WorkspaceRuntime;
  const live =
    options.liveKind === 'not_found'
      ? { kind: 'not_found' }
      : { kind: 'found', runtime };
  const registry = {
    resolveLiveSessionOwner: vi.fn(() => live),
  } as unknown as WorkspaceRegistry;
  const archive = {
    runSharedMany: vi.fn(async (_ids: string[], fn: () => Promise<void>) =>
      fn(),
    ),
  };
  const wiring = createAutofixWatchWiring({
    hostedHarness: options.hostedHarness ?? false,
    runtimeBaseEnv: options.runtimeBaseEnv ?? {},
    getWorkspaceRegistry: () => registry,
    getArchive: () => archive as never,
  });
  const drains: Array<() => Promise<void>> = [];
  const started = wiring.startReconciler({
    workspaceRegistry: registry,
    fleet: { getSnapshot: () => ({}) } as never,
    getSessionPrRefreshTimer: () => ({
      isRefreshAvailable: () => options.timerAvailable ?? true,
      intervalMs: 60_000,
    }),
    runtimeReady: Promise.resolve(),
    addAppDrain: (drain) => drains.push(drain),
  });
  return {
    wiring,
    archive,
    drains,
    started,
    ownBridge: () => bridge as never,
  };
}

async function boundHandler(
  fixtureResult: ReturnType<typeof fixture>,
  guard: { assertOpen: () => void } = { assertOpen: vi.fn() },
) {
  const { reconciler } = await fixtureResult.started;
  await Promise.resolve();
  return {
    handler: fixtureResult.wiring.bind(fixtureResult.ownBridge, guard),
    reconciler,
    guard,
  };
}

function request(action: 'register' | 'disable') {
  return {
    callerSessionId: sessionId,
    action,
    prUrl,
    task,
    autonomous: false,
    assertCallerPromptActive: vi.fn(),
  };
}

beforeEach(() => {
  mocks.register.mockClear();
  mocks.disable.mockClear();
  mocks.start.mockClear();
  mocks.stop.mockClear();
  mocks.notifyChange.mockClear();
});

it('starts the reconciler, wires its drain, and notifies it after a dispatched change', async () => {
  const f = fixture();
  const { handler } = await boundHandler(f);
  expect(mocks.start).toHaveBeenCalledTimes(1);
  expect(f.drains).toEqual([mocks.stop]);
  const assertCallerPromptActive = vi.fn();
  await handler({
    ...request('register'),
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

it('rejects every action in hosted-harness mode', async () => {
  const { handler } = await boundHandler(fixture({ hostedHarness: true }));
  await expect(handler(request('register'))).rejects.toThrow(
    'unavailable in hosted-harness',
  );
  expect(mocks.register).not.toHaveBeenCalled();
});

it('requires daemon PR refresh only for register, not for disable', async () => {
  const disabledRefresh = fixture({
    runtimeBaseEnv: { QWEN_SESSION_PR_REFRESH_MINUTES: '0' },
  });
  const { handler } = await boundHandler(disabledRefresh);
  await expect(handler(request('register'))).rejects.toThrow(
    'requires daemon PR refresh',
  );
  expect(mocks.register).not.toHaveBeenCalled();
  await handler(request('disable'));
  expect(mocks.disable).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId, prUrl, task }),
  );

  const unavailableTimer = fixture({ timerAvailable: false });
  const { handler: handler2 } = await boundHandler(unavailableTimer);
  await expect(handler2(request('register'))).rejects.toThrow(
    'requires daemon PR refresh',
  );
});

it('rejects a missing, foreign or untrusted live owner', async () => {
  const { handler: missingHandler } = await boundHandler(
    fixture({ liveKind: 'not_found' }),
  );
  await expect(missingHandler(request('register'))).rejects.toThrow(
    'requires its trusted live session',
  );

  const { handler: foreignHandler } = await boundHandler(
    fixture({
      runtime: {
        workspaceId: 'ws',
        trusted: true,
        bridge: { id: 'bridge-b' },
      } as unknown as WorkspaceRuntime,
    }),
  );
  await expect(foreignHandler(request('register'))).rejects.toThrow(
    'requires its trusted live session',
  );

  const { handler: untrustedHandler } = await boundHandler(
    fixture({
      runtime: {
        workspaceId: 'ws',
        trusted: false,
        bridge,
      } as unknown as WorkspaceRuntime,
    }),
  );
  await expect(untrustedHandler(request('register'))).rejects.toThrow(
    'requires its trusted live session',
  );
  expect(mocks.register).not.toHaveBeenCalled();
});

it('does not dispatch when the generation guard or caller-prompt check throws', async () => {
  const f = fixture();
  const { handler, guard } = await boundHandler(f, {
    assertOpen: vi.fn(() => {
      throw new Error('generation closed');
    }),
  });
  await expect(handler(request('register'))).rejects.toThrow(
    'generation closed',
  );
  expect(mocks.register).not.toHaveBeenCalled();

  guard.assertOpen = vi.fn();
  const closedRequest = request('register');
  closedRequest.assertCallerPromptActive.mockImplementation(() => {
    throw new Error('caller closed');
  });
  await expect(handler(closedRequest)).rejects.toThrow('caller closed');
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.notifyChange).not.toHaveBeenCalled();
});
