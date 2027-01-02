// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedExternalReattachResult,
  ManagedSessionRecovery,
} from './managed-agent-provider';
import { ManagedExternalReattachBanner } from './ManagedExternalReattachBanner';
import {
  ConfirmExternalReattachDialog,
  type ConfirmExternalReattachRequest,
} from './ConfirmExternalReattachDialog';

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

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ManagedExternalReattachBanner & ConfirmExternalReattachDialog', () => {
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
    await act(async () => {
      root.unmount();
    });
    host.remove();
    portalContainer.remove();
    vi.restoreAllMocks();
  });

  async function renderBanner(props: {
    sessionId?: string;
    recovery?: ManagedSessionRecovery;
    interactive?: boolean;
    language?: WebShellLanguage;
    onConfirmReattach?: (
      request: ConfirmExternalReattachRequest,
    ) => Promise<ManagedExternalReattachResult>;
    onRefreshRecovery?: () => Promise<void>;
    onSessionEnded?: () => void;
    onFocusFallback?: () => void;
  }) {
    const onRefreshRecovery =
      props.onRefreshRecovery ??
      vi.fn<() => Promise<void>>().mockResolvedValue();
    await act(async () => {
      root.render(
        <I18nProvider language={props.language ?? 'en'}>
          <WebShellPortalRootContext.Provider value={portalContainer}>
            <ManagedExternalReattachBanner
              sessionId={props.sessionId ?? 'sess-1'}
              recovery={props.recovery}
              interactive={props.interactive ?? true}
              onConfirmReattach={props.onConfirmReattach}
              onRefreshRecovery={onRefreshRecovery}
              onSessionEnded={props.onSessionEnded}
              onFocusFallback={props.onFocusFallback}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    return { onRefreshRecovery };
  }

  it('renders nothing when confirmReattach is false, undefined, or handler is omitted', async () => {
    const confirm = vi.fn();
    await renderBanner({
      recovery: makeRecovery({
        actions: {
          recheck: true,
          cancel: false,
          continueInNewSession: true,
        },
      }),
      onConfirmReattach: confirm,
    });
    expect(host.innerHTML).toBe('');

    await renderBanner({
      recovery: makeRecovery({
        actions: {
          recheck: true,
          cancel: false,
          continueInNewSession: true,
          confirmReattach: false,
        },
      }),
      onConfirmReattach: confirm,
    });
    expect(host.innerHTML).toBe('');

    await renderBanner({
      recovery: makeRecovery(),
      onConfirmReattach: undefined,
    });
    expect(host.innerHTML).toBe('');
  });

  it('mounts the confirmation dialog in the WebShell portal root with ARIA semantics and closes on Escape', async () => {
    const onConfirmReattach = vi.fn();
    await renderBanner({
      recovery: makeRecovery(),
      onConfirmReattach,
    });

    const trigger = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-external-reattach-trigger]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain('Confirm device restart & reattach');
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).toBeNull();

    await act(async () => {
      trigger!.focus();
      trigger!.click();
    });

    const dialog = portalContainer.querySelector<HTMLElement>(
      '[data-web-shell-external-reattach-dialog]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(dialog?.getAttribute('aria-labelledby')).toBeTruthy();
    expect(dialog?.getAttribute('aria-describedby')).toBeTruthy();
    expect(dialog?.textContent).toContain(
      'other sessions on this private storage',
    );
    expect(dialog?.textContent).toContain('idle bindings');
    expect(dialog?.textContent).toContain('never silently replayed');

    await act(async () => {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, 'isComposing', { value: true });
      dialog!.dispatchEvent(event);
    });
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).not.toBeNull();

    await act(async () => {
      dialog!.dispatchEvent(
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
      expect(document.activeElement).toBe(trigger);
    });
  });

  it('validates reason length and control characters and trims blank reason before submitting', async () => {
    const onConfirmReattach = vi
      .fn<
        (
          req: ConfirmExternalReattachRequest,
        ) => Promise<ManagedExternalReattachResult>
      >()
      .mockResolvedValue({
        operationId: 'op-1',
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        clearedBindingIds: ['b-1'],
        state: 'reattached',
        replayed: false,
      });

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
    const confirmBtn = portalContainer.querySelector<HTMLButtonElement>(
      '[data-web-shell-external-reattach-confirm]',
    )!;

    await act(async () => {
      setInputValue(input, 'x'.repeat(257));
    });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(confirmBtn.disabled).toBe(true);
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-validation-error]',
      )?.textContent,
    ).toContain('256');

    await act(async () => {
      setInputValue(input, 'bad\u0007reason');
    });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(confirmBtn.disabled).toBe(true);
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-validation-error]',
      )?.textContent,
    ).toContain('control characters');

    await act(async () => {
      setInputValue(input, '   ');
    });
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      confirmBtn.click();
    });

    expect(onConfirmReattach).toHaveBeenCalledTimes(1);
    const sent = onConfirmReattach.mock.calls[0]![0];
    expect(sent.idempotencyKey).toMatch(/^managed_/);
    expect(sent.requestId).toMatch(/^managed_/);
    expect('reason' in sent).toBe(false);
  });

  it('keeps the same idempotencyKey on 503 retry and rotates it when reason changes', async () => {
    const onConfirmReattach = vi
      .fn<
        (
          req: ConfirmExternalReattachRequest,
        ) => Promise<ManagedExternalReattachResult>
      >()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          503,
          'runtime_broker_busy',
          'Scan still running',
          'req-busy-1',
        ),
      )
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          503,
          'runtime_external_unavailable',
          'Provider unreachable',
          'req-busy-2',
        ),
      )
      .mockResolvedValueOnce({
        operationId: 'op-final',
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        clearedBindingIds: ['b-1'],
        state: 'reattached',
        replayed: false,
      });

    const { onRefreshRecovery } = await renderBanner({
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
      setInputValue(input, '  laptop rebooted  ');
    });
    await act(async () => {
      confirmBtn().click();
    });

    expect(onConfirmReattach).toHaveBeenCalledTimes(1);
    const first = onConfirmReattach.mock.calls[0]![0];
    expect(first.reason).toBe('laptop rebooted');
    expect(confirmBtn().disabled).toBe(false);
    expect(confirmBtn().textContent).toContain('Retry confirmation');
    expect(
      portalContainer.querySelector('[data-web-shell-external-reattach-error]')
        ?.textContent,
    ).toContain('retry this confirmation');

    // Editing away and back to the submitted reason keeps the same idempotencyKey.
    await act(async () => {
      setInputValue(input, 'temporary edit');
    });
    await act(async () => {
      setInputValue(input, '  laptop rebooted  ');
    });
    await act(async () => {
      confirmBtn().click();
    });

    expect(onConfirmReattach).toHaveBeenCalledTimes(2);
    const second = onConfirmReattach.mock.calls[1]![0];
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.reason).toBe('laptop rebooted');

    // Modifying the reason rotates the idempotencyKey to avoid 409 idempotency_conflict.
    await act(async () => {
      setInputValue(input, 'laptop rebooted after kernel panic');
    });
    await act(async () => {
      confirmBtn().click();
    });

    expect(onConfirmReattach).toHaveBeenCalledTimes(3);
    const third = onConfirmReattach.mock.calls[2]![0];
    expect(third.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(third.reason).toBe('laptop rebooted after kernel panic');

    // Dialog closes and recovery refreshes after 200.
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).toBeNull();
    expect(onRefreshRecovery).toHaveBeenCalledTimes(1);

    // Success feedback remains visible even after confirmReattach flips to false.
    await renderBanner({
      recovery: makeRecovery({
        state: 'ready',
        reasonCode: 'ready',
        nextTurnAllowed: true,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
          confirmReattach: false,
        },
      }),
      onConfirmReattach,
      onRefreshRecovery,
    });
    const success = host.querySelector(
      '[data-web-shell-external-reattach-success]',
    );
    expect(success).not.toBeNull();
    expect(success?.getAttribute('role')).toBe('status');
    expect(success?.textContent).toContain('Device restart confirmed');
    expect(
      host.querySelector('[data-web-shell-external-reattach-banner]'),
    ).toBeNull();

    // Dismissing the success notice clears it completely.
    await act(async () => {
      success!.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(host.innerHTML).toBe('');
  });

  it('reuses the idempotency key after closing and reopening an unconfirmed confirmation', async () => {
    const onConfirmReattach = vi
      .fn<
        (
          req: ConfirmExternalReattachRequest,
        ) => Promise<ManagedExternalReattachResult>
      >()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          503,
          'runtime_broker_busy',
          'Scan still running',
          'req-busy-1',
        ),
      )
      .mockResolvedValueOnce({
        operationId: 'op-final',
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        clearedBindingIds: ['b-1'],
        state: 'reattached',
        replayed: false,
      });
    await renderBanner({ recovery: makeRecovery(), onConfirmReattach });

    const openAndConfirm = async (fillReason = true) => {
      await act(async () => {
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-external-reattach-trigger]',
          )!
          .click();
      });
      if (fillReason) {
        const input = portalContainer.querySelector<HTMLInputElement>(
          '[data-web-shell-external-reattach-reason]',
        )!;
        await act(async () => {
          setInputValue(input, 'laptop rebooted');
        });
      } else {
        expect(
          portalContainer.querySelector(
            '[data-web-shell-external-reattach-error]',
          )?.textContent,
        ).toContain('retry this confirmation');
        expect(
          portalContainer.querySelector<HTMLButtonElement>(
            '[data-web-shell-external-reattach-confirm]',
          )?.textContent,
        ).toContain('Retry confirmation');
      }
      await act(async () => {
        portalContainer
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-external-reattach-confirm]',
          )!
          .click();
      });
    };

    await openAndConfirm();
    expect(onConfirmReattach).toHaveBeenCalledTimes(1);
    const first = onConfirmReattach.mock.calls[0]![0];

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).toBeNull();

    await openAndConfirm(false);
    expect(onConfirmReattach).toHaveBeenCalledTimes(2);
    const second = onConfirmReattach.mock.calls[1]![0];
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.requestId).not.toBe(first.requestId);
  });

  it('clears an invalid request warning after the reason changes', async () => {
    const onConfirmReattach = vi
      .fn<
        (
          req: ConfirmExternalReattachRequest,
        ) => Promise<ManagedExternalReattachResult>
      >()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(400, 'invalid_request', 'Bad reason'),
      );
    await renderBanner({ recovery: makeRecovery(), onConfirmReattach });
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
    const error = () =>
      portalContainer.querySelector('[data-web-shell-external-reattach-error]');
    await act(async () => {
      setInputValue(input, 'initial reason');
    });
    await act(async () => {
      confirmBtn().click();
    });
    expect(error()?.textContent).toContain('input is invalid');
    expect(confirmBtn().disabled).toBe(true);

    await act(async () => {
      setInputValue(input, 'fixed reason');
    });
    expect(error()).toBeNull();
    expect(confirmBtn().disabled).toBe(false);
  });

  it('clears a temporary non-retryable stop when the dialog is reopened', async () => {
    const onConfirmReattach = vi
      .fn<
        (
          req: ConfirmExternalReattachRequest,
        ) => Promise<ManagedExternalReattachResult>
      >()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          409,
          'external_owner_recovery_in_progress',
          'Scan still running',
          'req-1',
        ),
      );
    await renderBanner({ recovery: makeRecovery(), onConfirmReattach });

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
    const error = () =>
      portalContainer.querySelector('[data-web-shell-external-reattach-error]');
    expect(error()).not.toBeNull();

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });

    expect(error()).toBeNull();
    expect(
      portalContainer.querySelector<HTMLButtonElement>(
        '[data-web-shell-external-reattach-confirm]',
      )?.disabled,
    ).toBe(false);
  });

  it('guards against double-click and blocks Escape while a submission is in flight', async () => {
    let resolveRequest!: (value: ManagedExternalReattachResult) => void;
    const onConfirmReattach = vi.fn(
      () =>
        new Promise<ManagedExternalReattachResult>((resolve) => {
          resolveRequest = resolve;
        }),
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

    const dialog = portalContainer.querySelector<HTMLElement>(
      '[data-web-shell-external-reattach-dialog]',
    )!;
    const confirmBtn = portalContainer.querySelector<HTMLButtonElement>(
      '[data-web-shell-external-reattach-confirm]',
    )!;

    await act(async () => {
      confirmBtn.click();
      confirmBtn.click();
    });

    expect(onConfirmReattach).toHaveBeenCalledTimes(1);
    expect(confirmBtn.disabled).toBe(true);
    expect(confirmBtn.textContent).toContain('Confirming...');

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
      resolveRequest({
        operationId: 'op-clear',
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        clearedBindingIds: [],
        state: 'already_clear',
        replayed: false,
      });
    });

    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).toBeNull();
    await renderBanner({
      recovery: makeRecovery({
        state: 'ready',
        reasonCode: 'ready',
        nextTurnAllowed: true,
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
          confirmReattach: false,
        },
      }),
      onConfirmReattach,
    });
    expect(
      host.querySelector('[data-web-shell-external-reattach-success]')
        ?.textContent,
    ).toContain('No active external binding remained');
  });

  it('reports a 409 session_not_active rejection to the session layer', async () => {
    const onSessionEnded = vi.fn();
    const onConfirmReattach = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(
          409,
          'session_not_active',
          'Session is not active',
          'req-ended-1',
        ),
      );
    const onRefreshRecovery = vi.fn<() => Promise<void>>().mockResolvedValue();
    await renderBanner({
      recovery: makeRecovery(),
      onConfirmReattach,
      onRefreshRecovery,
      onSessionEnded,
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
    expect(onSessionEnded).toHaveBeenCalledTimes(1);
    expect(onRefreshRecovery).toHaveBeenCalledTimes(1);
    expect(
      portalContainer.querySelector<HTMLButtonElement>(
        '[data-web-shell-external-reattach-confirm]',
      )?.disabled,
    ).toBe(true);
  });

  it('surfaces non-retryable 409 active execution in zh-CN, disables confirm, and refreshes recovery', async () => {
    const onConfirmReattach = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(
          409,
          'external_owner_recovery_active_execution',
          'Active execution exists',
          'req-active-1',
        ),
      );
    const { onRefreshRecovery } = await renderBanner({
      recovery: makeRecovery(),
      language: 'zh-CN',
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

    const alert = portalContainer.querySelector(
      '[data-web-shell-external-reattach-error]',
    );
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toContain('不要盲目重试');
    expect(alert?.outerHTML).not.toMatch(
      /external_owner_recovery_active_execution|req-active-1|Active execution exists/,
    );
    expect(
      portalContainer.querySelector<HTMLButtonElement>(
        '[data-web-shell-external-reattach-confirm]',
      )?.disabled,
    ).toBe(true);
    expect(onRefreshRecovery).toHaveBeenCalledTimes(1);
  });

  it('handles 403 forbidden and 409 idempotency_conflict (recovering after reason edit)', async () => {
    const onConfirmReattach = vi
      .fn<
        (
          req: ConfirmExternalReattachRequest,
        ) => Promise<ManagedExternalReattachResult>
      >()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          409,
          'idempotency_conflict',
          'Key reused with different reason',
        ),
      )
      .mockResolvedValueOnce({
        operationId: 'op-fresh',
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        clearedBindingIds: ['b-1'],
        state: 'reattached',
        replayed: false,
      });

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
      setInputValue(input, 'initial reason');
    });
    await act(async () => {
      confirmBtn().click();
    });
    expect(confirmBtn().disabled).toBe(true);
    expect(
      portalContainer.querySelector('[data-web-shell-external-reattach-error]')
        ?.textContent,
    ).toContain('confirmation key was already used');

    // Editing reason clears the conflict and mints a fresh key.
    await act(async () => {
      setInputValue(input, 'updated reason');
    });
    expect(confirmBtn().disabled).toBe(false);
    await act(async () => {
      confirmBtn().click();
    });
    expect(onConfirmReattach).toHaveBeenCalledTimes(2);
    expect(onConfirmReattach.mock.calls[1]![0].idempotencyKey).not.toBe(
      onConfirmReattach.mock.calls[0]![0].idempotencyKey,
    );

    // Verify 403 forbidden error message too.
    const forbiddenConfirm = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(
          403,
          'session_operation_forbidden',
          'Not owner',
        ),
      );
    await renderBanner({
      sessionId: 'sess-2',
      recovery: makeRecovery(),
      onConfirmReattach: forbiddenConfirm,
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-trigger]',
        )!
        .click();
    });
    await act(async () => {
      confirmBtn().click();
    });
    expect(
      portalContainer.querySelector('[data-web-shell-external-reattach-error]')
        ?.textContent,
    ).toContain('private workspace owner');
    expect(confirmBtn().disabled).toBe(true);
  });

  it('aborts in-flight submission and resets state when switching sessions or unmounting', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveLate!: (result: ManagedExternalReattachResult) => void;
    const onConfirmReattach = vi.fn((req: ConfirmExternalReattachRequest) => {
      capturedSignal = req.signal;
      return new Promise<ManagedExternalReattachResult>((resolve) => {
        resolveLate = resolve;
      });
    });
    const onRefreshRecovery = vi.fn<() => Promise<void>>().mockResolvedValue();

    await renderBanner({
      sessionId: 'sess-1',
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
    expect(capturedSignal?.aborted).toBe(false);

    // Switching sessions aborts the in-flight call and closes the dialog.
    await renderBanner({
      sessionId: 'sess-2',
      recovery: makeRecovery(),
      onConfirmReattach,
      onRefreshRecovery,
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).toBeNull();

    // Late settlement from sess-1 must not bleed into sess-2.
    await act(async () => {
      resolveLate({
        operationId: 'op-late',
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        clearedBindingIds: ['b-1'],
        state: 'reattached',
        replayed: false,
      });
    });
    expect(onRefreshRecovery).not.toHaveBeenCalled();
    expect(
      host.querySelector('[data-web-shell-external-reattach-success]'),
    ).toBeNull();
  });

  it('keeps the dialog open to display a 409 unavailable error even after recovery hides confirmReattach', async () => {
    const onConfirmReattach = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(
          409,
          'external_owner_recovery_unavailable',
          'Recovery disabled',
        ),
      );
    const onRefreshRecovery = vi.fn<() => Promise<void>>().mockResolvedValue();

    await renderBanner({
      sessionId: 'sess-1',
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
    expect(onRefreshRecovery).toHaveBeenCalledTimes(1);

    // Server refresh turns confirmReattach off; the dialog must stay open until closed.
    await renderBanner({
      sessionId: 'sess-1',
      recovery: makeRecovery({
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
      host.querySelector('[data-web-shell-external-reattach-banner]'),
    ).toBeNull();
    expect(
      portalContainer.querySelector('[data-web-shell-external-reattach-error]')
        ?.textContent,
    ).toContain('not available for this Session or Workspace');

    const closeBtn = Array.from(
      portalContainer.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Close');
    expect(closeBtn).toBeDefined();
    await act(async () => {
      closeBtn!.click();
    });
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).toBeNull();
    expect(host.innerHTML).toBe('');
  });

  it('disables confirmation when the server withdraws confirmReattach before the first submit', async () => {
    const onConfirmReattach = vi.fn();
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
      onRefreshRecovery,
    });

    expect(
      host.querySelector('[data-web-shell-external-reattach-banner]'),
    ).toBeNull();
    const confirmBtn = portalContainer.querySelector<HTMLButtonElement>(
      '[data-web-shell-external-reattach-confirm]',
    )!;
    expect(confirmBtn.disabled).toBe(true);
    await act(async () => {
      confirmBtn.click();
    });
    expect(onConfirmReattach).not.toHaveBeenCalled();
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).not.toBeNull();
  });

  it('disables retry when the server withdraws confirmReattach after a transient failure', async () => {
    const onConfirmReattach = vi
      .fn()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          503,
          'runtime_broker_busy',
          'Server busy',
          'req-busy',
        ),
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
    await act(async () => {
      portalContainer
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-confirm]',
        )!
        .click();
    });
    expect(onConfirmReattach).toHaveBeenCalledTimes(1);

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
      onRefreshRecovery,
    });
    const confirmBtn = portalContainer.querySelector<HTMLButtonElement>(
      '[data-web-shell-external-reattach-confirm]',
    )!;
    expect(confirmBtn.disabled).toBe(true);
    await act(async () => {
      confirmBtn.click();
    });
    expect(onConfirmReattach).toHaveBeenCalledTimes(1);
    expect(
      portalContainer.querySelector(
        '[data-web-shell-external-reattach-dialog]',
      ),
    ).not.toBeNull();
  });

  it('aborts and resets ConfirmExternalReattachDialog directly when sessionId changes while open', async () => {
    let signalA: AbortSignal | undefined;
    const onConfirm = vi.fn((req: ConfirmExternalReattachRequest) => {
      signalA = req.signal;
      return new Promise<ManagedExternalReattachResult>(() => undefined);
    });
    const onOpenChange = vi.fn();
    const onConfirmed = vi.fn();

    const renderDirect = async (sessionId: string) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portalContainer}>
              <ConfirmExternalReattachDialog
                open={true}
                sessionId={sessionId}
                interactive={true}
                onOpenChange={onOpenChange}
                onConfirm={onConfirm}
                onConfirmed={onConfirmed}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
    };

    await renderDirect('sess-a');
    const input = portalContainer.querySelector<HTMLInputElement>(
      '[data-web-shell-external-reattach-reason]',
    )!;
    await act(async () => {
      setInputValue(input, 'session A reboot');
    });
    await act(async () => {
      portalContainer
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-external-reattach-confirm]',
        )!
        .click();
    });
    expect(signalA?.aborted).toBe(false);

    await renderDirect('sess-b');
    expect(signalA?.aborted).toBe(true);
    expect(
      portalContainer.querySelector<HTMLInputElement>(
        '[data-web-shell-external-reattach-reason]',
      )?.value,
    ).toBe('');
    expect(
      portalContainer.querySelector<HTMLButtonElement>(
        '[data-web-shell-external-reattach-confirm]',
      )?.disabled,
    ).toBe(false);
  });
});
