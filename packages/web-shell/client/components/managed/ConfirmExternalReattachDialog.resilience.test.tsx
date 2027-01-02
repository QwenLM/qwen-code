// @vitest-environment jsdom
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedExternalReattachResult,
  ManagedSessionRecovery,
} from './managed-agent-provider';
import { ManagedExternalReattachBanner } from './ManagedExternalReattachBanner';
import {
  EXTERNAL_REATTACH_CONFIRM_TIMEOUT_MS,
  type ConfirmExternalReattachRequest,
} from './ConfirmExternalReattachDialog';

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeRecovery(
  overrides: Partial<ManagedSessionRecovery> = {},
): ManagedSessionRecovery {
  return {
    state: 'operator_required',
    reasonCode: 'recovery_blocked',
    turnId: 't1',
    nextTurnAllowed: false,
    actions: {
      recheck: false,
      cancel: false,
      continueInNewSession: true,
      confirmReattach: true,
    },
    ...overrides,
  };
}

interface InvalidatingBannerProps {
  readonly recovery?: ManagedSessionRecovery;
  readonly interactive?: boolean;
  readonly runningTurnKey?: string;
  readonly onConfirmReattach?: (
    request: ConfirmExternalReattachRequest,
  ) => Promise<ManagedExternalReattachResult>;
  readonly onRefreshRecovery: () => Promise<void>;
  readonly onFocusFallback?: () => void;
  readonly onReattachConfirmed?: () => void;
  readonly onReattachRejected?: () => void;
}

function InvalidatingBanner({
  recovery,
  interactive = true,
  runningTurnKey,
  onConfirmReattach,
  onRefreshRecovery,
  onFocusFallback,
  onReattachConfirmed,
  onReattachRejected,
}: InvalidatingBannerProps) {
  const [effective, setEffective] = useState(recovery);
  useEffect(() => {
    setEffective(recovery);
  }, [recovery]);
  return (
    <ManagedExternalReattachBanner
      sessionId="sess-1"
      recovery={effective}
      interactive={interactive}
      runningTurnKey={runningTurnKey}
      onConfirmReattach={onConfirmReattach}
      onRefreshRecovery={onRefreshRecovery}
      onReattachConfirmed={() => {
        setEffective((current) =>
          current
            ? {
                ...current,
                actions: { ...current.actions, confirmReattach: false },
              }
            : current,
        );
        onReattachConfirmed?.();
      }}
      onReattachRejected={onReattachRejected}
      onFocusFallback={onFocusFallback}
    />
  );
}

