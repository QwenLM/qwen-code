import { expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';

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
