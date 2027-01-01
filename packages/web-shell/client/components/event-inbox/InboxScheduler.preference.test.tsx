// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonInboxAgentPolicy,
  DaemonInboxAgentSettings,
  DaemonInboxAgentSettingsView,
  DaemonInboxCase,
  DaemonInboxCaseDetail,
  DaemonInboxEvent,
} from '@qwen-code/sdk/daemon';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonTargetProvider,
  useDaemonTarget,
} from '../../config/daemon-target';
import { DaemonWorkspaceProvider } from '../../daemon/workspace/DaemonWorkspaceProvider';
import { I18nProvider } from '../../i18n';
import { InboxScheduler } from './InboxScheduler';
import {
  PREFERENCE_SIGNALS_STORAGE_KEY,
  buildDraftPolicyFromSuggestion,
  derivePreferenceSuggestions,
  preferenceStorageKey,
  recordPreferenceApproval,
} from './inbox-preference-suggestions';
import type { InboxDecisionSnapshot } from './use-inbox-decision-snapshot';

const CLIENT = {
  workspaceIds: ['alpha'],
  modelServiceIds: ['model1'],
};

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
  policies: DaemonInboxAgentPolicy[] = [],
): DaemonInboxAgentSettingsView {
  return {
    revision,
    ...CLIENT,
    settings: makeSettings({ policies }),
  };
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
  return (
    JSON.parse(raw) as {
      events: Array<{ eventKind: string; action: string; workspaceId: string }>;
    }
  ).events;
}

