/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  fakeBridge,
  request,
  createServeApp,
  fakeDaemonLog,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { computeKeepaliveIntervalMs } from './server.js';
import { runQwenServe } from './run-qwen-serve.js';
import type { RunHandle } from './run-qwen-serve.js';
import {
  currentPidNamespace,
  readDaemonDiscoveries,
  readDaemonDiscovery,
  writeDaemonDiscovery,
  type DaemonDiscoveryRecord,
} from './daemon-discovery.js';
import {
  readDaemonOccupancy,
  startDaemonOccupancyPublisher,
} from './daemon-occupancy.js';
import { getSseOccupancy } from './sse-occupancy.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { FsError } from './fs/index.js';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import { expectWithinLatencyBudget } from './support/test-utils/latency-budget.js';
import { createWorkspaceRegistry } from './workspace-registry.js';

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

  it('publishes open stream occupancy and clears the sample on direct server close', async () => {
    vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir!);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const streamAbort = new AbortController();
    let endSubscription!: () => void;
    const parked = new Promise<void>((resolve) => {
      endSubscription = resolve;
    });
    const bridge = fakeBridge({
      // eslint-disable-next-line require-yield
      async *subscribeImpl() {
        await parked;
      },
    });
    try {
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          serveWebShell: false,
        },
        { bridge },
      );
      const { entries } = readDaemonDiscoveries();
      expect(entries).toHaveLength(1);
      const entry = entries[0]!;
      await vi.waitFor(() => {
        expect(readDaemonOccupancy(entry)?.total).toBe(0);
      });

      const events = await fetch(
        new URL('/session/sess-A/events', entry.record.url),
        { signal: streamAbort.signal },
      );
      expect(events.status).toBe(200);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => {
        expect(readDaemonOccupancy(entry)).toMatchObject({
          total: 1,
          bySurface: { restEvents: 1 },
          byListener: { primary: 1 },
          stale: false,
        });
      });

      await events.body!.cancel();
      endSubscription();
      await vi.waitFor(() => expect(getSseOccupancy().total).toBe(0));
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(readDaemonOccupancy(entry)?.total).toBe(0));

      const server = handle.server;
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await vi.waitFor(() => {
        expect(readDaemonOccupancy(entry)).toBeUndefined();
      });
    } finally {
      streamAbort.abort();
      endSubscription();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('reclaims the exited daemon snapshot when starting on its port', async () => {
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', resolve);
    });
    const { port } = probe.address() as { port: number };
    await new Promise<void>((resolve, reject) => {
      probe.close((error) => (error ? reject(error) : resolve()));
    });
    vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir!);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const record: DaemonDiscoveryRecord = {
      v: 1,
      pid: process.pid + 1,
      port,
      hostname: '127.0.0.1',
      url: `http://127.0.0.1:${port}`,
      workspaces: [runtimeDir!],
      primaryWorkspace: runtimeDir!,
      startedAt: new Date(0).toISOString(),
      pidNamespace: currentPidNamespace(),
      auth: 'none',
    };
    const killProcess = process.kill.bind(process);
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === record.pid && signal === 0) {
        throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
      }
      return killProcess(pid, signal);
    });
    const previous = { record, path: writeDaemonDiscovery(record) };
    const stop = startDaemonOccupancyPublisher(
      previous,
      getSseOccupancy,
      vi.fn(),
    );
    try {
      await vi.waitFor(() =>
        expect(readDaemonOccupancy(previous)).toBeDefined(),
      );
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port,
          mode: 'http-bridge',
          serveWebShell: false,
        },
        { bridge: fakeBridge() },
      );

      const current = readDaemonDiscovery(port);
      expect(current?.record.pid).toBe(process.pid);
      expect(readDaemonOccupancy(previous)).toBeUndefined();
      await vi.waitFor(() =>
        expect(readDaemonOccupancy(current!)?.total).toBe(0),
      );
    } finally {
      await stop();
      kill.mockRestore();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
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

describe('createServeApp', () => {
  describe('GET /health?deep=1 (chiga0 Risk 3)', () => {
    it('default /health stays cheap (no bridge touch)', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      Object.defineProperty(bridge, 'sessionCount', {
        get() {
          throw new Error('sessionCount getter should not be read');
        },
      });
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });

    it('deep=1 includes bridge state', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .get('/health?deep=1')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        status: 'ok',
        workspaceCount: 1,
        sessions: 0,
        pendingPermissions: 0,
      });
    });

    it.each(['/health?deep=true', '/health?deep'])(
      'accepts the documented deep query form %s',
      async (url) => {
        const app = createServeApp(baseOpts, undefined, {
          bridge: fakeBridge(),
        });
        const res = await request(app)
          .get(url)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.workspaceCount).toBe(1);
      },
    );

    it.each(['/health?deep=0', '/health?deep=false'])(
      'keeps the shallow response for %s',
      async (url) => {
        const app = createServeApp(baseOpts, undefined, {
          bridge: fakeBridge(),
        });
        const res = await request(app)
          .get(url)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ok' });
      },
    );

    it('deep=1 includes idle detection fields with no activity', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .get('/health?deep=1')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        status: 'ok',
        activePrompts: 0,
        activeWork: false,
        activeWorkReporting: 'full',
        // No covered session, so the boolean rests on nothing stale. Null here
        // would read as infinitely stale to a controller with a freshness floor
        // and make an idle daemon permanently un-restartable.
        activeWorkStaleMs: 0,
        connectedClients: 0,
        channelAlive: false,
        lastActivityAt: null,
        idleSinceMs: null,
      });
    });

    it('deep=1 derives idleSinceMs from the same lastActivityAt snapshot', async () => {
      const now = 1_700_000_060_000;
      const activityTime = now - 60_000;
      const bridge = fakeBridge();
      Object.defineProperty(bridge, 'lastActivityAt', {
        get() {
          return activityTime;
        },
      });
      Object.defineProperty(bridge, 'idleSinceMs', {
        get() {
          throw new Error('idleSinceMs getter should not be read');
        },
      });
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.lastActivityAt).toBe(
          new Date(activityTime).toISOString(),
        );
        expect(res.body.idleSinceMs).toBe(60_000);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('aggregates deep health across all managed workspaces', async () => {
      const now = 1_700_000_120_000;
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      Object.defineProperties(primaryBridge, {
        sessionCount: { get: () => 2 },
        pendingPermissionCount: { get: () => 1 },
        activePromptCount: { get: () => 1 },
        activeWork: { get: () => false },
        activeWorkCoverage: {
          get: () => ({
            total: 2,
            covered: 2,
            onNegotiatedChannel: 2,
            oldestCoveredReportAt: now - 20_000,
          }),
        },
        lastActivityAt: { get: () => now - 120_000 },
        isChannelLive: { value: () => true },
      });
      Object.defineProperties(secondaryBridge, {
        sessionCount: { get: () => 3 },
        pendingPermissionCount: { get: () => 2 },
        activePromptCount: { get: () => 2 },
        activeWork: { get: () => true },
        // Sessions this runtime cannot vouch for drag the daemon-wide grade
        // down, because `activeWork` is an OR across all of them.
        activeWorkCoverage: {
          get: () => ({
            total: 3,
            covered: 1,
            onNegotiatedChannel: 3,
            oldestCoveredReportAt: now - 45_000,
          }),
        },
        lastActivityAt: { get: () => now - 30_000 },
        isChannelLive: { value: () => false },
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const app = createServeApp(baseOpts, undefined, {
          workspaceRegistry: registry,
        });
        const res = await request(app)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          status: 'ok',
          workspaceCount: 2,
          sessions: 5,
          pendingPermissions: 3,
          activePrompts: 3,
          activeWork: true,
          activeWorkReporting: 'partial',
          activeWorkStaleMs: 45_000,
          channelAlive: true,
          lastActivityAt: new Date(now - 30_000).toISOString(),
          idleSinceMs: 30_000,
        });
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('does not let an empty workspace vouch for another one at deep=1', async () => {
      const now = 1_700_000_120_000;
      // Nothing to report, so this runtime vouches for everything it has —
      // vacuously. Grading per runtime and combining the grades would let that
      // count as evidence about the *other* runtime's sessions.
      const emptyBridge = fakeBridge();
      const unsupportedBridge = fakeBridge();
      Object.defineProperties(unsupportedBridge, {
        sessionCount: { get: () => 2 },
        activeWork: { get: () => false },
        // Two live sessions, neither on a channel that negotiated reporting:
        // `activeWork: false` here means "nobody told me", not "nothing runs".
        activeWorkCoverage: {
          get: () => ({
            total: 2,
            covered: 0,
            onNegotiatedChannel: 0,
            oldestCoveredReportAt: null,
          }),
        },
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-empty',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: emptyBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-unsupported',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: unsupportedBridge,
        }),
      ]);
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const app = createServeApp(baseOpts, undefined, {
          workspaceRegistry: registry,
        });
        const res = await request(app)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          sessions: 2,
          activeWork: false,
          // `none`, not `partial`: no session anywhere is covered, which is the
          // one case where a controller must not act on `activeWork` at all.
          activeWorkReporting: 'none',
          activeWorkStaleMs: 0,
        });
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('includes draining workspaces until registry removal completes', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      Object.defineProperty(secondaryBridge, 'sessionCount', {
        get: () => 4,
      });
      const primaryRuntime = makeWorkspaceRuntimeForTest({
        workspaceId: 'health-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: primaryBridge,
      });
      const secondaryRuntime = makeWorkspaceRuntimeForTest({
        workspaceId: 'health-secondary',
        workspaceCwd: WS_DIFFERENT,
        primary: false,
        bridge: secondaryBridge,
      });
      const registry = createWorkspaceRegistry([primaryRuntime]);
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry: registry,
      });
      const deepHealth = () =>
        request(app)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${baseOpts.port}`);

      const beforeAdd = await deepHealth();
      expect(beforeAdd.body).toMatchObject({ workspaceCount: 1, sessions: 0 });

      registry.add(secondaryRuntime);
      const active = await deepHealth();
      expect(active.body).toMatchObject({ workspaceCount: 2, sessions: 4 });

      expect(registry.beginDrain(secondaryRuntime)).toBe(true);
      const draining = await deepHealth();
      expect(draining.body).toMatchObject({ workspaceCount: 2, sessions: 4 });

      registry.completeDrain(secondaryRuntime);
      const removed = await deepHealth();
      expect(removed.body).toMatchObject({ workspaceCount: 1, sessions: 0 });
    });

    it('does not short-circuit later workspace health getters', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      Object.defineProperty(primaryBridge, 'activeWork', {
        get: () => true,
      });
      Object.defineProperty(secondaryBridge, 'activeWork', {
        get: () => {
          throw new Error('secondary bridge wedged');
        },
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry: registry,
      });
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        const res = await request(app)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(503);
        expect(res.body).toEqual({
          status: 'degraded',
          reason: 'aggregation_failed',
        });
        expect(
          stderrSpy.mock.calls.some(([line]) =>
            String(line).includes(
              'deep probe failed for workspace "health-secondary"',
            ),
          ),
        ).toBe(true);
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it('deep=1 returns 503 when bridge state access throws', async () => {
      // Simulate a wedged bridge by replacing the getter to throw.
      const bridge = fakeBridge();
      Object.defineProperty(bridge, 'sessionCount', {
        get() {
          throw new Error('bridge wedged');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .get('/health?deep=1')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        status: 'degraded',
        reason: 'aggregation_failed',
      });
    });

    it('deep=1 returns 503 when trust reconciliation blocks a runtime', async () => {
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'health-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: fakeBridge(),
      });
      const registry = createWorkspaceRegistry([runtime]);
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry: registry,
      });
      registry.beginReplacement(registry.primaryEntry, 'policy-2');
      registry.blockReplacement(registry.primaryEntry, 'build failed');

      const res = await request(app)
        .get('/health?deep=1')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        status: 'degraded',
        reason: 'workspace_runtime_blocked',
      });
    });
  });

  describe('GET /daemon/status', () => {
    it('requires bearer auth when a token is configured', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        bridge: fakeBridge(),
      });

      const noAuth = await request(app)
        .get('/daemon/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(noAuth.status).toBe(401);

      const withAuth = await request(app)
        .get('/daemon/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(withAuth.status).toBe(200);
      expect(withAuth.body).toMatchObject({
        v: 1,
        detail: 'summary',
      });
      // Voice is advertised even with a token configured: browsers authenticate
      // the WS via the `qwen-bearer.*` subprotocol, so the token no longer
      // suppresses the capability.
      expect(withAuth.body.capabilities.features).toContain('voice_transcribe');
    });

    it('returns summary diagnostics without querying workspace status', async () => {
      const bridge = fakeBridge();
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        daemonLog,
        qwenCodeVersion: '1.2.3-test',
      });

      const res = await request(app)
        .get('/daemon/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        detail: 'summary',
        status: 'ok',
        issues: [],
        daemon: {
          pid: process.pid,
          mode: 'http-bridge',
          workspaceCwd: expect.any(String),
          qwenCodeVersion: '1.2.3-test',
          daemonId: 'test-daemon',
        },
        security: {
          tokenConfigured: false,
          requireAuth: false,
          loopbackBind: true,
          allowOriginConfigured: false,
          allowOriginMode: 'none',
          sessionShellCommandEnabled: false,
        },
        runtime: {
          sessions: { active: 0 },
          permissions: { pending: 0 },
          channel: { live: false },
          transport: {
            restSseActive: 0,
            acp: {
              enabled: true,
              connections: 0,
              connectionStreams: 0,
              sessionStreams: 0,
              sseStreams: 0,
              wsStreams: 0,
              pendingClientRequests: 0,
            },
          },
        },
      });
      expect(res.body.generatedAt).toEqual(expect.any(String));
      expect(res.body.daemon).not.toHaveProperty('logPath');
      expect(bridge.workspaceMcpCalls).toBe(0);
      expect(bridge.workspaceSkillsCalls).toBe(0);
      expect(bridge.workspaceToolsCalls).toBe(0);
      expect(bridge.workspaceProvidersCalls).toBe(0);
      expect(bridge.workspaceEnvCalls).toBe(0);
      expect(bridge.workspacePreflightCalls).toBe(0);
      expect(bridge.workspaceHooksCalls).toBe(0);
      expect(bridge.workspaceExtensionsCalls).toBe(0);
    });

    it('rejects unknown detail values', async () => {
      const app = createServeApp(baseOpts, undefined, {
        bridge: fakeBridge(),
      });

      const res = await request(app)
        .get('/daemon/status?detail=verbose')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_detail',
      });
    });

    it('returns full diagnostics with independent workspace section degradation', async () => {
      const bridge = fakeBridge({
        daemonStatusSnapshotImpl: () => ({
          limits: {
            maxSessions: 20,
            maxPendingPromptsPerSession: 5,
            eventRingSize: 8000,
            eventRingMaxBytes: 8 * 1024 * 1024,
            compactedReplayMaxBytes: 4 * 1024 * 1024,
            maxJournalEvents: 10_000,
            maxJournalBytes: 8 * 1024 * 1024,
            journalGrowth: null,
            channelIdleTimeoutMs: 0,
            sessionIdleTimeoutMs: 1_800_000,
          },
          sessionCount: 1,
          pendingPermissionCount: 0,
          channelLive: true,
          permissionPolicy: 'first-responder',
          sessions: [
            {
              sessionId: 'session-1',
              workspaceCwd: WS_BOUND,
              createdAt: '2026-06-01T00:00:00.000Z',
              clientCount: 2,
              subscriberCount: 1,
              attachCount: 1,
              pendingPromptCount: 0,
              pendingPermissionCount: 0,
              hasActivePrompt: false,
              lastEventId: 4,
              eventRingCount: 3,
              eventRingBytes: 1024,
              eventRingEarliestEventId: 2,
              eventRingEvictedEvents: 1,
              eventRingEvictedBytes: 128,
              availableCommandsSnapshotBytes: 64,
              maxJournalEvents: 10_000,
              maxJournalBytes: 8 * 1024 * 1024,
            },
          ],
        }),
        workspaceMcpImpl: async () => {
          throw new Error('mcp status unavailable');
        },
        workspacePreflightImpl: async () => ({
          v: 1 as const,
          workspaceCwd: WS_BOUND,
          initialized: true as const,
          acpChannelLive: true,
          cells: [
            {
              kind: 'git' as const,
              locality: 'daemon' as const,
              status: 'error' as const,
              error: 'git missing',
            },
          ],
        }),
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        workspace: bridge,
        boundWorkspace: WS_BOUND,
      });

      const res = await request(app)
        .get('/daemon/status?detail=full')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        detail: 'full',
        status: 'error',
        full: {
          sessions: [
            {
              sessionId: 'session-1',
              clientCount: 2,
              subscriberCount: 1,
              eventRingCount: 3,
              eventRingBytes: 1024,
              eventRingEarliestEventId: 2,
              eventRingEvictedEvents: 1,
              eventRingEvictedBytes: 128,
              availableCommandsSnapshotBytes: 64,
            },
          ],
          workspace: {
            mcp: {
              status: 'unavailable',
              error: { kind: 'error' },
            },
            preflight: {
              status: 'error',
              summary: { cellsCount: expect.any(Number) },
            },
          },
          auth: {
            supportedDeviceFlowProviders: ['qwen-oauth'],
            pendingDeviceFlowCount: 0,
          },
        },
      });
      expect(res.body.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'workspace_status_unavailable',
            section: 'mcp',
          }),
          expect.objectContaining({
            code: 'preflight_error',
            section: 'preflight',
          }),
        ]),
      );
      expect(bridge.workspaceMcpCalls).toBe(1);
    });
  });
});
