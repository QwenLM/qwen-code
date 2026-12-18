// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonInboxAgentState,
  DaemonInboxAnalysis,
  DaemonInboxAuditEntry,
  DaemonInboxExecuteResult,
  DaemonInboxProposedAction,
  DaemonInboxUndoResult,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { InboxAgent, useInboxAgent } from './InboxAgent';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const WS: DaemonWorkspaceCapability[] = [
  { id: 'ws-1', cwd: '/repo/alpha', primary: true, trusted: true },
  { id: 'ws-untrusted', cwd: '/repo/beta', primary: false, trusted: false },
];
const T0 = 1_700_000_000_000;

const mkAudit = (
  o: Partial<DaemonInboxAuditEntry> = {},
): DaemonInboxAuditEntry => ({
  executionId: 'exec-1',
  actionId: 'act-clean',
  kind: 'archive_session',
  workspaceId: 'ws-1',
  sessionId: 'sess-1',
  eventId: 'evt-1',
  eventVersion: 'v1',
  title: 'Archive merged PR #101',
  status: 'succeeded',
  executedAt: T0,
  canUndo: true,
  ...o,
});

const mkAct = (
  o: Partial<DaemonInboxProposedAction> = {},
): DaemonInboxProposedAction => ({
  actionId: 'act-clean',
  kind: 'archive_session',
  risk: 'low',
  title: 'Archive merged PR #101',
  reason: 'PR #101 is merged and session has been idle.',
  workspaceId: 'ws-1',
  sessionId: 'sess-1',
  eventId: 'evt-1',
  eventVersion: 'v1',
  executable: true,
  ...o,
});

