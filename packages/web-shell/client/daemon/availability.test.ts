import { afterEach, expect, it, vi } from 'vitest';
import {
  DaemonTransportClosedError,
  type DaemonCapabilities,
  type DaemonTransport,
} from '@qwen-code/sdk/daemon';
import {
  AcpWsTransport,
  AutoReconnectTransport,
  RestSseTransport,
} from '@qwen-code/sdk/daemon/transports';
import {
  DaemonAvailability,
  DaemonUnavailableError,
  createDaemonClient,
  findDaemonAvailability,
  registerDaemonAvailability,
} from './availability.js';

const connections: DaemonAvailability[] = [];
afterEach(() => {
  for (const connection of connections) connection.dispose();
  connections.length = 0;
  vi.useRealTimers();
});

function connectionWith(
  native: typeof fetch,
  baseUrl = 'https://daemon',
  token?: string,
) {
  const connection = new DaemonAvailability(baseUrl, token, native);
  connections.push(connection);
  return connection;
}

const health = () => Response.json({ status: 'ok' });
const capabilities = () => Response.json({ features: ['test'] });

it.each(['sync', 'async'] as const)(
  'keeps probing when a recovery listener immediately sees a %s fetch failure',
  async (mode) => {
    vi.useFakeTimers();
    const native = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockImplementation((input: string) =>
        Promise.resolve(input.endsWith('/health') ? health() : capabilities()),
      );
    const connection = connectionWith(native);
    let failed = false;
    const request = connection.wrapFetch(() => {
      if (mode === 'sync') throw new TypeError('recovery read failed');
      return Promise.reject(new TypeError('recovery read failed'));
    });
    connection.subscribe(() => {
      if (connection.getSnapshot() === 'available' && !failed) {
        failed = true;
        void request('/catalog').catch(() => {});
      }
    });
    await connection.check();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(failed).toBe(true);
    expect(connection.getSnapshot()).toBe('available');
    // 1 initial failed /health + 2 recovery legs (/health + /capabilities) +
    // 1 single-hop /health confirmation for the listener's transient failure.
    expect(native).toHaveBeenCalledTimes(4);
  },
);

it('closes business traffic synchronously and uses one bounded 5/15/30-second recovery loop', async () => {
  vi.useFakeTimers();
  const native = vi.fn().mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(native, 'https://daemon/', 'secret');
  const business = vi.fn().mockRejectedValue(new TypeError('offline'));
  const request = connection.wrapFetch(business);
  await expect(request('https://daemon/goals')).rejects.toThrow('offline');
  expect(connection.getSnapshot()).toBe('unavailable');
  await expect(request('https://daemon/goals')).rejects.toBeInstanceOf(
    DaemonUnavailableError,
  );
  expect(business).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(native).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(native).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(native).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(native).toHaveBeenCalledTimes(3);
  native.mockResolvedValueOnce(health()).mockResolvedValueOnce(capabilities());
  await vi.advanceTimersByTimeAsync(30_000);
  expect(native).toHaveBeenCalledTimes(5);
  expect(native.mock.calls.map(([url]) => url)).toEqual([
    'https://daemon/health',
    'https://daemon/health',
    'https://daemon/health',
    'https://daemon/health',
    'https://daemon/capabilities',
  ]);
  expect(
    new Headers(native.mock.calls[0][1].headers).get('authorization'),
  ).toBe('Bearer secret');
  expect(native.mock.calls[0][1].cache).toBe('no-store');
  expect(connection.getSnapshot()).toBe('available');
  expect(connection.recoveredCapabilities?.features).toEqual(['test']);
  // Recovery never sends the rejected business operation again.
  expect(business).toHaveBeenCalledTimes(1);
});

