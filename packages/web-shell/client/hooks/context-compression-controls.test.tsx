// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useContextUsageControls } from './useContextUsageControls';
import type { WebShellBackendCapabilities } from '../customization';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function usage(
  totalTokens = 21_500,
  contextWindowSize = 100_000,
): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId: 'session-a',
    workspaceCwd: '/workspace',
    formattedText: '',
    usage: {
      modelName: 'test',
      totalTokens,
      contextWindowSize,
      breakdown: {
        systemPrompt: 10,
        builtinTools: 5,
        mcpTools: 0,
        memoryFiles: 0,
        skills: 0,
        messages: totalTokens - 15,
        freeSpace: contextWindowSize - totalTokens,
        autocompactBuffer: 10,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      showDetails: true,
    },
  };
}

function mount(options?: {
  connection?: Partial<DaemonConnectionState>;
  backendCapabilities?: WebShellBackendCapabilities;
  omitCancel?: boolean;
}) {
  const command = deferred<{ stopReason: 'end_turn' | 'cancelled' }>();
  const read = deferred<DaemonSessionContextUsageStatus>();
  const cancel = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const sendPrompt = vi.fn().mockReturnValue(command.promise);
  const getContextUsage = vi.fn().mockReturnValue(read.promise);
  const actions = {
    sendPrompt,
    getContextUsage,
    ...(options?.omitCancel ? {} : { cancel }),
  } as unknown as DaemonSessionActions;
  let connection: DaemonConnectionState = {
    sessionId: 'session-a',
    workspaceCwd: '/workspace',
    status: 'connected',
    tokenCount: 84_200,
    contextWindow: 100_000,
    goalState: { v: 2, goal: null, activity: 'idle' },
    commands: [
      { name: 'compress', description: '', source: 'builtin-command' },
    ],
    ...options?.connection,
  };
  let busy = false;
  let writeBlocked = false;
  const onBeforeCompress = vi.fn();
  let latest: ReturnType<typeof useContextUsageControls>;
  function Probe() {
    latest = useContextUsageControls({
      connection,
      actions,
      ownerGuard: { capture: () => ({ isCurrent: () => true }) },
      busy,
      writeBlocked,
      onBeforeCompress,
      backendCapabilities: options?.backendCapabilities,
    });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  const render = () =>
    act(() =>
      root.render(
        <StrictMode>
          <Probe />
        </StrictMode>,
      ),
    );
  render();
  return {
    command,
    read,
    cancel,
    sendPrompt,
    getContextUsage,
    get controls() {
      return latest!;
    },
    update(
      patch: Partial<DaemonConnectionState>,
      flags?: { busy?: boolean; writeBlocked?: boolean },
    ) {
      connection = { ...connection, ...patch };
      if (flags?.busy !== undefined) busy = flags.busy;
      if (flags?.writeBlocked !== undefined) writeBlocked = flags.writeBlocked;
      render();
    },
  };
}

describe('useContextUsageControls compression feedback state', () => {
  it('reports the highest-priority disabled reason in a stable order', () => {
    const h = mount();
    expect(h.controls.canCompress).toBe(true);
    expect(h.controls.disabledReason).toBeUndefined();

    h.update(
      { status: 'disconnected', loadingTranscript: true },
      { busy: true, writeBlocked: true },
    );
    expect(h.controls.disabledReason).toBe('disconnected');

    h.update({
      status: 'connected',
      loadingTranscript: true,
      catchingUp: true,
    });
    expect(h.controls.disabledReason).toBe('loading');

    h.update({ loadingTranscript: false, catchingUp: true });
    expect(h.controls.disabledReason).toBe('catching_up');

    h.update({ catchingUp: false }, { busy: true });
    expect(h.controls.disabledReason).toBe('busy');

    h.update({}, { busy: false, writeBlocked: true });
    expect(h.controls.disabledReason).toBe('write_blocked');

    h.update({ goalState: undefined }, { writeBlocked: false });
    expect(h.controls.disabledReason).toBe('goal_loading');

    h.update({ goalState: null });
    expect(h.controls.disabledReason).toBe('goal_loading');

    h.update({ commands: undefined, goalState: undefined });
    expect(h.controls.disabledReason).toBe('commands_loading');

    h.update({ commands: [], goalState: null });
    expect(h.controls.disabledReason).toBe('unsupported');

    h.update({
      commands: [
        { name: 'compress', description: '', source: 'builtin-command' },
      ],
    });
    expect(h.controls.disabledReason).toBe('goal_loading');

    h.update({
      goalState: {
        v: 2,
        activity: 'idle',
        goal: {
          goalId: 'g1',
          revision: 1,
          objective: 'ship it',
          status: 'active',
          evidenceCursor: { recordId: null },
          turnCount: 0,
          activeTimeMs: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      },
    });
    expect(h.controls.disabledReason).toBe('goal_blocked');

    h.update({ commands: [] });
    expect(h.controls.disabledReason).toBe('unsupported');

    h.update({
      goalState: { v: 2, goal: null, activity: 'idle' },
      commands: undefined,
    });
    expect(h.controls.disabledReason).toBe('commands_loading');

    h.update({ commands: [] });
    expect(h.controls.disabledReason).toBe('unsupported');

    h.update({
      commands: [{ name: 'compress', description: '', source: 'custom' }],
    });
    expect(h.controls.disabledReason).toBe('unsupported');

    h.update({
      commands: [
        { name: 'compress', description: '', source: 'builtin-command' },
      ],
    });
    expect(h.controls.disabledReason).toBeUndefined();
    expect(h.controls.canCompress).toBe(true);
  });

  it('does not crash or report a Goal reason while the session identity is absent', () => {
    const h = mount({
      connection: {
        sessionId: null as unknown as string,
        goalState: null,
        commands: undefined,
      },
    });
    expect(h.controls).toBeUndefined();
  });

  it('captures compression start time and before/after token readings', async () => {
    vi.useFakeTimers();
    const start = new Date('2026-12-14T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    const h = mount();
    let operation!: Promise<void>;
    act(() => {
      operation = h.controls.compress();
    });
    expect(h.controls.startedAt).toBe(start);
    expect(h.controls.canCancel).toBe(true);
    expect(h.controls.cancelling).toBe(false);
    expect(h.controls.disabledReason).toBeUndefined();
    expect(h.controls.compressing).toBe(true);

    h.update({}, { writeBlocked: true });
    expect(h.controls.disabledReason).toBeUndefined();
    h.update({}, { writeBlocked: false });

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    h.update({ tokenCount: 95_000, contextWindow: 120_000 });
    await act(async () => h.command.resolve({ stopReason: 'end_turn' }));
    await act(async () => {
      h.read.resolve(usage(21_500, 120_000));
      await operation;
    });
    expect(h.controls.result).toMatchObject({
      kind: 'completed',
      beforeTokens: 84_200,
      beforeContextWindow: 100_000,
      afterTokens: 21_500,
      contextWindow: 120_000,
    });
    expect(h.controls.startedAt).toBe(start);
    expect(h.controls.compressing).toBe(false);
    expect(h.controls.canCancel).toBe(false);
  });

  it('sanitizes, truncates, and preserves failure messages, falling back when empty', async () => {
    const long = `line one\n${'\u0007'}${'x'.repeat(200)}`;
    const first = mount();
    let operation!: Promise<void>;
    act(() => {
      operation = first.controls.compress();
    });
    await act(async () => {
      first.command.reject(new Error(long));
      await operation;
    });
    const message =
      first.controls.result?.kind === 'failed'
        ? first.controls.result.message
        : undefined;
    expect(message).toBeDefined();
    expect(Array.from(message!)).toHaveLength(160);
    expect(message!.endsWith('…')).toBe(true);
    expect(message).not.toContain('\n');
    expect(message).not.toContain('\u0007');
    expect(message!.startsWith('line one x')).toBe(true);

    const second = mount();
    act(() => {
      operation = second.controls.compress();
    });
    await act(async () => {
      second.command.reject(new Error(' \n\t '));
      await operation;
    });
    expect(second.controls.result).toEqual({ kind: 'failed' });
  });

  it('strips format characters from string and plain-object failure messages', async () => {
    const fromString = mount();
    let operation!: Promise<void>;
    act(() => {
      operation = fromString.controls.compress();
    });
    await act(async () => {
      fromString.command.reject('string \u202E\u200Bmessage');
      await operation;
    });
    expect(fromString.controls.result).toEqual({
      kind: 'failed',
      message: 'string message',
    });

    const fromObject = mount();
    act(() => {
      operation = fromObject.controls.compress();
    });
    await act(async () => {
      fromObject.command.reject({ message: 'object\u0007 \u2066message' });
      await operation;
    });
    expect(fromObject.controls.result).toEqual({
      kind: 'failed',
      message: 'object message',
    });
  });

  it('prefers a structured daemon error body over the transport label', async () => {
    const h = mount();
    let operation!: Promise<void>;
    act(() => {
      operation = h.controls.compress();
    });
    await act(async () => {
      h.command.reject(
        Object.assign(new Error('POST /session/:id/prompt: [object Object]'), {
          body: { error: { message: 'Compression route failed' } },
        }),
      );
      await operation;
    });
    expect(h.controls.result).toEqual({
      kind: 'failed',
      message: 'Compression route failed',
    });
  });

  it('cancels daemon compression in place and keeps cancelling until it settles', async () => {
    const cancelRequest = deferred<void>();
    const h = mount();
    h.cancel.mockReturnValueOnce(cancelRequest.promise);
    let operation!: Promise<void>;
    act(() => {
      operation = h.controls.compress();
    });
    expect(h.controls.canCancel).toBe(true);
    let cancelOperation!: Promise<void>;
    act(() => {
      cancelOperation = h.controls.cancel!();
    });
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.controls.cancelling).toBe(true);
    expect(h.controls.canCancel).toBe(true);
    act(() => void h.controls.cancel!());
    expect(h.cancel).toHaveBeenCalledOnce();
    await act(async () => {
      cancelRequest.resolve();
      await cancelOperation;
    });
    expect(h.controls.cancelling).toBe(true);
    await act(async () => {
      h.command.resolve({ stopReason: 'cancelled' });
      await operation;
    });
    expect(h.controls.result).toEqual({ kind: 'cancelled' });
    expect(h.controls.cancelling).toBe(false);
    expect(h.controls.canCancel).toBe(false);
  });

  it('releases the cancelling state when the cancel request rejects', async () => {
    const h = mount();
    h.cancel.mockRejectedValueOnce(new Error('cancel failed'));
    let operation!: Promise<void>;
    act(() => {
      operation = h.controls.compress();
    });
    await act(async () => h.controls.cancel!());
    expect(h.controls.cancelling).toBe(false);
    expect(h.controls.canCancel).toBe(true);
    await act(async () => {
      h.controls.cancel!();
    });
    expect(h.cancel).toHaveBeenCalledTimes(2);
    await act(async () => {
      h.command.resolve({ stopReason: 'cancelled' });
      await operation;
    });
  });

  it('ignores cancel requests before compression, after it settles, and from a previous session', async () => {
    const idle = mount();
    await act(async () => idle.controls.cancel!());
    expect(idle.cancel).not.toHaveBeenCalled();

    const h = mount();
    let operation!: Promise<void>;
    act(() => {
      operation = h.controls.compress();
    });
    const previousCancel = h.controls.cancel!;
    h.update({ sessionId: 'session-b' });
    await act(async () => {
      await previousCancel();
      await h.controls.cancel!();
    });
    expect(h.cancel).not.toHaveBeenCalled();
    await act(async () => {
      h.command.resolve({ stopReason: 'cancelled' });
      await operation;
    });

    const settled = mount();
    act(() => {
      operation = settled.controls.compress();
    });
    await act(async () => settled.command.resolve({ stopReason: 'cancelled' }));
    await act(async () => {
      await operation;
    });
    await act(async () => settled.controls.cancel!());
    expect(settled.cancel).not.toHaveBeenCalled();
  });

  it('keeps custom backend compression available without a command list and cancellable via cancelCompress', async () => {
    const backend = deferred<{ outcome: 'compressed' | 'noop' }>();
    const compressContext = vi.fn().mockReturnValue(backend.promise);
    const h = mount({
      backendCapabilities: { contextUsage: true, compressContext },
      connection: { commands: undefined },
    });
    expect(h.controls.canCompress).toBe(true);
    expect(h.controls.disabledReason).toBeUndefined();
    let operation!: Promise<void>;
    act(() => {
      operation = h.controls.compress();
    });
    expect(h.controls.compressing).toBe(true);
    expect(h.controls.canCancel).toBe(true);
    expect(h.controls.cancel).toBeUndefined();
    expect(h.controls.cancelCompress).toBeDefined();
    expect(h.controls.cancelling).toBe(false);
    expect(h.controls.disabledReason).toBeUndefined();
    await act(async () => {
      backend.resolve({ outcome: 'compressed' });
      await Promise.resolve();
      h.read.resolve(usage());
      await operation;
    });
  });

  it('keeps compression non-cancellable when the action surface lacks cancel', async () => {
    const h = mount({ omitCancel: true });
    let operation!: Promise<void>;
    act(() => {
      operation = h.controls.compress();
    });
    expect(h.controls.canCancel).toBe(false);
    expect(h.controls.cancel).toBeUndefined();
    await act(async () => {
      h.command.resolve({ stopReason: 'end_turn' });
      await Promise.resolve();
      h.read.resolve(usage());
      await operation;
    });
  });
});
