// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { MainCiGuardSection } from './MainCiGuardSection';
import { makeCiGuardPr, makeCiGuardStatus } from './test-utils/ciGuardFixtures';
afterEach(cleanup);
describe('MainCiGuardSection', () => {
  const expectHealth = async (text: string) =>
    waitFor(() =>
      expect(screen.getByTestId('main-ci-guard-health').textContent).toBe(text),
    );
  it('renders nothing when autofix_ci_guard capability is absent and blocks non-http(s) PR links', async () => {
    const noopActions = {
      getAutofixCiStatus: vi.fn(),
      probeAutofixCi: vi.fn(),
      updateAutofixCiConfig: vi.fn(),
    };
    const { container, unmount } = render(
      <MainCiGuardSection enabledCapability={false} actions={noopActions} />,
    );
    expect(container.firstChild).toBeNull();
    unmount();
    const poisoned = makeCiGuardStatus({
      health: 'failing',
      openFixPrs: [makeCiGuardPr({ number: 99, url: 'javascript:alert(1)' })],
    });
    render(
      <MainCiGuardSection
        enabledCapability={true}
        locale="en"
        actions={{
          ...noopActions,
          getAutofixCiStatus: vi.fn().mockResolvedValue(poisoned),
        }}
      />,
    );
    await expectHealth('Failing');
    expect(screen.queryByText('Draft PR #99')).toBeNull();
  });
  it('loads workspace status, toggles enabled state, triggers probe, and exposes compact settings', async () => {
    const initial = makeCiGuardStatus({
      health: 'failing',
      openFixPrs: [makeCiGuardPr()],
    });
    const enabledStatus = makeCiGuardStatus({
      ...initial,
      config: { ...initial.config, enabled: true },
    });
    const probedStatus = makeCiGuardStatus({
      ...enabledStatus,
      health: 'healthy',
      openFixPrs: [],
    });
    const getAutofixCiStatus = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(initial);
    const updateAutofixCiConfig = vi.fn().mockResolvedValue(enabledStatus);
    const probeAutofixCi = vi.fn().mockResolvedValue({
      v: 1,
      probe: {
        action: 'healthy',
        actionable: false,
        branch: 'main',
        tipSha: 'abc',
        lastGreenSha: 'abc',
        checkedAt: '2026-12-19T06:05:00Z',
        reason: 'All watched workflows passed.',
      },
      status: probedStatus,
    });
    render(
      <MainCiGuardSection
        enabledCapability={true}
        workspaceId="ws-1"
        locale="en"
        actions={{ getAutofixCiStatus, probeAutofixCi, updateAutofixCiConfig }}
      />,
    );
    await screen.findByTestId('main-ci-guard-retry');
    expect(
      screen.getByText('Could not load branch CI guard status'),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId('main-ci-guard-retry'));
    await expectHealth('Failing');
    expect(getAutofixCiStatus).toHaveBeenCalledWith('ws-1');
    expect(screen.getByText('Draft PR #42').getAttribute('href')).toBe(
      'https://github.com/acme/demo/pull/42',
    );
    expect(
      (screen.getByTestId('main-ci-guard-probe') as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByTestId('main-ci-guard-toggle'));
    await waitFor(() =>
      expect(updateAutofixCiConfig).toHaveBeenCalledWith(
        { enabled: true },
        'ws-1',
      ),
    );
    expect(screen.queryByTestId('main-ci-guard-settings')).toBeNull();
    fireEvent.click(screen.getByTestId('main-ci-guard-expand'));
    expect(screen.getByTestId('main-ci-guard-settings')).not.toBeNull();
    fireEvent.click(screen.getByTestId('main-ci-guard-probe'));
    await expectHealth('Healthy');
    expect(probeAutofixCi).toHaveBeenCalledWith({ applyRerun: false }, 'ws-1');
  });
});