it('honours a Retry-After hint from a cold-starting daemon', async () => {
  vi.useFakeTimers();
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response('', { status: 503, headers: { 'retry-after': '1' } }),
    );
  const connection = connectionWith(native);
  await connection.check();
  expect(connection.getSnapshot()).toBe('unavailable');
  await vi.advanceTimersByTimeAsync(999);
  expect(native).toHaveBeenCalledTimes(2);
  native.mockResolvedValueOnce(health()).mockResolvedValueOnce(capabilities());
  await vi.advanceTimersByTimeAsync(1);
  expect(native).toHaveBeenCalledTimes(4);
  expect(connection.getSnapshot()).toBe('available');
});

it('clamps an excessive Retry-After to the operator-patience ceiling', async () => {
  vi.useFakeTimers();
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response('', { status: 503, headers: { 'retry-after': '600' } }),
    );
  const connection = connectionWith(native);
  await connection.check();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(native).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(native).toHaveBeenCalledTimes(3);
});

it('gives each probe leg its own deadline', async () => {
  vi.useFakeTimers();
  const slow =
    (response: () => Response) => (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason),
        );
        setTimeout(() => resolve(response()), 4_000);
      });
  const native = vi
    .fn()
    .mockImplementationOnce(slow(health))
    .mockImplementationOnce(slow(capabilities));
  const connection = connectionWith(native);
  const check = connection.check();
  await vi.advanceTimersByTimeAsync(8_000);
  await check;
  expect(native).toHaveBeenCalledTimes(2);
  expect(connection.getSnapshot()).toBe('available');
});

it('coalesces checks and does not overlap a slow probe with foreground retries', async () => {
  vi.useFakeTimers();
  const native = vi.fn(
    (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason),
        );
      }),
  );
  const connection = connectionWith(native);
  const first = connection.check();
  expect(connection.check()).toBe(first);
  await vi.advanceTimersByTimeAsync(5_999);
  expect(native).toHaveBeenCalledTimes(1);
  expect(connection.check()).toBe(first);
  await vi.advanceTimersByTimeAsync(1);
  await first;
  expect(connection.getSnapshot()).toBe('unavailable');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(native).toHaveBeenCalledTimes(2);
});

it('requires authenticated capabilities before resuming and stops retrying rejected credentials', async () => {
  vi.useFakeTimers();
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(new Response('', { status: 401 }));
  const connection = connectionWith(native, 'https://daemon', 'old');
  await connection.check();
  expect(connection.getSnapshot()).toBe('auth-required');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(native).toHaveBeenCalledTimes(2);
});

it('does not treat business rejection or intentional cancellation as an outage', async () => {
  const native = vi.fn();
  const connection = connectionWith(native);
  const controller = new AbortController();
  controller.abort();
  connection.reportFailure(new TypeError('aborted fetch'), controller.signal);
  connection.reportFailure({ status: 400 });
  connection.reportFailure({ status: 403 });
  connection.reportFailure({ status: 404 });
  connection.reportFailure({ status: 409 });
  expect(connection.getSnapshot()).toBe('available');
  expect(native).not.toHaveBeenCalled();
});

it.each([401, 502, 503, 504])(
  'diagnoses endpoint %s without suspending a healthy connection',
  async (status) => {
    const native = vi
      .fn()
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities());
    const connection = connectionWith(native);
    const listener = vi.fn();
    connection.subscribe(listener);
    connection.reportFailure({ status });
    expect(connection.getSnapshot()).toBe('available');
    expect(listener).not.toHaveBeenCalled();
    await connection.check();
    expect(connection.getSnapshot()).toBe('available');
    expect(listener).toHaveBeenCalledOnce();
    expect(connection.recoveredCapabilities?.features).toEqual(['test']);
  },
);

