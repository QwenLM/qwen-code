/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { detectFromLoopback } from './server.js';

/**
 * Wenshao review #4335 / 3272581557 — detectFromLoopback tests.
 */
describe('detectFromLoopback (#4335 / 3272581557)', () => {
  function fakeReq(addr: string | undefined): {
    socket?: { remoteAddress?: string | undefined };
  } {
    if (addr === undefined) return {};
    return { socket: { remoteAddress: addr } };
  }

  it.each([
    ['127.0.0.1', true],
    ['127.0.0.2', true],
    ['127.0.1.1', true],
    ['127.255.255.254', true],
    ['::1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:127.0.0.2', true],
    ['10.0.0.1', false],
    ['192.168.1.1', false],
    ['1.2.3.4', false],
    ['::', false],
    ['fe80::1', false],
    ['127', false],
    ['', false],
  ])('detectFromLoopback(%s) === %s', (addr, expected) => {
    expect(detectFromLoopback(fakeReq(addr))).toBe(expected);
  });

  it('returns false for missing socket (fail-closed)', () => {
    expect(detectFromLoopback({})).toBe(false);
    expect(detectFromLoopback(fakeReq(undefined))).toBe(false);
  });

  it('does NOT consult X-Forwarded-For or any HTTP header (security)', () => {
    const reqWithForwardedHeader = {
      socket: { remoteAddress: '10.0.0.1' },
      get: (name: string) =>
        name === 'X-Forwarded-For' ? '127.0.0.1' : undefined,
    } as unknown as Parameters<typeof detectFromLoopback>[0];
    expect(detectFromLoopback(reqWithForwardedHeader)).toBe(false);
  });
});

describe('same-origin Origin-stripping middleware', () => {
  it('strips loopback Origin header matching daemon port', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    // A request with matching same-origin should pass CORS check
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://127.0.0.1:4170');
    // Should NOT be rejected by denyBrowserOriginCors (status != 403)
    expect(res.status).not.toBe(403);
  });

  it('does not strip non-loopback Origin', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://evil.com:4170');
    expect(res.status).toBe(403);
  });

  it('does not strip Origin with wrong port', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://127.0.0.1:9999');
    expect(res.status).toBe(403);
  });

  it('strips host.docker.internal Origin', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://host.docker.internal:4170');
    expect(res.status).not.toBe(403);
  });

  it('strips localhost Origin', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:4170');
    expect(res.status).not.toBe(403);
  });

  it('strips [::1] Origin', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://[::1]:4170');
    expect(res.status).not.toBe(403);
  });

  it('strips the exact IPv4 loopback Origin the daemon binds', async () => {
    const opts = { ...baseOpts, hostname: '127.0.0.2' };
    const app = createServeApp(opts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.2:${opts.port}`)
      .set('Origin', 'http://127.0.0.2:4170');
    expect(res.status).toBe(200);
  });

  it.each([
    { port: 80, authority: 'localhost', scheme: 'http', expectedStatus: 200 },
    { port: 80, authority: 'localhost', scheme: 'https', expectedStatus: 403 },
    {
      port: 80,
      authority: '127.0.0.2',
      scheme: 'http',
      expectedStatus: 200,
    },
    {
      port: 80,
      authority: '127.0.0.2',
      scheme: 'https',
      expectedStatus: 403,
    },
    { port: 443, authority: 'localhost', scheme: 'https', expectedStatus: 200 },
    { port: 443, authority: 'localhost', scheme: 'http', expectedStatus: 403 },
    {
      port: 443,
      authority: '127.0.0.2',
      scheme: 'https',
      expectedStatus: 200,
    },
    {
      port: 443,
      authority: '127.0.0.2',
      scheme: 'http',
      expectedStatus: 403,
    },
  ])(
    'handles port-less $scheme://$authority on port $port with status $expectedStatus',
    async ({ port, authority, scheme, expectedStatus }) => {
      const opts = { ...baseOpts, hostname: '127.0.0.2', port };
      const app = createServeApp(opts, () => port, {
        bridge: fakeBridge(),
      });
      const res = await request(app)
        .get('/health')
        .set('Host', authority)
        .set('Origin', `${scheme}://${authority}`);
      expect(res.status).toBe(expectedStatus);
    },
  );
});