function seedApprovals() {
  for (let i = 0; i < 3; i += 1) {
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

function makeClient() {
  const detail: DaemonInboxCaseDetail = { case: makeCase(), history: [] };
  return {
    getInboxAgentSettings: vi.fn(async () => makeView()),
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
    updateInboxAgentSettings: vi.fn(async () => makeView()),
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
  events,
  onEvents = vi.fn(),
  onRefreshModels,
}: {
  client: ReturnType<typeof makeClient>;
  cases: DaemonInboxCase[];
  events?: DaemonInboxEvent[];
  onEvents?: ReturnType<typeof vi.fn>;
  onRefreshModels?: () => Promise<void>;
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
        onEvents={onEvents}
        onRefreshModels={onRefreshModels}
        start="decisions"
        decisions={decisions}
        events={events}
      />
    </I18nProvider>,
  );
  return { onEvents };
}

async function approveCase(client: ReturnType<typeof makeClient>) {
  fireEvent.click(await screen.findByRole('button', { name: /Case 1/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(client.decideInboxCase).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(client.getInboxAgentStatus).toHaveBeenCalledTimes(2),
  );
}

describe('InboxScheduler preference suggestions', () => {
  beforeEach(() => {
    resetPreferenceStorage();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetPreferenceStorage();
  });

  it('does not record an approval when no event snapshot is available', async () => {
    const client = makeClient();
    renderScheduler({ client, cases: [makeCase()] });

    await approveCase(client);

    expect(storedEvents()).toEqual([]);
  });

  it('records approvals from the daemon inbox event snapshot when no analysis events are passed', async () => {
    const client = makeClient();
    client.requestRest.mockResolvedValueOnce(
      inboxSnapshotResponse([
        {
          id: 'ev-1',
          version: 'v1',
          kind: 'turn_errored',
          workspaceId: 'alpha',
          summary: 'Turn failed',
          occurredAt: 1_000,
        },
      ]),
    );
    renderScheduler({ client, cases: [makeCase()] });

    await approveCase(client);

    expect(client.requestRest).toHaveBeenCalledWith(
      '/daemon/inbox',
      expect.objectContaining({ method: 'GET' }),
    );
    await waitFor(() =>
      expect(storedEvents()).toEqual([
        expect.objectContaining({
          workspaceId: 'alpha',
          eventKind: 'turn_errored',
          action: 'create_session',
        }),
      ]),
    );
  });

  it('prefers the live daemon inbox snapshot over a stale analysis snapshot', async () => {
    const client = makeClient();
    client.requestRest.mockResolvedValueOnce(
      inboxSnapshotResponse([
        {
          id: 'ev-1',
          version: 'v1',
          kind: 'turn_completed',
          workspaceId: 'alpha',
        },
      ]),
    );
    const staleEvents: DaemonInboxEvent[] = [
      {
        id: 'ev-1',
        version: 'v1',
        kind: 'turn_errored',
        workspaceId: 'alpha',
        summary: 'Turn failed',
        occurredAt: 1_000,
      },
    ];
    renderScheduler({ client, cases: [makeCase()], events: staleEvents });

    await approveCase(client);

    await waitFor(() =>
      expect(storedEvents()).toEqual([
        expect.objectContaining({ eventKind: 'turn_completed' }),
      ]),
    );
  });

  it('falls back to analysis events when the live inbox snapshot request rejects', async () => {
    const client = makeClient();
    client.requestRest.mockRejectedValueOnce(new Error('network down'));
    const events: DaemonInboxEvent[] = [
      {
        id: 'ev-1',
        version: 'v1',
        kind: 'turn_errored',
        workspaceId: 'alpha',
        summary: 'Turn failed',
        occurredAt: 1_000,
      },
    ];
    renderScheduler({ client, cases: [makeCase()], events });

    await approveCase(client);

    await waitFor(() =>
      expect(storedEvents()).toEqual([
        expect.objectContaining({ eventKind: 'turn_errored' }),
      ]),
    );
  });

  it('ignores malformed or invalid daemon inbox snapshots instead of guessing', async () => {
    const client = makeClient();
    client.requestRest.mockResolvedValueOnce(
      inboxSnapshotResponse([{ id: 'ev-1', kind: 'turn_errored' }]),
    );
    renderScheduler({ client, cases: [makeCase()] });

    await approveCase(client);

    expect(storedEvents()).toEqual([]);
  });

  it('does not record an approval for a stale version or a different workspace', async () => {
    const client = makeClient();
    const events: DaemonInboxEvent[] = [
      {
        id: 'ev-1',
        version: 'v0',
        kind: 'turn_errored',
        workspaceId: 'alpha',
        summary: 'Turn failed',
        occurredAt: 1_000,
      },
      {
        id: 'ev-1',
        version: 'v1',
        kind: 'turn_completed',
        workspaceId: 'beta',
        summary: 'Turn completed',
        occurredAt: 1_000,
      },
    ];
    renderScheduler({ client, cases: [makeCase()], events });

    await approveCase(client);

    expect(storedEvents()).toEqual([]);
  });

  it('records the uniquely matched event kind when workspace, id, and version align', async () => {
    const client = makeClient();
    const events: DaemonInboxEvent[] = [
      {
        id: 'ev-1',
        version: 'v0',
        kind: 'turn_completed',
        workspaceId: 'alpha',
        summary: 'Turn completed',
        occurredAt: 1_000,
      },
      {
        id: 'ev-1',
        version: 'v1',
        kind: 'turn_errored',
        workspaceId: 'alpha',
        summary: 'Turn failed',
        occurredAt: 1_000,
      },
    ];
    renderScheduler({ client, cases: [makeCase()], events });

    await approveCase(client);

    await waitFor(() =>
      expect(storedEvents()).toEqual([
        expect.objectContaining({
          workspaceId: 'alpha',
          eventKind: 'turn_errored',
          action: 'create_session',
        }),
      ]),
    );
  });

  it('does not record when matched refs disagree on the event kind', async () => {
    const client = makeClient();
    const mixedCase = makeCase({
      eventRefs: [
        { id: 'ev-1', version: 'v1' },
        { id: 'ev-2', version: 'v1' },
      ],
    });
    client.getInboxCase.mockResolvedValue({
      case: mixedCase,
      history: [],
    });
    const events: DaemonInboxEvent[] = [
      {
        id: 'ev-1',
        version: 'v1',
        kind: 'turn_errored',
        workspaceId: 'alpha',
        summary: 'Turn failed',
        occurredAt: 1_000,
      },
      {
        id: 'ev-2',
        version: 'v1',
        kind: 'permission_requested',
        workspaceId: 'alpha',
        summary: 'Permission required',
        occurredAt: 1_000,
      },
    ];
    renderScheduler({
      client,
      cases: [mixedCase],
      events,
    });

    await approveCase(client);

    expect(storedEvents()).toEqual([]);
  });

  it('does not carry a discarded save error into another review draft', async () => {
    seedApprovals();
    const client = makeClient();
    client.updateInboxAgentSettings.mockRejectedValueOnce({ status: 503 });
    renderScheduler({ client, cases: [] });
    const review = () => screen.findByRole('button', { name: 'Review draft' });
    fireEvent.click(await review());
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText(/Service temporarily unavailable/);
    vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: /Needs my decision/ }));
    const next = await review();
    expect(screen.queryByText(/Service temporarily unavailable/)).toBeNull();
    fireEvent.click(next);
    expect(screen.getByLabelText('Policy ID')).toBeTruthy();
    expect(screen.queryByText(/Service temporarily unavailable/)).toBeNull();
  });

  it('clears a previous save confirmation when opening a new review draft', async () => {
    seedApprovals();
    renderScheduler({ client: makeClient(), cases: [] });
    const review = () => screen.findByRole('button', { name: 'Review draft' });
    fireEvent.click(await review());
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText('Settings saved');
    fireEvent.click(await review());
    expect(screen.getByLabelText('Policy ID')).toBeTruthy();
    expect(screen.queryByText('Settings saved')).toBeNull();
  });

  it('keeps unsaved edits when Settings is clicked again from the review draft', async () => {
    seedApprovals();
    const client = makeClient();
    renderScheduler({ client, cases: [] });

    fireEvent.click(
      await screen.findByRole('button', { name: 'Review draft' }),
    );
    const tasks = screen.getByLabelText('Concurrent tasks') as HTMLInputElement;
    expect(tasks.value).toBe('3');
    expect((screen.getByLabelText('Policy ID') as HTMLInputElement).value).toBe(
      'pref-alpha-turn-errored-create-session',
    );

    fireEvent.change(tasks, { target: { value: '7' } });
    expect(tasks.value).toBe('7');

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(
      (screen.getByLabelText('Concurrent tasks') as HTMLInputElement).value,
    ).toBe('7');
    expect((screen.getByLabelText('Policy ID') as HTMLInputElement).value).toBe(
      'pref-alpha-turn-errored-create-session',
    );
  });

  it.each([false, true])(
    'discards only after a successful same-revision refresh (prefill: %s)',
    async (prefill) => {
      seedApprovals();
      const client = makeClient();
      renderScheduler({ client, cases: [] });
      const review = await screen.findByRole('button', {
        name: 'Review draft',
      });
      fireEvent.click(
        prefill ? review : screen.getByRole('button', { name: 'Settings' }),
      );
      const instructions = () =>
        screen.getAllByLabelText<HTMLTextAreaElement>('Instructions')[0]!;
      fireEvent.change(instructions(), { target: { value: 'draft' } });
      const refresh = screen.getByRole('button', { name: 'Refresh' });
      const confirm = vi
        .spyOn(window, 'confirm')
        .mockReturnValueOnce(false)
        .mockReturnValue(true);
      fireEvent.click(refresh);
      expect(client.getInboxAgentSettings).toHaveBeenCalledOnce();
      expect(instructions().value).toBe('draft');
      client.getInboxAgentSettings.mockRejectedValueOnce(
        prefill ? { status: 409 } : new Error('offline'),
      );
      fireEvent.click(refresh);
      await screen.findByText(/Request failed/);
      expect(instructions().value).toBe('draft');
      if (prefill) expect(screen.getByLabelText('Policy ID')).toBeTruthy();
      fireEvent.click(refresh);
      await waitFor(() => expect(instructions().value).toBe(''));
      expect(confirm).toHaveBeenCalledTimes(3);
      expect(screen.queryByLabelText('Policy ID')).toBeNull();
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Save settings' })
          .disabled,
      ).toBe(true);
      expect(client.updateInboxAgentSettings).not.toHaveBeenCalled();
    },
  );

  it('keeps the draft and original revision on cancelled or failed conflict reload', async () => {
    seedApprovals();
    const client = makeClient();
    client.updateInboxAgentSettings.mockRejectedValue({ status: 409 });
    renderScheduler({ client, cases: [] });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Review draft' }),
    );
    fireEvent.change(screen.getByLabelText('Concurrent tasks'), {
      target: { value: '7' },
    });
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const save = () =>
      fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    save();
    await waitFor(() =>
      expect(confirm).toHaveBeenCalledWith(
        expect.stringMatching(/discard.*reload.*cancel.*keep/i),
      ),
    );
    expect(client.getInboxAgentSettings).toHaveBeenCalledOnce();
    expect(client.updateInboxAgentSettings).toHaveBeenCalledOnce();
    client.getInboxAgentSettings.mockResolvedValue(makeView(2));
    client.getInboxAgentStatus.mockRejectedValueOnce(new Error('offline'));
    save();
    await screen.findByText(/Request failed/);
    expect(
      screen.getByLabelText<HTMLInputElement>('Concurrent tasks').value,
    ).toBe('7');
    expect(screen.getByLabelText('Policy ID')).toBeTruthy();
    save();
    await screen.findByText(/Changed elsewhere/);
    expect(client.updateInboxAgentSettings).toHaveBeenCalledTimes(3);
    expect(client.updateInboxAgentSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ revision: 1 }),
      expect.any(AbortSignal),
    );
    expect(screen.queryByLabelText('Policy ID')).toBeNull();
  });

  it('reloads the latest settings without re-appending the draft after a 409 conflict', async () => {
    vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
    seedApprovals();
    const client = makeClient();
    const draftPolicy = buildDraftPolicyFromSuggestion(
      derivePreferenceSuggestions(makeSettings())[0]!,
      [],
    );
    client.getInboxAgentSettings
      .mockResolvedValueOnce(makeView(1, []))
      .mockResolvedValueOnce(makeView(2, [draftPolicy]));
    client.updateInboxAgentSettings.mockRejectedValueOnce(
      Object.assign(new Error('conflict'), { status: 409 }),
    );
    renderScheduler({ client, cases: [] });

    fireEvent.click(
      await screen.findByRole('button', { name: 'Review draft' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() =>
      expect(client.updateInboxAgentSettings).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(client.getInboxAgentSettings).toHaveBeenCalledTimes(2),
    );
    await screen.findByText(
      'Changed elsewhere. Review the latest state before deciding.',
    );

    const policyIds = screen
      .getAllByLabelText('Policy ID')
      .map((input) => (input as HTMLInputElement).value);
    expect(policyIds).toEqual([draftPolicy.id]);
    expect(
      (
        screen.getByRole('button', {
          name: 'Save settings',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(screen.queryByText(/Unsaved changes/)).toBeNull();
  });

  it('keeps the review draft and edits across manual reanalysis after a stale preview', async () => {
    seedApprovals();
    const client = makeClient();
    client.previewInboxAgent.mockRejectedValueOnce(
      Object.assign(new Error('stale event'), { status: 409 }),
    );
    const v1: DaemonInboxEvent = {
      id: 'ev-1',
      version: 'v1',
      kind: 'turn_errored',
      workspaceId: 'alpha',
      summary: 'Turn failed',
      occurredAt: 1,
    };
    function Harness() {
      const [open, setOpen] = useState(true);
      const [events, setEvents] = useState<DaemonInboxEvent[]>([v1]);
      const decisions: InboxDecisionSnapshot = {
        available: true,
        cases: [],
        refresh: vi.fn(),
        revalidate: vi.fn(),
      };
      return (
        <>
          <I18nProvider language="en">
            <InboxScheduler
              client={client as unknown as DaemonClient}
              open={open}
              onOpen={setOpen}
              onEvents={vi.fn()}
              decisions={decisions}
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

    fireEvent.click(
      await screen.findByRole('button', { name: 'Review draft' }),
    );
    expect((screen.getByLabelText('Policy ID') as HTMLInputElement).value).toBe(
      'pref-alpha-turn-errored-create-session',
    );
    fireEvent.change(screen.getByLabelText('Policy name'), {
      target: { value: 'My draft' },
    });
    fireEvent.change(screen.getByLabelText('Concurrent tasks'), {
      target: { value: '7' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Preview matches' }));
    await screen.findByText(/Switch to Manual and run analysis again/);
    expect((screen.getByLabelText('Policy ID') as HTMLInputElement).value).toBe(
      'pref-alpha-turn-errored-create-session',
    );
    expect(
      (screen.getByLabelText('Policy name') as HTMLInputElement).value,
    ).toBe('My draft');
    expect(
      (screen.getByLabelText('Concurrent tasks') as HTMLInputElement).value,
    ).toBe('7');

    fireEvent.click(screen.getByRole('button', { name: 'Manual' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update evidence' }));
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect((screen.getByLabelText('Policy ID') as HTMLInputElement).value).toBe(
      'pref-alpha-turn-errored-create-session',
    );
    expect(
      (screen.getByLabelText('Policy name') as HTMLInputElement).value,
    ).toBe('My draft');
    expect(
      (screen.getByLabelText('Concurrent tasks') as HTMLInputElement).value,
    ).toBe('7');

    fireEvent.click(screen.getByRole('button', { name: 'Preview matches' }));
    await waitFor(() =>
      expect(client.previewInboxAgent).toHaveBeenLastCalledWith(
        {
          settings: expect.objectContaining({
            limits: expect.objectContaining({ maxConcurrentTasks: 7 }),
            policies: expect.arrayContaining([
              expect.objectContaining({
                id: 'pref-alpha-turn-errored-create-session',
                name: 'My draft',
              }),
            ]),
          }),
          eventRefs: [{ id: 'ev-1', version: 'v2' }],
        },
        expect.any(AbortSignal),
      ),
    );
  });

  it('does not wait for the preference snapshot before submitting an approval', async () => {
    const client = makeClient();
    const pending = deferred<Response>();
    client.requestRest.mockReturnValueOnce(pending.promise);
    renderScheduler({ client, cases: [makeCase()] });

    await approveCase(client);

    expect(client.requestRest).toHaveBeenCalledTimes(1);
    expect(storedEvents()).toEqual([]);
    pending.resolve({
      ok: false,
      status: 504,
      json: async () => ({}),
    } as Response);
    await waitFor(() => expect(storedEvents()).toEqual([]));
  });

  it('skips the preference snapshot for ineligible actions', async () => {
    const client = makeClient();
    const archiveCase = makeCase({
      decision: {
        id: 'dec-1',
        caseRevision: 3,
        settingsRevision: 1,
        action: 'archive_session',
        targetSessionId: 'session-1',
        reason: 'Reason 1',
        expectedOutcome: 'Outcome 1',
      },
    });
    client.getInboxCase.mockResolvedValue({
      case: archiveCase,
      history: [],
    });
    renderScheduler({ client, cases: [archiveCase] });

    await approveCase(client);

    expect(client.decideInboxCase).toHaveBeenCalledTimes(1);
    expect(client.requestRest).not.toHaveBeenCalled();
    expect(storedEvents()).toEqual([]);
  });

  it('only suggests for currently available workspaces and recomputes when availability changes', async () => {
    seedApprovals();
    const client = makeClient();
    const unavailable: DaemonInboxAgentSettingsView = {
      ...makeView(),
      workspaceIds: ['beta'],
    };
    client.getInboxAgentSettings
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValueOnce(makeView());
    renderScheduler({ client, cases: [] });

    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Settings' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(screen.queryByTestId('inbox-preference-suggestion-bar')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() =>
      expect(
        screen.getByTestId('inbox-preference-suggestion-bar'),
      ).toBeTruthy(),
    );
    expect(client.getInboxAgentSettings).toHaveBeenCalledTimes(2);
  });

  it('disables suggestion actions while a refresh is in flight', async () => {
    seedApprovals();
    const client = makeClient();
    renderScheduler({ client, cases: [] });

    await waitFor(() =>
      expect(
        (
          screen.getByRole('button', {
            name: 'Review draft',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    const pending = deferred<DaemonInboxAgentSettingsView>();
    client.getInboxAgentSettings.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() =>
      expect(
        (
          screen.getByRole('button', {
            name: 'Review draft',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true),
    );
    expect(
      (screen.getByRole('button', { name: 'Not now' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Review draft' }));
    expect(screen.queryByLabelText('Policy ID')).toBeNull();

    pending.resolve(makeView(2));
    await waitFor(() =>
      expect(
        (
          screen.getByRole('button', {
            name: 'Review draft',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Review draft' }));
    expect((screen.getByLabelText('Policy ID') as HTMLInputElement).value).toBe(
      'pref-alpha-turn-errored-create-session',
    );
  });

  it('isolates approvals and dismissals between hosts sharing the same workspace id', async () => {
    const originalHref = window.location.href;
    window.history.replaceState(
      null,
      '',
      '/?daemon=https%3A%2F%2Fa.example&fanout=https%3A%2F%2Fb.example',
    );
    const originA = 'https://a.example';
    const originB = 'https://b.example';
    const clientA = makeClient();
    clientA.requestRest.mockResolvedValue(
      inboxSnapshotResponse([
        {
          id: 'ev-1',
          version: 'v1',
          kind: 'turn_errored',
          workspaceId: 'alpha',
        },
      ]),
    );
    const clientB = makeClient();
    const onOpen = vi.fn();
    const onEvents = vi.fn();
    function Harness() {
      const { activeOrigin, focusHost } = useDaemonTarget();
      const client = activeOrigin === originA ? clientA : clientB;
      return (
        <>
          <button type="button" onClick={() => focusHost({ origin: originA })}>
            Focus A
          </button>
          <button type="button" onClick={() => focusHost({ origin: originB })}>
            Focus B
          </button>
          <I18nProvider language="en">
            <InboxScheduler
              key={activeOrigin}
              client={client as unknown as DaemonClient}
              open
              onOpen={onOpen}
              onEvents={onEvents}
              start="decisions"
              decisions={{
                available: true,
                cases: [makeCase()],
                refresh: vi.fn(),
                revalidate: vi.fn(),
              }}
            />
          </I18nProvider>
        </>
      );
    }
    try {
      render(
        <DaemonTargetProvider>
          <Harness />
        </DaemonTargetProvider>,
      );
      await approveCase(clientA);
      await waitFor(() => {
        const raw = window.localStorage.getItem(preferenceStorageKey(originA));
        expect(raw).not.toBeNull();
        const parsed = JSON.parse(raw!) as { events: unknown[] };
        expect(parsed.events).toHaveLength(1);
      });
      expect(
        window.localStorage.getItem(PREFERENCE_SIGNALS_STORAGE_KEY),
      ).toBeNull();

      act(() => {
        for (let i = 1; i < 3; i += 1) {
          recordPreferenceApproval(
            {
              workspaceId: 'alpha',
              caseId: `seed-a-${i}`,
              decisionId: `dec-seed-a-${i}`,
              action: 'create_session',
              eventKind: 'turn_errored',
              approvedAt: 2_000 + i,
            },
            originA,
          );
        }
      });
      const barA = await screen.findByTestId('inbox-preference-suggestion-bar');
      expect(barA.textContent).toContain('Approved 3×');

      fireEvent.click(screen.getByRole('button', { name: 'Focus B' }));
      await waitFor(() =>
        expect(clientB.getInboxAgentSettings).toHaveBeenCalled(),
      );
      expect(
        screen.queryByTestId('inbox-preference-suggestion-bar'),
      ).toBeNull();
      expect(
        window.localStorage.getItem(preferenceStorageKey(originB)),
      ).toBeNull();

      act(() => {
        for (let i = 0; i < 3; i += 1) {
          recordPreferenceApproval(
            {
              workspaceId: 'alpha',
              caseId: `seed-b-${i}`,
              decisionId: `dec-seed-b-${i}`,
              action: 'create_session',
              eventKind: 'turn_errored',
              approvedAt: 3_000 + i,
            },
            originB,
          );
        }
      });
      const barB = await screen.findByTestId('inbox-preference-suggestion-bar');
      expect(barB.textContent).toContain('Approved 3×');
      fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
      await waitFor(() =>
        expect(
          screen.queryByTestId('inbox-preference-suggestion-bar'),
        ).toBeNull(),
      );

      fireEvent.click(screen.getByRole('button', { name: 'Focus A' }));
      const restoredBarA = await screen.findByTestId(
        'inbox-preference-suggestion-bar',
      );
      expect(restoredBarA.textContent).toContain('Approved 3×');
      const rawB = window.localStorage.getItem(preferenceStorageKey(originB));
      const parsedB = JSON.parse(rawB!) as { dismissed: unknown[] };
      expect(parsedB.dismissed.length).toBeGreaterThan(0);
    } finally {
      window.history.replaceState(null, '', originalHref);
    }
  });

  it('guards Events and Learning tabs from a dirty settings draft', async () => {
    const client = makeClient();
    (client as unknown as { inboxLearning: unknown }).inboxLearning = {
      listInboxProposals: vi.fn(async () => ({ items: [] })),
    };
    const { onEvents } = renderScheduler({ client, cases: [] });
    const settings = await screen.findByRole('button', {
      name: 'Settings',
      exact: true,
    });
    await waitFor(() => expect(settings.matches(':disabled')).toBe(false));
    fireEvent.click(settings);
    const instructions = () =>
      screen.getByLabelText<HTMLTextAreaElement>('Instructions');
    fireEvent.change(instructions(), { target: { value: 'draft' } });
    await waitFor(() =>
      expect(screen.getByText(/Unsaved changes/)).toBeTruthy(),
    );
    const learning = await screen.findByTestId('inbox-scheduler-tab-learning');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(screen.getByTestId('event-inbox-view-events'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onEvents).not.toHaveBeenCalled();
    expect(instructions().value).toBe('draft');
    fireEvent.click(learning);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(instructions().value).toBe('draft');
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByTestId('event-inbox-view-events'));
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(onEvents).toHaveBeenCalledOnce();
    fireEvent.click(learning);
    expect(confirm).toHaveBeenCalledTimes(4);
    await waitFor(() =>
      expect(screen.queryByTestId('inbox-scheduler-settings-panel')).toBeNull(),
    );
  });

  it('reloads settings without confirmation when Pause hits a 409 conflict', async () => {
    const client = makeClient();
    let settingsCalls = 0;
    client.getInboxAgentSettings.mockImplementation(async () => {
      settingsCalls += 1;
      return makeView(settingsCalls);
    });
    client.updateInboxAgentSettings.mockRejectedValueOnce({ status: 409 });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderScheduler({ client, cases: [] });
    const pause = await screen.findByRole('button', { name: 'Pause' });
    await waitFor(() => expect(pause.matches(':disabled')).toBe(false));
    await act(async () => {
      fireEvent.click(pause);
    });
    await screen.findByText(
      'Changed elsewhere. Review the latest state before deciding.',
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(client.getInboxAgentSettings).toHaveBeenCalledTimes(2);
  });

  it('refreshes models before reloading settings from the daemon', async () => {
    const client = makeClient();
    let settingsCalls = 0;
    client.getInboxAgentSettings.mockImplementation(async () => {
      settingsCalls += 1;
      return settingsCalls === 1
        ? makeView()
        : {
            ...makeView(2),
            settings: makeSettings({ instructions: 'refreshed' }),
          };
    });
    const gate = deferred<void>();
    const onRefreshModels = vi.fn(() => gate.promise);
    renderScheduler({ client, cases: [], onRefreshModels });
    const settings = await screen.findByRole('button', {
      name: 'Settings',
      exact: true,
    });
    await waitFor(() => expect(settings.matches(':disabled')).toBe(false));
    fireEvent.click(settings);
    await waitFor(() =>
      expect(screen.getByLabelText('Instructions')).toBeTruthy(),
    );
    fireEvent.click(screen.getByText('Can’t find a model?'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));
      await Promise.resolve();
    });
    expect(onRefreshModels).toHaveBeenCalledOnce();
    expect(client.getInboxAgentSettings).toHaveBeenCalledTimes(1);
    await act(async () => {
      gate.resolve();
    });
    await waitFor(() =>
      expect(client.getInboxAgentSettings).toHaveBeenCalledTimes(2),
    );
    fireEvent.mouseDown(
      screen.getByRole('tab', { name: 'Project access and instructions' }),
      { button: 0 },
    );
    await waitFor(() =>
      expect(
        (screen.getByLabelText('Instructions') as HTMLTextAreaElement).value,
      ).toBe('refreshed'),
    );
  });

  it('clears a discarded prefill so Refresh applies settings without discardDraft', async () => {
    seedApprovals();
    const client = makeClient();
    let settingsCalls = 0;
    client.getInboxAgentSettings.mockImplementation(async () => {
      settingsCalls += 1;
      return settingsCalls === 1
        ? makeView(1, [])
        : {
            ...makeView(2),
            settings: makeSettings({ instructions: 'server update' }),
          };
    });
    renderScheduler({ client, cases: [] });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Review draft' }),
    );
    expect((screen.getByLabelText('Policy ID') as HTMLInputElement).value).toBe(
      'pref-alpha-turn-errored-create-session',
    );
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(confirm).toHaveBeenCalledWith('Discard unsaved settings?');
    expect(screen.queryByLabelText('Policy ID')).toBeNull();
    fireEvent.mouseDown(
      screen.getByRole('tab', { name: 'Project access and instructions' }),
      { button: 0 },
    );
    const statusGate =
      deferred<Awaited<ReturnType<typeof client.getInboxAgentStatus>>>();
    client.getInboxAgentStatus.mockImplementationOnce(() => statusGate.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() =>
      expect(client.getInboxAgentSettings).toHaveBeenCalledTimes(2),
    );
    expect(
      (screen.getByLabelText('Instructions') as HTMLTextAreaElement).value,
    ).toBe('server update');
    await act(async () => {
      statusGate.resolve({
        mode: 'assist',
        queued: 0,
        running: 0,
        callsLastHour: 0,
        createdLastDay: 0,
      });
    });
    await waitFor(() =>
      expect(client.getInboxAgentStatus).toHaveBeenCalledTimes(2),
    );
  });

  it('keeps the selected settings section after a confirmed Refresh discard', async () => {
    const client = makeClient();
    renderScheduler({ client, cases: [] });
    const settings = await screen.findByRole('button', {
      name: 'Settings',
      exact: true,
    });
    await waitFor(() => expect(settings.matches(':disabled')).toBe(false));
    fireEvent.click(settings);
    fireEvent.mouseDown(
      screen.getByRole('tab', { name: 'Sessions and limits' }),
      { button: 0 },
    );
    fireEvent.change(screen.getByLabelText('Concurrent tasks'), {
      target: { value: '7' },
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() =>
      expect(
        screen.getByLabelText<HTMLInputElement>('Concurrent tasks').value,
      ).toBe('3'),
    );
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Sessions and limits',
    );
    expect(client.getInboxAgentSettings).toHaveBeenCalledTimes(2);
  });

  it('guards dirty drafts on Refresh models across same and newer revisions', async () => {
    const client = makeClient();
    client.getInboxAgentSettings
      .mockResolvedValueOnce(makeView(1))
      .mockResolvedValueOnce(makeView(1))
      .mockResolvedValue(makeView(2));
    const onRefreshModels = vi.fn(async () => {});
    renderScheduler({ client, cases: [], onRefreshModels });
    const settings = await screen.findByRole('button', {
      name: 'Settings',
      exact: true,
    });
    await waitFor(() => expect(settings.matches(':disabled')).toBe(false));
    fireEvent.click(settings);
    fireEvent.click(await screen.findByRole('radio', { name: 'Off' }));
    const checkedMode = (name: string) =>
      screen.getByRole('radio', { name, checked: true });
    fireEvent.click(screen.getByText('Can’t find a model?'));
    const refreshModels = () =>
      screen.getByRole<HTMLButtonElement>('button', {
        name: 'Refresh models',
      });
    const ready = () =>
      waitFor(() => expect(refreshModels().matches(':disabled')).toBe(false));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(refreshModels());
    await ready();
    expect(client.getInboxAgentSettings).toHaveBeenCalledTimes(2);
    expect(checkedMode('Off')).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    client.getInboxAgentSettings.mockRejectedValueOnce({ status: 409 });
    fireEvent.click(refreshModels());
    await screen.findByText(/Request failed/);
    await ready();
    expect(client.getInboxAgentSettings).toHaveBeenCalledTimes(3);
    expect(confirm).not.toHaveBeenCalled();
    expect(checkedMode('Off')).toBeTruthy();
    fireEvent.click(refreshModels());
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    await ready();
    expect(confirm).toHaveBeenCalledWith('Discard unsaved settings?');
    expect(checkedMode('Off')).toBeTruthy();
    expect(
      await screen.findByText(
        'Changed elsewhere. Review the latest state before deciding.',
      ),
    ).toBeTruthy();
    confirm.mockReturnValue(true);
    client.getInboxAgentStatus.mockRejectedValueOnce({ status: 503 });
    fireEvent.click(refreshModels());
    await screen.findByText(/Request failed/);
    await ready();
    expect(checkedMode('Off')).toBeTruthy();
    expect(screen.getByText(/Unsaved changes/)).toBeTruthy();
    fireEvent.click(refreshModels());
    await waitFor(() =>
      expect(checkedMode('Require confirmation')).toBeTruthy(),
    );
    expect(screen.queryByText(/Unsaved changes/)).toBeNull();
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(onRefreshModels).toHaveBeenCalledTimes(5);
    expect(client.updateInboxAgentSettings).not.toHaveBeenCalled();
  });

  it('scopes embedded-shell signals to the workspace provider baseUrl without a daemon target provider', async () => {
    const embedded = 'https://embedded.example';
    const client = makeClient();
    client.requestRest.mockResolvedValueOnce(
      inboxSnapshotResponse([
        {
          id: 'ev-1',
          version: 'v1',
          kind: 'turn_errored',
          workspaceId: 'alpha',
        },
      ]),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input) => {
        const path = new URL(String(input), window.location.origin).pathname;
        if (path === '/capabilities') {
          return Response.json({ qwenCodeVersion: '0.31.0', features: [] });
        }
        return Response.json({});
      }),
    );
    try {
      render(
        <DaemonWorkspaceProvider baseUrl={embedded}>
          <I18nProvider language="en">
            <InboxScheduler
              client={client as unknown as DaemonClient}
              open
              onOpen={vi.fn()}
              onEvents={vi.fn()}
              start="decisions"
              decisions={{
                available: true,
                cases: [makeCase()],
                refresh: vi.fn(),
                revalidate: vi.fn(),
              }}
            />
          </I18nProvider>
        </DaemonWorkspaceProvider>,
      );

      await approveCase(client);

      await waitFor(() => {
        const raw = window.localStorage.getItem(preferenceStorageKey(embedded));
        expect(raw).not.toBeNull();
        const parsed = JSON.parse(raw!) as { events: unknown[] };
        expect(parsed.events).toHaveLength(1);
      });
      expect(
        window.localStorage.getItem(PREFERENCE_SIGNALS_STORAGE_KEY),
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
