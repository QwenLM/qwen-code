// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config, TeamManager } from '@qwen-code/qwen-code-core';
import { BackgroundTaskRegistry } from '@qwen-code/qwen-code-core/agents/background-tasks.js';
import {
  AgentEventEmitter,
  AgentEventType,
} from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import {
  TeamEventEmitter,
  TeamEventType,
} from '@qwen-code/qwen-code-core/agents/team/team-events.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { useAgentApprovals } from './agent-approvals.js';

const details = { type: 'exec', title: 'Run', command: 'touch a' };

describe('useAgentApprovals', () => {
  let registry: BackgroundTaskRegistry;
  let team: TeamEventEmitter;
  let changeTeam: (manager: TeamManager | null) => void;
  let coreSessionId: string;
  let input: string | null;
  let submissionPending: boolean;
  let notify: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    registry = new BackgroundTaskRegistry();
    team = new TeamEventEmitter();
    coreSessionId = 'session-1';
    input = '';
    submissionPending = false;
    notify = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const mountTeam = (sessionId: string | undefined) => {
    const emitter = team;
    act(() =>
      changeTeam({
        getEventEmitter: () => emitter,
        getTeamFile: () => ({ leadSessionId: sessionId }),
      } as unknown as TeamManager),
    );
  };

  const mount = () => {
    const config = {
      getBackgroundTaskRegistry: () => registry,
      getSessionId: () => coreSessionId,
      getTeamManager: () => null,
      onTeamManagerChange: (callback: typeof changeTeam | null) => {
        if (callback) changeTeam = callback;
      },
    } as unknown as Config;
    const composer = {
      get current() {
        return input === null
          ? null
          : {
              getText: () => input!,
              hasPendingSubmission: () => submissionPending,
              setText: () => {},
            };
      },
    };
    const { result, rerender } = renderHook(
      ({ sessionId }) =>
        useAgentApprovals({ config, sessionId, composer, notify }),
      { initialProps: { sessionId: coreSessionId } },
    );
    mountTeam(coreSessionId);
    return {
      swapSession: (next: string, transcriptSessionId = next) => {
        coreSessionId = next;
        rerender({ sessionId: transcriptSessionId });
      },
      shown: () =>
        result.current.agentCalls.map(
          ({ requestedBy, name }) => `${requestedBy} > ${name}`,
        ),
      answer: async (outcome = ToolConfirmationOutcome.ProceedOnce) => {
        const [call] = result.current.agentCalls;
        await act(async () => {
          await call.confirmationDetails.onConfirm(outcome);
          result.current.settleAgentCall(call.callId);
        });
      },
      calls: () => result.current.agentCalls,
    };
  };

  const startAgent = (agentId: string, isBackgrounded: boolean) => {
    registry.register({
      agentId,
      description: 'Write a',
      subagentType: agentId,
      status: 'running',
      startTime: 0,
      abortController: new AbortController(),
      isBackgrounded,
      outputFile: '/tmp/out',
    });
    const emitter = new AgentEventEmitter();
    if (isBackgrounded) registry.bridgeApprovalEvents(agentId, emitter);
    else registry.trackInlineApprovals(agentId, emitter);
    return {
      ask: (callId: string) => {
        const respond = vi.fn().mockResolvedValue(undefined);
        act(() => {
          emitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
            subagentId: agentId,
            round: 1,
            callId,
            name: 'Shell',
            description: 'touch a',
            args: {},
            confirmationDetails: details,
            respond,
            timestamp: 0,
          } as never);
        });
        return respond;
      },
      resolve: (callId: string) =>
        act(() => {
          emitter.emit(AgentEventType.TOOL_APPROVAL_RESOLVED, {
            subagentId: agentId,
            round: 1,
            callId,
            timestamp: 0,
          });
        }),
    };
  };

  const askTeammate = (callId: string, teammateName = 'helper') => {
    const respond = vi.fn().mockResolvedValue(undefined);
    act(() =>
      team.emit(TeamEventType.TEAMMATE_APPROVAL_REQUEST, {
        teammateName,
        callId,
        toolName: 'Shell',
        toolInput: {},
        confirmationDetails: details as never,
        respond,
        timestamp: 0,
      }),
    );
    return respond;
  };

  it('shows the calls of every kind of agent and answers each one', async () => {
    const view = mount();
    const responds = [
      startAgent('inner', false).ask('call-1'),
      startAgent('fork', true).ask('call-1'),
      askTeammate('call-1'),
    ];

    expect(view.shown()).toEqual([
      'inner: Write a > Shell',
      'fork: Write a > Shell',
      'helper > Shell',
    ]);
    // Only this kind of agent cannot remember an answer.
    expect(
      view
        .calls()
        .map(
          ({ confirmationDetails }) => 'hideAlwaysAllow' in confirmationDetails,
        ),
    ).toEqual([false, true, false]);

    for (const respond of responds) {
      await view.answer();
      expect(respond).toHaveBeenCalledExactlyOnceWith(
        ToolConfirmationOutcome.ProceedOnce,
        undefined,
      );
    }
    expect(view.shown()).toEqual([]);
  });

  it('drops a call that no longer waits', () => {
    const view = mount();
    const inner = startAgent('inner', false);
    const fork = startAgent('fork', true);
    inner.ask('call-1');
    inner.ask('call-2');
    fork.ask('call-1');
    askTeammate('call-1');
    askTeammate('call-2');

    inner.resolve('call-1');
    expect(view.shown()).toHaveLength(4);
    act(() => registry.finalizeCancelled('fork', 'stopped'));
    expect(view.shown()).toHaveLength(3);
    act(() =>
      team.emit(TeamEventType.TEAMMATE_APPROVAL_RESOLVED, {
        teammateName: 'helper',
        callId: 'call-1',
      }),
    );
    expect(view.shown()).toEqual(['inner: Write a > Shell', 'helper > Shell']);
    act(() => changeTeam(null));
    expect(view.shown()).toEqual(['inner: Write a > Shell']);
  });

  it.each(['', 'a draft'])(
    'cancels approvals from the outgoing team with input %j',
    async (draft) => {
      input = draft;
      const view = mount();
      const helper = askTeammate('call-1');
      const reviewer = askTeammate('call-1', 'reviewer');
      expect(view.shown()).toHaveLength(draft ? 0 : 2);

      view.swapSession('session-2');
      const late = askTeammate('call-2');
      expect(view.shown()).toEqual([]);
      for (const respond of [helper, reviewer, late]) {
        expect(respond).toHaveBeenCalledExactlyOnceWith(
          ToolConfirmationOutcome.Cancel,
        );
      }

      input = '';
      team = new TeamEventEmitter();
      mountTeam('session-2');
      const current = askTeammate('call-1');
      expect(view.shown()).toEqual(['helper > Shell']);
      await view.answer();
      expect(current).toHaveBeenCalledExactlyOnceWith(
        ToolConfirmationOutcome.ProceedOnce,
        undefined,
      );
    },
  );

  it('preserves queued approvals when a provisional session switch rolls back', () => {
    const view = mount();
    const first = askTeammate('call-1');
    expect(view.shown()).toHaveLength(1);

    view.swapSession('session-2', 'session-1');
    const second = askTeammate('call-2');
    expect(view.shown()).toEqual([]);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    view.swapSession('session-1');
    expect(view.shown()).toHaveLength(2);
  });

  it('settles a late request after rollback to a different session', () => {
    const view = mount();
    view.swapSession('session-2');
    view.swapSession('session-3', 'session-2');
    const respond = askTeammate('call-1');
    expect(view.shown()).toEqual([]);
    expect(respond).not.toHaveBeenCalled();

    view.swapSession('session-2');
    expect(view.shown()).toEqual([]);
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      ToolConfirmationOutcome.Cancel,
    );
  });

  it('cancels a stale dialog response after the core switches sessions', async () => {
    const view = mount();
    const respond = askTeammate('call-1');
    coreSessionId = 'session-2';

    await view.answer();
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      ToolConfirmationOutcome.Cancel,
    );
  });

  it('cancels a request when the team has no owning session', () => {
    const view = mount();
    mountTeam(undefined);
    const respond = askTeammate('call-1');

    expect(view.shown()).toEqual([]);
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      ToolConfirmationOutcome.Cancel,
    );
  });

  it('waits for a claimed submission before showing any agent approval', () => {
    submissionPending = true;
    const view = mount();
    startAgent('inner', false).ask('call-1');
    startAgent('fork', true).ask('call-1');
    askTeammate('call-1');
    act(() => vi.advanceTimersByTime(1000));
    expect(view.shown()).toEqual([]);

    submissionPending = false;
    act(() => vi.advanceTimersByTime(1000));
    expect(view.shown()).toHaveLength(3);
  });

  it('waits until nothing else uses the composer', () => {
    input = 'a draft';
    const view = mount();
    const fork = startAgent('fork', true);
    fork.ask('call-1');
    act(() => vi.advanceTimersByTime(1000));
    expect(view.shown()).toEqual([]);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      '"fork: Write a" needs your approval. Send or clear your input to answer.',
    );

    // A dialog has replaced the composer.
    input = null;
    act(() => vi.advanceTimersByTime(1000));
    expect(view.shown()).toEqual([]);

    input = '';
    act(() => vi.advanceTimersByTime(1000));
    expect(view.shown()).toHaveLength(1);

    // The confirmation has replaced the composer; a later call queues up.
    input = null;
    fork.ask('call-2');
    expect(view.shown()).toHaveLength(2);

    fork.resolve('call-1');
    fork.resolve('call-2');
    input = 'another draft';
    fork.ask('call-3');
    expect(view.shown()).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(2);
  });
});
