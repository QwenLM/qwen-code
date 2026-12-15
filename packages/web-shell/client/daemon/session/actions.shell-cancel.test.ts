import { describe, expect, it, vi } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

describe('user shell cancellation', () => {
  it('aborts the active shell request and resolves as an intentional abort', async () => {
    const session = createMockSession('shell-session');
    let receivedSignal: AbortSignal | undefined;
    session.shellCommand = vi.fn(
      (_command: string, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          receivedSignal = signal;
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const { actions } = createActionsHarness({ session });

    const pending = actions.sendShellCommand('sleep 100');
    await vi.waitFor(() =>
      expect(session.shellCommand).toHaveBeenCalledWith(
        'sleep 100',
        expect.any(AbortSignal),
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
    const session = createMockSession('mismatch-session');
    let receivedSignal: AbortSignal | undefined;
    session.shellCommand = vi.fn(
      (_command: string, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          receivedSignal = signal;
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const { actions } = createActionsHarness({ session });
    const first = actions.sendShellCommand('first');
    await vi.waitFor(() =>
      expect(session.shellCommand).toHaveBeenCalledWith(
        'first',
        expect.any(AbortSignal),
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

  it('ignores cancellation when no shell command is running', () => {
    const session = createMockSession('idle-session');
    const { actions } = createActionsHarness({ session });
    expect(() => actions.cancelShellCommand?.()).not.toThrow();
  });
});
