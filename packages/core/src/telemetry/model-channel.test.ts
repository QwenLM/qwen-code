import { expect, it, vi } from 'vitest';
import {
  createModelChannelAttempt,
  modelChannelKey,
  modelChannelKeyForCatalogModel,
  modelChannelKeyForRequest,
  observeModelChannel,
} from './model-channel.js';
import {
  startModelInvocationObservation,
  withModelObservationSource,
} from './model-observation.js';
const observation = (executionId = 'attempt') =>
  startModelInvocationObservation({
    sessionId: 's',
    executionId,
    model: 'same',
    startedAt: Date.now(),
    retryAttempt: 1,
  });
it('separates same-name routes and downgrades pending success when validation fails', () => {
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
  const attempt = createModelChannelAttempt(key, emit);
  const stream = observeModelChannel('s', attempt, () => {
    withModelObservationSource('compression', () =>
      observation()?.finish('error'),
    );
    withModelObservationSource('hook', () => observation()?.finish('error'));
    observation()?.finish('cancelled');
    observation()?.finish('interrupted');
    observation('failed-attempt')?.finish('error', new Error(endpoint));
    return observation('successful-attempt');
  });
  stream?.update(undefined, 'provider-alias', { ttftMs: 123 });
  stream?.finish('success');
  expect(emit).toHaveBeenCalledTimes(1);
  expect(emit).toHaveBeenLastCalledWith({
    channelKey: key,
    executionId: 'failed-attempt',
    at: expect.any(Number),
    success: false,
  });
  attempt.confirm();
  expect(emit).toHaveBeenCalledTimes(2);
  expect(emit).toHaveBeenLastCalledWith({
    channelKey: key,
    executionId: 'successful-attempt',
    at: expect.any(Number),
    success: true,
    ttftMs: 123,
  });
  const failedEmit = vi.fn();
  const failedAttempt = createModelChannelAttempt(key, failedEmit);
  const failedStream = observeModelChannel('s', failedAttempt, observation);
  failedStream?.update(undefined, undefined, { ttftMs: 321 });
  failedStream?.finish('success');
  expect(failedEmit).not.toHaveBeenCalled();
  failedAttempt.fail();
  failedAttempt.confirm();
  expect(failedEmit).toHaveBeenCalledTimes(1);
  expect(failedEmit).toHaveBeenCalledWith({
    channelKey: key,
    executionId: 'attempt',
    at: expect.any(Number),
    success: false,
  });
  const cancelledEmit = vi.fn();
  const cancelledAttempt = createModelChannelAttempt(key, cancelledEmit);
  const cancelledStream = observeModelChannel(
    's',
    cancelledAttempt,
    observation,
  );
  cancelledStream?.finish('success');
  cancelledAttempt.cancel();
  cancelledAttempt.confirm();
  expect(cancelledEmit).not.toHaveBeenCalled();
});
it('defers error observations until validation commits the attempt', () => {
  const key = modelChannelKey(
    'openai',
    'same',
    'https://route.example/v1',
    'SOURCE',
  );
  const emit = vi.fn();
  const attempt = createModelChannelAttempt(key, emit);
  const stream = observeModelChannel('s', attempt, observation);
  stream?.update(undefined, undefined, { ttftMs: 456 });
  stream?.finish('error', new Error('terminated'));
  expect(emit).not.toHaveBeenCalled();
  attempt.confirm();
  expect(emit).toHaveBeenCalledWith({
    channelKey: key,
    executionId: 'attempt',
    at: expect.any(Number),
    success: true,
    ttftMs: 456,
  });
  const failedEmit = vi.fn();
  const failedAttempt = createModelChannelAttempt(key, failedEmit);
  const failedStream = observeModelChannel('s', failedAttempt, observation);
  failedStream?.update(undefined, undefined, { ttftMs: 789 });
  failedStream?.finish('error', new Error('boom'));
  expect(failedEmit).not.toHaveBeenCalled();
  failedAttempt.fail();
  expect(failedEmit).toHaveBeenCalledWith({
    channelKey: key,
    executionId: 'attempt',
    at: expect.any(Number),
    success: false,
  });
});
it('flushes each failed attempt and drops pending errors after abort', () => {
  const key = modelChannelKey(
    'openai',
    'same',
    'https://route.example/v1',
    'SOURCE',
  );
  const emit = vi.fn();
  const attempt = createModelChannelAttempt(key, emit);
  let second: ReturnType<typeof observation>;
  observeModelChannel('s', attempt, () => {
    observation('first-failure')?.finish('error');
    withModelObservationSource('hook', () =>
      observation('noise')?.finish('error'),
    );
    second = observation('second-failure');
    return second;
  });
  expect(emit).not.toHaveBeenCalled();
  second?.finish('error');
  attempt.fail();
  expect(emit.mock.calls.map(([sample]) => sample.executionId)).toEqual([
    'first-failure',
    'second-failure',
  ]);
  const controller = new AbortController();
  const abortedEmit = vi.fn();
  const abortedAttempt = createModelChannelAttempt(
    key,
    abortedEmit,
    controller.signal,
  );
  let late: ReturnType<typeof observation>;
  observeModelChannel('s', abortedAttempt, () => {
    observation('pending-error')?.finish('error');
    late = observation('late-success');
    return late;
  });
  controller.abort();
  late?.finish('success');
  abortedAttempt.cancel();
  expect(abortedEmit).not.toHaveBeenCalled();
});
it('prefers the selected route over a same-id runtime row and withholds ambiguous requests', () => {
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
  const selectedKey = modelChannelKey(
    'openai',
    'shared',
    'https://selected.example/v1',
    'KEY',
  );
  expect(
    modelChannelKeyForRequest(
      'shared',
      {
        authType: 'openai',
        baseUrl: 'https://selected.example/v1',
        apiKeyEnvKey: 'KEY',
      },
      routes,
      {
        registryBaseUrl: 'https://selected.example/v1',
        runtime: {
          baseUrl: 'https://runtime.example/v1',
          apiKeyEnvKey: 'KEY',
        },
      },
    ),
  ).toBe(selectedKey);
  expect(
    modelChannelKeyForRequest(
      'shared',
      {
        authType: 'openai',
        baseUrl: 'https://override.example/v1',
        apiKeyEnvKey: 'KEY',
      },
      routes.slice(0, 2),
    ),
  ).toBeUndefined();
  expect(
    modelChannelKeyForRequest(
      'shared',
      {
        authType: 'openai',
        baseUrl: 'https://override.example/v1',
        apiKeyEnvKey: 'KEY',
      },
      [routes[0]],
    ),
  ).toBe(
    modelChannelKey('openai', 'shared', 'https://default.example/v1', 'KEY'),
  );
});
it('swallows observation callback errors', () => {
  const emit = vi.fn(() => {
    throw new Error('observer failed');
  });
  const attempt = createModelChannelAttempt('key', emit);
  expect(() => {
    const stream = observeModelChannel('s', attempt, () => {
      observation('failed')?.finish('error');
      return observation('success');
    });
    stream?.finish('success');
    attempt.confirm();
  }).not.toThrow();
  expect(emit).toHaveBeenCalledTimes(2);
});
it('resolves stable catalog keys across endpoint overrides and runtime routes', () => {
  const routes = [
    {
      authType: 'openai',
      id: 'shared',
      baseUrl: 'https://api.openai.com/v1',
      envKey: 'KEY',
    },
    {
      authType: 'openai',
      id: 'shared',
      baseUrl: 'https://b.example/v1',
      envKey: 'KEY',
      registryBaseUrl: 'https://b.example/v1',
    },
  ];
  const [implicitKey, explicitKey] = routes.map((route) =>
    modelChannelKeyForCatalogModel(route),
  );
  expect(implicitKey).toBe(
    modelChannelKey('openai', 'shared', 'https://api.openai.com/v1', 'KEY'),
  );
  expect(explicitKey).toBe(
    modelChannelKey('openai', 'shared', 'https://b.example/v1', 'KEY'),
  );
  expect(
    modelChannelKeyForRequest(
      'shared',
      {
        authType: 'openai',
        baseUrl: 'https://override.example/v1',
        apiKeyEnvKey: 'KEY',
      },
      routes,
      { registryBaseUrl: null },
    ),
  ).toBe(implicitKey);
  expect(
    modelChannelKeyForRequest(
      'shared',
      {
        authType: 'openai',
        baseUrl: 'https://b.example/v1',
        apiKeyEnvKey: 'KEY',
      },
      routes,
      { registryBaseUrl: null },
    ),
  ).toBe(implicitKey);
  expect(
    modelChannelKeyForRequest(
      'shared',
      {
        authType: 'openai',
        baseUrl: 'https://b.example/v1',
        apiKeyEnvKey: 'KEY',
      },
      routes,
      { registryBaseUrl: 'https://b.example/v1' },
    ),
  ).toBe(explicitKey);
  expect(
    modelChannelKeyForRequest(
      'shared',
      {
        authType: 'openai',
        baseUrl: 'https://runtime.example/v1',
        apiKeyEnvKey: 'KEY',
      },
      [
        {
          authType: 'openai',
          id: 'shared',
          runtimeSnapshotId: 'runtime-snapshot',
          isRuntimeModel: true,
        },
        ...routes,
      ],
      {
        registryBaseUrl: null,
        runtime: {
          baseUrl: 'https://runtime.example/v1',
          apiKeyEnvKey: 'KEY',
        },
      },
    ),
  ).toBe(implicitKey);
  const runtimeRoute = {
    authType: 'openai',
    id: 'runtime-model',
    runtimeSnapshotId: 'runtime-snapshot',
    isRuntimeModel: true,
  };
  const runtimeKey = modelChannelKeyForCatalogModel(runtimeRoute, {
    baseUrl: 'https://runtime.example/v1',
    apiKeyEnvKey: 'RUNTIME_KEY',
  });
  expect(runtimeKey).toBe(
    modelChannelKey(
      'openai',
      'runtime-model',
      'https://runtime.example/v1',
      'RUNTIME_KEY',
    ),
  );
  expect(
    modelChannelKeyForRequest(
      'runtime-model',
      {
        authType: 'openai',
        baseUrl: 'https://runtime.example/v1',
        apiKeyEnvKey: 'RUNTIME_KEY',
      },
      [runtimeRoute],
      {
        runtime: {
          baseUrl: 'https://runtime.example/v1',
          apiKeyEnvKey: 'RUNTIME_KEY',
        },
      },
    ),
  ).toBe(runtimeKey);
  expect(
    modelChannelKeyForRequest(
      'runtime-model',
      {
        authType: 'openai',
        baseUrl: 'https://runtime.example/v1',
        apiKeyEnvKey: 'STALE_KEY',
      },
      [runtimeRoute],
      {
        runtime: {
          baseUrl: 'https://runtime.example/v1',
        },
      },
    ),
  ).toBe(
    modelChannelKey(
      'openai',
      'runtime-model',
      'https://runtime.example/v1',
      undefined,
    ),
  );
});
it('pins request-attribution fallback precedence and runtime fallback defaults', () => {
  const route = (baseUrl: string, envKey: string) => ({
    authType: 'openai',
    id: 'shared',
    baseUrl,
    envKey,
  });
  const key = (baseUrl?: string, envKey?: string) =>
    modelChannelKey('openai', 'shared', baseUrl, envKey);
  const request = (baseUrl: string, apiKeyEnvKey: string) => ({
    authType: 'openai',
    baseUrl,
    apiKeyEnvKey,
  });
  const exactRoutes = [
    route('https://a.example/v1', 'KEY_A'),
    route('https://a.example/v1', 'KEY_B'),
  ];
  const fallbackRoutes = [
    route('https://a.example/v1', 'KEY_A'),
    route('https://b.example/v1', 'KEY_B'),
    route('https://c.example/v1', 'KEY_C'),
  ];
  const cases: Array<
    [
      ReturnType<typeof request>,
      Array<ReturnType<typeof route>>,
      string | undefined,
    ]
  > = [
    [
      request('https://a.example/v1', 'KEY_B'),
      exactRoutes,
      key('https://a.example/v1', 'KEY_B'),
    ],
    [
      request('https://a.example/v1', 'KEY_MISSING'),
      exactRoutes,
      key('https://a.example/v1', 'KEY_A'),
    ],
    [
      request('https://b.example/v1', 'KEY_C'),
      fallbackRoutes,
      key('https://b.example/v1', 'KEY_B'),
    ],
    [
      request('https://unlisted.example/v1', 'KEY_C'),
      fallbackRoutes,
      key('https://c.example/v1', 'KEY_C'),
    ],
    [
      request('https://unlisted.example/v1', 'KEY_MISSING'),
      fallbackRoutes,
      undefined,
    ],
    [
      request('https://unlisted.example/v1', 'KEY_MISSING'),
      [fallbackRoutes[0]!],
      key('https://a.example/v1', 'KEY_A'),
    ],
  ];
  for (const [req, list, expected] of cases) {
    expect(modelChannelKeyForRequest('shared', req, list)).toBe(expected);
  }
  const runtimeRoute = {
    authType: 'openai',
    id: 'runtime-only',
    runtimeSnapshotId: 'runtime-snapshot',
    isRuntimeModel: true,
  };
  const runtimeRequest = {
    authType: 'openai',
    baseUrl: 'https://request.example/v1',
    apiKeyEnvKey: 'REQUEST_KEY',
  };
  expect(
    modelChannelKeyForRequest('runtime-only', runtimeRequest, [runtimeRoute]),
  ).toBe(
    modelChannelKey(
      'openai',
      'runtime-only',
      'https://request.example/v1',
      'REQUEST_KEY',
    ),
  );
  expect(
    modelChannelKeyForRequest(
      'runtime-only',
      runtimeRequest,
      [{ ...runtimeRoute, baseUrl: 'https://route.example/v1' }],
      { registryBaseUrl: null },
    ),
  ).toBe(
    modelChannelKey(
      'openai',
      'runtime-only',
      'https://route.example/v1',
      'REQUEST_KEY',
    ),
  );
});
