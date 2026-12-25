/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { DialogEntry } from '../../hooks/useBackgroundTaskView.js';
import {
  getPendingBackgroundApprovals,
  getPillLabel,
  hasLargeWorkflow,
  hasPendingApproval,
} from './BackgroundTasksPill.js';
import type {
  BackgroundApproval,
  WorkflowApproval,
} from '@qwen-code/qwen-code-core';

function approval(callId: string): BackgroundApproval {
  return {
    callId,
    name: 'Shell',
    description: `run ${callId}`,
    confirmationDetails: {
      type: 'exec',
    } as BackgroundApproval['confirmationDetails'],
    respond: async () => {},
    at: 0,
  };
}

function agentEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'agent',
    agentId: 'a',
    description: 'desc',
    status: 'running',
    startTime: 0,
    abortController: new AbortController(),
    ...overrides,
  } as DialogEntry;
}

function shellEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'shell',
    shellId: 'bg_x',
    command: 'sleep 60',
    cwd: '/tmp',
    status: 'running',
    startTime: 0,
    outputPath: '/tmp/x.out',
    abortController: new AbortController(),
    ...overrides,
  } as DialogEntry;
}

function dreamEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'dream',
    dreamId: 'd-1',
    status: 'running',
    startTime: 0,
    sessionCount: 5,
    ...overrides,
  } as DialogEntry;
}

function monitorEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'monitor',
    monitorId: 'mon-1',
    command: 'tail -f app.log',
    description: 'watch app logs',
    status: 'running',
    startTime: 0,
    abortController: new AbortController(),
    eventCount: 0,
    lastEventTime: 0,
    maxEvents: 1000,
    idleTimeoutMs: 300_000,
    droppedLines: 0,
    ...overrides,
  } as DialogEntry;
}

function workflowEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'workflow',
    runId: 'wf-1',
    description: 'demo',
    meta: null,
    status: 'running',
    startTime: 0,
    pendingApprovals: [],
    ...overrides,
  } as DialogEntry;
}

function workflowApproval(approvalId: string): WorkflowApproval {
  return {
    approvalId,
    subagentId: 'sub-1',
    callId: 'call-1',
    name: 'Shell',
    description: 'run',
    confirmationDetails: {
      type: 'exec',
    } as WorkflowApproval['confirmationDetails'],
    at: 0,
  };
}

