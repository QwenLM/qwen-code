// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonInboxAgentSettings,
  DaemonInboxAgentSettingsView,
  DaemonInboxCase,
  DaemonInboxCaseDetail,
} from '@qwen-code/sdk/daemon';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxScheduler } from './InboxScheduler';
import {
  PREFERENCE_SIGNALS_STORAGE_KEY,
  derivePreferenceSuggestions,
  recordPreferenceApproval,
} from './inbox-preference-suggestions';
import type { InboxDecisionSnapshot } from './use-inbox-decision-snapshot';

const CLIENT = {
  workspaceIds: ['alpha'],
  modelServiceIds: ['model1'],
};
const LEARNING = {
  maxEpisodes: 2000,
  retentionDays: 90,
  minPatternSupport: 5,
  minAgreementRate: 0.8,
};
const TURN_ERRORED_SNAPSHOT = [
  { id: 'ev-1', version: 'v1', kind: 'turn_errored', workspaceId: 'alpha' },
];

function makeSettings(
  overrides: Partial<DaemonInboxAgentSettings> = {},
): DaemonInboxAgentSettings {
  return {
    mode: 'assist',
    modelServiceId: 'model1',
    workspaceIds: ['alpha'],
    instructions: '',
    session: {
      strategy: 'prefer_existing',
      allowCreate: true,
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
    ...overrides,
  };
}

function makeView(
  revision = 1,
  settings: DaemonInboxAgentSettings = makeSettings(),
): DaemonInboxAgentSettingsView {
  return { revision, ...CLIENT, settings };
}

function makeCase(overrides: Partial<DaemonInboxCase> = {}): DaemonInboxCase {
  return {
    id: 'case-1',
    workspaceId: 'alpha',
    correlationKey: 'key:1',
    eventRefs: [{ id: 'ev-1', version: 'v1' }],
    policyIds: ['triage'],
    state: 'awaiting_user',
    title: 'Case 1',
    summary: 'Summary 1',
    revision: 3,
    attempts: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    decision: {
      id: 'dec-1',
      caseRevision: 3,
      settingsRevision: 1,
      action: 'create_session',
      reason: 'Reason 1',
      expectedOutcome: 'Outcome 1',
    },
    ...overrides,
  };
}

function resetPreferenceStorage() {
  window.localStorage.clear();
  window.dispatchEvent(
    new StorageEvent('storage', { key: PREFERENCE_SIGNALS_STORAGE_KEY }),
  );
  derivePreferenceSuggestions(makeSettings());
}

function storedEvents() {
  const raw = window.localStorage.getItem(PREFERENCE_SIGNALS_STORAGE_KEY);
  if (!raw) return [];
  return (JSON.parse(raw) as { events: unknown[] }).events;
}

function seedApprovals(count = 3, offset = 0) {
  for (let i = offset; i < offset + count; i += 1) {
    recordPreferenceApproval({
      workspaceId: 'alpha',
      caseId: `seed-${i}`,
      decisionId: `dec-${i}`,
      action: 'create_session',
      eventKind: 'turn_errored',
      approvedAt: 1_000 + i,
    });
  }
}

function makeClient(settings: DaemonInboxAgentSettings = makeSettings()) {
  const detail: DaemonInboxCaseDetail = { case: makeCase(), history: [] };
  return {
    getInboxAgentSettings: vi.fn(async () => makeView(1, settings)),
    getInboxAgentStatus: vi.fn(async () => ({
      mode: 'assist' as const,
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    })),
    listInboxCases: vi.fn(async () => ({ items: [] })),
    getInboxCase: vi.fn(async () => detail),
    decideInboxCase: vi.fn(async () => detail.case),
    updateInboxAgentSettings: vi.fn(async () => makeView(2, settings)),
    previewInboxAgent: vi.fn(async () => ({ matches: [] })),
    requestRest: vi.fn(
      async () =>
        ({
          ok: false,
          status: 404,
          json: async () => ({}),
        }) as Response,
    ),
  };
}

function inboxSnapshotResponse(events: unknown[]) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ events }),
  } as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function renderScheduler({
  client,
  cases,
}: {
  client: ReturnType<typeof makeClient>;
  cases: DaemonInboxCase[];
}) {
  const decisions: InboxDecisionSnapshot = {
    available: true,
    cases,
    refresh: vi.fn(),
    revalidate: vi.fn(),
  };
  render(
    <I18nProvider language="en">
      <InboxScheduler
        client={client as unknown as DaemonClient}
        open
        onOpen={vi.fn()}
        onEvents={vi.fn()}
        start="decisions"
        decisions={decisions}
      />
    </I18nProvider>,
  );
}

