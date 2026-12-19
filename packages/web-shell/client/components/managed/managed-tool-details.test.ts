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

it('surfaces recorded tool errors alone or alongside partial output', async () => {
  const errorOnly = managedToolDetailsLoader(
    {
      get: vi.fn(async () => ({
        input: { file_path: 'missing.ts' },
        inputStatus: 'available' as const,
        output: null,
        error: 'ENOENT: no such file',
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
  expect(await errorOnly('p1:item-err', new AbortController().signal)).toEqual({
    args: { file_path: 'missing.ts' },
    rawOutput: 'ENOENT: no such file\n[truncated]',
    notes: [],
  });

  const outputAndError = managedToolDetailsLoader(
    {
      get: vi.fn(async () => ({
        input: { command: 'exit 1' },
        inputStatus: 'available' as const,
        output: 'partial stdout',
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
  expect(
    await outputAndError('p1:item-both', new AbortController().signal),
  ).toEqual({
    args: { command: 'exit 1' },
    rawOutput: 'partial stdout\nexit code 1',
    notes: [],
  });

  const emptyOutputWithError = managedToolDetailsLoader(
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
    await emptyOutputWithError(
      'p1:item-empty-out',
      new AbortController().signal,
    ),
  ).toEqual({
    args: undefined,
    rawOutput: 'permission denied',
    notes: [],
  });
});
