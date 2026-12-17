/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import {
  validateInboxAnalysis,
  validateInboxExecuteResult,
  validateInboxState,
  validateInboxUndoResult,
} from '../../src/daemon/inbox-agent.js';
import type {
  DaemonInboxAgentState,
  DaemonInboxAnalysis,
  DaemonInboxAuditEntry,
  DaemonInboxExecuteResult,
  DaemonInboxProposedAction,
  DaemonInboxUndoResult,
} from '../../src/daemon/index.js';

function makeAuditEntry(
  overrides: Partial<DaemonInboxAuditEntry> = {},
): DaemonInboxAuditEntry {
  return {
    executionId: 'exec-1',
    actionId: 'act-1',
    kind: 'archive_session',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    eventId: 'evt-1',
    eventVersion: 'v1',
    title: 'Archive merged PR session',
    status: 'succeeded',
    executedAt: 1_700_000_000_000,
    canUndo: true,
    ...overrides,
  };
}

function makeProposedAction(
  overrides: Partial<DaemonInboxProposedAction> = {},
): DaemonInboxProposedAction {
  return {
    actionId: 'act-1',
    kind: 'archive_session',
    risk: 'low',
    title: 'Archive merged PR session',
    reason: 'PR #123 is merged and session is idle',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    eventId: 'evt-1',
    eventVersion: 'v1',
    executable: true,
    ...overrides,
  };
}

it('uses authenticated daemon REST for discovery and explicit analysis', async () => {
  const state = { models: [{ id: 'm', label: 'Model' }], messages: [] };
  const reply = { answer: 'Review', groups: [], events: [], reset: true };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(state))
    .mockResolvedValueOnce(Response.json(reply));
  const client = new DaemonClient({
    baseUrl: 'http://daemon/prefix',
    token: 'test',
    fetch,
  });
  const controller = new AbortController();
  expect(await client.getInboxAgent(controller.signal)).toEqual(state);
  const request = { modelServiceId: 'm', question: 'Why?' };
  expect(await client.analyzeInbox(request)).toEqual(reply);
  for (const [url, init] of fetch.mock.calls) {
    expect(url).toBe('http://daemon/prefix/daemon/inbox/agent');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test');
  }
  controller.abort();
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(fetch.mock.calls[1]?.[1]).toMatchObject({
    method: 'POST',
    body: JSON.stringify(request),
  });
  client.dispose();
});

