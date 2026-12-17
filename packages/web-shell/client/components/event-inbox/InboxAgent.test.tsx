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

const TRUSTED_WORKSPACES: DaemonWorkspaceCapability[] = [
  { id: 'ws-1', cwd: '/repo/alpha', primary: true, trusted: true },
  { id: 'ws-untrusted', cwd: '/repo/beta', primary: false, trusted: false },
];

function makeAuditEntry(
  overrides: Partial<DaemonInboxAuditEntry> = {},
): DaemonInboxAuditEntry {
  return {
    executionId: 'exec-1',
    actionId: 'act-clean',
    kind: 'archive_session',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    eventId: 'evt-1',
    eventVersion: 'v1',
    title: 'Archive merged PR #101',
    status: 'succeeded',
    executedAt: 1_700_000_000_000,
    canUndo: true,
    ...overrides,
  };
}

function makeAction(
  overrides: Partial<DaemonInboxProposedAction> = {},
): DaemonInboxProposedAction {
  return {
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
    ...overrides,
  };
}

function makeAnalysis(
  overrides: Partial<DaemonInboxAnalysis> = {},
): DaemonInboxAnalysis {
  return {
    answer: 'Prepared an action plan for 4 inbox events.',
    groups: [
      {
        title: 'Build error',
        reason: 'Needs investigation',
        disposition: 'human',
        eventIds: ['evt-3'],
      },
    ],
    events: [
      {
        id: 'evt-1',
        version: 'v1',
        kind: 'pr_merged_cleanup',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        summary: 'PR #101 merged',
        occurredAt: 1_700_000_000_000,
      },
      {
        id: 'evt-2',
        version: 'v1',
        kind: 'pr_attention',
        workspaceId: 'ws-1',
        sessionId: 'sess-2',
        summary: 'PR #102 CI failed',
        occurredAt: 1_700_000_001_000,
      },
      {
        id: 'evt-3',
        version: 'v1',
        kind: 'permission_requested',
        workspaceId: 'ws-1',
        sessionId: 'sess-3',
        summary: 'Needs shell approval',
        occurredAt: 1_700_000_002_000,
      },
      {
        id: 'evt-4',
        version: 'v1',
        kind: 'permission_requested',
        workspaceId: 'ws-untrusted',
        sessionId: 'sess-4',
        summary: 'Untrusted workspace prompt',
        occurredAt: 1_700_000_003_000,
      },
    ],
    stats: {
      totalEvents: 14,
      clusteredCount: 5,
      autoCleanCandidates: 3,
      suppressedActiveCount: 2,
    },
    actions: [
      makeAction(),
      makeAction({
        actionId: 'act-playbook',
        kind: 'dispatch_playbook',
        risk: 'medium',
        title: 'Fix PR #102 flaky CI',
        reason: 'CI failed on known flaky shard.',
        sessionId: 'sess-2',
        eventId: 'evt-2',
        playbookId: 'pr-ci-fix',
        promptPreview:
          'Inspect failing shard for PR #102. <script>alert(1)</script>',
        executable: true,
      }),
      makeAction({
        actionId: 'act-escalate',
        kind: 'escalate_human',
        risk: 'high',
        title: 'Approve deployment command',
        reason: 'Requires explicit human confirmation.',
        sessionId: 'sess-3',
        eventId: 'evt-3',
        executable: false,
      }),
      makeAction({
        actionId: 'act-escalate-untrusted',
        kind: 'escalate_human',
        risk: 'high',
        title: 'Review untrusted repo alert',
        reason: 'Workspace is not trusted.',
        workspaceId: 'ws-untrusted',
        sessionId: 'sess-4',
        eventId: 'evt-4',
        executable: false,
      }),
      makeAction({
        actionId: 'act-defer',
        kind: 'defer',
        risk: 'low',
        title: 'Wait for active build',
        reason: 'Still running checks.',
        eventId: 'evt-2',
        executable: false,
      }),
    ],
    ...overrides,
  };
}