describe('getPillLabel', () => {
  it('uses singular form for one running agent', () => {
    expect(getPillLabel([agentEntry({ agentId: 'a' })])).toBe('1 local agent');
  });

  it('uses plural form for multiple running agents', () => {
    expect(
      getPillLabel([
        agentEntry({ agentId: 'a' }),
        agentEntry({ agentId: 'b' }),
        agentEntry({ agentId: 'c' }),
      ]),
    ).toBe('3 local agents');
  });

  it('uses singular form for one running shell', () => {
    expect(getPillLabel([shellEntry({ shellId: 'bg_a' })])).toBe('1 shell');
  });

  it('uses plural form for multiple running shells', () => {
    expect(
      getPillLabel([
        shellEntry({ shellId: 'bg_a' }),
        shellEntry({ shellId: 'bg_b' }),
      ]),
    ).toBe('2 shells');
  });

  it('groups by kind when both kinds are running, shells first', () => {
    expect(
      getPillLabel([
        agentEntry({ agentId: 'a' }),
        shellEntry({ shellId: 'bg_a' }),
        shellEntry({ shellId: 'bg_b' }),
      ]),
    ).toBe('2 shells, 1 local agent');
  });

  it('uses singular form for one running monitor', () => {
    expect(getPillLabel([monitorEntry({ monitorId: 'mon-a' })])).toBe(
      '1 monitor',
    );
  });

  it('uses plural form for multiple running monitors', () => {
    expect(
      getPillLabel([
        monitorEntry({ monitorId: 'mon-a' }),
        monitorEntry({ monitorId: 'mon-b' }),
      ]),
    ).toBe('2 monitors');
  });

  it('groups all three kinds with shells → agents → monitors order', () => {
    expect(
      getPillLabel([
        agentEntry({ agentId: 'a' }),
        shellEntry({ shellId: 'bg_a' }),
        monitorEntry({ monitorId: 'mon-a' }),
        monitorEntry({ monitorId: 'mon-b' }),
      ]),
    ).toBe('1 shell, 1 local agent, 2 monitors');
  });

  it('counts only running entries when monitors mix with terminal entries', () => {
    expect(
      getPillLabel([
        monitorEntry({ monitorId: 'mon-a', status: 'running' }),
        monitorEntry({ monitorId: 'mon-b', status: 'completed' }),
        monitorEntry({ monitorId: 'mon-c', status: 'cancelled' }),
      ]),
    ).toBe('1 monitor');
  });

  it('counts only running entries when running and terminal mix', () => {
    expect(
      getPillLabel([
        agentEntry({ agentId: 'a', status: 'running' }),
        agentEntry({ agentId: 'b', status: 'completed' }),
        shellEntry({ shellId: 'bg_a', status: 'cancelled' }),
      ]),
    ).toBe('1 local agent');
  });

  it('uses paused form when only paused entries remain', () => {
    expect(getPillLabel([agentEntry({ agentId: 'a', status: 'paused' })])).toBe(
      '1 local agent paused',
    );
  });

  it.each(['pausing', 'paused'] as const)(
    'keeps an active %s workflow out of the done tally',
    (status) => {
      expect(getPillLabel([workflowEntry({ status })])).toBe('1 workflow');
    },
  );

  it('uses generic done form when all entries are terminal', () => {
    expect(
      getPillLabel([agentEntry({ agentId: 'a', status: 'completed' })]),
    ).toBe('1 task done');
    expect(
      getPillLabel([
        agentEntry({ agentId: 'a', status: 'completed' }),
        shellEntry({ shellId: 'bg_a', status: 'failed' }),
      ]),
    ).toBe('2 tasks done');
  });

  it('counts active videos in the pill', () => {
    expect(
      getPillLabel([
        {
          kind: 'video',
          taskId: 'vid_1',
          toolCallId: 'call',
          sessionId: 's',
          operation: 'text',
          createdAt: 1,
          startTime: 1,
          status: 'running',
          phase: 'running',
          active: true,
          canRetry: false,
          outputs: [],
        },
      ]),
    ).toBe('1 video');
  });

  it('uses singular form for one running dream', () => {
    expect(getPillLabel([dreamEntry({ dreamId: 'd-1' })])).toBe('1 dream');
  });

  it('uses plural form for multiple running dreams', () => {
    expect(
      getPillLabel([
        dreamEntry({ dreamId: 'd-1' }),
        dreamEntry({ dreamId: 'd-2' }),
      ]),
    ).toBe('2 dreams');
  });

  it('places dream last in the kind ordering (shell, agent, monitor, dream)', () => {
    // Ordering is asserted explicitly because it's a UX choice — dream
    // is system-initiated (not user-triggered) and the user is least
    // likely to need it at a glance, so it sits to the right of the
    // user-launched kinds.
    expect(
      getPillLabel([
        dreamEntry({ dreamId: 'd-1' }),
        agentEntry({ agentId: 'a' }),
        shellEntry({ shellId: 'bg_a' }),
        monitorEntry({ monitorId: 'mon-a' }),
      ]),
    ).toBe('1 shell, 1 local agent, 1 monitor, 1 dream');
  });

  it('counts only running dreams when terminal dreams mix in', () => {
    // Mirrors the existing monitor + agent terminal-mix tests so dream
    // gets the same coverage profile.
    expect(
      getPillLabel([
        dreamEntry({ dreamId: 'd-a', status: 'running' }),
        dreamEntry({ dreamId: 'd-b', status: 'completed' }),
        dreamEntry({ dreamId: 'd-c', status: 'failed' }),
      ]),
    ).toBe('1 dream');
  });
});

