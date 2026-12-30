/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenAcpServer } from '../qwen-acp-server.js';
import {
  createSessionBackgroundNotificationController,
  deriveBackgroundNotificationSidecarPath,
} from './session-background-notification.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-bg-notif-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function validParams(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    sessionId: SESSION_ID,
    displayText: 'Sub-session finished',
    modelText:
      '<task-notification><status>completed</status></task-notification>',
    taskId: 'task-1',
    status: 'completed',
    kind: 'agent',
    ...overrides,
  };
}

describe('deriveBackgroundNotificationSidecarPath', () => {
  it('replaces .jsonl suffix or appends sidecar suffix', () => {
    expect(deriveBackgroundNotificationSidecarPath('/tmp/s1.jsonl')).toBe(
      '/tmp/s1.background-notifications.jsonl',
    );
    expect(deriveBackgroundNotificationSidecarPath('/tmp/s1')).toBe(
      '/tmp/s1.background-notifications.jsonl',
    );
    expect(deriveBackgroundNotificationSidecarPath(undefined)).toBeUndefined();
  });
});

describe('createSessionBackgroundNotificationController', () => {
  it('persists to sidecar before returning accepted: true and enqueues once', async () => {
    const dir = await makeTempDir();
    const sidecarPath = path.join(
      dir,
      `${SESSION_ID}.background-notifications.jsonl`,
    );
    let sidecarWrittenBeforeEnqueue = false;
    const enqueue = vi.fn(async () => {
      const content = await readFile(sidecarPath, 'utf8');
      sidecarWrittenBeforeEnqueue = content.includes('"taskId":"task-1"');
    });

    const controller = createSessionBackgroundNotificationController({
      isLive: (id) => id === SESSION_ID,
      getSidecarPath: () => sidecarPath,
      enqueue,
    });

    const result = await controller.handle(
      validParams({
        sessionId: SESSION_ID.toUpperCase(),
        toolUseId: 'tool-1',
        label: 'worker-a',
        fromSession: {
          sessionId: '22222222-2222-4222-8222-22222222222b',
          workspaceCwd: '/work/other',
        },
        sentMessageContext: '<sent-message>hello</sent-message>',
      }),
    );

    expect(result).toEqual({ sessionId: SESSION_ID, accepted: true });
    expect(sidecarWrittenBeforeEnqueue).toBe(true);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      SESSION_ID,
      '<task-notification><status>completed</status><sent-message>hello</sent-message></task-notification>',
      expect.objectContaining({
        taskId: 'task-1',
        status: 'completed',
        kind: 'agent',
      }),
    );

    const lines = (await readFile(sidecarPath, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      taskId: 'task-1',
      status: 'completed',
      kind: 'agent',
      toolUseId: 'tool-1',
      label: 'worker-a',
      fromSession: {
        sessionId: '22222222-2222-4222-8222-22222222222b',
        workspaceCwd: '/work/other',
      },
      sentMessageContext: '<sent-message>hello</sent-message>',
    });
  });

  it('deduplicates repeated, concurrent, and post-restart taskIds', async () => {
    const dir = await makeTempDir();
    const sidecarPath = path.join(
      dir,
      `${SESSION_ID}.background-notifications.jsonl`,
    );
    const enqueue = vi.fn(async () => {});

    const first = createSessionBackgroundNotificationController({
      isLive: () => true,
      getSidecarPath: () => sidecarPath,
      enqueue,
    });

    // Concurrent calls for the same taskId coalesce into one write & enqueue.
    const [a, b] = await Promise.all([
      first.handle(validParams({ taskId: 'dup-task' })),
      first.handle(validParams({ taskId: 'dup-task' })),
    ]);
    expect(a).toEqual({ sessionId: SESSION_ID, accepted: true });
    expect(b).toEqual({ sessionId: SESSION_ID, accepted: true });
    expect(enqueue).toHaveBeenCalledTimes(1);

    // Sequential duplicate returns accepted: true without re-enqueueing.
    const c = await first.handle(validParams({ taskId: 'dup-task' }));
    expect(c).toEqual({ sessionId: SESSION_ID, accepted: true });
    expect(enqueue).toHaveBeenCalledTimes(1);

    // Simulate a torn trailing line and a fresh controller instance after restart.
    await writeFile(
      sidecarPath,
      `${await readFile(sidecarPath, 'utf8')}{"taskId":"partial`,
      'utf8',
    );
    const restarted = createSessionBackgroundNotificationController({
      isLive: () => true,
      getSidecarPath: () => sidecarPath,
      enqueue,
    });
    const d = await restarted.handle(validParams({ taskId: 'dup-task' }));
    expect(d).toEqual({ sessionId: SESSION_ID, accepted: true });
    expect(enqueue).toHaveBeenCalledTimes(1);

    // New taskId on the restarted controller is persisted and enqueued.
    const e = await restarted.handle(validParams({ taskId: 'task-2' }));
    expect(e).toEqual({ sessionId: SESSION_ID, accepted: true });
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('returns accepted: false without enqueueing when sidecar cannot be persisted', async () => {
    const dir = await makeTempDir();
    // Point sidecarPath at an existing directory so open(..., 'a') fails with EISDIR.
    const enqueue = vi.fn(async () => {});
    const controller = createSessionBackgroundNotificationController({
      isLive: () => true,
      getSidecarPath: () => dir,
      enqueue,
    });

    const result = await controller.handle(validParams());
    expect(result).toEqual({ sessionId: SESSION_ID, accepted: false });
    expect(enqueue).not.toHaveBeenCalled();

    const noPathController = createSessionBackgroundNotificationController({
      isLive: () => true,
      getSidecarPath: () => undefined,
      enqueue,
    });
    expect(noPathController.canAccept(SESSION_ID)).toBe(false);
    expect(await noPathController.handle(validParams())).toEqual({
      sessionId: SESSION_ID,
      accepted: false,
    });
  });

  it.each([
    ['missing sessionId', validParams({ sessionId: '' })],
    ['empty displayText', validParams({ displayText: '' })],
    ['oversized displayText', validParams({ displayText: 'x'.repeat(8_193) })],
    ['empty modelText', validParams({ modelText: '' })],
    ['oversized modelText', validParams({ modelText: 'x'.repeat(32_769) })],
    ['missing taskId', validParams({ taskId: '' })],
    ['invalid status', validParams({ status: 'running' })],
    ['invalid kind', validParams({ kind: 'bash' })],
    ['blank label', validParams({ label: '   ' })],
    ['invalid fromSession', validParams({ fromSession: { sessionId: 'x' } })],
    [
      'sentMessageContext without fromSession',
      validParams({ sentMessageContext: 'ctx' }),
    ],
    [
      'sentMessageContext without task-notification tags',
      validParams({
        modelText: 'plain text',
        fromSession: { sessionId: 's2', workspaceCwd: '/w' },
        sentMessageContext: 'ctx',
      }),
    ],
  ])('rejects invalid params: %s', async (_name, params) => {
    const controller = createSessionBackgroundNotificationController({
      isLive: () => true,
      getSidecarPath: () => '/tmp/unused.jsonl',
      enqueue: vi.fn(async () => {}),
    });

    await expect(controller.handle(params)).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('rejects non-live sessions with invalidParams', async () => {
    const controller = createSessionBackgroundNotificationController({
      isLive: () => false,
      getSidecarPath: () => '/tmp/unused.jsonl',
      enqueue: vi.fn(async () => {}),
    });
    await expect(controller.handle(validParams())).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('wires through QwenAcpServer and submits task-notification with priority later and isSynthetic', async () => {
    const dir = await makeTempDir();
    const transcriptPath = path.join(dir, `${SESSION_ID}.jsonl`);
    const submitMessage = vi.fn(async () => ({
      commandUuid: undefined,
      disposition: 'queued',
    }));
    const session = {
      requireConfig: () => ({
        getActiveSessionTranscriptPath: () => transcriptPath,
        getSessionArtifactProjectRoot: () => dir,
        getWorkingDir: () => dir,
        getTargetDir: () => dir,
      }),
    };
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      isLive: (id: string) => id === SESSION_ID,
      get: (id: string) => (id === SESSION_ID ? session : undefined),
      requireSession: () => session,
      submitMessage,
      shutdown: vi.fn(async () => {}),
    };
    const server = new QwenAcpServer(
      {
        argv: {},
        connection: { extNotification: vi.fn(), sessionUpdate: vi.fn() },
        manager,
        managerReady: Promise.resolve(),
      } as unknown as AcpServerParams,
      { parentCapability: undefined, toolGuardInstalled: false },
    );
    const callContext = { signal: new AbortController().signal };
    vi.spyOn(
      server as unknown as { getCallContext(id: string): unknown },
      'getCallContext',
    ).mockReturnValue(callContext);

    try {
      const resp = await server.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification,
        validParams(),
      );
      expect(resp).toEqual({ sessionId: SESSION_ID, accepted: true });
      expect(submitMessage).toHaveBeenCalledTimes(1);
      expect(submitMessage).toHaveBeenCalledWith(callContext, SESSION_ID, {
        type: 'user',
        message: {
          role: 'user',
          content:
            '<task-notification><status>completed</status></task-notification>',
        },
        parent_tool_use_id: null,
        commandMode: 'task-notification',
        priority: 'later',
        isSynthetic: true,
      });
    } finally {
      await server.dispose();
    }
  });

  it('announces background notification turn start and end to a daemon parent', async () => {
    const dir = await makeTempDir();
    const transcriptPath = path.join(dir, `${SESSION_ID}.jsonl`);
    const submitMessage = vi.fn(async () => ({
      commandUuid: undefined,
      disposition: 'queued',
    }));
    const extMethod = vi.fn(async () => ({ accepted: true }));
    const extNotification = vi.fn(async () => {});
    const session = {
      requireConfig: () => ({
        getActiveSessionTranscriptPath: () => transcriptPath,
        getSessionArtifactProjectRoot: () => dir,
        getWorkingDir: () => dir,
        getTargetDir: () => dir,
      }),
    };
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      isLive: (id: string) => id === SESSION_ID,
      get: (id: string) => (id === SESSION_ID ? session : undefined),
      requireSession: () => session,
      submitMessage,
      shutdown: vi.fn(async () => {}),
    };
    const server = new QwenAcpServer(
      {
        argv: {},
        connection: { extMethod, extNotification, sessionUpdate: vi.fn() },
        manager,
        managerReady: Promise.resolve(),
      } as unknown as AcpServerParams,
      { parentCapability: 'secret', toolGuardInstalled: false },
    );
    vi.spyOn(
      server as unknown as { getCallContext(id: string): unknown },
      'getCallContext',
    ).mockReturnValue({ signal: new AbortController().signal });

    try {
      await server.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification,
        validParams({ label: 'worker-a', toolUseId: 'tu-1' }),
      );
      const internal = server as unknown as {
        onThreadEvent(id: string, event: Record<string, unknown>): void;
      };
      // An unrelated synthetic replay (e.g., goal or local task) must not
      // consume the pending daemon background notification.
      internal.onThreadEvent(SESSION_ID, {
        kind: 'messageReplay',
        commandUuid: 'goal-turn-1',
        message: { isSynthetic: true, commandMode: 'prompt' },
      });
      expect(extMethod).not.toHaveBeenCalled();

      internal.onThreadEvent(SESSION_ID, {
        kind: 'messageReplay',
        commandUuid: 'bg-turn-1',
        message: {
          isSynthetic: true,
          commandMode: 'task-notification',
          message: {
            content:
              '<task-notification><status>completed</status></task-notification>',
          },
        },
      });
      internal.onThreadEvent(SESSION_ID, {
        kind: 'threadMessage',
        message: {
          type: 'result',
          subtype: 'success',
          stop_reason: 'end_turn',
        },
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(extMethod).toHaveBeenCalledWith(
        '_qwencode/start_turn',
        expect.objectContaining({
          sessionId: SESSION_ID,
          source: 'background_notification',
          turnId: 'bg-turn-1',
          taskId: 'task-1',
          kind: 'agent',
          label: 'worker-a',
          toolUseId: 'tu-1',
        }),
      );
      expect(extNotification).toHaveBeenCalledWith('_qwencode/end_turn', {
        sessionId: SESSION_ID,
        source: 'background_notification',
        turnId: 'bg-turn-1',
        reason: 'end_turn',
      });
    } finally {
      await server.dispose();
    }
  });
});
