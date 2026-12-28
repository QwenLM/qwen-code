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
const question = {
  id: 'q1',
  prompt: 'Choose',
  required: true,
  multiple: false,
  allowText: false,
  options: [{ id: 'o1', label: 'OK' }],
};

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

it('removes eligibility on duplicate targets across Java pages', async () => {
  const eligible = { ...action, inboxResponseEligible: true };
  const { provider } = setup(
    { data: [eligible], hasMore: true, nextCursor: 'next' },
    { data: [eligible], hasMore: false },
  );
  expect(await provider.actions!.listPending('a', request)).toMatchObject([
    { actionId: 'approve', inboxResponseEligible: false },
  ]);
});

it.each([true, false, undefined, 'true'])(
  'projects only boolean Inbox eligibility (%s)',
  async (flag) => {
    const data = [
      { ...action, inboxResponseEligible: flag },
      {
        ...action,
        actionId: 'ask',
        kind: 'question',
        questions: [question],
        inboxResponseEligible: flag,
      },
    ];
    const result = { ...page, data };
    const { provider, batch } = setup(result, {
      results: [
        { ...a, page: result },
        { ...b, page: { data: [], hasMore: false } },
      ],
    });
    const single = await provider.actions!.listPending('a', request);
    const grouped = await batch([a, b], request);
    const expected = typeof flag === 'boolean' ? flag : undefined;
    expect(single.map((item) => item.inboxResponseEligible)).toEqual([
      expected,
      expected,
    ]);
    expect(grouped.get('a')).toEqual(single);
  },
);

it.each([
  [
    'non-tool-call source',
    {
      ...action,
      inboxResponseEligible: true,
      source: { kind: 'user_operation', id: 'call-approve' },
    },
  ],
  [
    'source id differs from functionCallId',
    {
      ...action,
      inboxResponseEligible: true,
      source: { kind: 'tool_call', id: 'other-call' },
    },
  ],
  [
    'already decided with a decision receipt',
    {
      ...action,
      inboxResponseEligible: true,
      decisionReceiptId: 'receipt-1',
    },
  ],
])('projects Inbox eligibility false for %s', async (_name, act) => {
  const { provider } = setup({ data: [act], hasMore: false });
  expect(await provider.actions!.listPending('a', request)).toMatchObject([
    { actionId: 'approve', inboxResponseEligible: false },
  ]);
});

it.each([
  ['blank toolName', { ...action, toolName: ' ' }],
  [
    'permission option description object',
    {
      ...action,
      options: [{ id: 'allow', label: 'Allow', description: {} }],
    },
  ],
  [
    'permission option recommended non-boolean',
    {
      ...action,
      options: [{ id: 'allow', label: 'Allow', recommended: 'yes' }],
    },
  ],
  [
    'permission option blank id',
    { ...action, options: [{ id: ' ', label: 'Allow' }] },
  ],
  [
    'permission option blank label',
    { ...action, options: [{ id: 'allow', label: ' ' }] },
  ],
  ['empty permission options', { ...action, options: [] }],
  [
    'empty question options',
    { ...action, kind: 'question', questions: [{ ...question, options: [] }] },
  ],
  ['numeric turnId', { ...action, turnId: 42 }],
  ['blank turnId', { ...action, turnId: ' ' }],
  ['missing source', { ...action, source: undefined }],
  [
    'invalid source kind',
    { ...action, source: { kind: 'bogus', id: 'call-approve' } },
  ],
  ['blank source id', { ...action, source: { kind: 'tool_call', id: ' ' } }],
  [
    'numeric question id',
    { ...action, kind: 'question', questions: [{ ...question, id: 42 }] },
  ],
  [
    'blank question id',
    { ...action, kind: 'question', questions: [{ ...question, id: ' ' }] },
  ],
  [
    'blank question prompt',
    { ...action, kind: 'question', questions: [{ ...question, prompt: ' ' }] },
  ],
  [
    'non-boolean question multiple',
    {
      ...action,
      kind: 'question',
      questions: [{ ...question, multiple: 'no' }],
    },
  ],
  [
    'non-boolean question allowText',
    {
      ...action,
      kind: 'question',
      questions: [{ ...question, allowText: 'yes' }],
    },
  ],
  [
    'non-array question options',
    {
      ...action,
      kind: 'question',
      questions: [{ ...question, options: {} }],
    },
  ],
  [
    'blank question option id',
    {
      ...action,
      kind: 'question',
      questions: [{ ...question, options: [{ id: ' ', label: 'OK' }] }],
    },
  ],
  [
    'question option description object',
    {
      ...action,
      kind: 'question',
      questions: [
        {
          ...question,
          options: [{ id: 'o1', label: 'OK', description: {} }],
        },
      ],
    },
  ],
  [
    'question option recommended non-boolean',
    {
      ...action,
      kind: 'question',
      questions: [
        {
          ...question,
          options: [{ id: 'o1', label: 'OK', recommended: 'yes' }],
        },
      ],
    },
  ],
  ['null question entry', { ...action, kind: 'question', questions: [null] }],
  [
    'null question option entry',
    {
      ...action,
      kind: 'question',
      questions: [{ ...question, options: [null] }],
    },
  ],
  ['null permission option entry', { ...action, options: [null] }],
])('%s: single rejects and batch isolates', async (_name, invalid) => {
  const single = setup({ ...page, data: [invalid] });
  await expect(
    single.provider.actions!.listPending('a', { clientId: 'fleet' }),
  ).rejects.toMatchObject({ message: 'Invalid Action' });

  const batch = setup({
    results: [
      { ...a, page: { ...page, data: [invalid] } },
      { ...b, page: { data: [], hasMore: false } },
    ],
  });
  const result = await batch.batch([a, b], request);
  expect([...result.keys()]).toEqual(['b']);
  expect(batch.calls()).toHaveLength(1);
});