it('diagnoses consumer TypeErrors without declaring a healthy daemon unavailable', async () => {
  let release!: (response: Response) => void;
  const native = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValueOnce(capabilities());
  const connection = connectionWith(native);
  const listener = vi.fn();
  connection.subscribe(listener);
  connection.reportFailure(new TypeError('Cannot read properties of null'));
  const check = connection.check();
  await Promise.resolve();
  expect(connection.getSnapshot()).toBe('available');
  expect(connection.getGeneration()).toBe(0);
  expect(listener).not.toHaveBeenCalled();
  const business = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  await expect(
    connection.wrapFetch(business)('/goals'),
  ).resolves.toBeInstanceOf(Response);
  release(health());
  await check;
  expect(connection.getSnapshot()).toBe('available');
  expect(connection.getGeneration()).toBe(0);
  expect(native).toHaveBeenCalledTimes(2);
});

it.each([
  { path: '/workspace/input-history?kind=prompt', method: 'GET' },
  {
    path: '/workspaces/secondary%2Fworkspace/input-history?kind=prompt',
    method: 'GET',
  },
  { path: '/workspace/input-history', method: 'PATCH' },
  {
    path: '/workspaces/secondary%2Fworkspace/input-history',
    method: 'PATCH',
  },
  { path: '/workspace/input-history', method: 'DELETE' },
  {
    path: '/workspaces/secondary%2Fworkspace/input-history',
    method: 'DELETE',
  },
])(
  'allows permission replies while probing after $method $path',
  async ({ path, method }) => {
    const baseUrl = 'https://daemon/proxy/daemon';
    let releaseHealth!: (response: Response) => void;
    const native = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            releaseHealth = resolve;
          }),
      )
      .mockResolvedValueOnce(capabilities());
    const connection = connectionWith(native, baseUrl);
    const network = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({}));
    const client = createDaemonClient({ baseUrl, fetch: network }, connection);

    await expect(client.requestRest(path, { method })).rejects.toThrow(
      'Failed to fetch',
    );
    expect(native.mock.calls.map(([url]) => url)).toEqual([
      `${baseUrl}/health`,
    ]);
    const check = connection.check();
    try {
      await expect(
        client.respondToSessionPermission('session', 'request', {
          outcome: { outcome: 'selected', optionId: 'allow_once' },
          answers: { '0': 'yes' },
        }),
      ).resolves.toBe(true);
    } finally {
      releaseHealth(health());
      await check;
    }

    expect(connection.getSnapshot()).toBe('available');
    expect(
      network.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET']),
    ).toEqual([
      [`${baseUrl}${path}`, method],
      [`${baseUrl}/session/session/permission/request`, 'POST'],
    ]);
  },
);

it('closes the gate when a custom transport fetch rejects with TypeError', async () => {
  const native = vi.fn().mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(native);
  const transport = connection.wrapTransport({
    fetch: vi.fn().mockRejectedValue(new TypeError('network failed')),
    subscribeEvents: vi.fn(),
    dispose: vi.fn(),
  } as unknown as import('@qwen-code/sdk/daemon').DaemonTransport);
  await expect(transport.fetch('/goals', {})).rejects.toThrow('network failed');
  expect(connection.getSnapshot()).toBe('unavailable');
  expect(connection.getGeneration()).toBe(1);
});

it.each([
  ['acp-ws', false, 'rest', true],
  ['rest', true, 'acp-ws', false],
] as const)(
  'updates the Web Shell client metadata from %s (replay %s) to %s (replay %s)',
  async (initialType, initialReplay, replacementType, replacementReplay) => {
    const native = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => health());
    const connection = connectionWith(native);
    const initial =
      initialType === 'acp-ws'
        ? new AcpWsTransport('wss://daemon/acp', undefined, native)
        : new RestSseTransport('https://daemon', undefined, native);
    initial.dispose();
    const replacement: DaemonTransport = {
      type: replacementType,
      supportsReplay: replacementReplay,
      connected: true,
      fetch: native,
      subscribeEvents: vi.fn(async function* () {}),
      dispose: vi.fn(),
    };
    const reconnecting = new AutoReconnectTransport({
      baseUrl: 'https://daemon',
      initial,
      factory: async () => replacement,
    });
    const client = createDaemonClient(
      { baseUrl: 'https://daemon', transport: reconnecting },
      connection,
    );

    try {
      expect(client.transport.type).toBe(initialType);
      expect(client.transport.supportsReplay).toBe(initialReplay);

      await expect(client.health()).resolves.toEqual({ status: 'ok' });

      expect(reconnecting.type).toBe(replacementType);
      expect(reconnecting.supportsReplay).toBe(replacementReplay);
      expect(client.transport.type).toBe(replacementType);
      expect(client.transport.supportsReplay).toBe(replacementReplay);
      expect(connection.getSnapshot()).toBe('available');
    } finally {
      client.transport.dispose();
    }
  },
);

