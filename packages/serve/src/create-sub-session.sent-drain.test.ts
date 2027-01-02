/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionArchiveCoordinator } from './server/session-archive.js';

const { stderrLines } = vi.hoisted(() => ({
  stderrLines: [] as string[],
}));
vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: (line: string) => stderrLines.push(line),
}));
vi.mock('./session-organization-helpers.js', () => ({
  createSessionOrganizationService: () => ({
    updateSessionOrganization: vi.fn().mockResolvedValue(undefined),
  }),
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

import {
  chunk,
  makeFakeBridge,
  turnComplete,
  type FakeEvent,
} from './__tests__/create-sub-session-fakes.js';

const WS = '/tmp/ws-sent-drain';

async function waitUntil(
  condition: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function controlledBridge(opts?: Parameters<typeof makeFakeBridge>[0]) {
  const fake = makeFakeBridge({ ...opts, events: () => [] });
  const subscriptions: Array<{ sessionId: string; lastEventId?: number }> = [];
  const streams: Array<{
    push(event: FakeEvent): void;
    end(): void;
    fail(error?: Error): void;
  }> = [];
  fake.bridge.subscribeEvents = async function* (sessionId, options) {
    subscriptions.push({
      sessionId,
      ...(options?.lastEventId !== undefined
        ? { lastEventId: options.lastEventId }
        : {}),
    });
    type Item =
      | { kind: 'event'; event: FakeEvent }
      | { kind: 'end' }
      | { kind: 'error'; error: Error };
    const queue: Item[] = [];
    let wake: (() => void) | undefined;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      wake?.();
    };
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    const enqueue = (item: Item) => {
      queue.push(item);
      wake?.();
      wake = undefined;
    };
    streams.push({
      push: (event) => enqueue({ kind: 'event', event }),
      end: () => enqueue({ kind: 'end' }),
      fail: (error = new Error('bus dropped')) =>
        enqueue({ kind: 'error', error }),
    });
    try {
      for (;;) {
        if (aborted || options?.signal?.aborted) return;
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        const item = queue.shift()!;
        if (item.kind === 'end') return;
        if (item.kind === 'error') throw item.error;
        yield item.event;
      }
    } finally {
      options?.signal?.removeEventListener('abort', onAbort);
    }
  };
  return { fake, subscriptions, streams };
}

function withId(event: FakeEvent, id: number): FakeEvent {
  return { ...event, id } as FakeEvent;
}

describe('sent drain lifecycle', () => {
  beforeEach(() => {
    stderrLines.length = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps an active turn tracked and holds its slot past the drain budget', async () => {
    const { fake, streams } = controlledBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 200,
      maxConcurrentPerCaller: 1,
      maxConcurrentTotal: 1,
      notifySentCompletion: true,
    });
    const signal = new AbortController().signal;
    const launched = await launcher.launch({
      prompt: 'long-running work',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    const promptId = fake.prompts[0]!.promptId ?? '';
    await waitUntil(
      () =>
        launcher.listOutgoing('caller-1')[0]?.trackingStatus === 'no-progress',
    );
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'running',
      waitingForInput: false,
      trackingStatus: 'no-progress',
    });
    expect(stderrLines.some((line) => /made no progress/i.test(line))).toBe(
      true,
    );
    await expect(
      launcher.queryOutgoing(
        {
          callerSessionId: 'caller-1',
          taskIds: [launched.sessionId],
          timeoutMs: 0,
        },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [
        {
          taskId: launched.sessionId,
          status: 'running',
          trackingStatus: 'no-progress',
        },
      ],
      timedOut: true,
    });
    await expect(
      launcher.launch({
        prompt: 'second while first still runs',
        completion: 'sent',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(/Too many concurrent sub-sessions/);

    streams[0]!.push(chunk('late output'));
    streams[0]!.push(turnComplete(promptId));
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'completed',
    );
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'completed',
      waitingForInput: false,
    });
    expect(
      launcher.listOutgoing('caller-1')[0]?.trackingStatus,
    ).toBeUndefined();
    await expect(
      launcher.queryOutgoing(
        {
          callerSessionId: 'caller-1',
          taskIds: [launched.sessionId],
          timeoutMs: 0,
        },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [
        {
          taskId: launched.sessionId,
          status: 'completed',
          result: 'late output',
        },
      ],
      timedOut: false,
    });
    await waitUntil(() => fake.notifications.length === 1);
    expect(fake.notifications[0]!.notification).toMatchObject({
      taskId: launched.sessionId,
      status: 'completed',
    });
    await expect(
      launcher.launch({
        prompt: 'slot is free again',
        completion: 'sent',
        callerSessionId: 'caller-1',
      }),
    ).resolves.toMatchObject({ sessionId: 'sub-2' });
    launcher.stop();
  });

  it('progress keeps a turn tracked past multiple drain budgets', async () => {
    const { fake, streams } = controlledBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 300,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      prompt: 'progressing work',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    const promptId = fake.prompts[0]!.promptId ?? '';
    for (let index = 0; index < 4; index++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
        status: 'running',
      });
      expect(
        launcher.listOutgoing('caller-1')[0]?.trackingStatus,
      ).toBeUndefined();
      streams[0]!.push(chunk(`p${index}`));
    }
    expect(stderrLines.some((line) => /made no progress/i.test(line))).toBe(
      false,
    );
    streams[0]!.push(turnComplete(promptId));
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'completed',
    );
    await expect(
      launcher.queryOutgoing(
        {
          callerSessionId: 'caller-1',
          taskIds: [launched.sessionId],
          timeoutMs: 0,
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'completed', result: 'p0p1p2p3' }],
    });
    launcher.stop();
  });

  it('bounds no progress, settles lost contact once and frees the slot', async () => {
    const { fake } = controlledBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 60,
      maxConcurrentPerCaller: 1,
      maxConcurrentTotal: 1,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      prompt: 'silent work',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    await waitUntil(
      () =>
        launcher.listOutgoing('caller-1')[0]?.trackingStatus === 'no-progress',
    );
    expect(launcher.listOutgoing('caller-1')[0]?.status).toBe('running');
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'failed',
    );
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'failed',
      lostContact: true,
    });
    await expect(
      launcher.queryOutgoing(
        {
          callerSessionId: 'caller-1',
          taskIds: [launched.sessionId],
          timeoutMs: 0,
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'failed', resultUnavailable: true }],
    });
    await waitUntil(() => fake.notifications.length === 1);
    expect(fake.notifications[0]!.notification.status).toBe('failed');
    expect(
      stderrLines.filter((line) => /made no progress/i.test(line)),
    ).toHaveLength(1);
    await expect(
      launcher.launch({
        prompt: 'next',
        completion: 'sent',
        callerSessionId: 'caller-1',
      }),
    ).resolves.toMatchObject({ sessionId: 'sub-2' });
    launcher.stop();
  });

  it('pauses the budget while waiting for input and resumes after resolution', async () => {
    const { fake, streams } = controlledBridge({
      pendingPermissionIds: [],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 60,
      maxConcurrentPerCaller: 1,
      maxConcurrentTotal: 1,
    });
    const launched = await launcher.launch({
      prompt: 'needs approval',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    const promptId = fake.prompts[0]!.promptId ?? '';
    streams[0]!.push({
      v: 1,
      type: 'permission_request',
      data: { requestId: 'p1' },
    });
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.waitingForInput === true,
    );
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'running',
      waitingForInput: true,
    });
    expect(
      launcher.listOutgoing('caller-1')[0]?.trackingStatus,
    ).toBeUndefined();
    await expect(
      launcher.launch({
        prompt: 'blocked by active approval',
        completion: 'sent',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(/Too many concurrent sub-sessions/);
    streams[0]!.push({
      v: 1,
      type: 'permission_resolved',
      data: { requestId: 'p1' },
    });
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.waitingForInput === false,
    );
    await waitUntil(
      () =>
        launcher.listOutgoing('caller-1')[0]?.trackingStatus === 'no-progress',
    );
    streams[0]!.push(chunk('answered and finished'));
    streams[0]!.push(turnComplete(promptId));
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'completed',
    );
    await expect(
      launcher.queryOutgoing(
        {
          callerSessionId: 'caller-1',
          taskIds: [launched.sessionId],
          timeoutMs: 0,
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'completed', result: 'answered and finished' }],
    });
    launcher.stop();
  });

  it('ignores a budget callback that fires while waiting for input', async () => {
    const { fake, streams } = controlledBridge({ pendingPermissionIds: [] });
    const nativeSetTimeout = globalThis.setTimeout;
    let budgetCallback: (() => void) | undefined;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay === 4321) {
        budgetCallback = () => callback(...args);
      }
      return nativeSetTimeout(callback, delay, ...args);
    }) as typeof setTimeout);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 4321,
    });
    try {
      await launcher.launch({
        prompt: 'waits for input',
        completion: 'sent',
        callerSessionId: 'caller-1',
      });
      await waitUntil(() => budgetCallback !== undefined);
      const promptId = fake.prompts[0]!.promptId ?? '';
      streams[0]!.push({
        v: 1,
        type: 'permission_request',
        data: { requestId: 'p-callback' },
      });
      await waitUntil(
        () => launcher.listOutgoing('caller-1')[0]?.waitingForInput === true,
      );
      budgetCallback!();
      expect(
        launcher.listOutgoing('caller-1')[0]?.trackingStatus,
      ).toBeUndefined();
      expect(stderrLines.some((line) => /made no progress/i.test(line))).toBe(
        false,
      );
      streams[0]!.push({
        v: 1,
        type: 'permission_resolved',
        data: { requestId: 'p-callback' },
      });
      await waitUntil(
        () => launcher.listOutgoing('caller-1')[0]?.waitingForInput === false,
      );
      streams[0]!.push(chunk('finished'));
      streams[0]!.push(turnComplete(promptId));
      await waitUntil(
        () => launcher.listOutgoing('caller-1')[0]?.status === 'completed',
      );
    } finally {
      timeoutSpy.mockRestore();
      launcher.stop();
    }
  });

  it('resumes with the remaining budget after waiting for input', async () => {
    const { fake, streams } = controlledBridge({ pendingPermissionIds: [] });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 2000,
      maxConcurrentPerCaller: 1,
      maxConcurrentTotal: 1,
    });
    await launcher.launch({
      prompt: 'needs approval late in the budget',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    const promptId = fake.prompts[0]!.promptId ?? '';
    await new Promise((resolve) => setTimeout(resolve, 1300));
    streams[0]!.push({
      v: 1,
      type: 'permission_request',
      data: { requestId: 'p-remaining' },
    });
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.waitingForInput === true,
    );
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'running',
      waitingForInput: true,
    });
    expect(
      launcher.listOutgoing('caller-1')[0]?.trackingStatus,
    ).toBeUndefined();
    streams[0]!.push({
      v: 1,
      type: 'permission_resolved',
      data: { requestId: 'p-remaining' },
    });
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.waitingForInput === false,
    );
    await waitUntil(
      () =>
        launcher.listOutgoing('caller-1')[0]?.trackingStatus === 'no-progress',
      1200,
    );
    streams[0]!.push(chunk('finished'));
    streams[0]!.push(turnComplete(promptId));
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'completed',
    );
    launcher.stop();
  });

  it('re-subscribes with the last event cursor after lost contact', async () => {
    const { fake, subscriptions, streams } = controlledBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 500,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      prompt: 'drops mid-stream',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    const promptId = fake.prompts[0]!.promptId ?? '';
    streams[0]!.push(withId(chunk('[first]'), 1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    streams[0]!.fail();
    await waitUntil(() => subscriptions.length === 2);
    expect(subscriptions[1]!.lastEventId).toBe(1);
    streams[1]!.push(withId(chunk('[second]'), 2));
    streams[1]!.push(withId(turnComplete(promptId), 3));
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'completed',
    );
    expect(
      launcher.listOutgoing('caller-1')[0]?.trackingStatus,
    ).toBeUndefined();
    await expect(
      launcher.queryOutgoing(
        {
          callerSessionId: 'caller-1',
          taskIds: [launched.sessionId],
          timeoutMs: 0,
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'completed', result: '[first][second]' }],
    });
    await waitUntil(() => fake.notifications.length === 1);
    launcher.stop();
  });

  it('keeps the remaining no-progress budget across a reconnect', async () => {
    const { fake, streams } = controlledBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 2000,
      notifySentCompletion: true,
    });
    await launcher.launch({
      prompt: 'stream drops near the budget',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    const promptId = fake.prompts[0]!.promptId ?? '';
    await waitUntil(() => streams.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    streams[0]!.end();
    await waitUntil(() => streams.length === 2);
    await waitUntil(
      () =>
        launcher.listOutgoing('caller-1')[0]?.trackingStatus === 'no-progress',
      900,
    );
    streams[1]!.push(turnComplete(promptId));
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'completed',
    );
    launcher.stop();
  });

  it('settles exhausted lost contact once with bounded retries', async () => {
    const { fake, subscriptions, streams } = controlledBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 500,
      maxConcurrentPerCaller: 1,
      maxConcurrentTotal: 1,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      prompt: 'stream disappears',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    await waitUntil(() => streams.length === 1);
    streams[0]!.end();
    for (let expected = 2; expected <= 3; expected++) {
      await waitUntil(() => streams.length === expected);
      streams[expected - 1]!.end();
    }
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'failed',
    );
    expect(subscriptions).toHaveLength(3);
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'failed',
      lostContact: true,
    });
    await expect(
      launcher.queryOutgoing(
        {
          callerSessionId: 'caller-1',
          taskIds: [launched.sessionId],
          timeoutMs: 0,
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'failed', resultUnavailable: true }],
    });
    await waitUntil(() => fake.notifications.length === 1);
    expect(fake.notifications).toHaveLength(1);
    launcher.stop();
  });

  it('reports a turn promise rejection as an execution failure', async () => {
    const fake = makeFakeBridge({
      sendPromptRejects: 'API 429 rate limit',
      events: () => [],
      blockAfterEvents: true,
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 500,
      notifySentCompletion: true,
    });
    await launcher.launch({
      prompt: 'fails to dispatch',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'failed',
    );
    expect(launcher.listOutgoing('caller-1')[0]?.lostContact).toBeUndefined();
    await waitUntil(() => fake.notifications.length === 1);
    expect(fake.notifications[0]!.notification.status).toBe('failed');
    expect(fake.notifications[0]!.notification.modelText).toContain(
      'API 429 rate limit',
    );
    launcher.stop();
  });

  it('settles from the execution promise when its terminal frame is missed', async () => {
    const { fake, streams } = controlledBridge();
    let promptId = '';
    let resolveTurn!: (value: { stopReason: string }) => void;
    const sendPrompt = vi.spyOn(fake.bridge, 'sendPrompt').mockImplementation(((
      _sessionId,
      _request,
      _signal,
      context,
    ) => {
      promptId = context?.promptId ?? '';
      context?.onPromptAdmitted?.();
      context?.onPromptWriteStarted?.();
      context?.onPromptDispatched?.();
      return new Promise<{ stopReason: string }>((resolve) => {
        resolveTurn = resolve;
      });
    }) as AcpSessionBridge['sendPrompt']);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 500,
      sentModeTurnSettleGraceMs: 10,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      prompt: 'terminal frame missed',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    expect(promptId).not.toBe('');
    await waitUntil(() => streams.length === 1);
    streams[0]!.push(chunk('collected before settle'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    resolveTurn({ stopReason: 'end_turn' });
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'completed',
    );
    await expect(
      launcher.queryOutgoing(
        {
          callerSessionId: 'caller-1',
          taskIds: [launched.sessionId],
          timeoutMs: 0,
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'completed', result: 'collected before settle' }],
    });
    await waitUntil(() => fake.notifications.length === 1);
    sendPrompt.mockRestore();
    launcher.stop();
  });

  it('settles a cancelled turn once and delivers one cancelled notification', async () => {
    const { fake, streams } = controlledBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 500,
      maxConcurrentPerCaller: 1,
      maxConcurrentTotal: 1,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      prompt: 'will be cancelled',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    const promptId = fake.prompts[0]!.promptId ?? '';
    streams[0]!.push(turnComplete(promptId, 'cancelled'));
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'cancelled',
    );
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'cancelled',
      waitingForInput: false,
    });
    await waitUntil(() => fake.notifications.length === 1);
    expect(fake.notifications[0]!.notification).toMatchObject({
      taskId: launched.sessionId,
      status: 'cancelled',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fake.notifications).toHaveLength(1);
    await expect(
      launcher.launch({
        prompt: 'slot released after cancel',
        completion: 'sent',
        callerSessionId: 'caller-1',
      }),
    ).resolves.toMatchObject({ sessionId: 'sub-2' });
    launcher.stop();
  });

  it('settles cancellation once and clears tracking state', async () => {
    const { fake, streams } = controlledBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      sentModeDrainTimeoutMs: 300,
      maxConcurrentPerCaller: 1,
      maxConcurrentTotal: 1,
      notifySentCompletion: true,
    });
    await launcher.launch({
      prompt: 'cancelled while stalled',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    await waitUntil(
      () =>
        launcher.listOutgoing('caller-1')[0]?.trackingStatus === 'no-progress',
    );
    launcher.stop();
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'cancelled',
    );
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'cancelled',
      waitingForInput: false,
    });
    expect(
      launcher.listOutgoing('caller-1')[0]?.trackingStatus,
    ).toBeUndefined();
    streams[0]?.push(chunk('late after cancel'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.notifications).toHaveLength(0);
    expect(
      launcher
        .listOutgoing('caller-1')
        .filter((task) => task.status !== 'running'),
    ).toHaveLength(1);
  });

  it('keeps a queued follow-up alive while the preceding turn actively progresses', async () => {
    let releaseQueue!: () => void;
    const queue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const coordinator = new SessionArchiveCoordinator();
    const { fake, streams } = controlledBridge({
      restoredCallerParents: { kid: 'caller-1' },
      resumable: ['kid'],
      defaultMode: 'default',
      beforeQueuedDispatch: () => queue,
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      getArchiveCoordinator: () => coordinator,
      sentModeDrainTimeoutMs: 140,
      notifySentCompletion: true,
    });

    const launched = await launcher.launch({
      sessionId: 'kid',
      prompt: 'queued follow-up',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    await waitUntil(() => streams.length === 1);

    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
        status: 'running',
      });
      expect(
        launcher.listOutgoing('caller-1')[0]?.trackingStatus,
      ).toBeUndefined();
      streams[0]!.push({
        ...chunk(`prev-${i}`),
        promptId: 'prev-turn',
      } as FakeEvent);
    }
    expect(fake.notifications).toHaveLength(0);

    streams[0]!.push(turnComplete('prev-turn'));
    releaseQueue();
    await waitUntil(() => fake.prompts.length === 1);
    const followUpPromptId = fake.prompts[0]!.promptId ?? '';
    expect(followUpPromptId).not.toBe('');

    streams[0]!.push({
      ...chunk('follow-up answer'),
      promptId: followUpPromptId,
    } as FakeEvent);
    streams[0]!.push(turnComplete(followUpPromptId));
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'completed',
    );
    await expect(
      launcher.queryOutgoing(
        {
          callerSessionId: 'caller-1',
          taskIds: [launched.taskId!],
          timeoutMs: 0,
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [
        {
          taskId: launched.taskId,
          status: 'completed',
          result: 'follow-up answer',
        },
      ],
    });
    launcher.stop();
  });
});
