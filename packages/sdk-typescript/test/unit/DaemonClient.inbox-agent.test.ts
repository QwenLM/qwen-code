/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import * as val from '../../src/daemon/inbox-agent.js';
import type * as Sdk from '../../src/daemon/index.js';
it('scopes PR tasks and report requests to an explicit workspace', () => {
  expect(() => val.getInboxPrTasksRequest('')).toThrow();
  const [path, , list] = val.getInboxPrTasksRequest('ws/a');
  expect(path).toBe('/daemon/inbox/github-pr-tasks?workspaceId=ws%2Fa');
  const task = {
    taskId: 't1',
    workspaceId: 'ws/a',
    action: 'review',
    repository: 'github.com/org/repo',
    prNumber: 1,
    headSha: 'a'.repeat(40),
    state: 'succeeded',
    modelServiceId: 'flash',
  };
  expect(list.validate({ tasks: [{ ...task, extra: 'private' }] })).toEqual([
    task,
  ]);
  expect(() =>
    list.validate({ tasks: [{ ...task, workspaceId: 'other' }] }),
  ).toThrow();
  expect(() =>
    list.validate({ tasks: [{ ...task, action: 'verify-pr' }] }),
  ).toThrow();
  for (const raw of [
    {},
    { tasks: 'no' },
    { tasks: [task, null] },
    { tasks: [{ ...task, prNumber: 0 }] },
    { tasks: [{ ...task, prNumber: 1.5 }] },
    { tasks: [{ ...task, sessionId: 1 }] },
    { tasks: [{ ...task, modelServiceId: 1 }] },
  ])
    expect(() => list.validate(raw)).toThrow();
  const failed = { ...task, state: 'failed', failureCode: 'invalid_report' };
  expect(
    list.validate({
      tasks: [
        failed,
        { ...failed, failureCode: 'private' },
        { ...task, failureCode: 'invalid_report' },
      ],
    }),
  ).toEqual([failed, { ...task, state: 'failed' }, task]);
  const [reportPath, , report] = val.getInboxPrReportRequest('ws/a', 't1');
  expect(reportPath).toBe(
    '/daemon/inbox/github-pr-tasks/t1/report?workspaceId=ws%2Fa',
  );
  expect(report.validate({ report: 'ok' })).toBe('ok');
  for (const raw of [undefined, 'ok', [], {}, { report: 1 }])
    expect(() => report.validate(raw)).toThrow('Invalid PR report');
  expect(() => val.getInboxPrReportRequest('ws/a', '../other')).toThrow();
});

it('projects scoped usage and preserves unknown counts', () => {
  const [path, , usage] = val.getInboxPrUsageRequest('ws/a', 't1');
  expect(path).toBe(
    '/daemon/inbox/github-pr-tasks/t1/usage?workspaceId=ws%2Fa',
  );
  const tokens = {
    inputTokens: 0,
    outputTokens: null,
    totalTokens: null,
    cachedTokens: null,
  };
  const summary = { ...tokens, requests: 1, unknownRequests: 1 };
  expect(
    usage.validate({ summary, requests: [{ ...tokens, secret: 'hidden' }] }),
  ).toEqual({ summary, requests: [tokens] });
  expect(() =>
    usage.validate({ summary, requests: [{ ...tokens, totalTokens: -1 }] }),
  ).toThrow();
  for (const raw of [
    { summary, requests: [] },
    { summary: { ...summary, requests: 2 }, requests: [tokens] },
    { summary: { ...summary, unknownRequests: 1.5 }, requests: [tokens] },
    { summary, requests: [tokens], maxRequests: -1 },
    { summary, requests: [tokens], elapsedMs: 1.5 },
    { summary: 'no', requests: [tokens] },
    { summary, requests: [{ ...tokens, inputTokens: 'x' }] },
  ])
    expect(() => usage.validate(raw)).toThrow('Invalid PR usage');
  expect(() => val.getInboxPrUsageRequest('ws', '../other')).toThrow();
});