it('supports copilot state, action plan, executeInboxActions, and undoInboxAction', async () => {
  const initialEntry = makeAuditEntry();
  const state: DaemonInboxAgentState = {
    models: [
      { id: 'm-fast', label: 'Fast' },
      { id: 'm-pro', label: 'Pro' },
    ],
    messages: [],
    defaultModelId: 'm-fast',
    audit: [initialEntry],
  };
  const analysis: DaemonInboxAnalysis = {
    answer: 'Found 1 cleanup and 1 playbook dispatch.',
    groups: [],
    events: [
      {
        id: 'evt-1',
        version: 'v1',
        kind: 'pr_merged_cleanup',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        summary: 'PR #123 merged',
        occurredAt: 1_700_000_000_000,
      },
    ],
    actions: [
      makeProposedAction(),
      makeProposedAction({
        actionId: 'act-2',
        kind: 'dispatch_playbook',
        risk: 'medium',
        title: 'Retry flaky CI',
        playbookId: 'ci-retry',
        promptPreview: 'Check CI logs and fix flaky test.',
        executable: true,
      }),
      makeProposedAction({
        actionId: 'act-3',
        kind: 'escalate_human',
        risk: 'high',
        title: 'Review permission prompt',
        executable: false,
      }),
      makeProposedAction({
        actionId: 'act-4',
        kind: 'defer',
        risk: 'low',
        title: 'Wait for active build',
        executable: false,
      }),
    ],
    stats: {
      totalEvents: 12,
      clusteredCount: 4,
      autoCleanCandidates: 2,
      suppressedActiveCount: 3,
    },
  };
  const executeResult: DaemonInboxExecuteResult = {
    results: [
      makeAuditEntry({
        executionId: 'exec-2',
        actionId: 'act-2',
        kind: 'dispatch_playbook',
        status: 'skipped_busy',
        detail: 'Session currently has an active turn',
        canUndo: false,
      }),
    ],
  };
  const undoResult: DaemonInboxUndoResult = {
    entry: makeAuditEntry({
      status: 'undone',
      undoneAt: 1_700_000_005_000,
      canUndo: false,
    }),
  };

  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(state))
    .mockResolvedValueOnce(Response.json(analysis))
    .mockResolvedValueOnce(Response.json(executeResult))
    .mockResolvedValueOnce(Response.json(undoResult));

  const client = new DaemonClient({
    baseUrl: 'http://daemon/prefix',
    token: 'secret',
    fetch,
  });

  expect(await client.getInboxAgent()).toEqual(state);
  expect(await client.analyzeInbox({ modelServiceId: 'm-fast' })).toEqual(
    analysis,
  );

  const execController = new AbortController();
  const execRequest = { actionIds: ['act-2'], confirmed: true as const };
  expect(
    await client.executeInboxActions(execRequest, execController.signal),
  ).toEqual(executeResult);
  execController.abort();
  expect(fetch.mock.calls[2]?.[0]).toBe(
    'http://daemon/prefix/daemon/inbox/agent/execute',
  );
  expect(
    new Headers(fetch.mock.calls[2]?.[1]?.headers).get('Authorization'),
  ).toBe('Bearer secret');
  expect(fetch.mock.calls[2]?.[1]).toMatchObject({
    method: 'POST',
    body: JSON.stringify(execRequest),
  });
  expect(fetch.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);

  const undoController = new AbortController();
  const undoRequest = { executionId: 'exec-1' };
  expect(
    await client.undoInboxAction(undoRequest, undoController.signal),
  ).toEqual(undoResult);
  undoController.abort();
  expect(fetch.mock.calls[3]?.[0]).toBe(
    'http://daemon/prefix/daemon/inbox/agent/undo',
  );
  expect(
    new Headers(fetch.mock.calls[3]?.[1]?.headers).get('Authorization'),
  ).toBe('Bearer secret');
  expect(fetch.mock.calls[3]?.[1]).toMatchObject({
    method: 'POST',
    body: JSON.stringify(undoRequest),
  });
  expect(fetch.mock.calls[3]?.[1]?.signal?.aborted).toBe(true);

  client.dispose();
});

it('rejects malformed history and ambiguous event references', async () => {
  const event = {
    id: 'e',
    version: '1',
    kind: 'error',
    summary: 'Failure',
    occurredAt: 1,
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({
        models: [],
        messages: [{ role: 'assistant', text: {} }],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        answer: 'ok',
        groups: [],
        events: [event, event],
        reset: true,
      }),
    );
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
  await expect(client.getInboxAgent()).rejects.toThrow(
    'Invalid inbox agent state',
  );
  await expect(client.analyzeInbox({ modelServiceId: 'm' })).rejects.toThrow(
    'Invalid inbox analysis',
  );
  fetch.mockResolvedValueOnce(
    Response.json({ answer: 'ok', groups: [], events: [], reset: 'yes' }),
  );
  await expect(client.analyzeInbox({ modelServiceId: 'm' })).rejects.toThrow(
    'Invalid inbox analysis',
  );
  client.dispose();
});

