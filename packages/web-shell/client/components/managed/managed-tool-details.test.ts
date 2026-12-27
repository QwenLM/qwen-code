import { expect, it, vi } from 'vitest';
import { managedToolDetailsLoader } from './managed-tool-details';

function details(overrides: Record<string, unknown> = {}) {
  return {
    input: { query: 'open pull requests' },
    inputStatus: 'available',
    output: 'saved output',
    error: null,
    truncated: false,
    resultStatus: 'available',
    mediaOmitted: false,
    ...overrides,
  };
}

it('reads the Item named by the call ID and maps its saved fields', async () => {
  const get = vi.fn().mockResolvedValue(details({ truncated: true }));
  const load = managedToolDetailsLoader({ get }, 's1', 'client-1', '[cut]');
  const signal = new AbortController().signal;
  await expect(load('p1:item-7', signal)).resolves.toEqual({
    args: { query: 'open pull requests' },
    rawOutput: 'saved output\n[cut]',
    notes: [],
  });
  expect(get).toHaveBeenCalledWith('s1', 'item-7', {
    clientId: 'client-1',
    signal,
  });
});

it('prefers a structured shell result over the legacy text fields', async () => {
  const shellResult = {
    type: 'shell_result' as const,
    version: 1 as const,
    text: 'structured text',
    output: 'structured output',
    directory: '/workspace',
    exitCode: 0,
    signal: null,
    pid: 1,
    error: null,
    outcome: 'completed' as const,
    notices: [],
    truncated: false,
    outputFiles: [],
  };
  const get = vi.fn().mockResolvedValue(
    details({
      output: 'legacy output',
      error: 'legacy error',
      shellResult,
    }),
  );
  const load = managedToolDetailsLoader({ get }, 's1', 'client-1', '[cut]');
  await expect(
    load('p1:item-7', new AbortController().signal),
  ).resolves.toEqual({
    args: { query: 'open pull requests' },
    rawOutput: shellResult,
    notes: [],
  });
});

it('turns missing and omitted data into notes', async () => {
  const get = vi.fn().mockResolvedValue(
    details({
      input: null,
      inputStatus: 'too_large',
      output: null,
      resultStatus: 'unavailable',
      mediaOmitted: true,
    }),
  );
  const load = managedToolDetailsLoader({ get }, 's1', 'client-1', '[cut]');
  await expect(
    load('p1:item-7', new AbortController().signal),
  ).resolves.toEqual({
    args: undefined,
    rawOutput: undefined,
    notes: ['input_too_large', 'result_unavailable', 'media_omitted'],
  });
});

it('adds no notes for an omitted result or a server without status fields', async () => {
  const get = vi
    .fn()
    .mockResolvedValueOnce(details({ resultStatus: 'omitted' }))
    .mockResolvedValueOnce({ input: null, output: '', truncated: false });
  const load = managedToolDetailsLoader({ get }, 's1', 'client-1', '[cut]');
  const signal = new AbortController().signal;
  expect((await load('p1:item-7', signal)).notes).toEqual([]);
  await expect(load('p1:item-8', signal)).resolves.toEqual({
    args: undefined,
    rawOutput: '',
    notes: [],
  });
});

it('preserves colons in item ids when stripTurnPrefix is false', async () => {
  const get = vi.fn(async () => ({
    input: { path: 'a.ts' },
    inputStatus: 'available' as const,
    output: 'ok',
    error: null,
    truncated: false,
    resultStatus: 'available' as const,
    mediaOmitted: false,
    shellResult: null,
  }));
  const load = managedToolDetailsLoader({ get }, 's1', 'client-1', '[cut]', {
    stripTurnPrefix: false,
  });
  const controller = new AbortController();
  await load('ns:item-7', controller.signal);

  expect(get).toHaveBeenCalledWith('s1', 'ns:item-7', {
    clientId: 'client-1',
    signal: controller.signal,
  });
});

it('renders server-folded tool errors once alongside partial output', async () => {
  const denied = managedToolDetailsLoader(
    {
      get: vi.fn(async () => ({
        input: { file_path: 'missing.ts' },
        inputStatus: 'available' as const,
        output: 'Denied by the Session permission rules.',
        error: 'Denied by the Session permission rules.',
        truncated: true,
        resultStatus: 'available' as const,
        mediaOmitted: false,
        shellResult: null,
      })),
    },
    's1',
    'client-1',
    '[truncated]',
  );
  expect(await denied('p1:item-err', new AbortController().signal)).toEqual({
    args: { file_path: 'missing.ts' },
    rawOutput: 'Denied by the Session permission rules.\n[truncated]',
    notes: [],
  });

  const partial = managedToolDetailsLoader(
    {
      get: vi.fn(async () => ({
        input: { command: 'exit 1' },
        inputStatus: 'available' as const,
        output: 'partial stdout\n\nexit code 1',
        error: 'exit code 1',
        truncated: false,
        resultStatus: 'available' as const,
        mediaOmitted: false,
        shellResult: null,
      })),
    },
    's1',
    'client-1',
    '[truncated]',
  );
  expect(await partial('p1:item-both', new AbortController().signal)).toEqual({
    args: { command: 'exit 1' },
    rawOutput: 'partial stdout\n\nexit code 1',
    notes: [],
  });
});

