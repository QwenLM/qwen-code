/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, expectTypeOf, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type * as Sdk from '../../src/daemon/index.js';

const policy = {
  id: 'p',
  name: 'CI',
  enabled: true,
  workspaceIds: ['w'],
  eventKinds: ['pr_attention' as const],
  prSignals: ['failingCi'],
  instructions: 'Check CI',
  mode: 'assist' as const,
  allowedActions: ['resume_session' as const],
  allowedPlaybooks: [],
};
const settings = {
  mode: 'assist' as const,
  modelServiceId: 'm',
  workspaceIds: ['w'],
  instructions: '',
  session: {
    strategy: 'prefer_existing' as const,
    allowCreate: false,
    useWorktree: true,
    archive: 'never' as const,
    archiveDelayMinutes: 30,
  },
  limits: {
    maxConcurrentTasks: 3,
    maxTasksPerWorkspace: 2,
    maxConcurrentDecisions: 2,
    maxModelCallsPerHour: 60,
    maxNewSessionsPerDay: 10,
    maxAttemptsPerCase: 2,
  },
  knowledge: [
    { workspaceId: 'w', text: 'CI guide' },
    { workspaceId: 'w', path: 'README.md' },
  ],
  policies: [policy],
};
const update = { revision: 1, settings };
const view = { ...update, workspaceIds: ['w'], modelServiceIds: ['m'] };
const status = {
  mode: 'assist',
  queued: 1,
  running: 0,
  callsLastHour: 2,
  createdLastDay: 0,
};
const ref = { id: 'e', version: 'v1' };
const decision = {
  id: 'd',
  caseRevision: 3,
  settingsRevision: 1,
  action: 'resume_session',
  reason: 'CI failed',
  expectedOutcome: 'CI passes',
  targetSessionId: 's',
};
const item = {
  id: 'a/b ?#',
  correlationKey: 'pr:1',
  workspaceId: 'w',
  eventRefs: [ref],
  sessionId: 's',
  policyIds: ['p'],
  state: 'awaiting_user' as const,
  title: 'PR 1',
  summary: 'CI failed',
  revision: 3,
  attempts: 0,
  createdAt: 1,
  updatedAt: 2,
  decision,
};
const query = { state: item.state, cursor: 'x+&=/#', limit: 5 };
const history = { at: 2, state: item.state, reason: 'Review', decisionId: 'd' };
const accept = { revision: 3, decisionId: 'd', choice: 'accept' as const };
const preview = { settings, eventRefs: [ref] };
const match = { eventId: 'e', policyIds: ['p'], mode: 'assist' };
const baseUrl = 'http://daemon/prefix';
const casePath = '/cases/a%2Fb%20%3F%23';

type Request = (client: DaemonClient, signal: AbortSignal) => Promise<unknown>;
const routes: Array<{
  method: string;
  path: string;
  body?: unknown;
  call: Request;
  response: unknown;
  invalid: unknown[];
}> = [
  {
    method: 'GET',
    path: '/settings',
    call: (c, s) => c.getInboxAgentSettings(s),
    response: view,
    invalid: [
      { policies: [{ ...policy, prSignals: [false] }] },
      { policies: [{ ...policy, prSignals: [] }] },
      {
        policies: [
          { ...policy, eventKinds: ['turn_errored'], prSignals: ['failingCi'] },
        ],
      },
      { policies: [{ ...policy, workspaceIds: ['other'] }] },
      { policies: [policy, policy] },
      { session: { ...settings.session, strategy: 'random' } },
      { knowledge: [{ workspaceId: 'other', text: 'a' }] },
      { knowledge: [{ workspaceId: 'w', text: 'a', path: 'b' }] },
      { knowledge: [{ workspaceId: 'w' }] },
      ...[0, -1, 1.5].map((maxAttemptsPerCase) => ({
        limits: { ...settings.limits, maxAttemptsPerCase },
      })),
    ].map((bad) => ({ ...view, settings: { ...settings, ...bad } })),
  },
  {
    method: 'PATCH',
    path: '/settings',
    body: update,
    call: (c, s) => c.updateInboxAgentSettings(update, s),
    response: { ...view, revision: 2 },
    invalid: [{ ...view, revision: -1 }],
  },
  {
    method: 'GET',
    path: '/status',
    call: (c, s) => c.getInboxAgentStatus(s),
    response: status,
    invalid: [
      { ...status, mode: 'auto' },
      { ...status, running: -1 },
    ],
  },
  {
    method: 'GET',
    path: '/cases',
    call: (c, s) => c.listInboxCases(query, s),
    response: { items: [item], nextCursor: 'next' },
    invalid: [
      { items: [{ ...item, eventRefs: [] }] },
      { items: [{ ...item, eventRefs: [ref, ref] }] },
      { items: [{ ...item, state: 'unknown' }] },
    ],
  },
  {
    method: 'GET',
    path: casePath,
    call: (c, s) => c.getInboxCase(item.id, s),
    response: { case: item, history: [history] },
    invalid: [
      { case: item, history: [{ ...history, at: 'now' }] },
      { case: { ...item, id: 'other-case' }, history: [history] },
    ],
  },
  {
    method: 'POST',
    path: `${casePath}/decision`,
    body: accept,
    call: (c, s) => c.decideInboxCase(item.id, accept, s),
    response: { ...item, revision: 4, state: 'ready' },
    invalid: [
      { ...item, decision: { ...decision, action: 'unknown' } },
      { ...item, id: 'other-case' },
    ],
  },
  {
    method: 'POST',
    path: '/preview',
    body: preview,
    call: (c, s) => c.previewInboxAgent(preview, s),
    response: { matches: [match] },
    invalid: [{ matches: [{ ...match, policyIds: [1] }] }],
  },
];

