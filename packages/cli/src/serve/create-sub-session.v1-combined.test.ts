/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
  type FakeEvent,
} from './__tests__/create-sub-session-fakes.js';
import {
  readSubSessionResult,
  type SubSessionResultIdentity,
} from './sub-session-results.js';
import { createFileSubSessionTaskRegistry } from './sub-session-task-registry.js';

const { stderrLines } = vi.hoisted(() => ({
  stderrLines: [] as string[],
}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: (line: string) => stderrLines.push(line),
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

const WS = '/tmp/ws-v1-combined';
const signal = new AbortController().signal;

async function waitUntil(
  condition: () => boolean,
  timeoutMs = 3000,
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

function registrySnapshot(
  root: string,
  workspaceId: string,
): {
  tasks?: Array<Record<string, unknown>>;
  pendingNotifications?: Array<Record<string, unknown>>;
} {
  const dir = path.join(root, 'serve', 'sub-session-tasks', workspaceId);
  const [file] = fs.readdirSync(dir);
  return JSON.parse(fs.readFileSync(path.join(dir, file!), 'utf8')) as Record<
    string,
    unknown
  >;
}

function resultIdentity(
  workspaceId: string,
  parentSessionId: string,
  taskId: string,
): SubSessionResultIdentity {
  return {
    workspaceId,
    parentSessionId,
    targetSessionId: taskId,
    targetWorkspaceCwd: WS,
    taskId,
  };
}

describe('sub-session V1 lifecycle composition', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'ss-v1-combined-'));
    stderrLines.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('tracks no-progress and waiting to disk, then persists the late result without duplicating the notification', async () => {
    const { fake, streams } = controlledBridge({
      pendingPermissionIds: [],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      workspaceId: 'combined-track',
      sentModeDrainTimeoutMs: 120,
      maxConcurrentPerCaller: 1,
      maxConcurrentTotal: 1,
      notifySentCompletion: true,
    });
    try {
      const launched = await launcher.launch({
        prompt: 'late completion',
        completion: 'sent',
        callerSessionId: 'parent-1',
      });
      const promptId = fake.prompts[0]!.promptId ?? '';
      await waitUntil(
        () =>
          launcher.listOutgoing('parent-1')[0]?.trackingStatus ===
          'no-progress',
      );
      expect(registrySnapshot(root, 'combined-track').tasks).toEqual([
        expect.objectContaining({
          id: launched.sessionId,
          status: 'running',
          waitingForInput: false,
          trackingStatus: 'no-progress',
        }),
      ]);

      streams[0]!.push({
        v: 1,
        type: 'permission_request',
        data: { requestId: 'p1' },
      });
      await waitUntil(
        () => launcher.listOutgoing('parent-1')[0]?.waitingForInput === true,
      );
      expect(
        launcher.listOutgoing('parent-1')[0]?.trackingStatus,
      ).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 220));
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'running',
        waitingForInput: true,
      });
      expect(registrySnapshot(root, 'combined-track').tasks).toEqual([
        expect.objectContaining({
          status: 'running',
          waitingForInput: true,
        }),
      ]);

      streams[0]!.push({
        v: 1,
        type: 'permission_resolved',
        data: { requestId: 'p1' },
      });
      await waitUntil(
        () => launcher.listOutgoing('parent-1')[0]?.waitingForInput === false,
      );
      streams[0]!.push(chunk('late answer'));
      streams[0]!.push(turnComplete(promptId));
      await waitUntil(
        () => launcher.listOutgoing('parent-1')[0]?.status === 'completed',
      );
      const snapshot = await launcher.queryOutgoing(
        {
          callerSessionId: 'parent-1',
          taskIds: [launched.sessionId],
          timeoutMs: 0,
        },
        signal,
      );
      expect(snapshot).toMatchObject({
        tasks: [
          {
            taskId: launched.sessionId,
            status: 'completed',
            result: 'late answer',
            delivery: { resultAvailable: true },
          },
        ],
      });
      await waitUntil(() => fake.notifications.length === 1);
      const persisted = await readSubSessionResult(
        root,
        resultIdentity('combined-track', 'parent-1', launched.sessionId),
      );
      expect(persisted).toMatchObject({
        status: 'ok',
        record: { result: 'late answer', status: 'completed' },
      });
      const disk = registrySnapshot(root, 'combined-track');
      expect(disk.tasks).toEqual([
        expect.objectContaining({
          id: launched.sessionId,
          status: 'completed',
        }),
      ]);
      expect(JSON.stringify(disk)).not.toContain('late answer');
      expect(JSON.stringify(await snapshot)).not.toContain('no-progress');
    } finally {
      await launcher.stop();
    }
  });

  it('recovers an interrupted row with an explicit reason and never replays the prompt', async () => {
    const firstFake = makeFakeBridge({
      events: () => [chunk('still working')],
      blockAfterEvents: true,
    });
    const first = createSubSessionLauncher({
      getBridge: () => firstFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      workspaceId: 'combined-restart',
    });
    const restartedFake = makeFakeBridge({
      events: (pid) => [turnComplete(pid)],
    });
    const restarted = createSubSessionLauncher({
      getBridge: () => restartedFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      workspaceId: 'combined-restart',
    });
    try {
      await first.launch({
        prompt: `${'label prefix '.repeat(10)}SECRET_PROMPT_TAIL`,
        completion: 'sent',
        callerSessionId: 'parent-2',
      });
      expect(first.listOutgoing('parent-2')[0]?.status).toBe('running');

      expect(restarted.listOutgoing('parent-2')).toEqual([
        expect.objectContaining({
          id: 'sub-1',
          status: 'interrupted',
          waitingForInput: false,
          endTime: expect.any(Number),
        }),
      ]);
      await expect(
        restarted.queryOutgoing(
          {
            callerSessionId: 'parent-2',
            taskIds: ['sub-1'],
            timeoutMs: 0,
          },
          signal,
        ),
      ).resolves.toMatchObject({
        timedOut: false,
        tasks: [
          {
            taskId: 'sub-1',
            status: 'interrupted',
            resultUnavailable: true,
            unavailableReason: 'interrupted',
            delivery: { resultAvailable: false },
          },
        ],
      });
      expect(restartedFake.spawns).toEqual([]);
      expect(restartedFake.prompts).toEqual([]);
      const disk = registrySnapshot(root, 'combined-restart');
      expect(disk.tasks?.[0]).toMatchObject({ status: 'interrupted' });
      expect(JSON.stringify(disk)).not.toContain('SECRET_PROMPT_TAIL');
      expect(JSON.stringify(disk)).not.toContain('"prompt"');
    } finally {
      await first.stop();
      await restarted.stop();
    }
  });

  it('settles a cancelled/completed race once, releases the slot once, and never duplicates the notification', async () => {
    const { fake, streams } = controlledBridge();
    const registry = createFileSubSessionTaskRegistry({
      runtimeBaseDir: root,
      workspaceCwd: WS,
      workspaceId: 'combined-race',
    });
    const recordSettled = vi.spyOn(registry, 'recordSettled');
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      workspaceId: 'combined-race',
      taskRegistry: registry,
      sentModeDrainTimeoutMs: 500,
      maxConcurrentPerCaller: 1,
      maxConcurrentTotal: 1,
      notifySentCompletion: true,
    });
    try {
      await launcher.launch({
        prompt: 'race terminal frames',
        completion: 'sent',
        callerSessionId: 'parent-3',
      });
      const promptId = fake.prompts[0]!.promptId ?? '';
      streams[0]!.push(turnComplete(promptId, 'cancelled'));
      streams[0]!.push(turnComplete(promptId, 'end_turn'));
      await waitUntil(
        () => launcher.listOutgoing('parent-3')[0]?.status !== 'running',
      );
      const settled = launcher.listOutgoing('parent-3')[0]!;
      expect(['cancelled', 'completed']).toContain(settled.status);
      const settleCalls = recordSettled.mock.calls.filter(
        (args) => args.length >= 3,
      );
      expect(settleCalls).toHaveLength(1);
      await waitUntil(() => fake.notifications.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fake.notifications).toHaveLength(1);
      expect(fake.notifications[0]!.notification.taskId).toBe('sub-1');
      expect(
        registrySnapshot(root, 'combined-race').pendingNotifications?.length,
      ).toBeLessThanOrEqual(1);

      // The single release leaves the caller's cap at one usable slot.
      await expect(
        launcher.launch({
          prompt: 'next task after race',
          completion: 'sent',
          callerSessionId: 'parent-3',
        }),
      ).resolves.toMatchObject({ sessionId: 'sub-2' });
      expect(
        recordSettled.mock.calls.filter((args) => args.length >= 3),
      ).toHaveLength(1);
    } finally {
      await launcher.stop();
    }
  });
});
