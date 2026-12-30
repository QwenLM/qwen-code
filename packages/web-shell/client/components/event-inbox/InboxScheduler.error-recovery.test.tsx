// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as Sdk from '@qwen-code/sdk/daemon';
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
  button,
  decision,
  deferred,
  makeCase,
  makeClient,
  makeSettingsDirty,
  openCase,
  renderScheduler,
  settings,
  view,
} from './InboxScheduler.test-helpers';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('InboxScheduler error recovery', () => {
  it('waits to restore focus until the document regains focus', async () => {
    const { client } = makeClient([]);
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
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
    await screen.findByRole('button', { name: 'Save settings', exact: true });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(hasFocus).toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
    expect(screen.getByTestId('inbox-scheduler-settings-panel')).not.toBe(
      document.activeElement,
    );
    hasFocus.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    const panel = screen.getByTestId('inbox-scheduler-settings-panel');
    await waitFor(() => expect(document.activeElement).toBe(panel));
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(document.activeElement).toBe(document.body);
  });

  it('clears a detail error when re-check succeeds', async () => {
    const item = makeCase({
      id: 'done',
      title: 'Done PR',
      decision: { ...decision, id: 'dec-done' },
    });
    const detail: Sdk.DaemonInboxCaseDetail = {
      case: item,
      history: [
        {
          at: 1,
          state: 'awaiting_user',
          reason: 'receipt_unknown',
          decisionId: 'dec-done',
        },
      ],
    };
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
    await openCase('Done PR');
    await screen.findByTestId('inbox-case-outcome-card');
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    getInboxCase.mockRejectedValueOnce(new Error('offline'));
    makeSettingsDirty();
    fireEvent.click(button('Save settings'));
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
    await waitFor(() => expect(button('Re-check status').disabled).toBe(false));
    const pending = deferred<Sdk.DaemonInboxCaseDetail>();
    getInboxCase.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Re-check status' }));
    await waitFor(() => expect(getInboxCase).toHaveBeenCalledTimes(3));
    await act(async () => {
      pending.resolve(detail);
    });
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
  });

  it('keeps the list retry error when retrying the list fails again', async () => {
    const running = makeCase({
      id: 'running',
      state: 'running',
      title: 'Running task',
    });
    const { client, listInboxCases, updateInboxAgentSettings } = makeClient([
      running,
    ]);
    updateInboxAgentSettings.mockResolvedValueOnce({ ...view, revision: 2 });
    renderScheduler(client);
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    fireEvent.click(button('In progress'));
    expect(await screen.findByText('Running task')).toBeTruthy();
    fireEvent.click(button('Settings'));
    listInboxCases.mockRejectedValueOnce(new Error('offline'));
    makeSettingsDirty();
    fireEvent.click(button('Save settings'));
    expect(await screen.findByText('Settings saved')).toBeTruthy();
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    listInboxCases.mockRejectedValueOnce(new Error('still offline'));
    fireEvent.click(screen.getByTestId('event-inbox-scheduler-list-retry'));
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    expect(screen.getByText('Settings saved')).toBeTruthy();
    expect(
      screen.getByText('Request failed. Refresh to check the current state.'),
    ).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
    expect(updateInboxAgentSettings).toHaveBeenCalledTimes(1);
  });

  it('keeps the snapshot retry error when status fails after a detail failure', async () => {
    const awaiting = makeCase({ id: 'awaiting', title: 'Awaiting case' });
    const detail: Sdk.DaemonInboxCaseDetail = {
      case: awaiting,
      history: [],
    };
    const {
      client,
      getInboxAgentStatus,
      getInboxCase,
      updateInboxAgentSettings,
    } = makeClient([awaiting], { [awaiting.id]: detail });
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
      cases: [awaiting],
      available: true,
      refresh,
      revalidate,
      ...over,
    });
    const renderWith = (decisions: InboxDecisionSnapshot) => (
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
    const { rerender } = render(renderWith(snapshot()));
    await openCase('Awaiting case');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^back$/i })).toBeTruthy(),
    );
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    getInboxCase.mockRejectedValueOnce(new Error('offline'));
    makeSettingsDirty();
    fireEvent.click(button('Save settings'));
    expect(await screen.findByText('Settings saved')).toBeTruthy();
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    rerender(renderWith(snapshot({ cases: [], reason: 'failed' })));
    await waitFor(() =>
      expect(screen.getByTestId('event-inbox-scheduler-retry')).toBeTruthy(),
    );
    expect(screen.queryByTestId('event-inbox-scheduler-list-retry')).toBeNull();
    const statusCalls = getInboxAgentStatus.mock.calls.length;
    getInboxAgentStatus.mockRejectedValueOnce(new Error('still offline'));
    fireEvent.click(screen.getByTestId('event-inbox-scheduler-retry'));
    await waitFor(() =>
      expect(getInboxAgentStatus).toHaveBeenCalledTimes(statusCalls + 1),
    );
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    expect(revalidate).not.toHaveBeenCalled();
    expect(screen.getByText('Settings saved')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
    expect(screen.queryByTestId('event-inbox-scheduler-list-retry')).toBeNull();
    rerender(renderWith(snapshot({ reason: undefined })));
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));
    expect(
      screen.getByText('Request failed. Refresh to check the current state.'),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
  });

  it('replaces a detail error when a list retry fails instead', async () => {
    const running = makeCase({
      id: 'running',
      state: 'running',
      title: 'Running task',
    });
    const detail: Sdk.DaemonInboxCaseDetail = { case: running, history: [] };
    const { client, getInboxCase, listInboxCases, updateInboxAgentSettings } =
      makeClient([running], { [running.id]: detail });
    updateInboxAgentSettings.mockResolvedValueOnce({ ...view, revision: 2 });
    renderScheduler(client);
    await waitFor(() => expect(button('In progress').disabled).toBe(false));
    fireEvent.click(button('In progress'));
    expect(await screen.findByText('Running task')).toBeTruthy();
    await openCase('Running task');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^back$/i })).toBeTruthy(),
    );
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    getInboxCase.mockRejectedValueOnce(new Error('offline'));
    makeSettingsDirty();
    fireEvent.click(button('Save settings'));
    expect(await screen.findByText('Settings saved')).toBeTruthy();
    expect(
      await screen.findByText(
        'Request failed. Refresh to check the current state.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    listInboxCases.mockRejectedValueOnce(new Error('still offline'));
    fireEvent.click(screen.getByTestId('event-inbox-scheduler-list-retry'));
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    expect(screen.getByText('Settings saved')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));
    expect(
      screen.getByText('Request failed. Refresh to check the current state.'),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-scheduler-list-retry')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
  });
});
