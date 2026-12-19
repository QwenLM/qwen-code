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
import type { DaemonAutofixCiStatus } from '@qwen-code/sdk/daemon';
import { MainCiGuardSection } from './MainCiGuardSection';

afterEach(cleanup);

function makeStatus(
  overrides: Partial<DaemonAutofixCiStatus> = {},
): DaemonAutofixCiStatus {
  return {
    v: 1,
    available: true,
    host: 'github.com',
    owner: 'acme',
    repo: 'demo',
    branch: 'main',
    health: 'healthy',
    config: {
      enabled: false,
      branch: '',
      workflows: [],
      ignoreWorkflows: [],
      pollIntervalMinutes: 10,
      mode: 'draft_pr',
      fixStrategy: 'fix_or_revert',
      maxOpenFixPrs: 1,
      maxChangedFiles: 10,
      maxNetLines: 300,
      protectedPaths: ['.github/workflows/**'],
      autoRerunInfra: true,
      infraFailurePatterns: [],
      pushRemote: 'auto',
      closeStaleDraftOnGreen: true,
    },
    lastProbe: null,
    openFixPrs: [],
    recentAttempts: [],
    ...overrides,
  };
}

describe('MainCiGuardSection', () => {
  it('renders nothing when autofix_ci_guard capability is absent', () => {
    const { container } = render(
      <MainCiGuardSection
        enabledCapability={false}
        actions={{
          getAutofixCiStatus: vi.fn(),
          probeAutofixCi: vi.fn(),
          updateAutofixCiConfig: vi.fn(),
        }}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('loads workspace status, toggles enabled state, triggers probe, and exposes compact settings', async () => {
    const initial = makeStatus({
      health: 'failing',
      openFixPrs: [
        {
          number: 42,
          url: 'https://github.com/acme/demo/pull/42',
          headRefName: 'autofix-ci/main-deadbeef-1234567',
          sig12: 'deadbeef1234',
          runId: 101,
          baseSha: '1234567890ab',
          createdAt: '2026-12-19T06:00:00Z',
          strategy: 'fix',
        },
      ],
    });
    const enabledStatus = makeStatus({
      ...initial,
      config: { ...initial.config, enabled: true },
    });
    const probedStatus = makeStatus({
      ...enabledStatus,
      health: 'healthy',
      openFixPrs: [],
    });

    const getAutofixCiStatus = vi.fn().mockResolvedValue(initial);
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
        actions={{
          getAutofixCiStatus,
          probeAutofixCi,
          updateAutofixCiConfig,
        }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('main-ci-guard-health').textContent).toBe(
        'Failing',
      ),
    );
    expect(getAutofixCiStatus).toHaveBeenCalledWith('ws-1');
    expect(screen.getByText('Draft PR #42').getAttribute('href')).toBe(
      'https://github.com/acme/demo/pull/42',
    );

    // Toggle on.
    fireEvent.click(screen.getByTestId('main-ci-guard-toggle'));
    await waitFor(() =>
      expect(updateAutofixCiConfig).toHaveBeenCalledWith(
        { enabled: true },
        'ws-1',
      ),
    );

    // Expand compact settings panel.
    expect(screen.queryByTestId('main-ci-guard-settings')).toBeNull();
    fireEvent.click(screen.getByTestId('main-ci-guard-expand'));
    expect(screen.getByTestId('main-ci-guard-settings')).not.toBeNull();

    // Run manual probe.
    fireEvent.click(screen.getByTestId('main-ci-guard-probe'));
    await waitFor(() =>
      expect(screen.getByTestId('main-ci-guard-health').textContent).toBe(
        'Healthy',
      ),
    );
    expect(probeAutofixCi).toHaveBeenCalledWith(
      { branch: 'main', applyRerun: true },
      'ws-1',
    );
  });

  it('refuses rendering non-http(s) PR links (blocks javascript: URI)', async () => {
    const poisoned = makeStatus({
      health: 'failing',
      openFixPrs: [
        {
          number: 99,
          url: 'javascript:alert(1)',
          headRefName: 'autofix-ci/main-deadbeef-1234567',
          sig12: 'deadbeef1234',
          runId: 101,
          baseSha: '1234567890ab',
          createdAt: '2026-12-19T06:00:00Z',
          strategy: 'fix',
        },
      ],
    });
    render(
      <MainCiGuardSection
        enabledCapability={true}
        locale="en"
        actions={{
          getAutofixCiStatus: vi.fn().mockResolvedValue(poisoned),
          probeAutofixCi: vi.fn(),
          updateAutofixCiConfig: vi.fn(),
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('main-ci-guard-health').textContent).toBe(
        'Failing',
      ),
    );
    expect(screen.queryByText('Draft PR #99')).toBeNull();
  });

  it('distinguishes a load failure from an unavailable repository', async () => {
    const onError = vi.fn();
    render(
      <MainCiGuardSection
        enabledCapability={true}
        locale="en"
        onError={onError}
        actions={{
          getAutofixCiStatus: vi.fn().mockRejectedValue(new Error('boom')),
          probeAutofixCi: vi.fn(),
          updateAutofixCiConfig: vi.fn(),
        }}
      />,
    );
    await waitFor(() =>
      expect(
        screen.getByText('Could not load branch CI guard status'),
      ).toBeTruthy(),
    );
    expect(
      screen.queryByText('No GitHub repository detected in this workspace'),
    ).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      'Could not load branch CI guard status',
    );
  });

  it('resets an invalid poll interval on blur and patches a valid change', async () => {
    const status = makeStatus({
      config: {
        ...makeStatus().config,
        enabled: true,
        pollIntervalMinutes: 10,
      },
    });
    const updateAutofixCiConfig = vi.fn().mockResolvedValue({
      ...status,
      config: { ...status.config, pollIntervalMinutes: 20 },
    });
    render(
      <MainCiGuardSection
        enabledCapability={true}
        locale="en"
        workspaceId="ws-1"
        actions={{
          getAutofixCiStatus: vi.fn().mockResolvedValue(status),
          probeAutofixCi: vi.fn(),
          updateAutofixCiConfig,
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('main-ci-guard-probe')).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('main-ci-guard-expand'));
    const input = screen.getByLabelText('Interval (min)') as HTMLInputElement;

    fireEvent.change(input, { target: { value: '2' } });
    fireEvent.blur(input);
    expect(input.value).toBe('10');
    expect(updateAutofixCiConfig).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.blur(input);
    await waitFor(() =>
      expect(updateAutofixCiConfig).toHaveBeenCalledWith(
        { pollIntervalMinutes: 20 },
        'ws-1',
      ),
    );
  });

  it('uses Traditional Chinese copy for zh-TW instead of Simplified', async () => {
    render(
      <MainCiGuardSection
        enabledCapability={true}
        locale="zh-TW"
        actions={{
          getAutofixCiStatus: vi.fn().mockResolvedValue(makeStatus()),
          probeAutofixCi: vi.fn(),
          updateAutofixCiConfig: vi.fn(),
        }}
      />,
    );
    await waitFor(() => expect(screen.getByText('主幹 CI 守護')).toBeTruthy());
    expect(screen.queryByText('主干 CI 守护')).toBeNull();
  });
});