it('ignores pre-outage request failures that arrive after a successful recovery', async () => {
  let rejectOld!: (error: unknown) => void;
  let completeOld!: (response: Response) => void;
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(capabilities());
  const connection = connectionWith(native);
  const business = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectOld = reject;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          completeOld = resolve;
        }),
    );
  const request = connection.wrapFetch(business);
  const oldFailure = request('/old').catch((error) => error);
  const oldResponse = request('/slow');
  connection.reportFailure(new DaemonTransportClosedError('offline'));
  await connection.check();
  expect(connection.getSnapshot()).toBe('available');
  rejectOld(new DOMException('timeout', 'TimeoutError'));
  completeOld(new Response('', { status: 503 }));
  await oldFailure;
  await oldResponse;
  expect(connection.getSnapshot()).toBe('available');
  expect(native).toHaveBeenCalledTimes(2);
});

it('rechecks an outage discovered while an older diagnostic probe is in flight', async () => {
  let completeOld!: (response: Response) => void;
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          completeOld = resolve;
        }),
    )
    .mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(native);
  connection.reportFailure({ status: 503 });
  const oldProbe = connection.check();
  await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(2));
  connection.reportFailure(new DaemonTransportClosedError('new outage'));
  expect(connection.getSnapshot()).toBe('unavailable');
  completeOld(capabilities());
  await oldProbe;
  await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(3));
  expect(connection.getSnapshot()).toBe('unavailable');
  expect(connection.recoveredCapabilities).toBeUndefined();
  expect(native).toHaveBeenCalledTimes(3);
});

it('does not let late successes restore a disposed connection and cancels waiters', async () => {
  let release!: (response: Response) => void;
  const native = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValueOnce(capabilities());
  const connection = connectionWith(native);
  connection.reportFailure(new DaemonTransportClosedError('offline'));
  const check = connection.check();
  await Promise.resolve();
  const signal = new AbortController();
  const cancelled = connection
    .waitUntilAvailable(signal.signal)
    .catch((error) => error);
  signal.abort();
  expect((await cancelled).name).toBe('AbortError');
  const waiter = connection.waitUntilAvailable().catch((error) => error);
  connection.dispose();
  expect(await waiter).toBeInstanceOf(DaemonUnavailableError);
  release(health());
  await check;
  expect(native).toHaveBeenCalledTimes(1);
  expect(connection.getSnapshot()).toBe('unavailable');
});

it('rechecks the gate after an event subscription wait resolves', async () => {
  const native = vi.fn().mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(native);
  const subscribe = vi.fn(async function* () {});
  const transport = connection.wrapTransport({
    fetch: vi.fn(),
    subscribeEvents: subscribe,
    dispose: vi.fn(),
  } as unknown as import('@qwen-code/sdk/daemon').DaemonTransport);
  const subscription = transport
    .subscribeEvents('session', { signal: new AbortController().signal })
    .next();
  connection.reportFailure(new DaemonTransportClosedError('offline'));
  await expect(subscription).rejects.toBeInstanceOf(DaemonUnavailableError);
  expect(subscribe).not.toHaveBeenCalled();
});

