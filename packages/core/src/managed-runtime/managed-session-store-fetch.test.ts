/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHttpManagedSessionStores,
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from './http-managed-session-store.js';
import { managedSessionStoreFetch } from './managed-session-store-fetch.js';

type Route = (body: string, res: ServerResponse) => void;

const routes = new Map<string, Route>();
const received: Array<{
  method: string | undefined;
  url: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> = [];
let server: Server;
let base: string;
let endlessClosed = false;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      const route = [...routes].find(([suffix]) =>
        req.url?.split('?')[0].endsWith(suffix),
      );
      if (route) route[1](body, res);
      else res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  routes.set('/ok', (_, res) =>
    res
      .writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Multi': ['a', 'b'],
      })
      .end('{"a":1}'),
  );
  routes.set('/echo', (body, res) => res.writeHead(201).end(body));
  routes.set('/no-content', (_, res) => res.writeHead(204).end());
  routes.set('/redirect', (_, res) =>
    res.writeHead(302, { Location: '/ok' }).end(),
  );
  routes.set('/slow-headers', (_, res) => {
    setTimeout(() => res.writeHead(200).end('{}'), 1_000);
  });
  routes.set('/slow-body', (_, res) => {
    res.writeHead(200, { 'Content-Length': '10' });
    res.write('x');
    setTimeout(() => res.end('xxxxxxxxx'), 1_000);
  });
  routes.set('/endless', (_, res) => {
    res.writeHead(200);
    const timer = setInterval(() => res.write('x'.repeat(1_000)), 10);
    res.on('close', () => {
      clearInterval(timer);
      endlessClosed = true;
    });
  });
  routes.set('/reset-mid-body', (_, res) => {
    res.writeHead(200, { 'Content-Length': '100000' });
    res.write('x'.repeat(1_000));
    setTimeout(() => res.socket?.destroy(), 50);
  });
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function readAll(response: Response): Promise<number> {
  const reader = response.body!.getReader();
  let length = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return length;
    length += chunk.value.byteLength;
  }
}

describe('managedSessionStoreFetch', () => {
  it('returns the status, headers and body', async () => {
    const response = await managedSessionStoreFetch(`${base}/ok`, {
      redirect: 'error',
    });
    expect(response.status).toBe(200);
    expect(response.ok).toBe(true);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-multi')).toBe('a, b');
    await expect(response.json()).resolves.toEqual({ a: 1 });
  });

  it('sends the method, headers and body', async () => {
    const response = await managedSessionStoreFetch(`${base}/echo`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Tenant': 'tenant' },
      body: '{"x":1}',
    });
    expect(response.status).toBe(201);
    expect(await response.text()).toBe('{"x":1}');
    expect(received.at(-1)).toMatchObject({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tenant': 'tenant' },
    });
  });

  it('gives a no-content response a null body', async () => {
    const response = await managedSessionStoreFetch(`${base}/no-content`, {
      redirect: 'error',
    });
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });

  it('refuses a redirect the way fetch does with redirect: error', async () => {
    await expect(
      managedSessionStoreFetch(`${base}/redirect`, { redirect: 'error' }),
    ).rejects.toMatchObject({
      name: 'TypeError',
      message: 'fetch failed',
      cause: { message: 'unexpected redirect' },
    });
  });

  it('rejects a refused connection with fetch failed', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) =>
      closed.listen(0, '127.0.0.1', resolve),
    );
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    await expect(
      managedSessionStoreFetch(`http://127.0.0.1:${port}/`, {
        redirect: 'error',
      }),
    ).rejects.toMatchObject({
      name: 'TypeError',
      message: 'fetch failed',
      cause: { code: 'ECONNREFUSED' },
    });
  });

  it('rejects with the signal reason when headers arrive too late', async () => {
    await expect(
      managedSessionStoreFetch(`${base}/slow-headers`, {
        redirect: 'error',
        signal: AbortSignal.timeout(100),
      }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('errors the body with the signal reason when it times out', async () => {
    const response = await managedSessionStoreFetch(`${base}/slow-body`, {
      redirect: 'error',
      signal: AbortSignal.timeout(100),
    });
    await expect(readAll(response)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
  });

  it('errors the body with terminated when the socket closes', async () => {
    const response = await managedSessionStoreFetch(`${base}/reset-mid-body`, {
      redirect: 'error',
    });
    await expect(readAll(response)).rejects.toMatchObject({
      name: 'TypeError',
      message: 'terminated',
    });
  });

  it('survives a socket failure under a body nobody reads', async () => {
    const response = await managedSessionStoreFetch(`${base}/reset-mid-body`, {
      redirect: 'error',
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(response.status).toBe(200);
  });

  it('closes the connection when the body is cancelled', async () => {
    const response = await managedSessionStoreFetch(`${base}/endless`, {
      redirect: 'error',
    });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    await expect.poll(() => endlessClosed, { timeout: 2_000 }).toBe(true);
  });
});

describe('HTTP Managed Session Store default transport', () => {
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: '550e8400-e29b-41d4-a716-446655440000',
  };

  it('sends Store requests through managedSessionStoreFetch', async () => {
    routes.set('/writers:acquire', (_, res) =>
      res
        .writeHead(409, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        })
        .end(
          JSON.stringify({
            error: { code: 'writer_conflict', message: 'held' },
          }),
        ),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: base,
      sessionKey,
      writerId: 'writer',
    });
    const opened = stores.journalStore.open({ sessionKey });
    await expect(opened).rejects.toBeInstanceOf(ManagedSessionStoreHttpError);
    await expect(opened).rejects.toMatchObject({
      status: 409,
      remoteCode: 'writer_conflict',
    });
    expect(received.at(-1)).toMatchObject({
      method: 'POST',
      url: `/internal/managed-session-store/v1/sessions/${sessionKey.sessionId}/writers:acquire`,
      headers: { 'x-qwen-tenant-id': 'tenant' },
    });
    // Global fetch would add its own `User-Agent: node`.
    expect(received.at(-1)!.headers['user-agent']).toBeUndefined();
  });

  it('reports a redirect as a transport failure', async () => {
    routes.set('/writers:acquire', (_, res) =>
      res.writeHead(307, { Location: '/elsewhere' }).end(),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: base,
      sessionKey,
      writerId: 'writer',
    });
    await expect(
      stores.journalStore.open({ sessionKey }),
    ).rejects.toBeInstanceOf(ManagedSessionStoreTransportError);
  });
});
