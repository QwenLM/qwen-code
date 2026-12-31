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
const modelPools = [
  {
    id: 'flash',
    name: 'Flash maintenance',
    purpose: 'pr-review',
    costTier: 'flash' as const,
    allowFallback: false,
    members: [
      {
        modelServiceId: 'm',
        reasoningEffort: 'medium' as const,
        enabled: true,
      },
      { modelServiceId: 'm2', enabled: false },
      { modelServiceId: 'm', reasoningEffort: 'low' as const, enabled: true },
    ],
  },
];
const settings = {
  mode: 'assist' as const,
  modelServiceId: 'm',
  modelPools,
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
    { workspaceId: 'w', text: 'CI guide\nRun pnpm test' },
    { workspaceId: 'w', path: 'README.md' },
  ],
  policies: [policy],
};
const update = { revision: 1, settings };
const view = { ...update, workspaceIds: ['w'], modelServiceIds: ['m', 'm2'] };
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
  modelRouting: {
    outcome: 'paused' as const,
    poolId: 'flash',
    pauseReason: 'no-available-candidate' as const,
    skipped: [{ modelServiceId: 'm', reason: 'quota' as const }],
  },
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
      { knowledge: [{ workspaceId: 'w', text: '' }] },
      { modelPools: [{ ...modelPools[0], costTier: 'medium' }] },
      { modelPools: [{ ...modelPools[0], id: ' ' }] },
      { modelPools: [{ ...modelPools[0], name: 'bad\u0007' }] },
      { modelPools: [{ ...modelPools[0], extra: true }] },
      {
        modelPools: [
          (() => {
            const withoutMembers: Record<string, unknown> = {
              ...modelPools[0],
            };
            delete withoutMembers['members'];
            return withoutMembers;
          })(),
        ],
      },
      { modelServiceId: undefined },
      { modelServiceId: 'M' },
      { executionModelServiceId: 'm ' },
      { executionModelServiceId: 'inbox-http:demo' },
      { modelPools: [] },
      { modelPools: [modelPools[0], modelPools[0]] },
      ...[
        { modelServiceId: 'm' },
        { modelServiceId: 'm', enabled: 'false' },
        { modelServiceId: 'inbox-http:demo', enabled: true },
        { modelServiceId: 'm', reasoningEffort: 'medium', enabled: false },
      ].map((member) => ({
        modelPools: [
          { ...modelPools[0], members: [...modelPools[0]!.members, member] },
        ],
      })),
      {
        modelPools: [
          {
            ...modelPools[0],
            members: [{ modelServiceId: 'm', enabled: false }],
          },
        ],
      },
      {
        modelPools: [
          {
            ...modelPools[0],
            members: [
              { modelServiceId: 'm', enabled: true },
              { modelServiceId: 'm', enabled: true },
            ],
          },
        ],
      },
      {
        modelPools: [
          {
            ...modelPools[0],
            members: [
              { modelServiceId: 'm', reasoningEffort: 'ultra', enabled: true },
            ],
          },
        ],
      },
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
    invalid: [
      { ...view, revision: -1 },
      {
        ...view,
        revision: 2,
        settings: {
          ...settings,
          modelPools: [
            {
              ...modelPools[0],
              members: [{ modelServiceId: 'removed-model', enabled: true }],
            },
          ],
        },
      },
    ],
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
      { items: [{ ...item, modelRouting: { outcome: 'unknown' } }] },
      {
        items: [
          { ...item, modelRouting: { outcome: 'selected', apiKey: 'invalid' } },
        ],
      },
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
    response: {
      ...item,
      revision: 4,
      state: 'ready',
      modelRouting: {
        outcome: 'selected',
        modelServiceId: 'm',
        reasoningEffort: 'low',
        fallbackReason: 'rate-limit',
      },
    },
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

it('accepts GET settings views with temporarily unavailable pool members for UI repair', async () => {
  const staleView = {
    ...view,
    settings: {
      ...settings,
      modelPools: [
        {
          ...modelPools[0],
          members: [{ modelServiceId: 'removed-model', enabled: true }],
        },
      ],
    },
  };
  const fetch = vi
    .fn<
      Parameters<typeof globalThis.fetch>,
      ReturnType<typeof globalThis.fetch>
    >()
    .mockResolvedValueOnce(Response.json(staleView));
  const client = new DaemonClient({ baseUrl, fetch });
  try {
    await expect(client.getInboxAgentSettings()).resolves.toEqual(staleView);
  } finally {
    client.dispose();
  }
});

it('accepts a mode-off pause response that preserves unavailable members', async () => {
  const staleSettings = { ...settings, mode: 'off' as const };
  delete (staleSettings as { modelServiceId?: string }).modelServiceId;
  (staleSettings as { modelPools?: unknown }).modelPools = [
    {
      ...modelPools[0],
      members: [{ modelServiceId: 'removed-model', enabled: true }],
    },
  ];
  const pausedView = { ...view, revision: 2, settings: staleSettings };
  const fetch = vi
    .fn<
      Parameters<typeof globalThis.fetch>,
      ReturnType<typeof globalThis.fetch>
    >()
    .mockResolvedValueOnce(Response.json(pausedView));
  const client = new DaemonClient({ baseUrl, fetch });
  try {
    await expect(
      client.updateInboxAgentSettings({ revision: 1, settings: staleSettings }),
    ).resolves.toEqual(pausedView);
  } finally {
    client.dispose();
  }
});