const BASE = {
  workspaceId: 'ws-1',
  sessionId: 'sess-1',
  eventId: 'evt-1',
  eventVersion: 'v1',
};
const mkAudit = (
  o: Partial<Sdk.DaemonInboxAuditEntry> = {},
): Sdk.DaemonInboxAuditEntry => ({
  executionId: 'exec-1',
  actionId: 'act-1',
  kind: 'archive_session',
  title: 'Archive merged PR session',
  status: 'succeeded',
  executedAt: 1_700_000_000_000,
  canUndo: true,
  ...BASE,
  ...o,
});
const mkAct = (
  o: Partial<Sdk.DaemonInboxProposedAction> = {},
): Sdk.DaemonInboxProposedAction => ({
  actionId: 'act-1',
  kind: 'archive_session',
  risk: 'low',
  title: 'Archive merged PR session',
  reason: 'PR #123 is merged and session is idle',
  executable: true,
  ...BASE,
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

it('reads only a matching numbered event and accepts legacy analysis', async () => {
  const event = {
    id: 'e',
    version: 'v',
    kind: 'daemon_issue',
    summary: 'test',
    occurredAt: 1,
  };
  const reply = { event: { ...event, eventNumber: 123 } };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(reply))
    .mockResolvedValueOnce(Response.json(reply))
    .mockResolvedValueOnce(Response.json({ event }));
  const client = new DaemonClient({
    baseUrl: 'http://daemon/prefix',
    token: 'test',
    fetch,
  });
  try {
    for (const n of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(client.getInboxEvent(n)).rejects.toThrow();
      expect(() =>
        val.validateInboxAnalysis(
          an({ events: [{ ...event, eventNumber: n }] }),
        ),
      ).toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(val.validateInboxAnalysis(an({ events: [event] })).events).toEqual([
      event,
    ]);
    expect(await client.getInboxEvent(123)).toEqual(reply);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://daemon/prefix/daemon/inbox/events/123');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test');
    await expect(client.getInboxEvent(124)).rejects.toThrow();
    await expect(client.getInboxEvent(123)).rejects.toThrow();
  } finally {
    client.dispose();
  }
});

it('validates PR task fields in inbox event and analysis responses', () => {
  const event = {
    id: 'pr-task',
    version: 'v1',
    kind: 'pr_push',
    summary: 'Pull request updated #42',
    occurredAt: 1,
    eventNumber: 123,
    workspaceId: 'ws-1',
    taskKey: 'github.com/example/widget#42:review',
    payload: {
      deliveryId: 'delivery-1',
      repository: 'github.com/example/widget',
      prNumber: 42,
      headSha: 'abc123',
      workspaceId: 'ws-1',
      action: 'review',
    },
  };
  const [, , { validate }] = val.getInboxEventRequest(123);
  expect(validate({ event })).toEqual({ event });
  expect(val.validateInboxAnalysis(an({ events: [event] })).events).toEqual([
    event,
  ]);
  for (const patch of [
    { taskKey: 42 },
    { taskKey: '' },
    { payload: null },
    { payload: { ...event.payload, prNumber: '42' } },
    { payload: { ...event.payload, action: 'archive' } },
  ]) {
    const invalid = { ...event, ...patch };
    expect(() => validate({ event: invalid })).toThrow('Invalid inbox event');
    expect(() => val.validateInboxAnalysis(an({ events: [invalid] }))).toThrow(
      'Invalid inbox analysis',
    );
  }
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
  const state: Sdk.DaemonInboxAgentState = {
    models: [
      { id: 'm-fast', label: 'Fast' },
      { id: 'm-pro', label: 'Pro' },
    ],
    messages: [],
    defaultModelId: 'm-fast',
    audit: [mkAudit()],
  };
  const ev1 = {
    id: 'evt-1',
    version: 'v1',
    kind: 'pr_merged_cleanup',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    summary: 'PR #123 merged',
    occurredAt: 1_700_000_000_000,
  };
  const stStats = (
    totalEvents: number,
    clusteredCount = 0,
    autoCleanCandidates = 0,
    suppressedActiveCount = 0,
  ) => ({
    totalEvents,
    clusteredCount,
    autoCleanCandidates,
    suppressedActiveCount,
  });
  const a = (
    actionId: string,
    kind: Sdk.DaemonInboxProposedAction['kind'],
    risk: Sdk.DaemonInboxProposedAction['risk'],
    title: string,
    x?: Partial<Sdk.DaemonInboxProposedAction>,
  ) => mkAct({ actionId, kind, risk, title, ...x });
  const pbX = {
    playbookId: 'ci-retry',
    promptPreview: 'Check CI logs and fix flaky test.',
  };
  const analysis: Sdk.DaemonInboxAnalysis = {
    answer: 'Found 1 cleanup and 1 playbook dispatch.',
    groups: [],
    events: [ev1],
    actions: [
      mkAct(),
      a('act-2', 'dispatch_playbook', 'medium', 'Retry flaky CI', pbX),
      a('act-3', 'escalate_human', 'high', 'Review perm', {
        executable: false,
      }),
      a('act-4', 'defer', 'low', 'Wait build', { executable: false }),
    ],
    stats: stStats(12, 4, 2, 3),
  };
  const execRes: Sdk.DaemonInboxExecuteResult = {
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
  const undoRes: Sdk.DaemonInboxUndoResult = {
    entry: mkAudit({
      status: 'undone',
      undoneAt: 1_700_000_005_000,
      canUndo: false,
    }),
  };
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const r of [state, analysis, execRes, undoRes])
    fetch.mockResolvedValueOnce(Response.json(r));
  const client = new DaemonClient({
    baseUrl: 'http://daemon/prefix',
    token: 'secret',
    fetch,
  });
  expect([
    await client.getInboxAgent(),
    await client.analyzeInbox({ modelServiceId: 'm-fast' }),
  ]).toEqual([state, analysis]);
  const checkPost = (idx: number, suffix: string, body: unknown) => {
    const [url, init] = fetch.mock.calls[idx]!;
    expect([
      url,
      new Headers(init?.headers).get('Authorization'),
      init?.signal?.aborted,
    ]).toEqual([
      `http://daemon/prefix/daemon/inbox/agent${suffix}`,
      'Bearer secret',
      true,
    ]);
    expect(init).toMatchObject({ method: 'POST', body: JSON.stringify(body) });
  };
  const [execCtrl, undoCtrl] = [new AbortController(), new AbortController()];
  const execReq = { actionIds: ['act-2'], confirmed: true as const };
  const undoReq = { executionId: 'exec-1' };
  expect(await client.executeInboxActions(execReq, execCtrl.signal)).toEqual(
    execRes,
  );
  execCtrl.abort();
  checkPost(2, '/execute', execReq);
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
  const [E_ST, E_AN, E_EX, E_UN] = [
    'Invalid inbox agent state',
    'Invalid inbox analysis',
    'Invalid inbox execute result',
    'Invalid inbox undo result',
  ];
  const badReq = async (
    list: unknown[],
    fn: () => Promise<unknown>,
    msg: string,
  ) => {
    for (const p of list) {
      fetch.mockResolvedValueOnce(Response.json(p));
      await expect(fn()).rejects.toThrow(msg);
    }
  };
  await badReq(
    [
      st({ messages: [{ role: 'assistant', text: {} }] }),
      st({ defaultModelId: '' }),
      st({ defaultModelId: 42 }),
      st({ audit: 'not-an-array' }),
      st({ audit: [mkAudit({ status: 'unknown' as never })] }),
      st({ audit: [mkAudit({ kind: 'escalate_human' as never })] }),
      st({ audit: [mkAudit({ executedAt: null as never })] }),
      st({ audit: [mkAudit({ undoneAt: 'later' as never })] }),
      st({ audit: [mkAudit(), mkAudit()] }),
    ],
    () => client.getInboxAgent(),
    E_ST,
  );
  await badReq(
    [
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
    ],
    () => client.analyzeInbox({ modelServiceId: 'm' }),
    E_AN,
  );
  await badReq(
    [
      {},
      { results: [mkAudit({ status: 'invalid' as never })] },
      { results: [mkAudit(), mkAudit()] },
    ],
    () => client.executeInboxActions({ actionIds: ['act-1'], confirmed: true }),
    E_EX,
  );
  await badReq(
    [
      {},
      { entry: mkAudit({ canUndo: 'no' as never }) },
      { entry: mkAudit({ executionId: '' }) },
    ],
    () => client.undoInboxAction({ executionId: 'exec-1' }),
    E_UN,
  );
  client.dispose();
  const s = (o: Partial<Sdk.DaemonInboxAuditEntry>) =>
    st({ audit: [mkAudit(o)] });
  const vals: Array<[() => unknown, string]> = [
    [() => val.validateInboxState(s({ executedAt: Number.NaN })), E_ST],
    [() => val.validateInboxState(s({ undoneAt: Infinity })), E_ST],
    [() => val.validateInboxAnalysis(an({ stats: stats(Infinity) })), E_AN],
    [
      () =>
        val.validateInboxExecuteResult({
          results: [mkAudit({ executedAt: -Infinity })],
        }),
      E_EX,
    ],
    [
      () =>
        val.validateInboxUndoResult({
          entry: mkAudit({ undoneAt: Number.NaN }),
        }),
      E_UN,
    ],
  ];
  for (const [fn, msg] of vals) expect(fn).toThrow(msg);
});

it('serializes optional modelServiceId on executeInboxActions', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ results: [mkAudit()] }));
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    token: 'test',
    fetch,
  });
  await client.executeInboxActions({
    actionIds: ['act-1'],
    confirmed: true,
    modelServiceId: 'deepseek-flash(ch-a)',
  });
  expect(fetch.mock.calls[0]?.[0]).toBe(
    'http://daemon/daemon/inbox/agent/execute',
  );
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({
    method: 'POST',
    body: JSON.stringify({
      actionIds: ['act-1'],
      confirmed: true,
      modelServiceId: 'deepseek-flash(ch-a)',
    }),
  });
  client.dispose();
});