function makeMockClient(overrides: Record<string, unknown> = {}) {
  const getSessionTranscriptPage = vi.fn().mockResolvedValue({
    events: [
      {
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Readonly session transcript body' },
        },
      },
    ],
    hasMore: false,
  });
  return {
    getInboxAgent: vi.fn(),
    analyzeInbox: vi.fn(),
    executeInboxActions: vi.fn(),
    undoInboxAction: vi.fn(),
    workspaceById: vi.fn(() => ({ getSessionTranscriptPage })),
    getSessionTranscriptPage,
    ...overrides,
  };
}

function makeInitial(overrides: Partial<DaemonInboxAgentState> = {}) {
  return {
    models: [
      { id: 'model-a', label: 'Model A' },
      { id: 'model-b', label: 'Model B' },
    ],
    messages: [],
    append: vi.fn(),
    replace: vi.fn(),
    mergeAudit: vi.fn(),
    ...overrides,
  };
}

describe('InboxAgent Copilot UI', () => {
  it('pre-selects matching defaultModelId, ignores unmatched defaultModelId, and keeps manual switches', () => {
    const client = makeMockClient();
    const initialA = makeInitial({ defaultModelId: 'model-b' });
    const { rerender } = render(
      <I18nProvider language="en">
        <InboxAgent
          client={client as unknown as DaemonClient}
          initial={initialA}
          workspaces={TRUSTED_WORKSPACES}
          narrow={false}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    const select = screen.getByRole('combobox') as HTMLSelectElement;
    expect(select.value).toBe('model-b');
    expect(
      (screen.getByRole('button', { name: 'Analyze' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    fireEvent.change(select, { target: { value: 'model-a' } });
    expect(select.value).toBe('model-a');

    rerender(
      <I18nProvider language="en">
        <InboxAgent
          client={client as unknown as DaemonClient}
          initial={makeInitial({ defaultModelId: 'model-b' })}
          workspaces={TRUSTED_WORKSPACES}
          narrow={false}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(select.value).toBe('model-a');

    cleanup();

    render(
      <I18nProvider language="en">
        <InboxAgent
          client={client as unknown as DaemonClient}
          initial={makeInitial({ defaultModelId: 'missing-model' })}
          workspaces={TRUSTED_WORKSPACES}
          narrow={false}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('');
    expect(
      (screen.getByRole('button', { name: 'Analyze' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('renders denoising stats, action plan checklist, plain-text prompt preview, read-only escalations, and executes with double-submit guard', async () => {
    const client = makeMockClient();
    client.analyzeInbox.mockResolvedValueOnce(makeAnalysis());
    const execDeferred = Promise.withResolvers<DaemonInboxExecuteResult>();
    client.executeInboxActions.mockReturnValueOnce(execDeferred.promise);

    const initial = makeInitial({ defaultModelId: 'model-a' });
    render(
      <I18nProvider language="en">
        <InboxAgent
          client={client as unknown as DaemonClient}
          initial={initial}
          workspaces={TRUSTED_WORKSPACES}
          narrow={false}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));

    const stats = await screen.findByTestId('inbox-agent-stats');
    expect(stats.textContent).toBe(
      '14 events · 5 clustered · 3 auto-clean · 2 active suppressed',
    );

    const cleanCheckbox = screen.getByTestId(
      'inbox-action-checkbox-act-clean',
    ) as HTMLButtonElement;
    const playbookCheckbox = screen.getByTestId(
      'inbox-action-checkbox-act-playbook',
    ) as HTMLButtonElement;
    expect(cleanCheckbox.getAttribute('data-state')).toBe('checked');
    expect(playbookCheckbox.getAttribute('data-state')).toBe('unchecked');

    const promptPreview = screen.getByTestId(
      'inbox-action-prompt-act-playbook',
    );
    expect(promptPreview.textContent).toBe(
      'Inspect failing shard for PR #102. <script>alert(1)</script>',
    );
    expect(promptPreview.querySelector('script')).toBeNull();

    const escalations = screen.getByTestId('inbox-agent-escalations');
    expect(within(escalations).queryAllByRole('checkbox')).toHaveLength(0);
    expect(
      escalations.querySelector('[data-variant="destructive"]'),
    ).toBeNull();
    expect(
      (
        within(escalations).getByRole('button', {
          name: /Untrusted workspace prompt/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      within(screen.getByTestId('inbox-agent-deferred')).queryAllByRole(
        'checkbox',
      ),
    ).toHaveLength(0);

    const approveBtn = screen.getByTestId(
      'inbox-agent-approve-run',
    ) as HTMLButtonElement;
    expect(approveBtn.textContent).toBe('Approve & run (1)');

    fireEvent.click(
      screen.getByRole('button', { name: 'Select all executable' }),
    );
    expect(approveBtn.textContent).toBe('Approve & run (2)');
    expect(playbookCheckbox.getAttribute('data-state')).toBe('checked');

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(approveBtn.textContent).toBe('Approve & run (0)');
    expect(approveBtn.disabled).toBe(true);

    fireEvent.click(
      screen.getByRole('button', { name: 'Select all executable' }),
    );
    expect(approveBtn.textContent).toBe('Approve & run (2)');

    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    expect(client.executeInboxActions).toHaveBeenCalledTimes(1);
    expect(client.executeInboxActions).toHaveBeenCalledWith(
      { actionIds: ['act-clean', 'act-playbook'], confirmed: true },
      expect.any(AbortSignal),
    );
    expect(approveBtn.disabled).toBe(true);

    await act(async () => {
      execDeferred.resolve({
        results: [
          makeAuditEntry({
            executionId: 'exec-1',
            actionId: 'act-clean',
            status: 'succeeded',
            canUndo: true,
          }),
          makeAuditEntry({
            executionId: 'exec-2',
            actionId: 'act-playbook',
            kind: 'dispatch_playbook',
            title: 'Fix PR #102 flaky CI',
            status: 'skipped_busy',
            detail: 'Session is currently running a turn',
            canUndo: false,
            executedAt: 1_700_000_000_500,
          }),
        ],
      });
    });

    await waitFor(() => {
      expect(
        screen.getByTestId('inbox-action-outcome-act-clean').textContent,
      ).toBe('Succeeded');
    });
    const skippedBadge = screen.getByTestId(
      'inbox-action-outcome-act-playbook',
    );
    expect(skippedBadge.textContent).toBe('Skipped (busy)');
    expect(skippedBadge.getAttribute('data-variant')).toBe('outline');
    expect(
      screen
        .getByTestId('inbox-action-outcome-act-clean')
        .getAttribute('data-variant'),
    ).toBe('secondary');
    expect(cleanCheckbox.disabled).toBe(true);
    expect(approveBtn.textContent).toBe('Approve & run (0)');
    expect(initial.mergeAudit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('inbox-agent-audit')).toBeTruthy();

    client.undoInboxAction.mockResolvedValueOnce({
      entry: makeAuditEntry({
        executionId: 'exec-1',
        actionId: 'act-clean',
        status: 'undone',
        undoneAt: 1_700_000_005_000,
        canUndo: false,
      }),
    });
    fireEvent.click(screen.getByTestId('inbox-audit-undo-exec-1'));
    await waitFor(() => {
      expect(
        screen.getByTestId('inbox-action-outcome-act-clean').textContent,
      ).toBe('Undone');
    });
    expect(
      screen
        .getByTestId('inbox-action-outcome-act-clean')
        .getAttribute('data-variant'),
    ).toBe('outline');
    expect(cleanCheckbox.disabled).toBe(false);
    expect(cleanCheckbox.getAttribute('data-state')).toBe('unchecked');
  });

  it('uses destructive badge only for failed status and preserves selection on execute RPC error', async () => {
    const client = makeMockClient();
    client.analyzeInbox.mockResolvedValueOnce(
      makeAnalysis({
        actions: [
          makeAction({ actionId: 'a-fail', risk: 'low' }),
          makeAction({ actionId: 'a-stale', risk: 'low', title: 'Stale item' }),
          makeAction({
            actionId: 'a-watch',
            risk: 'low',
            title: 'Watched item',
          }),
        ],
      }),
    );
    client.executeInboxActions
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({
        results: [
          makeAuditEntry({
            executionId: 'e-fail',
            actionId: 'a-fail',
            status: 'failed',
            detail: 'Permission denied',
            canUndo: false,
          }),
          makeAuditEntry({
            executionId: 'e-stale',
            actionId: 'a-stale',
            status: 'skipped_stale',
            canUndo: false,
          }),
          makeAuditEntry({
            executionId: 'e-watch',
            actionId: 'a-watch',
            status: 'skipped_watching',
            canUndo: false,
          }),
        ],
      });

    render(
      <I18nProvider language="en">
        <InboxAgent
          client={client as unknown as DaemonClient}
          initial={makeInitial({ defaultModelId: 'model-a' })}
          workspaces={TRUSTED_WORKSPACES}
          narrow={false}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    const approveBtn = await screen.findByTestId('inbox-agent-approve-run');
    expect(approveBtn.textContent).toBe('Approve & run (3)');

    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        'Execution failed',
      );
    });
    expect(approveBtn.textContent).toBe('Approve & run (3)');

    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(
        screen.getByTestId('inbox-action-outcome-a-fail').textContent,
      ).toBe('Failed');
    });
    expect(
      screen
        .getByTestId('inbox-action-outcome-a-fail')
        .getAttribute('data-variant'),
    ).toBe('destructive');
    expect(
      screen
        .getByTestId('inbox-action-outcome-a-stale')
        .getAttribute('data-variant'),
    ).toBe('outline');
    expect(
      screen
        .getByTestId('inbox-action-outcome-a-watch')
        .getAttribute('data-variant'),
    ).toBe('outline');
    expect(
      screen
        .getByTestId('inbox-audit-status-e-fail')
        .getAttribute('data-variant'),
    ).toBe('destructive');
  });

  it('locks undo per entry independently, updates entry to undone, and surfaces undo errors', async () => {
    const client = makeMockClient();
    const undoA = Promise.withResolvers<DaemonInboxUndoResult>();
    const undoB = Promise.withResolvers<DaemonInboxUndoResult>();
    client.undoInboxAction
      .mockReturnValueOnce(undoA.promise)
      .mockReturnValueOnce(undoB.promise);

    const entryA = makeAuditEntry({
      executionId: 'exec-a',
      actionId: 'act-a',
      title: 'Archive session A',
      executedAt: 1_700_000_002_000,
      canUndo: true,
    });
    const entryB = makeAuditEntry({
      executionId: 'exec-b',
      actionId: 'act-b',
      title: 'Archive session B',
      executedAt: 1_700_000_001_000,
      canUndo: true,
    });
    const entryNoUndo = makeAuditEntry({
      executionId: 'exec-c',
      actionId: 'act-c',
      title: 'Dispatch playbook C',
      kind: 'dispatch_playbook',
      executedAt: 1_700_000_000_000,
      canUndo: false,
    });

    render(
      <I18nProvider language="en">
        <InboxAgent
          client={client as unknown as DaemonClient}
          initial={makeInitial({
            defaultModelId: 'model-a',
            audit: [entryA, entryB, entryNoUndo],
          })}
          workspaces={TRUSTED_WORKSPACES}
          narrow={false}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(screen.queryByTestId('inbox-audit-undo-exec-c')).toBeNull();
    const undoBtnA = screen.getByTestId(
      'inbox-audit-undo-exec-a',
    ) as HTMLButtonElement;
    const undoBtnB = screen.getByTestId(
      'inbox-audit-undo-exec-b',
    ) as HTMLButtonElement;

    fireEvent.click(undoBtnA);
    fireEvent.click(undoBtnA);
    expect(client.undoInboxAction).toHaveBeenCalledTimes(1);
    expect(undoBtnA.disabled).toBe(true);
    expect(undoBtnB.disabled).toBe(false);

    fireEvent.click(undoBtnB);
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
      undoA.resolve({
        entry: {
          ...entryA,
          status: 'undone',
          undoneAt: 1_700_000_010_000,
          canUndo: false,
        },
      });
      undoB.reject(new Error('undo failed'));
    });

    await waitFor(() => {
      expect(screen.getByTestId('inbox-audit-status-exec-a').textContent).toBe(
        'Undone',
      );
    });
    expect(screen.queryByTestId('inbox-audit-undo-exec-a')).toBeNull();
    expect(
      within(screen.getByTestId('inbox-audit-entry-exec-b')).getByRole('alert')
        .textContent,
    ).toContain('Undo failed');
    expect(
      (screen.getByTestId('inbox-audit-undo-exec-b') as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    const toggle = screen.getByTestId('inbox-agent-audit-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('inbox-audit-entry-exec-a')).toBeNull();
  });

  it('degrades gracefully on older SDK mocks without executeInboxActions or undoInboxAction and preserves legacy view', async () => {
    const legacyClient = {
      analyzeInbox: vi
        .fn()
        .mockResolvedValueOnce({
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
        })
        .mockResolvedValueOnce(makeAnalysis()),
      workspaceById: vi.fn(),
    };

    render(
      <I18nProvider language="en">
        <InboxAgent
          client={legacyClient as unknown as DaemonClient}
          initial={makeInitial({
            defaultModelId: 'model-a',
            audit: [makeAuditEntry({ canUndo: true })],
          })}
          workspaces={TRUSTED_WORKSPACES}
          narrow={false}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(screen.queryByTestId('inbox-audit-undo-exec-1')).toBeNull();
    expect(screen.getByText(/Read-only\./)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    await screen.findByText('Legacy group');
    expect(screen.queryByTestId('inbox-agent-stats')).toBeNull();
    expect(screen.queryByTestId('inbox-agent-action-plan')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    const approveBtn = (await screen.findByTestId(
      'inbox-agent-approve-run',
    )) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
    expect(
      (
        screen.getByTestId(
          'inbox-action-checkbox-act-clean',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      screen.getByText('Action execution is unavailable on this daemon.'),
    ).toBeTruthy();
  });

  it('supports narrow-screen source preview from escalation action, Escape restoration, and audit persistence across overlay reopen via useInboxAgent', async () => {
    const client = makeMockClient();
    client.getInboxAgent.mockResolvedValueOnce({
      models: [{ id: 'model-a', label: 'Model A' }],
      messages: [],
      defaultModelId: 'model-a',
      audit: [],
    });
    client.analyzeInbox.mockResolvedValueOnce(makeAnalysis());
    client.executeInboxActions.mockResolvedValueOnce({
      results: [makeAuditEntry({ executionId: 'exec-persist', canUndo: true })],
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
              workspaces={TRUSTED_WORKSPACES}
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

    const escalations = await screen.findByTestId('inbox-agent-escalations');
    fireEvent.click(
      within(escalations).getByRole('button', { name: /Needs shell approval/ }),
    );

    await screen.findByText('Readonly session transcript body');
    expect(client.workspaceById).toHaveBeenCalledWith('ws-1');

    const region = screen.getByRole('region', { name: 'Inbox Agent' });
    fireEvent.keyDown(region, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('inbox-source-back')).toBeNull();
    });
    expect(screen.getByTestId('inbox-agent-action-plan')).toBeTruthy();

    fireEvent.click(screen.getByTestId('inbox-agent-approve-run'));
    await screen.findByTestId('inbox-audit-entry-exec-persist');

    fireEvent.keyDown(region, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Inbox Agent' })).toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(
      await screen.findByTestId('inbox-audit-entry-exec-persist'),
    ).toBeTruthy();
    expect(client.getInboxAgent).toHaveBeenCalledTimes(1);
  });
});