describe('hasPendingApproval', () => {
  it('is false when no agent has a parked approval', () => {
    expect(hasPendingApproval([])).toBe(false);
    expect(hasPendingApproval([agentEntry({ agentId: 'a' })])).toBe(false);
    expect(hasPendingApproval([agentEntry({ pendingApprovals: [] })])).toBe(
      false,
    );
  });

  it('is true when an agent has at least one parked approval', () => {
    expect(
      hasPendingApproval([agentEntry({ pendingApprovals: [approval('c1')] })]),
    ).toBe(true);
  });

  it('is true when a workflow has at least one parked approval', () => {
    expect(
      hasPendingApproval([
        workflowEntry({
          pendingApprovals: [workflowApproval('wfap-1')],
        }),
      ]),
    ).toBe(true);
  });

  it('ignores kinds that cannot carry approvals', () => {
    expect(
      hasPendingApproval([
        shellEntry({ shellId: 'bg_a' }),
        dreamEntry({ dreamId: 'd-a' }),
      ]),
    ).toBe(false);
  });
});

describe('getPendingBackgroundApprovals', () => {
  it('lists agent and workflow approvals oldest first', () => {
    const late = { ...approval('c1'), at: 30 };
    const early = { ...workflowApproval('wfap-1'), name: 'Edit', at: 10 };
    const middle = { ...approval('c2'), name: 'Grep', at: 20 };
    expect(
      getPendingBackgroundApprovals([
        agentEntry({ agentId: 'a', pendingApprovals: [late] }),
        workflowEntry({ pendingApprovals: [early] }),
        agentEntry({ agentId: 'b', pendingApprovals: [middle] }),
        shellEntry({ shellId: 'bg_a' }),
        dreamEntry({ dreamId: 'd-a' }),
      ]).map(({ toolName, at }) => ({ toolName, at })),
    ).toEqual([
      { toolName: 'Edit', at: 10 },
      { toolName: 'Grep', at: 20 },
      { toolName: 'Shell', at: 30 },
    ]);
  });

  it('keeps distinct, stable keys when nested agents share a call ID', () => {
    const own = approval('call_qwen_1');
    const firstChild = { ...own, subagentId: 'child-a' };
    const secondChild = { ...own, subagentId: 'child-b' };
    const initial = getPendingBackgroundApprovals([
      agentEntry({ pendingApprovals: [own, firstChild] }),
    ]);
    const updated = getPendingBackgroundApprovals([
      agentEntry({ pendingApprovals: [own, firstChild, secondChild] }),
    ]);

    expect(new Set(updated.map(({ key }) => key)).size).toBe(3);
    expect(updated.slice(0, 2)).toEqual(initial);
  });

  it('is empty when nothing is parked', () => {
    expect(
      getPendingBackgroundApprovals([agentEntry(), workflowEntry()]),
    ).toEqual([]);
  });
});

describe('hasLargeWorkflow', () => {
  const sizeWarning = {
    axis: 'agents' as const,
    scheduledAgents: 40,
    totalTokens: 0,
    projectedTokens: 2_800_000,
    agentCap: 15,
    tokenCap: 1_500_000,
    capFromGuideline: true,
    at: 0,
  };

  it('is true for an active workflow flagged as large', () => {
    expect(hasLargeWorkflow([workflowEntry({ sizeWarning })])).toBe(true);
    expect(
      hasLargeWorkflow([workflowEntry({ status: 'paused', sizeWarning })]),
    ).toBe(true);
  });

  // The marker asks the user to consider stopping a run; a settled run has
  // nothing left to stop.
  it('is false once the flagged run settled, and without a flag', () => {
    expect(
      hasLargeWorkflow([workflowEntry({ status: 'completed', sizeWarning })]),
    ).toBe(false);
    expect(hasLargeWorkflow([workflowEntry(), agentEntry()])).toBe(false);
  });
});