describe('--allow-origin CORS allowlist (T2.4 #4514)', () => {
  // When `--allow-origin` is unset, today's denyBrowserOriginCors wall
  // stays installed and matched-Origin requests get 403. The existing
  // tests above already cover that path; this block exercises the
  // allowlist-installed path.
  const allowedOpts = {
    ...baseOpts,
    allowOrigins: ['http://localhost:3000', 'http://localhost:5173'],
  };

  it('matched origin gets 200 + CORS response headers (GET /health)', async () => {
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:3000');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(
      'http://localhost:3000',
    );
    expect(res.headers['vary']).toBe('Origin');
    expect(res.headers['access-control-allow-methods']).toMatch(/POST/);
    expect(res.headers['access-control-allow-headers']).toMatch(
      /Authorization/,
    );
    expect(res.headers['access-control-max-age']).toBe('86400');
    expect(res.headers['access-control-expose-headers']).toBe(
      'Retry-After, ETag, X-Qwen-Event-Epoch, X-Qwen-SSE-Stream-Id, X-Qwen-Mux-Stream-Token, X-Request-Id, X-Trace-Id',
    );
  });

  it('grants a matched origin trusted-loopback strict-route authority', async () => {
    const bridge = fakeBridge();
    const persistDisabledTools = vi.fn(async () => {});
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge,
      persistDisabledTools,
    });
    const res = await request(app)
      .post('/workspace/tools/Bash/enable')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:3000')
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ toolName: 'Bash', enabled: false });
    expect(persistDisabledTools).toHaveBeenCalledOnce();
  });

  it('OPTIONS preflight returns 204 + CORS headers with no body', async () => {
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .options('/session/foo/prompt')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(
      'http://localhost:5173',
    );
    expect(res.headers['access-control-allow-methods']).toMatch(/POST/);
    expect(res.headers['access-control-expose-headers']).toBe(
      'Retry-After, ETag, X-Qwen-Event-Epoch, X-Qwen-SSE-Stream-Id, X-Qwen-Mux-Stream-Token, X-Request-Id, X-Trace-Id',
    );
    expect(res.text).toBe('');
  });

  it('mismatched origin still gets 403 with the same error envelope as denyBrowserOriginCors', async () => {
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'https://evil.example.com');
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Request denied by CORS policy');
    // Reject path must not leak CORS headers — browsers would ignore
    // them anyway, but emitting them advertises the allowlist size
    // indirectly via header presence.
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['vary']).toBe('Origin');
  });

  it('CLI/SDK callers with no Origin header pass through unchanged', async () => {
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['vary']).toBeUndefined();
  });

  it('advertises `allow_origin` capability tag when configured', async () => {
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body.features).toContain('allow_origin');
  });

  it('does NOT advertise `allow_origin` when `--allow-origin` is unset (regression anchor for the conditional tag)', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body.features).not.toContain('allow_origin');
  });

  it('rejects embedded `*` allowlist without a token', () => {
    const wildOpts = { ...baseOpts, allowOrigins: ['*'] };
    expect(() =>
      createServeApp(wildOpts, () => 4170, {
        bridge: fakeBridge(),
      }),
    ).toThrow(/--allow-origin '\*'/);
  });

  it('rejects an embedded non-loopback HTTP(S) allowlist without a token', () => {
    const remoteOpts = {
      ...baseOpts,
      allowOrigins: ['https://app.example.com'],
    };
    expect(() =>
      createServeApp(remoteOpts, () => 4170, {
        bridge: fakeBridge(),
      }),
    ).toThrow(/Non-loopback HTTP\(S\).*code execution/);
  });

  it('rejects an embedded loopback port wildcard without a token', () => {
    const wildOpts = {
      ...baseOpts,
      allowOrigins: ['http://127.0.0.1:*'],
    };
    expect(() =>
      createServeApp(wildOpts, () => 4170, {
        bridge: fakeBridge(),
      }),
    ).toThrow(/loopback port wildcard/i);
  });

  it('serves an ephemeral loopback origin through the port wildcard', async () => {
    const app = createServeApp(
      {
        ...baseOpts,
        token: 'secret',
        allowOrigins: ['http://127.0.0.1:*'],
      },
      () => 4170,
      { bridge: fakeBridge() },
    );
    const res = await request(app)
      .options('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://127.0.0.1:54321')
      .set('Access-Control-Request-Method', 'GET');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(
      'http://127.0.0.1:54321',
    );
    const foreign = await request(app)
      .options('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:54321')
      .set('Access-Control-Request-Method', 'GET');
    expect(foreign.status).toBe(403);
  });

  it('preserves tokenless browser-extension origins for local automation', async () => {
    const extensionOrigin =
      'chrome-extension://idkijaaipeeinemigojbjkmfmabokbdk';
    const app = createServeApp(
      { ...baseOpts, allowOrigins: [extensionOrigin] },
      () => 4170,
      { bridge: fakeBridge() },
    );
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', extensionOrigin);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(extensionOrigin);
  });

  it('`*` pattern with a token admits any cross-origin request', async () => {
    const wildOpts = { ...baseOpts, token: 'secret', allowOrigins: ['*'] };
    const app = createServeApp(wildOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'https://anywhere.example.com');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(
      'https://anywhere.example.com',
    );
  });

  it('loopback self-origin shim still works when `--allow-origin` is set (loopback strip runs first)', async () => {
    // Regression anchor: the loopback-self-origin shim that strips the
    // Origin header for matching addresses must continue working even
    // when the new allowlist middleware is installed. Without this,
    // browsers hitting the daemon's own port from the same port would
    // need to be explicitly added to `--allow-origin` despite being a
    // same-origin hit.
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', `http://127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    // Origin was stripped by the shim before reaching CORS, so no
    // CORS response headers are set.
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('empty allowOrigins array behaves identically to undefined (install path unchanged)', async () => {
    // Regression anchor for the `opts.allowOrigins && opts.allowOrigins.length > 0`
    // gate. An empty array must NOT install the allowlist middleware —
    // otherwise an embedded caller that passes `allowOrigins: []` would
    // silently leave the daemon with no Origin protection.
    const emptyOpts = { ...baseOpts, allowOrigins: [] };
    const app = createServeApp(emptyOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const cap = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(cap.body.features).not.toContain('allow_origin');
    const blocked = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:3000');
    expect(blocked.status).toBe(403);
  });
});
