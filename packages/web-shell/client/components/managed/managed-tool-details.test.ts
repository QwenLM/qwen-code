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
