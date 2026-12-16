import { describe, expect, it, vi } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';
import { hasLocallySubmittedPrompt } from './actions';
import type { ActivePrompt } from './types';

function createPendingShellSession(
  sessionId: string,
): ReturnType<typeof createMockSession> {
  const session = createMockSession(sessionId);
  session.shellCommand = vi.fn(
    (_command: string, signal?: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      }),
  );
  return session;
}

describe('user shell cancellation', () => {
  it('aborts the active shell request and resolves as an intentional abort', async () => {
    const session = createPendingShellSession('shell-session');
    let receivedSignal: AbortSignal | undefined;
    const original = session.shellCommand;
    session.shellCommand = vi.fn(
      (command: string, signal?: AbortSignal, executionId?: string) => {
        receivedSignal = signal;
        return original(command, signal, executionId);
      },
    );
    const { actions } = createActionsHarness({ session });

    const pending = actions.sendShellCommand('sleep 100');
    await vi.waitFor(() =>
      expect(session.shellCommand).toHaveBeenCalledWith(
        'sleep 100',
        expect.any(AbortSignal),
        expect.any(String),
      ),
    );
    expect(receivedSignal?.aborted).toBe(false);

    actions.cancelShellCommand?.();

    await expect(pending).resolves.toEqual({
      exitCode: null,
      output: '',
      aborted: true,
      timedOut: false,
    });
    expect(receivedSignal?.aborted).toBe(true);
  });

  it('does not cancel a different shell command than the card owns', async () => {
    const session = createPendingShellSession('mismatch-session');
    let receivedSignal: AbortSignal | undefined;
    const original = session.shellCommand;
    session.shellCommand = vi.fn(
      (command: string, signal?: AbortSignal, executionId?: string) => {
        receivedSignal = signal;
        return original(command, signal, executionId);
      },
    );
    const { actions } = createActionsHarness({ session });
    const first = actions.sendShellCommand('first');
    await vi.waitFor(() =>
      expect(session.shellCommand).toHaveBeenCalledWith(
        'first',
        expect.any(AbortSignal),
        expect.any(String),
      ),
    );

    actions.cancelShellCommand?.('other');
    await Promise.resolve();
    expect(receivedSignal?.aborted).toBe(false);

    actions.cancelShellCommand?.('first');
    await expect(first).resolves.toEqual({
      exitCode: null,
      output: '',
      aborted: true,
      timedOut: false,
    });
  });

  it('tracks concurrent shell commands separately by command identity', async () => {
    const session = createMockSession('concurrent-session');
    const signals = new Map<string, AbortSignal>();
    session.shellCommand = vi.fn(
      (command: string, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          if (signal) signals.set(command, signal);
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const { actions } = createActionsHarness({ session });

    const first = actions.sendShellCommand('first');
    const second = actions.sendShellCommand('second');
    await vi.waitFor(() => {
      expect(signals.has('first')).toBe(true);
      expect(signals.has('second')).toBe(true);
    });

    actions.cancelShellCommand?.('first');
    await expect(first).resolves.toEqual({
      exitCode: null,
      output: '',
      aborted: true,
      timedOut: false,
    });
    expect(signals.get('first')?.aborted).toBe(true);
    expect(signals.get('second')?.aborted).toBe(false);

    actions.cancelShellCommand?.('second');
    await expect(second).resolves.toEqual({
      exitCode: null,
      output: '',
      aborted: true,
      timedOut: false,
    });
    expect(signals.get('second')?.aborted).toBe(true);
  });

  it('aborts only one slot when identical commands are cancelled by command text', async () => {
    const session = createMockSession('same-text-legacy-session');
    const signals: AbortSignal[] = [];
    session.shellCommand = vi.fn(
      (_command: string, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          if (signal) signals.push(signal);
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const { actions } = createActionsHarness({ session });

    const first = actions.sendShellCommand('same');
    const second = actions.sendShellCommand('same');
    await vi.waitFor(() => expect(signals).toHaveLength(2));

    actions.cancelShellCommand?.('same');
    await expect(first).resolves.toEqual({
      exitCode: null,
      output: '',
      aborted: true,
      timedOut: false,
    });
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    actions.cancelShellCommand?.();
    await expect(second).resolves.toEqual({
      exitCode: null,
      output: '',
      aborted: true,
      timedOut: false,
    });
  });

  it('aborts the exact execution when two identical commands share text', async () => {
    const session = createMockSession('same-text-id-session');
    const signals = new Map<string, AbortSignal>();
    session.shellCommand = vi.fn(
      (_command: string, signal?: AbortSignal, executionId?: string) =>
        new Promise<never>((_resolve, reject) => {
          if (signal && executionId) signals.set(executionId, signal);
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const { actions } = createActionsHarness({ session });

    const first = actions.sendShellCommand('same');
    const second = actions.sendShellCommand('same');
    await vi.waitFor(() => expect(signals.size).toBe(2));
    const ids = session.shellCommand.mock.calls.map(
      (call) => call[2] as string,
    );
    expect(new Set(ids).size).toBe(2);

    actions.cancelShellCommand?.('same', 'not-the-execution');
    expect(signals.get(ids[0]!)?.aborted).toBe(false);
    expect(signals.get(ids[1]!)?.aborted).toBe(false);

    actions.cancelShellCommand?.('same', ids[1]);
    expect(signals.get(ids[0]!)?.aborted).toBe(false);
    expect(signals.get(ids[1]!)?.aborted).toBe(true);
    await expect(second).resolves.toEqual({
      exitCode: null,
      output: '',
      aborted: true,
      timedOut: false,
    });

    actions.cancelShellCommand?.('same', ids[0]);
    await expect(first).resolves.toEqual({
      exitCode: null,
      output: '',
      aborted: true,
      timedOut: false,
    });
  });

  it('reports locally submitted prompts for per-command shell slots and base keys', async () => {
    const session = createPendingShellSession('local-prompt-session');
    const activePrompts = new Map<string, ActivePrompt>();
    const { actions } = createActionsHarness({ session, activePrompts });
    const pending = actions.sendShellCommand('sleep 100');
    await vi.waitFor(() => expect(activePrompts.size).toBe(1));
    expect(
      [...activePrompts.keys()].every((key) => key !== 'local-prompt-session'),
    ).toBe(true);
    expect(
      hasLocallySubmittedPrompt(activePrompts, 'local-prompt-session'),
    ).toBe(true);
    expect(hasLocallySubmittedPrompt(activePrompts, 'other-session')).toBe(
      false,
    );
    const baseOnly = new Map<string, ActivePrompt>([
      ['base-session:shell', { controller: new AbortController() }],
    ]);
    expect(hasLocallySubmittedPrompt(baseOnly, 'base-session')).toBe(true);
    actions.cancelShellCommand?.();
    await expect(pending).resolves.toMatchObject({ aborted: true });
  });

  it('ignores cancellation when no shell command is running', () => {
    const session = createMockSession('idle-session');
    const { actions } = createActionsHarness({ session });
    expect(() => actions.cancelShellCommand?.()).not.toThrow();
  });
});
