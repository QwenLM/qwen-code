/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createSystemMessage,
  createUserMessage,
  type Message,
} from '@qwen-code/core';
import {
  createSessionShellHistoryController,
  formatShellHistoryText,
  type SessionShellHistoryHost,
  type ShellHistoryFileReadState,
  type ShellHistoryRunner,
  type ShellHistoryWriter,
} from './session-shell-history.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(options?: {
  live?: boolean;
  busy?: boolean;
  persistenceEnabled?: boolean;
  transcriptPath?: string | undefined;
  initialMessages?: Message[];
  initialFileReadState?: Array<[string, { mtime: number }]>;
  onRecordMessages?: (
    messages: readonly Message[],
    parent: string | null | undefined,
    opts?: { immediate?: boolean },
  ) => Promise<string | null>;
}) {
  let live = options?.live ?? true;
  let busy = options?.busy ?? false;
  let persistenceEnabled = options?.persistenceEnabled ?? true;
  let transcriptPath =
    options && 'transcriptPath' in options
      ? options.transcriptPath
      : '/tmp/session-1.jsonl';
  let messages: Message[] = [...(options?.initialMessages ?? [])];
  let fileReadStateEntries: Array<[string, { mtime: number }]> = [
    ...(options?.initialFileReadState ?? []),
  ];

  const makeFileReadState = (): ShellHistoryFileReadState => ({
    dump: () => fileReadStateEntries.map(([k, v]) => [k, { ...v }] as const),
    load: (entries: unknown) => {
      fileReadStateEntries = (
        entries as Array<readonly [string, { mtime: number }]>
      ).map(([k, v]) => [k, { ...v }]);
    },
  });

  let currentFileReadState = makeFileReadState();
  const recordedBatches: Array<{
    messages: readonly Message[];
    parent: string | null | undefined;
    immediate: boolean | undefined;
  }> = [];
  let writerOpenCount = 0;
  let writerCloseCount = 0;

  const runner: ShellHistoryRunner = {
    getMessages: () => messages,
    replaceMessages: vi.fn((next: readonly Message[]) => {
      messages = [...next];
      // Simulate SessionQueryRunner.rebuildAttachmentContext wiping live cache.
      fileReadStateEntries = [];
      currentFileReadState = makeFileReadState();
    }),
    getFileReadState: () => currentFileReadState,
  };

  const acquireWriter = vi.fn(
    async (): Promise<ShellHistoryWriter | undefined> => {
      writerOpenCount += 1;
      return {
        recordMessages: async (batch, parent, opts) => {
          recordedBatches.push({
            messages: [...batch],
            parent,
            immediate: opts?.immediate,
          });
          if (options?.onRecordMessages) {
            return options.onRecordMessages(batch, parent, opts);
          }
          return batch.at(-1)?.uuid ?? parent ?? null;
        },
        close: async () => {
          writerCloseCount += 1;
        },
      };
    },
  );

  const ensureRunner = vi.fn(async () => runner);

  const host: SessionShellHistoryHost = {
    isLive: () => live,
    isBusy: () => busy,
    ensureRunner,
    isPersistenceEnabled: () => persistenceEnabled,
    getTranscriptPath: () => transcriptPath,
    acquireExistingWriter: acquireWriter,
  };

  const controller = createSessionShellHistoryController(host);

  return {
    controller,
    runner,
    host,
    ensureRunner,
    acquireWriter,
    recordedBatches,
    getMessages: () => messages,
    getFileReadStateEntries: () => fileReadStateEntries,
    getWriterCounts: () => ({ open: writerOpenCount, close: writerCloseCount }),
    setLive: (v: boolean) => {
      live = v;
    },
    setBusy: (v: boolean) => {
      busy = v;
    },
    setPersistenceEnabled: (v: boolean) => {
      persistenceEnabled = v;
    },
    setTranscriptPath: (v: string | undefined) => {
      transcriptPath = v;
    },
    setMessages: (next: Message[]) => {
      messages = [...next];
    },
  };
}

