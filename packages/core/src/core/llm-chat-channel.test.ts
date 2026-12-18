import { expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';
import {
  createChannelSnapshotBuilder,
  createChatChannelAttempt,
  createChatChannelTracker,
  snapshotChatChannel,
  trackProcessedStreamChannel,
} from './llm-chat-channel.js';
import {
  modelChannelKey,
  observeModelChannel,
} from '../telemetry/model-channel.js';
import { startModelInvocationObservation } from '../telemetry/model-observation.js';

const routes = [
  {
    authType: 'openai',
    id: 'shared',
    baseUrl: 'https://default.example/v1',
    envKey: 'KEY',
  },
  {
    authType: 'openai',
    id: 'shared',
    baseUrl: 'https://selected.example/v1',
    envKey: 'KEY',
    registryBaseUrl: 'https://selected.example/v1',
  },
  {
    authType: 'openai',
    id: 'shared',
    runtimeSnapshotId: 'runtime-shared',
    isRuntimeModel: true,
  },
];

const actualConfig = {
  authType: 'openai',
  baseUrl: 'https://selected.example/v1',
  apiKeyEnvKey: 'KEY',
  reasoningRouteBaseUrl: 'https://selected.example/v1',
} as unknown as ContentGeneratorConfig;

function configWith(getRegistry: () => string | null | undefined): Config {
  return {
    getAllConfiguredModels: () => routes,
    getCurrentModelRegistryBaseUrl: getRegistry,
    getActiveRuntimeModelSnapshot: () => ({
      baseUrl: 'https://runtime.example/v1',
      apiKeyEnvKey: 'KEY',
    }),
    getContentGeneratorConfig: () => actualConfig,
  } as unknown as Config;
}

it('uses the request route selection over the session route and runtime row', async () => {
  const emit = vi.fn();
  const attempt = createChatChannelAttempt(
    configWith(() => null),
    'shared',
    actualConfig,
    emit,
  );
  const observation = observeModelChannel('s', attempt!, () => {
    const started = startModelInvocationObservation({
      sessionId: 's',
      executionId: 'call',
      model: 'shared',
      startedAt: Date.now(),
      retryAttempt: 1,
    });
    started?.update(undefined, undefined, { ttftMs: 87 });
    return started;
  });
  observation?.finish('success');
  const stream = trackProcessedStreamChannel(
    (async function* () {
      yield 'done';
    })(),
    attempt,
  );
  for await (const value of stream) {
    expect(value).toBe('done');
  }
  expect(emit).toHaveBeenCalledWith({
    channelKey: modelChannelKey(
      'openai',
      'shared',
      'https://selected.example/v1',
      'KEY',
    ),
    executionId: 'call',
    at: expect.any(Number),
    success: true,
    ttftMs: 87,
  });
});

it('downgrades a pending success when the processed stream fails, and drops aborts', async () => {
  const emit = vi.fn();
  const attempt = createChatChannelAttempt(
    configWith(() => null),
    'shared',
    actualConfig,
    emit,
  )!;
  const observation = observeModelChannel('s', attempt, () => {
    const started = startModelInvocationObservation({
      sessionId: 's',
      executionId: 'failed',
      model: 'shared',
      startedAt: Date.now(),
      retryAttempt: 1,
    });
    started?.update(undefined, undefined, { ttftMs: 40 });
    return started;
  });
  observation?.finish('success');
  const failed = trackProcessedStreamChannel(
    (async function* () {
      yield 'partial';
      throw new Error('invalid stream');
    })(),
    attempt,
  );
  await expect(
    (async () => {
      for await (const value of failed) void value;
    })(),
  ).rejects.toThrow('invalid stream');
  expect(emit).toHaveBeenCalledWith({
    channelKey: modelChannelKey(
      'openai',
      'shared',
      'https://selected.example/v1',
      'KEY',
    ),
    executionId: 'failed',
    at: expect.any(Number),
    success: false,
  });

  emit.mockClear();
  const controller = new AbortController();
  const abortedAttempt = createChatChannelAttempt(
    configWith(() => null),
    'shared',
    actualConfig,
    emit,
    undefined,
    controller.signal,
  )!;
  const abortedObservation = observeModelChannel('s', abortedAttempt, () =>
    startModelInvocationObservation({
      sessionId: 's',
      executionId: 'aborted',
      model: 'shared',
      startedAt: Date.now(),
      retryAttempt: 1,
    }),
  );
  abortedObservation?.finish('success');
  controller.abort();
  const aborted = trackProcessedStreamChannel(
    (async function* () {
      yield 'partial';
      throw new TypeError('socket reset');
    })(),
    abortedAttempt,
  );
  await expect(
    (async () => {
      for await (const value of aborted) void value;
    })(),
  ).rejects.toThrow('socket reset');
  expect(emit).not.toHaveBeenCalled();
});

it('records a failure when an abort-shaped error arrives without an aborted signal', async () => {
  const emit = vi.fn();
  const attempt = createChatChannelAttempt(
    configWith(() => null),
    'shared',
    actualConfig,
    emit,
  )!;
  const observation = observeModelChannel('s', attempt, () =>
    startModelInvocationObservation({
      sessionId: 's',
      executionId: 'abort-error-without-signal',
      model: 'shared',
      startedAt: Date.now(),
      retryAttempt: 1,
    }),
  );
  observation?.finish('success');
  const abortError = new Error('aborted');
  abortError.name = 'AbortError';
  const failed = trackProcessedStreamChannel(
    (async function* () {
      yield 'partial';
      throw abortError;
    })(),
    attempt,
  );
  await expect(
    (async () => {
      for await (const value of failed) void value;
    })(),
  ).rejects.toThrow('aborted');
  expect(emit).toHaveBeenCalledWith({
    channelKey: modelChannelKey(
      'openai',
      'shared',
      'https://selected.example/v1',
      'KEY',
    ),
    executionId: 'abort-error-without-signal',
    at: expect.any(Number),
    success: false,
  });
});

it('emits success when validation accepts a trailing error observation', async () => {
  const emit = vi.fn();
  const attempt = createChatChannelAttempt(
    configWith(() => null),
    'shared',
    actualConfig,
    emit,
  )!;
  const stream = trackProcessedStreamChannel(
    (async function* () {
      const observation = observeModelChannel('s', attempt, () =>
        startModelInvocationObservation({
          sessionId: 's',
          executionId: 'trailing-error',
          model: 'shared',
          startedAt: Date.now(),
          retryAttempt: 1,
        }),
      );
      observation?.update(undefined, undefined, { ttftMs: 42 });
      observation?.finish('error', new TypeError('terminated'));
      yield 'answer';
    })(),
    attempt,
  );
  for await (const value of stream) void value;
  expect(emit).toHaveBeenCalledWith({
    channelKey: modelChannelKey(
      'openai',
      'shared',
      'https://selected.example/v1',
      'KEY',
    ),
    executionId: 'trailing-error',
    at: expect.any(Number),
    success: true,
    ttftMs: 42,
  });
});

it('drops a pending success completed after abort', async () => {
  const emit = vi.fn();
  const controller = new AbortController();
  const attempt = createChatChannelAttempt(
    configWith(() => null),
    'shared',
    actualConfig,
    emit,
    undefined,
    controller.signal,
  )!;
  const observation = observeModelChannel('s', attempt, () =>
    startModelInvocationObservation({
      sessionId: 's',
      executionId: 'completed-after-abort',
      model: 'shared',
      startedAt: Date.now(),
      retryAttempt: 1,
    }),
  );
  observation?.finish('success');
  controller.abort();
  const completed = trackProcessedStreamChannel(
    (async function* () {
      yield 'done';
    })(),
    attempt,
  );
  for await (const value of completed) void value;
  expect(emit).not.toHaveBeenCalled();
});

it('drops a non-abort error reported after the send was aborted', () => {
  const emit = vi.fn();
  const controller = new AbortController();
  controller.abort();
  const attempt = createChatChannelAttempt(
    configWith(() => null),
    'shared',
    actualConfig,
    emit,
    undefined,
    controller.signal,
  )!;
  const observation = observeModelChannel('s', attempt, () =>
    startModelInvocationObservation({
      sessionId: 's',
      executionId: 'aborted-network',
      model: 'shared',
      startedAt: Date.now(),
      retryAttempt: 1,
    }),
  );
  observation?.finish('error', new TypeError('network reset'));
  attempt.fail();
  attempt.confirm();
  expect(emit).not.toHaveBeenCalled();
});

it('freezes route attribution at send start instead of reading live config', async () => {
  const emit = vi.fn();
  const getRoutes = vi.fn(() => routes.slice(0, 2));
  const getRegistry = vi
    .fn<() => string | null | undefined>()
    .mockReturnValue('https://selected.example/v1');
  const config = {
    getAllConfiguredModels: getRoutes,
    getCurrentModelRegistryBaseUrl: getRegistry,
    getActiveRuntimeModelSnapshot: () => undefined,
  } as unknown as Config;
  const requestConfig = {
    ...actualConfig,
    reasoningRouteBaseUrl: undefined,
  } as unknown as ContentGeneratorConfig;
  const snapshot = snapshotChatChannel(config, requestConfig);
  getRegistry.mockReturnValue(null);
  getRoutes.mockReturnValue([routes[0]]);
  const attempt = createChatChannelAttempt(
    config,
    'shared',
    requestConfig,
    emit,
    snapshot,
  );
  expect(getRoutes).toHaveBeenCalledTimes(1);
  expect(attempt).toBeDefined();
  const observation = observeModelChannel('s', attempt!, () =>
    startModelInvocationObservation({
      sessionId: 's',
      executionId: 'snapshotted',
      model: 'shared',
      startedAt: Date.now(),
      retryAttempt: 1,
    }),
  );
  observation?.finish('success');
  const stream = trackProcessedStreamChannel(
    (async function* () {
      yield 'done';
    })(),
    attempt,
  );
  for await (const value of stream) void value;
  expect(emit).toHaveBeenCalledWith({
    channelKey: modelChannelKey(
      'openai',
      'shared',
      'https://selected.example/v1',
      'KEY',
    ),
    executionId: 'snapshotted',
    at: expect.any(Number),
    success: true,
  });
});

it('withholds samples when a multi-route endpoint cannot be attributed', () => {
  const emit = vi.fn();
  const config = {
    getAllConfiguredModels: () => routes.slice(0, 2),
    getCurrentModelRegistryBaseUrl: () => undefined,
  } as unknown as Config;
  expect(
    createChatChannelAttempt(
      config,
      'shared',
      {
        authType: 'openai',
        baseUrl: 'https://unlisted.example/v1',
        apiKeyEnvKey: 'KEY',
      } as unknown as ContentGeneratorConfig,
      emit,
    ),
  ).toBeUndefined();
  expect(emit).not.toHaveBeenCalled();
});

it('builds channel snapshots only when a sample callback is present', () => {
  const config = configWith(() => null);
  expect(createChannelSnapshotBuilder(config, undefined)).toBeUndefined();
  const builder = createChannelSnapshotBuilder(config, vi.fn());
  expect(builder?.()).toMatchObject({
    routes: expect.any(Array),
    request: { authType: 'openai' },
  });
});

it('syncs the tracker when the route changes and fails attempts on stream errors', async () => {
  const emit = vi.fn();
  const config = configWith(() => null);
  const builder = createChannelSnapshotBuilder(config, emit)!;
  const overrides = { channelSnapshot: builder(actualConfig) };
  const tracker = createChatChannelTracker({
    config,
    route: { model: 'shared', config: actualConfig, overrides },
    onChannelSample: emit,
  });
  const first = tracker.current;
  expect(first).toBeDefined();
  tracker.sync({ model: 'shared', config: actualConfig, overrides });
  expect(tracker.current).toBe(first);

  const oldObservation = observeModelChannel('s', first!, () =>
    startModelInvocationObservation({
      sessionId: 's',
      executionId: 'old-route',
      model: 'shared',
      startedAt: Date.now(),
      retryAttempt: 1,
    }),
  );
  oldObservation?.finish('error');
  tracker.sync({
    model: 'shared',
    config: actualConfig,
    overrides: { channelSnapshot: builder(actualConfig) },
  });
  expect(tracker.current).not.toBe(first);
  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({ executionId: 'old-route', success: false }),
  );

  emit.mockClear();
  const second = tracker.current!;
  const newObservation = observeModelChannel('s', second, () =>
    startModelInvocationObservation({
      sessionId: 's',
      executionId: 'new-route',
      model: 'shared',
      startedAt: Date.now(),
      retryAttempt: 1,
    }),
  );
  newObservation?.finish('success');
  await expect(
    tracker.awaitProviderStream(Promise.reject(new Error('refused'))),
  ).rejects.toThrow('refused');
  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({ executionId: 'new-route', success: false }),
  );
});
