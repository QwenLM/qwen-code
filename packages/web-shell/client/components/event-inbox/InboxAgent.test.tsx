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
  const a = (
    actionId: string,
    kind: Sdk.DaemonInboxProposedAction['kind'],
    risk: Sdk.DaemonInboxProposedAction['risk'],
    title: string,
    x: Partial<Sdk.DaemonInboxProposedAction>,
  ) => mkAct({ actionId, kind, risk, title, ...x });
  const pbX = { ...s(2), playbookId: 'pr-ci-fix', promptPreview: prev };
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
    a('act-escalate', 'escalate_human', 'high', 'Approve deploy', {
      ...s(3),
      ...no,
    }),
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
    }),
  );
  return {
    answer: 'Prepared an action plan for 4 inbox events.',
    groups: [
      {
        title: 'Build error',
        reason: 'Needs check',
        disposition: 'human',
        eventIds: ['evt-3'],
      },
    ],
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

describe('InboxAgent Copilot UI', () => {
  it('pre-selects matching defaultModelId, ignores unmatched defaultModelId, and keeps manual switches', () => {
    const client = mkClient();
    const { rerender } = render(
      wrap(client, mkInit({ defaultModelId: 'model-b' })),
    );
    const sel = screen.getByRole('combobox') as HTMLSelectElement;
    eq([sel.value, btn('Analyze').disabled], ['model-b', false]);
    fireEvent.change(sel, { target: { value: 'model-a' } });
    expect(sel.value).toBe('model-a');
    rerender(wrap(client, mkInit({ defaultModelId: 'model-b' })));
    expect(sel.value).toBe('model-a');
    cleanup();
    render(wrap(client, mkInit({ defaultModelId: 'missing-model' })));
    const sel2 = screen.getByRole('combobox') as HTMLSelectElement;
    eq([sel2.value, btn('Analyze').disabled], ['', true]);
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
    eq(
      preview.textContent,
      'Inspect failing shard for PR #102. <script>alert(1)</script>',
    );
    expect(preview.querySelector('script')).toBeNull();
    const esc = byId('inbox-agent-escalations');
    const uBtn = within(esc).getByRole('button', {
      name: /Untrusted workspace prompt/,
    }) as HTMLButtonElement;
    eq(
      [
        within(esc).queryAllByRole('checkbox').length,
        esc.querySelector('[data-variant="destructive"]'),
        uBtn.disabled,
        within(byId('inbox-agent-deferred')).queryAllByRole('checkbox').length,
      ],
      [0, null, true, 0],
    );
    const approve = btnById('inbox-agent-approve-run');
    expect(approve.textContent).toBe('Approve & run (1)');
    click(btn('Select all executable'));
    eq([approve.textContent, stOf(pbCb)], ['Approve & run (2)', 'checked']);
    click(btn('Clear'));
    eq([approve.textContent, approve.disabled], ['Approve & run (0)', true]);
    click(btn('Select all executable'));
    click(approve);
    click(approve);
    eq(
      [client.executeInboxActions.mock.calls.length, approve.disabled],
      [1, true],
    );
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
      [
        ov('act-clean'),
        out('act-playbook').textContent,
        ov('act-playbook'),
        cleanCb.disabled,
        approve.textContent,
        init.mergeAudit.mock.calls.length,
        Boolean(byId('inbox-agent-audit')),
      ],
      [
        'secondary',
        'Skipped (busy)',
        'outline',
        true,
        'Approve & run (0)',
        1,
        true,
      ],
    );
    client.undoInboxAction.mockResolvedValueOnce({
      entry: mkAudit({ status: 'undone', undoneAt: T0 + 5000, canUndo: false }),
    });
    click(byId('inbox-audit-undo-exec-1'));
    await waitFor(() => expect(out('act-clean').textContent).toBe('Undone'));
    eq(
      [ov('act-clean'), cleanCb.disabled, stOf(cleanCb)],
      ['outline', false, 'unchecked'],
    );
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
    render(wrap(client, mkInit({ defaultModelId: 'model-a' })));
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
    const [uA, uB] = [
      Promise.withResolvers<Sdk.DaemonInboxUndoResult>(),
      Promise.withResolvers<Sdk.DaemonInboxUndoResult>(),
    ];
    client.undoInboxAction
      .mockReturnValueOnce(uA.promise)
      .mockReturnValueOnce(uB.promise);
    const eA = mkAudit({
      executionId: 'exec-a',
      actionId: 'act-a',
      title: 'Archive A',
      executedAt: T0 + 2000,
    });
    const eB = mkAudit({
      executionId: 'exec-b',
      actionId: 'act-b',
      title: 'Archive B',
      executedAt: T0 + 1000,
    });
    const eC = mkAudit({
      executionId: 'exec-c',
      actionId: 'act-c',
      title: 'Playbook C',
      kind: 'dispatch_playbook',
      canUndo: false,
    });
    render(
      wrap(client, mkInit({ defaultModelId: 'model-a', audit: [eA, eB, eC] })),
    );
    expect(qId('inbox-audit-undo-exec-c')).toBeNull();
    const [btnA, btnB] = [
      btnById('inbox-audit-undo-exec-a'),
      btnById('inbox-audit-undo-exec-b'),
    ];
    fireEvent.click(btnA);
    fireEvent.click(btnA);
    expect([
      client.undoInboxAction.mock.calls.length,
      btnA.disabled,
      btnB.disabled,
    ]).toEqual([1, true, false]);
    fireEvent.click(btnB);
    expect(client.undoInboxAction.mock.calls.map(([r]) => r)).toEqual([
      { executionId: 'exec-a' },
      { executionId: 'exec-b' },
    ]);
    await act(async () => {
      uA.resolve({
        entry: {
          ...eA,
          status: 'undone',
          undoneAt: T0 + 10_000,
          canUndo: false,
        },
      });
      uB.reject(new Error('undo failed'));
    });
    await waitFor(() =>
      expect(byId('inbox-audit-status-exec-a').textContent).toBe('Undone'),
    );
    expect([
      qId('inbox-audit-undo-exec-a'),
      btnById('inbox-audit-undo-exec-b').disabled,
    ]).toEqual([null, false]);
    expect(
      within(byId('inbox-audit-entry-exec-b')).getByRole('alert').textContent,
    ).toContain('Undo failed');
    const toggle = byId('inbox-agent-audit-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect([
      toggle.getAttribute('aria-expanded'),
      qId('inbox-audit-entry-exec-a'),
    ]).toEqual(['false', null]);
  });

  it('degrades gracefully on older SDK mocks without execute/undo methods', async () => {
    const legacyReply = {
      answer: 'Legacy summary',
      groups: [
        {
          title: 'Legacy group',
          reason: 'Check manually',
          disposition: 'human',
          eventIds: [],
        },
      ],
      events: [],
    };
    const legacy = {
      analyzeInbox: vi
        .fn()
        .mockResolvedValueOnce(legacyReply)
        .mockResolvedValueOnce(mkAnalysis()),
      workspaceById: vi.fn(),
    };
    render(
      wrap(legacy, mkInit({ defaultModelId: 'model-a', audit: [mkAudit()] })),
    );
    expect(qId('inbox-audit-undo-exec-1')).toBeNull();
    expect(screen.getByText(/Read-only\./)).toBeTruthy();
    fireEvent.click(btn('Analyze'));
    await screen.findByText('Legacy group');
    expect([qId('inbox-agent-stats'), qId('inbox-agent-action-plan')]).toEqual([
      null,
      null,
    ]);
    fireEvent.click(btn('Analyze'));
    const approve = (await screen.findByTestId(
      'inbox-agent-approve-run',
    )) as HTMLButtonElement;
    expect([
      approve.disabled,
      btnById('inbox-action-checkbox-act-clean').disabled,
    ]).toEqual([true, true]);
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
});
