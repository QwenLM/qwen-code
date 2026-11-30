/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import { retryContext } from '../../utils/retryContext.js';

const { dispatcher, runtimeFetch, buildRuntimeFetchOptionsMock } = vi.hoisted(
  () => ({
    dispatcher: { dispatch: vi.fn() },
    runtimeFetch: vi.fn<typeof globalThis.fetch>(),
    buildRuntimeFetchOptionsMock: vi.fn(),
  }),
);

vi.mock('../../utils/runtimeFetchOptions.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/runtimeFetchOptions.js')>();
  return {
    ...actual,
    preloadRuntimeFetchModule: vi.fn().mockResolvedValue(undefined),
    buildRuntimeFetchOptions: buildRuntimeFetchOptionsMock,
  };
});

import {
  GeminiConnectTimeoutError,
  GeminiRequestTimeoutError,
  LlmContentGenerator,
} from './llm-content-generator.js';
import { DISABLED_REQUEST_TIMEOUT_MS } from '../openaiContentGenerator/constants.js';

function okResponse(): Response {
  return Response.json({
    candidates: [{ content: { parts: [{ text: 'answer' }], role: 'model' } }],
  });
}

beforeEach(() => {
  runtimeFetch.mockReset().mockImplementation(async () => okResponse());
  buildRuntimeFetchOptionsMock
    .mockReset()
    .mockReturnValue({ fetch: runtimeFetch, fetchOptions: { dispatcher } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('keeps the Mod reasoning opt-out and disables redirects on the real Google SDK', async () => {
  const generator = new LlmContentGenerator(
    {
      apiKey: 'test-key',
      vertexai: false,
      httpOptions: { baseUrl: 'https://example.test' },
    },
    { model: 'gemini-test', reasoning: { effort: 'high' } },
  );
  const request = {
    model: 'gemini-test',
    contents: 'hello',
    config: { thinkingConfig: { includeThoughts: false } },
  };

  const answer = await retryContext.run(
    {
      attempt: 1,
      retryTotalDelayMs: 0,
      requestSetupMs: 0,
      singleAttempt: true,
    },
    () => generator.generateContent(request, 'mod'),
  );
  await generator.generateContent(request, 'session');

  const url = 'https://example.test/v1beta/models/gemini-test:generateContent';
  expect(answer.text).toBe('answer');
  expect(runtimeFetch).toHaveBeenCalledTimes(2);
  expect(runtimeFetch).toHaveBeenNthCalledWith(
    1,
    url,
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      dispatcher,
    }),
  );
  expect(runtimeFetch).toHaveBeenNthCalledWith(
    2,
    url,
    expect.objectContaining({
      method: 'POST',
      dispatcher,
    }),
  );
  expect(runtimeFetch.mock.calls[1]?.[1]).not.toHaveProperty('redirect');
  expect(
    JSON.parse(String(runtimeFetch.mock.calls[0]?.[1]?.body)).generationConfig
      .thinkingConfig,
  ).toEqual({ includeThoughts: false });
  expect(
    JSON.parse(String(runtimeFetch.mock.calls[1]?.[1]?.body)).generationConfig
      .thinkingConfig,
  ).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' });
});

it('does not send a Google SDK request whose signal was already aborted', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const generator = new LlmContentGenerator({
    apiKey: 'test-key',
    vertexai: false,
    httpOptions: { baseUrl: 'https://example.test' },
  });

  await expect(
    generator.generateContent(
      {
        model: 'gemini-test',
        contents: 'hello',
        config: { abortSignal: AbortSignal.abort() },
      },
      'mod',
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch).not.toHaveBeenCalled();
  expect(runtimeFetch).not.toHaveBeenCalled();
});

const HELLO_REQ = { model: 'gemini-test', contents: 'hello' };
const SINGLE_ATTEMPT = {
  attempt: 1,
  retryTotalDelayMs: 0,
  requestSetupMs: 0,
  singleAttempt: true,
};

function makeGen(
  cg: Record<string, unknown> = {},
  opts: {
    vertexai?: boolean;
    baseUrl?: string;
    retryOptions?: { attempts?: number };
  } = {},
  cliConfig?: Config,
) {
  return new LlmContentGenerator(
    {
      apiKey: 'test-key',
      vertexai: opts.vertexai ?? false,
      httpOptions: {
        baseUrl: opts.baseUrl ?? 'https://generativelanguage.googleapis.com',
        ...(opts.retryOptions ? { retryOptions: opts.retryOptions } : {}),
      },
    },
    { model: 'gemini-test', ...cg },
    cliConfig,
  );
}

it.each([
  [
    'official Gemini',
    false,
    'https://generativelanguage.googleapis.com',
    false,
  ],
  ['custom Gemini proxy', false, 'https://proxy.example.test', true],
  ['Vertex AI', true, 'https://vertex-proxy.example.test', false],
] as const)(
  'routes %s through buildRuntimeFetchOptions("gemini") with dispatcher and proxy without synthesizing X-Server-Timeout',
  async (_label, vertexai, baseUrl, expectBearer) => {
    const cliConfig = {
      getProxy: () => 'http://proxy.example:8080',
      getSessionId: () => 'session-1',
      getOutboundAllowDynamicHeaderValues: () => false,
    } as unknown as Config;

    const answer = await makeGen(
      { timeout: 600_000 },
      { vertexai, baseUrl },
      cliConfig,
    ).generateContent(HELLO_REQ, 'prompt-id');

    expect(answer.text).toBe('answer');
    expect(buildRuntimeFetchOptionsMock).toHaveBeenCalledWith(
      'gemini',
      'http://proxy.example:8080',
    );
    const init = runtimeFetch.mock.calls[0]?.[1] as RequestInit & {
      dispatcher?: unknown;
    };
    expect(init.dispatcher).toBe(dispatcher);
    const headers = new Headers(init.headers);
    expect(headers.has('x-server-timeout')).toBe(false);
    expect(headers.has('authorization')).toBe(expectBearer);
  },
);

it('preserves opt-in SDK httpOptions.retryOptions semantics (omitted=1, {}=5, explicit, singleAttempt)', async () => {
  vi.useFakeTimers();
  const busy503 = () =>
    new Response(JSON.stringify({ error: { message: 'busy' } }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });

  // Omitting retryOptions performs a single fetch (matching @google/genai).
  runtimeFetch.mockResolvedValueOnce(busy503());
  await expect(
    makeGen({ timeout: 0 }).generateContent(HELLO_REQ, 'prompt-id'),
  ).rejects.toThrow();
  expect(runtimeFetch).toHaveBeenCalledTimes(1);

  // Explicit empty retryOptions defaults attempts to 5 (matching @google/genai).
  runtimeFetch.mockReset().mockImplementation(async () => busy503());
  await Promise.all([
    expect(
      makeGen({ timeout: 0 }, { retryOptions: {} }).generateContent(
        HELLO_REQ,
        'prompt-id',
      ),
    ).rejects.toThrow(),
    vi.advanceTimersByTimeAsync(30_000),
  ]);
  expect(runtimeFetch).toHaveBeenCalledTimes(5);

  // Explicit attempts retries with jitter outside singleAttempt and skips inside singleAttempt.
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0); // -30% jitter -> 700ms
  try {
    const generator = makeGen(
      { timeout: 0 },
      { retryOptions: { attempts: 3 } },
    );
    runtimeFetch
      .mockReset()
      .mockResolvedValueOnce(
        new Response('service unavailable', { status: 503 }),
      )
      .mockResolvedValueOnce(okResponse());
    const pending = generator.generateContent(HELLO_REQ, 'prompt-id');
    await vi.advanceTimersByTimeAsync(650);
    expect(runtimeFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect((await pending).text).toBe('answer');
    expect(runtimeFetch).toHaveBeenCalledTimes(2);

    runtimeFetch.mockReset().mockResolvedValueOnce(busy503());
    await expect(
      retryContext.run(SINGLE_ATTEMPT, () =>
        generator.generateContent(HELLO_REQ, 'prompt-id'),
      ),
    ).rejects.toThrow();
    expect(runtimeFetch).toHaveBeenCalledTimes(1);
  } finally {
    randomSpy.mockRestore();
  }
});

it('honors Retry-After delta-seconds and clamped HTTP-date headers on 429/503 retries', async () => {
  vi.useFakeTimers();
  const generator = makeGen({ timeout: 0 }, { retryOptions: { attempts: 2 } });

  // Delta-seconds Retry-After on 429.
  runtimeFetch
    .mockResolvedValueOnce(
      new Response('rate limited', {
        status: 429,
        headers: { 'Retry-After': '5' },
      }),
    )
    .mockResolvedValueOnce(okResponse());
  const deltaPending = generator.generateContent(HELLO_REQ, 'prompt-id');
  await vi.advanceTimersByTimeAsync(4_900);
  expect(runtimeFetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(200);
  expect((await deltaPending).text).toBe('answer');
  expect(runtimeFetch).toHaveBeenCalledTimes(2);

  // HTTP-date Retry-After on 503 clamped to DEFAULT_SDK_RETRY_MAX_DELAY_MS (60s).
  const farFuture = new Date(Date.now() + 300_000).toUTCString();
  runtimeFetch
    .mockReset()
    .mockResolvedValueOnce(
      new Response('unavailable', {
        status: 503,
        headers: { 'Retry-After': farFuture },
      }),
    )
    .mockResolvedValueOnce(okResponse());
  const datePending = generator.generateContent(HELLO_REQ, 'prompt-id');
  await vi.advanceTimersByTimeAsync(59_000);
  expect(runtimeFetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_500);
  expect((await datePending).text).toBe('answer');
  expect(runtimeFetch).toHaveBeenCalledTimes(2);
});

it('does not leak abort listeners on completed turns/streams and propagates in-flight unary and stream aborts', async () => {
  const shared = new AbortController();
  const generator = makeGen({ timeout: 5_000 });
  for (let i = 0; i < 25; i += 1) {
    await generator.generateContent(
      { ...HELLO_REQ, config: { abortSignal: shared.signal } },
      `prompt-${i}`,
    );
  }
  expect(getEventListeners(shared.signal, 'abort')).toHaveLength(0);

  // Completed streaming turn (without aborting) must remove its caller listener.
  const noAbortController = new AbortController();
  runtimeFetch.mockImplementationOnce(async () => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'done' }], role: 'model' } }] })}\n\n`,
            ),
          );
          controller.close();
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  });
  const completedStream = await generator.generateContentStream(
    { ...HELLO_REQ, config: { abortSignal: noAbortController.signal } },
    'prompt-stream-complete',
  );
  const completedChunks: string[] = [];
  for await (const chunk of completedStream) {
    if (chunk.text) completedChunks.push(chunk.text);
  }
  expect(completedChunks).toEqual(['done']);
  expect(getEventListeners(noAbortController.signal, 'abort')).toHaveLength(0);

  // In-flight non-streaming generateContent must propagate caller aborts.
  const unaryController = new AbortController();
  let observedUnarySignal: AbortSignal | undefined;
  runtimeFetch.mockImplementationOnce(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        observedUnarySignal = init?.signal ?? undefined;
        observedUnarySignal?.addEventListener(
          'abort',
          () => {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          },
          { once: true },
        );
      }),
  );
  const pendingUnary = generator.generateContent(
    { ...HELLO_REQ, config: { abortSignal: unaryController.signal } },
    'prompt-unary-abort',
  );
  await vi.waitFor(() => {
    expect(observedUnarySignal).toBeDefined();
  });
  expect(observedUnarySignal?.aborted).toBe(false);
  unaryController.abort(new Error('user cancelled unary'));
  expect(observedUnarySignal?.aborted).toBe(true);
  await expect(pendingUnary).rejects.toMatchObject({ name: 'AbortError' });
  expect(getEventListeners(unaryController.signal, 'abort')).toHaveLength(0);

  let observedSignal: AbortSignal | undefined;
  let releaseStream!: () => void;
  runtimeFetch.mockImplementationOnce(async (_url, init) => {
    observedSignal = init?.signal ?? undefined;
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'a' }], role: 'model' } }] })}\n\n`,
            ),
          );
          releaseStream = () => controller.close();
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  });
  const stream = await generator.generateContentStream(
    { ...HELLO_REQ, config: { abortSignal: shared.signal } },
    'prompt-stream-abort',
  );
  const first = await stream.next();
  expect(first.done).toBe(false);
  expect(observedSignal?.aborted).toBe(false);
  shared.abort(new Error('user cancelled'));
  expect(observedSignal?.aborted).toBe(true);
  releaseStream();
  await stream.return?.(undefined);
  expect(getEventListeners(shared.signal, 'abort')).toHaveLength(0);
});

