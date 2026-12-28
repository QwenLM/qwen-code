// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonAutofixCiStatus } from '@qwen-code/sdk/daemon';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { MainCiGuardSection } from './MainCiGuardSection';
import {
  makeCiGuardConfig,
  makeCiGuardPr,
  makeCiGuardStatus,
} from './test-utils/ciGuardFixtures';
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
  it('applies the latest queued save when a probe overlaps in-flight patches', async () => {
    const config = makeCiGuardConfig({ enabled: false });
    const initial = makeCiGuardStatus({ config, health: 'healthy' });
    const a = Promise.withResolvers<DaemonAutofixCiStatus>();
    const b = Promise.withResolvers<DaemonAutofixCiStatus>();
    const p = Promise.withResolvers<{
      v: 1;
      probe: NonNullable<DaemonAutofixCiStatus['lastProbe']>;
      status: DaemonAutofixCiStatus;
    }>();
    const update = vi
      .fn()
      .mockReturnValueOnce(a.promise)
      .mockReturnValueOnce(b.promise);
    render(
      <MainCiGuardSection
        enabledCapability
        locale="en"
        actions={{
          getAutofixCiStatus: vi.fn().mockResolvedValue(initial),
          updateAutofixCiConfig: update,
          probeAutofixCi: vi.fn().mockReturnValueOnce(p.promise),
        }}
      />,
    );
    await expectHealth('Healthy');
    fireEvent.click(screen.getByTestId('main-ci-guard-expand'));
    fireEvent.click(screen.getByTestId('main-ci-guard-toggle'));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('main-ci-guard-probe').disabled).toBe(true);
    fireEvent.click(screen.getByTestId('main-ci-guard-probe'));
    fireEvent.change(screen.getByLabelText('Mode'), {
      target: { value: 'draft_pr_and_watch' },
    });
    expect((screen.getByLabelText('Mode') as HTMLSelectElement).value).toBe(
      'draft_pr_and_watch',
    );
    a.resolve(makeCiGuardStatus({ config: { ...config, enabled: true } }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    b.resolve(
      makeCiGuardStatus({
        config: { ...config, enabled: true, mode: 'draft_pr_and_watch' },
      }),
    );
    p.resolve({
      v: 1,
      probe: {
        action: 'healthy',
        actionable: false,
        branch: 'main',
        tipSha: 'abc',
        lastGreenSha: 'abc',
        checkedAt: '2026-12-19T06:05:00Z',
        reason: 'ok',
      },
      status: initial,
    });
    await waitFor(() =>
      expect((screen.getByLabelText('Mode') as HTMLSelectElement).value).toBe(
        'draft_pr_and_watch',
      ),
    );
  });
  it('drops a stale workspace save drain instead of sending a new workspace patch', async () => {
    const config = makeCiGuardConfig({ enabled: true });
    const saved = makeCiGuardStatus({ config: { ...config, enabled: false } });
    const a = Promise.withResolvers<DaemonAutofixCiStatus>();
    const b = Promise.withResolvers<DaemonAutofixCiStatus>();
    const update = vi
      .fn()
      .mockReturnValueOnce(a.promise)
      .mockReturnValueOnce(b.promise)
      .mockResolvedValue(saved);
    const actions = {
      getAutofixCiStatus: vi.fn(async () =>
        makeCiGuardStatus({ config, health: 'healthy' }),
      ),
      updateAutofixCiConfig: update,
      probeAutofixCi: vi.fn(),
    };
    const base = { enabledCapability: true, locale: 'en' as const, actions };
    const { rerender } = render(
      <MainCiGuardSection {...base} workspaceId="ws-a" />,
    );
    await expectHealth('Healthy');
    fireEvent.click(screen.getByTestId('main-ci-guard-expand'));
    fireEvent.click(screen.getByTestId('main-ci-guard-toggle'));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    rerender(<MainCiGuardSection {...base} workspaceId="ws-b" />);
    await expectHealth('Healthy');
    fireEvent.click(screen.getByTestId('main-ci-guard-toggle'));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId('main-ci-guard-toggle'));
    a.resolve(saved);
    b.resolve(saved);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(3));
    const wsCalls = update.mock.calls.map(([, ws]) => ws);
    expect(wsCalls).toEqual(['ws-a', 'ws-b', 'ws-b']);
    expect(update.mock.calls.map(([patch]) => patch)).toEqual([
      { enabled: false },
      { enabled: false },
      { enabled: true },
    ]);
  });
});
