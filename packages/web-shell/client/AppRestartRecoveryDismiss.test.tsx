// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockConnection, mockWorkspace, renderApp } from './test/app-fixture';

describe('App restart recovery dismiss capability', () => {
  beforeEach(() => {
    mockConnection.capabilities.features = ['restart_recovery'];
    mockWorkspace.capabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
        { id: 'secondary', cwd: '/work/secondary', trusted: true },
      ],
    };
    mockWorkspace.client.getRestartRecoveries.mockReset().mockResolvedValue({
      workspaces: [
        {
          workspace: '/work/secondary',
          workspaceId: 'secondary',
          cwd: '/work/secondary',
          v: 1,
          items: [
            {
              sessionId: 'recovery-session',
              lastActivityAt: '2026-11-18T00:00:00.000Z',
              interruption: 'daemon_shutdown',
            },
          ],
          truncated: false,
        },
      ],
    });
  });

  const expandRecovery = async (container: HTMLElement) => {
    await act(async () => {
      await vi.waitFor(() => {
        expect(mockWorkspace.client.getRestartRecoveries).toHaveBeenCalled();
      });
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(container.textContent).toContain(
          '1 task interrupted by a restart',
        );
      });
    });
    const review = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Review',
    ) as HTMLButtonElement;
    await act(async () => review.click());
  };

  it('offers no persistent dismiss controls when only restart_recovery is advertised', async () => {
    const { container } = renderApp({ lockedWorkspaceCwd: '/work/secondary' });
    await expandRecovery(container);
    expect(
      container.querySelector('[data-testid="restart-recovery-dismiss-all"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="restart-recovery-row-dismiss"]'),
    ).toBeNull();
  });

  it('turns the persistent dismiss controls on only for restart_recovery_dismiss', async () => {
    mockConnection.capabilities.features = [
      'restart_recovery',
      'restart_recovery_dismiss',
    ];
    const { container } = renderApp({ lockedWorkspaceCwd: '/work/secondary' });
    await expandRecovery(container);
    expect(
      container.querySelector('[data-testid="restart-recovery-dismiss-all"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="restart-recovery-row-dismiss"]'),
    ).not.toBeNull();
  });
});
