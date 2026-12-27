import { expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { fetchManagedFleetSnapshot } from './managed-fleet-adapter';
import type { ManagedAgentProvider } from './managed-agent-provider';

const request = { clientId: 'fleet' };
const a = { sessionId: 'a' };
const b = { sessionId: 'b' };
const action = {
  ...a,
  actionId: 'approve',
  kind: 'permission',
  state: 'requested',
  toolName: 'write_file',
  functionCallId: 'call-approve',
  inputRevision: 1,
  policyRevision: 'policy-1',
  source: { kind: 'tool_call', id: 'call-approve' },
  createdAt: 1,
  expiresAt: Date.now() + 60000,
  options: [{ id: 'allow', label: 'Allow' }],
};
const page = { data: [action], hasMore: false };
const first = { ...page, hasMore: true, nextCursor: 'one' };

function setup(...responses: unknown[]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const value = responses.shift();
    if (value instanceof Error) throw value;
    return value instanceof Response ? value : Response.json(value);
  });
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://fleet.example',
    fetch,
  });
  const calls = () =>
    fetch.mock.calls.map(([url, init]) => [
      String(url).split('/v1/')[1],
      JSON.parse(String(init?.body)),
    ]);
  return { provider, calls, batch: provider.actions!.listPendingBatch! };
}

it('reads 50 distinct targets in five calls and warns for a failed target', async () => {
  const data = Array.from({ length: 50 }, (_, i) => ({
    sessionId: `s${i}`,
    status: 'active',
    capabilities: { actions: true, actionQueryBatch: true },
  }));
  const groups = Array.from({ length: 5 }, (_, i) =>
    data.slice(i * 10, i * 10 + 10).map(({ sessionId }) => ({ sessionId })),
  );
  const { provider, calls } = setup(
    { data, hasMore: false },
    ...groups.map((targets) => ({
      results: targets.map(({ sessionId }) =>
        sessionId === 's0'
          ? { sessionId, error: 'session_not_found' }
          : { sessionId, page: { data: [], hasMore: false } },
      ),
    })),
  );
  const snapshot = await fetchManagedFleetSnapshot(provider, request);
  expect(calls().slice(1)).toEqual(
    groups.map((targets) => ['actions/query-batch', { targets, limit: 20 }]),
  );
  expect(snapshot.partialWarnings).toContain('actions');
});

it('only groups dual-capable sessions, ignoring sidebar flags and preserving child ownership', async () => {
  const data = [
    {
      ...a,
      capabilities: {
        actions: true,
        actionQueryBatch: true,
        childAgents: true,
      },
    },
    { ...b, capabilities: { actions: true } },
    {
      sessionId: 'c',
      capabilities: { actions: false, actionQueryBatch: true },
    },
  ].map((session) => ({
    ...session,
    pendingApproval: false,
    pendingQuestion: false,
    status: 'active',
    createdAt: 1,
    updatedAt: 2,
  }));
  const { provider, calls } = setup(
    { data, hasMore: false },
    {
      results: [
        {
          ...a,
          page: {
            ...page,
            data: [
              { ...action, sessionId: 'child' },
              { ...action, actionId: 'expired', expiresAt: 2 },
            ],
          },
        },
      ],
    },
    { data: [], hasMore: false },
  );
  const snapshot = await fetchManagedFleetSnapshot(provider, {
    ...request,
    concurrency: 1,
  });
  expect(calls().slice(1)).toEqual([
    [
      'actions/query-batch',
      { targets: [{ ...a, includeChildren: true }], limit: 20 },
    ],
    ['actions/query', { ...b, limit: 20 }],
  ]);
  expect(snapshot.pendingQueue).toMatchObject([
    { actionId: 'approve', actionSessionId: 'child' },
  ]);
  expect(snapshot.partialWarnings).not.toContain('actions');
});

