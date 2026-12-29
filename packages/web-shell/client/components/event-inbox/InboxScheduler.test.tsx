// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as Sdk from '@qwen-code/sdk/daemon';
import { useState } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxScheduler } from './InboxScheduler';
import type { InboxDecisionSnapshot } from './use-inbox-decision-snapshot';
import {
  caseWakeKey,
  clearCaseWake,
  getCaseEventVersions,
  partitionSnoozedCases,
  readCaseWakeMap,
} from './inbox-case-wake';

afterEach(cleanup);
const settings: Sdk.DaemonInboxAgentSettings = {
  mode: 'off',
  workspaceIds: ['alpha'],
  instructions: 'persisted',
  session: {
    strategy: 'prefer_existing',
    allowCreate: false,
    useWorktree: true,
    archive: 'never',
    archiveDelayMinutes: 30,
  },
  limits: {
    maxConcurrentTasks: 3,
    maxTasksPerWorkspace: 2,
    maxConcurrentDecisions: 2,
    maxModelCallsPerHour: 60,
    maxNewSessionsPerDay: 10,
    maxAttemptsPerCase: 2,
  },
  knowledge: [],
  policies: [],
};
const view: Sdk.DaemonInboxAgentSettingsView = {
  revision: 1,
  workspaceIds: ['alpha', 'beta'],
  modelServiceIds: ['model1'],
  settings,
};
const decision = {
  id: 'd1',
  caseRevision: 1,
  settingsRevision: 1,
  action: 'resume_session' as const,
  reason: 'Inspect failing job',
  expectedOutcome: 'Green CI',
  targetSessionId: 's1',
};
function makeCase(
  over: Partial<Sdk.DaemonInboxCase> = {},
): Sdk.DaemonInboxCase {
  return {
    id: 'case-1',
    correlationKey: 'pr:1',
    workspaceId: 'alpha',
    eventRefs: [{ id: 'e1', version: 'v1' }],
    sessionId: 's1',
    policyIds: ['p1'],
    state: 'awaiting_user',
    title: 'PR maintenance',
    summary: 'CI failed',
    revision: 1,
    attempts: 0,
    createdAt: 1,
    updatedAt: 2,
    decision,
    ...over,
  };
}
function makeClient(
  cases: Sdk.DaemonInboxCase[],
  details: Record<string, Sdk.DaemonInboxCaseDetail>,
  over: Record<string, unknown> = {},
) {
  const getInboxAgentSettings = vi.fn().mockResolvedValue(view);
  const getInboxAgentStatus = vi.fn().mockResolvedValue({
    mode: 'off',
    queued: 0,
    running: 0,
    callsLastHour: 0,
    createdLastDay: 0,
  });
  const listInboxCases = vi.fn().mockResolvedValue({ items: cases });
  const getInboxCase = vi.fn((id: string) => {
    const detail = details[id];
    return detail
      ? Promise.resolve(detail)
      : Promise.reject(Object.assign(new Error('missing'), { status: 404 }));
  });
  const decideInboxCase = vi
    .fn()
    .mockImplementation((id: string) =>
      Promise.resolve(details[id]?.case ?? makeCase({ id })),
    );
  const previewInboxAgent = vi.fn().mockResolvedValue({ matches: [] });
  const updateInboxAgentSettings = vi.fn().mockResolvedValue(view);
  return {
    client: {
      getInboxAgentSettings,
      getInboxAgentStatus,
      listInboxCases,
      getInboxCase,
      decideInboxCase,
      previewInboxAgent,
      updateInboxAgentSettings,
      ...over,
    } as unknown as Sdk.DaemonClient,
    getInboxAgentSettings,
    getInboxAgentStatus,
    getInboxCase,
    listInboxCases,
    decideInboxCase,
    previewInboxAgent,
    updateInboxAgentSettings,
  };
}
function renderScheduler(
  client: Sdk.DaemonClient,
  events?: Sdk.DaemonInboxEvent[],
) {
  render(
    <I18nProvider language="en">
      <InboxScheduler
        client={client}
        open
        onOpen={vi.fn()}
        onEvents={vi.fn()}
        events={events}
      />
    </I18nProvider>,
  );
}
const button = (name: string) =>
  screen.getByRole('button', { name }) as HTMLButtonElement;
