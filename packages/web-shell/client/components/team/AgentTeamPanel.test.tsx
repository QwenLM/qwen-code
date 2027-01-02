/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionTeamResponse,
  DaemonSessionTeamSnapshot,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { ToolGroup } from '../messages/ToolGroup';
import { AgentTeamPanel } from './AgentTeamPanel';
import {
  buildTeamTabId,
  extractCreatedTeamInfo,
  summarizeTeamTasks,
} from './team-helpers';

function makeSnapshot(
  overrides: Partial<DaemonSessionTeamSnapshot> = {},
): DaemonSessionTeamSnapshot {
  return {
    name: 'alpha',
    description: 'Ship live team panel',
    createdAt: 1_700_000_001_000,
    leadAgentId: 'leader@alpha',
    leadSessionId: 'sess-1',
    updatedAt: Date.now(),
    members: [
      {
        agentId: 'leader@alpha',
        name: 'leader',
        isLead: true,
        status: 'idle',
        sessionId: 'sess-1',
      },
      {
        agentId: 'alice@alpha',
        name: 'alice',
        isLead: false,
        status: 'running',
        agentType: 'reviewer',
        model: 'qwen3-coder',
        color: '#45B7D1',
        currentActivity: 'Running route tests',
        sessionId: 'child-sess-alice',
      },
      {
        agentId: 'bob@alpha',
        name: 'bob',
        isLead: false,
        status: 'idle',
        agentType: 'general-purpose',
        color: '#4ECDC4',
      },
      {
        agentId: 'carol@alpha',
        name: 'carol',
        isLead: false,
        status: 'completed',
        agentType: 'explorer',
        readOnly: true,
      },
    ],
    tasks: [
      {
        id: '1',
        subject: 'Implement daemon route',
        description: 'Expose GET /session/:id/team',
        owner: 'alice',
        status: 'completed',
        blocks: ['2'],
        blockedBy: [],
        submissionState: 'submitted',
        verificationState: 'passed',
        verificationSummary: 'Route tests passed',
      },
      {
        id: '2',
        subject: 'Build Web Shell panel',
        description: 'Add Overview and Members tabs',
        activeForm: 'Writing AgentTeamPanel',
        owner: 'bob',
        status: 'in_progress',
        blocks: ['3'],
        blockedBy: ['1'],
        submissionState: 'submitted',
        verificationState: 'pending',
        submissionSummary: 'Worker reported UI ready',
      },
      {
        id: '3',
        subject: 'Run E2E verification',
        description: 'Verify reconnect behavior',
        owner: 'carol',
        status: 'pending',
        blocks: [],
        blockedBy: ['2'],
      },
    ],
    ...overrides,
  };
}

describe('team-helpers & ToolGroup Open team entry', () => {
  afterEach(() => {
    cleanup();
  });

  it('extracts created team info and deduplicates same-team tabs while separating same-name new teams', () => {
    const createdTool: ACPToolCall = {
      callId: 'call-1',
      toolName: 'team_create',
      title: 'TeamCreate',
      status: 'completed',
      args: { team_name: 'alpha' },
      rawOutput: {
        type: 'team_result',
        teamName: 'alpha',
        action: 'created',
        createdAt: 1000,
      },
    };
    const deletedTool: ACPToolCall = {
      callId: 'call-del',
      toolName: 'team_delete',
      title: 'TeamDelete',
      status: 'completed',
      args: {},
      rawOutput: {
        type: 'team_result',
        teamName: 'alpha',
        action: 'deleted',
      },
    };
    const failedTool: ACPToolCall = {
      callId: 'call-fail',
      toolName: 'team_create',
      title: 'TeamCreate',
      status: 'failed',
      args: { team_name: 'alpha' },
    };

    expect(extractCreatedTeamInfo(createdTool)).toEqual({
      teamName: 'alpha',
      teamCreatedAt: 1000,
      toolCallId: 'call-1',
    });
    expect(extractCreatedTeamInfo(deletedTool)).toBeUndefined();
    expect(extractCreatedTeamInfo(failedTool)).toBeUndefined();

    const sameClick1 = buildTeamTabId('sess-1', 'alpha', 1000, 'call-1');
    const sameClick2 = buildTeamTabId('sess-1', 'alpha', 1000, 'call-1');
    const newTeamSameName = buildTeamTabId('sess-1', 'alpha', 2000, 'call-2');
    expect(sameClick1).toBe(sameClick2);
    expect(newTeamSameName).not.toBe(sameClick1);
  });

  it('never counts submitted-but-unverified tasks as verified passes', () => {
    const summary = summarizeTeamTasks([
      {
        id: '1',
        subject: 'Worker reported done without verifier pass',
        description: '',
        status: 'completed',
        blocks: [],
        blockedBy: [],
        submissionState: 'submitted',
      },
      {
        id: '2',
        subject: 'Verifier passed',
        description: '',
        status: 'completed',
        blocks: [],
        blockedBy: [],
        submissionState: 'submitted',
        verificationState: 'passed',
      },
    ]);
    expect(summary.completed).toBe(2);
    expect(summary.verifiedPassed).toBe(1);
    expect(summary.submittedAwaitingVerification).toBe(1);
  });

  it('renders an Open team action on completed team_create tool groups and emits a team open request', () => {
    const onTurnOutputOpen = vi.fn();
    const createTool: ACPToolCall = {
      callId: 'call-create-1',
      toolName: 'team_create',
      title: 'TeamCreate',
      status: 'completed',
      args: { team_name: 'alpha' },
      rawOutput: {
        type: 'team_result',
        teamName: 'alpha',
        action: 'created',
        createdAt: 1_700_000_001_000,
      },
    };

    render(
      <I18nProvider language="en">
        <ToolGroup
          tools={[createTool]}
          workspaceCwd="/workspace"
          onTurnOutputOpen={onTurnOutputOpen}
        />
      </I18nProvider>,
    );

    const openBtn = screen.getByTestId('open-team-action');
    expect(openBtn.textContent).toContain('Open team');
    fireEvent.click(openBtn);

    expect(onTurnOutputOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'team',
        teamName: 'alpha',
        teamCreatedAt: 1_700_000_001_000,
        toolCallId: 'call-create-1',
        workspaceCwd: '/workspace',
      }),
    );
  });
});

