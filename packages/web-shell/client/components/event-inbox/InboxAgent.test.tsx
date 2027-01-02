// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as rtl from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as Sdk from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { InboxAgent, useInboxAgent } from './InboxAgent';
const { act, cleanup, fireEvent, render, screen, waitFor, within } = rtl;
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const WS: Sdk.DaemonWorkspaceCapability[] = [
  { id: 'ws-1', cwd: '/repo/alpha', primary: true, trusted: true },
  { id: 'ws-untrusted', cwd: '/repo/beta', primary: false, trusted: false },
];
const T0 = 1_700_000_000_000;
const BASE_ID = {
  workspaceId: 'ws-1',
  sessionId: 'sess-1',
  eventId: 'evt-1',
  eventVersion: 'v1',
};
const mkAudit = (
  o: Partial<Sdk.DaemonInboxAuditEntry> = {},
): Sdk.DaemonInboxAuditEntry => ({
  executionId: 'exec-1',
  actionId: 'act-clean',
  kind: 'archive_session',
  title: 'Archive merged PR #101',
  status: 'succeeded',
  executedAt: T0,
  canUndo: true,
  ...BASE_ID,
  ...o,
});
const mkAct = (
  o: Partial<Sdk.DaemonInboxProposedAction> = {},
): Sdk.DaemonInboxProposedAction => ({
  actionId: 'act-clean',
  kind: 'archive_session',
  risk: 'low',
  title: 'Archive merged PR #101',
  reason: 'PR #101 is merged and session has been idle.',
  executable: true,
  ...BASE_ID,
  ...o,
});
const mkAnalysis = (
  o: Partial<Sdk.DaemonInboxAnalysis> = {},
): Sdk.DaemonInboxAnalysis => {
  const prev = 'Inspect failing shard for PR #102. <script>alert(1)</script>';
  const no = { executable: false };
  const s = (n: number) => ({ sessionId: `sess-${n}`, eventId: `evt-${n}` });
  const evs: Array<[string, string, string, string, number, string?]> = [
    ['evt-1', 'pr_merged_cleanup', 'sess-1', 'PR #101 merged', 0],
    ['evt-2', 'pr_attention', 'sess-2', 'PR #102 CI failed', 1000],
    ['evt-3', 'permission_requested', 'sess-3', 'Needs shell approval', 2000],
    [
      'evt-4',
      'permission_requested',
      'sess-4',
      'Untrusted workspace prompt',
      3000,
      'ws-untrusted',
    ],
  ];
  type Kind = Sdk.DaemonInboxProposedAction['kind'];
  type Risk = Sdk.DaemonInboxProposedAction['risk'];
  const a = (
    actionId: string,
    kind: Kind,
    risk: Risk,
    title: string,
    x: Partial<Sdk.DaemonInboxProposedAction>,
  ) => mkAct({ actionId, kind, risk, title, ...x });
  const pbX = { ...s(2), playbookId: 'pr-ci-fix', promptPreview: prev };
  const e3 = { ...s(3), ...no };
  const uX = { ...s(4), ...no, workspaceId: 'ws-untrusted' };
  const actions = [
    mkAct(),
    a(
      'act-playbook',
      'dispatch_playbook',
      'medium',
      'Fix PR #102 flaky CI',
      pbX,
    ),
    a('act-escalate', 'escalate_human', 'high', 'Approve deploy', e3),
    a(
      'act-escalate-untrusted',
      'escalate_human',
      'high',
      'Untrusted alert',
      uX,
    ),
    a('act-defer', 'defer', 'low', 'Wait build', { ...no, eventId: 'evt-2' }),
  ];
  const events = evs.map(
    ([id, kind, sessionId, summary, off, ws = 'ws-1']) => ({
      id,
      version: 'v1',
      kind,
      workspaceId: ws,
      sessionId,
      summary,
      occurredAt: T0 + off,
      ...(id === 'evt-3'
        ? { eventNumber: 42 }
        : id === 'evt-2'
          ? { eventNumber: 43 }
          : {}),
    }),
  );
  const g = {
    title: 'Build error',
    reason: 'Needs check',
    disposition: 'human' as const,
    eventIds: ['evt-3'],
  };
  return {
    answer: 'Prepared an action plan for 4 inbox events.',
    groups: [g],
    events,
    stats: {
      totalEvents: 14,
      clusteredCount: 5,
      autoCleanCandidates: 3,
      suppressedActiveCount: 2,
    },
    actions,
    ...o,
  };
};
function mkClient(o: Record<string, unknown> = {}) {
  const data = {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Readonly session transcript body' },
  };
  const getSessionTranscriptPage = vi.fn().mockResolvedValue({
    events: [{ type: 'session_update', data }],
    hasMore: false,
  });
  return {
    getInboxAgent: vi.fn(),
    analyzeInbox: vi.fn(),
    executeInboxActions: vi.fn(),
    undoInboxAction: vi.fn(),
    workspaceById: vi.fn(() => ({ getSessionTranscriptPage })),
    getSessionTranscriptPage,
    ...o,
  };
}
const mkInit = (o: Partial<Sdk.DaemonInboxAgentState> = {}) => ({
  models: [
    { id: 'model-a', label: 'Model A' },
    { id: 'model-b', label: 'Model B' },
  ],
  messages: [],
  append: vi.fn(),
  replace: vi.fn(),
  mergeAudit: vi.fn(),
  ...o,
});
const wrap = (client: unknown, initial: ReturnType<typeof mkInit>) => (
  <I18nProvider language="en">
    <InboxAgent
      client={client as Sdk.DaemonClient}
      initial={initial}
      workspaces={WS}
      narrow={false}
      onClose={vi.fn()}
    />
  </I18nProvider>
);
const byId = (id: string) => screen.getByTestId(id);
const qId = (id: string) => screen.queryByTestId(id);
const btnById = (id: string) => byId(id) as HTMLButtonElement;
const btn = (name: string | RegExp) =>
  screen.getByRole('button', { name }) as HTMLButtonElement;