async function openCase(title: string) {
  fireEvent.click(
    await screen.findByRole('button', { name: new RegExp(title) }),
  );
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('InboxScheduler', () => {
  it('loads direct model settings without rendering the case list or fetching cases', async () => {
    const { client, getInboxAgentSettings, listInboxCases } = makeClient([]);
    const pending = deferred<Sdk.DaemonInboxAgentSettingsView>();
    getInboxAgentSettings.mockReturnValueOnce(pending.promise);
    const onOpen = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxScheduler client={client} open start="settings" onOpen={onOpen} />
      </I18nProvider>,
    );
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith(true));
    expect(screen.queryByTestId('event-inbox-scheduler-list')).toBeNull();
    expect(listInboxCases).not.toHaveBeenCalled();
    await act(async () => pending.resolve(view));
    expect(
      await screen.findByTestId('inbox-scheduler-settings-panel'),
    ).toBeTruthy();
    expect(screen.queryByTestId('event-inbox-scheduler-list')).toBeNull();
    expect(listInboxCases).not.toHaveBeenCalled();
  });

  it('keeps a direct settings request failure out of the case list', async () => {
    const { client, getInboxAgentSettings, listInboxCases } = makeClient([]);
    getInboxAgentSettings.mockRejectedValueOnce(
      Object.assign(new Error('missing'), { status: 404 }),
    );
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          open
          start="settings"
          onOpen={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId('event-inbox-scheduler-list')).toBeNull();
    expect(listInboxCases).not.toHaveBeenCalled();
  });

  it('keeps the saved notice when a post-save settings refresh fails', async () => {
    const { client, updateInboxAgentSettings, listInboxCases } = makeClient([]);
    const refresh = deferred<never>();
    listInboxCases.mockReturnValueOnce(refresh.promise);
    updateInboxAgentSettings.mockResolvedValueOnce({ ...view, revision: 2 });
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          open
          start="settings"
          onOpen={vi.fn()}
        />
      </I18nProvider>,
    );
    const save = await screen.findByRole('button', {
      name: 'Save settings',
      exact: true,
    });
    save.focus();
    fireEvent.click(save);
    await waitFor(() =>
      expect(updateInboxAgentSettings).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => expect(listInboxCases).toHaveBeenCalledTimes(1));
    const panel = screen.getByTestId('inbox-scheduler-settings-panel');
    await waitFor(() => expect(document.activeElement).toBe(panel));
    await act(async () => refresh.reject(new Error('offline')));
    expect(panel.querySelector('fieldset')?.disabled).toBe(false);
    expect(screen.getByText('Settings saved')).toBeTruthy();
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
  });

  it('restores focus after save and clears the saved notice without scrolling', async () => {
    const { client, updateInboxAgentSettings } = makeClient([]);
    updateInboxAgentSettings.mockResolvedValueOnce({ ...view, revision: 2 });
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          open
          start="settings"
          onOpen={vi.fn()}
        />
      </I18nProvider>,
    );
    const save = await screen.findByRole('button', {
      name: 'Save settings',
      exact: true,
    });
    save.focus();
    fireEvent.click(save);
    await screen.findByText('Settings saved');
    const panel = screen.getByTestId('inbox-scheduler-settings-panel');
    await waitFor(() => expect(document.activeElement).toBe(panel));
    panel.scrollTop = 120;
    fireEvent.change(screen.getByLabelText('Decision model'), {
      target: { value: 'model1' },
    });
    expect(screen.queryByText('Settings saved')).toBeNull();
    expect(panel.scrollTop).toBe(120);
  });

  it('keeps save confirmation and reports a failed In progress refresh with retry', async () => {
    const running = makeCase({
      id: 'running',
      state: 'running',
      title: 'Running task',
    });
    const { client, listInboxCases, updateInboxAgentSettings } = makeClient([
      running,
    ]);
    const refresh = deferred<never>();
    updateInboxAgentSettings.mockResolvedValueOnce({ ...view, revision: 2 });
    renderScheduler(client);
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    fireEvent.click(button('In progress'));
    expect(await screen.findByText('Running task')).toBeTruthy();
    fireEvent.click(button('Settings'));
    const callsBeforeSave = listInboxCases.mock.calls.length;
    listInboxCases.mockReturnValueOnce(refresh.promise);
    const save = button('Save settings');
    save.focus();
    fireEvent.click(save);
    await waitFor(() =>
      expect(listInboxCases.mock.calls.length).toBeGreaterThan(callsBeforeSave),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId('inbox-scheduler-header'),
      ),
    );
    await act(async () => refresh.reject(new Error('offline')));
    await waitFor(() => expect(button('Refresh').disabled).toBe(false));
    expect(screen.getByText('Settings saved')).toBeTruthy();
    expect(
      screen.getByText('Request failed. Refresh to check the current state.'),
    ).toBeTruthy();
    expect(
      screen
        .getByTestId('event-inbox-scheduler-list')
        .contains(screen.getByTestId('event-inbox-scheduler-list-retry')),
    ).toBe(false);
    expect(screen.queryByText('Running task')).toBeNull();
    const callsBeforeRetry = listInboxCases.mock.calls.length;
    listInboxCases.mockResolvedValueOnce({ items: [running] });
    fireEvent.click(screen.getByTestId('event-inbox-scheduler-list-retry'));
    expect(await screen.findByText('Running task')).toBeTruthy();
    expect(listInboxCases.mock.calls.length).toBe(callsBeforeRetry + 1);
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
    expect(screen.queryByTestId('event-inbox-scheduler-list-retry')).toBeNull();
    expect(updateInboxAgentSettings).toHaveBeenCalledTimes(1);
  });

  it('shows a list error when pausing from a direct settings entry fails to refresh', async () => {
    const running = makeCase({
      id: 'running',
      state: 'running',
      title: 'Running task',
    });
    const {
      client,
      getInboxAgentSettings,
      listInboxCases,
      updateInboxAgentSettings,
    } = makeClient([running]);
    getInboxAgentSettings.mockResolvedValue({
      ...view,
      settings: { ...settings, mode: 'assist' },
    });
    updateInboxAgentSettings.mockResolvedValue({ ...view, revision: 2 });
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          open
          start="settings"
          onOpen={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    fireEvent.click(button('In progress'));
    expect(await screen.findByText('Running task')).toBeTruthy();
    await waitFor(() => expect(button('Pause').disabled).toBe(false));
    const calls = listInboxCases.mock.calls.length;
    listInboxCases.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('Pause'));
    await waitFor(() =>
      expect(updateInboxAgentSettings).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(listInboxCases.mock.calls.length).toBeGreaterThan(calls),
    );
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Settings saved')).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
  });

  it('clears a list error when switching to a snapshot-backed decision view', async () => {
    const running = makeCase({
      id: 'running',
      state: 'running',
      title: 'Running task',
    });
    const { client, listInboxCases, updateInboxAgentSettings } = makeClient([
      running,
    ]);
    const snapshot = {
      cases: [],
      available: true,
      refresh: vi.fn(),
      revalidate: vi.fn(),
    };
    updateInboxAgentSettings.mockResolvedValueOnce({ ...view, revision: 2 });
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={snapshot}
          open
          onOpen={vi.fn()}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    fireEvent.click(button('In progress'));
    expect(await screen.findByText('Running task')).toBeTruthy();
    fireEvent.click(button('Settings'));
    listInboxCases.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('Save settings'));
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    fireEvent.click(button('Needs my decision'));
    await waitFor(() =>
      expect(
        screen.queryByText(
          'Request failed. Refresh to check the current state.',
        ),
      ).toBeNull(),
    );
    expect(snapshot.revalidate).toHaveBeenCalledTimes(1);
  });

  it('lets the decision snapshot own the list error across an off to assist save', async () => {
    const awaiting = makeCase({ id: 'awaiting', title: 'Awaiting case' });
    const {
      client,
      getInboxAgentSettings,
      listInboxCases,
      updateInboxAgentSettings,
    } = makeClient([]);
    getInboxAgentSettings.mockResolvedValue({
      ...view,
      settings: { ...settings, mode: 'off' },
    });
    updateInboxAgentSettings.mockResolvedValueOnce({
      ...view,
      revision: 2,
      settings: { ...settings, mode: 'assist' },
    });
    const refresh = vi.fn();
    const revalidate = vi.fn();
    const onOpen = vi.fn();
    const onEvents = vi.fn();
    const snapshot = (
      over: Partial<InboxDecisionSnapshot> = {},
    ): InboxDecisionSnapshot => ({
      cases: [],
      available: false,
      reason: 'off',
      refresh,
      revalidate,
      ...over,
    });
    const renderSchedulerWith = (decisions: InboxDecisionSnapshot) => (
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={decisions}
          open
          onOpen={onOpen}
          onEvents={onEvents}
        />
      </I18nProvider>
    );
    const { rerender } = render(renderSchedulerWith(snapshot()));
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    fireEvent.change(await screen.findByLabelText('Mode'), {
      target: { value: 'assist' },
    });
    fireEvent.change(screen.getByLabelText('Decision model'), {
      target: { value: 'model1' },
    });
    listInboxCases.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('Save settings'));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    rerender(renderSchedulerWith(snapshot({ reason: 'failed' })));
    expect(await screen.findByText("Couldn't load decisions.")).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-retry')).toBeTruthy();
    expect(
      screen
        .getByTestId('event-inbox-scheduler-list')
        .contains(screen.getByTestId('event-inbox-scheduler-retry')),
    ).toBe(false);
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
    expect(screen.queryByTestId('event-inbox-scheduler-list-retry')).toBeNull();
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
    fireEvent.click(screen.getByTestId('event-inbox-scheduler-retry'));
    expect(revalidate).toHaveBeenCalledTimes(1);
    rerender(renderSchedulerWith(snapshot({ reason: 'off' })));
    expect(await screen.findByText('Decisions are unavailable.')).toBeTruthy();
    await waitFor(() => {
      expect(
        screen.queryByTestId('event-inbox-scheduler-list-retry'),
      ).toBeNull();
      expect(
        screen.queryByText(
          'Request failed. Refresh to check the current state.',
        ),
      ).toBeNull();
    });
    rerender(
      renderSchedulerWith(
        snapshot({ cases: [awaiting], available: true, reason: undefined }),
      ),
    );
    expect(
      await screen.findByRole('button', { name: /Awaiting case/ }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
  });

  it('keeps an independent status failure retry while the decision snapshot is available', async () => {
    const awaiting = makeCase({ id: 'awaiting', title: 'Awaiting case' });
    const { client, getInboxAgentStatus, updateInboxAgentSettings } =
      makeClient([awaiting]);
    updateInboxAgentSettings.mockResolvedValueOnce({
      ...view,
      revision: 2,
      settings: { ...settings, mode: 'assist' },
    });
    const snapshot = {
      cases: [awaiting],
      available: true,
      refresh: vi.fn(),
      revalidate: vi.fn(),
    };
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={snapshot}
          open
          onOpen={vi.fn()}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() =>
      expect(button('Needs my decision').disabled).toBe(false),
    );
    fireEvent.click(button('Settings'));
    getInboxAgentStatus.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('Save settings'));
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
    expect(screen.queryByTestId('event-inbox-scheduler-retry')).toBeNull();
  });

  it('keeps one snapshot retry when status and snapshot refresh both fail and recovers on retry', async () => {
    const awaiting = makeCase({ id: 'awaiting', title: 'Awaiting case' });
    const { client, getInboxAgentStatus, updateInboxAgentSettings } =
      makeClient([]);
    updateInboxAgentSettings.mockResolvedValueOnce({
      ...view,
      revision: 2,
      settings: { ...settings, mode: 'assist' },
    });
    const refresh = vi.fn();
    const revalidate = vi.fn();
    const onOpen = vi.fn();
    const onEvents = vi.fn();
    const snapshot = (
      over: Partial<InboxDecisionSnapshot> = {},
    ): InboxDecisionSnapshot => ({
      cases: [],
      available: true,
      refresh,
      revalidate,
      ...over,
    });
    const renderSchedulerWith = (decisions: InboxDecisionSnapshot) => (
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={decisions}
          open
          onOpen={onOpen}
          onEvents={onEvents}
        />
      </I18nProvider>
    );
    const { rerender } = render(renderSchedulerWith(snapshot()));
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    getInboxAgentStatus.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('Save settings'));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    rerender(renderSchedulerWith(snapshot({ reason: 'failed' })));
    expect(await screen.findByText("Couldn't load decisions.")).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-retry')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
    expect(screen.queryByTestId('event-inbox-scheduler-list-retry')).toBeNull();
    expect(screen.getByText('Settings saved')).toBeTruthy();
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
    const statusCalls = getInboxAgentStatus.mock.calls.length;
    fireEvent.click(screen.getByTestId('event-inbox-scheduler-retry'));
    await waitFor(() =>
      expect(getInboxAgentStatus).toHaveBeenCalledTimes(statusCalls + 1),
    );
    await waitFor(() => expect(revalidate).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('inbox-scheduler-status').textContent).toContain(
      'Queued 0',
    );
    rerender(renderSchedulerWith(snapshot({ cases: [awaiting] })));
    expect(
      await screen.findByRole('button', { name: /Awaiting case/ }),
    ).toBeTruthy();
    expect(screen.getByText('Settings saved')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText("Couldn't load decisions.")).toBeNull();
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
  });

  it('clears a failed refresh notice when the snapshot retry recovers', async () => {
    const awaiting = makeCase({ id: 'awaiting', title: 'Awaiting case' });
    const { client, getInboxAgentStatus } = makeClient([]);
    const refresh = vi.fn();
    const revalidate = vi.fn();
    const onOpen = vi.fn();
    const onEvents = vi.fn();
    const snapshot = (
      over: Partial<InboxDecisionSnapshot> = {},
    ): InboxDecisionSnapshot => ({
      cases: [],
      available: true,
      reason: 'failed',
      refresh,
      revalidate,
      ...over,
    });
    const renderSchedulerWith = (decisions: InboxDecisionSnapshot) => (
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={decisions}
          open
          onOpen={onOpen}
          onEvents={onEvents}
        />
      </I18nProvider>
    );
    const { rerender } = render(renderSchedulerWith(snapshot()));
    await waitFor(() => expect(button('Refresh').disabled).toBe(false));
    getInboxAgentStatus.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('Refresh'));
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-retry')).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-scheduler-retry'));
    await waitFor(() => expect(revalidate).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('inbox-scheduler-status').textContent).toContain(
      'Queued 0',
    );
    rerender(
      renderSchedulerWith(snapshot({ cases: [awaiting], reason: undefined })),
    );
    expect(
      await screen.findByRole('button', { name: /Awaiting case/ }),
    ).toBeTruthy();
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
    expect(screen.queryByText("Couldn't load decisions.")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('clears a failed In progress notice when switching back to a healthy decision snapshot', async () => {
    const awaiting = makeCase({ id: 'awaiting', title: 'Awaiting case' });
    const { client, listInboxCases } = makeClient([]);
    const snapshot = {
      cases: [awaiting],
      available: true,
      refresh: vi.fn(),
      revalidate: vi.fn(),
    };
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={snapshot}
          open
          onOpen={vi.fn()}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    listInboxCases.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('In progress'));
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    fireEvent.click(button('Needs my decision'));
    await waitFor(() =>
      expect(
        screen.queryByText(
          'Request failed. Refresh to check the current state.',
        ),
      ).toBeNull(),
    );
    expect(screen.getByRole('button', { name: /Awaiting case/ })).toBeTruthy();
    expect(snapshot.revalidate).toHaveBeenCalledTimes(1);
  });

  it('clears a fallback page when the decision snapshot becomes available', async () => {
    const returning = makeCase({ id: 'returning', title: 'Returning case' });
    const { client } = makeClient([returning]);
    const refresh = vi.fn();
    const revalidate = vi.fn();
    const onOpen = vi.fn();
    const onEvents = vi.fn();
    const snapshot = (
      over: Partial<InboxDecisionSnapshot> = {},
    ): InboxDecisionSnapshot => ({
      cases: [],
      available: false,
      reason: 'off',
      refresh,
      revalidate,
      ...over,
    });
    const renderSchedulerWith = (decisions: InboxDecisionSnapshot) => (
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={decisions}
          open
          onOpen={onOpen}
          onEvents={onEvents}
        />
      </I18nProvider>
    );
    const { rerender } = render(renderSchedulerWith(snapshot()));
    expect(
      await screen.findByRole('button', { name: /Returning case/ }),
    ).toBeTruthy();
    rerender(
      renderSchedulerWith(snapshot({ available: true, reason: undefined })),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /Returning case/ }),
      ).toBeNull(),
    );
    rerender(
      renderSchedulerWith(snapshot({ available: true, reason: 'failed' })),
    );
    expect(await screen.findByText("Couldn't load decisions.")).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-retry')).toBeTruthy();
  });

  it('reports one request failure when initial status and decision list both fail', async () => {
    const { client, getInboxAgentStatus, listInboxCases } = makeClient([]);
    getInboxAgentStatus.mockRejectedValue(new Error('offline'));
    listInboxCases.mockRejectedValue(new Error('offline'));
    renderScheduler(client);
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(
      screen.getAllByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toHaveLength(1);
    expect(screen.queryByTestId('event-inbox-scheduler-list-retry')).toBeNull();
  });

  it('clears a detail-scoped error after closing and successfully reopening the case', async () => {
    const item = makeCase();
    const detail: Sdk.DaemonInboxCaseDetail = { case: item, history: [] };
    const { client, getInboxCase, updateInboxAgentSettings } = makeClient(
      [item],
      { [item.id]: detail },
    );
    updateInboxAgentSettings.mockResolvedValueOnce({
      ...view,
      revision: 2,
      settings: { ...settings, mode: 'assist' },
    });
    renderScheduler(client);
    await openCase('PR maintenance');
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    getInboxCase.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('Save settings'));
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));
    await waitFor(() => {
      expect(
        screen.queryByText(
          'Request failed. Refresh to check the current state.',
        ),
      ).toBeNull();
      expect(
        screen.queryByTestId('event-inbox-scheduler-list-retry'),
      ).toBeNull();
    });
    await openCase('PR maintenance');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^back$/i })).toBeTruthy(),
    );
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
    expect(screen.queryByTestId('event-inbox-scheduler-list-retry')).toBeNull();
  });

  it('clears a detail error when the case is reloaded successfully', async () => {
    const item = makeCase();
    const detail: Sdk.DaemonInboxCaseDetail = { case: item, history: [] };
    const { client, getInboxCase, updateInboxAgentSettings } = makeClient(
      [item],
      { [item.id]: detail },
    );
    updateInboxAgentSettings.mockResolvedValueOnce({
      ...view,
      revision: 2,
      settings: { ...settings, mode: 'assist' },
    });
    renderScheduler(client);
    await openCase('PR maintenance');
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    getInboxCase.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('Save settings'));
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
    await openCase('PR maintenance');
    await waitFor(() =>
      expect(
        screen.queryByText(
          'Request failed. Refresh to check the current state.',
        ),
      ).toBeNull(),
    );
    expect(screen.queryByTestId('event-inbox-scheduler-list-retry')).toBeNull();
  });

  it('ignores a late detail failure after closing the case with Back', async () => {
    const item = makeCase();
    const detail: Sdk.DaemonInboxCaseDetail = { case: item, history: [] };
    const { client, getInboxCase, updateInboxAgentSettings } = makeClient(
      [item],
      { [item.id]: detail },
    );
    updateInboxAgentSettings.mockResolvedValueOnce({
      ...view,
      revision: 2,
      settings: { ...settings, mode: 'assist' },
    });
    renderScheduler(client);
    await openCase('PR maintenance');
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    const pending = deferred<Sdk.DaemonInboxCaseDetail>();
    getInboxCase.mockReturnValueOnce(pending.promise);
    fireEvent.click(button('Save settings'));
    await waitFor(() => expect(getInboxCase).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull(),
    );
    await act(async () => {
      pending.reject(new Error('offline'));
    });
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
    expect(screen.queryByTestId('event-inbox-scheduler-list-retry')).toBeNull();
  });

  it('ignores late detail failures from open and re-check after closing the detail', async () => {
    const done = makeCase({
      id: 'done',
      title: 'Done PR',
      decision: { ...decision, id: 'dec-done' },
    });
    const other = makeCase({
      id: 'other',
      correlationKey: 'pr:other',
      title: 'Other PR',
    });
    const doneDetail: Sdk.DaemonInboxCaseDetail = {
      case: done,
      history: [
        {
          at: 1,
          state: 'awaiting_user',
          reason: 'receipt_unknown',
          decisionId: 'dec-done',
        },
      ],
    };
    const { client, getInboxCase } = makeClient([done, other], {
      [done.id]: doneDetail,
      [other.id]: { case: other, history: [] },
    });
    renderScheduler(client);
    await openCase('Done PR');
    await screen.findByTestId('inbox-case-outcome-card');
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    const recheckPending = deferred<Sdk.DaemonInboxCaseDetail>();
    getInboxCase.mockReturnValueOnce(recheckPending.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Re-check status' }));
    await waitFor(() => expect(getInboxCase).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull(),
    );
    await act(async () => {
      recheckPending.reject(new Error('offline'));
    });
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
    await openCase('Done PR');
    await screen.findByTestId('inbox-case-outcome-card');
    const openPending = deferred<Sdk.DaemonInboxCaseDetail>();
    getInboxCase.mockReturnValueOnce(openPending.promise);
    await openCase('Other PR');
    await waitFor(() => expect(getInboxCase).toHaveBeenCalledTimes(4));
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull(),
    );
    await act(async () => {
      openPending.reject(new Error('offline'));
    });
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    expect(
      screen.queryByText('Request failed. Refresh to check the current state.'),
    ).toBeNull();
  });

  it('keeps an independent status error when closing the detail', async () => {
    const item = makeCase();
    const detail: Sdk.DaemonInboxCaseDetail = { case: item, history: [] };
    const { client, getInboxAgentStatus, updateInboxAgentSettings } =
      makeClient([item], { [item.id]: detail });
    updateInboxAgentSettings.mockResolvedValueOnce({
      ...view,
      revision: 2,
      settings: { ...settings, mode: 'assist' },
    });
    renderScheduler(client);
    await openCase('PR maintenance');
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    getInboxAgentStatus.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('Save settings'));
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));
    expect(
      screen.getByText('Request failed. Refresh to check the current state.'),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
  });

  it('does not show another bucket page after the decision snapshot becomes unavailable', async () => {
    const awaiting = makeCase({ id: 'awaiting', title: 'Awaiting case' });
    const deferredCase = makeCase({
      id: 'deferred',
      title: 'Deferred case',
      state: 'deferred',
    });
    const { client } = makeClient([awaiting, deferredCase], {});
    const snapshot = {
      cases: [awaiting],
      available: true,
      refresh: vi.fn(),
      revalidate: vi.fn(),
    };
    const onOpen = vi.fn();
    const onEvents = vi.fn();
    const { rerender } = render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={snapshot}
          open
          onOpen={onOpen}
          onEvents={onEvents}
        />
      </I18nProvider>,
    );
    expect(
      await screen.findByRole('button', { name: /Awaiting case/ }),
    ).toBeTruthy();
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    fireEvent.click(button('In progress'));
    expect(
      await screen.findByRole('button', { name: /Deferred case/ }),
    ).toBeTruthy();
    fireEvent.click(button('Needs my decision'));
    rerender(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={{ ...snapshot, available: false, reason: 'failed' }}
          open
          onOpen={onOpen}
          onEvents={onEvents}
        />
      </I18nProvider>,
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /Deferred case/ }),
      ).toBeNull(),
    );
    expect(screen.queryByText('No cases in this view')).toBeNull();
    expect(screen.getByText("Couldn't load decisions.")).toBeTruthy();
    fireEvent.click(button('Retry'));
    expect(snapshot.revalidate).toHaveBeenCalled();
  });

  it('routes the snapshot Retry through onRetryDecisions when provided', async () => {
    const awaiting = makeCase({ id: 'awaiting', title: 'Awaiting case' });
    const { client } = makeClient([awaiting], {});
    const snapshot = {
      cases: [awaiting],
      available: true,
      refresh: vi.fn(),
      revalidate: vi.fn(),
    };
    const onRetryDecisions = vi.fn();
    const onOpen = vi.fn();
    const onEvents = vi.fn();
    const { rerender } = render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={snapshot}
          open
          onOpen={onOpen}
          onEvents={onEvents}
          onRetryDecisions={onRetryDecisions}
        />
      </I18nProvider>,
    );
    await screen.findByRole('button', { name: /Awaiting case/ });
    await waitFor(() =>
      expect(button('Needs my decision').disabled).toBe(false),
    );
    rerender(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={{ ...snapshot, available: false, reason: 'failed' }}
          open
          onOpen={onOpen}
          onEvents={onEvents}
          onRetryDecisions={onRetryDecisions}
        />
      </I18nProvider>,
    );
    expect(await screen.findByText("Couldn't load decisions.")).toBeTruthy();
    fireEvent.click(button('Retry'));
    expect(onRetryDecisions).toHaveBeenCalledTimes(1);
    expect(snapshot.revalidate).not.toHaveBeenCalled();
  });

  it('shows load failure and retry over an empty snapshot with a failed refresh', async () => {
    const { client } = makeClient([], {});
    const snapshot = {
      cases: [],
      available: true,
      reason: 'failed' as const,
      refresh: vi.fn(),
      revalidate: vi.fn(),
    };
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={snapshot}
          open
          onOpen={vi.fn()}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() =>
      expect(button('Needs my decision').disabled).toBe(false),
    );
    expect(screen.queryByText('No cases in this view')).toBeNull();
    expect(screen.getByText("Couldn't load decisions.")).toBeTruthy();
    fireEvent.click(button('Retry'));
    expect(snapshot.revalidate).toHaveBeenCalled();
  });

  it('stops paginating when the server repeats a cursor without matching cases', async () => {
    const listInboxCases = vi.fn((query: { state?: string; cursor?: string }) =>
      Promise.resolve(
        query.state === undefined
          ? { items: [], nextCursor: 'loop' }
          : { items: [] },
      ),
    );
    const { client } = makeClient([], {}, { listInboxCases });
    renderScheduler(client);
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    fireEvent.click(button('In progress'));
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    expect(listInboxCases).toHaveBeenCalledTimes(3);
    expect(screen.getByText('No cases in this view')).toBeTruthy();
  });

  it('keeps the edited draft when preview reports stale events', async () => {
    const item = makeCase();
    const { client, getInboxAgentSettings, previewInboxAgent } = makeClient(
      [item],
      { [item.id]: { case: item, history: [] } },
    );
    previewInboxAgent.mockRejectedValueOnce(
      Object.assign(new Error('stale event'), { status: 409 }),
    );
    renderScheduler(client);
    await openCase('PR maintenance');
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'unsaved draft' },
    });
    fireEvent.click(button('Preview matches'));
    await screen.findByText(/Event versions changed/);
    expect(
      (screen.getByLabelText('Instructions') as HTMLTextAreaElement).value,
    ).toBe('unsaved draft');
    expect(getInboxAgentSettings).toHaveBeenCalledTimes(1);
  });

  it('cancels a manual review case without a decision id', async () => {
    const item = makeCase({
      id: 'manual',
      title: 'Manual review',
      decision: undefined,
    });
    const { client, decideInboxCase } = makeClient([item], {
      [item.id]: {
        case: item,
        history: [{ at: 1, state: 'awaiting_user', reason: 'human_review' }],
      },
    });
    renderScheduler(client);
    await openCase('Manual review');
    const cancel = await screen.findByRole('button', { name: 'Cancel case' });
    expect((cancel as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    fireEvent.click(cancel);
    await waitFor(() =>
      expect(decideInboxCase).toHaveBeenCalledWith(
        'manual',
        { revision: 1, choice: 'cancel' },
        expect.any(AbortSignal),
      ),
    );
  });

  it('retries a deferred case with its decision and disables stale decisions', async () => {
    const deferred = makeCase({
      id: 'deferred',
      title: 'Deferred case',
      state: 'deferred',
      revision: 4,
      decision: { ...decision, caseRevision: 3 },
    });
    const stale = makeCase({
      id: 'stale',
      title: 'Stale case',
      revision: 4,
      decision: { ...decision, caseRevision: 3 },
    });
    const { client, decideInboxCase } = makeClient([deferred, stale], {
      [deferred.id]: {
        case: deferred,
        history: [{ at: 1, state: 'deferred', reason: 'defer' }],
      },
      [stale.id]: {
        case: stale,
        history: [{ at: 1, state: 'awaiting_user', reason: 'reject' }],
      },
    });
    renderScheduler(client);
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    fireEvent.click(button('In progress'));
    await openCase('Deferred case');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(decideInboxCase).toHaveBeenCalledWith(
        'deferred',
        { revision: 4, decisionId: 'd1', choice: 'retry' },
        expect.any(AbortSignal),
      ),
    );
    await waitFor(() =>
      expect(button('Needs my decision').disabled).toBe(false),
    );
    fireEvent.click(button('Needs my decision'));
    await openCase('Stale case');
    const cancelStale = (await screen.findByRole('button', {
      name: 'Cancel case',
    })) as HTMLButtonElement;
    expect(cancelStale.disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Defer' })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Redirect and replan' }),
    ).toBeNull();
    expect(button('Retry').disabled).toBe(false);
  });

  it('disables approval for unavailable settings or human escalation', async () => {
    const escalation = makeCase({
      id: 'escalate',
      title: 'Escalation case',
      revision: 1,
      decision: { ...decision, action: 'escalate_human' },
    });
    const oldSettings = makeCase({
      id: 'old-settings',
      title: 'Old settings case',
      revision: 1,
      decision: { ...decision, settingsRevision: 0 },
    });
    const { client } = makeClient([escalation, oldSettings], {
      [escalation.id]: { case: escalation, history: [] },
      [oldSettings.id]: { case: oldSettings, history: [] },
    });
    renderScheduler(client);
    await openCase('Escalation case');
    const escalationReject = (await screen.findByRole('button', {
      name: 'Reject',
    })) as HTMLButtonElement;
    expect(escalationReject.disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    await openCase('Old settings case');
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Reject' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('previews only manual events from authorized draft projects', async () => {
    const { client, previewInboxAgent } = makeClient([], {});
    renderScheduler(client, [
      {
        id: 'a',
        version: 'v1',
        kind: 'pr_attention',
        workspaceId: 'alpha',
        summary: 'A',
        occurredAt: 1,
      },
      {
        id: 'b',
        version: 'v2',
        kind: 'pr_attention',
        workspaceId: 'beta',
        summary: 'B',
        occurredAt: 2,
      },
      {
        id: 'c',
        version: 'v3',
        kind: 'pr_attention',
        summary: 'C',
        occurredAt: 3,
      },
    ]);
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    expect(screen.getByText(/Event versions: a @ v1/)).toBeTruthy();
    expect(screen.queryByText(/b @ v2/)).toBeNull();
    fireEvent.click(button('Preview matches'));
    await waitFor(() =>
      expect(previewInboxAgent).toHaveBeenCalledWith(
        {
          settings: expect.objectContaining({ workspaceIds: ['alpha'] }),
          eventRefs: [{ id: 'a', version: 'v1' }],
        },
        expect.any(AbortSignal),
      ),
    );
  });

  it('keeps the draft across manual reanalysis and previews the refreshed version', async () => {
    const v1 = {
      id: 'a',
      version: 'v1',
      kind: 'pr_attention' as const,
      workspaceId: 'alpha',
      summary: 'A',
      occurredAt: 1,
    };
    const { client, previewInboxAgent } = makeClient([], {});
    previewInboxAgent.mockRejectedValueOnce(
      Object.assign(new Error('stale event'), { status: 409 }),
    );
    function Harness() {
      const [open, setOpen] = useState(true);
      const [events, setEvents] = useState<Sdk.DaemonInboxEvent[]>([v1]);
      return (
        <>
          <I18nProvider language="en">
            <InboxScheduler
              client={client}
              open={open}
              onOpen={setOpen}
              onEvents={vi.fn()}
              events={events}
            />
          </I18nProvider>
          <button
            type="button"
            onClick={() => setEvents([{ ...v1, version: 'v2' }])}
          >
            Update evidence
          </button>
        </>
      );
    }
    render(<Harness />);
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'unsaved draft' },
    });
    fireEvent.click(button('Preview matches'));
    await screen.findByText(/Switch to Manual and run analysis again/);
    expect(
      (screen.getByLabelText('Instructions') as HTMLTextAreaElement).value,
    ).toBe('unsaved draft');
    fireEvent.click(button('Manual'));
    fireEvent.click(button('Update evidence'));
    fireEvent.click(button('Settings'));
    expect(
      (screen.getByLabelText('Instructions') as HTMLTextAreaElement).value,
    ).toBe('unsaved draft');
    fireEvent.click(button('Preview matches'));
    await waitFor(() =>
      expect(previewInboxAgent).toHaveBeenLastCalledWith(
        {
          settings: expect.objectContaining({ instructions: 'unsaved draft' }),
          eventRefs: [{ id: 'a', version: 'v2' }],
        },
        expect.any(AbortSignal),
      ),
    );
  });

  it('disables Pause while the settings draft is open', async () => {
    const assist = {
      ...view,
      settings: {
        ...settings,
        mode: 'assist' as const,
        modelServiceId: 'model1',
      },
    };
    const { client, getInboxAgentSettings } = makeClient([], {});
    getInboxAgentSettings.mockResolvedValue(assist);
    renderScheduler(client);
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    expect(button('Pause').disabled).toBe(false);
    fireEvent.click(button('Settings'));
    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'draft' },
    });
    expect(button('Pause').disabled).toBe(true);
    fireEvent.click(button('Needs my decision'));
    expect(button('Pause').disabled).toBe(false);
  });

  it('pauses with unavailable models and saved pools intact', async () => {
    const unavailableModels = {
      mode: 'automatic' as const,
      executionModelServiceId: 'removed-session',
    };
    const pools = [
      {
        id: 'pool',
        name: 'Pool',
        purpose: 'maintenance',
        costTier: 'flash' as const,
        members: [
          {
            modelServiceId: 'model1',
            reasoningEffort: 'high' as const,
            enabled: true,
          },
        ],
      },
    ];
    const assist = {
      ...view,
      settings: {
        ...settings,
        mode: 'assist' as const,
        modelServiceId: 'model1',
        modelPools: pools,
      },
      unavailableModels,
    };
    const { client, getInboxAgentSettings, updateInboxAgentSettings } =
      makeClient([], {});
    getInboxAgentSettings.mockResolvedValue(assist);
    updateInboxAgentSettings.mockResolvedValue({ ...assist, revision: 2 });
    renderScheduler(client);
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    expect(button('Pause').disabled).toBe(false);
    fireEvent.click(button('Pause'));
    await waitFor(() =>
      expect(updateInboxAgentSettings).toHaveBeenCalledTimes(1),
    );
    expect(updateInboxAgentSettings).toHaveBeenCalledWith(
      {
        revision: 1,
        settings: {
          ...settings,
          mode: 'off',
          modelServiceId: 'model1',
          modelPools: pools,
          executionModelServiceId: 'removed-session',
        },
      },
      expect.any(AbortSignal),
    );
  });

  it('keeps the open case detail after saving settings', async () => {
    const item = makeCase();
    const { client, getInboxCase, updateInboxAgentSettings } = makeClient(
      [item],
      {
        [item.id]: {
          case: item,
          history: [{ at: 2, state: 'awaiting_user', reason: 'kept-detail' }],
        },
      },
    );
    renderScheduler(client);
    await openCase('PR maintenance');
    expect(await screen.findByText(/kept-detail/)).toBeTruthy();
    expect(getInboxCase).toHaveBeenCalledTimes(1);
    fireEvent.click(button('Settings'));
    fireEvent.click(button('Save settings'));
    await waitFor(() =>
      expect(updateInboxAgentSettings).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => expect(getInboxCase).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/kept-detail/)).toBeTruthy();
  });

  it('clears the open case and reports saved when removing its project', async () => {
    const item = makeCase({ id: 'case-a', workspaceId: 'alpha' });
    const other = makeCase({
      id: 'case-b',
      title: 'Beta maintenance',
      workspaceId: 'beta',
    });
    let authorized = ['alpha', 'beta'];
    const snapshot = (): Sdk.DaemonInboxAgentSettingsView => ({
      ...view,
      revision: authorized.length === 2 ? 1 : 2,
      settings: { ...settings, workspaceIds: [...authorized] },
    });
    const getSettings = vi.fn(() => Promise.resolve(snapshot()));
    const getCase = vi.fn((id: string) => {
      const found = [item, other].find(
        (entry) => entry.id === id && authorized.includes(entry.workspaceId),
      );
      return found
        ? Promise.resolve({
            case: found,
            history: [
              { at: 2, state: 'awaiting_user', reason: `detail-${id}` },
            ],
          })
        : Promise.reject(Object.assign(new Error('missing'), { status: 404 }));
    });
    const { client } = makeClient(
      [item, other],
      {},
      {
        getInboxAgentSettings: getSettings,
        listInboxCases: vi.fn(() =>
          Promise.resolve({
            items: [item, other].filter((entry) =>
              authorized.includes(entry.workspaceId),
            ),
          }),
        ),
        getInboxCase: getCase,
        updateInboxAgentSettings: vi.fn(
          ({ settings: next }: { settings: Sdk.DaemonInboxAgentSettings }) => {
            authorized = [...next.workspaceIds];
            return Promise.resolve(snapshot());
          },
        ),
      },
    );
    renderScheduler(client);
    await openCase('PR maintenance');
    expect(await screen.findByText(/detail-case-a/)).toBeTruthy();
    expect(getCase).toHaveBeenCalledTimes(1);
    fireEvent.click(button('Settings'));
    fireEvent.click(screen.getByLabelText('alpha'));
    fireEvent.click(button('Save settings'));
    expect(await screen.findByText('Settings saved')).toBeTruthy();
    expect(screen.queryByText(/Request failed/)).toBeNull();
    expect(screen.queryByText(/detail-case-a/)).toBeNull();
    expect(await screen.findByText(/Beta maintenance/)).toBeTruthy();
    expect(getCase).toHaveBeenCalledTimes(1);
    expect(getSettings).toHaveBeenCalledTimes(1);
  });

  it('skips reloading an unauthorized open case on conflict and refresh', async () => {
    const item = makeCase({ id: 'case-a', workspaceId: 'alpha' });
    const removed: Sdk.DaemonInboxAgentSettingsView = {
      ...view,
      revision: 2,
      settings: { ...settings, workspaceIds: ['beta'] },
    };
    const initial: Sdk.DaemonInboxAgentSettingsView = {
      ...view,
      revision: 1,
      settings: { ...settings, workspaceIds: ['alpha', 'beta'] },
    };
    const {
      client,
      getInboxAgentSettings,
      getInboxCase,
      updateInboxAgentSettings,
    } = makeClient([item], {
      [item.id]: {
        case: item,
        history: [{ at: 2, state: 'awaiting_user', reason: 'detail-a' }],
      },
    });
    getInboxAgentSettings
      .mockResolvedValueOnce(initial)
      .mockResolvedValue(removed);
    updateInboxAgentSettings.mockRejectedValueOnce(
      Object.assign(new Error('conflict'), { status: 409 }),
    );
    renderScheduler(client);
    await openCase('PR maintenance');
    expect(await screen.findByText(/detail-a/)).toBeTruthy();
    getInboxCase.mockRejectedValue(
      Object.assign(new Error('missing'), { status: 404 }),
    );
    fireEvent.click(button('Settings'));
    fireEvent.click(button('Save settings'));
    expect(await screen.findByText(/Changed elsewhere/)).toBeTruthy();
    expect(screen.queryByText(/Request failed/)).toBeNull();
    expect(getInboxCase).toHaveBeenCalledTimes(1);
    fireEvent.click(button('Refresh'));
    await waitFor(() => expect(button('Refresh').disabled).toBe(false));
    expect(screen.queryByText(/Request failed/)).toBeNull();
    expect(getInboxCase).toHaveBeenCalledTimes(1);
  });

  it('clears a displayed preview when the draft is edited', async () => {
    const item = makeCase();
    const { client, previewInboxAgent } = makeClient([item], {
      [item.id]: { case: item, history: [] },
    });
    previewInboxAgent.mockResolvedValueOnce({
      matches: [{ eventId: 'draft-match', policyIds: ['p'], mode: 'observe' }],
    });
    renderScheduler(client);
    await openCase('PR maintenance');
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    fireEvent.click(button('Preview matches'));
    expect(await screen.findByText(/draft-match/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'edited' },
    });
    expect(screen.queryByText(/draft-match/)).toBeNull();
    expect(previewInboxAgent).toHaveBeenCalledTimes(1);
  });

  it('clears a completed manual preview when the event snapshot changes', async () => {
    const v1 = {
      id: 'a',
      version: 'v1',
      kind: 'pr_attention' as const,
      workspaceId: 'alpha',
      summary: 'A',
      occurredAt: 1,
    };
    const v2 = {
      id: 'b',
      version: 'v2',
      kind: 'pr_attention' as const,
      workspaceId: 'alpha',
      summary: 'B',
      occurredAt: 2,
    };
    const { client, previewInboxAgent } = makeClient([], {});
    const first = deferred<Sdk.DaemonInboxAgentPreview>();
    previewInboxAgent.mockReturnValueOnce(first.promise);
    function Harness() {
      const [open, setOpen] = useState(true);
      const [events, setEvents] = useState<Sdk.DaemonInboxEvent[]>([v1]);
      return (
        <>
          <I18nProvider language="en">
            <InboxScheduler
              client={client}
              open={open}
              onOpen={setOpen}
              onEvents={vi.fn()}
              events={events}
            />
          </I18nProvider>
          <button type="button" onClick={() => setEvents([v1, v2])}>
            Update evidence
          </button>
        </>
      );
    }
    render(<Harness />);
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    fireEvent.click(button('Preview matches'));
    first.resolve({
      matches: [{ eventId: 'stale-match', policyIds: ['p'], mode: 'observe' }],
    });
    expect(await screen.findByText(/stale-match/)).toBeTruthy();
    fireEvent.click(button('Update evidence'));
    expect(screen.getByText(/Event versions: a @ v1, b @ v2/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/stale-match/)).toBeNull());
  });

  it('ignores a late manual preview response after the snapshot changed', async () => {
    const v1 = {
      id: 'a',
      version: 'v1',
      kind: 'pr_attention' as const,
      workspaceId: 'alpha',
      summary: 'A',
      occurredAt: 1,
    };
    const v2 = {
      id: 'b',
      version: 'v2',
      kind: 'pr_attention' as const,
      workspaceId: 'alpha',
      summary: 'B',
      occurredAt: 2,
    };
    const { client, previewInboxAgent } = makeClient([], {});
    const pending = deferred<Sdk.DaemonInboxAgentPreview>();
    previewInboxAgent
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({
        matches: [
          { eventId: 'fresh-match', policyIds: ['p'], mode: 'observe' },
        ],
      });
    function Harness() {
      const [open, setOpen] = useState(true);
      const [events, setEvents] = useState<Sdk.DaemonInboxEvent[]>([v1]);
      return (
        <>
          <I18nProvider language="en">
            <InboxScheduler
              client={client}
              open={open}
              onOpen={setOpen}
              onEvents={vi.fn()}
              events={events}
            />
          </I18nProvider>
          <button type="button" onClick={() => setEvents([v1, v2])}>
            Update evidence
          </button>
        </>
      );
    }
    render(<Harness />);
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    fireEvent.click(button('Preview matches'));
    fireEvent.click(button('Update evidence'));
    expect(screen.getByText(/Event versions: a @ v1, b @ v2/)).toBeTruthy();
    pending.resolve({
      matches: [{ eventId: 'stale-match', policyIds: ['p'], mode: 'observe' }],
    });
    await waitFor(() => expect(button('Preview matches').disabled).toBe(false));
    expect(screen.queryByText(/stale-match/)).toBeNull();
    fireEvent.click(button('Preview matches'));
    expect(await screen.findByText(/fresh-match/)).toBeTruthy();
    await waitFor(() =>
      expect(previewInboxAgent).toHaveBeenLastCalledWith(
        {
          settings: expect.anything(),
          eventRefs: [
            { id: 'a', version: 'v1' },
            { id: 'b', version: 'v2' },
          ],
        },
        expect.any(AbortSignal),
      ),
    );
  });

  it('ignores a late preview 409 after the event snapshot changed', async () => {
    const v1 = {
      id: 'a',
      version: 'v1',
      kind: 'pr_attention' as const,
      workspaceId: 'alpha',
      summary: 'A',
      occurredAt: 1,
    };
    const v2 = {
      id: 'b',
      version: 'v2',
      kind: 'pr_attention' as const,
      workspaceId: 'alpha',
      summary: 'B',
      occurredAt: 2,
    };
    const { client, previewInboxAgent } = makeClient([], {});
    const pending = deferred<Sdk.DaemonInboxAgentPreview>();
    previewInboxAgent
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({
        matches: [
          { eventId: 'fresh-match', policyIds: ['p'], mode: 'observe' },
        ],
      });
    function Harness() {
      const [open, setOpen] = useState(true);
      const [events, setEvents] = useState<Sdk.DaemonInboxEvent[]>([v1]);
      return (
        <>
          <I18nProvider language="en">
            <InboxScheduler
              client={client}
              open={open}
              onOpen={setOpen}
              onEvents={vi.fn()}
              events={events}
            />
          </I18nProvider>
          <button type="button" onClick={() => setEvents([v1, v2])}>
            Update evidence
          </button>
        </>
      );
    }
    render(<Harness />);
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    fireEvent.click(button('Preview matches'));
    fireEvent.click(button('Update evidence'));
    pending.reject(Object.assign(new Error('stale'), { status: 409 }));
    await waitFor(() => expect(button('Preview matches').disabled).toBe(false));
    expect(screen.queryByText(/Switch to Manual/)).toBeNull();
    expect(screen.queryByText(/Event versions changed/)).toBeNull();
    fireEvent.click(button('Preview matches'));
    expect(await screen.findByText(/fresh-match/)).toBeTruthy();
  });

  it('clears the stale manual notice when the event snapshot changes', async () => {
    const v1 = {
      id: 'a',
      version: 'v1',
      kind: 'pr_attention' as const,
      workspaceId: 'alpha',
      summary: 'A',
      occurredAt: 1,
    };
    const v2 = {
      id: 'b',
      version: 'v2',
      kind: 'pr_attention' as const,
      workspaceId: 'alpha',
      summary: 'B',
      occurredAt: 2,
    };
    const { client, previewInboxAgent } = makeClient([], {});
    previewInboxAgent
      .mockRejectedValueOnce(Object.assign(new Error('stale'), { status: 409 }))
      .mockResolvedValueOnce({
        matches: [
          { eventId: 'fresh-match', policyIds: ['p'], mode: 'observe' },
        ],
      });
    function Harness() {
      const [open, setOpen] = useState(true);
      const [events, setEvents] = useState<Sdk.DaemonInboxEvent[]>([v1]);
      return (
        <>
          <I18nProvider language="en">
            <InboxScheduler
              client={client}
              open={open}
              onOpen={setOpen}
              onEvents={vi.fn()}
              events={events}
            />
          </I18nProvider>
          <button type="button" onClick={() => setEvents([v1, v2])}>
            Update evidence
          </button>
        </>
      );
    }
    render(<Harness />);
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    fireEvent.click(button('Preview matches'));
    await screen.findByText(/Switch to Manual and run analysis again/);
    fireEvent.click(button('Update evidence'));
    await waitFor(() =>
      expect(screen.queryByText(/Switch to Manual/)).toBeNull(),
    );
    fireEvent.click(button('Preview matches'));
    expect(await screen.findByText(/fresh-match/)).toBeTruthy();
  });

  it('disables retry and redirect until an uncertain dispatch has a result', async () => {
    const unconfirmed = makeCase({
      id: 'unconfirmed',
      title: 'Unconfirmed case',
      revision: 3,
      decision: { ...decision, caseRevision: 3 },
    });
    const delivered = makeCase({
      id: 'delivered',
      title: 'Not delivered case',
      revision: 4,
      decision: { ...decision, caseRevision: 4 },
    });
    const { client } = makeClient([unconfirmed, delivered], {
      [unconfirmed.id]: {
        case: unconfirmed,
        history: [
          { at: 1, state: 'ready', reason: 'accept' },
          { at: 2, state: 'dispatching', reason: 'intent' },
          { at: 3, state: 'awaiting_user', reason: 'receipt_unknown' },
          { at: 4, state: 'awaiting_user', reason: 'review_required' },
        ],
      },
      [delivered.id]: {
        case: delivered,
        history: [
          { at: 1, state: 'ready', reason: 'accept' },
          { at: 2, state: 'dispatching', reason: 'intent' },
          { at: 3, state: 'awaiting_user', reason: 'receipt_unknown' },
          { at: 4, state: 'awaiting_user', reason: 'not_delivered' },
          { at: 5, state: 'awaiting_user', reason: 'review_required' },
        ],
      },
    });
    renderScheduler(client);
    await openCase('Unconfirmed case');
    const retry = (await screen.findByRole('button', {
      name: 'Retry',
    })) as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Target session ID'), {
      target: { value: 's2' },
    });
    expect(button('Redirect and replan').disabled).toBe(true);
    expect(button('Cancel case').disabled).toBe(false);
    expect(screen.getByText(/Delivery is unconfirmed/)).toBeTruthy();
    await openCase('Not delivered case');
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Target session ID'), {
      target: { value: 's2' },
    });
    expect(button('Redirect and replan').disabled).toBe(false);
    expect(screen.queryByText(/Delivery is unconfirmed/)).toBeNull();
  });

  it.each([
    ['direct-failure', 'Direct failure', 5, ['intent', 'dispatch_failed']],
    [
      'recovered-failure',
      'Recovered failure',
      6,
      ['intent', 'receipt_unknown', 'review_required', 'dispatch_failed'],
    ],
  ] as const)(
    'allows manual retry after confirmed dispatch failure (%s)',
    async (id, title, revision, reasons) => {
      const item = makeCase({
        id,
        title,
        revision,
        attempts: 2,
        decision: { ...decision, caseRevision: revision - 1 },
      });
      const history = [
        { at: 1, state: 'ready' as const, reason: 'accept' },
        ...reasons.map((reason, index) => ({
          at: index + 2,
          state:
            index === 0 ? ('dispatching' as const) : ('awaiting_user' as const),
          reason,
          decisionId: 'd1',
        })),
      ];
      const { client, decideInboxCase } = makeClient([item], {
        [id]: { case: item, history },
      });
      renderScheduler(client);
      await openCase(title);
      const retry = (await screen.findByRole('button', {
        name: 'Retry',
      })) as HTMLButtonElement;
      expect(retry.disabled).toBe(false);
      expect(screen.queryByText(/Delivery is unconfirmed/)).toBeNull();
      fireEvent.click(retry);
      await waitFor(() =>
        expect(decideInboxCase).toHaveBeenCalledWith(
          id,
          { revision, decisionId: 'd1', choice: 'retry' },
          expect.any(AbortSignal),
        ),
      );
    },
  );

  it.each([
    [
      'manual failure',
      [
        { at: 1, state: 'running' as const, reason: 'pr_ready_to_merge' },
        { at: 2, state: 'awaiting_user' as const, reason: 'dispatch_failed' },
      ],
    ],
    [
      'pr closed',
      [
        {
          at: 1,
          state: 'awaiting_user' as const,
          reason: 'pr_closed_before_verification',
        },
      ],
    ],
    [
      'pr merged',
      [
        {
          at: 1,
          state: 'awaiting_user' as const,
          reason: 'pr_merged_before_verification',
        },
      ],
    ],
  ])('hides retry for manual final states (%s)', async (_name, history) => {
    const item = makeCase({
      id: 'manual-final',
      title: 'Manual final',
      revision: 5,
    });
    delete item.decision;
    const { client } = makeClient([item], {
      [item.id]: { case: item, history },
    });
    renderScheduler(client);
    await openCase('Manual final');
    await screen.findByTestId('inbox-case-wake-picker');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('hides retry but keeps proposal actions for a manual-history archive proposal', async () => {
    const item = makeCase({
      id: 'archive-proposal',
      title: 'Archive proposal',
      revision: 5,
      decision: {
        ...decision,
        action: 'complete_case',
        caseRevision: 5,
      },
    });
    const { client } = makeClient([item], {
      [item.id]: {
        case: item,
        history: [
          { at: 1, state: 'running', reason: 'pr_ready_to_merge' },
          { at: 2, state: 'awaiting_user', reason: 'proposed' },
        ],
      },
    });
    renderScheduler(client);
    await openCase('Archive proposal');
    await screen.findByTestId('inbox-case-wake-picker');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
  });

  it('hides retry for a deferred archive proposal with manual history', async () => {
    const item = makeCase({
      id: 'archive-deferred',
      title: 'Archive deferred',
      state: 'deferred',
      revision: 4,
      decision: { ...decision, action: 'defer', caseRevision: 4 },
    });
    const { client } = makeClient([item], {
      [item.id]: {
        case: item,
        history: [
          { at: 1, state: 'running', reason: 'pr_ready_to_merge' },
          { at: 2, state: 'deferred', reason: 'defer' },
        ],
      },
    });
    renderScheduler(client);
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    fireEvent.click(button('In progress'));
    await openCase('Archive deferred');
    await screen.findByRole('button', { name: 'Cancel case' });
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('restores retry after a new pr_attention event resets manual history', async () => {
    const item = makeCase({
      id: 'manual-reset',
      title: 'Manual reset',
      state: 'awaiting_user',
      revision: 5,
      attempts: 2,
    });
    delete item.decision;
    const { client } = makeClient([item], {
      [item.id]: {
        case: item,
        history: [
          { at: 1, state: 'running', reason: 'pr_ready_to_merge' },
          { at: 2, state: 'running', reason: 'review_required' },
          { at: 3, state: 'awaiting_user', reason: 'dispatch_failed' },
        ],
      },
    });
    renderScheduler(client);
    await openCase('Manual reset');
    await screen.findByTestId('inbox-case-wake-picker');
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it.each(['success', 'conflict', 'lost'] as const)(
    'invalidates the prior proposal when detail reload fails after a %s decision',
    async (outcome) => {
      const awaiting = makeCase();
      const detail = {
        case: awaiting,
        history: [
          {
            at: 1,
            state: 'awaiting_user' as const,
            reason: 'ready',
            decisionId: 'd1',
          },
        ],
      };
      const getInboxCase = vi
        .fn()
        .mockResolvedValueOnce(detail)
        .mockRejectedValue(
          Object.assign(new Error('unavailable'), { status: 503 }),
        );
      const decideInboxCase =
        outcome === 'success'
          ? vi.fn().mockResolvedValue(awaiting)
          : outcome === 'conflict'
            ? vi
                .fn()
                .mockRejectedValue(
                  Object.assign(new Error('conflict'), { status: 409 }),
                )
            : vi.fn().mockRejectedValue(new Error('network'));
      const { client } = makeClient(
        [awaiting],
        { [awaiting.id]: detail },
        { getInboxCase, decideInboxCase },
      );
      renderScheduler(client);
      await openCase('PR maintenance');
      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
        expect(
          screen.queryByRole('button', { name: 'Redirect and replan' }),
        ).toBeNull();
        expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
        expect(
          screen.queryByRole('button', { name: 'Cancel case' }),
        ).toBeNull();
        expect(screen.getByRole('button', { name: /^back$/i })).toBeTruthy();
      });
      await waitFor(() => expect(decideInboxCase).toHaveBeenCalled());
    },
  );

  it('withholds approval when the settings revision could not be loaded', async () => {
    const awaiting = makeCase();
    const detail = {
      case: awaiting,
      history: [
        {
          at: 1,
          state: 'awaiting_user' as const,
          reason: 'ready',
          decisionId: 'd1',
        },
      ],
    };
    const snapshot = {
      cases: [awaiting],
      available: true,
      refresh: vi.fn(),
      revalidate: vi.fn(),
    };
    const { client } = makeClient(
      [awaiting],
      { [awaiting.id]: detail },
      {
        getInboxAgentSettings: vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error('unavailable'), { status: 503 }),
          ),
      },
    );
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={snapshot}
          open
          onOpen={vi.fn()}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() =>
      expect(
        (
          screen.getByRole('button', {
            name: /PR maintenance/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    await openCase('PR maintenance');
    expect(await screen.findByRole('button', { name: 'Reject' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('binds a reminder set from a stale detail to the latest snapshot revision', async () => {
    const oldCase = makeCase({
      id: 'wake-stale',
      title: 'Stale detail wake case',
      revision: 1,
      updatedAt: 2,
    });
    const newCase = makeCase({
      id: 'wake-stale',
      title: 'Stale detail wake case',
      revision: 2,
      updatedAt: 5,
      eventRefs: [{ id: 'e1', version: 'v2' }],
    });
    const key = caseWakeKey('alpha', 'wake-stale');
    clearCaseWake('alpha', 'wake-stale');
    const snapshot = { cases: [oldCase], available: true, refresh: vi.fn() };
    const { client, getInboxCase } = makeClient([oldCase], {
      [oldCase.id]: { case: oldCase, history: [] },
    });
    const onOpen = vi.fn();
    const onEvents = vi.fn();
    const renderTree = (cases: Sdk.DaemonInboxCase[]) => (
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={{ ...snapshot, cases }}
          open
          onOpen={onOpen}
          onEvents={onEvents}
        />
      </I18nProvider>
    );
    const { rerender } = render(renderTree([oldCase]));
    await openCase('Stale detail wake case');
    expect(getInboxCase).toHaveBeenCalledTimes(1);
    await screen.findByTestId('inbox-case-wake-toggle');

    rerender(renderTree([newCase]));
    fireEvent.click(screen.getByTestId('inbox-case-wake-toggle'));
    fireEvent.click(await screen.findByRole('button', { name: 'In 30 min' }));
    await waitFor(() => expect(readCaseWakeMap()[key]).toBeDefined());
    const entry = readCaseWakeMap()[key]!;
    expect(entry.revision).toBe(2);
    expect(entry.eventVersions).toEqual(getCaseEventVersions(newCase));
    const partitioned = partitionSnoozedCases([newCase], readCaseWakeMap(), {
      now: Date.now(),
    });
    expect(partitioned.active).toEqual([]);
    expect(partitioned.snoozed).toHaveLength(1);
    act(() => clearCaseWake('alpha', 'wake-stale'));
  });

  it('keeps a reminder set from a detail newer than the loaded list', async () => {
    const listedCase = makeCase({
      id: 'wake-newer',
      title: 'Newer detail wake case',
      revision: 1,
      updatedAt: 2,
    });
    const detailCase = makeCase({
      id: 'wake-newer',
      title: 'Newer detail wake case',
      revision: 2,
      updatedAt: 5,
      eventRefs: [{ id: 'e1', version: 'v2' }],
    });
    const key = caseWakeKey('alpha', 'wake-newer');
    clearCaseWake('alpha', 'wake-newer');
    const snapshot = {
      cases: [listedCase],
      available: true,
      refresh: vi.fn(),
    };
    const { client } = makeClient([listedCase], {
      [listedCase.id]: { case: detailCase, history: [] },
    });
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={snapshot}
          open
          onOpen={vi.fn()}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );
    await openCase('Newer detail wake case');
    await screen.findByTestId('inbox-case-wake-toggle');
    fireEvent.click(screen.getByTestId('inbox-case-wake-toggle'));
    fireEvent.click(await screen.findByRole('button', { name: 'In 30 min' }));
    await waitFor(() => expect(readCaseWakeMap()[key]).toBeDefined());
    const entry = readCaseWakeMap()[key]!;
    expect(entry.revision).toBe(2);
    const partitioned = partitionSnoozedCases([listedCase], readCaseWakeMap(), {
      now: Date.now(),
    });
    expect(partitioned.active).toEqual([]);
    expect(partitioned.snoozed).toHaveLength(1);
    expect(partitioned.resolvedWakes).toEqual([]);
    act(() => clearCaseWake('alpha', 'wake-newer'));
  });
  it('does not reopen the detail when Back is pressed while a decision is pending', async () => {
    const awaiting = makeCase({ id: 'awaiting', title: 'Awaiting case' });
    const detail: Sdk.DaemonInboxCaseDetail = {
      case: awaiting,
      history: [
        {
          at: 1,
          state: 'awaiting_user',
          reason: 'ready',
          decisionId: 'd1',
        },
      ],
    };
    const pending = deferred<Sdk.DaemonInboxCase>();
    const decideInboxCase = vi.fn().mockReturnValue(pending.promise);
    const { client, getInboxCase, listInboxCases } = makeClient(
      [awaiting],
      { [awaiting.id]: detail },
      { decideInboxCase },
    );
    renderScheduler(client);
    await openCase('Awaiting case');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(decideInboxCase).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));
    expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull();
    await act(async () => {
      pending.resolve(awaiting);
    });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull(),
    );
    expect(getInboxCase).toHaveBeenCalledTimes(1);
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: /Awaiting case/ })).toBeTruthy();
  });

  it.each(['back', 'escape'] as const)(
    'ignores a late detail response after closing the case with %s',
    async (trigger) => {
      const awaiting = makeCase({ id: 'awaiting', title: 'Awaiting case' });
      const detail: Sdk.DaemonInboxCaseDetail = {
        case: awaiting,
        history: [
          {
            at: 1,
            state: 'awaiting_user',
            reason: 'ready',
            decisionId: 'd1',
          },
        ],
      };
      const pending = deferred<Sdk.DaemonInboxCaseDetail>();
      const getInboxCase = vi
        .fn()
        .mockResolvedValueOnce(detail)
        .mockReturnValueOnce(pending.promise);
      const { client, listInboxCases } = makeClient(
        [awaiting],
        { [awaiting.id]: detail },
        { getInboxCase },
      );
      const closeDetailRef: { current: (() => void) | null } = {
        current: null,
      };
      render(
        <I18nProvider language="en">
          <InboxScheduler
            client={client}
            open
            onOpen={vi.fn()}
            onEvents={vi.fn()}
            closeDetailRef={closeDetailRef}
          />
        </I18nProvider>,
      );
      await openCase('Awaiting case');
      expect(
        await screen.findByRole('button', { name: 'Approve' }),
      ).toBeTruthy();
      fireEvent.click(button('Refresh'));
      await waitFor(() => expect(getInboxCase).toHaveBeenCalledTimes(2));
      if (trigger === 'back') {
        fireEvent.click(screen.getByRole('button', { name: /^back$/i }));
      } else {
        act(() => closeDetailRef.current?.());
      }
      expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull();
      await act(async () => {
        pending.resolve({ case: awaiting, history: [] });
      });
      expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull();
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: /Awaiting case/ }),
        ).toBeTruthy(),
      );
      expect(listInboxCases).toHaveBeenCalledTimes(2);
    },
  );

  it('does not reopen a pending openCase detail after closing it', async () => {
    const alpha = makeCase({ id: 'alpha', title: 'Alpha case' });
    const beta = makeCase({ id: 'beta', title: 'Beta case' });
    const alphaDetail: Sdk.DaemonInboxCaseDetail = {
      case: alpha,
      history: [],
    };
    const betaDetail: Sdk.DaemonInboxCaseDetail = {
      case: beta,
      history: [],
    };
    const pendingBeta = deferred<Sdk.DaemonInboxCaseDetail>();
    const getInboxCase = vi.fn((id: string) =>
      id === 'alpha' ? Promise.resolve(alphaDetail) : pendingBeta.promise,
    );
    const { client } = makeClient(
      [alpha, beta],
      { alpha: alphaDetail, beta: betaDetail },
      { getInboxCase },
    );
    renderScheduler(client);
    await openCase('Alpha case');
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeTruthy();
    await openCase('Beta case');
    await waitFor(() => expect(getInboxCase).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));
    expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull();
    await act(async () => {
      pendingBeta.resolve(betaDetail);
    });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull(),
    );
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
});
