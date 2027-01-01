/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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

  const config = {
    getSessionId: () => sid,
    getSessionPersistence: () => true,
    getTranscriptStore: () => ({
      acquireExistingSessionWriter: vi.fn(async () => writer),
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

  it('flushes idle-pending shell_history before persistSessionCheckpoint on flushOnly transcript read', async () => {
    const h = setupShellHistoryServer();

    // Queue while busy, then clear busy without invoking onTurnSettled.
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
  });

  it('flushes idle-pending shell_history during prepare_shutdown', async () => {
    const h = setupShellHistoryServer({ parentCapability: 'trusted-cap' });
    await h.server.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      _meta: { 'qwen-code/private-parent-capability': 'trusted-cap' },
    });

    h.setTurnRunning(true);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo before-shutdown',
      output: 'ok',
      exitCode: 0,
    });
    expect(h.recordedBatches).toHaveLength(0);

    h.setTurnRunning(false);
    await h.server.extMethod(PREPARE_SHUTDOWN_EXT_METHOD, {});

    expect(h.recordedBatches).toHaveLength(1);
    expect(h.getMessages()).toHaveLength(2);
  });

  it('rejects prompt with session_busy if flushBeforePrompt times out waiting for kernel idle', async () => {
    vi.useFakeTimers();
    const h = setupShellHistoryServer();

    h.setTurnRunning(true);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo stuck-before-prompt',
      output: 'out',
      exitCode: 0,
    });

    const promptOutcome = h.server
      .prompt({
        sessionId: h.sid,
        prompt: [{ type: 'text', text: 'next prompt' }],
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    await vi.advanceTimersByTimeAsync(5_500);
    await expect(promptOutcome).resolves.toMatchObject({
      code: -32000,
      data: { errorKind: 'session_busy' },
    });
    expect(h.recordedBatches).toHaveLength(0);
  });

  it('rejects busy session/close instead of reporting closed:true when waitForIdle times out or write fails', async () => {
    vi.useFakeTimers();
    const h = setupShellHistoryServer();

    h.setTurnRunning(true);
    await h.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h.sid,
      command: 'echo stuck-before-close',
      output: 'out',
      exitCode: 0,
    });

    const closeOutcome = h.server
      .extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: h.sid,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await vi.advanceTimersByTimeAsync(5_500);
    await expect(closeOutcome).resolves.toMatchObject({
      message:
        'Timed out waiting for session to become idle before flushing shell history',
    });
    expect(h.manager['close']).not.toHaveBeenCalled();

    // Now test write failure propagation on the busy close branch once the turn settles.
    const h2 = setupShellHistoryServer({
      onRecordMessages: async () => {
        throw new Error('ENOSPC_BUSY_CLOSE');
      },
    });
    vi.spyOn(h2.server, 'cancel').mockImplementation(async () => {
      h2.setTurnRunning(false);
    });
    h2.setTurnRunning(true);
    await h2.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, {
      sessionId: h2.sid,
      command: 'echo fail-busy-close',
      output: 'out',
      exitCode: 0,
    });

    await expect(
      h2.server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: h2.sid,
      }),
    ).rejects.toThrow('ENOSPC_BUSY_CLOSE');
    expect(h2.manager['close']).not.toHaveBeenCalled();
  });
});