it('gates both native REST and custom transport calls through the shared connection', async () => {
  const native = vi.fn().mockRejectedValue(new TypeError('offline'));
  const transportFetch = vi.fn().mockResolvedValue(Response.json({}));
  const connection = connectionWith(native, 'http://localhost');
  const unregister = registerDaemonAvailability(
    'http://localhost/',
    undefined,
    connection,
  );
  expect(findDaemonAvailability('http://localhost')).toBe(connection);
  const client = createDaemonClient({
    baseUrl: 'http://localhost',
    transport: {
      fetch: transportFetch,
      restFetch: native,
      dispose: vi.fn(),
    } as unknown as import('@qwen-code/sdk/daemon').DaemonTransport,
  });
  await expect(client.requestRest('/goals', {}, 0)).rejects.toThrow('offline');
  await expect(client.capabilities()).rejects.toBeInstanceOf(
    DaemonUnavailableError,
  );
  expect(transportFetch).not.toHaveBeenCalled();
  unregister();
});

it('keeps healthy traffic open when a caller or SDK deadline expires', async () => {
  for (const mode of ['caller', 'sdk', 'caller-type-error']) {
    const callerOwned = mode !== 'sdk';
    const native = vi
      .fn()
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities());
    const connection = connectionWith(native);
    const controller = new AbortController();
    const error = new DOMException('deadline', 'TimeoutError');
    if (callerOwned) controller.abort(error);
    connection.reportFailure(
      mode === 'caller-type-error' ? new TypeError('aborted') : error,
      callerOwned ? controller.signal : undefined,
    );
    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getGeneration()).toBe(0);
    await connection.check();
    expect(connection.getSnapshot()).toBe('available');
  }
});

it('keeps ordinary checks inside the recovery schedule and permits an immediate retry', async () => {
  vi.useFakeTimers();
  const native = vi.fn().mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(native);
  await connection.check();
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(1000);
    await connection.check();
  }
  expect(native).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(native).toHaveBeenCalledTimes(2);
  native.mockResolvedValueOnce(health()).mockResolvedValueOnce(capabilities());
  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(native).toHaveBeenCalledTimes(4);
});

it('ignores ordinary checks after authentication rejection until explicit retry', async () => {
  const native = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 401 }));
  const connection = connectionWith(native);
  await connection.check();
  await connection.check();
  expect(native).toHaveBeenCalledTimes(1);
  native.mockResolvedValueOnce(health()).mockResolvedValueOnce(capabilities());
  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
});

it('uses no-cache on /capabilities, sends If-None-Match on re-probes, and reuses cached capabilities on 304', async () => {
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          v: 1,
          features: ['session_catalog_batch'],
          workspaces: [{ id: 'p', cwd: '/repo', primary: true, trusted: true }],
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            ETag: 'W/"caps-v1"',
            'Cache-Control': 'no-cache',
          },
        },
      ),
    )
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response(null, {
        status: 304,
        headers: { ETag: 'W/"caps-v1"', 'Cache-Control': 'no-cache' },
      }),
    )
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response(null, {
        status: 304,
        headers: { ETag: 'W/"caps-v1"', 'Cache-Control': 'no-cache' },
      }),
    );

  const connection = connectionWith(native);
  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
  expect(native.mock.calls[0]![1]?.cache).toBe('no-store');
  expect(native.mock.calls[1]![1]?.cache).toBe('no-cache');
  expect(
    (native.mock.calls[1]![1]?.headers as Record<string, string>)?.[
      'If-None-Match'
    ],
  ).toBeUndefined();

  // Mutating the 200-delivered recoveredCapabilities must not corrupt 304 replays.
  connection.recoveredCapabilities?.features.push('caller-mutation-after-200');

  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
  expect(native.mock.calls[2]![1]?.cache).toBe('no-store');
  expect(native.mock.calls[3]![1]?.cache).toBe('no-cache');
  expect(
    (native.mock.calls[3]![1]?.headers as Record<string, string>)?.[
      'If-None-Match'
    ],
  ).toBe('W/"caps-v1"');
  expect(connection.recoveredCapabilities?.features).toEqual([
    'session_catalog_batch',
  ]);

  // Mutating the 304-delivered recoveredCapabilities must not corrupt a subsequent 304 replay either.
  connection.recoveredCapabilities?.features.push('caller-mutation-after-304');
  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
  expect(
    (native.mock.calls[5]![1]?.headers as Record<string, string>)?.[
      'If-None-Match'
    ],
  ).toBe('W/"caps-v1"');
  expect(connection.recoveredCapabilities?.features).toEqual([
    'session_catalog_batch',
  ]);
});

