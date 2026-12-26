/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import express, { type Request, type Response } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createManagedRuntimeHttpApp,
  createManagedRuntimeJsonBodyMiddleware,
} from './managed-runtime-http.js';
import { handleManagedRuntimeJsonError } from './managed-runtime-attestation-contract.js';

const openServers: http.Server[] = [];

async function startServer(
  listener: http.RequestListener,
): Promise<{ port: number; server: http.Server }> {
  const server = http.createServer(listener);
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, server };
}

function sendRaw(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string | Buffer,
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('managed-runtime-http', () => {
  it('routes exact paths, escaped literal colons, and named params without express', async () => {
    const app = createManagedRuntimeHttpApp();
    app.disable('x-powered-by');
    app.post(
      '/internal/channel\\:begin',
      createManagedRuntimeJsonBodyMiddleware(1024),
      (req: Request, res: Response) => {
        res.status(200).json({
          body: req.body,
          auth: req.get('Authorization'),
          path: req.path,
        });
      },
      handleManagedRuntimeJsonError,
    );
    app.put('/internal/packages/:digest', (req, res) => {
      res
        .status(200)
        .type('application/json')
        .send(JSON.stringify({ digest: req.params['digest'] }));
    });

    const { port } = await startServer(app);

    const begin = await sendRaw(
      port,
      'POST',
      '/internal/channel:begin',
      {
        'content-type': 'application/json; charset=utf-8',
        authorization: 'Bearer tok-1',
      },
      JSON.stringify({ ok: true }),
    );
    expect(begin.status).toBe(200);
    expect(begin.headers['x-powered-by']).toBeUndefined();
    expect(JSON.parse(begin.body)).toEqual({
      body: { ok: true },
      auth: 'Bearer tok-1',
      path: '/internal/channel:begin',
    });

    const upload = await sendRaw(
      port,
      'PUT',
      '/internal/packages/sha256%3Aabcd',
      {},
    );
    expect(upload.status).toBe(200);
    expect(upload.headers['content-type']).toBe(
      'application/json; charset=utf-8',
    );
    expect(JSON.parse(upload.body)).toEqual({ digest: 'sha256:abcd' });

    const badEscape = await sendRaw(
      port,
      'PUT',
      '/internal/packages/%E0%A4%A',
      {},
    );
    expect(badEscape.status).toBe(400);

    const missing = await sendRaw(port, 'GET', '/unknown', {});
    expect(missing.status).toBe(404);
  });

  it('adds utf-8 charset to pre-typed JSON buffers and objects', async () => {
    const app = createManagedRuntimeHttpApp();
    app.post('/buffer', (_req, res) => {
      res.type('application/json').send(Buffer.from('{"ok":1}'));
    });
    app.post('/object', (_req, res) => {
      res.type('application/json').json({ ok: true });
    });
    const { port } = await startServer(app);
    const buffer = await sendRaw(port, 'POST', '/buffer', {});
    expect(buffer.status).toBe(200);
    expect(buffer.headers['content-type']).toBe(
      'application/json; charset=utf-8',
    );
    const object = await sendRaw(port, 'POST', '/object', {});
    expect(object.status).toBe(200);
    expect(object.headers['content-type']).toBe(
      'application/json; charset=utf-8',
    );
  });

  it('enforces JSON body limit, UTF-8 charset, no-inflate, strict mode, and verify hook', async () => {
    const app = createManagedRuntimeHttpApp();
    app.post(
      '/json',
      createManagedRuntimeJsonBodyMiddleware(24),
      (req: Request, res: Response) => {
        res.status(200).json({ body: req.body ?? null });
      },
      handleManagedRuntimeJsonError,
    );
    app.post(
      '/verified',
      createManagedRuntimeJsonBodyMiddleware(64, {
        verify: (_req, _res, buf) => {
          if (buf.includes(Buffer.from('forbidden'))) {
            throw new SyntaxError('rejected by verify');
          }
        },
      }),
      (req: Request, res: Response) => {
        res.status(200).json({ body: req.body });
      },
      handleManagedRuntimeJsonError,
    );

    const { port } = await startServer(app);

    const emptyJson = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'application/json' },
      '',
    );
    expect(emptyJson.status).toBe(200);
    expect(JSON.parse(emptyJson.body)).toEqual({ body: {} });

    const wsJson = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'application/json' },
      '   ',
    );
    expect(wsJson.status).toBe(400);

    const primitive = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'application/json' },
      '123',
    );
    expect(primitive.status).toBe(400);

    const wrongCt = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'text/plain' },
      '{"a":1}',
    );
    expect(wrongCt.status).toBe(200);
    expect(JSON.parse(wrongCt.body)).toEqual({ body: null });

    const latin1 = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'application/json; charset=latin1' },
      '{"a":1}',
    );
    expect(latin1.status).toBe(400);

    const quotedHiddenCharset = await sendRaw(
      port,
      'POST',
      '/json',
      {
        'content-type':
          'application/json; charset=latin1; profile="x;charset=utf-8;y"',
      },
      '{"a":1}',
    );
    expect(quotedHiddenCharset.status).toBe(400);

    const quotedProfileOnly = await sendRaw(
      port,
      'POST',
      '/json',
      {
        'content-type': 'application/json; profile="a;charset=utf-8"',
      },
      '{"a":1}',
    );
    expect(quotedProfileOnly.status).toBe(200);
    expect(JSON.parse(quotedProfileOnly.body)).toEqual({ body: { a: 1 } });

    const escapedQuotedProfile = await sendRaw(
      port,
      'POST',
      '/json',
      {
        'content-type': 'application/json; profile="a\\"b;charset=latin1"',
      },
      '{"a":1}',
    );
    expect(escapedQuotedProfile.status).toBe(200);
    expect(JSON.parse(escapedQuotedProfile.body)).toEqual({
      body: { a: 1 },
    });

    const escapedQuotedCharset = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'application/json; charset="utf\\-8"' },
      '{"a":1}',
    );
    expect(escapedQuotedCharset.status).toBe(200);
    expect(JSON.parse(escapedQuotedCharset.body)).toEqual({
      body: { a: 1 },
    });

    const unterminatedQuote = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'application/json; profile="a;charset=utf-8' },
      '{"a":1}',
    );
    expect(unterminatedQuote.status).toBe(200);
    expect(JSON.parse(unterminatedQuote.body)).toEqual({ body: null });

    const trailingCharsetJunk = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'application/json; charset="utf-8"x' },
      '{"a":1}',
    );
    expect(trailingCharsetJunk.status).toBe(200);
    expect(JSON.parse(trailingCharsetJunk.body)).toEqual({ body: null });

    const gzipped = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      '{"a":1}',
    );
    expect(gzipped.status).toBe(400);

    const tooLarge = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'application/json' },
      JSON.stringify({ x: '1234567890123456789012345' }),
    );
    expect(tooLarge.status).toBe(413);

    const badUtf8 = await sendRaw(
      port,
      'POST',
      '/json',
      { 'content-type': 'application/json' },
      Buffer.from([0x7b, 0xff, 0x7d]),
    );
    expect(badUtf8.status).toBe(400);

    const rejectedVerify = await sendRaw(
      port,
      'POST',
      '/verified',
      { 'content-type': 'application/json' },
      JSON.stringify({ value: 'forbidden' }),
    );
    expect(rejectedVerify.status).toBe(400);

    const acceptedVerify = await sendRaw(
      port,
      'POST',
      '/verified',
      { 'content-type': 'application/json' },
      JSON.stringify({ value: 'ok' }),
    );
    expect(acceptedVerify.status).toBe(200);
    expect(JSON.parse(acceptedVerify.body)).toEqual({ body: { value: 'ok' } });

    const noBody = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          'POST /json HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n',
        );
      });
      let data = '';
      socket.on('data', (chunk) => (data += chunk.toString()));
      socket.on('error', reject);
      socket.on('close', () => resolve(data));
    });
    expect(noBody.split('\r\n\r\n')[1]).toBe('{"body":null}');
  });

  it('forwards async handler rejections to error middleware and interoperates with express()', async () => {
    const app = createManagedRuntimeHttpApp();
    app.post(
      '/async-fail',
      async () => {
        throw new SyntaxError('boom');
      },
      handleManagedRuntimeJsonError,
    );
    const { port } = await startServer(app);
    const failed = await sendRaw(port, 'POST', '/async-fail', {});
    expect(failed.status).toBe(400);

    // Ensure createManagedRuntimeJsonBodyMiddleware also works mounted on express()
    const expressApp = express();
    expressApp.post(
      '/compat',
      createManagedRuntimeJsonBodyMiddleware(64),
      (req: Request, res: Response) => {
        res.status(200).json({ body: req.body });
      },
      handleManagedRuntimeJsonError,
    );
    const compatServer = await startServer(expressApp);
    const compatOk = await sendRaw(
      compatServer.port,
      'POST',
      '/compat',
      { 'content-type': 'application/json' },
      JSON.stringify({ hello: 'world' }),
    );
    expect(compatOk.status).toBe(200);
    expect(JSON.parse(compatOk.body)).toEqual({ body: { hello: 'world' } });
  });

  it('handles undefined JSON payloads, empty Content-Encoding, falsy sync throws, and keep-alive recovery after 413', async () => {
    const app = createManagedRuntimeHttpApp();
    app.post('/undef', (_req: Request, res: Response) => {
      res.status(200).json(undefined);
    });
    app.post(
      '/small',
      createManagedRuntimeJsonBodyMiddleware(32),
      (req: Request, res: Response) => {
        res.status(200).json({ body: req.body });
      },
      handleManagedRuntimeJsonError,
    );
    app.post(
      '/throw-undef',
      () => {
        throw undefined;
      },
      (_req: Request, res: Response) => {
        res.status(200).json({ reached: 'next-normal-handler' });
      },
      (_err: unknown, _req: Request, res: Response, _next: unknown) => {
        res.status(418).json({ caught: true });
      },
    );

    const { port } = await startServer(app);

    const undefRes = await sendRaw(port, 'POST', '/undef', {});
    expect(undefRes.status).toBe(200);
    expect(undefRes.body).toBe('');
    expect(undefRes.headers['content-type']).toBe(
      'application/json; charset=utf-8',
    );

    const emptyEnc = await sendRaw(
      port,
      'POST',
      '/small',
      { 'content-type': 'application/json', 'content-encoding': '' },
      JSON.stringify({ ok: 1 }),
    );
    expect(emptyEnc.status).toBe(200);
    expect(JSON.parse(emptyEnc.body)).toEqual({ body: { ok: 1 } });

    const falsyThrow = await sendRaw(port, 'POST', '/throw-undef', {});
    expect(falsyThrow.status).toBe(418);
    expect(JSON.parse(falsyThrow.body)).toEqual({ caught: true });

    // Oversized chunked payload triggers 413 with Connection: close so a
    // keep-alive client can cleanly issue a follow-up request without poisoning.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const oversized = await new Promise<{
        status: number;
        connection: string | undefined;
      }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/small',
            method: 'POST',
            agent,
            headers: {
              'content-type': 'application/json',
              'transfer-encoding': 'chunked',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                connection: res.headers.connection,
              }),
            );
          },
        );
        req.on('error', reject);
        req.write('{"data":"');
        req.write('x'.repeat(256));
        req.end('"}');
      });
      expect(oversized.status).toBe(413);
      expect(oversized.connection).toBe('close');

      const followUp = await new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: '/small',
              method: 'POST',
              agent,
              headers: { 'content-type': 'application/json' },
            },
            (res) => {
              let body = '';
              res.on('data', (chunk: Buffer) => {
                body += chunk.toString('utf8');
              });
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, body }),
              );
            },
          );
          req.on('error', reject);
          req.end(JSON.stringify({ ok: 2 }));
        },
      );
      expect(followUp.status).toBe(200);
      expect(JSON.parse(followUp.body)).toEqual({ body: { ok: 2 } });
    } finally {
      agent.destroy();
    }
  });

  it('decodes a multibyte UTF-8 character split across chunks', async () => {
    const app = createManagedRuntimeHttpApp();
    app.post(
      '/echo',
      createManagedRuntimeJsonBodyMiddleware(1024),
      (req: Request, res: Response) => {
        res.status(200).json({ body: req.body });
      },
      handleManagedRuntimeJsonError,
    );
    const { port } = await startServer(app);
    const payload = Buffer.from(JSON.stringify({ value: '你好世界' }));
    const splitAt = payload.indexOf(Buffer.from('你')) + 1;
    const result = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/echo',
            method: 'POST',
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'content-length': String(payload.byteLength),
            },
          },
          (res) => {
            let body = '';
            res.on('data', (chunk: Buffer) => {
              body += chunk.toString('utf8');
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on('error', reject);
        req.write(payload.subarray(0, splitAt));
        setTimeout(() => req.end(payload.subarray(splitAt)), 5);
      },
    );
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ body: { value: '你好世界' } });
  });

  it('runs global error handlers in registration order for route failures', async () => {
    const app = createManagedRuntimeHttpApp();
    const order: string[] = [];
    app.use(
      (
        err: unknown,
        _req: Request,
        _res: Response,
        next: (error?: unknown) => void,
      ) => {
        order.push(
          `global-1:${err instanceof Error ? err.message : String(err)}`,
        );
        next(err);
      },
    );
    app.use((_req: Request, _res: Response, next: () => void) => {
      order.push('global-normal');
      next();
    });
    app.use((err: unknown, _req: Request, res: Response, _next: unknown) => {
      order.push(
        `global-2:${err instanceof Error ? err.message : String(err)}`,
      );
      res
        .status(500)
        .json({ message: err instanceof Error ? err.message : String(err) });
    });
    app.post('/fail', () => {
      order.push('route');
      throw new Error('boom');
    });
    const { port } = await startServer(app);
    const response = await sendRaw(port, 'POST', '/fail', {});
    expect(response.status).toBe(500);
    expect(JSON.parse(response.body)).toEqual({ message: 'boom' });
    expect(order).toEqual([
      'global-normal',
      'route',
      'global-1:boom',
      'global-2:boom',
    ]);
  });

  it('runs forwarding global error handlers once when global middleware throws', async () => {
    const app = createManagedRuntimeHttpApp();
    const order: string[] = [];
    app.use(() => {
      order.push('mw-throw');
      throw Object.assign(new Error('mw-boom'), { status: 503 });
    });
    app.use(
      (
        err: unknown,
        _req: Request,
        _res: Response,
        next: (error?: unknown) => void,
      ) => {
        order.push(`err1:${err instanceof Error ? err.message : String(err)}`);
        next(err);
      },
    );
    app.use(
      (
        err: unknown,
        _req: Request,
        _res: Response,
        next: (error?: unknown) => void,
      ) => {
        order.push(`err2:${err instanceof Error ? err.message : String(err)}`);
        next(err);
      },
    );
    app.get('/ok', (_req: Request, res: Response) => {
      order.push('route');
      res.status(200).json({ ok: true });
    });
    const { port } = await startServer(app);
    const response = await sendRaw(port, 'GET', '/ok', {});
    expect(response.status).toBe(503);
    expect(order).toEqual(['mw-throw', 'err1:mw-boom', 'err2:mw-boom']);
  });

  it('forwards sync throws and async rejections from global error handlers', async () => {
    const throwApp = createManagedRuntimeHttpApp();
    const throwOrder: string[] = [];
    throwApp.use(
      (err: unknown, _req: Request, _res: Response, _next: unknown) => {
        throwOrder.push(
          `err1:${err instanceof Error ? err.message : String(err)}`,
        );
        throw new Error('err-throw');
      },
    );
    throwApp.use(
      (err: unknown, _req: Request, res: Response, _next: unknown) => {
        throwOrder.push(
          `err2:${err instanceof Error ? err.message : String(err)}`,
        );
        res
          .status(500)
          .json({ message: err instanceof Error ? err.message : String(err) });
      },
    );
    throwApp.post('/throw', () => {
      throw new Error('route-boom');
    });
    const throwServer = await startServer(throwApp);
    const thrown = await sendRaw(throwServer.port, 'POST', '/throw', {});
    expect(thrown.status).toBe(500);
    expect(JSON.parse(thrown.body)).toEqual({ message: 'err-throw' });
    expect(throwOrder).toEqual(['err1:route-boom', 'err2:err-throw']);

    const rejectApp = createManagedRuntimeHttpApp();
    const rejectOrder: string[] = [];
    rejectApp.use(
      async (err: unknown, _req: Request, _res: Response, _next: unknown) => {
        rejectOrder.push(
          `err1:${err instanceof Error ? err.message : String(err)}`,
        );
        throw new Error('err-reject');
      },
    );
    rejectApp.use(
      (err: unknown, _req: Request, res: Response, _next: unknown) => {
        rejectOrder.push(
          `err2:${err instanceof Error ? err.message : String(err)}`,
        );
        res
          .status(500)
          .json({ message: err instanceof Error ? err.message : String(err) });
      },
    );
    rejectApp.post('/reject', () => {
      throw new Error('route-boom');
    });
    const rejectServer = await startServer(rejectApp);
    const rejected = await sendRaw(rejectServer.port, 'POST', '/reject', {});
    expect(rejected.status).toBe(500);
    expect(JSON.parse(rejected.body)).toEqual({ message: 'err-reject' });
    expect(rejectOrder).toEqual(['err1:route-boom', 'err2:err-reject']);
  });

  it('ignores repeated next(err) calls from a global error handler', async () => {
    const app = createManagedRuntimeHttpApp();
    const order: string[] = [];
    app.use(
      (
        err: unknown,
        _req: Request,
        _res: Response,
        next: (error?: unknown) => void,
      ) => {
        order.push('err1');
        next(err);
        next(err);
      },
    );
    app.use((err: unknown, _req: Request, res: Response, _next: unknown) => {
      order.push('err2');
      res
        .status(500)
        .json({ message: err instanceof Error ? err.message : String(err) });
    });
    app.post('/double-next', () => {
      throw new Error('route-boom');
    });
    const { port } = await startServer(app);
    const response = await sendRaw(port, 'POST', '/double-next', {});
    expect(response.status).toBe(500);
    expect(order).toEqual(['err1', 'err2']);
  });

  it('rejects non-function route and middleware handlers', async () => {
    const app = createManagedRuntimeHttpApp();
    expect(() =>
      (app.use as (...args: unknown[]) => unknown)(undefined),
    ).toThrow('Route handler must be a function');
    expect(() =>
      (app.post as (...args: unknown[]) => unknown)('/missing', undefined),
    ).toThrow('Route handler must be a function');
  });

  it('resumes remaining middleware and routes when a global error handler recovers with next()', async () => {
    const app = createManagedRuntimeHttpApp();
    const order: string[] = [];
    app.use(() => {
      order.push('mw-throw');
      throw new Error('mw-boom');
    });
    app.use(
      (
        err: unknown,
        _req: Request,
        _res: Response,
        next: (error?: unknown) => void,
      ) => {
        order.push(
          `err-recover:${err instanceof Error ? err.message : String(err)}`,
        );
        next();
      },
    );
    app.get('/recovered', (_req: Request, res: Response) => {
      order.push('route');
      res.status(200).json({ ok: true });
    });
    const { port } = await startServer(app);
    const response = await sendRaw(port, 'GET', '/recovered', {});
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true });
    expect(order).toEqual(['mw-throw', 'err-recover:mw-boom', 'route']);
  });

  it('runs the global error handler before a matched route error handler when global middleware throws', async () => {
    const app = createManagedRuntimeHttpApp();
    const order: string[] = [];
    app.use(() => {
      order.push('mw-throw');
      throw new Error('mw-boom');
    });
    app.use((_err: unknown, _req: Request, res: Response, _next: unknown) => {
      order.push('global-err');
      res.status(500).json({ from: 'global' });
    });
    app.post(
      '/both',
      () => {
        order.push('route');
        throw new Error('route-boom');
      },
      (_err: unknown, _req: Request, res: Response, _next: unknown) => {
        order.push('route-err');
        res.status(501).json({ from: 'route' });
      },
    );
    const { port } = await startServer(app);
    const response = await sendRaw(port, 'POST', '/both', {});
    expect(response.status).toBe(500);
    expect(JSON.parse(response.body)).toEqual({ from: 'global' });
    expect(order).toEqual(['mw-throw', 'global-err']);
  });

  it('runs global middleware before matched routes and rejects path-scoped use()', async () => {
    const app = createManagedRuntimeHttpApp();
    const order: string[] = [];
    expect(() => app.use('/scoped', () => {})).toThrow('path-scoped app.use()');
    app.use((_req: Request, _res: Response, next: () => void) => {
      order.push('global');
      next();
    });
    app.post('/ordered', (_req: Request, res: Response) => {
      order.push('route');
      res.status(200).json({ ok: true });
    });
    const { port } = await startServer(app);
    const response = await sendRaw(port, 'POST', '/ordered', {});
    expect(response.status).toBe(200);
    expect(order).toEqual(['global', 'route']);
  });
});
