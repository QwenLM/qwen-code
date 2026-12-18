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

const mkAudit = (
  o: Partial<DaemonInboxAuditEntry> = {},
): DaemonInboxAuditEntry => ({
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
  ...o,
});

const mkAct = (
  o: Partial<DaemonInboxProposedAction> = {},
): DaemonInboxProposedAction => ({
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
  ...o,
});

const st = (x: Record<string, unknown> = {}) => ({
  models: [],
  messages: [],
  ...x,
});
const an = (x: Record<string, unknown> = {}) => ({
  answer: 'ok',
  groups: [],
  events: [],
  ...x,
});
const stats = (totalEvents: number) => ({
  totalEvents,
  clusteredCount: 0,
  autoCleanCandidates: 0,
  suppressedActiveCount: 0,
});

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
  const ctrl = new AbortController();
  expect(await client.getInboxAgent(ctrl.signal)).toEqual(state);
  const req = { modelServiceId: 'm', question: 'Why?' };
  expect(await client.analyzeInbox(req)).toEqual(reply);
  for (const [url, init] of fetch.mock.calls) {
    expect(url).toBe('http://daemon/prefix/daemon/inbox/agent');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test');
  }
  ctrl.abort();
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(fetch.mock.calls[1]?.[1]).toMatchObject({
    method: 'POST',
    body: JSON.stringify(req),
  });
  client.dispose();
});