describe('ManagedExternalReattachBanner resilience', () => {
  let host: HTMLDivElement;
  let portalContainer: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    portalContainer = document.createElement('div');
    document.body.appendChild(host);
    document.body.appendChild(portalContainer);
    root = createRoot(host);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      root.unmount();
    });
    host.remove();
    portalContainer.remove();
    vi.restoreAllMocks();
  });

  async function renderBanner(props: {
    recovery?: ManagedSessionRecovery;
    interactive?: boolean;
    runningTurnKey?: string;
    onConfirmReattach?: (
      request: ConfirmExternalReattachRequest,
    ) => Promise<ManagedExternalReattachResult>;
    onRefreshRecovery?: () => Promise<void>;
    onFocusFallback?: () => void;
    onReattachConfirmed?: () => void;
    onReattachRejected?: () => void;
  }) {
    const onRefreshRecovery =
      props.onRefreshRecovery ??
      vi.fn<() => Promise<void>>().mockResolvedValue();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalContainer}>
            <InvalidatingBanner
              recovery={props.recovery}
              interactive={props.interactive}
              runningTurnKey={props.runningTurnKey}
              onConfirmReattach={props.onConfirmReattach}
              onRefreshRecovery={onRefreshRecovery}
              onFocusFallback={props.onFocusFallback}
              onReattachConfirmed={props.onReattachConfirmed}
              onReattachRejected={props.onReattachRejected}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    return { onRefreshRecovery };
  }

  it('invalidates the stale action after success and focuses the success close button', async () => {
    const onConfirmReattach = vi.fn().mockResolvedValue({
      operationId: 'op-success',
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      clearedBindingIds: ['b-1'],
      state: 'reattached',
      replayed: false,
    });
    const onRefreshRecovery = vi.fn(() => new Promise<void>(() => undefined));
    const onReattachConfirmed = vi.fn();
    const staleRecovery = makeRecovery();
    await renderBanner({
      recovery: staleRecovery,
      onConfirmReattach,
      onRefreshRecovery,
      onReattachConfirmed,
    });

    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });
    await act(async () => {
      portalContainer
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-confirm]',
        )!
        .click();
    });

    expect(onReattachConfirmed).toHaveBeenCalledTimes(1);
    expect(
      host.querySelector('[data-web-shell-external-reattach-success]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-web-shell-external-reattach-banner]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-web-shell-external-reattach-trigger]'),
    ).toBeNull();
    const successClose = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-external-reattach-success] button',
    )!;
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(successClose);
    });

    // Refresh still failing keeps the same stale recovery object; the entry stays hidden.
    await renderBanner({
      recovery: staleRecovery,
      onConfirmReattach,
      onRefreshRecovery,
    });
    expect(
      host.querySelector('[data-web-shell-external-reattach-banner]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-web-shell-external-reattach-trigger]'),
    ).toBeNull();

    // A fresh server response explicitly offering the action enables it again.
    await renderBanner({
      recovery: makeRecovery({
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: true,
          confirmReattach: true,
        },
      }),
      onConfirmReattach,
      onRefreshRecovery,
    });
    expect(
      host.querySelector('[data-web-shell-external-reattach-banner]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-web-shell-external-reattach-trigger]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-web-shell-external-reattach-success]'),
    ).toBeNull();
  });

  it('clears a success notice when a running turn starts', async () => {
    const onConfirmReattach = vi.fn().mockResolvedValue({
      operationId: 'op-success',
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      clearedBindingIds: ['b-1'],
      state: 'reattached',
      replayed: false,
    });
    const onRefreshRecovery = vi.fn(() => new Promise<void>(() => undefined));
    await renderBanner({
      recovery: makeRecovery(),
      onConfirmReattach,
      onRefreshRecovery,
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });
    await act(async () => {
      portalContainer
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-confirm]',
        )!
        .click();
    });
    expect(
      host.querySelector('[data-web-shell-external-reattach-success]'),
    ).not.toBeNull();

    await renderBanner({
      recovery: makeRecovery({
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: true,
          confirmReattach: false,
        },
      }),
      runningTurnKey: 't2',
      onConfirmReattach,
      onRefreshRecovery,
    });
    expect(
      host.querySelector('[data-web-shell-external-reattach-success]'),
    ).toBeNull();
  });

  it('clears a success notice when the session becomes inactive', async () => {
    const onConfirmReattach = vi.fn().mockResolvedValue({
      operationId: 'op-success',
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      clearedBindingIds: ['b-1'],
      state: 'reattached',
      replayed: false,
    });
    const onRefreshRecovery = vi.fn(() => new Promise<void>(() => undefined));
    await renderBanner({
      recovery: makeRecovery(),
      onConfirmReattach,
      onRefreshRecovery,
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });
    await act(async () => {
      portalContainer
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-confirm]',
        )!
        .click();
    });
    expect(
      host.querySelector('[data-web-shell-external-reattach-success]'),
    ).not.toBeNull();

    await renderBanner({
      recovery: makeRecovery({
        reasonCode: 'session_not_active',
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: true,
          confirmReattach: false,
        },
      }),
      onConfirmReattach,
      onRefreshRecovery,
    });
    expect(
      host.querySelector('[data-web-shell-external-reattach-success]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-web-shell-external-reattach-container]'),
    ).toBeNull();
  });

  it('falls back to session focus when the trigger is gone and Escape closes the dialog', async () => {
    const onConfirmReattach = vi.fn();
    const onFocusFallback = vi.fn();
    await renderBanner({
      recovery: makeRecovery(),
      onConfirmReattach,
      onFocusFallback,
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });
    await renderBanner({
      recovery: makeRecovery({
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: true,
          confirmReattach: false,
        },
      }),
      onConfirmReattach,
      onFocusFallback,
    });
    const dialog = portalContainer.querySelector<HTMLElement>(
      '[data-web-shell-external-reattach-dialog]',
    )!;
    expect(dialog).not.toBeNull();
    await act(async () => {
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).toBeNull();
    await vi.waitFor(() => {
      expect(onFocusFallback).toHaveBeenCalledTimes(1);
    });
  });

  it('falls back to session focus when the trigger is still mounted but disabled', async () => {
    const onConfirmReattach = vi.fn();
    const onFocusFallback = vi.fn();
    await renderBanner({
      recovery: makeRecovery(),
      onConfirmReattach,
      onFocusFallback,
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });
    await renderBanner({
      recovery: makeRecovery(),
      interactive: false,
      onConfirmReattach,
      onFocusFallback,
    });
    const trigger = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-external-reattach-trigger]',
    )!;
    expect(trigger.disabled).toBe(true);
    const dialog = portalContainer.querySelector<HTMLElement>(
      '[data-web-shell-external-reattach-dialog]',
    )!;
    await act(async () => {
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).toBeNull();
    await vi.waitFor(() => {
      expect(onFocusFallback).toHaveBeenCalledTimes(1);
    });
  });

  it('restores close and retry after a hung confirmation times out while preserving the idempotency key', async () => {
    vi.useFakeTimers();
    const calls: ConfirmExternalReattachRequest[] = [];
    const onConfirmReattach = vi.fn(
      (request: ConfirmExternalReattachRequest) => {
        calls.push(request);
        return new Promise<ManagedExternalReattachResult>(() => undefined);
      },
    );
    const onRefreshRecovery = vi.fn<() => Promise<void>>().mockResolvedValue();
    await renderBanner({
      recovery: makeRecovery(),
      onConfirmReattach,
      onRefreshRecovery,
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });
    const confirmBtn = () =>
      portalContainer.querySelector<HTMLButtonElement>(
        '[data-web-shell-external-reattach-confirm]',
      )!;
    await act(async () => {
      confirmBtn().click();
    });
    expect(confirmBtn().disabled).toBe(true);

    const dialog = portalContainer.querySelector<HTMLElement>(
      '[data-web-shell-external-reattach-dialog]',
    )!;
    await act(async () => {
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(EXTERNAL_REATTACH_CONFIRM_TIMEOUT_MS);
    });
    expect(calls[0]?.signal?.aborted).toBe(true);
    expect(confirmBtn().disabled).toBe(false);
    expect(confirmBtn().textContent).toContain('Retry confirmation');
    expect(
      portalContainer.querySelector('[data-web-shell-external-reattach-error]')
        ?.textContent,
    ).toContain('not acknowledged in time');

    await act(async () => {
      confirmBtn().click();
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.idempotencyKey).toBe(calls[0]?.idempotencyKey);

    await act(async () => {
      vi.advanceTimersByTime(EXTERNAL_REATTACH_CONFIRM_TIMEOUT_MS);
    });
    expect(confirmBtn().disabled).toBe(false);
    await act(async () => {
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).toBeNull();
  });

  it('reuses the timed-out idempotency key after the reason is edited back to the submitted value', async () => {
    vi.useFakeTimers();
    const calls: ConfirmExternalReattachRequest[] = [];
    const onConfirmReattach = vi.fn(
      (request: ConfirmExternalReattachRequest) => {
        calls.push(request);
        return new Promise<ManagedExternalReattachResult>(() => undefined);
      },
    );
    await renderBanner({
      recovery: makeRecovery(),
      onConfirmReattach,
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });
    const input = portalContainer.querySelector<HTMLInputElement>(
      '[data-web-shell-external-reattach-reason]',
    )!;
    const confirmBtn = () =>
      portalContainer.querySelector<HTMLButtonElement>(
        '[data-web-shell-external-reattach-confirm]',
      )!;
    await act(async () => {
      confirmBtn().click();
    });
    await act(async () => {
      vi.advanceTimersByTime(EXTERNAL_REATTACH_CONFIRM_TIMEOUT_MS);
    });
    expect(confirmBtn().disabled).toBe(false);

    await act(async () => {
      setInputValue(input, 'restart');
    });
    const changedError = portalContainer.querySelector(
      '[data-web-shell-external-reattach-error]',
    );
    expect(changedError?.textContent).not.toContain(
      'reuses the same idempotency key',
    );
    expect(changedError?.textContent).toContain('reason changed');
    expect(confirmBtn().textContent).toContain('Confirm and reattach');

    await act(async () => {
      setInputValue(input, '');
    });
    expect(
      portalContainer.querySelector('[data-web-shell-external-reattach-error]')
        ?.textContent,
    ).toContain('reuses the same idempotency key');
    expect(confirmBtn().textContent).toContain('Retry confirmation');
    await act(async () => {
      confirmBtn().click();
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.idempotencyKey).toBe(calls[0]?.idempotencyKey);
    expect('reason' in calls[1]!).toBe(false);
  });

  it('keeps the success notice hidden when the session closes before the confirmation resolves', async () => {
    let resolveConfirm!: (result: ManagedExternalReattachResult) => void;
    const onConfirmReattach = vi.fn(
      () =>
        new Promise<ManagedExternalReattachResult>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const onRefreshRecovery = vi.fn(() => new Promise<void>(() => undefined));
    await renderBanner({
      recovery: makeRecovery(),
      onConfirmReattach,
      onRefreshRecovery,
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });
    await act(async () => {
      portalContainer
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-confirm]',
        )!
        .click();
    });
    await renderBanner({
      recovery: makeRecovery({
        reasonCode: 'session_not_active',
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: true,
          confirmReattach: false,
        },
      }),
      onConfirmReattach,
      onRefreshRecovery,
    });
    await act(async () => {
      resolveConfirm({
        operationId: 'op-success',
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        clearedBindingIds: ['b-1'],
        state: 'reattached',
        replayed: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      host.querySelector('[data-web-shell-external-reattach-success]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-web-shell-external-reattach-container]'),
    ).toBeNull();
  });

  it('confirms the restart on a closing session and keeps its own success notice', async () => {
    const onConfirmReattach = vi.fn().mockResolvedValue({
      operationId: 'op-success',
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      clearedBindingIds: ['b-1'],
      state: 'reattached',
      replayed: false,
    });
    await renderBanner({
      recovery: makeRecovery({ reasonCode: 'session_not_active' }),
      onConfirmReattach,
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });
    await act(async () => {
      portalContainer
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-confirm]',
        )!
        .click();
    });
    await renderBanner({
      recovery: makeRecovery({
        reasonCode: 'session_not_active',
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: true,
          confirmReattach: false,
        },
      }),
      onConfirmReattach,
    });
    const success = host.querySelector(
      '[data-web-shell-external-reattach-success]',
    );
    expect(success?.textContent).toContain('this Session can finish closing');
    expect(success?.textContent).not.toContain('attach a new Worker');
  });

  it.each([
    ['403', new JavaManagedAgentHttpError(403, 'forbidden', 'Forbidden')],
    ['404', new JavaManagedAgentHttpError(404, 'not_found', 'Not found')],
    [
      '409 unavailable',
      new JavaManagedAgentHttpError(
        409,
        'external_owner_recovery_unavailable',
        'Unavailable',
      ),
    ],
  ])(
    'invalidates the old action after a non-retryable refusal (%s)',
    async (_label, error) => {
      const onConfirmReattach = vi.fn().mockRejectedValue(error);
      const onRefreshRecovery = vi.fn(() => new Promise<void>(() => undefined));
      const onReattachRejected = vi.fn();
      await renderBanner({
        recovery: makeRecovery(),
        onConfirmReattach,
        onRefreshRecovery,
        onReattachRejected,
      });
      await act(async () => {
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-external-reattach-trigger]',
          )!
          .click();
      });
      await act(async () => {
        portalContainer
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-external-reattach-confirm]',
          )!
          .click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onReattachRejected).toHaveBeenCalledTimes(1);
      expect(onRefreshRecovery).toHaveBeenCalledTimes(1);
    },
  );
});
