// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { flush, overloadPauseStub, renderApp } from './test/app-fixture';
import { offlineDaemon } from './daemon/availability.test-fixtures.js';

describe('App daemon health wiring', () => {
  it('forwards daemon health summary to WebShellSidebar, wires syncSummary, and suspends outer polling only while DaemonStatusDialog is actively polling', async () => {
    overloadPauseStub.healthStatus = 'warning';
    overloadPauseStub.issueCount = 2;
    const { container } = renderApp();
    await flush();

    expect(overloadPauseStub.lastSuspended).toBe(false);
    const statusButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-daemon-status"]',
    );
    expect(statusButton).not.toBeNull();
    expect(statusButton!.getAttribute('data-daemon-health')).toBe('warning');
    expect(statusButton!.getAttribute('data-daemon-issue-count')).toBe('2');

    act(() => {
      statusButton!.click();
    });
    await flush();

    expect(overloadPauseStub.lastSuspended).toBe(true);
    const dialog = container.querySelector(
      '[data-testid="daemon-status-dialog"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('data-summary-sync-wired')).toBe('true');

    // Invoking the dialog's onSummarySync prop reaches the exact syncSummary hook callback.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="mock-dialog-sync-summary"]',
        )!
        .click();
    });
    expect(overloadPauseStub.syncSummary).toHaveBeenCalledWith({
      report: { status: 'error', issues: [] },
      error: undefined,
    });

    // Pausing dialog auto-refresh (or ErrorBoundary cleanup) resumes outer lightweight polling.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="mock-dialog-pause-poll"]',
        )!
        .click();
    });
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(false);

    // Resuming dialog auto-refresh re-suspends outer polling.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="mock-dialog-resume-poll"]',
        )!
        .click();
    });
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(true);

    // Closing DaemonStatusDialog by opening another panel resumes outer polling.
    const channelsButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-channels"]',
    );
    expect(channelsButton).not.toBeNull();
    act(() => {
      channelsButton!.click();
    });
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(false);
  });

  it('suppresses local daemon health indicator props on WebShellSidebar in managed mode', async () => {
    overloadPauseStub.healthStatus = 'warning';
    overloadPauseStub.issueCount = 2;
    const { container } = renderApp({
      managedAgentProvider: {
        storageKey: 'managed-health-gate-test',
        canCancel: true,
        listSessions: vi.fn(),
        getSession: vi.fn(),
        getTranscript: vi.fn(),
        createSession: vi.fn(),
        submitPrompt: vi.fn(),
        cancel: vi.fn(),
        queryCancelOperation: vi.fn(),
        async *subscribeEvents() {
          yield* [];
        },
      },
      language: 'en',
    });
    await flush();
    const managedBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((node) => node.textContent === 'Managed history');
    expect(managedBtn).toBeTruthy();
    act(() => {
      managedBtn!.click();
    });
    await flush();

    const statusButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-daemon-status"]',
    );
    expect(statusButton).not.toBeNull();
    expect(statusButton!.getAttribute('data-daemon-health')).toBe('');
    expect(statusButton!.getAttribute('data-daemon-issue-count')).toBe('0');
  });

  it('re-arms dialog-aware suspension after pause -> close -> reopen so reopening never doubles the poll', async () => {
    const { container } = renderApp();
    await flush();

    const openStatus = () => {
      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="open-daemon-status"]',
      );
      expect(btn).not.toBeNull();
      act(() => btn!.click());
    };

    openStatus();
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(true);

    // Pause inside the dialog: the outer lightweight poll takes over.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="mock-dialog-pause-poll"]',
        )!
        .click();
    });
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(false);

    // Leave the status pane, then reopen it. The reset effect must re-arm the
    // flag, otherwise the outer poll autoLoads beside the dialog's own fetch.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-channels"]')!
        .click();
    });
    await flush();
    openStatus();
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(true);
  });

  it('re-arms suspension after leaving the status pane while the dialog poller is still active', async () => {
    // Leaving an active (unpaused) dialog fires its unmount cleanup (`false`)
    // before the parent `useEffect` reset (`true`); reopening must still
    // suspend immediately (goes red if the parent reset uses useLayoutEffect).
    const { container } = renderApp();
    await flush();

    const openStatus = () => {
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-daemon-status"]',
          )!
          .click();
      });
    };

    openStatus();
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(true);

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-channels"]')!
        .click();
    });
    await flush();
    expect(overloadPauseStub.lastSuspended).toBe(false);

    // Every render of the reopened status pane must suspend immediately — if
    // the parent reset ran before child unmount cleanup (e.g. useLayoutEffect),
    // `statusDialogPolling` would stay false and the first render on reopen
    // would pass `suspended: false`.
    overloadPauseStub.suspendedHistory = [];
    openStatus();
    await flush();
    expect(overloadPauseStub.suspendedHistory.length).toBeGreaterThan(0);
    expect(overloadPauseStub.suspendedHistory[0]).toBe(true);
    expect(overloadPauseStub.lastSuspended).toBe(true);
  });

  it('clears sidebar daemon health props when the daemon is unavailable', async () => {
    overloadPauseStub.healthStatus = 'warning';
    overloadPauseStub.issueCount = 2;
    const { availability } = offlineDaemon();
    const { container } = renderApp({}, undefined, false, false, availability);
    await flush();

    const statusButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-daemon-status"]',
    );
    expect(statusButton).not.toBeNull();
    expect(statusButton!.getAttribute('data-daemon-health')).toBe('warning');

    await act(async () => availability.check(true));
    await flush();
    expect(statusButton!.getAttribute('data-daemon-health')).toBe('');
    expect(statusButton!.getAttribute('data-daemon-issue-count')).toBe('0');
  });
});
