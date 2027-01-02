/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AcpServer } from '@qwen-code/cli/acp';
import {
  PREPARE_SHUTDOWN_EXT_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { createUserMessage, type Message } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await disposeCreatedQwenAcpServers();
});

function setupShellHistoryServer(options?: {
  parentCapability?: string;
  initialMessages?: Message[];
  onRecordMessages?: (messages: readonly Message[]) => Promise<string | null>;
}) {
  const h = setupQwenAcpServer({
    parentCapability: options?.parentCapability,
  });
  vi.spyOn(
    h.server as unknown as { getCallContext(id: string): unknown },
    'getCallContext',
  ).mockReturnValue({ signal: new AbortController().signal });

  const sid = '11111111-1111-4111-8111-111111111111';
  h.live.add(sid);

  let turnRunning = false;
  let messages: Message[] = [
    ...(options?.initialMessages ?? [
      {
        ...createUserMessage('Turn 1 prompt'),
        uuid: 'prompt-1',
      },
    ]),
  ];
  const events: string[] = [];
  const recordedBatches: Message[][] = [];

  const runner = {
    getMessages: () => messages,
    replaceMessages: vi.fn((next: readonly Message[]) => {
      messages = [...next];
    }),
  };

  const writer = {
    recordMessages: vi.fn(async (batch: readonly Message[]) => {
      events.push('shellHistory.recordMessages');
      recordedBatches.push([...batch]);
      if (options?.onRecordMessages) {
        return options.onRecordMessages(batch);
      }
      return batch.at(-1)?.uuid ?? null;
    }),
    close: vi.fn(async () => {}),
  };

  const acquireExistingSessionWriter = vi.fn(
    async (_request: { sessionId: string; filePath: string }) => writer,
  );

  const config = {
    getSessionId: () => sid,
    getSessionPersistence: () => true,
    getTranscriptStore: () => ({
      acquireExistingSessionWriter,
    }),
    getFileHistoryManager: () => ({
      getSnapshots: () => [{ messageId: 'prompt-1' }],
    }),
    getWorkingDir: () => '/tmp/workspace',
    getSessionArtifactProjectRoot: () => '/tmp/workspace',
  };

  h.persistSessionCheckpoint.mockImplementation(async () => {
    events.push('persistSessionCheckpoint');
  });

  const session = {
    sessionId: sid,
    isTurnRunning: () => turnRunning,
    queuedCommandUuids: () => [] as string[],
    ensureQueryRunner: vi.fn(async () => runner),
    peekQueryRunner: () => runner,
    getTranscriptPath: () => '/tmp/workspace/session.jsonl',
    persistSessionCheckpoint: h.persistSessionCheckpoint,
    requireConfig: () => config,
  };

  h.manager['get'] = (id: string) => (id === sid ? session : undefined);
  h.manager['getActiveSessionIds'] = () => (h.live.has(sid) ? [sid] : []);
  h.manager['requireSession'] = (id: string) => {
    if (id !== sid) throw new Error(`Unknown session ${id}`);
    return session;
  };
  h.manager['rewind'] = vi.fn(async () => ({
    status: 'success',
    filesChanged: [],
    failedFiles: [],
  }));
  h.manager['interrupt'] = vi.fn(async () => {});

  return {
    ...h,
    sid,
    events,
    recordedBatches,
    runner,
    writer,
    acquireExistingSessionWriter,
    getMessages: () => messages,
    setTurnRunning: (value: boolean) => {
      turnRunning = value;
    },
  };
}

