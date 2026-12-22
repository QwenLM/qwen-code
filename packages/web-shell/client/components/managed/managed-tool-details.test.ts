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
    {
      stripTurnPrefix: false,
      resolveTarget: (key) =>
        key === 'managed-child:item:child-9:item-4'
          ? { sessionId: 'child-9', itemId: 'item-4' }
          : undefined,
    },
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
