// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as Sdk from '@qwen-code/sdk/daemon';
import { useState } from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxScheduler } from './InboxScheduler';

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
    getInboxCase,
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
    await openCase('Stale case');
    expect(
      (
        (await screen.findByRole('button', {
          name: 'Approve',
        })) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(button('Reject').disabled).toBe(true);
    expect(button('Defer').disabled).toBe(true);
    expect(button('Cancel case').disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('Target session ID'), {
      target: { value: 's2' },
    });
    expect(button('Redirect and replan').disabled).toBe(false);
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
    expect(
      (
        (await screen.findByRole('button', {
          name: 'Approve',
        })) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(button('Reject').disabled).toBe(false);
    await openCase('Old settings case');
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Reject' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(button('Approve').disabled).toBe(true);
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
    fireEvent.click(button('Cases'));
    expect(button('Pause').disabled).toBe(false);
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
    fireEvent.change(screen.getByLabelText('Target session ID'), {
      target: { value: 's2' },
    });
    expect(button('Redirect and replan').disabled).toBe(false);
    expect(screen.queryByText(/Delivery is unconfirmed/)).toBeNull();
  });
});
