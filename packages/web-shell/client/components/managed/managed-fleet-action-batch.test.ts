import { expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { fetchManagedFleetSnapshot } from './managed-fleet-adapter';

const request = { clientId: 'fleet' };
const a = { sessionId: 'a' };
const b = { sessionId: 'b' };
const action = {
  ...a,
  actionId: 'approve',
  kind: 'permission',
  state: 'requested',
  createdAt: 1,
  expiresAt: Date.now() + 60000,
  options: [],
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

it('keeps healthy peers when a malformed question fails normalization', async () => {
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
        { ...a, page: { ...page, data: [question] } },
        { ...b, page: { ...page, data: [{ ...action, ...b }] } },
      ],
    },
  );
  const snapshot = await fetchManagedFleetSnapshot(provider, request);
  expect(snapshot.partialWarnings).toContain('actions');
  expect(snapshot.pendingQueue).toMatchObject([{ actionSessionId: 'b' }]);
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
  { results: [{ ...a, page: first }] },
])('keeps completed peers on second-page failure %#', async (failure) => {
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

it('propagates cancellation without retrying', async () => {
  const { batch, calls } = setup(new DOMException('aborted', 'AbortError'));
  await expect(batch([a], request)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(calls()).toHaveLength(1);
});
