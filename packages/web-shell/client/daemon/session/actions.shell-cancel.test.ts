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
    });
  });

  it('ignores cancellation when no shell command is running', () => {
    const session = createMockSession('idle-session');
    const { actions } = createActionsHarness({ session });
    expect(() => actions.cancelShellCommand?.()).not.toThrow();
  });
});