it('rejects a malformed target while keeping healthy peers', async () => {
  const data = [a, b].map((session) => ({
    ...session,
    status: 'active',
    capabilities: { actions: true, actionQueryBatch: true },
  }));
  const question = { ...action, kind: 'question', questions: [{ prompt: 42 }] };
  const { provider } = setup(
    { data, hasMore: false },
    {
      results: [
        {
          ...a,
          page: {
            ...page,
            data: [{ ...action, actionId: 'approve-a' }, question],
          },
        },
        { ...b, page: { ...page, data: [{ ...action, ...b }] } },
      ],
    },
  );
  const snapshot = await fetchManagedFleetSnapshot(provider, request);
  expect(snapshot.partialWarnings).toContain('actions');
  expect(snapshot.pendingQueue).toMatchObject([
    { actionId: 'approve', actionSessionId: 'b' },
  ]);
  expect(snapshot.pendingQueue).toHaveLength(1);
});

it('keeps independent cursors, discards failed prefixes and falls back from the current page only', async () => {
  const parent = { ...a, includeChildren: true };
  const { batch, calls } = setup(
    {
      results: [
        { ...a, page: first },
        {
          ...b,
          page: { ...first, data: [{ ...action, ...b }], nextCursor: 'two' },
        },
      ],
    },
    {
      results: [
        { ...a, error: 'page_too_large' },
        { ...b, error: 'session_not_found' },
      ],
    },
    { ...first, nextCursor: 'three' },
    { ...page, data: [{ ...action, actionId: 'last' }] },
  );
  const result = await batch([parent, b], request);
  expect([...result.keys()]).toEqual(['a']);
  expect(result.get('a')?.map((x) => x.actionId)).toEqual(['approve', 'last']);
  expect(calls()).toEqual([
    ['actions/query-batch', { targets: [parent, b], limit: 20 }],
    [
      'actions/query-batch',
      {
        targets: [
          { ...parent, cursor: 'one' },
          { ...b, cursor: 'two' },
        ],
        limit: 20,
      },
    ],
    ['actions/query', { ...parent, cursor: 'one', limit: 20 }],
    ['actions/query', { ...parent, cursor: 'three', limit: 20 }],
  ]);
});

it.each([
  [
    { ...b, page },
    { ...a, page },
  ],
  [{ ...a, page }],
  [
    { ...a, page },
    { ...a, page },
  ],
])('rejects mismatched or incomplete results %#', async (...results) => {
  const { batch, calls } = setup({ results });
  expect((await batch([a, b], request)).size).toBe(0);
  expect(calls()).toHaveLength(1);
});

it.each([
  { ...a, page, error: 'page_too_large' },
  { ...a, page: { ...page, data: [{ ...action, ...b }] } },
  { ...a, page: { ...first, nextCursor: '' } },
  { ...a, page: { ...page, data: [{ ...action, actionId: { id: 'x' } }] } },
  { ...a, page: { ...page, data: [{ ...action, kind: 'question' }] } },
  { ...a, page: { ...page, data: [{ ...action, kind: 'bogus' }] } },
  { ...a, page: { ...page, data: [{ ...action, state: 'bogus' }] } },
  {
    ...a,
    page: { ...page, data: [{ ...action, expiresAt: undefined }] },
  },
  { ...a, page: { ...page, data: [{ ...action, options: undefined }] } },
  {
    ...a,
    page: { ...page, data: [{ ...action, inputPreview: {} }] },
  },
  {
    ...a,
    page: { ...page, data: [{ ...action, functionCallId: undefined }] },
  },
  {
    ...a,
    page: {
      ...page,
      data: [
        {
          ...action,
          kind: 'question',
          questions: [{ id: 'q1', prompt: 42, options: [] }],
        },
      ],
    },
  },
])(
  'isolates invalid targets without retrying or discarding peers %#',
  async (invalid) => {
    const { batch, calls } = setup({
      results: [
        invalid,
        { ...b, page: { ...page, data: [{ ...action, ...b }] } },
      ],
    });
    const result = await batch([a, b], request);
    expect([...result.keys()]).toEqual(['b']);
    expect(result.get('b')).toMatchObject([{ ...b, actionId: 'approve' }]);
    expect(calls()).toHaveLength(1);
  },
);

