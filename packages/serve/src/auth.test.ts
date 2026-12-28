/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  allowOriginCors,
  bearerAuth,
  createMutationGate,
  denyBrowserOriginCors,
  findNonLoopbackHttpOrigin,
  InvalidAllowOriginPatternError,
  isTrustedLoopbackMode,
  MutableOriginAllowlist,
  parseAllowOriginPatterns,
  requestHasOperatorAuthority,
} from './auth.js';
import { CredentialStore } from './local-control/credentials.js';
import { tagListener } from './local-control/listener-identity.js';

interface GateResult {
  status?: number;
  body?: unknown;
  headers: Map<string, string>;
  nextCalled: boolean;
}

function invokeGate(
  handler: RequestHandler,
  req: {
    headers?: Record<string, string | undefined>;
    socket?: unknown;
  } = {},
): GateResult {
  let status: number | undefined;
  let body: unknown;
  let nextCalled = false;
  const headers = new Map<string, string>();
  const response = {} as Response;
  response.status = ((code: number): Response => {
    status = code;
    return response;
  }) as Response['status'];
  response.json = ((payload: unknown): Response => {
    body = payload;
    return response;
  }) as Response['json'];
  response.setHeader = ((name: string, value: string | number): Response => {
    headers.set(name.toLowerCase(), String(value));
    return response;
  }) as Response['setHeader'];
  const next: NextFunction = () => {
    nextCalled = true;
  };

  handler(
    {
      headers: req.headers ?? {},
      ...(req.socket !== undefined ? { socket: req.socket } : {}),
    } as Request,
    response,
    next,
  );
  return { status, body, headers, nextCalled };
}

function invokeGatedRoute(
  deps: {
    tokenConfigured: boolean;
    requireAuth: boolean;
    trustedLoopbackMode?: boolean;
  },
  gateOpts?: { strict?: boolean },
  req?: Parameters<typeof invokeGate>[1],
): GateResult {
  const gate = createMutationGate(deps);
  return invokeGate(gate(gateOpts), req);
}