it('cancels a late Response.body when connect timeout wins Promise.race', async () => {
  vi.useFakeTimers();
  let resolveFetch!: (res: Response) => void;
  runtimeFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
  );

  await Promise.all([
    expect(
      makeGen({ timeout: 50 }).generateContent(HELLO_REQ, 'late-body'),
    ).rejects.toBeInstanceOf(GeminiConnectTimeoutError),
    vi.advanceTimersByTimeAsync(60),
  ]);

  const cancelSpy = vi.fn().mockResolvedValue(undefined);
  const lateResponse = new Response('late', { status: 200 });
  Object.defineProperty(lateResponse.body, 'cancel', { value: cancelSpy });
  resolveFetch(lateResponse);
  await Promise.resolve();
  await Promise.resolve();
  expect(cancelSpy).toHaveBeenCalledTimes(1);
});

it('bounds non-streaming response body stalls (including elapsed-time remainder), honors default/0/sentinel+1 and request httpOptions.timeout, and bounds embedContent', async () => {
  vi.useFakeTimers();

  // R3-1 + R1-1: Default (unconfigured timeout) uses a 600s finite bound on
  // Gemini/Vertex generation — staying alive past 300s for long reasoning/
  // multimodal turns while still failing closed on stalled unary bodies and
  // hung pre-header streams.
  let defaultSettled = false;
  let resolveDefaultSlow!: (res: Response) => void;
  runtimeFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveDefaultSlow = resolve;
      }),
  );
  const defaultPending = makeGen()
    .generateContent(HELLO_REQ, 'default-no-timeout')
    .then((res) => {
      defaultSettled = true;
      return res;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(defaultSettled).toBe(false);
  resolveDefaultSlow(okResponse());
  expect((await defaultPending).text).toBe('answer');
  expect(vi.getTimerCount()).toBe(0);

  // R1-1 (non-streaming default): 200 headers followed by a stalled JSON body
  // stays alive past 300s and fails closed at 600s with GeminiRequestTimeoutError.
  runtimeFetch.mockImplementationOnce(
    async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  let defaultBodySettled = false;
  const defaultBodyCaught = makeGen()
    .generateContent(HELLO_REQ, 'default-stalled-body')
    .catch((err: unknown) => {
      defaultBodySettled = true;
      return err;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(defaultBodySettled).toBe(false);
  await vi.advanceTimersByTimeAsync(300_000);
  const defaultBodyErr = await defaultBodyCaught;
  expect(defaultBodyErr).toBeInstanceOf(GeminiRequestTimeoutError);
  expect((defaultBodyErr as GeminiRequestTimeoutError).code).toBe('ETIMEDOUT');
  expect((defaultBodyErr as GeminiRequestTimeoutError).timeoutMs).toBe(600_000);
  expect(vi.getTimerCount()).toBe(0);

  // R1-1 (streaming default): a fetch that never writes headers stays alive
  // past 300s and fails closed at 600s with GeminiConnectTimeoutError.
  runtimeFetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
  let defaultStreamSettled = false;
  const defaultStreamCaught = makeGen()
    .generateContentStream(HELLO_REQ, 'default-stalled-stream-headers')
    .catch((err: unknown) => {
      defaultStreamSettled = true;
      return err;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(defaultStreamSettled).toBe(false);
  await vi.advanceTimersByTimeAsync(300_000);
  const defaultStreamErr = await defaultStreamCaught;
  expect(defaultStreamErr).toBeInstanceOf(GeminiConnectTimeoutError);
  expect((defaultStreamErr as GeminiConnectTimeoutError).code).toBe(
    'ETIMEDOUT',
  );
  expect((defaultStreamErr as GeminiConnectTimeoutError).connectTimeoutMs).toBe(
    600_000,
  );
  expect(vi.getTimerCount()).toBe(0);

  // R2-2: Body-phase deadline subtracts connect elapsed time from total timeout
  // (timeout=100ms, headers arrive at 60ms -> still pending at 90ms, times out by 105ms).
  let observedSignal: AbortSignal | undefined;
  runtimeFetch.mockImplementationOnce(
    (_url, init) =>
      new Promise<Response>((resolve) => {
        observedSignal = init?.signal ?? undefined;
        setTimeout(() => {
          resolve(
            new Response(new ReadableStream<Uint8Array>({ start() {} }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }, 60);
      }),
  );
  let remainderSettled = false;
  const remainderPending = makeGen({ timeout: 100 }).generateContent(
    HELLO_REQ,
    'stalled-body-remainder',
  );
  const remainderCaughtPromise = remainderPending.catch((err: unknown) => {
    remainderSettled = true;
    return err;
  });
  await vi.advanceTimersByTimeAsync(90);
  expect(remainderSettled).toBe(false);
  await vi.advanceTimersByTimeAsync(15);
  const remainderCaught = await remainderCaughtPromise;
  expect(remainderCaught).toBeInstanceOf(GeminiRequestTimeoutError);
  expect((remainderCaught as GeminiRequestTimeoutError).code).toBe('ETIMEDOUT');
  expect((remainderCaught as GeminiRequestTimeoutError).timeoutMs).toBe(100);
  expect(observedSignal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);

  // R2-1: Request-level config.httpOptions.timeout suppresses constructor
  // connectTimeoutMs (both longer positive timeout and explicit timeout=0).
  runtimeFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => resolve(okResponse()), 80);
      }),
  );
  const overridePending = makeGen({ timeout: 50 }).generateContent(
    { ...HELLO_REQ, config: { httpOptions: { timeout: 200 } } },
    'per-request-timeout-override',
  );
  await vi.advanceTimersByTimeAsync(85);
  expect((await overridePending).text).toBe('answer');
  await vi.advanceTimersByTimeAsync(200);

  runtimeFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => resolve(okResponse()), 80);
      }),
  );
  const overrideZeroPending = makeGen({ timeout: 50 }).generateContent(
    { ...HELLO_REQ, config: { httpOptions: { timeout: 0 } } },
    'per-request-timeout-zero',
  );
  await vi.advanceTimersByTimeAsync(85);
  expect((await overrideZeroPending).text).toBe('answer');

  // timeout=0 disables the body-phase bound as well.
  let finishZeroBody!: () => void;
  runtimeFetch.mockImplementationOnce(async () => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          finishZeroBody = () => {
            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  candidates: [
                    { content: { parts: [{ text: 'answer' }], role: 'model' } },
                  ],
                }),
              ),
            );
            controller.close();
          };
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  let zeroSettled = false;
  const zeroPending = makeGen({ timeout: 0 })
    .generateContent(HELLO_REQ, 'zero-timeout-body')
    .then((res) => {
      zeroSettled = true;
      return res;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(zeroSettled).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  finishZeroBody();
  expect((await zeroPending).text).toBe('answer');

  // R1-5: timeout > DISABLED_REQUEST_TIMEOUT_MS clamps to disabled instead of
  // firing a short timer or falling back to a default timeout.
  let settled = false;
  let resolveSlow!: (res: Response) => void;
  runtimeFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveSlow = resolve;
      }),
  );
  const disabledPending = makeGen({
    timeout: DISABLED_REQUEST_TIMEOUT_MS + 1,
  })
    .generateContent(HELLO_REQ, 'above-sentinel')
    .then((res) => {
      settled = true;
      return res;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(settled).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  resolveSlow(okResponse());
  expect((await disabledPending).text).toBe('answer');

  // R3-2: embedContent bounds stalled response bodies with explicit timeout,
  // enforces a 300s default when timeout is omitted, and honors timeout=0.
  const embedReq = { model: 'gemini-embedding-001', contents: 'hello' };
  runtimeFetch.mockImplementationOnce(
    async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  const embedExplicitCaught = makeGen({ timeout: 50 })
    .embedContent(embedReq)
    .catch((err: unknown) => err);
  await vi.advanceTimersByTimeAsync(60);
  const embedExplicitErr = await embedExplicitCaught;
  expect(embedExplicitErr).toBeInstanceOf(GeminiRequestTimeoutError);
  expect((embedExplicitErr as GeminiRequestTimeoutError).code).toBe(
    'ETIMEDOUT',
  );
  expect((embedExplicitErr as GeminiRequestTimeoutError).timeoutMs).toBe(50);
  expect(vi.getTimerCount()).toBe(0);

  runtimeFetch.mockImplementationOnce(
    async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  let defaultEmbedSettled = false;
  const embedDefaultCaught = makeGen()
    .embedContent(embedReq)
    .catch((err: unknown) => {
      defaultEmbedSettled = true;
      return err;
    });
  await vi.advanceTimersByTimeAsync(299_000);
  expect(defaultEmbedSettled).toBe(false);
  await vi.advanceTimersByTimeAsync(1_500);
  const embedDefaultErr = await embedDefaultCaught;
  expect(embedDefaultErr).toBeInstanceOf(GeminiRequestTimeoutError);
  expect((embedDefaultErr as GeminiRequestTimeoutError).code).toBe('ETIMEDOUT');
  expect((embedDefaultErr as GeminiRequestTimeoutError).timeoutMs).toBe(
    300_000,
  );
  expect(vi.getTimerCount()).toBe(0);

  let finishZeroEmbedBody!: () => void;
  runtimeFetch.mockImplementationOnce(async () => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          finishZeroEmbedBody = () => {
            controller.enqueue(
              encoder.encode(
                JSON.stringify({ embeddings: [{ values: [0.1, 0.2] }] }),
              ),
            );
            controller.close();
          };
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  let zeroEmbedSettled = false;
  const zeroEmbedPending = makeGen({ timeout: 0 })
    .embedContent(embedReq)
    .then((res) => {
      zeroEmbedSettled = true;
      return res;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(zeroEmbedSettled).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  finishZeroEmbedBody();
  expect((await zeroEmbedPending).embeddings).toEqual([{ values: [0.1, 0.2] }]);
});

it('redacts sync and async fetch errors without leaking connect timers or unhandled rejections', async () => {
  vi.useFakeTimers();
  const unhandled: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);
  try {
    runtimeFetch.mockImplementationOnce(() => {
      throw new Error(
        'sync connect error http://user:secret@proxy.example:8080',
      );
    });

    await expect(
      makeGen({ timeout: 50 }).generateContent(HELLO_REQ, 'sync-throw'),
    ).rejects.toThrow(
      'sync connect error http://<redacted>@proxy.example:8080',
    );
    expect(vi.getTimerCount()).toBe(0);

    // Async rejection runs after the connect timer is armed and must clear it in finally.
    runtimeFetch.mockRejectedValueOnce(
      new Error('async connect error http://user:secret@proxy.example:8080'),
    );
    await expect(
      makeGen({ timeout: 50 }).generateContent(HELLO_REQ, 'async-reject'),
    ).rejects.toThrow(
      'async connect error http://<redacted>@proxy.example:8080',
    );
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(100);
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
  }
});

it.each([
  [
    false,
    'GOOGLE_GEMINI_BASE_URL',
    'https://proxy.example.test/gateway/v1beta/',
    'https://proxy.example.test/gateway/v1beta/models/gemini-test:generateContent',
  ],
  [
    true,
    'GOOGLE_VERTEX_BASE_URL',
    'https://vertex.example.test/gateway/V1BETA1///',
    'https://vertex.example.test/gateway/v1beta1/publishers/google/models/gemini-test:generateContent',
  ],
] as const)(
  'normalizes trailing API version on env-populated %s (%s)',
  async (vertexai, env, rawUrl, expectedUrl) => {
    vi.stubEnv(env, rawUrl);
    const generator = new LlmContentGenerator(
      { apiKey: 'test-key', vertexai },
      { model: 'gemini-test' },
    );
    await generator.generateContent(HELLO_REQ, 'env-base-url');
    expect(runtimeFetch.mock.calls[0]?.[0]).toBe(expectedUrl);
  },
);

it('falls back to contentGeneratorConfig.proxy when cliConfig is omitted and redacts proxy errors', async () => {
  runtimeFetch.mockRejectedValueOnce(
    new Error('connect ECONNREFUSED http://user:secret@proxy.example:8080'),
  );
  await expect(
    makeGen({ proxy: 'http://user:secret@proxy.example:8080' }).generateContent(
      HELLO_REQ,
      'prompt-id',
    ),
  ).rejects.toThrow('http://<redacted>@proxy.example:8080');
  expect(buildRuntimeFetchOptionsMock).toHaveBeenCalledWith(
    'gemini',
    'http://user:secret@proxy.example:8080',
  );
});

it.each([
  [false, 'GOOGLE_GEMINI_BASE_URL'],
  [true, 'GOOGLE_VERTEX_BASE_URL'],
])('rejects an implicit Google endpoint override (%s, %s)', (vertexai, env) => {
  vi.stubEnv(env, 'https://ambient.example.test');
  const options = { apiKey: 'test-key', vertexai };
  const config = { model: 'gemini-test', isolatedRoute: true };

  expect(() => new LlmContentGenerator({ ...options }, config)).toThrow(
    'Configure baseUrl explicitly',
  );
  expect(() => new LlmContentGenerator({ ...options })).not.toThrow();
  expect(
    () =>
      new LlmContentGenerator(
        {
          ...options,
          httpOptions: { baseUrl: 'https://explicit.example.test' },
        },
        config,
      ),
  ).not.toThrow();

  vi.stubEnv(env, undefined);
  expect(() => new LlmContentGenerator({ ...options }, config)).not.toThrow();
});