it.each([
  new Response(null, { status: 403 }),
  { results: [] },
  { results: null },
  {},
])('keeps completed peers when the next page fails %#', async (failure) => {
  const { batch, calls } = setup(
    {
      results: [
        { ...a, page: first },
        { ...b, page: { data: [], hasMore: false } },
      ],
    },
    failure,
  );
  expect([...(await batch([a, b], request))]).toEqual([['b', []]]);
  expect(calls()).toHaveLength(2);
});

it('drops only a target whose next cursor repeats', async () => {
  const { batch, calls } = setup(
    {
      results: [
        { ...a, page: first },
        { ...b, page: { data: [], hasMore: false } },
      ],
    },
    { results: [{ ...a, page: first }] },
  );
  expect([...(await batch([a, b], request))]).toEqual([['b', []]]);
  expect(calls()).toHaveLength(2);
});

it('drops only a target whose next cursor exceeds 512 characters', async () => {
  const { batch, calls } = setup(
    {
      results: [
        {
          ...a,
          page: {
            ...page,
            data: [{ ...action, actionId: 'first-a' }],
            hasMore: true,
            nextCursor: 'x'.repeat(513),
          },
        },
        {
          ...b,
          page: {
            ...page,
            data: [{ ...action, ...b, actionId: 'first-b' }],
            hasMore: true,
            nextCursor: 'next',
          },
        },
      ],
    },
    {
      results: [
        {
          ...b,
          page: {
            ...page,
            data: [{ ...action, ...b, actionId: 'second-b' }],
            hasMore: false,
          },
        },
      ],
    },
  );
  const result = await batch([a, b], request);
  expect([...result.keys()]).toEqual(['b']);
  expect(result.get('b')?.map((action) => action.actionId)).toEqual([
    'first-b',
    'second-b',
  ]);
  expect(calls()).toEqual([
    ['actions/query-batch', { targets: [a, b], limit: 20 }],
    ['actions/query-batch', { targets: [{ ...b, cursor: 'next' }], limit: 20 }],
  ]);
});

it.each([
  { ...a, page: { ...page, data: null } },
  {
    ...a,
    page: {
      ...page,
      data: Array.from({ length: 21 }, (_, i) => ({
        ...action,
        actionId: `extra-${i}`,
      })),
    },
  },
  { ...a, page: { ...page, hasMore: 'false' } },
  { ...a, page: { ...first, nextCursor: null } },
  { ...a, page: { ...first, nextCursor: 7 } },
  { ...a, page: { ...first, nextCursor: '   ' } },
])(
  'rejects malformed pages and cursors without discarding peers %#',
  async (invalid) => {
    const { batch, calls } = setup({
      results: [
        invalid,
        { ...b, page: { ...page, data: [{ ...action, ...b }] } },
      ],
    });
    const result = await batch([a, b], request);
    expect([...result.keys()]).toEqual(['b']);
    expect(calls()).toHaveLength(1);
  },
);

