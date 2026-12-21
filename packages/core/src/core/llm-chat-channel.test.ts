import { expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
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
const selectedKey = modelChannelKey(
  'openai',
  'shared',
  'https://selected.example/v1',
  'KEY',
);
function observeAttempt(
  attempt: NonNullable<ReturnType<typeof createChatChannelAttempt>>,
  executionId: string,
  outcome: 'success' | 'error' = 'success',
  ttftMs?: number,
  error?: unknown,
) {
  const observation = observeModelChannel('s', attempt, () =>
    startModelInvocationObservation({
      sessionId: 's',
      executionId,
      model: 'shared',
      startedAt: Date.now(),
      retryAttempt: 1,
    }),
  );
  if (ttftMs !== undefined) {
    observation?.update(undefined, undefined, { ttftMs });
  }
  observation?.finish(outcome, error);
}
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
  observeAttempt(attempt!, 'call', 'success', 87);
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
    channelKey: selectedKey,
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
  observeAttempt(attempt, 'failed', 'success', 40);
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
    channelKey: selectedKey,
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
  observeAttempt(abortedAttempt, 'aborted', 'success');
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
  observeAttempt(attempt, 'abort-error-without-signal', 'success');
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
    channelKey: selectedKey,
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
    channelKey: selectedKey,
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
  observeAttempt(attempt, 'completed-after-abort', 'success');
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
  observeAttempt(
    attempt,
    'aborted-network',
    'error',
    undefined,
    new TypeError('network reset'),
  );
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
  observeAttempt(attempt!, 'snapshotted', 'success');
  const stream = trackProcessedStreamChannel(
    (async function* () {
      yield 'done';
    })(),
    attempt,
  );
  for await (const value of stream) void value;
  expect(emit).toHaveBeenCalledWith({
    channelKey: selectedKey,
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
  const config = configWith(() => 'https://registry.example/v1');
  expect(createChannelSnapshotBuilder(config, undefined)).toBeUndefined();
  const builder = createChannelSnapshotBuilder(config, vi.fn());
  expect(builder?.()).toMatchObject({
    routes: expect.any(Array),
    registryBaseUrl: 'https://registry.example/v1',
    runtime: {
      baseUrl: 'https://runtime.example/v1',
      apiKeyEnvKey: 'KEY',
    },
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
  observeAttempt(first!, 'old-route', 'error');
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
  observeAttempt(second, 'new-route', 'success');
  await expect(
    tracker.awaitProviderStream(Promise.reject(new Error('refused'))),
  ).rejects.toThrow('refused');
  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({ executionId: 'new-route', success: false }),
  );
});
it('rotates the tracker when only the route config changes', () => {
  const emit = vi.fn();
  const config = {
    getAllConfiguredModels: () =>
      ['a', 'b'].map((n) => ({
        authType: 'openai',
        id: 'shared',
        baseUrl: `https://${n}.example/v1`,
        envKey: 'KEY',
      })),
    getCurrentModelRegistryBaseUrl: () => undefined,
    getActiveRuntimeModelSnapshot: () => undefined,
  } as unknown as Config;
  const route = (n: string) =>
    ({
      authType: 'openai',
      baseUrl: `https://${n}.example/v1`,
      apiKeyEnvKey: 'KEY',
    }) as unknown as ContentGeneratorConfig;
  const routeA = route('a');
  const routeB = route('b');
  const tracker = createChatChannelTracker({
    config,
    route: { model: 'shared', config: routeA },
    onChannelSample: emit,
  });
  const first = tracker.current;
  expect(first).toBeDefined();
  tracker.sync({ model: 'shared', config: routeA });
  expect(tracker.current).toBe(first);
  tracker.sync({ model: 'shared', config: routeB });
  expect(tracker.current).not.toBe(first);
  observeAttempt(tracker.current!, 'config-route', 'success');
  tracker.current!.confirm();
  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({
      channelKey: modelChannelKey(
        'openai',
        'shared',
        'https://b.example/v1',
        'KEY',
      ),
      executionId: 'config-route',
      success: true,
    }),
  );
});
it('fails only the attempt that owned a pending stream when the route rotates', async () => {
  const emit = vi.fn();
  const config = configWith(() => null);
  const builder = createChannelSnapshotBuilder(config, emit)!;
  const tracker = createChatChannelTracker({
    config,
    route: {
      model: 'shared',
      config: actualConfig,
      overrides: { channelSnapshot: builder(actualConfig) },
    },
    onChannelSample: emit,
  });
  const first = tracker.current!;
  let rejectPending!: (error: Error) => void;
  const pending = new Promise<AsyncGenerator<GenerateContentResponse>>(
    (_, reject) => (rejectPending = reject),
  );
  const awaiting = tracker.awaitProviderStream(pending);
  tracker.sync({
    model: 'shared',
    config: actualConfig,
    overrides: { channelSnapshot: builder(actualConfig) },
  });
  const next = tracker.current!;
  expect(next).not.toBe(first);
  observeAttempt(next, 'rotated-success', 'success', 17);
  rejectPending(new Error('old stream failed'));
  await expect(awaiting).rejects.toThrow('old stream failed');
  next.confirm();
  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({
      channelKey: selectedKey,
      executionId: 'rotated-success',
      success: true,
      ttftMs: 17,
    }),
  );
});
