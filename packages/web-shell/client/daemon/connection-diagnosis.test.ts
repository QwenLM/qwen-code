// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { diagnoseRemoteConnection } from './connection-diagnosis.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function jsonResponse(status: number, body?: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => {
      if (body === undefined) throw new Error('no body');
      return body;
    },
  } as Response;
}

function hangingResponse(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const abort = () => reject(new DOMException('Aborted', 'AbortError'));
    if (init?.signal?.aborted) {
      abort();
      return;
    }
    init?.signal?.addEventListener('abort', abort, { once: true });
  });
}

it('classifies a readable cors_origin_denied response as origin-denied', async () => {
  const fetchMock = vi.fn().mockResolvedValue(
    jsonResponse(403, {
      error: 'Request denied by CORS policy',
      code: 'cors_origin_denied',
    }),
  );
  vi.stubGlobal('fetch', fetchMock);

  await expect(diagnoseRemoteConnection('http://daemon.test')).resolves.toBe(
    'origin-denied',
  );

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toBe('http://daemon.test/capabilities');
  const init = fetchMock.mock.calls[0][1] as RequestInit;
  expect(init).toMatchObject({
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
  });
  expect(init).not.toHaveProperty('headers');
  expect(init.mode).toBeUndefined();
});

it.each([
  ['401', jsonResponse(401)],
  ['403 without the CORS code', jsonResponse(403, { code: 'other_reason' })],
  ['200', jsonResponse(200, { ok: true })],
])(
  'classifies a readable %s response as allowed-probe-failed',
  async (_name, response) => {
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);

    await expect(diagnoseRemoteConnection('http://daemon.test')).resolves.toBe(
      'allowed-probe-failed',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);

it('classifies a failed simple probe plus an opaque no-cors response as cross-origin-blocked', async () => {
  const fetchMock = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce({ type: 'opaque' } as Response);
  vi.stubGlobal('fetch', fetchMock);

  await expect(diagnoseRemoteConnection('http://daemon.test')).resolves.toBe(
    'cross-origin-blocked',
  );

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[0][0]).toBe('http://daemon.test/capabilities');
  expect(fetchMock.mock.calls[1][0]).toBe('http://daemon.test/capabilities');
  const simpleInit = fetchMock.mock.calls[0][1] as RequestInit;
  expect(simpleInit).not.toHaveProperty('headers');
  const opaqueInit = fetchMock.mock.calls[1][1] as RequestInit;
  expect(opaqueInit).toMatchObject({
    mode: 'no-cors',
    cache: 'no-store',
    credentials: 'omit',
  });
  expect(opaqueInit).not.toHaveProperty('headers');
});

it('classifies when both probes fail as network-or-cert', async () => {
  const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', fetchMock);

  await expect(diagnoseRemoteConnection('http://daemon.test')).resolves.toBe(
    'network-or-cert',
  );
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect((fetchMock.mock.calls[1][1] as RequestInit).mode).toBe('no-cors');
});

it('times out each probe step after five seconds', async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
    hangingResponse(init),
  );
  vi.stubGlobal('fetch', fetchMock);

  const pending = diagnoseRemoteConnection('http://daemon.test');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect((fetchMock.mock.calls[1][1] as RequestInit).mode).toBe('no-cors');
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(pending).resolves.toBe('network-or-cert');
});

it('aborts the in-flight probe and does not start the opaque step', async () => {
  const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
    hangingResponse(init),
  );
  vi.stubGlobal('fetch', fetchMock);
  const controller = new AbortController();
  const pending = diagnoseRemoteConnection(
    'http://daemon.test',
    controller.signal,
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