it('accepts a GET repair view after the primary decision model is revoked', async () => {
  const revokedSettings = { ...settings, mode: 'off' as const };
  delete (revokedSettings as { modelServiceId?: string }).modelServiceId;
  const revokedView = { ...view, settings: revokedSettings };
  const fetch = vi
    .fn<
      Parameters<typeof globalThis.fetch>,
      ReturnType<typeof globalThis.fetch>
    >()
    .mockResolvedValueOnce(Response.json(revokedView));
  const client = new DaemonClient({ baseUrl, fetch });
  try {
    await expect(client.getInboxAgentSettings()).resolves.toEqual(revokedView);
  } finally {
    client.dispose();
  }
});

it('keeps unavailable models separate from effective settings on read and pause', async () => {
  const suspended = {
    ...view,
    settings: { ...settings, mode: 'off' as const },
    unavailableModels: {
      mode: 'automatic',
      executionModelServiceId: 'removed',
    },
  };
  const paused = {
    ...suspended,
    revision: 2,
    unavailableModels: { ...suspended.unavailableModels, mode: 'off' },
  };
  let response: unknown = suspended;
  const client = new DaemonClient({
    baseUrl,
    fetch: async () => Response.json(response),
  });
  try {
    await expect(client.getInboxAgentSettings()).resolves.toEqual(suspended);
    await expect(
      client.updateInboxAgentSettings({
        revision: 1,
        settings: { ...suspended.settings, executionModelServiceId: 'removed' },
      }),
    ).rejects.toThrow('Invalid Inbox Agent response');
    response = paused;
    await expect(
      client.updateInboxAgentSettings({
        revision: 1,
        settings: { ...suspended.settings, executionModelServiceId: 'removed' },
      }),
    ).resolves.toEqual(paused);
    for (const invalid of [
      { settings },
      { settings: { ...suspended.settings, modelServiceId: undefined } },
      { unavailableModels: { mode: 'automatic' } },
      { unavailableModels: { mode: 'off', modelServiceId: 'other' } },
      { unavailableModels: { mode: 'assist', executionModelServiceId: 'm2' } },
      {
        unavailableModels: {
          mode: 'off',
          executionModelServiceId: 'inbox-http:a',
        },
      },
      {
        settings: { ...suspended.settings, modelServiceId: undefined },
        unavailableModels: {
          mode: 'assist',
          executionModelServiceId: 'removed',
        },
      },
    ]) {
      response = { ...suspended, ...invalid };
      await expect(client.getInboxAgentSettings()).rejects.toThrow(
        'Invalid Inbox Agent response',
      );
    }
  } finally {
    client.dispose();
  }
});

it('accepts an inbox-http primary decision route in the settings view', async () => {
  const httpView = {
    ...view,
    modelServiceIds: ['inbox-http:a', 'm', 'm2'],
    settings: { ...settings, modelServiceId: 'inbox-http:a' },
  };
  const fetch = vi
    .fn<
      Parameters<typeof globalThis.fetch>,
      ReturnType<typeof globalThis.fetch>
    >()
    .mockResolvedValueOnce(Response.json(httpView));
  const client = new DaemonClient({ baseUrl, fetch });
  try {
    await expect(client.getInboxAgentSettings()).resolves.toEqual(httpView);
  } finally {
    client.dispose();
  }
});

it('rejects inbox-http execution models and pool members even when listed in modelServiceIds', async () => {
  const badViews = [
    {
      ...view,
      modelServiceIds: ['inbox-http:demo', 'm', 'm2'],
      settings: { ...settings, executionModelServiceId: 'inbox-http:demo' },
    },
    {
      ...view,
      modelServiceIds: ['inbox-http:demo', 'm', 'm2'],
      settings: {
        ...settings,
        modelPools: [
          {
            ...modelPools[0],
            members: [{ modelServiceId: 'inbox-http:demo', enabled: true }],
          },
        ],
      },
    },
  ];
  for (const bad of badViews) {
    const fetch = vi
      .fn<
        Parameters<typeof globalThis.fetch>,
        ReturnType<typeof globalThis.fetch>
      >()
      .mockResolvedValueOnce(Response.json(bad));
    const client = new DaemonClient({ baseUrl, fetch });
    try {
      await expect(client.getInboxAgentSettings()).rejects.toThrow(
        'Invalid Inbox Agent response',
      );
    } finally {
      client.dispose();
    }
  }
});

it('accepts omitted and explicit effort members on the same model as distinct pairs', async () => {
  const distinctView = {
    ...view,
    settings: {
      ...settings,
      modelPools: [
        {
          ...modelPools[0],
          members: [
            { modelServiceId: 'm', enabled: true },
            {
              modelServiceId: 'm',
              reasoningEffort: 'medium' as const,
              enabled: true,
            },
          ],
        },
      ],
    },
  };
  const fetch = vi
    .fn<
      Parameters<typeof globalThis.fetch>,
      ReturnType<typeof globalThis.fetch>
    >()
    .mockResolvedValueOnce(Response.json(distinctView));
  const client = new DaemonClient({ baseUrl, fetch });
  try {
    await expect(client.getInboxAgentSettings()).resolves.toEqual(distinctView);
  } finally {
    client.dispose();
  }
});

it('rejects a non-off PATCH view with an unauthorized disabled pool member', async () => {
  const badPatch = {
    ...view,
    revision: 2,
    settings: {
      ...settings,
      modelPools: [
        {
          ...modelPools[0],
          members: [
            { modelServiceId: 'removed', enabled: false },
            { modelServiceId: 'm', enabled: true },
          ],
        },
      ],
    },
  };
  const fetch = vi
    .fn<
      Parameters<typeof globalThis.fetch>,
      ReturnType<typeof globalThis.fetch>
    >()
    .mockResolvedValueOnce(Response.json(badPatch));
  const client = new DaemonClient({ baseUrl, fetch });
  try {
    await expect(client.updateInboxAgentSettings(update)).rejects.toThrow(
      'Invalid Inbox Agent response',
    );
  } finally {
    client.dispose();
  }
});