describe('createSessionShellHistoryController', () => {
  it('injects a hidden meta block-array user message and persists immediately when idle', async () => {
    const prior = createUserMessage('hi');
    const h = createHarness({ initialMessages: [prior] });

    const result = await h.controller.handle({
      sessionId: 'sess-1',
      command: 'echo hello',
      output: 'hello\n',
      exitCode: 0,
    });

    expect(result).toEqual({ sessionId: 'sess-1', injected: true });
    expect(h.getMessages()).toHaveLength(2);
    const added = h.getMessages()[1]!;
    expect(added.type).toBe('user');
    if (added.type === 'user') {
      expect(added.isMeta).toBe(true);
      expect(added.message.content).toEqual([
        {
          type: 'text',
          text: formatShellHistoryText('echo hello', 'hello\n'),
        },
      ]);
    }
    expect(h.recordedBatches).toHaveLength(1);
    expect(h.recordedBatches[0]).toMatchObject({
      parent: prior.uuid,
      immediate: true,
    });
    expect(h.recordedBatches[0]!.messages.map((m) => m.uuid)).toEqual([
      added.uuid,
    ]);
    expect(h.getWriterCounts()).toEqual({ open: 1, close: 1 });
  });

  it('validates invalid parameters and rejects with -32602', async () => {
    const h = createHarness();

    await expect(
      h.controller.handle({
        sessionId: '',
        command: 'ls',
        output: '',
        exitCode: 0,
      }),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      h.controller.handle({
        sessionId: 'sess-1',
        command: undefined as unknown as string,
        output: '',
        exitCode: 0,
      }),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      h.controller.handle({
        sessionId: 'sess-1',
        command: 'ls',
        output: 123 as unknown as string,
        exitCode: 0,
      }),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      h.controller.handle({
        sessionId: 'sess-1',
        command: 'ls',
        output: '',
        exitCode: '0' as unknown as number,
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('rejects unknown or non-live sessions with -32602', async () => {
    const h = createHarness({ live: false });

    await expect(
      h.controller.handle({
        sessionId: 'missing-session',
        command: 'pwd',
        output: '/tmp',
        exitCode: 0,
      }),
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('Session not found: missing-session'),
    });
    expect(h.ensureRunner).not.toHaveBeenCalled();
  });

  it('handles empty history with null parent and keeps content as blocks', async () => {
    const h = createHarness({ initialMessages: [] });

    await h.controller.handle({
      sessionId: 'sess-empty',
      command: 'uname -s',
      output: 'Darwin',
      exitCode: 0,
    });

    expect(h.getMessages()).toHaveLength(1);
    const added = h.getMessages()[0]!;
    expect(added.type).toBe('user');
    if (added.type === 'user') {
      expect(typeof added.message.content).not.toBe('string');
      expect(Array.isArray(added.message.content)).toBe(true);
    }
    expect(h.recordedBatches).toHaveLength(1);
    expect(h.recordedBatches[0]!.parent).toBeNull();
  });

  it('defers writes while a turn is running without polling and flushes on turn settle', async () => {
    const h = createHarness({ busy: true });

    const res = await h.controller.handle({
      sessionId: 'sess-busy',
      command: 'git status',
      output: 'clean',
      exitCode: 0,
    });
    expect(res).toEqual({ sessionId: 'sess-busy', injected: true });
    expect(h.getMessages()).toHaveLength(0);
    expect(h.recordedBatches).toHaveLength(0);

    // Still busy -> settling notification is a no-op.
    h.controller.onTurnSettled('sess-busy');
    await Promise.resolve();
    expect(h.getMessages()).toHaveLength(0);

    // Turn finishes -> flush runs via event, not timers.
    h.setBusy(false);
    h.controller.onTurnSettled('sess-busy');
    await h.controller.flushBeforePrompt('sess-busy');

    expect(h.getMessages()).toHaveLength(1);
    expect(h.recordedBatches).toHaveLength(1);
    expect(h.getWriterCounts()).toEqual({ open: 1, close: 1 });
  });

  it('flushes deferred and in-flight records before the next prompt starts', async () => {
    const recordGate = deferred<string | null>();
    const h = createHarness({
      onRecordMessages: async (batch) => {
        await recordGate.promise;
        return batch.at(-1)?.uuid ?? null;
      },
    });

    const first = h.controller.handle({
      sessionId: 'sess-race',
      command: 'echo first',
      output: 'first',
      exitCode: 0,
    });
    await Promise.resolve();
    await Promise.resolve();

    let promptProceeded = false;
    const flushPromise = h.controller.flushBeforePrompt('sess-race');
    expect(flushPromise).toBeDefined();
    const promptWait = flushPromise!.then(() => {
      promptProceeded = true;
    });
    await Promise.resolve();
    expect(promptProceeded).toBe(false);

    recordGate.resolve(null);
    await Promise.all([first, promptWait]);
    expect(promptProceeded).toBe(true);
    expect(h.getMessages()).toHaveLength(1);
    expect(h.controller.flushBeforePrompt('sess-race')).toBeUndefined();
  });

  it('preserves strict FIFO ordering for consecutive calls while idle and while busy', async () => {
    const h = createHarness({ busy: true });

    await h.controller.handle({
      sessionId: 'sess-seq',
      command: 'cmd-1',
      output: 'out-1',
      exitCode: 0,
    });
    await h.controller.handle({
      sessionId: 'sess-seq',
      command: 'cmd-2',
      output: 'out-2',
      exitCode: 0,
    });
    await h.controller.handle({
      sessionId: 'sess-seq',
      command: 'cmd-3',
      output: 'out-3',
      exitCode: null,
    });

    h.setBusy(false);
    await h.controller.flushBeforePrompt('sess-seq');

    const texts = h
      .getMessages()
      .map((m) =>
        m.type === 'user' && Array.isArray(m.message.content)
          ? (m.message.content[0] as { text: string }).text
          : '',
      );
    expect(texts).toEqual([
      formatShellHistoryText('cmd-1', 'out-1'),
      formatShellHistoryText('cmd-2', 'out-2'),
      formatShellHistoryText('cmd-3', 'out-3'),
    ]);
    expect(h.recordedBatches).toHaveLength(1);
    expect(h.recordedBatches[0]!.messages).toHaveLength(3);
  });

  it('preserves live fileReadState across replaceMessages', async () => {
    const h = createHarness({
      initialFileReadState: [['/workspace/app.ts', { mtime: 123456 }]],
    });

    await h.controller.handle({
      sessionId: 'sess-read',
      command: 'echo ok',
      output: 'ok',
      exitCode: 0,
    });

    expect(h.runner.replaceMessages).toHaveBeenCalledTimes(1);
    expect(h.getFileReadStateEntries()).toEqual([
      ['/workspace/app.ts', { mtime: 123456 }],
    ]);
  });

  it('updates memory without failing when session persistence is disabled', async () => {
    const h = createHarness({
      persistenceEnabled: false,
      transcriptPath: undefined,
    });

    const res = await h.controller.handle({
      sessionId: 'sess-nopersist',
      command: 'echo mem',
      output: 'mem',
      exitCode: 0,
    });

    expect(res).toEqual({ sessionId: 'sess-nopersist', injected: true });
    expect(h.getMessages()).toHaveLength(1);
    expect(h.acquireWriter).not.toHaveBeenCalled();
  });

  it('chains onto the latest compacted history entry', async () => {
    const boundary = createSystemMessage('compact_boundary', '');
    const summary = createUserMessage('Summary of prior turns', {
      isCompactSummary: true,
    });
    const h = createHarness({ initialMessages: [boundary, summary] });

    await h.controller.handle({
      sessionId: 'sess-compact',
      command: 'echo post-compact',
      output: 'after',
      exitCode: 0,
    });

    expect(h.getMessages()).toHaveLength(3);
    expect(h.recordedBatches[0]!.parent).toBe(summary.uuid);
  });

  it('serializes with rewind and discards stale pre-rewind pending records on rewind', async () => {
    const h = createHarness({ busy: true });

    await h.controller.handle({
      sessionId: 'sess-rewind',
      command: 'echo stale',
      output: 'stale',
      exitCode: 0,
    });

    h.setBusy(false);
    await h.controller.beginRewind('sess-rewind');
    // A call arriving during rewind stays deferred.
    await h.controller.handle({
      sessionId: 'sess-rewind',
      command: 'echo during-rewind',
      output: 'during',
      exitCode: 0,
    });
    expect(h.getMessages()).toHaveLength(0);

    h.controller.onRewound('sess-rewind');
    h.controller.endRewind('sess-rewind');
    await h.controller.flushBeforePrompt('sess-rewind');

    expect(h.getMessages()).toHaveLength(0);
    expect(h.recordedBatches).toHaveLength(0);
  });

  it('flushes before graceful close and drops late writes after cleanupSession', async () => {
    const ensureGate = deferred<ShellHistoryRunner>();
    const h = createHarness();
    h.ensureRunner.mockImplementationOnce(() => ensureGate.promise);

    const pending = h.controller.handle({
      sessionId: 'sess-close',
      command: 'echo late',
      output: 'late',
      exitCode: 0,
    });

    h.setLive(false);
    h.controller.cleanupSession('sess-close');
    ensureGate.resolve(h.runner);

    await pending;
    expect(h.getMessages()).toHaveLength(0);
    expect(h.recordedBatches).toHaveLength(0);
  });

  it('rolls back memory and restores fileReadState if transcript persistence fails', async () => {
    const prior = createUserMessage('hello');
    const h = createHarness({
      initialMessages: [prior],
      initialFileReadState: [['/workspace/a.ts', { mtime: 999 }]],
      onRecordMessages: async () => {
        throw new Error('ENOSPC');
      },
    });

    await expect(
      h.controller.handle({
        sessionId: 'sess-err',
        command: 'echo fail',
        output: 'fail',
        exitCode: 0,
      }),
    ).rejects.toThrow('ENOSPC');

    expect(h.getMessages()).toEqual([prior]);
    expect(h.getFileReadStateEntries()).toEqual([
      ['/workspace/a.ts', { mtime: 999 }],
    ]);
    expect(h.getWriterCounts()).toEqual({ open: 1, close: 1 });
  });

  it('isolates batch persistence errors so a concurrent idle caller still commits cleanly', async () => {
    const firstBatchGate = deferred<void>();
    let attempt = 0;
    const h = createHarness({
      onRecordMessages: async (batch) => {
        attempt += 1;
        if (attempt === 1) {
          await firstBatchGate.promise;
          throw new Error('EIO_FIRST_BATCH');
        }
        return batch.at(-1)?.uuid ?? null;
      },
    });

    const first = h.controller.handle({
      sessionId: 'sess-iso',
      command: 'echo first-fails',
      output: 'first',
      exitCode: 0,
    });
    // Wait until first batch is inside writer.recordMessages.
    await Promise.resolve();
    await Promise.resolve();

    const second = h.controller.handle({
      sessionId: 'sess-iso',
      command: 'echo second-succeeds',
      output: 'second',
      exitCode: 0,
    });

    firstBatchGate.resolve();
    await expect(first).rejects.toThrow('EIO_FIRST_BATCH');
    await expect(second).resolves.toEqual({
      sessionId: 'sess-iso',
      injected: true,
    });

    expect(h.getMessages()).toHaveLength(1);
    expect(JSON.stringify(h.getMessages()[0])).toContain('second-succeeds');
    expect(JSON.stringify(h.getMessages()[0])).not.toContain('first-fails');
  });

  it('flushes before prompt using isKernelBusy after the prompt registers itself', async () => {
    let promptRegistered = false;
    let kernelBusy = true;
    const h = createHarness({ busy: true });
    const controller = createSessionShellHistoryController({
      ...h.host,
      isBusy: () => promptRegistered || kernelBusy,
      isKernelBusy: () => kernelBusy,
      hasOtherActivePrompt: () => false,
    });

    await controller.handle({
      sessionId: 'sess-prompt-flush',
      command: 'echo queued',
      output: 'queued',
      exitCode: 0,
    });
    expect(h.getMessages()).toHaveLength(0);

    // Turn finishes, incoming prompt registers itself in activePrompts before flushing.
    kernelBusy = false;
    promptRegistered = true;
    const flush = controller.flushBeforePrompt('sess-prompt-flush');
    expect(flush).toBeDefined();
    await expect(flush).resolves.toBe('flushed');

    expect(h.getMessages()).toHaveLength(1);
  });

  it('waits in flushBeforePrompt while a cancelled turn unwinds and flushes as soon as it settles', async () => {
    let promptRegistered = false;
    let kernelBusy = true;
    const h = createHarness({ busy: true });
    const controller = createSessionShellHistoryController({
      ...h.host,
      isBusy: () => promptRegistered || kernelBusy,
      isKernelBusy: () => kernelBusy,
      hasOtherActivePrompt: () => false,
    });

    await controller.handle({
      sessionId: 'sess-cancel-unwind',
      command: 'echo during-cancelled-turn',
      output: 'cancelled-out',
      exitCode: 0,
    });

    // Next prompt arrives while cancelled turn is still unwinding in kernel.
    promptRegistered = true;
    let settled = false;
    const flush = controller.flushBeforePrompt('sess-cancel-unwind');
    expect(flush).toBeDefined();
    const wait = flush!.then((outcome) => {
      settled = true;
      return outcome;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(h.getMessages()).toHaveLength(0);

    // Kernel unwind finishes and fires onTurnSettled -> immediately flushes before prompt proceeds.
    kernelBusy = false;
    controller.onTurnSettled('sess-cancel-unwind');
    await expect(wait).resolves.toBe('flushed');
    expect(h.getMessages()).toHaveLength(1);
  });

  it('aborts flushBeforePrompt wait immediately when cancelled via onCancel', async () => {
    let kernelBusy = true;
    const h = createHarness({ busy: true });
    const controller = createSessionShellHistoryController({
      ...h.host,
      isBusy: () => true,
      isKernelBusy: () => kernelBusy,
      hasOtherActivePrompt: () => false,
    });

    await controller.handle({
      sessionId: 'sess-cancel-wait',
      command: 'echo queued',
      output: 'out',
      exitCode: 0,
    });

    const flush = controller.flushBeforePrompt('sess-cancel-wait');
    expect(flush).toBeDefined();
    controller.onCancel('sess-cancel-wait');
    await expect(flush).resolves.toBe('cancelled');
    expect(h.getMessages()).toHaveLength(0);
    kernelBusy = false;
  });

  it('flushes synchronously-awaited after prompt completion via flushAfterPrompt', async () => {
    const h = createHarness({ busy: true });

    await h.controller.handle({
      sessionId: 'sess-post-prompt',
      command: 'echo post-turn',
      output: 'persisted',
      exitCode: 0,
    });
    expect(h.getMessages()).toHaveLength(0);

    h.setBusy(false);
    const postFlush = h.controller.flushAfterPrompt('sess-post-prompt');
    expect(postFlush).toBeDefined();
    await postFlush;

    expect(h.getMessages()).toHaveLength(1);
    expect(h.recordedBatches).toHaveLength(1);
    expect(h.controller.flushAfterPrompt('sess-post-prompt')).toBeUndefined();
  });

  it('propagates persistence errors on flushBeforeClose when throwOnError is true', async () => {
    const h = createHarness({
      busy: true,
      onRecordMessages: async () => {
        throw new Error('ENOSPC_CLOSE');
      },
    });

    await h.controller.handle({
      sessionId: 'sess-close-err',
      command: 'echo fail-on-close',
      output: 'out',
      exitCode: 0,
    });

    h.setBusy(false);
    await expect(
      h.controller.flushBeforeClose('sess-close-err', { throwOnError: true }),
    ).rejects.toThrow('ENOSPC_CLOSE');
  });

  it('waits for an interrupted turn to settle when flushBeforeClose is called with waitForIdle', async () => {
    const h = createHarness({ busy: true });

    await h.controller.handle({
      sessionId: 'sess-close-wait',
      command: 'echo mid-turn-close',
      output: 'close-out',
      exitCode: 0,
    });
    expect(h.controller.hasPending('sess-close-wait')).toBe(true);

    let done = false;
    const flushing = h.controller
      .flushBeforeClose('sess-close-wait', { waitForIdle: true })
      .then(() => {
        done = true;
      });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(h.getMessages()).toHaveLength(0);

    h.setBusy(false);
    h.controller.onTurnSettled('sess-close-wait');
    await flushing;

    expect(done).toBe(true);
    expect(h.getMessages()).toHaveLength(1);
    expect(h.recordedBatches).toHaveLength(1);
    expect(h.controller.hasPending('sess-close-wait')).toBe(false);
  });

  it('flushes deferred entries after onTurnResult even when busy clears asynchronously', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ busy: true });

      await h.controller.handle({
        sessionId: 'sess-inline-result',
        command: 'echo after-result',
        output: 'ok',
        exitCode: 0,
      });

      h.controller.onTurnResult('sess-inline-result');
      // Still busy during initial microtask (async releaseSubmitDefer).
      await Promise.resolve();
      expect(h.getMessages()).toHaveLength(0);

      // Clears shortly after result before next timer check.
      h.setBusy(false);
      await vi.advanceTimersByTimeAsync(30);
      expect(h.getMessages()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