it.each(routes)(
  '$method $path sends the request and validates the reply',
  async ({ method, path, call, body, response, invalid }) => {
    const ctrl = new AbortController();
    const fetch = vi
      .fn<
        Parameters<typeof globalThis.fetch>,
        ReturnType<typeof globalThis.fetch>
      >()
      .mockResolvedValueOnce(Response.json(response));
    const client = new DaemonClient({ baseUrl, token: 'test', fetch });
    try {
      await expect(call(client, ctrl.signal)).resolves.toEqual(response);
      const [url, init] = fetch.mock.calls[0]!;
      const { origin, pathname, searchParams } = new URL(String(url));
      expect(origin + pathname).toBe(`${baseUrl}/daemon/inbox/agent${path}`);
      expect(Object.fromEntries(searchParams)).toEqual(
        path === '/cases' ? { ...query, limit: '5' } : {},
      );
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer test',
      );
      expect(init?.method ?? 'GET').toBe(method);
      expect(init?.body).toBe(JSON.stringify(body));
      ctrl.abort();
      expect(init?.signal?.aborted).toBe(true);
      for (const bad of invalid) {
        fetch.mockResolvedValueOnce(Response.json(bad));
        await expect(
          call(client, new AbortController().signal),
        ).rejects.toThrow();
      }
    } finally {
      client.dispose();
    }
  },
);

it.each(routes.filter(({ body }) => body === update || body === accept))(
  '$method $path surfaces 409 without replaying a stale revision',
  async ({ call }) => {
    const fetch = vi
      .fn<
        Parameters<typeof globalThis.fetch>,
        ReturnType<typeof globalThis.fetch>
      >()
      .mockResolvedValueOnce(Response.json({}, { status: 409 }));
    const client = new DaemonClient({ baseUrl, fetch });
    try {
      const { signal } = new AbortController();
      await expect(call(client, signal)).rejects.toMatchObject({ status: 409 });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      client.dispose();
    }
  },
);

it('handles optional listInboxCases filters and omits empty query strings', async () => {
  const emptyPage = { items: [] };
  const fetch = vi
    .fn<
      Parameters<typeof globalThis.fetch>,
      ReturnType<typeof globalThis.fetch>
    >()
    .mockResolvedValueOnce(Response.json(emptyPage))
    .mockResolvedValueOnce(Response.json(emptyPage));
  const client = new DaemonClient({ baseUrl, fetch });
  try {
    await expect(client.listInboxCases()).resolves.toEqual(emptyPage);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      `${baseUrl}/daemon/inbox/agent/cases`,
    );

    await expect(
      client.listInboxCases({ cursor: '', limit: 0 }),
    ).resolves.toEqual(emptyPage);
    const secondUrl = new URL(String(fetch.mock.calls[1]?.[0]));
    expect(secondUrl.origin + secondUrl.pathname).toBe(
      `${baseUrl}/daemon/inbox/agent/cases`,
    );
    expect(Object.fromEntries(secondUrl.searchParams)).toEqual({
      cursor: '',
      limit: '0',
    });

    fetch.mockResolvedValueOnce(
      Response.json({ error: 'boom' }, { status: 500 }),
    );
    await expect(
      client.listInboxCases({ cursor: 'secret-token' }),
    ).rejects.toThrow(/GET \/daemon\/inbox\/agent\/cases\b(?!\?)/);
  } finally {
    client.dispose();
  }
});

it('keeps case filters and pagination when URLSearchParams.size is missing', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(
    URLSearchParams.prototype,
    'size',
  );
  const fetch = vi
    .fn<
      Parameters<typeof globalThis.fetch>,
      ReturnType<typeof globalThis.fetch>
    >()
    .mockResolvedValueOnce(Response.json({ items: [] }));
  const client = new DaemonClient({ baseUrl, fetch });
  try {
    Object.defineProperty(URLSearchParams.prototype, 'size', {
      configurable: true,
      value: undefined,
    });
    await expect(
      client.listInboxCases({
        state: 'awaiting_user',
        cursor: 'a+b',
        limit: 5,
      }),
    ).resolves.toEqual({ items: [] });
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      `${baseUrl}/daemon/inbox/agent/cases?state=awaiting_user&cursor=a%2Bb&limit=5`,
    );
    if (descriptor) {
      Object.defineProperty(URLSearchParams.prototype, 'size', descriptor);
    }
    fetch.mockResolvedValueOnce(Response.json({ items: [] }));
    await client.listInboxCases({
      correlationKey: '["w","pr","github.com/o/r",7]',
      limit: 10,
    });
    const lastUrl = new URL(String(fetch.mock.calls.at(-1)?.[0]));
    expect(Object.fromEntries(lastUrl.searchParams)).toEqual({
      correlationKey: '["w","pr","github.com/o/r",7]',
      limit: '10',
    });
  } finally {
    if (descriptor) {
      Object.defineProperty(URLSearchParams.prototype, 'size', descriptor);
    }
    client.dispose();
  }
});