it('falls back to the error field only when output is absent', async () => {
  const errorOnly = managedToolDetailsLoader(
    {
      get: vi.fn(async () => ({
        input: null,
        inputStatus: 'available' as const,
        output: null,
        error: 'permission denied',
        truncated: false,
        resultStatus: 'available' as const,
        mediaOmitted: false,
        shellResult: null,
      })),
    },
    's1',
    'client-1',
    '[truncated]',
  );
  expect(
    await errorOnly('p1:item-no-output', new AbortController().signal),
  ).toEqual({
    args: undefined,
    rawOutput: 'permission denied',
    notes: [],
  });

  const emptyOutput = managedToolDetailsLoader(
    {
      get: vi.fn(async () => ({
        input: null,
        inputStatus: 'available' as const,
        output: '',
        error: 'permission denied',
        truncated: false,
        resultStatus: 'available' as const,
        mediaOmitted: false,
        shellResult: null,
      })),
    },
    's1',
    'client-1',
    '[truncated]',
  );
  expect(
    await emptyOutput('p1:item-empty-output', new AbortController().signal),
  ).toEqual({
    args: undefined,
    rawOutput: '',
    notes: [],
  });
});

it('routes scoped child tool targets to the child session and raw item id', async () => {
  const get = vi.fn().mockResolvedValue(details({ output: 'child output' }));
  const load = managedToolDetailsLoader(
    { get },
    'parent-1',
    'client-1',
    '[cut]',
    { stripTurnPrefix: false },
  );
  const signal = new AbortController().signal;

  await expect(
    load('managed-child:item:child-9:item-4', signal),
  ).resolves.toMatchObject({ rawOutput: 'child output' });
  expect(get).toHaveBeenCalledWith('child-9', 'item-4', {
    clientId: 'client-1',
    signal,
  });

  await load('parent-item-2', signal);
  expect(get).toHaveBeenLastCalledWith('parent-1', 'parent-item-2', {
    clientId: 'client-1',
    signal,
  });
});

it('coalesces concurrent reads into one deduplicated batch request and keeps single clicks on get', async () => {
  const get = vi.fn().mockResolvedValue(details({ output: 'single output' }));
  const getBatch = vi.fn().mockResolvedValue({
    items: {
      'item-read': {
        status: 'available',
        details: details({ output: 'read output' }),
      },
      'item-shell': {
        status: 'available',
        details: details({
          output: 'shell failed',
          error: 'shell failed',
          truncated: true,
        }),
      },
      'item-missing': { status: 'unavailable' },
    },
  });
  const load = managedToolDetailsLoader(
    { get, getBatch, maxBatchItems: 20 },
    's1',
    'client-1',
    '[cut]',
  );
  const signal = new AbortController().signal;

  const [readA, readDup, shell, missing] = await Promise.allSettled([
    load('p1:item-read', signal),
    load('p1:item-read', signal),
    load('p1:item-shell', signal),
    load('p1:item-missing', signal),
  ]);

  expect(getBatch).toHaveBeenCalledTimes(1);
  expect(getBatch).toHaveBeenCalledWith(
    's1',
    ['item-read', 'item-shell', 'item-missing'],
    expect.objectContaining({
      clientId: 'client-1',
      signal: expect.any(AbortSignal),
    }),
  );
  expect(get).not.toHaveBeenCalled();
  expect(readA).toEqual({
    status: 'fulfilled',
    value: {
      args: { query: 'open pull requests' },
      rawOutput: 'read output',
      notes: [],
    },
  });
  expect(readDup).toEqual(readA);
  expect(shell).toEqual({
    status: 'fulfilled',
    value: {
      args: { query: 'open pull requests' },
      rawOutput: 'shell failed\n[cut]',
      notes: [],
    },
  });
  expect(missing.status).toBe('rejected');

  await expect(load('p1:item-only', signal)).resolves.toMatchObject({
    rawOutput: 'single output',
  });
  expect(get).toHaveBeenCalledTimes(1);
  expect(getBatch).toHaveBeenCalledTimes(1);
});

