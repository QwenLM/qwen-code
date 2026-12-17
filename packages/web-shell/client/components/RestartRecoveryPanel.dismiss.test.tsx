// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RECOVERY_SESSION_A as SESSION_A,
  RECOVERY_SESSION_B as SESSION_B,
  createRecoveryClient,
  recoveryButtonByText,
  recoveryResult,
  renderRecoveryPanel,
  resetRecoveryClient,
  waitForRecovery,
  type RecoveryPanelClient,
} from '../test/restartRecoveryHarness';

const client = createRecoveryClient();

describe('RestartRecoveryPanel dismiss actions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetRecoveryClient(client);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(
    options: {
      client?: RecoveryPanelClient;
      available?: boolean;
      dismissSupported?: boolean;
      language?: 'en' | 'zh-CN';
    } = {},
  ) {
    const {
      client: panelClient = client,
      available = true,
      dismissSupported = true,
      language = 'en',
    } = options;
    renderRecoveryPanel(root, {
      client: panelClient,
      available,
      dismissSupported,
      language,
    });
  }

  const waitFor = waitForRecovery;

  function buttonByText(text: string): HTMLButtonElement {
    return recoveryButtonByText(container, text);
  }

  it('dismisses a row that failed to continue and clears the panel', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'error',
          code: 'continue_failed',
        },
      ],
    });
    client.dismissRestartRecoveries.mockResolvedValue({
      results: [
        { workspace: '/ws', sessionId: SESSION_A, status: 'dismissed' },
      ],
    });

    render();
    await waitFor(() => expect(container.textContent).toContain('Review'));
    act(() => buttonByText('Review').click());

    act(() => buttonByText('Continue').click());
    await waitFor(() =>
      expect(container.textContent).toContain(
        'Could not continue (continue_failed)',
      ),
    );

    act(() => buttonByText('Dismiss').click());
    await waitFor(() =>
      expect(client.dismissRestartRecoveries).toHaveBeenCalledWith({
        sessions: [{ workspace: '/ws', sessionId: SESSION_A }],
      }),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
  });

  it('chunks Dismiss all into batches of 10 and removes dismissed and already_settled rows', async () => {
    const ids = Array.from(
      { length: 12 },
      (_, idx) =>
        `${String(idx + 1).padStart(8, '0')}-0000-4000-8000-000000000000`,
    );
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult(
        ids.map((sessionId, idx) => ({
          sessionId,
          interruption: 'daemon_shutdown',
          lastActivityAt: new Date(
            Date.UTC(2026, 10, 17, 10, 0, 12 - idx),
          ).toISOString(),
        })),
      ),
    );
    client.dismissRestartRecoveries.mockImplementation(
      async ({ sessions }) => ({
        results: sessions.map(
          (
            entry: { workspace: string; sessionId: string },
            entryIdx: number,
          ) => ({
            ...entry,
            status: entryIdx === 0 ? 'already_settled' : 'dismissed',
          }),
        ),
      }),
    );

    render();
    await waitFor(() => expect(container.textContent).toContain('Review'));
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Dismiss all').click());

    await waitFor(() =>
      expect(client.dismissRestartRecoveries).toHaveBeenCalledTimes(2),
    );
    expect(
      client.dismissRestartRecoveries.mock.calls[0]?.[0].sessions,
    ).toHaveLength(10);
    expect(
      client.dismissRestartRecoveries.mock.calls[1]?.[0].sessions,
    ).toHaveLength(2);
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
  });

  it('keeps the row with a localized dismiss error on rejection and reports batch stops on transport errors', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([
        { sessionId: SESSION_A, interruption: 'in_flight' },
        { sessionId: SESSION_B, interruption: 'daemon_shutdown' },
      ]),
    );
    client.dismissRestartRecoveries
      .mockResolvedValueOnce({
        results: [
          {
            workspace: '/ws',
            sessionId: SESSION_A,
            status: 'rejected',
            code: 'session_active',
          },
        ],
      })
      .mockRejectedValueOnce(new Error('network down'));

    render();
    await waitFor(() => expect(container.textContent).toContain('Review'));
    act(() => buttonByText('Review').click());

    const dismissButtons = container.querySelectorAll(
      '[data-testid="restart-recovery-row-dismiss"]',
    );
    act(() => (dismissButtons[0] as HTMLButtonElement).click());
    await waitFor(() =>
      expect(container.textContent).toContain(
        'Could not dismiss (session_active)',
      ),
    );
    expect(container.textContent).not.toContain('Could not continue');
    const rowHide = container.querySelector(
      '[data-testid="restart-recovery-row-hide"]',
    ) as HTMLButtonElement | null;
    expect(rowHide).not.toBeNull();
    act(() => rowHide!.click());
    await waitFor(() =>
      expect(container.textContent).not.toContain(SESSION_A.slice(0, 8)),
    );
    expect(container.textContent).toContain(SESSION_B.slice(0, 8));

    act(() => buttonByText('Dismiss all').click());
    await waitFor(() =>
      expect(container.textContent).toContain(
        'No reply from the daemon. Earlier dismissals may already have been saved; refresh before retrying.',
      ),
    );
  });

  it('persists dismissal for cancellation_confirmation rows when supported and hides persistent dismiss controls on older daemons', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'confirmation_required',
          code: 'cancellation_confirmation',
        },
      ],
    });
    client.dismissRestartRecoveries.mockResolvedValue({
      results: [
        { workspace: '/ws', sessionId: SESSION_A, status: 'dismissed' },
      ],
    });

    // Older daemon: dismissSupported = false omits persistent dismiss buttons.
    render({ dismissSupported: false });
    await waitFor(() => expect(container.textContent).toContain('Review'));
    act(() => buttonByText('Review').click());
    expect(
      container.querySelector('[data-testid="restart-recovery-dismiss-all"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="restart-recovery-row-dismiss"]'),
    ).toBeNull();

    // Newer daemon: same open panel now exposes persistent Dismiss on
    // cancellation_confirmation rows instead of local Hide.
    render({ dismissSupported: true });
    await waitFor(() => expect(buttonByText('Dismiss')).toBeTruthy());
    act(() => buttonByText('Continue').click());
    await waitFor(() =>
      expect(container.textContent).toContain(
        'Open the conversation to confirm this cancellation.',
      ),
    );
    act(() => buttonByText('Dismiss').click());
    await waitFor(() =>
      expect(client.dismissRestartRecoveries).toHaveBeenCalledWith({
        sessions: [{ workspace: '/ws', sessionId: SESSION_A }],
      }),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
  });

  it('offers a row-local Hide escape when a cancellation row dismissal is rejected as active', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'confirmation_required',
          code: 'cancellation_confirmation',
        },
      ],
    });
    client.dismissRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'rejected',
          code: 'session_active',
        },
      ],
    });

    render();
    await waitFor(() => expect(container.textContent).toContain('Review'));
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue').click());
    await waitFor(() =>
      expect(container.textContent).toContain(
        'Open the conversation to confirm this cancellation.',
      ),
    );
    expect(
      container.querySelector('[data-testid="restart-recovery-row-hide"]'),
    ).toBeNull();
    act(() => buttonByText('Dismiss').click());
    await waitFor(() =>
      expect(container.textContent).toContain(
        'Could not dismiss (session_active)',
      ),
    );
    const rowHide = container.querySelector(
      '[data-testid="restart-recovery-row-hide"]',
    ) as HTMLButtonElement | null;
    expect(rowHide).not.toBeNull();
    act(() => rowHide!.click());
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
  });

  it('renders localized zh-CN dismiss controls and error messages', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    client.dismissRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'error',
          code: 'dismiss_failed',
        },
      ],
    });

    render({ language: 'zh-CN' });
    await waitFor(() => expect(container.textContent).toContain('查看'));
    act(() => buttonByText('查看').click());
    expect(buttonByText('全部忽略')).toBeTruthy();
    act(() => buttonByText('忽略').click());
    await waitFor(() =>
      expect(container.textContent).toContain('无法忽略 (dismiss_failed)'),
    );
  });

  it('clears busy state and applies the settled response if dismissSupported turns false mid-request', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([
        { sessionId: SESSION_A, interruption: 'in_flight' },
        { sessionId: SESSION_B, interruption: 'daemon_shutdown' },
      ]),
    );
    let resolveDismiss!: (value: {
      results: Array<{
        workspace: string;
        sessionId: string;
        status: 'dismissed';
      }>;
    }) => void;
    client.dismissRestartRecoveries.mockReturnValue(
      new Promise((resolve) => {
        resolveDismiss = resolve;
      }),
    );

    render({ dismissSupported: true });
    await waitFor(() => expect(container.textContent).toContain('Review'));
    act(() => buttonByText('Review').click());

    const firstDismiss = container.querySelectorAll(
      '[data-testid="restart-recovery-row-dismiss"]',
    )[0] as HTMLButtonElement;
    act(() => firstDismiss.click());
    await waitFor(() =>
      expect(buttonByText('Continue all').disabled).toBe(true),
    );

    // Capabilities refresh drops `restart_recovery_dismiss` while the request
    // is still in flight.
    render({ dismissSupported: false });
    expect(
      container.querySelector('[data-testid="restart-recovery-dismiss-all"]'),
    ).toBeNull();

    await act(async () => {
      resolveDismiss({
        results: [
          { workspace: '/ws', sessionId: SESSION_A, status: 'dismissed' },
        ],
      });
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(buttonByText('Continue all').disabled).toBe(false),
    );
    expect(container.textContent).not.toContain(SESSION_A.slice(0, 8));
    expect(container.textContent).toContain(SESSION_B.slice(0, 8));
  });

  it('stops Dismiss all after a failed batch instead of sending the next one', async () => {
    const ids = Array.from(
      { length: 12 },
      (_, idx) =>
        `${String(idx + 1).padStart(8, '0')}-0000-4000-8000-000000000000`,
    );
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult(
        ids.map((sessionId) => ({ sessionId, interruption: 'in_flight' })),
      ),
    );
    client.dismissRestartRecoveries.mockRejectedValueOnce(
      new Error('network down'),
    );

    render();
    await waitFor(() => expect(container.textContent).toContain('Review'));
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Dismiss all').click());

    await waitFor(() =>
      expect(container.textContent).toContain(
        'No reply from the daemon. Earlier dismissals may already have been saved; refresh before retrying.',
      ),
    );
    // `break` (not `continue`) must keep the second batch unsent.
    expect(client.dismissRestartRecoveries).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(ids[11].slice(0, 8));
  });

  it('drops a dismiss response that lands after the daemon became unavailable', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    let resolveDismiss!: (value: {
      results: Array<{
        workspace: string;
        sessionId: string;
        status: 'dismissed';
      }>;
    }) => void;
    client.dismissRestartRecoveries.mockReturnValue(
      new Promise((resolve) => {
        resolveDismiss = resolve;
      }),
    );

    render();
    await waitFor(() => expect(container.textContent).toContain('Review'));
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Dismiss').click());
    await waitFor(() =>
      expect(client.dismissRestartRecoveries).toHaveBeenCalledTimes(1),
    );

    // `available` IS an epoch dependency. Bounce it so the epoch advances and
    // the panel repopulates from a fresh scan, and only THEN let the stale
    // response land: without `if (!isCurrent()) return false;` it would delete
    // the freshly listed row.
    render({ available: false });
    render({ available: true });
    await waitFor(() => expect(container.textContent).toContain('Review'));
    act(() => buttonByText('Review').click());
    await waitFor(() =>
      expect(container.textContent).toContain(SESSION_A.slice(0, 8)),
    );

    await act(async () => {
      resolveDismiss({
        results: [
          { workspace: '/ws', sessionId: SESSION_A, status: 'dismissed' },
        ],
      });
      await Promise.resolve();
    });

    expect(container.textContent).toContain(SESSION_A.slice(0, 8));
  });

  it('renders the local Hide fallback (not persistent Dismiss) for cancellation rows on older daemons', async () => {
    client.getRestartRecoveries.mockResolvedValue(
      recoveryResult([{ sessionId: SESSION_A, interruption: 'in_flight' }]),
    );
    client.continueRestartRecoveries.mockResolvedValue({
      results: [
        {
          workspace: '/ws',
          sessionId: SESSION_A,
          status: 'confirmation_required',
          code: 'cancellation_confirmation',
        },
      ],
    });

    render({ dismissSupported: false });
    await waitFor(() => expect(container.textContent).toContain('Review'));
    act(() => buttonByText('Review').click());
    act(() => buttonByText('Continue').click());
    await waitFor(() =>
      expect(container.textContent).toContain(
        'Open the conversation to confirm this cancellation.',
      ),
    );

    expect(
      container.querySelector('[data-testid="restart-recovery-row-hide"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="restart-recovery-row-dismiss"]'),
    ).toBeNull();

    // The header also renders a "Hide" collapse button, so target the row's
    // own testid rather than the first button with that label.
    act(() =>
      (
        container.querySelector(
          '[data-testid="restart-recovery-row-hide"]',
        ) as HTMLButtonElement
      ).click(),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="restart-recovery-panel"]'),
      ).toBeNull(),
    );
    expect(client.dismissRestartRecoveries).not.toHaveBeenCalled();
  });
});