describe('QwenAcpServer shell_history wiring', () => {
  it('serializes rewind with shell_history and discards queued records without duplicate onRewound', async () => {
    const h = setupShellHistoryServer();
    const controller = (
      h.server as unknown as {
        sessionShellHistory: { onRewound(sessionId: string): void };
      }
    ).sessionShellHistory;
    const onRewoundSpy = vi.spyOn(controller, 'onRewound');

    let resolveRewind!: (value: {
      status: string;
      filesChanged: string[];
      failedFiles: [];
    }) => void;
    let rewindStarted!: () => void;
    const rewindStartedPromise = new Promise<void>((resolve) => {
      rewindStarted = resolve;
    });
    h.manager['rewind'] = vi.fn(
      () =>
        new Promise((resolve) => {
          rewindStarted();
          resolveRewind = resolve;
        }),
    );

    // Queue a record while a turn is running.
    h.setTurnRunning(true);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo pre-rewind',
      output: 'stale',
      exitCode: 0,
    });
    expect(h.recordedBatches).toHaveLength(0);

    // Turn finishes, rewind begins immediately before any flush.
    h.setTurnRunning(false);
    const rewindPromise = h.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionRewind,
      { sessionId: h.sid, promptId: 'prompt-1', rewindFiles: false },
    );
    await rewindStartedPromise;

    // A record arriving during manager.rewind stays deferred and is also discarded.
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo during-rewind',
      output: 'stale-2',
      exitCode: 0,
    });
    expect(h.recordedBatches).toHaveLength(0);

    resolveRewind({ status: 'success', filesChanged: [], failedFiles: [] });
    await rewindPromise;

    // Stale records were discarded inside the rewind window and onRewound fired once.
    expect(onRewoundSpy).toHaveBeenCalledTimes(1);
    expect(h.recordedBatches).toHaveLength(0);
    expect(h.getMessages()).toHaveLength(1);
  });

  it('flushes on commandLifecycle completion thread event and via flushAfterPrompt when prompt completes', async () => {
    const h = setupShellHistoryServer();

    // 1. Thread event (commandLifecycle completed) triggers onTurnSettled -> flush.
    h.setTurnRunning(true);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo via-thread-event',
      output: 'ok',
      exitCode: 0,
    });
    expect(h.recordedBatches).toHaveLength(0);

    h.setTurnRunning(false);
    (
      h.server as unknown as {
        onThreadEvent(id: string, event: Record<string, unknown>): void;
      }
    ).onThreadEvent(h.sid, { kind: 'commandLifecycle', state: 'completed' });

    await vi.waitFor(() => {
      expect(h.recordedBatches).toHaveLength(1);
    });
    expect(h.acquireExistingSessionWriter).toHaveBeenCalledWith({
      sessionId: h.sid,
      filePath: '/tmp/workspace/session.jsonl',
    });

    // 2. Prompt completion triggers flushAfterPrompt for a record queued mid-prompt.
    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementationOnce(async () => {
      await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
        sessionId: h.sid,
        command: 'echo mid-prompt',
        output: 'ok-2',
        exitCode: 0,
      });
      expect(h.recordedBatches).toHaveLength(1);
      return { stopReason: 'end_turn' as const };
    });

    await h.server.prompt({
      sessionId: h.sid,
      prompt: [{ type: 'text', text: 'run turn' }],
    });
    expect(h.recordedBatches).toHaveLength(2);
  });

  it('flushes idle-pending shell_history before persistSessionCheckpoint on flushOnly transcript read and surfaces errors', async () => {
    const h = setupShellHistoryServer();

    h.setTurnRunning(true);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo before-flush-only',
      output: 'ok',
      exitCode: 0,
    });
    expect(h.recordedBatches).toHaveLength(0);

    h.setTurnRunning(false);
    await h.server.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
      sessionId: h.sid,
      flushOnly: true,
    });

    expect(h.recordedBatches).toHaveLength(1);
    expect(h.events).toEqual([
      'shellHistory.recordMessages',
      'persistSessionCheckpoint',
    ]);

    // Write failure rejects flushOnly instead of reporting checkpoint durability.
    const hErr = setupShellHistoryServer({
      onRecordMessages: async () => {
        throw new Error('ENOSPC_FLUSH_ONLY');
      },
    });
    hErr.setTurnRunning(true);
    await hErr.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: hErr.sid,
      command: 'echo fail-flush-only',
      output: 'ok',
      exitCode: 0,
    });
    hErr.setTurnRunning(false);
    await expect(
      hErr.server.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: hErr.sid,
        flushOnly: true,
      }),
    ).rejects.toThrow('ENOSPC_FLUSH_ONLY');
    expect(hErr.events).toEqual(['shellHistory.recordMessages']);
  });

  it('flushes both idle-pending and busy-session shell_history during prepare_shutdown within the 350ms cap', async () => {
    // 1. Busy session: prepare_shutdown cancels active turn and drains within 500ms budget.
    const h = setupShellHistoryServer({ parentCapability: 'trusted-cap' });
    await h.server.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      _meta: { 'qwen-code/private-parent-capability': 'trusted-cap' },
    });

    vi.spyOn(h.server, 'cancel').mockImplementationOnce(async () => {
      await Promise.resolve();
      h.setTurnRunning(false);
      (
        h.server as unknown as {
          onThreadEvent(id: string, event: Record<string, unknown>): void;
        }
      ).onThreadEvent(h.sid, { kind: 'commandLifecycle', state: 'cancelled' });
    });

    h.setTurnRunning(true);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo before-shutdown-busy',
      output: 'ok',
      exitCode: 0,
    });
    expect(h.recordedBatches).toHaveLength(0);

    await h.server.extMethod(PREPARE_SHUTDOWN_EXT_METHOD, {});

    expect(h.recordedBatches).toHaveLength(1);
    expect(h.getMessages()).toHaveLength(2);
    expect(JSON.stringify(h.recordedBatches[0])).toContain(
      'before-shutdown-busy',
    );

    // 2. Idle-pending session: else branch flushes without cancelling.
    const hIdle = setupShellHistoryServer({ parentCapability: 'trusted-cap' });
    await hIdle.server.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      _meta: { 'qwen-code/private-parent-capability': 'trusted-cap' },
    });
    const idleCancelSpy = vi.spyOn(hIdle.server, 'cancel');

    hIdle.setTurnRunning(true);
    await hIdle.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
      {
        sessionId: hIdle.sid,
        command: 'echo before-shutdown-idle',
        output: 'ok',
        exitCode: 0,
      },
    );
    hIdle.setTurnRunning(false);

    await hIdle.server.extMethod(PREPARE_SHUTDOWN_EXT_METHOD, {});

    expect(idleCancelSpy).not.toHaveBeenCalled();
    expect(hIdle.recordedBatches).toHaveLength(1);
    expect(JSON.stringify(hIdle.recordedBatches[0])).toContain(
      'before-shutdown-idle',
    );

    // 3. Stuck busy turn that ignores cancel settles within the 350ms cap (< 500ms bridge budget).
    vi.useFakeTimers();
    const hStuck = setupShellHistoryServer({ parentCapability: 'trusted-cap' });
    await hStuck.server.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      _meta: { 'qwen-code/private-parent-capability': 'trusted-cap' },
    });
    vi.spyOn(hStuck.server, 'cancel').mockResolvedValueOnce();

    hStuck.setTurnRunning(true);
    await hStuck.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
      {
        sessionId: hStuck.sid,
        command: 'echo before-shutdown-stuck',
        output: 'ok',
        exitCode: 0,
      },
    );

    let stuckSettled = false;
    const stuckShutdown = hStuck.server
      .extMethod(PREPARE_SHUTDOWN_EXT_METHOD, {})
      .then(() => {
        stuckSettled = true;
      });
    await vi.advanceTimersByTimeAsync(250);
    expect(stuckSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    await stuckShutdown;
    expect(stuckSettled).toBe(true);
    expect(hStuck.recordedBatches).toHaveLength(0);
  });

  it('waits up to the 5s kernel-idle grace window before rejecting prompt with session_busy, and proceeds if turn settles mid-wait', async () => {
    vi.useFakeTimers();
    const h = setupShellHistoryServer();

    h.setTurnRunning(true);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo stuck-before-prompt',
      output: 'out',
      exitCode: 0,
    });

    let settled = false;
    const promptOutcome = h.server
      .prompt({
        sessionId: h.sid,
        prompt: [{ type: 'text', text: 'next prompt' }],
      })
      .then(
        () => {
          settled = true;
          return undefined;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );

    await vi.advanceTimersByTimeAsync(4_900);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(200);
    await expect(promptOutcome).resolves.toMatchObject({
      code: -32000,
      data: { errorKind: 'session_busy' },
    });
    expect(h.recordedBatches).toHaveLength(0);

    // Mid-wait settle: turn finishes before deadline -> flushes and proceeds with super.prompt.
    const superPromptSpy = vi
      .spyOn(AcpServer.prototype, 'prompt')
      .mockResolvedValueOnce({ stopReason: 'end_turn' as const });
    const prompt2 = h.server.prompt({
      sessionId: h.sid,
      prompt: [{ type: 'text', text: 'retry after settle' }],
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(superPromptSpy).not.toHaveBeenCalled();

    h.setTurnRunning(false);
    (
      h.server as unknown as {
        onThreadEvent(id: string, event: Record<string, unknown>): void;
      }
    ).onThreadEvent(h.sid, { kind: 'commandLifecycle', state: 'completed' });

    await expect(prompt2).resolves.toEqual({ stopReason: 'end_turn' });
    expect(superPromptSpy).toHaveBeenCalledTimes(1);
    expect(h.recordedBatches).toHaveLength(1);
  });

  it('enforces drainTimeoutMs, requireFlush ordering, and error propagation on both idle and busy session/close', async () => {
    vi.useFakeTimers();

    // 1. Busy close derives 40% share from caller's drainTimeoutMs budget (pinned from below and above).
    const hBudget = setupShellHistoryServer();
    hBudget.setTurnRunning(true);
    await hBudget.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
      {
        sessionId: hBudget.sid,
        command: 'echo budget-close',
        output: 'out',
        exitCode: 0,
      },
    );
    let budgetSettled = false;
    const budgetOutcome = hBudget.server
      .extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: hBudget.sid,
        drainTimeoutMs: 800,
      })
      .then(
        () => {
          budgetSettled = true;
          return undefined;
        },
        (error: unknown) => {
          budgetSettled = true;
          return error;
        },
      );
    await vi.advanceTimersByTimeAsync(250);
    expect(budgetSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    expect(budgetSettled).toBe(true);
    await expect(budgetOutcome).resolves.toMatchObject({
      message:
        'Timed out waiting for session to become idle before flushing shell history',
    });
    expect(hBudget.manager['close']).not.toHaveBeenCalled();

    // Larger drainTimeoutMs (2_000 ms -> 800 ms share) stays unsettled past 400 ms.
    let budget2Settled = false;
    const budget2Outcome = hBudget.server
      .extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: hBudget.sid,
        drainTimeoutMs: 2_000,
      })
      .then(
        () => {
          budget2Settled = true;
          return undefined;
        },
        (error: unknown) => {
          budget2Settled = true;
          return error;
        },
      );
    await vi.advanceTimersByTimeAsync(700);
    expect(budget2Settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(budget2Settled).toBe(true);
    await expect(budget2Outcome).resolves.toMatchObject({
      message:
        'Timed out waiting for session to become idle before flushing shell history',
    });

    // 2. Busy close that settles asynchronously drains, flushes, and closes cleanly.
    const hBusyOk = setupShellHistoryServer();
    vi.spyOn(hBusyOk.server, 'cancel').mockImplementation(async () => {
      setTimeout(() => {
        hBusyOk.setTurnRunning(false);
        (
          hBusyOk.server as unknown as {
            onThreadEvent(id: string, event: Record<string, unknown>): void;
          }
        ).onThreadEvent(hBusyOk.sid, {
          kind: 'commandLifecycle',
          state: 'cancelled',
        });
      }, 50);
    });
    hBusyOk.setTurnRunning(true);
    await hBusyOk.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
      {
        sessionId: hBusyOk.sid,
        command: 'echo busy-close-ok',
        output: 'ok',
        exitCode: 0,
      },
    );
    const busyOkPromise = hBusyOk.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionClose,
      { sessionId: hBusyOk.sid },
    );
    await vi.advanceTimersByTimeAsync(100);
    await expect(busyOkPromise).resolves.toEqual({
      sessionId: hBusyOk.sid,
      closed: true,
    });
    expect(hBusyOk.recordedBatches).toHaveLength(1);
    expect(hBusyOk.manager['close']).toHaveBeenCalledWith(hBusyOk.sid);

    // 3. Busy close propagates persistence failure once interrupted turn settles.
    const hBusyErr = setupShellHistoryServer({
      onRecordMessages: async () => {
        throw new Error('ENOSPC_BUSY_CLOSE');
      },
    });
    vi.spyOn(hBusyErr.server, 'cancel').mockImplementation(async () => {
      hBusyErr.setTurnRunning(false);
    });
    hBusyErr.setTurnRunning(true);
    await hBusyErr.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
      {
        sessionId: hBusyErr.sid,
        command: 'echo fail-busy-close',
        output: 'out',
        exitCode: 0,
      },
    );
    await expect(
      hBusyErr.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: hBusyErr.sid,
      }),
    ).rejects.toThrow('ENOSPC_BUSY_CLOSE');
    expect(hBusyErr.manager['close']).not.toHaveBeenCalled();

    // 3. Idle close without requireFlush also propagates persistence failure.
    const hIdleErr = setupShellHistoryServer({
      onRecordMessages: async () => {
        throw new Error('ENOSPC_IDLE_CLOSE');
      },
    });
    hIdleErr.setTurnRunning(true);
    await hIdleErr.server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
      {
        sessionId: hIdleErr.sid,
        command: 'echo fail-idle-close',
        output: 'out',
        exitCode: 0,
      },
    );
    hIdleErr.setTurnRunning(false);
    await expect(
      hIdleErr.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: hIdleErr.sid,
      }),
    ).rejects.toThrow('ENOSPC_IDLE_CLOSE');
    expect(hIdleErr.manager['close']).not.toHaveBeenCalled();

    // 4. requireFlush: true flushes shell_history ahead of persistSessionCheckpoint.
    const hReq = setupShellHistoryServer();
    hReq.setTurnRunning(true);
    await hReq.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: hReq.sid,
      command: 'echo require-flush-close',
      output: 'ok',
      exitCode: 0,
    });
    hReq.setTurnRunning(false);
    await expect(
      hReq.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: hReq.sid,
        requireFlush: true,
      }),
    ).resolves.toEqual({ sessionId: hReq.sid, closed: true });
    expect(hReq.events).toEqual([
      'shellHistory.recordMessages',
      'persistSessionCheckpoint',
    ]);
  });

  it('cleans up shell_history state on sessionClosed manager event so a reloaded session flushes immediately', async () => {
    const h = setupShellHistoryServer();
    const controller = (
      h.server as unknown as {
        sessionShellHistory: {
          cleanupSession(sessionId: string): void;
          beginRewind(sessionId: string): Promise<void>;
        };
      }
    ).sessionShellHistory;
    const cleanupSpy = vi.spyOn(controller, 'cleanupSession');

    // Leave rewinding=true and a pending entry on the session before teardown.
    await controller.beginRewind(h.sid);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo orphaned',
      output: 'stale',
      exitCode: 0,
    });
    expect(h.recordedBatches).toHaveLength(0);

    h.live.delete(h.sid);
    h.emitManagerEvent({ type: 'sessionClosed', sessionId: h.sid });
    expect(cleanupSpy).toHaveBeenCalledWith(h.sid);

    // Reloading the same session id must not inherit stale rewinding state.
    h.live.add(h.sid);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo after-reload',
      output: 'fresh',
      exitCode: 0,
    });
    expect(h.recordedBatches).toHaveLength(1);
    expect(h.recordedBatches[0]).toHaveLength(1);
    expect(JSON.stringify(h.recordedBatches[0])).not.toContain('orphaned');
    expect(JSON.stringify(h.recordedBatches[0])).toContain('after-reload');
  });
});