it('chunks batches above maxBatchItems and separates child sessions by targetSessionId', async () => {
  const get = vi.fn().mockResolvedValue(details({ output: 'child-single' }));
  const getBatch = vi.fn(async (sid: string, ids: readonly string[]) => ({
    items: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          status: 'available' as const,
          details: details({ output: `${sid}:${id}` }),
        },
      ]),
    ),
  }));
  const load = managedToolDetailsLoader(
    { get, getBatch, maxBatchItems: 2 },
    'parent-1',
    'client-1',
    '[cut]',
    { stripTurnPrefix: false },
  );
  const signal = new AbortController().signal;

  const results = await Promise.all([
    load('item-1', signal),
    load('item-2', signal),
    load('item-3', signal),
    load('managed-child:item:child-9:c-1', signal),
    load('managed-child:item:child-9:c-2', signal),
  ]);

  expect(results.map((r) => r.rawOutput)).toEqual([
    'parent-1:item-1',
    'parent-1:item-2',
    'parent-1:item-3',
    'child-9:c-1',
    'child-9:c-2',
  ]);
  expect(getBatch).toHaveBeenCalledTimes(3);
  expect(getBatch.mock.calls.map(([sid, ids]) => [sid, ids])).toEqual([
    ['parent-1', ['item-1', 'item-2']],
    ['parent-1', ['item-3']],
    ['child-9', ['c-1', 'c-2']],
  ]);
  expect(get).not.toHaveBeenCalled();
});

it('isolates per-card aborts and aborts the chunk request only when every waiter aborts', async () => {
  const get = vi.fn();
  const capturedSignals: AbortSignal[] = [];
  let resolveBatch!: (value: {
    items: Record<
      string,
      { status: 'available'; details: ReturnType<typeof details> }
    >;
  }) => void;
  const getBatch = vi.fn((_sid: string, _ids: readonly string[], opts) => {
    capturedSignals.push(opts.signal);
    return new Promise<{
      items: Record<
        string,
        { status: 'available'; details: ReturnType<typeof details> }
      >;
    }>((resolve) => {
      resolveBatch = resolve;
    });
  });
  const load = managedToolDetailsLoader(
    { get, getBatch, maxBatchItems: 20 },
    's1',
    'client-1',
    '[cut]',
  );

  const a = new AbortController();
  const b = new AbortController();
  const c = new AbortController();
  const pA = load('p1:item-a', a.signal);
  const pB = load('p1:item-b', b.signal);
  const pC = load('p1:item-c', c.signal);
  // Aborting before microtask flush omits item-a from the outgoing batch.
  a.abort();
  await expect(pA).rejects.toThrow();

  await Promise.resolve();
  expect(getBatch).toHaveBeenCalledTimes(1);
  expect(getBatch.mock.calls[0][1]).toEqual(['item-b', 'item-c']);
  expect(capturedSignals[0].aborted).toBe(false);

  // Aborting one in-flight sibling rejects only that waiter without aborting the batch HTTP request.
  b.abort();
  await expect(pB).rejects.toThrow();
  expect(capturedSignals[0].aborted).toBe(false);

  resolveBatch({
    items: {
      'item-b': { status: 'available', details: details({ output: 'b' }) },
      'item-c': { status: 'available', details: details({ output: 'c' }) },
    },
  });
  await expect(pC).resolves.toMatchObject({ rawOutput: 'c' });

  // Aborting all in-flight waiters aborts the underlying HTTP request.
  const d = new AbortController();
  const e = new AbortController();
  const pD = load('p1:item-d', d.signal);
  const pE = load('p1:item-e', e.signal);
  await Promise.resolve();
  expect(capturedSignals[1].aborted).toBe(false);
  d.abort();
  expect(capturedSignals[1].aborted).toBe(false);
  e.abort();
  expect(capturedSignals[1].aborted).toBe(true);
  await expect(pD).rejects.toThrow();
  await expect(pE).rejects.toThrow();
});

it('falls back to single-item get when an older server returns 404 not_found for batch-get', async () => {
  const get = vi.fn(async (_sid: string, itemId: string) =>
    details({ output: `fallback:${itemId}` }),
  );
  const notFound = Object.assign(new Error('Not found'), {
    status: 404,
    code: 'not_found',
  });
  const getBatch = vi.fn().mockRejectedValue(notFound);
  const load = managedToolDetailsLoader(
    { get, getBatch, maxBatchItems: 20 },
    's1',
    'client-1',
    '[cut]',
  );
  const signal = new AbortController().signal;

  const first = await Promise.all([
    load('p1:item-1', signal),
    load('p1:item-2', signal),
  ]);
  expect(first.map((r) => r.rawOutput)).toEqual([
    'fallback:item-1',
    'fallback:item-2',
  ]);
  expect(getBatch).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledTimes(2);

  // Subsequent batches skip the unsupported batch route directly.
  const second = await Promise.all([
    load('p1:item-3', signal),
    load('p1:item-4', signal),
  ]);
  expect(second.map((r) => r.rawOutput)).toEqual([
    'fallback:item-3',
    'fallback:item-4',
  ]);
  expect(getBatch).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledTimes(4);
});