describe('denyBrowserOriginCors', () => {
  it('sets Vary: Origin when rejecting browser Origin requests', () => {
    const res = invokeGate(denyBrowserOriginCors, {
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(403);
    expect(res.headers.get('vary')).toBe('Origin');
  });
});

describe('createMutationGate (#4175 PR 15)', () => {
  it.each([
    [true, false, false, true],
    [true, true, false, false],
    [true, false, true, false],
    [false, false, false, false],
  ])(
    'derives trusted loopback from bind=%s token=%s requireAuth=%s',
    (loopbackBind, tokenConfigured, requireAuth, expected) => {
      expect(
        isTrustedLoopbackMode({
          loopbackBind,
          tokenConfigured,
          requireAuth,
        }),
      ).toBe(expected);
    },
  );

  it('scopes runtime and pairing credentials to opposite listeners', () => {
    const credentials = new CredentialStore('runtime-token');
    credentials.addPairingToken('pair', 'pairing-token');

    expect(credentials.verify('runtime-token', { kind: 'primary' })).toBe(true);
    expect(credentials.verify('pairing-token', { kind: 'primary' })).toBe(
      false,
    );
    expect(credentials.verify('runtime-token', { kind: 'local-control' })).toBe(
      false,
    );
    expect(credentials.verify('pairing-token', { kind: 'local-control' })).toBe(
      true,
    );
  });

  it('keeps desktop relay credentials one-time, short-lived, and outside bearer auth', () => {
    const credentials = new CredentialStore('runtime-token');
    const credential = credentials.createDesktopRelayCredential({
      acpPath: '/workspaces/w/acp',
      sessionId: 'session-1',
    });

    expect(credential).toBeDefined();
    expect(credentials.verify(credential!, { kind: 'primary' })).toBe(false);
    expect(
      credentials.consumeDesktopRelayCredential(
        credential!,
        '/workspaces/w/acp',
      ),
    ).toEqual({ acpPath: '/workspaces/w/acp', sessionId: 'session-1' });
    expect(
      credentials.consumeDesktopRelayCredential(
        credential!,
        '/workspaces/w/acp',
      ),
    ).toBeUndefined();
  });

  it('consumes a desktop relay credential when the ACP path does not match', () => {
    const credentials = new CredentialStore();
    const credential = credentials.createDesktopRelayCredential({
      acpPath: '/acp',
      sessionId: 'session-1',
    })!;

    expect(
      credentials.consumeDesktopRelayCredential(
        credential,
        '/workspaces/w/acp',
      ),
    ).toBeUndefined();
    expect(
      credentials.consumeDesktopRelayCredential(credential, '/acp'),
    ).toBeUndefined();
  });

  it('expires a desktop relay credential after two minutes', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const credentials = new CredentialStore();
    const credential = credentials.createDesktopRelayCredential({
      acpPath: '/acp',
      sessionId: 'session-1',
    })!;
    now.mockReturnValue(121_001);

    expect(
      credentials.consumeDesktopRelayCredential(credential, '/acp'),
    ).toBeUndefined();
    now.mockRestore();
  });

  it('passes through when --require-auth is on (global bearerAuth handles enforcement)', () => {
    // `requireAuth: true` is paired with a mandatory token at boot, so
    // the global bearer middleware has already 401'd unauthenticated
    // requests before they reach the gate. The gate is a no-op here.
    const res = invokeGatedRoute(
      { tokenConfigured: true, requireAuth: true },
      { strict: true },
    );
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
    expect(res.body).toBeUndefined();
  });

  it('passes through when a token is configured (global bearerAuth handles enforcement)', () => {
    const res = invokeGatedRoute(
      { tokenConfigured: true, requireAuth: false },
      { strict: true },
    );
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
  });

  it('passes through on loopback no-token default for non-strict routes', () => {
    // Backward-compat anchor: existing mutation routes (Wave 1-2) opt
    // in to the gate without `strict`, and must continue to serve
    // unauthenticated callers under the loopback developer default.
    const res = invokeGatedRoute(
      { tokenConfigured: false, requireAuth: false },
      // `strict` omitted = false
    );
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
  });

  it('allows strict routes on the trusted tokenless primary listener', () => {
    const res = invokeGatedRoute(
      {
        tokenConfigured: false,
        requireAuth: false,
        trustedLoopbackMode: true,
      },
      { strict: true },
    );
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
  });

  it('refuses strict routes with token_required when trusted mode is omitted', () => {
    const res = invokeGatedRoute(
      { tokenConfigured: false, requireAuth: false },
      { strict: true },
    );
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(401);
    expect((res.body as { code?: string }).code).toBe('token_required');
    // The error message must point operators at all three remediation
    // paths, not just one. Test for keyword presence rather than
    // exact text so future copy edits don't churn the assertion.
    const body = res.body as { error?: string };
    expect(body.error).toMatch(/QWEN_SERVER_TOKEN/);
    expect(body.error).toMatch(/--token/);
    // `--require-auth` is intentionally NOT named here as a remediation:
    // setting it without a token is itself a boot-error path (see
    // `run-qwen-serve.ts`). The error must point operators at fixes that
    // work standalone.
    expect(body.error).not.toMatch(/--require-auth/);
  });

  it('does not treat requireAuth without a token as proof of authentication', () => {
    const res = invokeGatedRoute(
      {
        tokenConfigured: false,
        requireAuth: true,
        trustedLoopbackMode: true,
      },
      { strict: true },
    );
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(401);
    expect((res.body as { code?: string }).code).toBe('token_required');
  });

  it('does not grant trusted-loopback authority to the Local Control listener', () => {
    const server = createServer();
    tagListener(server, {
      kind: 'local-control',
      authority: '192.168.1.10:4170',
      origin: 'http://192.168.1.10:4170',
    });
    const req = {
      headers: {},
      socket: { server },
    } as unknown as Request;

    expect(requestHasOperatorAuthority(req, true)).toBe(false);
    const res = invokeGatedRoute(
      {
        tokenConfigured: false,
        requireAuth: false,
        trustedLoopbackMode: true,
      },
      { strict: true },
      req as unknown as Parameters<typeof invokeGate>[1],
    );
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(401);
  });

  it('allows a verified pairing request through a strict route on a tokenless daemon', () => {
    const credentials = new CredentialStore();
    credentials.addPairingToken('pair', 'pairing-token');
    const server = createServer();
    tagListener(server, {
      kind: 'local-control',
      authority: '192.168.1.10:4170',
      origin: 'http://192.168.1.10:4170',
    });
    const req = {
      headers: { authorization: 'Bearer pairing-token' },
      socket: { server },
    } as unknown as Request;
    const response = {} as Response;
    response.status = (() => response) as Response['status'];
    response.json = (() => response) as Response['json'];
    let nextCalled = false;

    bearerAuth(credentials)(req, response, () => {
      createMutationGate({ tokenConfigured: false, requireAuth: false })({
        strict: true,
      })(req, response, () => {
        nextCalled = true;
      });
    });

    expect(nextCalled).toBe(true);
  });

  it('returns the same passthrough handler instance across calls when global auth is on (allocation discipline)', () => {
    // The factory caches the no-op when `tokenConfigured`
    // so a route table with N mutation routes doesn't allocate N
    // identical closures. Not a behavioral guarantee for callers, but
    // useful as a regression anchor — if a future change makes the
    // factory return a fresh closure per call, this test will surface
    // the change so reviewers can confirm the allocation cost is
    // intentional.
    const gate = createMutationGate({
      tokenConfigured: true,
      requireAuth: false,
    });
    const a = gate();
    const b = gate({ strict: true });
    expect(a).toBe(b);
  });

  it('caches both handlers for the non-trusted tokenless branch (allocation symmetry, PR #4236 review #3254467193)', () => {
    // Symmetric to the test above but for the non-trusted tokenless branch:
    // with N strict routes in a route table, the denier must be cached so we
    // don't allocate N identical 401 closures. Identity
    // checks anchor the cache; non-strict and strict gates yield
    // distinct singletons (one passthrough, one denier).
    const gate = createMutationGate({
      tokenConfigured: false,
      requireAuth: false,
    });
    const passA = gate();
    const passB = gate({ strict: false });
    const strictA = gate({ strict: true });
    const strictB = gate({ strict: true });
    expect(passA).toBe(passB);
    expect(strictA).toBe(strictB);
    // And the two singletons must be distinct — otherwise the gate
    // would degenerate to a single shape and lose the "strict gates
    // refuse" property.
    expect(passA).not.toBe(strictA);
  });
});

interface AllowOriginResult {
  status?: number;
  body?: unknown;
  headers: Map<string, string>;
  nextCalled: boolean;
  ended: boolean;
}

function invokeAllowOrigin(
  handler: RequestHandler,
  req: {
    method?: string;
    path?: string;
    headers?: Record<string, string | undefined>;
    socket?: { server?: unknown };
  } = {},
): AllowOriginResult {
  let status: number | undefined;
  let body: unknown;
  let nextCalled = false;
  let ended = false;
  const headers = new Map<string, string>();
  const response = {} as Response;
  response.status = ((code: number): Response => {
    status = code;
    return response;
  }) as Response['status'];
  response.json = ((payload: unknown): Response => {
    body = payload;
    return response;
  }) as Response['json'];
  response.setHeader = ((name: string, value: string | number): Response => {
    headers.set(name.toLowerCase(), String(value));
    return response;
  }) as Response['setHeader'];
  response.end = ((): Response => {
    ended = true;
    return response;
  }) as Response['end'];
  const next: NextFunction = () => {
    nextCalled = true;
  };
  handler(
    {
      method: req.method ?? 'GET',
      path: req.path ?? '/',
      headers: req.headers ?? {},
      socket: req.socket,
    } as unknown as Request,
    response,
    next,
  );
  return { status, body, headers, nextCalled, ended };
}

describe('parseAllowOriginPatterns (T2.4 #4514)', () => {
  it('parses an empty list to an empty allowlist with no wildcard', () => {
    const out = parseAllowOriginPatterns([]);
    expect(out.allowAny).toBe(false);
    expect(out.origins.size).toBe(0);
  });

  it('rejects mixed-case host in the input (URL.origin normalizes, so the round-trip fails)', () => {
    // Documents the strict-by-intent rejection: operators must write
    // the canonical (lowercased) origin. Auto-normalizing would
    // silently accept ambiguous input — explicit failure is clearer.
    expect(() => parseAllowOriginPatterns(['http://Localhost:3000'])).toThrow(
      InvalidAllowOriginPatternError,
    );
  });

  it('accepts a clean canonical origin and stores it lowercased', () => {
    const out = parseAllowOriginPatterns(['http://localhost:3000']);
    expect(out.allowAny).toBe(false);
    expect(out.origins.has('http://localhost:3000')).toBe(true);
  });

  it('accepts a browser-extension opaque-origin scheme (chrome-extension://<id>)', () => {
    // `chrome-extension://` gets an opaque `null` origin from the URL spec, so
    // the canonical origin is rebuilt from scheme+host — this is what lets the
    // extension's origin open the daemon WS reverse channel (issue #5626).
    const out = parseAllowOriginPatterns([
      'chrome-extension://idkijaaipeeinemigojbjkmfmabokbdk',
    ]);
    expect(out.allowAny).toBe(false);
    expect(
      out.origins.has('chrome-extension://idkijaaipeeinemigojbjkmfmabokbdk'),
    ).toBe(true);
  });

  it('still rejects a trailing slash on an extension origin', () => {
    expect(() =>
      parseAllowOriginPatterns([
        'chrome-extension://idkijaaipeeinemigojbjkmfmabokbdk/',
      ]),
    ).toThrow(InvalidAllowOriginPatternError);
  });

  it('accepts the `*` literal and sets allowAny', () => {
    const out = parseAllowOriginPatterns(['*']);
    expect(out.allowAny).toBe(true);
    expect(out.origins.size).toBe(0);
  });

  it('accepts a mix of `*` and concrete origins', () => {
    const out = parseAllowOriginPatterns(['*', 'https://app.example.com']);
    expect(out.allowAny).toBe(true);
    expect(out.origins.has('https://app.example.com')).toBe(true);
  });

  it('rejects trailing slash — operators must write the canonical origin', () => {
    expect(() => parseAllowOriginPatterns(['http://localhost:3000/'])).toThrow(
      InvalidAllowOriginPatternError,
    );
  });

  it('rejects path components — origins do not carry paths', () => {
    expect(() =>
      parseAllowOriginPatterns(['https://app.example.com/foo']),
    ).toThrow(InvalidAllowOriginPatternError);
  });

  it('rejects userinfo — leaks credentials in capability metadata', () => {
    expect(() =>
      parseAllowOriginPatterns(['http://user:pass@example.com']),
    ).toThrow(InvalidAllowOriginPatternError);
  });

  it('rejects values that are not parseable URLs', () => {
    expect(() => parseAllowOriginPatterns(['not-a-url'])).toThrow(
      InvalidAllowOriginPatternError,
    );
  });

  it('rejects URLs with empty hostname (http://:3000)', () => {
    // Defensive lock against a future Node URL-parser change that
    // accepts the no-host form. Today it throws `Invalid URL`, which
    // the parser-error branch in `parseAllowOriginPatterns` catches.
    expect(() => parseAllowOriginPatterns(['http://:3000'])).toThrow(
      InvalidAllowOriginPatternError,
    );
  });

  it('throws on the first malformed entry, naming it for the operator', () => {
    try {
      parseAllowOriginPatterns(['http://localhost:3000', 'http://broken/']);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidAllowOriginPatternError);
      const e = err as InvalidAllowOriginPatternError;
      expect(e.pattern).toBe('http://broken/');
      expect(e.message).toContain('http://broken/');
    }
  });
});