it.each(['decided', 'cancelled', 'expired'])(
  'skips malformed %s Actions before validation so live approvals survive',
  async (state) => {
    const historical = {
      ...action,
      actionId: `historical-${state}`,
      state,
      toolName: ' ',
    };
    const live = { ...action, actionId: 'live' };
    const single = setup({ ...page, data: [historical, live] });
    const singleActions = await single.provider.actions!.listPending('a', {
      clientId: 'fleet',
    });
    expect(singleActions.map((item) => item.actionId)).toEqual(['live']);

    const batch = setup({
      results: [
        { ...a, page: { ...page, data: [historical, live] } },
        { ...b, page: { data: [], hasMore: false } },
      ],
    });
    const result = await batch.batch([a, b], request);
    expect([...result.keys()]).toEqual(['a', 'b']);
    expect(result.get('a')?.map((item) => item.actionId)).toEqual(['live']);
  },
);

it.each(['tool_call', 'automation_run', 'team_plan', 'user_operation'])(
  'accepts source kind %s in single and batch reads',
  async (kind) => {
    const valid = { ...action, source: { kind, id: 'call-1' } };
    const single = setup({ ...page, data: [valid] });
    const singleActions = await single.provider.actions!.listPending('a', {
      clientId: 'fleet',
    });
    expect(singleActions).toHaveLength(1);

    const batch = setup({
      results: [
        { ...a, page: { ...page, data: [valid] } },
        { ...b, page: { data: [], hasMore: false } },
      ],
    });
    const result = await batch.batch([a, b], request);
    expect(result.get('a')).toHaveLength(1);
    expect(result.has('b')).toBe(true);
  },
);

it.each(['decided', 'cancelled', 'expired'])(
  'accepts known history state %s in single and batch reads',
  async (state) => {
    const historical = { ...action, state };
    const single = setup({ ...page, data: [historical] });
    await expect(
      single.provider.actions!.listPending('a', { clientId: 'fleet' }),
    ).resolves.toEqual([]);

    const batch = setup({
      results: [
        { ...a, page: { ...page, data: [historical] } },
        { ...b, page: { data: [], hasMore: false } },
      ],
    });
    const result = await batch.batch([a, b], request);
    expect(result.get('a')).toEqual([]);
    expect(result.has('b')).toBe(true);
  },
);

it('does not mark actions partial when all batch targets complete empty', async () => {
  const data = [a, b].map((session) => ({
    ...session,
    status: 'active',
    capabilities: { actions: true, actionQueryBatch: true },
  }));
  const { provider, calls } = setup(
    { data, hasMore: false },
    {
      results: [
        { ...a, page: { data: [], hasMore: false } },
        { ...b, page: { data: [], hasMore: false } },
      ],
    },
  );
  const snapshot = await fetchManagedFleetSnapshot(provider, request);
  expect(snapshot.partialWarnings).not.toContain('actions');
  expect(snapshot.pendingQueue).toEqual([]);
  expect(
    calls().filter(([path]) => path === 'actions/query-batch'),
  ).toHaveLength(1);
});

it('accepts valid option fields and continues single reads with cursor and includeChildren', async () => {
  const questionAction = {
    ...action,
    kind: 'question',
    questions: [
      {
        ...question,
        options: [
          { id: 'o1', label: 'OK', description: 'Detail', recommended: true },
          { id: 'o2', label: 'No' },
        ],
      },
    ],
  };
  const { provider, calls } = setup(
    { ...page, data: [questionAction], hasMore: true, nextCursor: 'next' },
    {
      ...page,
      data: [{ ...action, actionId: 'second', sessionId: 'child' }],
      hasMore: false,
    },
  );
  const result = await provider.actions!.listPending('a', {
    clientId: 'fleet',
    includeChildren: true,
  });
  expect(result.map((item) => item.actionId)).toEqual(['approve', 'second']);
  expect(calls()).toEqual([
    ['actions/query', { sessionId: 'a', limit: 20, includeChildren: true }],
    [
      'actions/query',
      {
        sessionId: 'a',
        cursor: 'next',
        limit: 20,
        includeChildren: true,
      },
    ],
  ]);
});