it('strictly validates optional copilot fields, execute results, and undo results', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

  const invalidStates: unknown[] = [
    { models: [], messages: [], defaultModelId: '' },
    { models: [], messages: [], defaultModelId: 42 },
    { models: [], messages: [], audit: 'not-an-array' },
    {
      models: [],
      messages: [],
      audit: [makeAuditEntry({ status: 'unknown' as never })],
    },
    {
      models: [],
      messages: [],
      audit: [makeAuditEntry({ kind: 'escalate_human' as never })],
    },
    {
      models: [],
      messages: [],
      audit: [makeAuditEntry({ executedAt: null as never })],
    },
    {
      models: [],
      messages: [],
      audit: [makeAuditEntry({ undoneAt: 'later' as never })],
    },
    {
      models: [],
      messages: [],
      audit: [makeAuditEntry(), makeAuditEntry()],
    },
  ];
  for (const payload of invalidStates) {
    fetch.mockResolvedValueOnce(Response.json(payload));
    await expect(client.getInboxAgent()).rejects.toThrow(
      'Invalid inbox agent state',
    );
  }

  const invalidAnalyses: unknown[] = [
    {
      answer: 'ok',
      groups: [],
      events: [],
      actions: [makeProposedAction(), makeProposedAction()],
    },
    {
      answer: 'ok',
      groups: [],
      events: [],
      actions: [makeProposedAction({ actionId: '' })],
    },
    {
      answer: 'ok',
      groups: [],
      events: [],
      actions: [makeProposedAction({ kind: 'delete_repo' as never })],
    },
    {
      answer: 'ok',
      groups: [],
      events: [],
      actions: [makeProposedAction({ risk: 'critical' as never })],
    },
    {
      answer: 'ok',
      groups: [],
      events: [],
      actions: [
        makeProposedAction({ kind: 'escalate_human', executable: true }),
      ],
    },
    {
      answer: 'ok',
      groups: [],
      events: [],
      actions: [makeProposedAction({ kind: 'defer', executable: true })],
    },
    {
      answer: 'ok',
      groups: [],
      events: [],
      stats: {
        totalEvents: -1,
        clusteredCount: 0,
        autoCleanCandidates: 0,
        suppressedActiveCount: 0,
      },
    },
    {
      answer: 'ok',
      groups: [],
      events: [],
      stats: {
        totalEvents: 1.5,
        clusteredCount: 0,
        autoCleanCandidates: 0,
        suppressedActiveCount: 0,
      },
    },
    {
      answer: 'ok',
      groups: [],
      events: [],
      stats: {
        totalEvents: 1,
        clusteredCount: 0,
        autoCleanCandidates: 0,
      },
    },
  ];
  for (const payload of invalidAnalyses) {
    fetch.mockResolvedValueOnce(Response.json(payload));
    await expect(client.analyzeInbox({ modelServiceId: 'm' })).rejects.toThrow(
      'Invalid inbox analysis',
    );
  }

  const invalidExecutePayloads: unknown[] = [
    {},
    { results: [makeAuditEntry({ status: 'invalid' as never })] },
    { results: [makeAuditEntry(), makeAuditEntry()] },
  ];
  for (const payload of invalidExecutePayloads) {
    fetch.mockResolvedValueOnce(Response.json(payload));
    await expect(
      client.executeInboxActions({ actionIds: ['act-1'], confirmed: true }),
    ).rejects.toThrow('Invalid inbox execute result');
  }

  const invalidUndoPayloads: unknown[] = [
    {},
    { entry: makeAuditEntry({ canUndo: 'no' as never }) },
    { entry: makeAuditEntry({ executionId: '' }) },
  ];
  for (const payload of invalidUndoPayloads) {
    fetch.mockResolvedValueOnce(Response.json(payload));
    await expect(
      client.undoInboxAction({ executionId: 'exec-1' }),
    ).rejects.toThrow('Invalid inbox undo result');
  }

  client.dispose();
});

it('rejects non-finite timestamps and counts directly in validators', () => {
  expect(() =>
    validateInboxState({
      models: [],
      messages: [],
      audit: [makeAuditEntry({ executedAt: Number.NaN })],
    }),
  ).toThrow('Invalid inbox agent state');
  expect(() =>
    validateInboxState({
      models: [],
      messages: [],
      audit: [makeAuditEntry({ undoneAt: Number.POSITIVE_INFINITY })],
    }),
  ).toThrow('Invalid inbox agent state');
  expect(() =>
    validateInboxAnalysis({
      answer: 'ok',
      groups: [],
      events: [],
      stats: {
        totalEvents: Number.POSITIVE_INFINITY,
        clusteredCount: 0,
        autoCleanCandidates: 0,
        suppressedActiveCount: 0,
      },
    }),
  ).toThrow('Invalid inbox analysis');
  expect(() =>
    validateInboxExecuteResult({
      results: [makeAuditEntry({ executedAt: Number.NEGATIVE_INFINITY })],
    }),
  ).toThrow('Invalid inbox execute result');
  expect(() =>
    validateInboxUndoResult({
      entry: makeAuditEntry({ undoneAt: Number.NaN }),
    }),
  ).toThrow('Invalid inbox undo result');
});