const v = (id: string) => byId(id).getAttribute('data-variant');
const click = (el: Element) => fireEvent.click(el);
const out = (id: string) => byId(`inbox-action-outcome-${id}`);
const cb = (id: string) => btnById(`inbox-action-checkbox-${id}`);
const stOf = (el: Element) => el.getAttribute('data-state');

const ov = (id: string) => v(`inbox-action-outcome-${id}`);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mount = (cl: unknown, o?: Partial<Sdk.DaemonInboxAgentState>) =>
  render(wrap(cl, mkInit(o)));
const selAll = () => btn('Select all executable');

describe('InboxAgent Copilot UI', () => {
  it('reads past unrelated pages, narrows by state and keeps manual analysis explicit', async () => {
    const done = { id: 'done', title: 'Finished work', state: 'completed' };
    const active = { id: 'active', title: 'Check changes', state: 'verifying' };
    const pages = vi
      .fn()
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ items: [done], nextCursor: 'a+b' })
      .mockResolvedValueOnce({ items: [active, done] })
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ items: [active, done] });
    const client = mkClient({
      getInboxAgentSettings: vi
        .fn()
        .mockResolvedValue({ settings: { mode: 'assist' } }),
      getInboxAgentStatus: vi.fn().mockResolvedValue({ mode: 'assist' }),
      listInboxCases: pages,
      getInboxCase: vi.fn().mockResolvedValue({
        case: { ...active, policyIds: [], eventRefs: [] },
        history: [{ at: 1000, state: 'verifying', reason: 'verify' }],
      }),
    });
    mount(client, { defaultModelId: 'model-b' });
    await screen.findByText('No cases in this view');
    click(btn('In progress'));
    click(await screen.findByText('Check changes'));
    const history = await screen.findByText('History');
    expect(history.closest('details')?.open).toBe(false);
    expect(screen.queryByText('Finished work')).toBeNull();
    expect(pages.mock.calls[2][0]).toEqual({ cursor: 'a+b' });
    click(screen.getByText('Filters'));
    fireEvent.change(screen.getByLabelText('Cases'), {
      target: { value: 'running' },
    });
    await screen.findByText('No matches');
    expect(pages.mock.calls[3][0].state).toBe('running');
    click(btn('Completed'));
    await screen.findByText('Finished work');
    expect(screen.queryByText('Check changes')).toBeNull();
    click(btn('Manual'));
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe(
      'model-b',
    );
    expect(client.analyzeInbox).not.toHaveBeenCalled();
  });

  it('pre-selects matching defaultModelId, ignores unmatched defaultModelId, and keeps manual switches', () => {
    const client = mkClient();
    const { rerender } = mount(client, { defaultModelId: 'model-b' });
    const sel = screen.getByRole('combobox') as HTMLSelectElement;
    eq([sel.value, btn('Analyze').disabled], ['model-b', false]);
    fireEvent.change(sel, { target: { value: 'model-a' } });
    expect(sel.value).toBe('model-a');
    rerender(wrap(client, mkInit({ defaultModelId: 'model-b' })));
    expect(sel.value).toBe('model-a');
    cleanup();
    mount(client, { defaultModelId: 'missing-model' });
    const sel2 = screen.getByRole('combobox') as HTMLSelectElement;
    eq([sel2.value, btn('Analyze').disabled], ['', true]);
  });

  it('resets an unavailable manual model after agent state refresh', async () => {
    const client = mkClient();
    client.analyzeInbox
      .mockResolvedValueOnce(mkAnalysis())
      .mockResolvedValueOnce(mkAnalysis({ answer: 'Fresh model B plan' }));
    client.executeInboxActions.mockResolvedValueOnce({
      results: [mkAudit()],
    });
    const { rerender } = render(
      wrap(client, mkInit({ defaultModelId: 'model-a' })),
    );
    const sel = screen.getByRole('combobox') as HTMLSelectElement;
    expect(sel.value).toBe('model-a');
    click(btn('Analyze'));
    await screen.findByTestId('inbox-agent-action-plan');
    click(cb('act-playbook'));
    expect(stOf(cb('act-playbook'))).toBe('checked');
    click(btnById('inbox-agent-approve-run'));
    await waitFor(() => expect(out('act-clean').textContent).toBe('Succeeded'));
    expect(cb('act-clean').disabled).toBe(true);

    rerender(
      wrap(
        client,
        mkInit({
          models: [{ id: 'model-b', label: 'Model B' }],
          defaultModelId: 'model-b',
        }),
      ),
    );
    expect(sel.value).toBe('model-b');
    expect(qId('inbox-agent-action-plan')).toBeNull();
    expect(qId('inbox-action-checkbox-act-clean')).toBeNull();
    expect(qId('inbox-action-outcome-act-clean')).toBeNull();
    fireEvent.change(screen.getByLabelText('Ask about these events…'), {
      target: { value: 'Use refreshed model' },
    });
    click(btn('Ask'));
    await screen.findByTestId('inbox-agent-action-plan');
    expect(client.analyzeInbox).toHaveBeenCalledTimes(2);
    expect(client.analyzeInbox).toHaveBeenLastCalledWith(
      { modelServiceId: 'model-b', question: 'Use refreshed model' },
      expect.any(AbortSignal),
    );
  });

  it('does not let an aborted request clear the pending controller of a newer analysis', async () => {
    const client = mkClient();
    const first = Promise.withResolvers<Sdk.DaemonInboxAnalysis>();
    const second = Promise.withResolvers<Sdk.DaemonInboxAnalysis>();
    client.analyzeInbox
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const init = mkInit({ defaultModelId: 'model-a' });
    const onClose = vi.fn();
    let seq = 0;
    const view = () => (
      <I18nProvider language="en">
        <InboxAgent
          client={client as unknown as Sdk.DaemonClient}
          initial={init}
          workspaces={WS}
          narrow={false}
          onClose={onClose}
          analysisSequence={seq}
        />
      </I18nProvider>
    );
    const { rerender } = render(view());
    click(btn('Analyze'));
    const firstSignal = client.analyzeInbox.mock.calls[0]?.[1] as AbortSignal;
    seq = 1;
    rerender(view());
    expect(firstSignal.aborted).toBe(true);
    click(btn('Analyze'));
    const secondSignal = client.analyzeInbox.mock.calls[1]?.[1] as AbortSignal;
    expect(secondSignal.aborted).toBe(false);
    await act(async () => {
      first.resolve(mkAnalysis({ answer: 'Stale first answer' }));
      await Promise.resolve();
    });
    seq = 2;
    rerender(view());
    expect(secondSignal.aborted).toBe(true);
    await act(async () => {
      second.resolve(mkAnalysis({ answer: 'Stale second answer' }));
      await Promise.resolve();
    });
    expect(screen.queryByTestId('inbox-agent-action-plan')).toBeNull();
  });

  it('renders stats, checklist, plain-text prompt preview, read-only escalations, execute double-submit guard, and undo', async () => {
    const client = mkClient();
    client.analyzeInbox.mockResolvedValueOnce(mkAnalysis());
    const execDef = Promise.withResolvers<Sdk.DaemonInboxExecuteResult>();
    client.executeInboxActions.mockReturnValueOnce(execDef.promise);
    const init = mkInit({ defaultModelId: 'model-a' });
    render(wrap(client, init));
    click(btn('Analyze'));
    expect((await screen.findByTestId('inbox-agent-stats')).textContent).toBe(
      '14 events · 5 clustered · 3 auto-clean · 2 active suppressed',
    );
    const [cleanCb, pbCb] = [cb('act-clean'), cb('act-playbook')];
    eq([stOf(cleanCb), stOf(pbCb)], ['checked', 'unchecked']);
    const preview = byId('inbox-action-prompt-act-playbook');
    const expPrev =
      'Inspect failing shard for PR #102. <script>alert(1)</script>';
    eq([preview.textContent, preview.querySelector('script')], [expPrev, null]);
    const esc = byId('inbox-agent-escalations');
    expect(
      within(esc).getByRole('button', { name: 'Copy number E42' }),
    ).toBeTruthy();
    const actionItem = byId('inbox-action-item-act-playbook');
    expect(
      within(actionItem).getByRole('button', { name: 'Copy number E43' }),
    ).toBeTruthy();
    const deferredItem = byId('inbox-deferred-item-act-defer');
    expect(
      within(deferredItem).getByRole('button', { name: 'Copy number E43' }),
    ).toBeTruthy();
    const uBtn = within(esc).getByRole('button', {
      name: /Untrusted workspace prompt/,
    }) as HTMLButtonElement;
    const defCbs = within(byId('inbox-agent-deferred')).queryAllByRole(
      'checkbox',
    );
    eq(
      [
        within(esc).queryAllByRole('checkbox').length,
        esc.querySelector('[data-variant="destructive"]'),
        uBtn.disabled,
        defCbs.length,
      ],
      [0, null, true, 0],
    );
    const approve = btnById('inbox-agent-approve-run');
    expect(approve.textContent).toBe('Approve & run (1)');
    click(selAll());
    eq([approve.textContent, stOf(pbCb)], ['Approve & run (2)', 'checked']);
    click(btn('Clear'));
    eq([approve.textContent, approve.disabled], ['Approve & run (0)', true]);
    click(selAll());
    click(approve);
    click(approve);
    const execCalls = client.executeInboxActions.mock.calls.length;
    eq([execCalls, approve.disabled], [1, true]);
    expect(client.executeInboxActions).toHaveBeenCalledWith(
      { actionIds: ['act-clean', 'act-playbook'], confirmed: true },
      expect.any(AbortSignal),
    );
    const pbRes = mkAudit({
      executionId: 'exec-2',
      actionId: 'act-playbook',
      kind: 'dispatch_playbook',
      title: 'Fix PR #102 flaky CI',
      status: 'skipped_busy',
      detail: 'Session is currently running a turn',
      canUndo: false,
      executedAt: T0 + 500,
    });
    await act(async () => execDef.resolve({ results: [mkAudit(), pbRes] }));
    await waitFor(() => expect(out('act-clean').textContent).toBe('Succeeded'));
    eq(
      [ov('act-clean'), out('act-playbook').textContent, ov('act-playbook')],
      ['secondary', 'Skipped (busy)', 'outline'],
    );
    eq(
      [
        cleanCb.disabled,
        approve.textContent,
        init.mergeAudit.mock.calls.length,
        Boolean(byId('inbox-agent-audit')),
      ],
      [true, 'Approve & run (0)', 1, true],
    );
    client.undoInboxAction.mockResolvedValueOnce({
      entry: mkAudit({ status: 'undone', undoneAt: T0 + 5000, canUndo: false }),
    });
    click(byId('inbox-audit-undo-exec-1'));
    await waitFor(() => expect(out('act-clean').textContent).toBe('Undone'));
    eq(
      [ov('act-clean'), cleanCb.disabled, stOf(cleanCb)],
      ['outline', true, 'unchecked'],
    );
    click(selAll());
    eq(
      [cleanCb.disabled, stOf(cleanCb), stOf(pbCb), approve.textContent],
      [true, 'unchecked', 'checked', 'Approve & run (1)'],
    );
    client.executeInboxActions.mockResolvedValueOnce({
      results: [mkAudit({ ...pbRes, status: 'succeeded' })],
    });
    click(approve);
    await waitFor(() =>
      expect(out('act-playbook').textContent).toBe('Succeeded'),
    );
    eq([selAll().disabled, approve.disabled], [true, true]);
  });

  it('uses destructive badge only for failed status and preserves selection on RPC error', async () => {
    const client = mkClient();
    const actions = [
      mkAct({ actionId: 'a-fail' }),
      mkAct({ actionId: 'a-stale', title: 'Stale item' }),
      mkAct({ actionId: 'a-watch', title: 'Watched item' }),
    ];
    const r = (
      executionId: string,
      actionId: string,
      status: Sdk.DaemonInboxAuditEntry['status'],
      detail?: string,
    ) =>
      mkAudit({
        executionId,
        actionId,
        status,
        canUndo: false,
        ...(detail ? { detail } : {}),
      });
    client.analyzeInbox.mockResolvedValueOnce(mkAnalysis({ actions }));
    client.executeInboxActions
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({
        results: [
          r('e-fail', 'a-fail', 'failed', 'Denied'),
          r('e-stale', 'a-stale', 'skipped_stale'),
          r('e-watch', 'a-watch', 'skipped_watching'),
        ],
      });
    mount(client, { defaultModelId: 'model-a' });
    click(btn('Analyze'));
    const approve = await screen.findByTestId('inbox-agent-approve-run');
    expect(approve.textContent).toBe('Approve & run (3)');
    click(approve);
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain(
        'Execution failed',
      ),
    );
    expect(approve.textContent).toBe('Approve & run (3)');
    click(approve);
    await waitFor(() => expect(out('a-fail').textContent).toBe('Failed'));
    eq(
      [
        ov('a-fail'),
        ov('a-stale'),
        ov('a-watch'),
        v('inbox-audit-status-e-fail'),
      ],
      ['destructive', 'outline', 'outline', 'destructive'],
    );
  });

  it('locks undo per entry independently, updates to undone, and surfaces undo errors', async () => {
    const client = mkClient();
    const res = () => Promise.withResolvers<Sdk.DaemonInboxUndoResult>();
    const [uA, uB] = [res(), res()];
    client.undoInboxAction
      .mockReturnValueOnce(uA.promise)
      .mockReturnValueOnce(uB.promise);
    const e = (
      id: string,
      title: string,
      x?: Partial<Sdk.DaemonInboxAuditEntry>,
    ) =>
      mkAudit({
        executionId: `exec-${id}`,
        actionId: `act-${id}`,
        title,
        ...x,
      });
    const eA = e('a', 'Archive A', { executedAt: T0 + 2000 });
    const eB = e('b', 'Archive B', { executedAt: T0 + 1000 });
    const eC = e('c', 'Playbook C', {
      kind: 'dispatch_playbook',
      canUndo: false,
    });
    mount(client, { defaultModelId: 'model-a', audit: [eA, eB, eC] });
    const uId = (s: string) => `inbox-audit-undo-exec-${s}`;
    const entId = (s: string) => `inbox-audit-entry-exec-${s}`;
    expect(qId(uId('c'))).toBeNull();
    const [btnA, btnB] = [btnById(uId('a')), btnById(uId('b'))];
    click(btnA);
    click(btnA);
    const uCalls = client.undoInboxAction.mock.calls;
    eq([uCalls.length, btnA.disabled, btnB.disabled], [1, true, false]);
    click(btnB);
    eq(
      uCalls.map(([r]) => r),
      [{ executionId: 'exec-a' }, { executionId: 'exec-b' }],
    );
    const undoneA = {
      ...eA,
      status: 'undone' as const,
      undoneAt: T0 + 10_000,
      canUndo: false,
    };
    await act(async () => {
      uA.resolve({ entry: undoneA });
      uB.reject(new Error('undo failed'));
    });
    await waitFor(() =>
      eq(byId('inbox-audit-status-exec-a').textContent, 'Undone'),
    );
    eq([qId(uId('a')), btnById(uId('b')).disabled], [null, false]);
    expect(within(byId(entId('b'))).getByRole('alert').textContent).toContain(
      'Undo failed',
    );
    const toggle = byId('inbox-agent-audit-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    click(toggle);
    eq(
      [toggle.getAttribute('aria-expanded'), qId(entId('a'))],
      ['false', null],
    );
  });

  it('degrades gracefully on older SDK mocks without execute/undo methods', async () => {
    const g = {
      title: 'Legacy group',
      reason: 'Check manually',
      disposition: 'human',
      eventIds: [],
    };
    const legacy = {
      analyzeInbox: vi
        .fn()
        .mockResolvedValueOnce({
          answer: 'Legacy summary',
          groups: [g],
          events: [],
        })
        .mockResolvedValueOnce(mkAnalysis()),
      workspaceById: vi.fn(),
    };
    mount(legacy, { defaultModelId: 'model-a', audit: [mkAudit()] });
    eq(
      [
        qId('inbox-audit-undo-exec-1'),
        Boolean(screen.getByText(/Read-only\./)),
      ],
      [null, true],
    );
    click(btn('Analyze'));
    await screen.findByText('Legacy group');
    eq(
      [qId('inbox-agent-stats'), qId('inbox-agent-action-plan')],
      [null, null],
    );
    click(btn('Analyze'));
    const approve = (await screen.findByTestId(
      'inbox-agent-approve-run',
    )) as HTMLButtonElement;
    eq([approve.disabled, cb('act-clean').disabled], [true, true]);
    expect(
      screen.getByText('Action execution is unavailable on this daemon.'),
    ).toBeTruthy();
  });

  it('supports narrow-screen source preview, Escape restoration, and audit persistence via useInboxAgent', async () => {
    const client = mkClient();
    client.getInboxAgent.mockResolvedValueOnce({
      models: [{ id: 'model-a', label: 'Model A' }],
      messages: [],
      defaultModelId: 'model-a',
      audit: [],
    });
    client.analyzeInbox.mockResolvedValueOnce(mkAnalysis());
    client.executeInboxActions.mockResolvedValueOnce({
      results: [mkAudit({ executionId: 'exec-persist' })],
    });
    const dc = client as unknown as Sdk.DaemonClient;
    const find = (id: string) => screen.findByTestId(id);
    function Harness() {
      const [open, setOpen] = useState(true);
      const agent = useInboxAgent(dc, 'scope-1');
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Reopen
          </button>
          {open && agent && (
            <InboxAgent
              client={dc}
              initial={agent}
              workspaces={WS}
              narrow={true}
              onClose={() => setOpen(false)}
            />
          )}
        </div>
      );
    }
    render(
      <I18nProvider language="en">
        <Harness />
      </I18nProvider>,
    );
    click(await screen.findByRole('button', { name: 'Analyze' }));
    expect(client.getInboxAgent).toHaveBeenCalledTimes(1);
    const esc = await find('inbox-agent-escalations');
    click(within(esc).getByRole('button', { name: /Needs shell approval/ }));
    await screen.findByText('Readonly session transcript body');
    expect(client.workspaceById).toHaveBeenCalledWith('ws-1');
    const sourceHeader = byId('inbox-source-back').parentElement!;
    expect(
      within(sourceHeader).getByRole('button', { name: 'Copy number E42' }),
    ).toBeTruthy();
    const region = screen.getByRole('region', { name: 'Inbox Agent' });
    fireEvent.keyDown(region, { key: 'Escape' });
    await waitFor(() => expect(qId('inbox-source-back')).toBeNull());
    expect(byId('inbox-agent-action-plan')).toBeTruthy();
    click(byId('inbox-agent-approve-run'));
    await find('inbox-audit-entry-exec-persist');
    fireEvent.keyDown(region, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Inbox Agent' })).toBeNull(),
    );
    click(btn('Reopen'));
    expect(await find('inbox-audit-entry-exec-persist')).toBeTruthy();
    expect(client.getInboxAgent).toHaveBeenCalledTimes(1);
  });

  it('paginates with step-bounded Show more, auto-collapses large sections, resets on re-analysis, and preserves legacy section DOM', async () => {
    const client = mkClient();
    const exec45 = Array.from({ length: 45 }, (_, i) =>
      mkAct({
        actionId: `ex-${i}`,
        eventId: `ev-ex-${i}`,
        sessionId: `s-ex-${i}`,
        title: `Archive #${i}`,
      }),
    );
    const esc45 = Array.from({ length: 45 }, (_, i) =>
      mkAct({
        actionId: `esc-${i}`,
        kind: 'escalate_human',
        risk: 'high',
        executable: false,
        eventId: `ev-esc-${i}`,
        title: `Escalate #${i}`,
      }),
    );
    const def45 = Array.from({ length: 45 }, (_, i) =>
      mkAct({
        actionId: `def-${i}`,
        kind: 'defer',
        risk: 'low',
        executable: false,
        eventId: `ev-def-${i}`,
        title: `Defer #${i}`,
      }),
    );
    const events = [
      ...exec45.map((a, i) => ({
        id: a.eventId,
        version: 'v1',
        kind: 'pr_merged_cleanup',
        workspaceId: 'ws-1',
        sessionId: a.sessionId,
        summary: `Merged #${i}`,
        occurredAt: T0 + i,
      })),
      ...esc45.map((a, i) => ({
        id: a.eventId,
        version: 'v1',
        kind: 'permission_requested',
        workspaceId: 'ws-1',
        sessionId: `s-esc-${i}`,
        summary: `Perm #${i}`,
        occurredAt: T0 + 100 + i,
      })),
    ];
    const largePlan = mkAnalysis({
      events,
      actions: [...exec45, ...esc45, ...def45],
      groups: [
        {
          title: 'Merged batch',
          reason: 'Ready',
          disposition: 'info',
          eventIds: [
            ...exec45.slice(0, 25).map((a) => a.eventId),
            'ghost-missing-1',
            'ghost-missing-2',
            'ghost-missing-3',
          ],
        },
      ],
    });
    client.analyzeInbox
      .mockResolvedValueOnce(largePlan)
      .mockResolvedValueOnce(largePlan);
    render(wrap(client, mkInit({ defaultModelId: 'model-a' })));
    click(btn('Analyze'));
    await screen.findByTestId('inbox-agent-action-plan');

    // Executable list paginates at 20 with step-bounded Show more while Approve and Select all cover all 45
    expect(screen.getAllByTestId(/^inbox-action-item-/)).toHaveLength(20);
    expect(byId('inbox-agent-approve-run').textContent).toBe(
      'Approve & run (45)',
    );
    click(cb('ex-0'));
    expect(byId('inbox-agent-approve-run').textContent).toBe(
      'Approve & run (44)',
    );
    click(selAll());
    expect(byId('inbox-agent-approve-run').textContent).toBe(
      'Approve & run (45)',
    );
    expect(byId('inbox-agent-executable-more').textContent).toBe(
      'Show 20 more',
    );
    click(byId('inbox-agent-executable-more'));
    expect(screen.getAllByTestId(/^inbox-action-item-/)).toHaveLength(40);
    expect(byId('inbox-agent-executable-more').textContent).toBe('Show 5 more');
    click(byId('inbox-agent-executable-more'));
    expect(screen.getAllByTestId(/^inbox-action-item-/)).toHaveLength(45);
    expect(qId('inbox-agent-executable-more')).toBeNull();

    // >10 escalations start collapsed & paginate with step-bounded Show more
    expect(
      byId('inbox-agent-escalations-toggle').getAttribute('aria-expanded'),
    ).toBe('false');
    expect(qId('inbox-escalation-item-esc-0')).toBeNull();
    click(byId('inbox-agent-escalations-toggle'));
    expect(screen.getAllByTestId(/^inbox-escalation-item-/)).toHaveLength(20);
    expect(byId('inbox-agent-escalations-more').textContent).toBe(
      'Show 20 more',
    );
    click(byId('inbox-agent-escalations-more'));
    expect(screen.getAllByTestId(/^inbox-escalation-item-/)).toHaveLength(40);
    expect(byId('inbox-agent-escalations-more').textContent).toBe(
      'Show 5 more',
    );
    click(byId('inbox-agent-escalations-more'));
    expect(screen.getAllByTestId(/^inbox-escalation-item-/)).toHaveLength(45);
    expect(qId('inbox-agent-escalations-more')).toBeNull();

    // >10 deferred start collapsed & paginate with step-bounded Show more
    expect(
      byId('inbox-agent-deferred-toggle').getAttribute('aria-expanded'),
    ).toBe('false');
    click(byId('inbox-agent-deferred-toggle'));
    expect(screen.getAllByTestId(/^inbox-deferred-item-/)).toHaveLength(20);
    expect(
      within(byId('inbox-agent-deferred')).getByText('Defer #0'),
    ).toBeTruthy();
    expect(byId('inbox-agent-deferred-more').textContent).toBe('Show 20 more');
    click(byId('inbox-agent-deferred-more'));
    expect(screen.getAllByTestId(/^inbox-deferred-item-/)).toHaveLength(40);
    expect(byId('inbox-agent-deferred-more').textContent).toBe('Show 5 more');
    click(byId('inbox-agent-deferred-more'));
    expect(screen.getAllByTestId(/^inbox-deferred-item-/)).toHaveLength(45);
    expect(qId('inbox-agent-deferred-more')).toBeNull();

    expect(
      byId('inbox-agent-groups-toggle').getAttribute('aria-expanded'),
    ).toBe('false');
    click(byId('inbox-agent-groups-toggle'));
    expect(
      within(byId('inbox-agent-groups')).getAllByRole('button', {
        name: /Merged #/,
      }),
    ).toHaveLength(10);
    expect(byId('inbox-group-more-info-0').textContent).toBe('Show 15 more');
    click(byId('inbox-group-more-info-0'));
    expect(
      within(byId('inbox-agent-groups')).getAllByRole('button', {
        name: /Merged #/,
      }),
    ).toHaveLength(25);
    expect(qId('inbox-group-more-info-0')).toBeNull();

    // Re-running Analyze resets pagination limits (exec/esc/def/groups) and auto-collapse state
    click(btn('Analyze'));
    await waitFor(() => expect(client.analyzeInbox).toHaveBeenCalledTimes(2));
    expect(screen.getAllByTestId(/^inbox-action-item-/)).toHaveLength(20);
    expect(
      byId('inbox-agent-escalations-toggle').getAttribute('aria-expanded'),
    ).toBe('false');
    expect(
      byId('inbox-agent-deferred-toggle').getAttribute('aria-expanded'),
    ).toBe('false');
    expect(
      byId('inbox-agent-groups-toggle').getAttribute('aria-expanded'),
    ).toBe('false');
    click(byId('inbox-agent-escalations-toggle'));
    expect(screen.getAllByTestId(/^inbox-escalation-item-/)).toHaveLength(20);
    expect(byId('inbox-agent-escalations-more').textContent).toBe(
      'Show 20 more',
    );
    click(byId('inbox-agent-deferred-toggle'));
    expect(screen.getAllByTestId(/^inbox-deferred-item-/)).toHaveLength(20);
    expect(byId('inbox-agent-deferred-more').textContent).toBe('Show 20 more');
    click(byId('inbox-agent-groups-toggle'));
    expect(byId('inbox-group-more-info-0').textContent).toBe('Show 15 more');
  });

  it('keeps Groups expanded when duplicate or ghost eventIds exceed 10 raw entries but unique known events <= 10', async () => {
    const client = mkClient();
    const evKnown = Array.from({ length: 4 }, (_, i) => ({
      id: `ev-u-${i}`,
      version: 'v1',
      kind: 'pr_merged_cleanup',
      workspaceId: 'ws-1',
      sessionId: `s-u-${i}`,
      summary: `Unique #${i}`,
      occurredAt: T0 + i,
    }));
    client.analyzeInbox.mockResolvedValueOnce(
      mkAnalysis({
        events: evKnown,
        actions: [mkAct({ actionId: 'a-u', eventId: 'ev-u-0' })],
        groups: [
          {
            title: 'Repeated IDs',
            reason: 'Info',
            disposition: 'info',
            eventIds: [
              'ev-u-0',
              'ev-u-0',
              'ev-u-0',
              'ev-u-1',
              'ev-u-2',
              'ev-u-3',
              'ghost-a',
              'ghost-b',
              'ghost-c',
              'ghost-d',
              'ghost-e',
              'ghost-f',
            ],
          },
        ],
      }),
    );
    render(wrap(client, mkInit({ defaultModelId: 'model-a' })));
    click(btn('Analyze'));
    await screen.findByTestId('inbox-agent-groups-toggle');
    expect(
      byId('inbox-agent-groups-toggle').getAttribute('aria-expanded'),
    ).toBe('true');
  });

  it('preserves per-disposition section DOM and 10-event group pagination when legacy daemon omits actions', async () => {
    const client = mkClient();
    const human12 = Array.from({ length: 12 }, (_, i) => ({
      id: `e-h-${i}`,
      version: 'v1',
      kind: 'permission_requested',
      workspaceId: 'ws-1',
      sessionId: `s-h-${i}`,
      summary: `Need approval #${i}`,
      occurredAt: T0 + i,
    }));
    client.analyzeInbox.mockResolvedValueOnce(
      mkAnalysis({
        events: [
          ...human12,
          {
            id: 'e-i',
            version: 'v1',
            kind: 'turn_completed',
            workspaceId: 'ws-1',
            sessionId: 's-2',
            summary: 'Done',
            occurredAt: T0 + 100,
          },
        ],
        actions: [],
        groups: [
          {
            title: 'Blocked',
            reason: 'Human',
            disposition: 'human',
            eventIds: human12.map((e) => e.id),
          },
          {
            title: 'Done',
            reason: 'Info',
            disposition: 'info',
            eventIds: ['e-i'],
          },
        ],
      }),
    );
    const { container } = render(
      wrap(client, mkInit({ defaultModelId: 'model-a' })),
    );
    click(btn('Analyze'));
    await screen.findByText('Blocked');
    expect(qId('inbox-agent-groups')).toBeNull();
    const sections = container.querySelectorAll('section.border-t');
    expect(sections).toHaveLength(2);
    expect(
      screen.getAllByRole('button', { name: /Need approval #/ }),
    ).toHaveLength(10);
    expect(byId('inbox-group-more-human-0').textContent).toBe('Show 2 more');
    click(byId('inbox-group-more-human-0'));
    expect(
      screen.getAllByRole('button', { name: /Need approval #/ }),
    ).toHaveLength(12);
    expect(qId('inbox-group-more-human-0')).toBeNull();
  });

  it('chunks Approve & run requests into <=100 actionIds, stops on mid-sequence chunk failure, and preserves remaining selection', async () => {
    const client = mkClient();
    const exec225 = Array.from({ length: 225 }, (_, i) =>
      mkAct({
        actionId: `bulk-${i}`,
        eventId: `ev-bulk-${i}`,
        sessionId: `s-bulk-${i}`,
        title: `Archive #${i}`,
      }),
    );
    client.analyzeInbox.mockResolvedValueOnce(
      mkAnalysis({ events: [], actions: exec225, groups: [] }),
    );
    client.executeInboxActions
      .mockResolvedValueOnce({
        results: exec225.slice(0, 100).map((a, i) =>
          mkAudit({
            executionId: `ex-bulk-${i}`,
            actionId: a.actionId,
            eventId: a.eventId,
            sessionId: a.sessionId,
          }),
        ),
      })
      .mockRejectedValueOnce(new Error('chunk 2 failed'));

    render(wrap(client, mkInit({ defaultModelId: 'model-a' })));
    click(btn('Analyze'));
    const approve = await screen.findByTestId('inbox-agent-approve-run');
    expect(approve.textContent).toBe('Approve & run (225)');
    click(approve);
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain(
        'Execution failed',
      ),
    );
    // Chunk 1 (100) succeeded, chunk 2 (100) rejected, chunk 3 (25) was never dispatched
    expect(client.executeInboxActions).toHaveBeenCalledTimes(2);
    expect(
      (client.executeInboxActions.mock.calls[0]?.[0] as { actionIds: string[] })
        .actionIds,
    ).toHaveLength(100);
    expect(
      (client.executeInboxActions.mock.calls[1]?.[0] as { actionIds: string[] })
        .actionIds,
    ).toHaveLength(100);
    // First 100 succeeded & deselected; remaining 125 (failed chunk 2 + undispatched chunk 3) stay selected
    expect(approve.textContent).toBe('Approve & run (125)');
  });
});