it('clears cached /capabilities ETag on error or un-tagged 200 and rejects unsolicited 304', async () => {
  const native = vi
    .fn()
    // 1. Prime ETag cache
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ v: 1, features: ['a'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e1"' },
      }),
    )
    // 2. 401 clears validator
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(new Response('', { status: 401 }))
    // 3. Explicit retry after 401 must not send stale If-None-Match; unsolicited 304 fails
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    // 4. Subsequent 200 without ETag succeeds and leaves cache empty
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ v: 1, features: ['b'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ v: 1, features: ['c'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

  const connection = connectionWith(native);
  await connection.check(true);
  expect(connection.recoveredCapabilities?.features).toEqual(['a']);

  await connection.check(true);
  expect(connection.getSnapshot()).toBe('auth-required');
  expect(
    (native.mock.calls[3]![1]?.headers as Record<string, string>)?.[
      'If-None-Match'
    ],
  ).toBe('"e1"');

  await connection.check(true);
  expect(connection.getSnapshot()).toBe('unavailable');
  expect(
    (native.mock.calls[5]![1]?.headers as Record<string, string>)?.[
      'If-None-Match'
    ],
  ).toBeUndefined();

  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
  expect(connection.recoveredCapabilities?.features).toEqual(['b']);

  await connection.check(true);
  expect(
    (native.mock.calls[9]![1]?.headers as Record<string, string>)?.[
      'If-None-Match'
    ],
  ).toBeUndefined();
  expect(connection.recoveredCapabilities?.features).toEqual(['c']);
});

it('clears cached /capabilities ETag when a 200 response body is null or unparseable JSON', async () => {
  const native = vi
    .fn()
    // 1. Prime ETag cache
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ v: 1, features: ['a'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e1"' },
      }),
    )
    // 2. 200 with JSON null must clear the retained validator
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response('null', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    // 3. Re-prime with "e2" and assert stale "e1" was NOT sent
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ v: 1, features: ['b'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e2"' },
      }),
    )
    // 4. 200 with invalid JSON (HTML gateway page) must clear "e2"
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response('<html>gateway</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    )
    // 5. Recovery must NOT send stale "e2"
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ v: 1, features: ['c'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e3"' },
      }),
    );

  const connection = connectionWith(native);
  await connection.check(true);
  expect(connection.recoveredCapabilities?.features).toEqual(['a']);

  await connection.check(true);
  expect(connection.getSnapshot()).toBe('unavailable');
  expect(
    (native.mock.calls[3]![1]?.headers as Record<string, string>)?.[
      'If-None-Match'
    ],
  ).toBe('"e1"');

  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
  expect(
    (native.mock.calls[5]![1]?.headers as Record<string, string>)?.[
      'If-None-Match'
    ],
  ).toBeUndefined();

  await connection.check(true);
  expect(connection.getSnapshot()).toBe('unavailable');
  expect(
    (native.mock.calls[7]![1]?.headers as Record<string, string>)?.[
      'If-None-Match'
    ],
  ).toBe('"e2"');

  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
  expect(
    (native.mock.calls[9]![1]?.headers as Record<string, string>)?.[
      'If-None-Match'
    ],
  ).toBeUndefined();
  expect(connection.recoveredCapabilities?.features).toEqual(['c']);
});