it('validates autopilot state, audit entry source, and setInboxAutopilot PATCH contract', async () => {
  const autopilot: Sdk.DaemonInboxAutopilotStatus = {
    enabled: false,
    running: false,
    intervalMs: 60_000,
    settleMs: 120_000,
    maxActionsPerTick: 10,
    autoArchivedCount: 3,
    lastTickAt: 1_700_000_000_000,
  };
  const updated = { ...autopilot, enabled: true };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({
        models: [{ id: 'm', label: 'M' }],
        messages: [],
        audit: [mkAudit({ source: 'autopilot' })],
        autopilot,
      }),
    )
    .mockResolvedValueOnce(Response.json({ autopilot: updated }));
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    token: 'test',
    fetch,
  });
  const state = await client.getInboxAgent();
  expect(state.autopilot).toEqual(autopilot);
  expect(state.audit?.[0]?.source).toBe('autopilot');

  const ctrl = new AbortController();
  const res = await client.setInboxAutopilot({ enabled: true }, ctrl.signal);
  expect(res).toEqual({ autopilot: updated });
  expect(fetch.mock.calls[1]?.[0]).toBe(
    'http://daemon/daemon/inbox/agent/autopilot',
  );
  expect(fetch.mock.calls[1]?.[1]).toMatchObject({
    method: 'PATCH',
    body: JSON.stringify({ enabled: true }),
  });

  expect(() =>
    val.validateInboxState({
      models: [{ id: 'm', label: 'M' }],
      messages: [],
      audit: [mkAudit({ source: 'robot' as never })],
    }),
  ).toThrow('Invalid inbox agent state');
  expect(() =>
    val.validateInboxState({
      models: [{ id: 'm', label: 'M' }],
      messages: [],
      autopilot: { ...autopilot, enabled: 'yes' },
    }),
  ).toThrow('Invalid inbox agent state');
  expect(() =>
    val.validateInboxAutopilotResult({ autopilot: { enabled: true } }),
  ).toThrow('Invalid inbox autopilot result');
  client.dispose();
});

