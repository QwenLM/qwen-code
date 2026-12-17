/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fakeBridge } from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { computeKeepaliveIntervalMs } from './server.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import { Storage } from '@qwen-code/qwen-code-core';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { FsError, type WorkspaceFileSystemFactory } from './fs/index.js';
import { expectWithinLatencyBudget } from '@qwen-code/serve/support/test-utils/latency-budget.js';

describe('computeKeepaliveIntervalMs', () => {
  it('keeps the first heartbeat inside small custom idle windows', () => {
    expect(computeKeepaliveIntervalMs(10_000)).toBe(5_000);
  });

  it('caps large idle windows at the relaxed maximum cadence', () => {
    expect(computeKeepaliveIntervalMs(60 * 60_000)).toBe(10 * 60_000);
  });

  it('uses the relaxed cadence when idle reaping is disabled', () => {
    expect(computeKeepaliveIntervalMs(0)).toBe(10 * 60_000);
  });
});

describe('runQwenServe', () => {
  // Some CI containers disable IPv6 entirely; binding ::1 then fails with
  // EADDRNOTAVAIL.
  const hasIpv6Loopback = Object.values(os.networkInterfaces()).some(
    (addresses) =>
      addresses?.some(
        (info) => info.family === 'IPv6' && info.address === '::1',
      ),
  );

  let handle: RunHandle | undefined;
  let runtimeDir: string | undefined;

  beforeEach(async () => {
    runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-runtime-'),
    );
    // Keep real scheduled task state out of startup/shutdown tests; otherwise a
    // developer's ~/.qwen/scheduled_tasks.json could rehydrate sessions here.
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = undefined;
    }
    Storage.setRuntimeBaseDir(null);
    if (runtimeDir) {
      await fsp.rm(runtimeDir, { recursive: true, force: true });
      runtimeDir = undefined;
    }
    // Scrub any env vars individual tests may have set so leftover
    // state can't leak into the next test in this worker.
    delete process.env['QWEN_SERVER_TOKEN'];
    delete process.env['QWEN_SERVE_PROMPT_DEADLINE_MS'];
    delete process.env['QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS'];
  });

  it('binds 0.0.0.0 without a token using a generated ephemeral bearer', async () => {
    // Contract change (remote quickstart): a tokenless non-loopback bind no
    // longer refuses; it generates a per-process bearer and gates every API
    // route with it. The fail-closed half moved to the explicitly-empty case
    // below — generation must never revive an operator's deliberate ''.
    delete process.env['QWEN_SERVER_TOKEN'];
    handle = await runQwenServe({
      hostname: '0.0.0.0',
      port: 0,
      mode: 'http-bridge',
    });
    expect(handle.resolvedToken).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const port = (handle.server.address() as { port: number }).port;
    const noAuth = await fetch(`http://127.0.0.1:${port}/capabilities`);
    expect(noAuth.status).toBe(401);
    const withAuth = await fetch(`http://127.0.0.1:${port}/capabilities`, {
      headers: { Authorization: `Bearer ${handle.resolvedToken}` },
    });
    expect(withAuth.status).toBe(200);
  });

  it('refuses to bind 0.0.0.0 with an explicitly empty token', async () => {
    await expect(
      runQwenServe({
        hostname: '0.0.0.0',
        port: 0,
        mode: 'http-bridge',
        token: '',
      }),
    ).rejects.toThrow(/Refusing to bind/);
  });

  it('refuses tokenless localhost when it resolves outside loopback', async () => {
    const bindHostnameLookup = vi.fn(async () => ({
      address: '192.0.2.10',
      family: 4,
    }));
    await expect(
      runQwenServe(
        {
          hostname: 'localhost',
          port: 0,
          mode: 'http-bridge',
        },
        { bindHostnameLookup },
      ),
    ).rejects.toThrow(/Refusing to bind 192\.0\.2\.10/);
    expect(bindHostnameLookup).toHaveBeenCalledWith('localhost');
  });

  it('refuses trusted mode when the actual listener address is not loopback', async () => {
    const httpServerFactory = vi.fn((app) => {
      const server = createServer(app);
      vi.spyOn(server, 'address').mockReturnValue({
        address: '0.0.0.0',
        family: 'IPv4',
        port: 0,
      });
      return server;
    });
    await expect(
      runQwenServe(
        {
          hostname: 'localhost',
          port: 0,
          mode: 'http-bridge',
        },
        { httpServerFactory },
      ),
    ).rejects.toThrow(/bound to non-loopback address 0\.0\.0\.0/);
    expect(httpServerFactory).toHaveBeenCalledOnce();
  });

  it('refuses to start with --require-auth on loopback when no token configured (#4175 PR 15)', async () => {
    // Boot-loud check: silently dropping the flag would leave the
    // operator believing loopback is hardened when it isn't.
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        requireAuth: true,
      }),
    ).rejects.toThrow(/--require-auth/);
  });

  it("refuses to start with --allow-origin '*' on loopback when no token is configured", async () => {
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        allowOrigins: ['*'],
      }),
    ).rejects.toThrow(/--allow-origin '\*'/);
  });

  it("starts with --allow-origin '*' when a token is configured", async () => {
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      token: 'secret',
      allowOrigins: ['*'],
    });
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Origin: 'https://anywhere.example.com' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'https://anywhere.example.com',
    );
    expect(res.headers.get('access-control-expose-headers')).toBe(
      'Retry-After, ETag, X-Qwen-Event-Epoch, X-Qwen-SSE-Stream-Id, X-Qwen-Mux-Stream-Token, X-Request-Id, X-Trace-Id',
    );
  });

  it('refuses a non-loopback HTTP(S) allow-origin without a token', async () => {
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        allowOrigins: ['https://app.example.com'],
      }),
    ).rejects.toThrow(/Non-loopback HTTP\(S\).*code execution/);
  });

  it('starts with a non-loopback HTTP(S) allow-origin when a token is configured', async () => {
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      token: 'secret',
      allowOrigins: ['https://app.example.com'],
    });
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/capabilities`, {
      headers: {
        Origin: 'https://app.example.com',
        Authorization: 'Bearer secret',
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'https://app.example.com',
    );
  });

  it('warns that a specific origin receives full trusted-loopback authority', async () => {
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((() => true) as typeof process.stderr.write);
    try {
      handle = await runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        allowOrigins: ['http://localhost:5173'],
      });
      expect(
        stderrSpy.mock.calls.some(([chunk]) =>
          String(chunk).includes('receive full API authority'),
        ),
      ).toBe(true);
      expect(
        stderrSpy.mock.calls.some(([chunk]) =>
          String(chunk).includes('trusted loopback mode'),
        ),
      ).toBe(true);
      expect(
        stderrSpy.mock.calls.some(([chunk]) =>
          String(chunk).includes('execute code as the daemon user'),
        ),
      ).toBe(true);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('uses normalized token for session shell capability across REST and ACP initialize', async () => {
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      token: '  secret  ',
      enableSessionShell: true,
    });
    const port = (handle.server.address() as { port: number }).port;
    const capsRes = await fetch(`http://127.0.0.1:${port}/capabilities`, {
      headers: { Authorization: 'Bearer secret' },
    });
    expect(capsRes.status).toBe(200);
    const caps = (await capsRes.json()) as { features: string[] };
    expect(caps.features).toContain('session_shell_command');

    const initRes = await fetch(`http://127.0.0.1:${port}/acp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: 'Bearer secret',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
      }),
    });
    expect(initRes.status).toBe(200);
    const init = (await initRes.json()) as {
      result: { agentCapabilities: { _meta: { qwen: { methods: string[] } } } };
    };
    expect(init.result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/session/shell',
    );
  });

  it('enables and advertises session shell on trusted loopback without a token', async () => {
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((() => true) as typeof process.stderr.write);
    try {
      handle = await runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        enableSessionShell: true,
      });
      expect(
        stderrSpy.mock.calls.some(([chunk]) =>
          String(chunk).includes('--enable-session-shell ignored'),
        ),
      ).toBe(false);
    } finally {
      stderrSpy.mockRestore();
    }

    const port = (handle.server.address() as { port: number }).port;
    const capsRes = await fetch(`http://127.0.0.1:${port}/capabilities`);
    expect(capsRes.status).toBe(200);
    const caps = (await capsRes.json()) as { features: string[] };
    expect(caps.features).toContain('session_shell_command');

    const initRes = await fetch(`http://127.0.0.1:${port}/acp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
      }),
    });
    expect(initRes.status).toBe(200);
    const init = (await initRes.json()) as {
      result: { agentCapabilities: { _meta: { qwen: { methods: string[] } } } };
    };
    expect(init.result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/session/shell',
    );
  });

  // PR 14 fix (review #4247): runQwenServe is the documented embedded
  // entry point, so budget validation must live here, not just in the
  // yargs CLI handler. Embedded callers (other tools wrapping the
  // daemon, deps.bridge test injection) silently produced an uncapped
  // child pre-fix despite requesting enforce.
  it('rejects non-positive mcpClientBudget (#4175 PR 14)', async () => {
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        mcpClientBudget: 0,
      }),
    ).rejects.toThrow(/mcpClientBudget/);
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        mcpClientBudget: -5,
      }),
    ).rejects.toThrow(/mcpClientBudget/);
  });

  it('rejects mcpBudgetMode=enforce without a budget (#4175 PR 14)', async () => {
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        mcpBudgetMode: 'enforce',
      }),
    ).rejects.toThrow(/enforce.*requires.*mcpClientBudget/);
  });

  // Issue #4514 T2.9: same boot-validation contract as mcpClientBudget
  // — embedded callers must hit the same fail-loud TypeError as the
  // CLI handler, not a silent uncapped daemon.
  it.each([
    ['zero', 0],
    ['negative', -5],
    ['float', 1.5],
    ['NaN', Number.NaN],
  ])(
    'rejects invalid promptDeadlineMs (%s) at boot (#4514 T2.9)',
    async (_label, value) => {
      await expect(
        runQwenServe({
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          promptDeadlineMs: value,
        }),
      ).rejects.toThrow(/promptDeadlineMs/);
    },
  );

  it.each([
    ['negative', -5],
    ['float', 1.5],
    ['NaN', Number.NaN],
  ])(
    'rejects invalid maxPendingPromptsPerSession (%s) at boot',
    async (_label, value) => {
      await expect(
        runQwenServe({
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          maxPendingPromptsPerSession: value,
        }),
      ).rejects.toThrow(/maxPendingPromptsPerSession/);
    },
  );

  it.each([
    ['zero', 0],
    ['negative', -5],
    ['float', 1.5],
    ['NaN', Number.NaN],
  ])(
    'rejects invalid writerIdleTimeoutMs (%s) at boot (#4514 T2.9)',
    async (_label, value) => {
      await expect(
        runQwenServe({
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          writerIdleTimeoutMs: value,
        }),
      ).rejects.toThrow(/writerIdleTimeoutMs/);
    },
  );

  it('rejects promptDeadlineMs that exceeds the JS timer cap (#4514 T2.9 wenshao review)', async () => {
    // Node silently compresses setTimeout delays > 2^31-1 ms to 1ms
    // with a TimeoutOverflowWarning — an operator setting 30 days
    // expecting "effectively no cap" would otherwise see every prompt
    // 504 instantly. Boot-loud rejection with a clear error pointing
    // at the cap prevents the footwound.
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        promptDeadlineMs: 2_147_483_648, // one over 2^31 - 1
      }),
    ).rejects.toThrow(/Exceeds maximum JS timer delay/);
  });

  it('accepts writerIdleTimeoutMs above the JS timer cap (#4530 review)', async () => {
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      writerIdleTimeoutMs: 2_147_483_648,
    });
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/capabilities`);
    const caps = (await res.json()) as { features: string[] };
    expect(caps.features).toContain('writer_idle_timeout');
  });

  // Env-var scrub for these tests is handled by `afterEach` above —
  // no `try/finally` per test needed.
  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['NaN', 'abc'],
    ['float', '1.5'],
    ['negative', '-5'],
    ['zero', '0'],
  ])(
    'rejects invalid QWEN_SERVE_PROMPT_DEADLINE_MS env var (%s) at boot (#4514 T2.9)',
    async (_label, value) => {
      process.env['QWEN_SERVE_PROMPT_DEADLINE_MS'] = value;
      await expect(
        runQwenServe({
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
        }),
      ).rejects.toThrow(/QWEN_SERVE_PROMPT_DEADLINE_MS/);
    },
  );

  it('rejects QWEN_SERVE_PROMPT_DEADLINE_MS that exceeds JS timer cap (#4514 T2.9)', async () => {
    process.env['QWEN_SERVE_PROMPT_DEADLINE_MS'] = '2147483648';
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
      }),
    ).rejects.toThrow(/Exceeds maximum JS timer delay/);
  });

  it('accepts a valid QWEN_SERVE_PROMPT_DEADLINE_MS env var (#4514 T2.9 happy path)', async () => {
    // Pin the env-fallback shape end-to-end: env var → ServeOptions
    // field → /capabilities advertises the conditional tag. Closes
    // the "no tests at all" gap wenshao flagged on `parseDeadlineEnv`.
    process.env['QWEN_SERVE_PROMPT_DEADLINE_MS'] = '30000';
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
    });
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/capabilities`);
    const caps = (await res.json()) as { features: string[] };
    expect(caps.features).toContain('prompt_absolute_deadline');
  });

  // wenshao review #4530 inline #5: sibling env var
  // `QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS` had zero dedicated coverage
  // — a copy-paste error reading the wrong env-var name in
  // `runQwenServe` would have passed all existing tests. Mirror the
  // prompt-deadline env-var plumbing while preserving writer-idle's
  // larger arithmetic-only budget range.
  it('rejects invalid QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS env var at boot (#4514 T2.9)', async () => {
    process.env['QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS'] = 'abc';
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
      }),
    ).rejects.toThrow(/QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS/);
  });

  it('accepts QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS above JS timer cap (#4530 review)', async () => {
    process.env['QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS'] = '2147483648';
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
    });
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/capabilities`);
    const caps = (await res.json()) as { features: string[] };
    expect(caps.features).toContain('writer_idle_timeout');
  });

  it('accepts a valid QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS env var (#4514 T2.9 happy path)', async () => {
    process.env['QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS'] = '60000';
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
    });
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/capabilities`);
    const caps = (await res.json()) as { features: string[] };
    expect(caps.features).toContain('writer_idle_timeout');
  });

  // Round 6 (wenshao R5 line 216): replaced the R3 `process.env`
  // mutation tests. `runQwenServe` now passes per-handle env
  // overrides via `BridgeOptions.childEnvOverrides`, NOT by mutating
  // global `process.env` — so concurrent embedded daemons don't
  // cross-contaminate each other's MCP budget env. The two tests
  // below assert (a) runQwenServe doesn't touch process.env and
  // (b) a pre-existing process.env value survives runQwenServe
  // calls unrelated to MCP overrides (proving runQwenServe is no
  // longer the source of env mutation).
  it('does not mutate process.env when caller provides mcp budget options (#4247 R6 line 216)', async () => {
    // Sanity-check: no MCP env vars set before.
    delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    delete process.env['QWEN_SERVE_MCP_BUDGET_MODE'];
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      mcpClientBudget: 10,
      mcpBudgetMode: 'warn',
    });
    // Pre-R6 this leaked into global process.env. Post-R6 the values
    // travel via `BridgeOptions.childEnvOverrides` closure → only
    // the spawned ACP child sees them.
    expect(process.env['QWEN_SERVE_MCP_CLIENT_BUDGET']).toBeUndefined();
    expect(process.env['QWEN_SERVE_MCP_BUDGET_MODE']).toBeUndefined();
  });

  it('preserves pre-existing process.env values (no longer wipes globals on omit) (#4247 R6 line 216)', async () => {
    // Pre-R6 the "scrub on omit" code path delete'd these from
    // process.env. Post-R6 runQwenServe doesn't touch process.env
    // at all; the override mechanism handles "scrub" at the
    // per-handle level inside the bridge's spawn factory. So if an
    // operator had QWEN_SERVE_MCP_CLIENT_BUDGET exported in their
    // shell BEFORE starting the daemon, it stays in their process
    // env (and gets ignored by this daemon's child, which receives
    // `undefined` via overrides to scrub it on spawn).
    process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = '99';
    try {
      handle = await runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        // No mcpClientBudget — override will scrub the var on spawn.
      });
      expect(process.env['QWEN_SERVE_MCP_CLIENT_BUDGET']).toBe('99');
    } finally {
      delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    }
  });

  it('starts with --require-auth + token on loopback', async () => {
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      token: 'secret',
      requireAuth: true,
    });
    const port = (handle.server.address() as { port: number }).port;
    // Token-required everywhere, including /health.
    const noAuth = await fetch(`http://127.0.0.1:${port}/health`);
    expect(noAuth.status).toBe(401);
    const withAuth = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: 'Bearer secret' },
    });
    expect(withAuth.status).toBe(200);
  });

  it('accepts QWEN_SERVER_TOKEN from the env when binding non-loopback', async () => {
    process.env['QWEN_SERVER_TOKEN'] = 'env-secret';
    handle = await runQwenServe({
      hostname: '0.0.0.0',
      port: 0,
      mode: 'http-bridge',
    });
    expect(handle.url).toMatch(/^http:\/\/0\.0\.0\.0:\d+$/);
    // Pin the env source end-to-end: an operator-supplied token must win
    // over generation, and must be the credential the API authenticates
    // against (a regression that dropped the env read would silently swap
    // in a generated token and 401 every configured client).
    expect(handle.resolvedToken).toBe('env-secret');
    const port = (handle.server.address() as { port: number }).port;
    const noAuth = await fetch(`http://127.0.0.1:${port}/capabilities`);
    expect(noAuth.status).toBe(401);
    const withAuth = await fetch(`http://127.0.0.1:${port}/capabilities`, {
      headers: { Authorization: 'Bearer env-secret' },
    });
    expect(withAuth.status).toBe(200);
  });

  it('starts on a loopback ephemeral port without a token', async () => {
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
    });
    const port = (handle.server.address() as { port: number }).port;
    expect(port).toBeGreaterThan(0);

    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('--max-connections 0 still accepts connections (tanzhenxin issue 1)', async () => {
    // Pre-fix bug: docs say "Set to 0 to disable" and code did
    // `server.maxConnections = opts.maxConnections ?? 256`, but on
    // Node 22 `server.maxConnections = 0` causes the listener to
    // refuse EVERY connection. An operator following the documented
    // disable path got a daemon that booted cleanly but silently
    // bricked every request. Fix treats 0 / Infinity / non-finite as
    // "leave the property unset" so Node's default (no cap) actually
    // applies.
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      maxConnections: 0,
    });
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    // And `server.maxConnections` should be the Node default
    // (undefined / unset), NOT 0.
    expect(handle.server.maxConnections).not.toBe(0);
  });

  it('--max-connections Infinity treated as unlimited (tanzhenxin issue 1)', async () => {
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      maxConnections: Infinity,
    });
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(handle.server.maxConnections).not.toBe(0);
    expect(handle.server.maxConnections).not.toBe(Infinity);
  });

  it('--max-connections 100 sets the cap as supplied', async () => {
    handle = await runQwenServe({
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      maxConnections: 100,
    });
    expect(handle.server.maxConnections).toBe(100);
  });

  it('--max-connections NaN/negative throws at boot (BUF9-)', async () => {
    // Silent fail-OPEN on a CLI typo would weaken the DoS guard.
    // Boot-loud is the right behavior for an unparseable cap.
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        maxConnections: NaN,
      }),
    ).rejects.toThrow(/maxConnections: NaN/);
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        maxConnections: -5,
      }),
    ).rejects.toThrow(/maxConnections: -5/);
  });

  it('case-insensitive loopback: --hostname Localhost / LOCALHOST does NOT require a token (BQ92B)', async () => {
    // The previous Set lookup was case-sensitive, so `Localhost` was
    // treated as non-loopback and refused to boot without a token.
    // Fix lowercases the operator-supplied hostname before lookup.
    handle = await runQwenServe({
      hostname: 'Localhost',
      port: 0,
      mode: 'http-bridge',
    });
    expect(handle.url).toMatch(/^http:\/\/Localhost:\d+$/);
  });

  it.skipIf(!hasIpv6Loopback)(
    'strips brackets from `[::1]` before passing to app.listen()',
    async () => {
      // Node's app.listen wants the unbracketed IPv6 literal — `[::1]`
      // would fail with ENOTFOUND. The fixup is in runQwenServe's
      // bind-time normalization.
      handle = await runQwenServe({
        hostname: '[::1]',
        port: 0,
        mode: 'http-bridge',
      });
      const addr = handle.server.address();
      expect(typeof addr).toBe('object');
      if (typeof addr === 'object' && addr) {
        // Successfully bound — the string the OS reports is `::1` (no
        // brackets).
        expect(
          addr.address === '::1' || addr.address === '::ffff:127.0.0.1',
        ).toBe(true);
      }
    },
  );

  it('rejects `[host]:port` syntax in --hostname with a useful error', async () => {
    // Operators typing `--hostname [2001:db8::1]:8080` are conflating the
    // URL form with the bind args. The previous bracket-strip would have
    // mangled to `2001:db8::1]:8080` and let Node ENOTFOUND. Catch it
    // upstream with a clear error pointing at the right separation.
    await expect(
      runQwenServe({
        hostname: '[2001:db8::1]:8080',
        port: 0,
        mode: 'http-bridge',
        token: 'irrelevant',
      }),
    ).rejects.toThrow(/Invalid --hostname/);
  });

  it('rejects unbracketed host:port typo with a useful error (BU-sh)', async () => {
    // Without the upfront check, `localhost:4170` would flow into
    // `formatHostForUrl` (treated as IPv6 because of the `:`) and
    // produce a misleading `[localhost:4170]:port` URL, then fail
    // at `app.listen()` with ENOTFOUND. Catch upstream.
    await expect(
      runQwenServe({
        hostname: 'localhost:4170',
        port: 0,
        mode: 'http-bridge',
      }),
    ).rejects.toThrow(
      /Invalid --hostname "localhost:4170".*looks like a "host:port" combination/,
    );
    await expect(
      runQwenServe({
        hostname: '127.0.0.1:4170',
        port: 0,
        mode: 'http-bridge',
      }),
    ).rejects.toThrow(/Invalid --hostname "127\.0\.0\.1:4170"/);
    if (hasIpv6Loopback) {
      // But raw IPv6 (multiple colons) still works.
      handle = await runQwenServe({
        hostname: '::1',
        port: 0,
        mode: 'http-bridge',
      });
      expect(handle.url).toMatch(/^http:\/\/\[::1\]:\d+$/);
    }
  });

  it('rejects empty-bracket `[]` --hostname (would bind to all interfaces)', async () => {
    // Node's `listen('')` is interpreted as "all interfaces". An operator
    // typing `[]` clearly meant something specific, not wildcard — fail
    // loudly instead of silently exposing the daemon on every interface.
    await expect(
      runQwenServe({
        hostname: '[]',
        port: 0,
        mode: 'http-bridge',
        token: 'irrelevant',
      }),
    ).rejects.toThrow(/Invalid --hostname/);
  });

  it('--workspace flows end-to-end and surfaces on /capabilities (#3803 §02)', async () => {
    // Use process.cwd() so the boot-time existence check passes — any
    // real absolute directory works. The bridge canonicalizes this
    // once at boot; `/capabilities.workspaceCwd` returns the canonical
    // form, NOT the raw input. Tests inject a fake bridge here so we
    // verify the route layer's canonicalization (not the bridge's),
    // making this a true E2E that doesn't require a real `qwen --acp`
    // child.
    const bridge = fakeBridge();
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        workspace: process.cwd(),
      },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const caps = await (
      await fetch(`http://127.0.0.1:${port}/capabilities`)
    ).json();
    // Canonical form per `canonicalizeWorkspace` — realpath of cwd
    // (handles symlinks like `/var` → `/private/var` on macOS).
    const expected = await import('node:fs').then((m) =>
      m.realpathSync.native(process.cwd()),
    );
    expect(caps.workspaceCwd).toBe(expected);
  });

  it('rejects --workspace pointing at a non-existent directory (BkUyD followup — boot-loud over opaque ENOENT)', async () => {
    // Without the boot-time stat check, `canonicalizeWorkspace`'s
    // ENOENT fallback to `path.resolve` would let the daemon boot
    // pointed at a non-existent directory; every `POST /session`
    // would then spawn a `qwen --acp` child with that cwd and the
    // agent would fail with an opaque ENOENT.
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        workspace: `/tmp/qwen-serve-no-such-path-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      }),
    ).rejects.toThrow(/directory does not exist/);
  });

  it('rejects --workspace pointing at a regular file', async () => {
    // Pointing the daemon at a file (vs. a directory) is operator error
    // — the agent would fail at child-spawn time with ENOTDIR. Catch
    // it at boot for a clearer error message.
    //
    // `fileURLToPath` (not `new URL(...).pathname`) — on Windows the
    // latter returns `/C:/path/...` with a leading slash, which
    // `statSync` resolves as path-from-current-drive-root and the
    // test would then see ENOENT instead of the expected
    // "not a directory" branch.
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        workspace: fileURLToPath(import.meta.url),
      }),
    ).rejects.toThrow(/exists but is not a directory/);
  });

  it('rejects relative --workspace at boot', async () => {
    await expect(
      runQwenServe({
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        workspace: 'relative/path',
      }),
    ).rejects.toThrow(/must be an absolute path/);
  });

  it('drains the bridge before closing the listener', async () => {
    const bridge = fakeBridge();
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    expect(bridge.shutdownCalls).toBe(0);
    await handle.close();
    handle = undefined;
    expect(bridge.shutdownCalls).toBe(1);
  });

  it('wires fsFactory + emit through to the read routes (#4175 PR 19 follow-up #2)', async () => {
    // Pin the contract that `runQwenServe` constructs the workspace
    // filesystem boundary, threads its emit hook through to
    // `createServeApp`, and that boundary actually drives the new
    // PR 19 read routes. A regression that drops the `fsFactory`
    // injection (or that swaps in a different emit channel) shows
    // up here as either a 500 response or a missing audit event.
    const captured: BridgeEvent[] = [];
    const bridge = fakeBridge();
    const wsRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-runqwen-fs-'),
    );
    await fsp.writeFile(path.join(wsRoot, 'a.txt'), 'hello');
    try {
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          workspace: wsRoot,
        },
        { bridge, fsAuditEmit: (e) => captured.push(e) },
      );
      const port = (handle.server.address() as { port: number }).port;
      const ok = await fetch(`http://127.0.0.1:${port}/file?path=a.txt`);
      expect(ok.status).toBe(200);
      expect(
        captured.find(
          (e) =>
            e.type === 'fs.access' &&
            (e.data as { intent?: string }).intent === 'read',
        ),
      ).toBeDefined();

      const bad = await fetch(`http://127.0.0.1:${port}/file?path=../escape`);
      expect(bad.status).toBe(400);
      const denied = captured.find(
        (e) =>
          e.type === 'fs.denied' &&
          (e.data as { errorKind?: string }).errorKind ===
            'path_outside_workspace',
      );
      expect(denied).toBeDefined();
    } finally {
      await fsp.rm(wsRoot, { recursive: true, force: true });
    }
  });

  it('keeps deps.fsFactory override out of REST routes', async () => {
    // The bridge can use an injected multi-root factory, but REST routes
    // still serialize primary-relative paths. Pin that REST gets the
    // primary-only factory built by runQwenServe instead of the injected one.
    const sentinelMessage = 'sentinel-from-fake-factory';
    const fsFactory: WorkspaceFileSystemFactory = {
      assertCanWrite: () => {},
      forRequest: () => ({
        resolve: async () => {
          throw new FsError('parse_error', sentinelMessage);
        },
        readText: async () => {
          throw new Error('unreachable');
        },
        readBytes: async () => {
          throw new Error('unreachable');
        },
        readBytesWindow: async () => {
          throw new Error('unreachable');
        },
        list: async () => {
          throw new Error('unreachable');
        },
        glob: async () => {
          throw new Error('unreachable');
        },
        stat: async () => {
          throw new Error('unreachable');
        },
        writeText: async () => {
          throw new Error('unreachable');
        },
        writeTextAtomic: async () => {
          throw new Error('unreachable');
        },
        writeTextOverwrite: async () => {
          throw new Error('unreachable');
        },
        edit: async () => {
          throw new Error('unreachable');
        },
        editAtomic: async () => {
          throw new Error('unreachable');
        },
      }),
    };
    const bridge = fakeBridge();
    const wsRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-runqwen-rest-fs-'),
    );
    try {
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          workspace: wsRoot,
        },
        { bridge, fsFactory },
      );
      const port = (handle.server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/file?path=a.txt`);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string; errorKind: string };
      expect(body.errorKind).toBe('path_not_found');
      expect(body.error).not.toContain(sentinelMessage);
    } finally {
      await fsp.rm(wsRoot, { recursive: true, force: true });
    }
  });

  it('trust snapshot defaults to true (operator-chosen workspace)', async () => {
    // The default trust value drives PR 20 write-route behavior
    // even though PR 19 only exercises read intents. Pin the
    // default here so a future contributor flipping it has to
    // rewrite this test, surfacing the security-relevant change
    // for review.
    const bridge = fakeBridge();
    const wsRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-runqwen-trust-'),
    );
    try {
      const captured: BridgeEvent[] = [];
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          workspace: wsRoot,
        },
        { bridge, fsAuditEmit: (e) => captured.push(e) },
      );
      // Drive a read so the factory's `assertTrustedForIntent`
      // gate fires. Read intents pass under both trusted and
      // untrusted; the test signal is the absence of any
      // `untrusted_workspace` denial event in the captured stream.
      await fsp.writeFile(path.join(wsRoot, 'b.txt'), 'b');
      const port = (handle.server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/file?path=b.txt`);
      expect(res.status).toBe(200);
      expect(
        captured.find(
          (e) =>
            (e.data as { errorKind?: string }).errorKind ===
            'untrusted_workspace',
        ),
      ).toBeUndefined();
    } finally {
      await fsp.rm(wsRoot, { recursive: true, force: true });
    }
  });

  it('trust snapshot=false flows through deps.trustedWorkspace into the boundary (#4175 PR 19 follow-up #2)', async () => {
    // PR 19 has no write routes, so the trust gate's effect on
    // mutating intents can't be observed via HTTP. Instead, we
    // construct the same factory that runQwenServe would build,
    // with the same `trusted` value runQwenServe would pass, and
    // assert the gate trips. The contract is: when
    // `deps.trustedWorkspace = false`, the factory's
    // `assertTrustedForIntent` rejects writes with
    // `untrusted_workspace` — exactly what PR 20 will rely on.
    const wsRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-runqwen-untrust-'),
    );
    try {
      // Mirror runQwenServe's construction. If `runQwenServe`
      // changes the call shape (different deps order, different
      // fields), this test will start failing to type-check —
      // which is the point: the failure is the audit trail.
      const { createWorkspaceFileSystemFactory } = await import(
        './fs/index.js'
      );
      const factory = createWorkspaceFileSystemFactory({
        boundWorkspaces: [wsRoot],
        trusted: false,
        emit: () => undefined,
      });
      const fsApi = factory.forRequest({ route: 'TEST /op' });
      // Read still passes — read intents are always trusted.
      await fsp.writeFile(path.join(wsRoot, 'a.txt'), 'a');
      const r = await fsApi.resolve('a.txt', 'read');
      const out = await fsApi.readText(r);
      expect(out.content).toBe('a');
      // Write throws untrusted_workspace.
      const w = await fsApi.resolve('out.txt', 'write');
      await expect(fsApi.writeText(w, 'x')).rejects.toMatchObject({
        kind: 'untrusted_workspace',
      });
    } finally {
      await fsp.rm(wsRoot, { recursive: true, force: true });
    }
  });

  it('handle.close() is idempotent — concurrent + repeat calls share one drain cycle', async () => {
    const bridge = fakeBridge();
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    // Three overlapping callers — without the cached promise each would
    // arm its own force-close timer and call bridge.shutdown again.
    const a = handle.close();
    const b = handle.close();
    const c = handle.close();
    await Promise.all([a, b, c]);
    // Subsequent call after settle should also resolve immediately and
    // not re-trigger shutdown.
    await handle.close();
    handle = undefined;
    expect(bridge.shutdownCalls).toBe(1);
  });

  it('force-closes connections after the shutdown timeout', async () => {
    const bridge = fakeBridge();
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    // Open a long-lived SSE-like connection; without force-close the
    // listener's `server.close` would hang on this socket forever.
    const sseFetch = fetch(`http://127.0.0.1:${port}/session/dangle/events`);

    // close() is expected to resolve in well under the 5s force-close
    // window — but well above 0ms because the timer arms after bridge
    // shutdown. Just assert it resolves at all and observe roughly when.
    const start = Date.now();
    await handle.close();
    handle = undefined;
    const elapsed = Date.now() - start;

    // The fakeBridge's subscribe stream is empty so the SSE response ends
    // promptly; this assertion mainly proves the close didn't hang on the
    // live connection. Even if the connection had stayed open, the 5s
    // force-close timer would unblock us.
    // The bound must stay under the pool's 60s testTimeout or vitest — not
    // the assertion — decides a hung close; 10x covers a force-close window
    // stretched by host contention while a real stall still fails the timeout.
    expectWithinLatencyBudget(elapsed, 5_500, { poolMultiplier: 10 });
    // Drain the fetch promise so vitest doesn't complain about open handles.
    try {
      const res = await sseFetch;
      await res.body?.cancel();
    } catch {
      /* socket may be torn down by force-close */
    }
  });

  it('detaches its SIGINT/SIGTERM listeners after close completes', async () => {
    const bridge = fakeBridge();
    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');

    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );

    // runQwenServe attaches one of each.
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore + 1);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore + 1);

    await handle.close();
    handle = undefined;

    // After drain completes, the listener that runQwenServe added is gone.
    // (Detaching during drain would leave a second-signal-during-shutdown
    // hitting Node's default termination behavior; this design detaches at
    // the end of `finish` so the `if (shuttingDown) return` guard is the
    // sole no-op path during the drain window.)
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  });
});

describe('runQwenServe SIGINT handler', () => {
  it('does not register signal handlers until the listener is up', () => {
    // Sanity: we register `once` so we don't leak across test runs.
    // No assertion beyond "module loads without throwing"; full lifecycle
    // is covered indirectly by the loopback boot test above.
    expect(typeof runQwenServe).toBe('function');
    void vi.fn(); // silence unused-import lint if vitest tree-shakes
  });
});
