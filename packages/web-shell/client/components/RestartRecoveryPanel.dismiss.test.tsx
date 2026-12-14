// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonRestartRecoveryBatchResult,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { RestartRecoveryPanel } from './RestartRecoveryPanel';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';

const client = {
  getRestartRecoveries: vi.fn(),
  continueRestartRecoveries: vi.fn(),
  dismissRestartRecoveries: vi.fn(),
};

function recoveryResult(
  items: Array<{
    sessionId: string;
    interruption: string;
    lastActivityAt?: string;
  }>,
): DaemonRestartRecoveryBatchResult {
  return {
    workspaces: [
      {
        workspace: '/ws',
        workspaceId: 'workspace-1',
        cwd: '/ws',
        v: 1,
        items: items.map((item) => ({
          sessionId: item.sessionId,
          lastActivityAt: item.lastActivityAt ?? '2026-11-17T09:12:31.000Z',
          interruption: item.interruption,
        })),
        truncated: false,
      },
    ],
  };
}

describe('RestartRecoveryPanel dismiss actions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    client.getRestartRecoveries.mockReset();
    client.continueRestartRecoveries.mockReset();
    client.dismissRestartRecoveries.mockReset();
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
      client?: Pick<
        DaemonClient,
        'getRestartRecoveries' | 'continueRestartRecoveries'
      > &
        Partial<Pick<DaemonClient, 'dismissRestartRecoveries'>>;
      dismissSupported?: boolean;
      language?: 'en' | 'zh-CN';
    } = {},
  ) {
    const {
      client: panelClient = client,
      dismissSupported = true,
      language = 'en',
    } = options;
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <RestartRecoveryPanel
            client={panelClient}
            available={true}
            supported={true}
            dismissSupported={dismissSupported}
            workspaceCwds={['/ws']}
            workspaceLabels={new Map([['/ws', 'workspace-one']])}
          />
        </I18nProvider>,
      );
    });
  }

  async function waitFor(check: () => void) {
    let lastError: unknown;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await act(async () => {
        await Promise.resolve();
      });
      try {
        check();
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  function buttonByText(text: string): HTMLButtonElement {
    const button = [...container.querySelectorAll('button')].find(
      (candidate) => candidate.textContent === text,
    );
    expect(button, `button "${text}"`).toBeTruthy();
    return button as HTMLButtonElement;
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
        `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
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
});
