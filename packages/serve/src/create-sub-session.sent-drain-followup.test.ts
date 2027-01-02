/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  turnError,
  type FakeEvent,
} from './__tests__/create-sub-session-fakes.js';

const WS = '/tmp/ws-sent-drain-followup';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(
  condition: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await sleep(5);
  }
}

function controlledBridge(opts?: Parameters<typeof makeFakeBridge>[0]) {
  const fake = makeFakeBridge({ ...opts, events: () => [] });
  const streams: Array<{
    push(event: FakeEvent): void;
    end(): void;
    fail(error?: Error): void;
  }> = [];
  fake.bridge.subscribeEvents = async function* (sessionId, options) {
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
  return { fake, streams };
}

async function launchQueuedFollowUp(
  beforeQueuedDispatch: () => Promise<void>,
  drainTimeoutMs = 140,
) {
  const coordinator = new SessionArchiveCoordinator();
  const { fake, streams } = controlledBridge({
    restoredCallerParents: { kid: 'caller-1' },
    resumable: ['kid'],
    defaultMode: 'default',
    beforeQueuedDispatch,
  });
  const launcher = createSubSessionLauncher({
    getBridge: () => fake.bridge,
    boundWorkspace: WS,
    getArchiveCoordinator: () => coordinator,
    sentModeDrainTimeoutMs: drainTimeoutMs,
    notifySentCompletion: true,
  });
  await launcher.launch({
    sessionId: 'kid',
    prompt: 'queued follow-up',
    completion: 'sent',
    callerSessionId: 'caller-1',
  });
  await waitUntil(() => streams.length === 1);
  return { fake, streams, launcher };
}

describe('sent drain queued follow-up refresh', () => {
  beforeEach(() => {
    stderrLines.length = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refreshes the dispatch budget when the preceding turn completes', async () => {
    let releaseQueue!: () => void;
    const queue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const { streams, launcher } = await launchQueuedFollowUp(() => queue);
    await sleep(90);
    streams[0]!.push(turnComplete('prev-turn'));
    await sleep(90);
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'running',
    });
    expect(
      launcher.listOutgoing('caller-1')[0]?.trackingStatus,
    ).toBeUndefined();
    releaseQueue();
    launcher.stop();
  });

  it('refreshes the dispatch budget when the preceding turn errors', async () => {
    let releaseQueue!: () => void;
    const queue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const { streams, launcher } = await launchQueuedFollowUp(() => queue);
    await sleep(90);
    streams[0]!.push(turnError('prev-turn', 'preceding turn failed'));
    await sleep(90);
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'running',
    });
    expect(
      launcher.listOutgoing('caller-1')[0]?.trackingStatus,
    ).toBeUndefined();
    releaseQueue();
    launcher.stop();
  });

  it('refreshes the dispatch budget when the queued prompt starts writing', async () => {
    let releaseQueue!: () => void;
    const queue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const { fake, launcher } = await launchQueuedFollowUp(() => queue);
    await sleep(90);
    releaseQueue();
    await waitUntil(() => fake.prompts.length === 1);
    await sleep(90);
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'running',
    });
    expect(
      launcher.listOutgoing('caller-1')[0]?.trackingStatus,
    ).toBeUndefined();
    launcher.stop();
  });

  it('does not refresh a dispatched follow-up on foreign prompt updates', async () => {
    const { fake, streams, launcher } = await launchQueuedFollowUp(() =>
      Promise.resolve(),
    );
    await waitUntil(() => fake.prompts.length === 1);
    await sleep(90);
    streams[0]!.push({
      ...chunk('foreign update'),
      promptId: 'other-turn',
    } as FakeEvent);
    await sleep(80);
    expect(launcher.listOutgoing('caller-1')[0]).toMatchObject({
      status: 'running',
      trackingStatus: 'no-progress',
    });
    launcher.stop();
  });

  it('clears dispatch refresh tracking when torn down', async () => {
    let releaseQueue!: () => void;
    const queue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const { fake, streams, launcher } = await launchQueuedFollowUp(() => queue);
    launcher.stop();
    await waitUntil(
      () => launcher.listOutgoing('caller-1')[0]?.status === 'cancelled',
    );
    streams[0]!.push({
      ...chunk('late update'),
      promptId: 'prev-turn',
    } as FakeEvent);
    streams[0]!.push(turnError('prev-turn', 'late error'));
    streams[0]!.push(turnComplete('prev-turn'));
    await sleep(20);
    expect(launcher.listOutgoing('caller-1')[0]?.status).toBe('cancelled');
    expect(fake.notifications).toHaveLength(0);
    releaseQueue();
  });
});
