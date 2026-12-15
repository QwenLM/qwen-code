import { expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';
import {
  createChatChannelAttempt,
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
  const abortedAttempt = createChatChannelAttempt(
    configWith(() => null),
    'shared',
    actualConfig,
    emit,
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
  const controller = new AbortController();
  controller.abort();
  const aborted = trackProcessedStreamChannel(
    (async function* () {
      yield 'partial';
      throw new Error('aborted');
    })(),
    abortedAttempt,
    controller.signal,
  );
  await expect(
    (async () => {
      for await (const value of aborted) void value;
    })(),
  ).rejects.toThrow('aborted');
  expect(emit).not.toHaveBeenCalled();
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