const prSettingsView = {
  revision: 'r1',
  enabled: false,
  modelServiceId: '',
  maxConcurrentTasks: 2,
  repositories: { 'github.com/org/repo': 'ws/a' },
  models: ['flash(openai)'],
};

it('validates PR settings requests and the read view', () => {
  const ctrl = new AbortController();
  const [getPath, getLabel, getOpts] = val.inboxPrSettingsRequest();
  expect(getPath).toBe('/daemon/inbox/github-pr-settings');
  expect(getLabel).toBe('GET /daemon/inbox/github-pr-settings');
  expect(getOpts.mode).toBe('rest');
  expect('signal' in getOpts).toBe(true);
  expect('method' in getOpts).toBe(false);
  expect(getOpts.validate(prSettingsView)).toEqual(prSettingsView);
  const body = {
    revision: 'r1',
    enabled: true,
    modelServiceId: 'flash(openai)',
    maxConcurrentTasks: 3,
    repositories: { 'github.com/org/repo': 'ws/a' },
    models: ['flash(openai)'],
  };
  const [postPath, postLabel, postOpts] = val.inboxPrSettingsRequest(
    body,
    ctrl.signal,
  );
  expect(postPath).toBe('/daemon/inbox/github-pr-settings');
  expect(postLabel).toBe('POST /daemon/inbox/github-pr-settings');
  expect(postOpts).toMatchObject({
    mode: 'rest',
    signal: ctrl.signal,
    method: 'POST',
    body,
  });
  for (const change of [
    { revision: 1 },
    { enabled: 'yes' },
    { modelServiceId: 1 },
    { maxConcurrentTasks: 0 },
    { maxConcurrentTasks: 17 },
    { maxConcurrentTasks: 1.5 },
    { repositories: [] },
    { repositories: { 'github.com/org/repo': 1 } },
    { models: 'x' },
    { models: [1] },
    { models: undefined },
  ])
    expect(() =>
      val.validatePrSettings({ ...prSettingsView, ...change }),
    ).toThrow('Invalid PR settings');
  for (const raw of [undefined, null, [], 'x', {}])
    expect(() => val.validatePrSettings(raw)).toThrow('Invalid PR settings');
});

