// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { OVERVIEW_VIEW_MODE_STORAGE_KEY } from './overview-view-mode';
import {
  cardIds,
  cleanupOverviewMonitorHarness,
  click,
  connectionState,
  container,
  flushAsync,
  makeManagedProvider,
  makeSession,
  makeStandalone,
  renderPanel,
  resetOverviewMonitorHarness,
  sessionsState,
  setInputValue,
  setStandaloneSessions,
  viewSwitchButton,
  otherState,
} from './overview-monitor-view.harness';

beforeEach(() => {
  resetOverviewMonitorHarness();
});

afterEach(() => {
  cleanupOverviewMonitorHarness();
});

describe('SessionOverviewPanel monitor cards managed and filter states', () => {
  it('disables monitor cards in Managed-only view, auto-falls back to the managed list, and restores cards when leaving it', async () => {
    sessionsState.sessions = [
      makeSession('s-local', {
        displayName: 'Local task',
        hasActivePrompt: true,
      }),
    ];
    window.localStorage.setItem(OVERVIEW_VIEW_MODE_STORAGE_KEY, 'cards');
    const provider = makeManagedProvider();
    renderPanel({ managedFleet: { provider } });
    await flushAsync();

    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    const managedTab = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-fleet-provider-filter="managed"]',
    )!;
    expect(managedTab).not.toBeNull();
    act(() => click(managedTab));
    await flushAsync();

    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-fleet-section]'),
    ).not.toBeNull();
    expect(viewSwitchButton('cards').disabled).toBe(true);
    expect(viewSwitchButton('list').disabled).toBe(true);
    expect(viewSwitchButton('list').getAttribute('data-state')).toBe('on');
    expect(viewSwitchButton('cards').getAttribute('title')).toContain(
      'Managed-only view',
    );
    expect(viewSwitchButton('cards').getAttribute('aria-label')).toContain(
      'Managed-only view',
    );
    expect(
      container.querySelector('[data-testid="overview-view-managed-hint"]')
        ?.textContent,
    ).toContain('Managed-only view');
    expect(
      container.querySelector('[data-testid="overview-view-managed-hint"]')
        ?.textContent,
    ).toContain('local sessions only');

    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();

    const localTab = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-fleet-provider-filter="local"]',
    )!;
    act(() => click(localTab));
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="overview-view-managed-hint"]'),
    ).toBeNull();
    expect(viewSwitchButton('cards').disabled).toBe(false);
  });

  it('resets Running tasks when switching to managed-only and hides its panel', async () => {
    const provider = makeManagedProvider();
    renderPanel({ managedFleet: { provider } });
    await flushAsync();
    const runningTab = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-view="runningTasks"]',
    );
    expect(runningTab).not.toBeNull();
    act(() => click(runningTab!));
    await flushAsync();
    expect(
      container.querySelector('select[aria-label="Task type"]'),
    ).not.toBeNull();
    const managedTab = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-fleet-provider-filter="managed"]',
    )!;
    act(() => click(managedTab));
    await flushAsync();
    expect(
      container.querySelector('[data-web-shell-managed-fleet-section]'),
    ).not.toBeNull();
    expect(
      container.querySelector('select[aria-label="Task type"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-overview-view="runningTasks"]'),
    ).toBeNull();
  });

  it('applies the shared workspace filter consistently to monitor cards, including standalone sessions', async () => {
    connectionState.capabilities!.workspaces = [
      ...(connectionState.capabilities!.workspaces ?? []),
      {
        cwd: '/internal/standalone',
        displayName: 'Conversations',
        primary: false,
        trusted: true,
        kind: 'live',
      },
    ];
    sessionsState.sessions = [
      makeSession('s-local', {
        displayName: 'Local alpha',
        hasActivePrompt: true,
      }),
    ];
    otherState.sessions = [
      makeSession('s-other', {
        workspaceCwd: '/ws-secondary',
        displayName: 'Other beta',
        hasActivePrompt: true,
      }),
    ];
    setStandaloneSessions([
      makeStandalone('s-solo', {
        displayName: 'Solo gamma',
        hasActivePrompt: true,
      }),
    ]);
    renderPanel();
    await flushAsync();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(3);

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Filter by workspace:"]',
    )!;
    act(() => click(trigger));
    const panel = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Filter by workspace"]',
    )!;
    expect(panel).not.toBeNull();
    const findOption = (text: string) =>
      Array.from(panel.querySelectorAll('label')).find(
        (label) => label.textContent?.trim() === text,
      )!;
    act(() =>
      click(findOption('No workspace').querySelector('[role="checkbox"]')!),
    );
    await flushAsync();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    act(() =>
      click(findOption('Secondary').querySelector('[role="checkbox"]')!),
    );
    await flushAsync();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);

    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(cardIds()).toEqual(['s-local']);
  });

  it('ignores the hidden list status filter for Managed fleet sections and local header counts in cards view', async () => {
    sessionsState.sessions = [
      makeSession('s-local', {
        displayName: 'Local task',
        hasActivePrompt: true,
      }),
      makeSession('s-local-idle', {
        displayName: 'Local idle task',
        hasActivePrompt: false,
      }),
    ];
    const provider = makeManagedProvider();
    const managedSession = {
      workspace: { workspaceId: 'ws-m1', cwdRelative: '.' },
      createdAt: 1_700_000_000_000,
      admittedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_020_000,
      lifecycleStatus: 'active',
      runtimeReady: true,
      runtimeState: 'ready',
      capabilities: {
        canSend: false,
        canCancel: true,
        actions: true,
        tasks: true,
      },
    };
    (
      provider.listSessions as unknown as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      sessions: [
        {
          ...managedSession,
          sessionId: 'ms-run',
          title: 'Running task',
          phase: 'agent_running',
        },
        {
          ...managedSession,
          sessionId: 'ms-failed',
          title: 'Failed task',
          phase: 'failed',
        },
      ],
    });
    renderPanel({ managedFleet: { provider } });
    await flushAsync();
    const managedRows = () =>
      container.querySelectorAll('[data-web-shell-managed-fleet-row]');
    const localHeaderCount = () =>
      container.querySelector(
        '[data-web-shell-fleet-section-header="local"] .tabular-nums',
      )?.textContent;
    expect(managedRows()).toHaveLength(2);
    expect(localHeaderCount()).toBe('(2)');

    act(() =>
      click(
        container.querySelector('[data-web-shell-overview-filter="running"]')!,
      ),
    );
    await flushAsync();
    expect(managedRows()).toHaveLength(1);
    expect(localHeaderCount()).toBe('(1)');

    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-overview-status-row]'),
    ).toBeNull();
    expect(managedRows()).toHaveLength(2);
    expect(localHeaderCount()).toBe('(2)');
  });

  it('shows a single load-error alert in cards view', async () => {
    sessionsState.sessions = [
      makeSession('s-err', {
        displayName: 'Error card',
        hasActivePrompt: true,
      }),
    ];
    sessionsState.error = new Error('network down');
    window.localStorage.setItem(OVERVIEW_VIEW_MODE_STORAGE_KEY, 'cards');
    renderPanel();
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    const alerts = Array.from(container.querySelectorAll('[role="alert"]'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain('network down');
  });

  it('does not show a failed-to-load alert while another workspace is still loading', async () => {
    sessionsState.sessions = [
      makeSession('s-local', {
        displayName: 'Local task',
        hasActivePrompt: true,
      }),
    ];
    otherState.loading = true;
    otherState.notReadyCwds = ['/ws-secondary'];
    renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    const alerts = Array.from(container.querySelectorAll('[role="alert"]'));
    expect(
      alerts.some((alert) =>
        alert.textContent?.includes('Failed to load sessions'),
      ),
    ).toBe(false);
  });

  it('keeps split selections and lineage parents across overview search filtering', async () => {
    sessionsState.sessions = [
      makeSession('parent', {
        displayName: 'Parent alpha',
        hasActivePrompt: true,
      }),
      makeSession('child', {
        displayName: 'Child beta',
        hasActivePrompt: true,
        parentSessionId: 'parent',
      }),
    ];
    const { onOpenSplit } = renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    const checkbox = (id: string) =>
      container.querySelector<HTMLElement>(
        `[data-session-id="${id}"] [role="checkbox"]`,
      )!;
    act(() => click(checkbox('parent')));
    act(() => click(checkbox('child')));
    expect(container.textContent).toContain('2/6');

    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search title, branch, PR or ID…"]',
    )!;
    act(() => setInputValue(search, 'Child beta'));
    await flushAsync();
    expect(container.textContent).toContain('2/6');
    expect(cardIds()).toEqual(['child']);

    act(() =>
      click(container.querySelector('[data-testid="monitor-view-lineage"]')!),
    );
    await flushAsync();
    expect(
      container.querySelector('[data-session-id="parent"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-session-id="child"]')).not.toBeNull();

    act(() => setInputValue(search, ''));
    await flushAsync();
    act(() =>
      click(
        container.querySelector('[data-testid="monitor-open-selected-split"]')!,
      ),
    );
    expect(onOpenSplit).toHaveBeenCalledWith(['parent', 'child']);
  });
});