describe('AgentTeamPanel', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders Overview tasks, blockers, separate submission/verification states, and Members with supported conversation links', async () => {
    const snapshot = makeSnapshot();
    const getTeam = vi
      .fn<() => Promise<DaemonSessionTeamResponse>>()
      .mockResolvedValue({
        state: 'live',
        team: snapshot,
      });
    const onOpenMemberSession = vi.fn();
    const onOpenMemberSubagent = vi.fn();

    const subagentToolForBob: ACPToolCall = {
      callId: 'sub-bob-1',
      toolName: 'agent',
      title: 'Bob worker',
      status: 'completed',
      args: { name: 'bob', subagent_type: 'general-purpose' },
      rawOutput: { subagentName: 'bob' },
    };
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'tool_group',
        tools: [subagentToolForBob],
        timestamp: Date.now(),
      },
    ];

    render(
      <I18nProvider language="en">
        <AgentTeamPanel
          sessionId="sess-1"
          teamName="alpha"
          teamCreatedAt={snapshot.createdAt}
          toolCallId="call-1"
          workspaceCwd="/workspace"
          connectionStatus="connected"
          messages={messages}
          getTeam={getTeam}
          onOpenMemberSession={onOpenMemberSession}
          onOpenMemberSubagent={onOpenMemberSubagent}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('team-task-2')).toBeTruthy();
    });

    // Separate submission & verification pills on task #2 (never treated as pass)
    expect(screen.getByTestId('team-task-2-submission').textContent).toBe(
      'Submitted',
    );
    expect(screen.getByTestId('team-task-2-verification').textContent).toBe(
      'Awaiting verification',
    );
    // Task #3 is blocked by unfinished task #2; task #2 is NOT blocked because #1 is completed
    expect(screen.getByTestId('team-task-3-blockers').textContent).toContain(
      '#2',
    );
    expect(screen.queryByTestId('team-task-2-blockers')).toBeNull();

    // Switch to Members tab
    fireEvent.click(screen.getByRole('tab', { name: /Members/i }));

    expect(screen.getByTestId('team-member-leader')).toBeTruthy();
    expect(screen.getByTestId('team-member-alice-status').textContent).toBe(
      'Working',
    );
    expect(screen.getByTestId('team-member-bob-status').textContent).toBe(
      'Idle',
    );
    expect(screen.getByText('Running route tests')).toBeTruthy();

    // Alice has a dedicated sessionId -> opens SessionPanel
    const openButtons = screen.getAllByRole('button', {
      name: /Open conversation/i,
    });
    expect(openButtons).toHaveLength(2); // alice (sessionId) + bob (subagent tool); not leader or carol
    fireEvent.click(openButtons[0]!);
    expect(onOpenMemberSession).toHaveBeenCalledWith({
      sessionId: 'child-sess-alice',
      workspaceCwd: '/workspace',
      label: 'alice',
    });

    // Bob matches a subagent tool call -> opens SubagentDetail
    fireEvent.click(openButtons[1]!);
    expect(onOpenMemberSubagent).toHaveBeenCalledWith(
      subagentToolForBob,
      'sess-1',
    );
  });

  it('keeps the last view marked stale on disconnect and refreshes automatically on reconnect', async () => {
    const firstSnapshot = makeSnapshot({
      tasks: [
        {
          id: '1',
          subject: 'Initial task',
          description: 'First view',
          owner: 'alice',
          status: 'in_progress',
          blocks: [],
          blockedBy: [],
        },
      ],
    });
    const refreshedSnapshot = makeSnapshot({
      tasks: [
        {
          id: '1',
          subject: 'Initial task',
          description: 'Updated after reconnect',
          owner: 'alice',
          status: 'completed',
          blocks: [],
          blockedBy: [],
        },
      ],
    });

    const getTeam = vi
      .fn<() => Promise<DaemonSessionTeamResponse>>()
      .mockResolvedValueOnce({ state: 'live', team: firstSnapshot })
      .mockResolvedValueOnce({ state: 'live', team: refreshedSnapshot });

    const { rerender, unmount } = render(
      <I18nProvider language="en">
        <AgentTeamPanel
          sessionId="sess-1"
          teamName="alpha"
          teamCreatedAt={firstSnapshot.createdAt}
          toolCallId="call-1"
          connectionStatus="connected"
          messages={[]}
          getTeam={getTeam}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('First view')).toBeTruthy();
    });
    expect(screen.queryByTestId('agent-team-stale-banner')).toBeNull();

    // Connection drops: last view stays visible and is marked stale
    rerender(
      <I18nProvider language="en">
        <AgentTeamPanel
          sessionId="sess-1"
          teamName="alpha"
          teamCreatedAt={firstSnapshot.createdAt}
          toolCallId="call-1"
          connectionStatus="disconnected"
          messages={[]}
          getTeam={getTeam}
        />
      </I18nProvider>,
    );

    expect(screen.getByText('First view')).toBeTruthy();
    expect(screen.getByTestId('agent-team-stale-banner')).toBeTruthy();
    expect(screen.getByTestId('agent-team-state-pill').textContent).toBe(
      'Stale',
    );

    // Reconnect: automatically refreshes and clears stale banner
    rerender(
      <I18nProvider language="en">
        <AgentTeamPanel
          sessionId="sess-1"
          teamName="alpha"
          teamCreatedAt={firstSnapshot.createdAt}
          toolCallId="call-1"
          connectionStatus="connected"
          messages={[]}
          getTeam={getTeam}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Updated after reconnect')).toBeTruthy();
    });
    expect(screen.queryByTestId('agent-team-stale-banner')).toBeNull();
    expect(getTeam).toHaveBeenCalledTimes(2);

    // Closing (unmounting) the panel does not invoke any stop/mutation API
    unmount();
    expect(getTeam).toHaveBeenCalledTimes(2);
  });

  it('drops old snapshot immediately when opening a new team instance with the same name', async () => {
    const oldSnapshot = makeSnapshot({
      name: 'alpha',
      createdAt: 1000,
      tasks: [
        {
          id: '1',
          subject: 'Old team task',
          description: '',
          status: 'completed',
          blocks: [],
          blockedBy: [],
        },
      ],
    });
    let resolveNew!: (value: DaemonSessionTeamResponse) => void;
    const newPromise = new Promise<DaemonSessionTeamResponse>((resolve) => {
      resolveNew = resolve;
    });
    const getTeam = vi
      .fn<() => Promise<DaemonSessionTeamResponse>>()
      .mockResolvedValueOnce({ state: 'live', team: oldSnapshot })
      .mockReturnValueOnce(newPromise);

    const { rerender } = render(
      <I18nProvider language="en">
        <AgentTeamPanel
          sessionId="sess-1"
          teamName="alpha"
          teamCreatedAt={1000}
          toolCallId="call-old"
          connectionStatus="connected"
          messages={[]}
          getTeam={getTeam}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Old team task')).toBeTruthy();
    });

    // Switch to new team with the SAME name but new createdAt/toolCallId
    rerender(
      <I18nProvider language="en">
        <AgentTeamPanel
          sessionId="sess-1"
          teamName="alpha"
          teamCreatedAt={2000}
          toolCallId="call-new"
          connectionStatus="connected"
          messages={[]}
          getTeam={getTeam}
        />
      </I18nProvider>,
    );

    // Old task must not linger while the new team loads
    expect(screen.queryByText('Old team task')).toBeNull();

    await act(async () => {
      resolveNew({
        state: 'live',
        team: makeSnapshot({
          name: 'alpha',
          createdAt: 2000,
          tasks: [
            {
              id: '1',
              subject: 'Fresh team task',
              description: '',
              status: 'in_progress',
              blocks: [],
              blockedBy: [],
            },
          ],
        }),
      });
    });

    await waitFor(() => {
      expect(screen.getByText('Fresh team task')).toBeTruthy();
    });
  });
});