it('calls the PR settings, task, usage, and report daemon endpoints', async () => {
  const task = {
    taskId: 't1',
    workspaceId: 'ws',
    repository: 'github.com/org/repo',
    prNumber: 2,
    headSha: 'a'.repeat(40),
    action: 'review' as const,
    modelServiceId: 'flash',
    state: 'succeeded',
  };
  const tokens = {
    inputTokens: 1,
    outputTokens: 0,
    cachedTokens: null,
    totalTokens: 1,
  };
  const usage = {
    summary: { ...tokens, requests: 1, unknownRequests: 0 },
    requests: [tokens],
    maxTokens: 10,
    maxRequests: 2,
    elapsedMs: 7,
  };
  const updated = { ...prSettingsView, enabled: true };
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const value of [
    prSettingsView,
    updated,
    { tasks: [task] },
    usage,
    { report: 'ok' },
  ])
    fetch.mockResolvedValueOnce(Response.json(value));
  const client = new DaemonClient({
    baseUrl: 'http://daemon/prefix',
    token: 'test',
    fetch,
  });
  const ctrl = new AbortController();
  expect(await client.inboxPrSettings(undefined, ctrl.signal)).toEqual(
    prSettingsView,
  );
  ctrl.abort();
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  const body = {
    revision: 'r1',
    enabled: true,
    modelServiceId: 'flash(openai)',
    maxConcurrentTasks: 3,
    repositories: { 'github.com/org/repo': 'ws/a' },
  };
  expect(await client.inboxPrSettings(body)).toEqual(updated);
  expect(await client.getInboxPrTasks('ws')).toEqual([task]);
  expect(await client.getInboxPrUsage('ws', 't1')).toEqual(usage);
  expect(await client.getInboxPrReport('ws', 't1')).toBe('ok');
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    'http://daemon/prefix/daemon/inbox/github-pr-settings',
    'http://daemon/prefix/daemon/inbox/github-pr-settings',
    'http://daemon/prefix/daemon/inbox/github-pr-tasks?workspaceId=ws',
    'http://daemon/prefix/daemon/inbox/github-pr-tasks/t1/usage?workspaceId=ws',
    'http://daemon/prefix/daemon/inbox/github-pr-tasks/t1/report?workspaceId=ws',
  ]);
  for (const [, init] of fetch.mock.calls)
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test');
  expect(fetch.mock.calls[1]?.[1]).toMatchObject({
    method: 'POST',
    body: JSON.stringify(body),
  });
  expect(fetch.mock.calls[2]?.[1]?.method).toBeUndefined();
  client.dispose();
});

it('exports PR task, usage, and token count types from the daemon barrel', () => {
  const tokens: Sdk.TokenCounts = {
    inputTokens: 1,
    outputTokens: null,
    cachedTokens: null,
    totalTokens: 1,
  };
  const task: Sdk.InboxPrTask = {
    taskId: 't1',
    workspaceId: 'ws',
    repository: 'github.com/org/repo',
    prNumber: 1,
    headSha: 'a'.repeat(40),
    action: 'review',
    modelServiceId: 'flash',
    state: 'queued',
  };
  const usage: Sdk.InboxPrUsage = {
    summary: { ...tokens, requests: 1, unknownRequests: 0 },
    requests: [tokens],
  };
  expect([task.action, usage.requests.length]).toEqual(['review', 1]);
});