it('supports copilot state, action plan, executeInboxActions, and undoInboxAction', async () => {
  const state: DaemonInboxAgentState = {
    models: [
      { id: 'm-fast', label: 'Fast' },
      { id: 'm-pro', label: 'Pro' },
    ],
    messages: [],
    defaultModelId: 'm-fast',
    audit: [mkAudit()],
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
      mkAct(),
      mkAct({
        actionId: 'act-2',
        kind: 'dispatch_playbook',
        risk: 'medium',
        title: 'Retry flaky CI',
        playbookId: 'ci-retry',
        promptPreview: 'Check CI logs and fix flaky test.',
      }),
      mkAct({
        actionId: 'act-3',
        kind: 'escalate_human',
        risk: 'high',
        title: 'Review perm',
        executable: false,
      }),
      mkAct({
        actionId: 'act-4',
        kind: 'defer',
        risk: 'low',
        title: 'Wait build',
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
  const execRes: DaemonInboxExecuteResult = {
    results: [
      mkAudit({
        executionId: 'exec-2',
        actionId: 'act-2',
        kind: 'dispatch_playbook',
        status: 'skipped_busy',
        detail: 'Session currently has an active turn',
        canUndo: false,
      }),
    ],
  };
  const undoRes: DaemonInboxUndoResult = {
    entry: mkAudit({
      status: 'undone',
      undoneAt: 1_700_000_005_000,
      canUndo: false,
    }),
  };

  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(state))
    .mockResolvedValueOnce(Response.json(analysis))
    .mockResolvedValueOnce(Response.json(execRes))
    .mockResolvedValueOnce(Response.json(undoRes));

  const client = new DaemonClient({
    baseUrl: 'http://daemon/prefix',
    token: 'secret',
    fetch,
  });
  expect(await client.getInboxAgent()).toEqual(state);
  expect(await client.analyzeInbox({ modelServiceId: 'm-fast' })).toEqual(
    analysis,
  );

  const checkPost = (idx: number, suffix: string, body: unknown) => {
    expect(fetch.mock.calls[idx]?.[0]).toBe(
      `http://daemon/prefix/daemon/inbox/agent${suffix}`,
    );
    expect(
      new Headers(fetch.mock.calls[idx]?.[1]?.headers).get('Authorization'),
    ).toBe('Bearer secret');
    expect(fetch.mock.calls[idx]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify(body),
    });
    expect(fetch.mock.calls[idx]?.[1]?.signal?.aborted).toBe(true);
  };

  const execCtrl = new AbortController();
  const execReq = { actionIds: ['act-2'], confirmed: true as const };
  expect(await client.executeInboxActions(execReq, execCtrl.signal)).toEqual(
    execRes,
  );
  execCtrl.abort();
  checkPost(2, '/execute', execReq);

  const undoCtrl = new AbortController();
  const undoReq = { executionId: 'exec-1' };
  expect(await client.undoInboxAction(undoReq, undoCtrl.signal)).toEqual(
    undoRes,
  );
  undoCtrl.abort();
  checkPost(3, '/undo', undoReq);
  client.dispose();
});

it('rejects malformed history, ambiguous events, invalid copilot payloads, and non-finite numbers', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
  const ev = {
    id: 'e',
    version: '1',
    kind: 'error',
    summary: 'Failure',
    occurredAt: 1,
  };

  for (const payload of [
    st({ messages: [{ role: 'assistant', text: {} }] }),
    st({ defaultModelId: '' }),
    st({ defaultModelId: 42 }),
    st({ audit: 'not-an-array' }),
    st({ audit: [mkAudit({ status: 'unknown' as never })] }),
    st({ audit: [mkAudit({ kind: 'escalate_human' as never })] }),
    st({ audit: [mkAudit({ executedAt: null as never })] }),
    st({ audit: [mkAudit({ undoneAt: 'later' as never })] }),
    st({ audit: [mkAudit(), mkAudit()] }),
  ]) {
    fetch.mockResolvedValueOnce(Response.json(payload));
    await expect(client.getInboxAgent()).rejects.toThrow(
      'Invalid inbox agent state',
    );
  }

  for (const payload of [
    an({ events: [ev, ev], reset: true }),
    an({ reset: 'yes' }),
    an({ actions: [mkAct(), mkAct()] }),
    an({ actions: [mkAct({ actionId: '' })] }),
    an({ actions: [mkAct({ kind: 'delete_repo' as never })] }),
    an({ actions: [mkAct({ risk: 'critical' as never })] }),
    an({ actions: [mkAct({ kind: 'escalate_human', executable: true })] }),
    an({ actions: [mkAct({ kind: 'defer', executable: true })] }),
    an({ stats: stats(-1) }),
    an({ stats: stats(1.5) }),
    an({
      stats: { totalEvents: 1, clusteredCount: 0, autoCleanCandidates: 0 },
    }),
  ]) {
    fetch.mockResolvedValueOnce(Response.json(payload));
    await expect(client.analyzeInbox({ modelServiceId: 'm' })).rejects.toThrow(
      'Invalid inbox analysis',
    );
  }

  for (const payload of [
    {},
    { results: [mkAudit({ status: 'invalid' as never })] },
    { results: [mkAudit(), mkAudit()] },
  ]) {
    fetch.mockResolvedValueOnce(Response.json(payload));
    await expect(
      client.executeInboxActions({ actionIds: ['act-1'], confirmed: true }),
    ).rejects.toThrow('Invalid inbox execute result');
  }

  for (const payload of [
    {},
    { entry: mkAudit({ canUndo: 'no' as never }) },
    { entry: mkAudit({ executionId: '' }) },
  ]) {
    fetch.mockResolvedValueOnce(Response.json(payload));
    await expect(
      client.undoInboxAction({ executionId: 'exec-1' }),
    ).rejects.toThrow('Invalid inbox undo result');
  }
  client.dispose();

  const badStateErr = 'Invalid inbox agent state';
  expect(() =>
    validateInboxState(st({ audit: [mkAudit({ executedAt: Number.NaN })] })),
  ).toThrow(badStateErr);
  expect(() =>
    validateInboxState(st({ audit: [mkAudit({ undoneAt: Infinity })] })),
  ).toThrow(badStateErr);
  expect(() => validateInboxAnalysis(an({ stats: stats(Infinity) }))).toThrow(
    'Invalid inbox analysis',
  );
  expect(() =>
    validateInboxExecuteResult({
      results: [mkAudit({ executedAt: -Infinity })],
    }),
  ).toThrow('Invalid inbox execute result');
  expect(() =>
    validateInboxUndoResult({ entry: mkAudit({ undoneAt: Number.NaN }) }),
  ).toThrow('Invalid inbox undo result');
});