const mkAnalysis = (
  o: Partial<DaemonInboxAnalysis> = {},
): DaemonInboxAnalysis => {
  const evRows: Array<[string, string, string, string, number, string?]> = [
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
  const prev = 'Inspect failing shard for PR #102. <script>alert(1)</script>';
  const pbX = {
    sessionId: 'sess-2',
    eventId: 'evt-2',
    playbookId: 'pr-ci-fix',
    promptPreview: prev,
  };
  const e1X = { sessionId: 'sess-3', eventId: 'evt-3', executable: false };
  const e2X = {
    workspaceId: 'ws-untrusted',
    sessionId: 'sess-4',
    eventId: 'evt-4',
    executable: false,
  };
  const dfX = { eventId: 'evt-2', executable: false };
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
    events: evRows.map(
      ([id, kind, sessionId, summary, off, workspaceId = 'ws-1']) => ({
        id,
        version: 'v1',
        kind,
        workspaceId,
        sessionId,
        summary,
        occurredAt: T0 + off,
      }),
    ),
    stats: {
      totalEvents: 14,
      clusteredCount: 5,
      autoCleanCandidates: 3,
      suppressedActiveCount: 2,
    },
    actions: [
      mkAct(),
      mkAct({
        actionId: 'act-playbook',
        kind: 'dispatch_playbook',
        risk: 'medium',
        title: 'Fix PR #102 flaky CI',
        ...pbX,
      }),
      mkAct({
        actionId: 'act-escalate',
        kind: 'escalate_human',
        risk: 'high',
        title: 'Approve deploy',
        ...e1X,
      }),
      mkAct({
        actionId: 'act-escalate-untrusted',
        kind: 'escalate_human',
        risk: 'high',
        title: 'Untrusted alert',
        ...e2X,
      }),
      mkAct({
        actionId: 'act-defer',
        kind: 'defer',
        risk: 'low',
        title: 'Wait build',
        ...dfX,
      }),
    ],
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

const mkInit = (o: Partial<DaemonInboxAgentState> = {}) => ({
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
      client={client as DaemonClient}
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

describe('InboxAgent Copilot UI', () => {
  it('pre-selects matching defaultModelId, ignores unmatched defaultModelId, and keeps manual switches', () => {
    const client = mkClient();
    const { rerender } = render(
      wrap(client, mkInit({ defaultModelId: 'model-b' })),
    );
    const sel = screen.getByRole('combobox') as HTMLSelectElement;
    expect([sel.value, btn('Analyze').disabled]).toEqual(['model-b', false]);

    fireEvent.change(sel, { target: { value: 'model-a' } });
    expect(sel.value).toBe('model-a');
    rerender(wrap(client, mkInit({ defaultModelId: 'model-b' })));
    expect(sel.value).toBe('model-a');

    cleanup();
    render(wrap(client, mkInit({ defaultModelId: 'missing-model' })));
    const sel2 = screen.getByRole('combobox') as HTMLSelectElement;
    expect([sel2.value, btn('Analyze').disabled]).toEqual(['', true]);
  });

  it('renders stats, checklist, plain-text prompt preview, read-only escalations, execute double-submit guard, and undo', async () => {
    const client = mkClient();
    client.analyzeInbox.mockResolvedValueOnce(mkAnalysis());
    const execDef = Promise.withResolvers<DaemonInboxExecuteResult>();
    client.executeInboxActions.mockReturnValueOnce(execDef.promise);

    const init = mkInit({ defaultModelId: 'model-a' });
    render(wrap(client, init));
    fireEvent.click(btn('Analyze'));

    expect((await screen.findByTestId('inbox-agent-stats')).textContent).toBe(
      '14 events · 5 clustered · 3 auto-clean · 2 active suppressed',
    );
    const [cleanCb, pbCb] = [
      btnById('inbox-action-checkbox-act-clean'),
      btnById('inbox-action-checkbox-act-playbook'),
    ];
    expect([
      cleanCb.getAttribute('data-state'),
      pbCb.getAttribute('data-state'),
    ]).toEqual(['checked', 'unchecked']);

    const preview = byId('inbox-action-prompt-act-playbook');
    expect(preview.textContent).toBe(
      'Inspect failing shard for PR #102. <script>alert(1)</script>',
    );
    expect(preview.querySelector('script')).toBeNull();

    const esc = byId('inbox-agent-escalations');
    expect(within(esc).queryAllByRole('checkbox')).toHaveLength(0);
    expect(esc.querySelector('[data-variant="destructive"]')).toBeNull();
    const uBtn = within(esc).getByRole('button', {
      name: /Untrusted workspace prompt/,
    });
    expect((uBtn as HTMLButtonElement).disabled).toBe(true);
    expect(
      within(byId('inbox-agent-deferred')).queryAllByRole('checkbox'),
    ).toHaveLength(0);

    const approve = btnById('inbox-agent-approve-run');
    expect(approve.textContent).toBe('Approve & run (1)');

    fireEvent.click(btn('Select all executable'));
    expect([approve.textContent, pbCb.getAttribute('data-state')]).toEqual([
      'Approve & run (2)',
      'checked',
    ]);
    fireEvent.click(btn('Clear'));
    expect([approve.textContent, approve.disabled]).toEqual([
      'Approve & run (0)',
      true,
    ]);

    fireEvent.click(btn('Select all executable'));
    expect(approve.textContent).toBe('Approve & run (2)');
    fireEvent.click(approve);
    fireEvent.click(approve);
    expect(client.executeInboxActions).toHaveBeenCalledTimes(1);
    expect(client.executeInboxActions).toHaveBeenCalledWith(
      { actionIds: ['act-clean', 'act-playbook'], confirmed: true },
      expect.any(AbortSignal),
    );
    expect(approve.disabled).toBe(true);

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

    await waitFor(() =>
      expect(byId('inbox-action-outcome-act-clean').textContent).toBe(
        'Succeeded',
      ),
    );
    expect([
      v('inbox-action-outcome-act-clean'),
      byId('inbox-action-outcome-act-playbook').textContent,
      v('inbox-action-outcome-act-playbook'),
      cleanCb.disabled,
      approve.textContent,
    ]).toEqual([
      'secondary',
      'Skipped (busy)',
      'outline',
      true,
      'Approve & run (0)',
    ]);
    expect(init.mergeAudit).toHaveBeenCalledTimes(1);
    expect(byId('inbox-agent-audit')).toBeTruthy();

    client.undoInboxAction.mockResolvedValueOnce({
      entry: mkAudit({ status: 'undone', undoneAt: T0 + 5000, canUndo: false }),
    });
    fireEvent.click(byId('inbox-audit-undo-exec-1'));
    await waitFor(() =>
      expect(byId('inbox-action-outcome-act-clean').textContent).toBe('Undone'),
    );
    expect([
      v('inbox-action-outcome-act-clean'),
      cleanCb.disabled,
      cleanCb.getAttribute('data-state'),
    ]).toEqual(['outline', false, 'unchecked']);
  });

  it('uses destructive badge only for failed status and preserves selection on RPC error', async () => {
    const client = mkClient();
    const actions = [
      mkAct({ actionId: 'a-fail' }),
      mkAct({ actionId: 'a-stale', title: 'Stale item' }),
      mkAct({ actionId: 'a-watch', title: 'Watched item' }),
    ];
    client.analyzeInbox.mockResolvedValueOnce(mkAnalysis({ actions }));
    const results = [
      mkAudit({
        executionId: 'e-fail',
        actionId: 'a-fail',
        status: 'failed',
        detail: 'Denied',
        canUndo: false,
      }),
      mkAudit({
        executionId: 'e-stale',
        actionId: 'a-stale',
        status: 'skipped_stale',
        canUndo: false,
      }),
      mkAudit({
        executionId: 'e-watch',
        actionId: 'a-watch',
        status: 'skipped_watching',
        canUndo: false,
      }),
    ];
    client.executeInboxActions
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ results });

    render(wrap(client, mkInit({ defaultModelId: 'model-a' })));
    fireEvent.click(btn('Analyze'));
    const approve = await screen.findByTestId('inbox-agent-approve-run');
    expect(approve.textContent).toBe('Approve & run (3)');

    fireEvent.click(approve);
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain(
        'Execution failed',
      ),
    );
    expect(approve.textContent).toBe('Approve & run (3)');

    fireEvent.click(approve);
    await waitFor(() =>
      expect(byId('inbox-action-outcome-a-fail').textContent).toBe('Failed'),
    );
    expect([
      v('inbox-action-outcome-a-fail'),
      v('inbox-action-outcome-a-stale'),
      v('inbox-action-outcome-a-watch'),
      v('inbox-audit-status-e-fail'),
    ]).toEqual(['destructive', 'outline', 'outline', 'destructive']);
  });

  it('locks undo per entry independently, updates to undone, and surfaces undo errors', async () => {
    const client = mkClient();
    const uA = Promise.withResolvers<DaemonInboxUndoResult>();
    const uB = Promise.withResolvers<DaemonInboxUndoResult>();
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
    expect(client.undoInboxAction).toHaveBeenCalledTimes(2);
    expect(client.undoInboxAction).toHaveBeenNthCalledWith(
      1,
      { executionId: 'exec-a' },
      expect.any(AbortSignal),
    );
    expect(client.undoInboxAction).toHaveBeenNthCalledWith(
      2,
      { executionId: 'exec-b' },
      expect.any(AbortSignal),
    );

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
    expect(qId('inbox-audit-undo-exec-a')).toBeNull();
    expect(
      within(byId('inbox-audit-entry-exec-b')).getByRole('alert').textContent,
    ).toContain('Undo failed');
    expect(btnById('inbox-audit-undo-exec-b').disabled).toBe(false);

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
    const state = {
      models: [{ id: 'model-a', label: 'Model A' }],
      messages: [],
      defaultModelId: 'model-a',
      audit: [],
    };
    client.getInboxAgent.mockResolvedValueOnce(state);
    client.analyzeInbox.mockResolvedValueOnce(mkAnalysis());
    client.executeInboxActions.mockResolvedValueOnce({
      results: [mkAudit({ executionId: 'exec-persist' })],
    });

    function Harness() {
      const [open, setOpen] = useState(true);
      const agent = useInboxAgent(client as unknown as DaemonClient, 'scope-1');
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Reopen
          </button>
          {open && agent && (
            <InboxAgent
              client={client as unknown as DaemonClient}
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
    const analyzeBtn = await screen.findByRole('button', { name: 'Analyze' });
    expect(client.getInboxAgent).toHaveBeenCalledTimes(1);
    fireEvent.click(analyzeBtn);

    const esc = await screen.findByTestId('inbox-agent-escalations');
    fireEvent.click(
      within(esc).getByRole('button', { name: /Needs shell approval/ }),
    );
    await screen.findByText('Readonly session transcript body');
    expect(client.workspaceById).toHaveBeenCalledWith('ws-1');

    const region = screen.getByRole('region', { name: 'Inbox Agent' });
    fireEvent.keyDown(region, { key: 'Escape' });
    await waitFor(() => expect(qId('inbox-source-back')).toBeNull());
    expect(byId('inbox-agent-action-plan')).toBeTruthy();

    fireEvent.click(byId('inbox-agent-approve-run'));
    await screen.findByTestId('inbox-audit-entry-exec-persist');

    fireEvent.keyDown(region, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Inbox Agent' })).toBeNull(),
    );

    fireEvent.click(btn('Reopen'));
    expect(
      await screen.findByTestId('inbox-audit-entry-exec-persist'),
    ).toBeTruthy();
    expect(client.getInboxAgent).toHaveBeenCalledTimes(1);
  });
});