describe('loopback port wildcard', () => {
  it('parses a loopback port wildcard separately from exact origins', () => {
    const out = parseAllowOriginPatterns(['http://127.0.0.1:*']);
    expect(out.allowAny).toBe(false);
    expect(out.origins.size).toBe(0);
    expect(out.loopbackPortWildcards).toEqual([
      { protocol: 'http:', hostname: '127.0.0.1' },
    ]);
  });

  it('accepts https and IPv6 loopback spellings', () => {
    const out = parseAllowOriginPatterns([
      'https://[::1]:*',
      'http://localhost:*',
    ]);
    expect(out.loopbackPortWildcards).toEqual([
      { protocol: 'https:', hostname: '[::1]' },
      { protocol: 'http:', hostname: 'localhost' },
    ]);
  });

  it('rejects a port wildcard on a non-loopback host', () => {
    expect(() =>
      parseAllowOriginPatterns(['https://app.example.com:*']),
    ).toThrow(/only supported for loopback hosts/);
  });

  it('rejects a port wildcard that also names a port', () => {
    expect(() => parseAllowOriginPatterns(['http://127.0.0.1:3000:*'])).toThrow(
      /do not name one/,
    );
  });

  it('rejects a non-http(s) port wildcard', () => {
    expect(() => parseAllowOriginPatterns(['ftp://127.0.0.1:*'])).toThrow(
      /only supported for http and https/,
    );
  });

  it('does not classify a loopback port wildcard as a remote origin', () => {
    expect(
      findNonLoopbackHttpOrigin(
        parseAllowOriginPatterns(['http://127.0.0.1:*']),
      ),
    ).toBeUndefined();
  });

  it('matches any port on the configured scheme and host only', () => {
    const middleware = allowOriginCors(
      parseAllowOriginPatterns(['http://127.0.0.1:*']),
    );
    for (const origin of [
      'http://127.0.0.1:54321',
      'http://127.0.0.1:1',
      'http://127.0.0.1:80',
    ]) {
      const res = invokeAllowOrigin(middleware, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'GET',
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
    }
    for (const origin of [
      'http://localhost:54321',
      'https://127.0.0.1:54321',
      'http://192.0.2.1:54321',
      'null',
    ]) {
      const res = invokeAllowOrigin(middleware, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'GET',
        },
      });
      expect(res.status).toBe(403);
    }
  });

  it('honors the wildcard through MutableOriginAllowlist', () => {
    const allowlist = new MutableOriginAllowlist(
      parseAllowOriginPatterns(['http://127.0.0.1:*']),
    );
    expect(allowlist.allows('http://127.0.0.1:54321')).toBe(true);
    expect(allowlist.allows('http://localhost:54321')).toBe(false);
  });

  it('matches the configured loopback host exactly, including IPv6', () => {
    const ipv6 = allowOriginCors(parseAllowOriginPatterns(['https://[::1]:*']));
    expect(
      invokeAllowOrigin(ipv6, {
        method: 'GET',
        headers: { origin: 'https://[::1]:54321' },
      }).nextCalled,
    ).toBe(true);
    expect(
      invokeAllowOrigin(ipv6, {
        method: 'GET',
        headers: { origin: 'http://[::1]:54321' },
      }).status,
    ).toBe(403);
    expect(
      invokeAllowOrigin(ipv6, {
        method: 'GET',
        headers: { origin: 'https://127.0.0.1:54321' },
      }).status,
    ).toBe(403);

    const localhost = allowOriginCors(
      parseAllowOriginPatterns(['http://localhost:*']),
    );
    expect(
      invokeAllowOrigin(localhost, {
        method: 'GET',
        headers: { origin: 'http://localhost:1234' },
      }).nextCalled,
    ).toBe(true);
    expect(
      invokeAllowOrigin(localhost, {
        method: 'GET',
        headers: { origin: 'http://127.0.0.1:1234' },
      }).status,
    ).toBe(403);
  });
});

