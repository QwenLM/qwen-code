import { expect, it, vi } from 'vitest';
import { modelChannelKey, observeModelChannel } from './model-channel.js';
import {
  startModelInvocationObservation,
  withModelObservationSource,
} from './model-observation.js';

it('separates same-name routes without forwarding configuration or provider errors', () => {
  const endpoint = 'https://user:pass@private.invalid/v1?key=secret';
  const key = modelChannelKey('openai', 'same', endpoint, 'SOURCE');
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(
    new Set([
      key,
      modelChannelKey('openai', 'same', endpoint + '2', 'SOURCE'),
      modelChannelKey('openai', 'same', endpoint, 'OTHER'),
      modelChannelKey('other', 'same', endpoint, 'SOURCE'),
      modelChannelKey('openai', 'different', endpoint, 'SOURCE'),
    ]).size,
  ).toBe(5);
  const emit = vi.fn();
  const attempt = () =>
    startModelInvocationObservation({
      sessionId: 's',
      executionId: 'attempt',
      model: 'same',
      startedAt: Date.now(),
      retryAttempt: 1,
    });
  const stream = observeModelChannel('s', key, emit, () => {
    withModelObservationSource('compression', () =>
      attempt()?.finish('success'),
    );
    withModelObservationSource('hook', () => attempt()?.finish('error'));
    attempt()?.finish('cancelled');
    attempt()?.finish('interrupted');
    attempt()?.finish('error', new Error(endpoint));
    return attempt();
  });
  stream?.update(undefined, 'provider-alias', { ttftMs: 123 });
  stream?.finish('success');
  stream?.finish('error');
  expect(emit.mock.calls).toEqual([
    [
      {
        channelKey: key,
        executionId: 'attempt',
        at: expect.any(Number),
        success: false,
      },
    ],
    [
      {
        channelKey: key,
        executionId: 'attempt',
        at: expect.any(Number),
        success: true,
        ttftMs: 123,
      },
    ],
  ]);
});
