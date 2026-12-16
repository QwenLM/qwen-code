/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileSubSessionTaskRegistry } from './sub-session-task-registry.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
  turnError,
} from './__tests__/create-sub-session-fakes.js';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

const WS = '/tmp/ws-persist';

describe('sub-session launcher persistence', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'ss-launcher-persist-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function registryPath(): string {
    const workspaceId = createFileSubSessionTaskRegistry({
      runtimeBaseDir: root,
      workspaceCwd: WS,
    }).workspaceId;
    return path.join(root, 'serve', 'sub-session-tasks', workspaceId);
  }

  it('recovers parent task list and wait queries after a restart as interrupted', async () => {
    const firstFake = makeFakeBridge({
      events: () => [chunk('still working')],
      blockAfterEvents: true,
    });
    const first = createSubSessionLauncher({
      getBridge: () => firstFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    const prompt = `${'label prefix '.repeat(10)}SECRET_PROMPT_TAIL`;
    await first.launch({
      prompt,
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    expect(first.listOutgoing('parent-1')[0]?.status).toBe('running');
    const files = fs.readdirSync(registryPath());
    expect(files).toHaveLength(1);
    const diskText = fs.readFileSync(
      path.join(registryPath(), files[0]!),
      'utf8',
    );
    expect(diskText).not.toContain('SECRET_PROMPT_TAIL');
    expect(diskText).not.toContain('label prefix');
    expect(diskText).not.toContain('"prompt"');
    expect(JSON.parse(diskText)).toMatchObject({
      tasks: [{ label: 'sub-1' }],
    });

    const restartedFake = makeFakeBridge();
    const restarted = createSubSessionLauncher({
      getBridge: () => restartedFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    const tasks = restarted.listOutgoing('parent-1');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: 'sub-1',
      label: 'sub-1',
      status: 'interrupted',
      waitingForInput: false,
      endTime: expect.any(Number),
    });
    expect(restarted.listOutgoing('parent-other')).toEqual([]);
    const waited = await restarted.queryOutgoing(
      {
        callerSessionId: 'parent-1',
        taskIds: ['sub-1'],
        mode: 'all',
        timeoutMs: 0,
      },
      new AbortController().signal,
    );
    expect(waited).toMatchObject({
      timedOut: false,
      tasks: [
        {
          taskId: 'sub-1',
          status: 'interrupted',
          resultUnavailable: true,
        },
      ],
    });
    expect(restartedFake.spawns).toEqual([]);
    expect(restartedFake.prompts).toEqual([]);
    first.stop();
    await vi.waitFor(() =>
      expect(first.listOutgoing('parent-1')[0]?.status).toBe('cancelled'),
    );
    restarted.stop();
  });

  it('persists an explicit sub-session name across restart', async () => {
    const firstFake = makeFakeBridge({
      events: () => [chunk('working')],
      blockAfterEvents: true,
    });
    const first = createSubSessionLauncher({
      getBridge: () => firstFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    await first.launch({
      prompt: 'unrelated prompt words',
      name: 'Explicit Task Name',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    const files = fs.readdirSync(registryPath());
    const diskText = fs.readFileSync(
      path.join(registryPath(), files[0]!),
      'utf8',
    );
    expect(diskText).toContain('Explicit Task Name');
    expect(diskText).not.toContain('unrelated prompt words');
    first.stop();

    const restarted = createSubSessionLauncher({
      getBridge: () => makeFakeBridge().bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    expect(restarted.listOutgoing('parent-1')).toMatchObject([
      { id: 'sub-1', label: 'Explicit Task Name', status: 'interrupted' },
    ]);
    restarted.stop();
  });

  it('preserves a failed task distinct from an interrupted one after restart', async () => {
    const failedFake = makeFakeBridge({
      events: (pid) => [turnError(pid, 'model exploded')],
    });
    const failed = createSubSessionLauncher({
      getBridge: () => failedFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    await failed.launch({
      prompt: 'will fail',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    await vi.waitFor(() =>
      expect(failed.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'failed',
        endTime: expect.any(Number),
      }),
    );
    failed.stop();

    const restartedFake = makeFakeBridge();
    const restarted = createSubSessionLauncher({
      getBridge: () => restartedFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    expect(restarted.listOutgoing('parent-1')).toMatchObject([
      { id: 'sub-1', status: 'failed', endTime: expect.any(Number) },
    ]);
    const waited = await restarted.queryOutgoing(
      {
        callerSessionId: 'parent-1',
        taskIds: ['sub-1'],
        timeoutMs: 0,
      },
      new AbortController().signal,
    );
    expect(waited).toMatchObject({
      tasks: [{ taskId: 'sub-1', status: 'failed', resultUnavailable: true }],
    });
    restarted.stop();
  });

  it('recovers a completed task and wait without persisting the result body', async () => {
    const firstFake = makeFakeBridge({
      events: (pid) => [chunk('answer-from-child'), turnComplete(pid)],
    });
    const first = createSubSessionLauncher({
      getBridge: () => firstFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    await first.launch({
      prompt: 'complete me',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    await vi.waitFor(() =>
      expect(first.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'completed',
        endTime: expect.any(Number),
      }),
    );
    const files = fs.readdirSync(registryPath());
    const diskText = fs.readFileSync(
      path.join(registryPath(), files[0]!),
      'utf8',
    );
    expect(diskText).not.toContain('answer-from-child');
    first.stop();

    const restartedFake = makeFakeBridge();
    const restarted = createSubSessionLauncher({
      getBridge: () => restartedFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    expect(restarted.listOutgoing('parent-1')).toMatchObject([
      { id: 'sub-1', status: 'completed' },
    ]);
    const waited = await restarted.queryOutgoing(
      {
        callerSessionId: 'parent-1',
        taskIds: ['sub-1'],
        timeoutMs: 0,
      },
      new AbortController().signal,
    );
    expect(waited).toEqual({
      timedOut: false,
      tasks: [
        expect.objectContaining({
          taskId: 'sub-1',
          status: 'completed',
          resultUnavailable: true,
        }),
      ],
    });
    expect(restartedFake.spawns).toEqual([]);
    restarted.stop();
  });

  it('redelivers a completed-but-unnotified completion once after restart', async () => {
    const firstFake = makeFakeBridge({
      events: (pid) => [chunk('child-result'), turnComplete(pid)],
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    const first = createSubSessionLauncher({
      getBridge: () => firstFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      notifySentCompletion: true,
    });
    await first.launch({
      prompt: 'notify parent',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    await vi.waitFor(() => {
      const files = fs.readdirSync(registryPath());
      const text = fs.readFileSync(
        path.join(registryPath(), files[0]!),
        'utf8',
      );
      expect(text).toContain('"pendingNotifications":[{"recordId"');
      expect(text).toContain('child-result');
    });
    expect(firstFake.notifications).toEqual([]);
    first.stop();

    const secondFake = makeFakeBridge();
    const second = createSubSessionLauncher({
      getBridge: () => secondFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      notifySentCompletion: true,
    });
    await vi.waitFor(() => {
      expect(secondFake.notifications).toHaveLength(1);
      expect(secondFake.notifications[0]?.sessionId).toBe('parent-1');
      expect(secondFake.notifications[0]?.notification).toMatchObject({
        taskId: 'sub-1',
        status: 'completed',
        kind: 'agent',
      });
      expect(secondFake.notifications[0]?.notification.modelText).toContain(
        '<result>child-result</result>',
      );
    });
    await vi.waitFor(() => {
      const files = fs.readdirSync(registryPath());
      const text = fs.readFileSync(
        path.join(registryPath(), files[0]!),
        'utf8',
      );
      expect(text).toContain('"pendingNotifications":[]');
    });
    expect(secondFake.spawns).toEqual([]);
    expect(second.listOutgoing('parent-1')).toMatchObject([
      { id: 'sub-1', status: 'completed' },
    ]);
    second.stop();

    const thirdFake = makeFakeBridge();
    const third = createSubSessionLauncher({
      getBridge: () => thirdFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      notifySentCompletion: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(thirdFake.notifications).toEqual([]);
    expect(thirdFake.spawns).toEqual([]);
    third.stop();
  });

  it('waits for the bridge and workspace trust before redelivering', async () => {
    const firstFake = makeFakeBridge({
      events: (pid) => [chunk('child-result'), turnComplete(pid)],
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    const first = createSubSessionLauncher({
      getBridge: () => firstFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      notifySentCompletion: true,
    });
    await first.launch({
      prompt: 'notify later',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    await vi.waitFor(() => {
      const files = fs.readdirSync(registryPath());
      const text = fs.readFileSync(
        path.join(registryPath(), files[0]!),
        'utf8',
      );
      expect(text).toContain('"pendingNotifications":[{"recordId"');
    });
    first.stop();

    const secondFake = makeFakeBridge();
    let bridge: typeof secondFake.bridge | undefined = undefined;
    let trusted = false;
    const second = createSubSessionLauncher({
      getBridge: () => bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      notifySentCompletion: true,
      isTrusted: () => trusted,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(secondFake.notifications).toEqual([]);
    bridge = secondFake.bridge;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(secondFake.notifications).toEqual([]);
    trusted = true;
    await vi.waitFor(() => expect(secondFake.notifications).toHaveLength(1));
    await vi.waitFor(() => {
      const files = fs.readdirSync(registryPath());
      const text = fs.readFileSync(
        path.join(registryPath(), files[0]!),
        'utf8',
      );
      expect(text).toContain('"pendingNotifications":[]');
    });
    second.stop();
  });

  it('backs off recovered notification retries while the bridge is unavailable', async () => {
    const firstFake = makeFakeBridge({
      events: (pid) => [chunk('child-result'), turnComplete(pid)],
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    const first = createSubSessionLauncher({
      getBridge: () => firstFake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      notifySentCompletion: true,
    });
    await first.launch({
      prompt: 'notify later',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    await vi.waitFor(() => {
      const files = fs.readdirSync(registryPath());
      const text = fs.readFileSync(
        path.join(registryPath(), files[0]!),
        'utf8',
      );
      expect(text).toContain('"pendingNotifications":[{"recordId"');
    });
    first.stop();
    await vi.waitFor(() =>
      expect(first.listOutgoing('parent-1')[0]?.status).not.toBe('running'),
    );

    const delays: number[] = [];
    const nativeSetTimeout = globalThis.setTimeout;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof delay === 'number' && delay >= 250) delays.push(delay);
      return nativeSetTimeout(callback, delay, ...args);
    }) as typeof setTimeout);
    const second = createSubSessionLauncher({
      getBridge: () => undefined,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      notifySentCompletion: true,
    });
    try {
      await vi.waitFor(
        () => {
          expect(delays).toEqual(expect.arrayContaining([250, 500, 1000]));
        },
        { timeout: 2500 },
      );
    } finally {
      timeoutSpy.mockRestore();
      second.stop();
    }
  });

  it('keeps tasks isolated by parent and workspace when persisting', async () => {
    const fakeA = makeFakeBridge({
      events: () => [chunk('working')],
      blockAfterEvents: true,
    });
    const launcherA = createSubSessionLauncher({
      getBridge: () => fakeA.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    await launcherA.launch({
      prompt: 'parent a task',
      completion: 'sent',
      callerSessionId: 'parent-a',
    });
    launcherA.stop();
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('parent-a')[0]?.status).toBe('cancelled'),
    );

    const restartedA = makeFakeBridge();
    const launcherA2 = createSubSessionLauncher({
      getBridge: () => restartedA.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    const launcherB = createSubSessionLauncher({
      getBridge: () => makeFakeBridge().bridge,
      boundWorkspace: '/tmp/ws-other',
      runtimeBaseDir: root,
    });
    expect(launcherA2.listOutgoing('parent-a')).toHaveLength(1);
    expect(launcherA2.listOutgoing('parent-b')).toEqual([]);
    expect(launcherB.listOutgoing('parent-a')).toEqual([]);
    launcherA2.stop();
    launcherB.stop();
  });
});