function openLearningSettings() {
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Sessions and limits' }));
  const summary = screen.getByText('Behavior learning', {
    selector: 'summary',
  });
  if (!summary.closest('details')?.open) fireEvent.click(summary);
}

async function approveCase(client: ReturnType<typeof makeClient>) {
  fireEvent.click(await screen.findByRole('button', { name: /Case 1/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(client.decideInboxCase).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(client.getInboxAgentStatus).toHaveBeenCalledTimes(2),
  );
}

describe('InboxScheduler learning-gated preference suggestions', () => {
  beforeEach(() => {
    resetPreferenceStorage();
  });

  afterEach(() => {
    cleanup();
    resetPreferenceStorage();
  });

  it('skips preference snapshot and writes when behavior learning is disabled', async () => {
    const client = makeClient(
      makeSettings({ learning: { ...LEARNING, enabled: false } }),
    );
    client.requestRest.mockResolvedValueOnce(
      inboxSnapshotResponse(TURN_ERRORED_SNAPSHOT),
    );
    renderScheduler({ client, cases: [makeCase()] });

    await approveCase(client);

    expect(client.decideInboxCase).toHaveBeenCalledTimes(1);
    expect(client.requestRest).not.toHaveBeenCalled();
    expect(storedEvents()).toEqual([]);
    expect(screen.queryByTestId('inbox-preference-suggestion-bar')).toBeNull();
    act(() => seedApprovals());
    expect(screen.queryByTestId('inbox-preference-suggestion-bar')).toBeNull();
  });

  it('honors configured minPatternSupport when behavior learning is enabled', async () => {
    const client = makeClient(
      makeSettings({ learning: { ...LEARNING, enabled: true } }),
    );
    client.requestRest.mockResolvedValueOnce(
      inboxSnapshotResponse(TURN_ERRORED_SNAPSHOT),
    );
    renderScheduler({ client, cases: [makeCase()] });

    await approveCase(client);

    await waitFor(() => expect(storedEvents()).toHaveLength(1));
    act(() => seedApprovals(2));
    expect(screen.queryByTestId('inbox-preference-suggestion-bar')).toBeNull();
    act(() => seedApprovals(2, 2));
    const bar = await screen.findByTestId('inbox-preference-suggestion-bar');
    expect(bar.textContent).toContain('Approved 5×');
  });

  it('drops a pending snapshot write after saving behavior learning off', async () => {
    const client = makeClient(
      makeSettings({ learning: { ...LEARNING, enabled: true } }),
    );
    const disabledView = makeView(
      2,
      makeSettings({ learning: { ...LEARNING, enabled: false } }),
    );
    client.updateInboxAgentSettings.mockResolvedValue(disabledView);
    const pendingSnapshot = deferred<Response>();
    client.requestRest.mockReturnValueOnce(pendingSnapshot.promise);
    renderScheduler({ client, cases: [makeCase()] });

    await approveCase(client);
    expect(client.requestRest).toHaveBeenCalledTimes(1);
    expect(storedEvents()).toEqual([]);

    openLearningSettings();
    const checkbox = screen.getByRole('checkbox', {
      name: 'Enable behavior learning',
    });
    expect(checkbox.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() =>
      expect(client.updateInboxAgentSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          settings: expect.objectContaining({
            learning: expect.objectContaining({ enabled: false }),
          }),
        }),
        expect.any(AbortSignal),
      ),
    );
    await waitFor(() =>
      expect(client.getInboxAgentStatus).toHaveBeenCalledTimes(3),
    );
    openLearningSettings();
    expect(
      screen
        .getByRole('checkbox', { name: 'Enable behavior learning' })
        .getAttribute('aria-checked'),
    ).toBe('false');

    await act(async () => {
      pendingSnapshot.resolve(inboxSnapshotResponse(TURN_ERRORED_SNAPSHOT));
      await pendingSnapshot.promise;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(storedEvents()).toEqual([]);
  });
});