it('rejects invalid inbox case IDs asynchronously without calling fetch', async () => {
  const fetch = vi.fn<
    Parameters<typeof globalThis.fetch>,
    ReturnType<typeof globalThis.fetch>
  >();
  const client = new DaemonClient({ baseUrl, fetch });
  try {
    for (const badId of ['', '.', '..']) {
      await expect(client.getInboxCase(badId)).rejects.toThrow(
        'Invalid inbox case ID',
      );
      await expect(client.decideInboxCase(badId, accept)).rejects.toThrow(
        'Invalid inbox case ID',
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    client.dispose();
  }
});

it('preserves public TypeScript signatures for all inbox methods on DaemonClient', () => {
  const cancel: Sdk.DaemonInboxCaseChoice = { revision: 1, choice: 'cancel' };
  const retry: Sdk.DaemonInboxCaseChoice = { revision: 1, choice: 'retry' };
  expect([cancel.choice, retry.choice]).toEqual(['cancel', 'retry']);
  expectTypeOf<DaemonClient['getInboxAgentSettings']>().toEqualTypeOf<
    (signal?: AbortSignal) => Promise<Sdk.DaemonInboxAgentSettingsView>
  >();
  expectTypeOf<DaemonClient['updateInboxAgentSettings']>().toEqualTypeOf<
    (
      request: Pick<Sdk.DaemonInboxAgentSettingsView, 'revision' | 'settings'>,
      signal?: AbortSignal,
    ) => Promise<Sdk.DaemonInboxAgentSettingsView>
  >();
  expectTypeOf<DaemonClient['getInboxAgentStatus']>().toEqualTypeOf<
    (signal?: AbortSignal) => Promise<Sdk.DaemonInboxAgentStatus>
  >();
  expectTypeOf<DaemonClient['listInboxCases']>().toEqualTypeOf<
    (
      options?: {
        state?: Sdk.DaemonInboxCase['state'];
        cursor?: string;
        limit?: number;
        correlationKey?: string;
      },
      signal?: AbortSignal,
    ) => Promise<Sdk.DaemonInboxCasePage>
  >();
  expectTypeOf<DaemonClient['getInboxCase']>().toEqualTypeOf<
    (id: string, signal?: AbortSignal) => Promise<Sdk.DaemonInboxCaseDetail>
  >();
  expectTypeOf<DaemonClient['decideInboxCase']>().toEqualTypeOf<
    (
      id: string,
      request: Sdk.DaemonInboxCaseChoice,
      signal?: AbortSignal,
    ) => Promise<Sdk.DaemonInboxCase>
  >();
  expectTypeOf<DaemonClient['previewInboxAgent']>().toEqualTypeOf<
    (
      request: {
        settings: Sdk.DaemonInboxAgentSettings;
        eventRefs: Sdk.DaemonInboxCase['eventRefs'];
      },
      signal?: AbortSignal,
    ) => Promise<Sdk.DaemonInboxAgentPreview>
  >();
  expectTypeOf<DaemonClient['getInboxAgent']>().toEqualTypeOf<
    (signal?: AbortSignal) => Promise<Sdk.DaemonInboxAgentState>
  >();
  expectTypeOf<DaemonClient['analyzeInbox']>().toEqualTypeOf<
    (
      request: { modelServiceId: string; question?: string },
      signal?: AbortSignal,
    ) => Promise<Sdk.DaemonInboxAnalysis>
  >();
  expectTypeOf<DaemonClient['executeInboxActions']>().toEqualTypeOf<
    (
      request: {
        actionIds: string[];
        confirmed: true;
        modelServiceId?: string;
      },
      signal?: AbortSignal,
    ) => Promise<Sdk.DaemonInboxExecuteResult>
  >();
  expectTypeOf<DaemonClient['undoInboxAction']>().toEqualTypeOf<
    (
      request: { executionId: string },
      signal?: AbortSignal,
    ) => Promise<Sdk.DaemonInboxUndoResult>
  >();
  expectTypeOf<DaemonClient['setInboxAutopilot']>().toEqualTypeOf<
    (
      request: { enabled: boolean },
      signal?: AbortSignal,
    ) => Promise<Sdk.DaemonInboxAutopilotResult>
  >();
});