it.each([
  [{ data: null, hasMore: false }, 'Invalid Action page'],
  [
    { data: Array.from({ length: 21 }, () => action), hasMore: false },
    'Invalid Action page',
  ],
  [
    { data: [action], hasMore: 'false', nextCursor: 'two' },
    'Invalid Action page',
  ],
  [{ ...first, nextCursor: null }, 'Invalid Action cursor'],
  [{ ...first, nextCursor: 7 }, 'Invalid Action cursor'],
  [{ ...first, nextCursor: '   ' }, 'Invalid Action cursor'],
  [{ ...first, nextCursor: 'x'.repeat(513) }, 'Invalid Action cursor'],
  [
    { data: [{ ...action, sessionId: 'other' }], hasMore: false },
    'Invalid Action',
  ],
  [
    { data: [{ ...action, actionId: { id: 'x' } }], hasMore: false },
    'Invalid Action',
  ],
  [
    { data: [{ ...action, actionId: '   ' }], hasMore: false },
    'Invalid Action',
  ],
  [
    { data: [{ ...action, kind: 'question' }], hasMore: false },
    'Invalid Action',
  ],
  [{ data: [{ ...action, kind: 'bogus' }], hasMore: false }, 'Invalid Action'],
  [{ data: [{ ...action, state: 'bogus' }], hasMore: false }, 'Invalid Action'],
  [
    { data: [{ ...action, expiresAt: undefined }], hasMore: false },
    'Invalid Action',
  ],
  [
    { data: [{ ...action, options: undefined }], hasMore: false },
    'Invalid Action',
  ],
  [
    {
      data: [{ ...action, options: [{ id: 1, label: 'x' }] }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [{ ...action, options: [{ id: 'allow', label: 42 }] }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [{ data: [{ ...action, toolName: 42 }], hasMore: false }, 'Invalid Action'],
  [{ data: [{ ...action, sessionId: 42 }], hasMore: false }, 'Invalid Action'],
  [
    {
      data: [{ ...action, inputPreview: { text: 42 } }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [{ ...action, inputPreview: {} }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [{ ...action, inputPreview: { text: 'x' } }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [{ ...action, inputPreview: { truncated: false, byteLength: 5 } }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [{ ...action, inputPreview: { text: 'x', byteLength: 1 } }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [{ ...action, inputPreview: { text: 'x', truncated: false } }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [{ ...action, inputPreview: [] }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [{ ...action, inputPreview: null }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    { data: [{ ...action, functionCallId: undefined }], hasMore: false },
    'Invalid Action',
  ],
  [
    { data: [{ ...action, inputRevision: undefined }], hasMore: false },
    'Invalid Action',
  ],
  [
    { data: [{ ...action, policyRevision: ' ' }], hasMore: false },
    'Invalid Action',
  ],
  [
    { data: [{ ...action, createdAt: undefined }], hasMore: false },
    'Invalid Action',
  ],
  [
    {
      data: [{ ...action, kind: 'question', questions: [] }],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [
        {
          ...action,
          kind: 'question',
          questions: [{ id: 'q1', prompt: 'Choose', options: [] }],
        },
      ],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [
        {
          ...action,
          kind: 'question',
          questions: [{ id: 'q1', prompt: 42, options: [] }],
        },
      ],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [
        {
          ...action,
          kind: 'question',
          questions: [
            {
              id: 'q1',
              prompt: 'Choose',
              required: true,
              multiple: false,
              allowText: false,
              options: [{ id: 'o1', label: 42 }],
            },
          ],
        },
      ],
      hasMore: false,
    },
    'Invalid Action',
  ],
  [
    {
      data: [
        {
          ...action,
          kind: 'question',
          questions: [
            {
              id: 'q1',
              prompt: 'Choose',
              required: true,
              multiple: false,
              allowText: false,
              options: [{ id: 42, label: 'OK' }],
            },
          ],
        },
      ],
      hasMore: false,
    },
    'Invalid Action',
  ],
])(
  'rejects the same malformed pages on single reads %#',
  async (invalidPage, message) => {
    const { provider } = setup(invalidPage);
    await expect(
      provider.actions!.listPending('a', { clientId: 'fleet' }),
    ).rejects.toMatchObject({ message });
  },
);

it('drops only a target whose single-fallback cursor repeats', async () => {
  const { batch, calls } = setup(
    { results: [{ ...a, error: 'page_too_large' }] },
    { ...first, data: [{ ...action, actionId: 'first-single' }] },
    { ...first, data: [{ ...action, actionId: 'second-single' }] },
  );
  expect((await batch([a], request)).size).toBe(0);
  expect(calls()).toEqual([
    ['actions/query-batch', { targets: [a], limit: 20 }],
    ['actions/query', { ...a, limit: 20 }],
    ['actions/query', { ...a, cursor: 'one', limit: 20 }],
  ]);
});

it('drops a target when single fallback repeats a batch cursor', async () => {
  const { batch, calls } = setup(
    { results: [{ ...a, page: first }] },
    { results: [{ ...a, error: 'page_too_large' }] },
    { ...first, data: [{ ...action, actionId: 'fallback' }] },
  );
  expect((await batch([a], request)).size).toBe(0);
  expect(calls()).toHaveLength(3);
});

it('drops a target when single fallback returns a malformed page', async () => {
  const { batch, calls } = setup(
    { results: [{ ...a, error: 'page_too_large' }] },
    { data: null, hasMore: false },
  );
  expect((await batch([a], request)).size).toBe(0);
  expect(calls()).toHaveLength(2);
});

it('rejects an empty child sessionId even with includeChildren', async () => {
  const { batch, calls } = setup({
    results: [
      {
        ...a,
        page: { ...page, data: [{ ...action, sessionId: '   ' }] },
      },
    ],
  });
  expect((await batch([{ ...a, includeChildren: true }], request)).size).toBe(
    0,
  );
  expect(calls()).toEqual([
    [
      'actions/query-batch',
      { targets: [{ ...a, includeChildren: true }], limit: 20 },
    ],
  ]);
});

it('deduplicates duplicate sessions before batching', async () => {
  const data = [a, a, b].map((session) => ({
    ...session,
    status: 'active',
    capabilities: { actions: true, actionQueryBatch: true },
  }));
  const { provider, calls } = setup(
    { data, hasMore: false },
    {
      results: [
        { ...a, page },
        { ...b, page: { data: [], hasMore: false } },
      ],
    },
  );
  const snapshot = await fetchManagedFleetSnapshot(provider, request);
  expect(calls().filter(([path]) => path === 'actions/query-batch')).toEqual([
    ['actions/query-batch', { targets: [a, b], limit: 20 }],
  ]);
  expect(snapshot.pendingQueue).toMatchObject([
    { actionId: 'approve', actionSessionId: 'a' },
  ]);
});

it('keeps the active session when an archived duplicate precedes it', async () => {
  const capabilities = { actions: true, actionQueryBatch: true };
  const data = [
    { ...a, status: 'archived', capabilities },
    { ...a, status: 'active', capabilities },
    { ...b, status: 'active', capabilities },
  ];
  const { provider, calls } = setup(
    { data, hasMore: false },
    {
      results: [
        { ...a, page },
        { ...b, page: { data: [], hasMore: false } },
      ],
    },
  );
  const snapshot = await fetchManagedFleetSnapshot(provider, request);
  expect(calls().filter(([path]) => path === 'actions/query-batch')).toEqual([
    ['actions/query-batch', { targets: [a, b], limit: 20 }],
  ]);
  expect(snapshot.pendingQueue).toMatchObject([
    { actionId: 'approve', actionSessionId: 'a' },
  ]);
});

it.each([401, 403, 500])(
  'warns without retrying when batch HTTP fails with %i',
  async (status) => {
    const data = [a, b].map((session) => ({
      ...session,
      status: 'active',
      capabilities: { actions: true, actionQueryBatch: true },
    }));
    const { provider, calls } = setup(
      { data, hasMore: false },
      new Response(null, { status }),
    );
    const snapshot = await fetchManagedFleetSnapshot(provider, {
      ...request,
      concurrency: 1,
    });
    expect(snapshot.partialWarnings).toContain('actions');
    expect(snapshot.pendingQueue).toEqual([]);
    expect(calls()).toHaveLength(2);
    expect(calls()[1]![0]).toBe('actions/query-batch');
  },
);

it('propagates cancellation without retrying', async () => {
  const { batch, calls } = setup(new DOMException('aborted', 'AbortError'));
  await expect(batch([a], request)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(calls()).toHaveLength(1);
});

it('rejects before fetching when the signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://fleet.example',
    fetch,
  });
  await expect(
    provider.actions!.listPendingBatch!([a], {
      ...request,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch).not.toHaveBeenCalled();
});

it('stops a batch chain when aborted after the first page', async () => {
  const controller = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    controller.abort(new DOMException('stopped', 'AbortError'));
    return Response.json({ results: [{ ...a, page: first }] });
  });
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://fleet.example',
    fetch,
  });
  await expect(
    provider.actions!.listPendingBatch!([a], {
      ...request,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('propagates abort during a page_too_large fallback chain', async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    calls += 1;
    if (calls === 1) {
      return Response.json({
        results: [{ ...a, error: 'page_too_large' }],
      });
    }
    controller.abort(new DOMException('stopped', 'AbortError'));
    return Response.json(first);
  });
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://fleet.example',
    fetch,
  });
  await expect(
    provider.actions!.listPendingBatch!([a], {
      ...request,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(calls).toBe(2);
});

it('rejects a non-Error abort reason instead of returning a partial map', async () => {
  const controller = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    controller.abort('stopped');
    return Response.json({ results: [{ ...a, page: first }] });
  });
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://fleet.example',
    fetch,
  });
  await expect(
    provider.actions!.listPendingBatch!([a], {
      ...request,
      signal: controller.signal,
    }),
  ).rejects.toBe('stopped');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('propagates abort when a batch response returns its final page', async () => {
  const controller = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    controller.abort(new DOMException('stopped', 'AbortError'));
    return Response.json({ results: [{ ...a, page }] });
  });
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://fleet.example',
    fetch,
  });
  await expect(
    provider.actions!.listPendingBatch!([a], {
      ...request,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('propagates abort when a batch response carries a target error', async () => {
  const controller = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    controller.abort(new DOMException('stopped', 'AbortError'));
    return Response.json({
      results: [{ ...a, error: 'session_not_found' }],
    });
  });
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://fleet.example',
    fetch,
  });
  await expect(
    provider.actions!.listPendingBatch!([a], {
      ...request,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rethrows a non-Error abort reason from rejected batch fetch', async () => {
  const controller = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    controller.abort('stopped');
    throw 'stopped';
  });
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://fleet.example',
    fetch,
  });
  await expect(
    provider.actions!.listPendingBatch!([a], {
      ...request,
      signal: controller.signal,
    }),
  ).rejects.toBe('stopped');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('propagates abort when page_too_large fallback returns its final page', async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    calls += 1;
    if (calls === 1) {
      return Response.json({
        results: [{ ...a, error: 'page_too_large' }],
      });
    }
    controller.abort(new DOMException('stopped', 'AbortError'));
    return Response.json({ ...page, data: [{ ...action, actionId: 'final' }] });
  });
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://fleet.example',
    fetch,
  });
  await expect(
    provider.actions!.listPendingBatch!([a], {
      ...request,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(calls).toBe(2);
});

it.each([false, true])(
  'propagates abort after a single read returns (hasMore=%s)',
  async (hasMore) => {
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      controller.abort(new DOMException('stopped', 'AbortError'));
      return Response.json({
        ...page,
        hasMore,
        ...(hasMore ? { nextCursor: 'one' } : {}),
      });
    });
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://fleet.example',
      fetch,
    });
    await expect(
      provider.actions!.listPending('a', {
        ...request,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it('isolates a malformed Action from a single-read provider in Fleet snapshot', async () => {
  const malformed = {
    ...action,
    kind: 'question',
    questions: [{ prompt: 42 }],
  };
  const sessions = [a, b].map((session) => ({
    ...session,
    title: session.sessionId,
    lifecycleStatus: 'active',
    phase: 'completed',
    createdAt: 1,
    updatedAt: 2,
    capabilities: { actions: true, actionQueryBatch: true },
  }));
  const provider = {
    listSessions: vi.fn(async () => ({ sessions, hasMore: false })),
    actions: {
      listPending: vi.fn(async (sessionId: string) =>
        sessionId === 'a' ? [malformed] : [{ ...action, sessionId: 'b' }],
      ),
      respond: vi.fn(),
    },
  } as unknown as ManagedAgentProvider;
  const snapshot = await fetchManagedFleetSnapshot(provider, request);
  expect(snapshot.partialWarnings).toContain('actions');
  expect(snapshot.pendingQueue).toMatchObject([
    { actionId: 'approve', actionSessionId: 'b' },
  ]);
  expect(snapshot.pendingQueue).toHaveLength(1);
});