describe('findNonLoopbackHttpOrigin', () => {
  it.each([
    'http://localhost:3000',
    'http://127.0.0.2:3000',
    'https://[::1]:3000',
    'chrome-extension://idkijaaipeeinemigojbjkmfmabokbdk',
  ])('does not classify %s as a remote browser origin', (origin) => {
    expect(
      findNonLoopbackHttpOrigin(parseAllowOriginPatterns([origin])),
    ).toBeUndefined();
  });

  it('returns the first non-loopback HTTP(S) origin', () => {
    expect(
      findNonLoopbackHttpOrigin(
        parseAllowOriginPatterns([
          'http://localhost:3000',
          'https://app.example.com',
          'http://192.0.2.1:4170',
        ]),
      ),
    ).toBe('https://app.example.com');
  });
});

describe('allowOriginCors (T2.4 #4514)', () => {
  const middleware = allowOriginCors(
    parseAllowOriginPatterns(['http://localhost:3000']),
  );
  const wildcardMiddleware = allowOriginCors(parseAllowOriginPatterns(['*']));

  it('passes through requests with no Origin header (CLI / SDK callers)', () => {
    const res = invokeAllowOrigin(middleware, {});
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
    expect(res.headers.size).toBe(0);
  });

  it('matches an allowlisted origin, sets CORS headers, and calls next()', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'GET',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'http://localhost:3000',
    );
    expect(res.headers.get('vary')).toBe('Origin');
    expect(res.headers.get('access-control-allow-methods')).toMatch(/GET/);
    expect(res.headers.get('access-control-allow-methods')).toMatch(/PUT/);
    expect(res.headers.get('access-control-allow-headers')).toMatch(
      /Authorization/,
    );
    expect(res.headers.get('access-control-allow-headers')).toMatch(
      /X-Qwen-Event-Epoch/,
    );
    expect(res.headers.get('access-control-allow-headers')).toMatch(
      /Cache-Control/,
    );
    expect(res.headers.get('access-control-allow-headers')).toMatch(
      /X-Qwen-Mux-Stream-Token/,
    );
    expect(res.headers.get('access-control-allow-headers')).toMatch(
      /If-None-Match/,
    );
    expect(res.headers.get('access-control-max-age')).toBe('86400');
    expect(res.headers.get('access-control-expose-headers')).toBe(
      'Retry-After, ETag, X-Qwen-Event-Epoch, X-Qwen-SSE-Stream-Id, X-Qwen-Mux-Stream-Token, X-Request-Id, X-Trace-Id',
    );
  });

  it.each([
    ['primary', false],
    ['local-control', false],
    ['remote-access', false],
    ['primary', true],
  ] as const)(
    'scopes the workspace import and move preflight header on %s with extra ACP headers %s',
    (kind, includeAcpHeaders) => {
      const primaryOrigin = 'http://localhost:3000';
      const remoteOrigin = 'https://remote-shell.example';
      const origin = kind === 'remote-access' ? remoteOrigin : primaryOrigin;
      const server = createServer();
      tagListener(server, {
        kind,
        allowedOrigins: new MutableOriginAllowlist(
          parseAllowOriginPatterns([remoteOrigin]),
        ),
      });
      const cors = allowOriginCors(parseAllowOriginPatterns([primaryOrigin]), {
        includeAcpHeaders,
      });
      const preflight = (path: string, requestOrigin = origin) =>
        invokeAllowOrigin(cors, {
          method: 'OPTIONS',
          path,
          headers: {
            origin: requestOrigin,
            'access-control-request-method': 'POST',
            'access-control-request-headers':
              'authorization, content-type, idempotency-key',
          },
          socket: { server },
        });
      for (const path of [
        '/workspaces/target/session-imports',
        '/workspaces/target/session-transfers',
        '/workspaces/registered%2Ftarget/session-transfers/',
      ]) {
        const allowed = preflight(path);
        expect(allowed.status).toBe(204);
        expect(allowed.headers.get('access-control-allow-origin')).toBe(origin);
        expect(allowed.headers.get('access-control-allow-headers')).toContain(
          'Idempotency-Key',
        );
      }
      for (const path of [
        '/workspaces/target/session-transfer-targets',
        '/workspaces/target/session-transfers/operation',
        '/daemon-link/session-transfers/target',
      ]) {
        expect(
          preflight(path).headers.get('access-control-allow-headers'),
        ).not.toContain('Idempotency-Key');
      }
      const denied = preflight(
        '/workspaces/target/session-transfers',
        kind === 'remote-access' ? primaryOrigin : remoteOrigin,
      );
      expect(denied.status).toBe(403);
      expect(denied.headers.has('access-control-allow-headers')).toBe(false);
    },
  );

  it('exposes the bundle filename and preserves ACP and unrelated route headers', () => {
    const cors = allowOriginCors(
      parseAllowOriginPatterns(['http://localhost:3000']),
      { includeAcpHeaders: true },
    );
    const headers = { origin: 'http://localhost:3000' };
    const bundle = invokeAllowOrigin(cors, {
      path: '/workspaces/source/session/123/bundle',
      headers,
    });
    expect(bundle.headers.get('access-control-expose-headers')).toContain(
      'Content-Disposition',
    );
    expect(bundle.headers.get('access-control-expose-headers')).toContain(
      'Acp-Connection-Id',
    );
    const other = invokeAllowOrigin(cors, {
      path: '/session/123/prompt',
      headers,
    });
    expect(other.headers.get('access-control-expose-headers')).not.toContain(
      'Content-Disposition',
    );
    expect(other.headers.get('access-control-allow-headers')).not.toContain(
      'Idempotency-Key',
    );
  });

  it('short-circuits OPTIONS preflight with 204 + CORS headers (no chain continuation)', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'POST',
      },
    });
    expect(res.nextCalled).toBe(false);
    expect(res.ended).toBe(true);
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'http://localhost:3000',
    );
  });

  it('lets plain OPTIONS requests continue after setting CORS headers', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.nextCalled).toBe(true);
    expect(res.ended).toBe(false);
    expect(res.status).toBeUndefined();
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'http://localhost:3000',
    );
  });

  it('matches case-insensitively on scheme/host (RFC 6454 §4)', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'GET',
      headers: { origin: 'HTTP://LOCALHOST:3000' },
    });
    expect(res.nextCalled).toBe(true);
    // Echo the request's origin verbatim — browser caches use it as a
    // key paired with `Vary: Origin`, so we must echo the exact value
    // the client sent, not a normalized form.
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'HTTP://LOCALHOST:3000',
    );
  });

  it('lets a simple GET from an unmatched origin read the 403 and denial code', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'GET',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'https://evil.example.com',
    );
    expect(res.headers.get('vary')).toBe('Origin');
    expect(res.body).toEqual({
      error: 'Request denied by CORS policy',
      code: 'cors_origin_denied',
    });
  });

  it('`*` admits any origin and echoes the request value', () => {
    const res = invokeAllowOrigin(wildcardMiddleware, {
      method: 'GET',
      headers: { origin: 'https://anywhere.example.com' },
    });
    expect(res.nextCalled).toBe(true);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'https://anywhere.example.com',
    );
  });

  it('`Origin: null` (sandboxed iframes, file:// docs) is rejected even under `*`', () => {
    // Defense against a sandboxed-iframe attack: a malicious page can
    // spawn an `<iframe sandbox>` that gets `Origin: null`; echoing
    // `Access-Control-Allow-Origin: null` under `*` would let the
    // iframe's fetch read responses without any cross-origin defense
    // from the operator's allowlist. Explicit drop, not next().
    const res = invokeAllowOrigin(wildcardMiddleware, {
      method: 'GET',
      headers: { origin: 'null' },
    });
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Request denied by CORS policy' });
    expect(res.headers.has('access-control-allow-origin')).toBe(false);
  });

  it('reject path sets `Vary: Origin` so intermediary caches do not serve a stale 403 to a different origin', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'GET',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('vary')).toBe('Origin');
  });

  it('reports rejected origins only from the remote-access listener, never for null or other listeners', () => {
    const rejected: string[] = [];
    const onRejectedOrigin = (origin: string) => rejected.push(origin);
    const remoteMatcher = new MutableOriginAllowlist(
      parseAllowOriginPatterns(['http://localhost:3000']),
    );
    const remoteServer = createServer();
    tagListener(remoteServer, {
      kind: 'remote-access',
      allowedOrigins: remoteMatcher,
      onRejectedOrigin,
    });
    const remoteMiddleware = allowOriginCors(remoteMatcher);

    const denied = invokeAllowOrigin(remoteMiddleware, {
      headers: { origin: 'https://evil.example.com' },
      socket: { server: remoteServer },
    });
    expect(denied.status).toBe(403);
    expect(rejected).toEqual(['https://evil.example.com']);

    rejected.length = 0;
    const allowed = invokeAllowOrigin(remoteMiddleware, {
      headers: { origin: 'http://localhost:3000' },
      socket: { server: remoteServer },
    });
    expect(allowed.nextCalled).toBe(true);
    expect(rejected).toEqual([]);

    const nullOrigin = invokeAllowOrigin(remoteMiddleware, {
      headers: { origin: 'null' },
      socket: { server: remoteServer },
    });
    expect(nullOrigin.status).toBe(403);
    expect(rejected).toEqual([]);

    for (const kind of ['primary', 'local-control'] as const) {
      const server = createServer();
      tagListener(server, { kind, onRejectedOrigin });
      const res = invokeAllowOrigin(middleware, {
        headers: { origin: 'https://evil.example.com' },
        socket: { server },
      });
      expect(res.status).toBe(403);
      expect(rejected).toEqual([]);
    }
  });
});

describe('bearerAuth auth-rejection counting', () => {
  it('records an auth rejection for the empty bearer credential branch', () => {
    const credentials = new CredentialStore('daemon-token');
    const recordRejection = vi.spyOn(credentials, 'recordAuthRejection');
    let status: number | undefined;
    const response = {} as Response;
    response.status = ((code: number): Response => {
      status = code;
      return response;
    }) as Response['status'];
    response.json = (() => response) as Response['json'];

    bearerAuth(credentials)(
      {
        method: 'GET',
        path: '/protected',
        headers: { authorization: 'Bearer ' },
      } as unknown as Request,
      response,
      () => {
        throw new Error('rejected request must not reach next()');
      },
    );

    expect(status).toBe(401);
    expect(recordRejection).toHaveBeenCalledTimes(1);
  });
});