const multiplexCapabilities: DaemonCapabilities = {
  v: 1,
  mode: 'http-bridge',
  features: ['session_events', 'session_events_multiplex'],
  modelServices: [],
};

it.each(['GET', 'POST'])(
  'keeps the daemon available while the SDK falls back after a multiplex %s network failure',
  async (blocked) => {
    const baseUrl = 'https://daemon/proxy/daemon';
    const probe = vi.fn<typeof fetch>();
    const connection = connectionWith(probe, baseUrl);
    const network = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === `${baseUrl}/session/s1/events`) {
        return new Response('data: {"v":1,"type":"message_chunk","id":1}\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (
        blocked === 'POST' &&
        String(input) === `${baseUrl}/events/multiplex`
      ) {
        return new Response(new ReadableStream(), {
          headers: {
            'Content-Type': 'text/event-stream',
            'X-Qwen-SSE-Stream-Id': 'stream',
            'X-Qwen-Mux-Stream-Token': 'token',
          },
        });
      }
      throw new TypeError('Failed to fetch');
    });
    const client = createDaemonClient(
      { baseUrl, fetch: network, initialCapabilities: multiplexCapabilities },
      connection,
    );
    try {
      const events = [];
      for await (const event of client.subscribeEvents('s1')) {
        events.push(event);
      }
      expect(events).toMatchObject([{ type: 'message_chunk', id: 1 }]);
      const methods = network.mock.calls.map(
        ([, init]) => init?.method ?? 'GET',
      );
      expect(methods).toEqual(
        blocked === 'GET' ? ['GET', 'GET'] : ['GET', 'POST', 'DELETE', 'GET'],
      );
      expect(connection.getGeneration()).toBe(0);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      client.dispose();
    }
  },
);

it('reports an outage when both multiplex and session SSE fail', async () => {
  const probe = vi.fn().mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(probe);
  const network = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new TypeError('offline'));
  const client = createDaemonClient(
    {
      baseUrl: 'https://daemon',
      fetch: network,
      initialCapabilities: multiplexCapabilities,
    },
    connection,
  );
  try {
    await expect(client.subscribeEvents('s1').next()).rejects.toThrow(
      'offline',
    );
    expect(network.mock.calls.map(([url]) => url)).toEqual([
      'https://daemon/events/multiplex',
      'https://daemon/session/s1/events',
    ]);
    expect(connection.getSnapshot()).toBe('unavailable');
    expect(probe).toHaveBeenCalledOnce();
  } finally {
    client.dispose();
  }
});

it('forwards setMultiplexEnabled through wrapTransport when capabilities advertise session_events_multiplex (R1-15)', () => {
  const native = vi.fn<typeof fetch>().mockImplementation(async () => health());
  const connection = connectionWith(native);
  const rest = new RestSseTransport('https://daemon', undefined, native);
  const setMuxSpy = vi.spyOn(rest, 'setMultiplexEnabled');
  const wrapped = new AutoReconnectTransport({
    baseUrl: 'https://daemon',
    initial: rest,
  });

  const client = createDaemonClient(
    {
      baseUrl: 'https://daemon',
      transport: wrapped,
      initialCapabilities: multiplexCapabilities,
    },
    connection,
  );
  try {
    expect(setMuxSpy).toHaveBeenCalledWith(true);
    client.seedCapabilities({ v: 1, features: ['session_events'] });
    expect(setMuxSpy).toHaveBeenLastCalledWith(false);
  } finally {
    client.transport.dispose();
  }
});

it('recovers and normalizes standby-only boolean-map capabilities features without TypeError', async () => {
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          v: 1,
          mode: 'http-bridge',
          features: {
            session_events: true,
            standbyBind: true,
            bootstrapAndPromptV1: false,
          },
          modelServices: [],
          workspaceCwd: '/ws',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
  const connection = connectionWith(native);
  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
  expect(connection.recoveredCapabilities?.features).toEqual([
    'session_events',
    'standbyBind',
  ]);
  connection.dispose();
});
