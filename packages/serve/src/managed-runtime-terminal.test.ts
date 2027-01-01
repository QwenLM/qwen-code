/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  ManagedRuntimeTerminals,
  MANAGED_RUNTIME_TERMINAL_ROUTE,
  MAX_MANAGED_SESSION_TERMINALS,
  TERMINAL_RELEASE_EXIT_CODE,
  UserShellNotStartedError,
} from './managed-runtime-terminal.js';
import {
  WebTerminalRegistry,
  WEB_TERMINAL_FAILURE_EXIT_CODE,
} from '@qwen-code/qwen-code-core/services/web-terminal-registry.js';
import { isSlowTestHost } from './support/test-utils/slow-test-host.js';

const IDENTITY = {
  token: 'test-token',
  leaseId: 'lease-1',
  epoch: 7,
  tenantId: 'tenant-a',
};
const WORKSPACE_CWD = process.cwd();
// Sampled once: the watchdogs, the ceiling and the self-test's arm must all
// agree, and the load-average predicate can cross its threshold between
// module load and a test body running minutes later.
const SLOW_HOST = isSlowTestHost();
// The ecs-qwen pool runs several jobs at once; a slow-but-healthy PTY spawn or
// replay can outlast a flat 15s watchdog even though that pool's suite ceiling
// is 60s. Keep the fast arm for idle hosts.
const WAIT_TIMEOUT_MS = SLOW_HOST ? 45_000 : 15_000;
// The heaviest case chains MAX_MANAGED_SESSION_TERMINALS attaches for one
// Session, one attach for another Session, and one replacement after release
// (a connect wait and an echo wait each), plus the refused extra attach and
// the close wait after a release.
const MAX_CHAIN_WINDOWS = (MAX_MANAGED_SESSION_TERMINALS + 2) * 2 + 2;
// One extra window absorbs setup outside those waits. The ceiling is
// file-wide on a slow host so no test is decided by the pool ceiling before
// one of its own watchdogs reports. The fast arm stays undefined so it
// inherits the lane's grant (the config's 15s, macOS's 60s, or the autofix
// gate's --testTimeout=60000) instead of outranking it.
const TEST_CEILING = SLOW_HOST
  ? WAIT_TIMEOUT_MS * (MAX_CHAIN_WINDOWS + 1)
  : undefined;

// Counts the watchdog timers a test starts, so the heaviest body can prove it
// fits inside the declared chain.
let watchdogCount = 0;

const AUTH_HEADERS = {
  Authorization: 'Bearer test-token',
  'Cache-Control': 'no-store',
  'X-Qwen-Managed-Lease-Id': 'lease-1',
  'X-Qwen-Managed-Lease-Epoch': '7',
};

let server: Server | undefined;
let terminals: ManagedRuntimeTerminals | undefined;
const sockets: WebSocket[] = [];
// A socket handed to an 'upgrade' listener is not destroyed by
// closeAllConnections() and survives the client's FIN, so it keeps close()
// from ever completing. Held here so teardown can release it after close().
let unansweredUpgrade: Duplex | undefined;

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // already gone
    }
  }
  terminals?.dispose();
  terminals = undefined;
  if (server) {
    const closing = server;
    server = undefined;
    // An unanswered upgrade counts against close() but is not destroyed by
    // closeAllConnections(), so awaiting the callback would burn another
    // full timeout after the test already reported.
    closing.close();
    closing.closeAllConnections();
  }
  // Released only after close() was issued: destroying it earlier would let
  // an awaited close() complete and unpin the teardown regression above.
  unansweredUpgrade?.destroy();
  unansweredUpgrade = undefined;
});

async function start(context?: {
  resolveSessionDirectory(id: string): Promise<string | undefined>;
}): Promise<number> {
  // Use the registry's default shell without the user's interactive profile.
  const env = { ...process.env };
  delete env['SHELL'];
  terminals = new ManagedRuntimeTerminals(
    IDENTITY,
    context ? { mountRoot: WORKSPACE_CWD, executor: context } : WORKSPACE_CWD,
    env,
  );
  server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  terminals.register(server);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server!.address() as AddressInfo).port;
}

function terminalUrl(
  port: number,
  terminalId: string,
  selector: string,
): string {
  return (
    `ws://127.0.0.1:${port}${MANAGED_RUNTIME_TERMINAL_ROUTE.path}` +
    `?terminalId=${terminalId}&cwd=${encodeURIComponent(selector)}&replay=1`
  );
}

function open(
  port: number,
  terminalId: string,
  selector: string,
  headers: Record<string, string> = AUTH_HEADERS,
): { ws: WebSocket; opened: Promise<WebSocket> } {
  const ws = new WebSocket(terminalUrl(port, terminalId, selector), {
    headers,
  });
  sockets.push(ws);
  const opened = new Promise<WebSocket>((resolve, reject) => {
    watchdogCount += 1;
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('terminal attach timed out'));
    }, WAIT_TIMEOUT_MS);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      reject(
        Object.assign(new Error('upgrade refused'), { status: res.statusCode }),
      );
    });
    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return { ws, opened };
}

function connect(
  port: number,
  terminalId: string,
  selector: string,
  headers: Record<string, string> = AUTH_HEADERS,
): Promise<WebSocket> {
  return open(port, terminalId, selector, headers).opened;
}

/** Waits until the terminal echoed the marker text. */
function waitForOutput(ws: WebSocket, marker: string): Promise<string> {
  return new Promise((resolve, reject) => {
    watchdogCount += 1;
    let buffer = '';
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`output marker ${marker} timed out`));
    }, WAIT_TIMEOUT_MS);
    const onMessage = (data: Buffer | string) => {
      // Terminal output arrives as binary UTF-8 frames; control frames are
      // NUL-prefixed text and never contain the marker.
      buffer += data.toString();
      if (buffer.includes(marker)) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(buffer);
      }
    };
    ws.on('message', onMessage);
  });
}

function waitForClose(ws: WebSocket): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    watchdogCount += 1;
    const timer = setTimeout(() => {
      ws.off('close', onClose);
      reject(new Error('terminal close timed out'));
    }, WAIT_TIMEOUT_MS);
    const onClose = (code: number) => {
      clearTimeout(timer);
      resolve(code);
    };
    ws.once('close', onClose);
  });
}

async function attachAndEcho(
  port: number,
  terminalId: string,
  selector: string,
): Promise<WebSocket> {
  const ws = await connect(port, terminalId, selector);
  const echoed = waitForOutput(ws, 'mwt-echo-ok');
  ws.send('echo mwt-echo-ok\r');
  await echoed;
  return ws;
}

describe('ManagedRuntimeTerminals', { timeout: TEST_CEILING }, () => {
  it('applies a per-test ceiling above the heaviest wait chain', (ctx) => {
    if (SLOW_HOST) {
      // On a slow host vitest must not decide before a watchdog can report.
      expect(ctx.task.timeout).toBe(TEST_CEILING);
      // Strictly above the chain, not merely equal to it: the extra window is
      // the setup slack, so dropping it must red here rather than survive an
      // assertion that only restates the constant's own definition.
      expect(TEST_CEILING).toBeGreaterThan(WAIT_TIMEOUT_MS * MAX_CHAIN_WINDOWS);
    } else {
      // The fast arm inherits the lane's grant; a file-owned figure here
      // would outrank the autofix gate's --testTimeout and hide a hang.
      expect(ctx.task.timeout).toBeLessThanOrEqual(60_000);
    }
  });

  it('does not hold teardown on an upgrade the server never answers', async () => {
    // The hook must not await close(): Node counts a socket handed to an
    // 'upgrade' listener against close() but closeAllConnections() does not
    // destroy it, so this upgrade never lets the callback fire. With an
    // awaited close this test fails as a hook timeout; without it the suite
    // moves on and this body completes.
    server = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const upgraded = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('upgrade was not delivered')),
        WAIT_TIMEOUT_MS,
      );
      server!.on('upgrade', (_req, socket) => {
        clearTimeout(timer);
        unansweredUpgrade = socket;
        resolve();
      });
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const socket = netConnect(
      (server!.address() as AddressInfo).port,
      '127.0.0.1',
      () => {
        socket.write(
          'GET /unknown HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
        );
      },
    );
    socket.on('error', () => {});
    await upgraded;
    socket.destroy();
  });

  it('bounds the output watchdog by the host budget, not a flat figure', async () => {
    const port = await start();
    const ws = await connect(port, 'budget-watchdog', 'session-a');
    const marker = 'mwt-budget-never-delivered';
    // The clock is driven rather than waited: a real delivery between the two
    // budgets would tax every slow-host run by 15s+, and the property under
    // test is which budget the watchdog owns, not how long a host can stall.
    vi.useFakeTimers();
    try {
      const pending = waitForOutput(ws, marker);
      let timedOut = false;
      const observed = pending.catch(() => {
        timedOut = true;
      });
      // Just past the fast budget. Only the slow arm may still be waiting, so
      // a flat 15s watchdog reds here on the pool — that is the raise's point.
      await vi.advanceTimersByTimeAsync(15_001);
      expect(timedOut).toBe(!SLOW_HOST);
      await vi.advanceTimersByTimeAsync(WAIT_TIMEOUT_MS);
      await observed;
      expect(timedOut).toBe(true);
      // Output that never arrives still fails, and with the watchdog's own
      // message rather than an opaque runner timeout.
      await expect(pending).rejects.toThrow(
        `output marker ${marker} timed out`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses upgrades without the worker bearer/lease identity', async () => {
    const port = await start();
    await expect(
      connect(port, 't1', 'session-a', {
        ...AUTH_HEADERS,
        Authorization: 'Bearer wrong',
      }),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      connect(port, 't1', 'session-a', {
        ...AUTH_HEADERS,
        'X-Qwen-Managed-Lease-Epoch': '8',
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      connect(port, 't1', 'session-a', {
        ...AUTH_HEADERS,
        'X-Qwen-Managed-Lease-Id': 'other-lease',
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      connect(port, 't1', 'session-a', {
        ...AUTH_HEADERS,
        'Cache-Control': 'max-age=0',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('refuses an unknown upgrade path', async () => {
    const port = await start();
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/internal/managed-runtime/v3/other`,
      { headers: AUTH_HEADERS },
    );
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      let refused = false;
      // Bounded like the other watchdogs so the file-wide ceiling is never
      // the first report for this wait.
      const timer = setTimeout(
        () => reject(new Error('unknown upgrade path timed out')),
        WAIT_TIMEOUT_MS,
      );
      ws.once('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        expect(res.statusCode).toBe(404);
        refused = true;
        resolve();
      });
      ws.once('open', () => {
        clearTimeout(timer);
        reject(new Error('unknown path upgraded'));
      });
      // A client error only settles the test once the 404 refusal was asserted;
      // an error alone would otherwise pass without verifying the refusal.
      ws.once('error', () => {
        clearTimeout(timer);
        if (refused) resolve();
        else reject(new Error('upgrade failed without a 404 refusal'));
      });
    });
  });

  it('refuses a malformed upgrade target without killing the worker', async () => {
    const port = await start();
    // "//[" is accepted by llhttp and emitted as an upgrade, but the WHATWG
    // URL parser throws on it; the refusal must not escape the listener.
    const response = await new Promise<string>((resolve, reject) => {
      const socket = netConnect(port, '127.0.0.1', () => {
        socket.write(
          'GET //[ HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
        );
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString();
      });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
      setTimeout(() => {
        socket.destroy();
        resolve(data);
      }, 5_000).unref();
    });
    expect(response).toContain('400');
    // The worker survived and still serves upgrades.
    const ws = await attachAndEcho(port, 'after-malformed', 'session-a');
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it('creates a terminal in the workspace and echoes input', async () => {
    const port = await start();
    const ws = await attachAndEcho(port, 't1', 'session-a');
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it('caps live terminals per Session and frees the slot on release', async () => {
    watchdogCount = 0;
    const port = await start();
    const attached: WebSocket[] = [];
    for (let i = 0; i < MAX_MANAGED_SESSION_TERMINALS; i += 1) {
      attached.push(await attachAndEcho(port, `cap-${i}`, 'session-a'));
    }
    await expect(connect(port, 'cap-over', 'session-a')).rejects.toMatchObject({
      status: 429,
    });
    // Another Session keeps its own budget within the worker-wide limit.
    const other = await attachAndEcho(port, 'cap-other', 'session-b');
    expect(other.readyState).toBe(WebSocket.OPEN);
    // Releasing one terminal frees the Session's slot.
    attached[0].send('\x00{"type":"release"}');
    await waitForClose(attached[0]);
    const replacement = await attachAndEcho(port, 'cap-new', 'session-a');
    expect(replacement.readyState).toBe(WebSocket.OPEN);
    // Every watchdog this body starts must fit inside the declared chain.
    expect(watchdogCount).toBe(MAX_CHAIN_WINDOWS);
  });

  it("refuses attaching to another Session's terminal", async () => {
    const port = await start();
    await attachAndEcho(port, 'owned', 'session-a');
    await expect(connect(port, 'owned', 'session-b')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('keeps ownership after a release so another Session cannot take over', async () => {
    const port = await start();
    const first = await attachAndEcho(port, 'retained', 'session-a');
    // Release removes the snapshot but retains the owner record.
    first.send('\x00{"type":"release"}');
    await waitForClose(first);
    // A second Session must not claim the released id even though no live
    // snapshot exists.
    await expect(connect(port, 'retained', 'session-b')).rejects.toMatchObject({
      status: 409,
    });
    // The owning Session can still re-attach its own terminal.
    const again = await connect(port, 'retained', 'session-a');
    expect(again.readyState).toBe(WebSocket.OPEN);
  });

  it('counts terminals still being created against the Session cap', async () => {
    const port = await start();
    const internals = terminals as unknown as {
      registry: WebTerminalRegistry;
      owners: Map<string, { selector: string; workspaceCwd: string }>;
    };
    // Seed the Session's budget with in-flight creations (no snapshot yet).
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < MAX_MANAGED_SESSION_TERMINALS; i += 1) {
      const id = `creating-${i}`;
      internals.owners.set(id, {
        selector: 'session-a',
        workspaceCwd: WORKSPACE_CWD,
      });
      pending.push(
        internals.registry.create({
          terminalId: id,
          workspaceCwd: WORKSPACE_CWD,
          env: process.env,
        }),
      );
    }
    expect(internals.registry.isCreating('creating-0')).toBe(true);
    expect(terminals!.hasActiveTerminals()).toBe(true);
    // A further upgrade for the same Session is refused while they create.
    await expect(
      connect(port, 'creating-over', 'session-a'),
    ).rejects.toMatchObject({ status: 429 });
    await Promise.all(pending);
  });

  it('replays scrollback on reconnect of the same Session', async () => {
    const port = await start();
    const first = await attachAndEcho(port, 'replay', 'session-a');
    first.terminate();
    // The snapshot replay carries the earlier output without new input. The
    // server writes it in the same turn as the upgrade response, so the replay
    // listener must exist before 'open' resolves.
    const { ws: second, opened } = open(port, 'replay', 'session-a');
    const replayed = waitForOutput(second, 'mwt-echo-ok');
    await Promise.all([opened, replayed]);
  });

  it('admission reads lifecycle state without joining the scrollback', async () => {
    const port = await start();
    const registry = (terminals as unknown as { registry: WebTerminalRegistry })
      .registry;
    // Settle the first connection fully (echo proves its replay readSnapshot
    // already ran) before spying, so the spy only sees the refused upgrade.
    const first = await attachAndEcho(port, 'readstate-pin', WORKSPACE_CWD);
    const readSnapshot = vi.spyOn(registry, 'readSnapshot');
    // A conflicting selector is refused at admission (409) before the
    // connection handler ever runs, so the replay readSnapshot must not be
    // touched: admission uses readState. Reverting it to readSnapshot would
    // join the buffer here and red this assertion.
    await expect(
      connect(port, 'readstate-pin', '/another/cwd'),
    ).rejects.toMatchObject({ status: 409 });
    expect(readSnapshot).not.toHaveBeenCalled();
    first.close();
  });
});

describe('ManagedRuntimeTerminals control', { timeout: TEST_CEILING }, () => {
  const op = (kind: string, terminalId: string, sessionId: string) => ({
    kind,
    operationId: `terminal-attach:${terminalId}:process`,
    sessionKey: { tenantId: 'tenant', sessionId },
    targetOperationId: terminalId,
  });

  it('reports running live, exited after terminate, and stays exited', async () => {
    const port = await start();
    const ws = await attachAndEcho(port, 'ctl-1', 'session-a');
    // The hold's wire contract requires a running answer to name its unit and
    // an exited answer to carry non-null exit evidence; a bare state or an
    // all-null evidence is rejected and would wedge the hold forever.
    expect(
      terminals!.control(op('terminal-status', 'ctl-1', 'session-a')),
    ).toEqual({ operationId: 'ctl-1', state: 'running', unitName: 'ctl-1' });
    expect(
      terminals!.control(op('terminal-terminate', 'ctl-1', 'session-a')),
    ).toEqual({
      operationId: 'ctl-1',
      state: 'exited',
      evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
    });
    expect(
      terminals!.control(op('terminal-status', 'ctl-1', 'session-a')),
    ).toEqual({
      operationId: 'ctl-1',
      state: 'exited',
      evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
    });
    ws.terminate();
  });

  it('uses the original directory for reconnect and terminate, then resolves again on reopen', async () => {
    const resolveSessionDirectory = vi
      .fn<() => Promise<string | undefined>>()
      .mockResolvedValueOnce(tmpdir())
      .mockResolvedValue(undefined);
    const port = await start({ resolveSessionDirectory });
    const first = await attachAndEcho(port, 'nested', 'session-a');
    first.terminate();
    const { ws, opened } = open(port, 'nested', 'session-a');
    await Promise.all([opened, waitForOutput(ws, 'mwt-echo-ok')]);
    expect(resolveSessionDirectory).toHaveBeenCalledOnce();
    const closed = waitForClose(ws);
    const terminated = terminals!.control(
      op('terminal-terminate', 'nested', 'session-a'),
    );
    expect(terminated.state).toBe('exited');
    expect(
      terminals!.control(op('terminal-status', 'nested', 'session-a')),
    ).toEqual(terminated);
    await closed;
    await expect(connect(port, 'nested', 'session-a')).rejects.toMatchObject({
      status: 409,
    });
    expect(resolveSessionDirectory).toHaveBeenCalledTimes(2);
    expect(
      terminals!.control(op('terminal-status', 'nested', 'session-a')),
    ).toMatchObject({
      state: 'exited',
      evidence: { exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE },
    });
  });

  it('keeps a failure receipt for a refused lookup behind a connected relay', async () => {
    const resolveSessionDirectory = vi
      .fn<() => Promise<string | undefined>>()
      .mockRejectedValueOnce(new Error('mount unavailable'))
      .mockResolvedValue(tmpdir());
    const port = await start({ resolveSessionDirectory });
    await expect(connect(port, 'nested', 'session-a')).rejects.toMatchObject({
      status: 409,
    });
    expect(
      terminals!.control(op('terminal-status', 'nested', 'session-b')).state,
    ).toBe('unknown');
    const status = op('terminal-status', 'nested', 'session-a');
    expect(terminals!.control(status)).toMatchObject({
      state: 'exited',
      evidence: { exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE },
    });
    await attachAndEcho(port, 'nested', 'session-a');
    expect(terminals!.control(status).state).toBe('running');
  });

  it('settles a natively exited terminal with its own exit code', async () => {
    const port = await start();
    const ws = await attachAndEcho(port, 'native-exit', 'session-a');
    // Let the shell exit natively with a distinct code; the native-exit arm of
    // control() must report that code, not the synthetic release receipt.
    const closed = waitForClose(ws);
    ws.send('exit 7\r');
    expect(await closed).toBe(4000);
    await vi.waitFor(
      () => {
        expect(
          terminals!.control(op('terminal-status', 'native-exit', 'session-a')),
        ).toEqual({
          operationId: 'native-exit',
          state: 'exited',
          evidence: { exitCode: 7, exitSignal: null },
        });
      },
      { timeout: WAIT_TIMEOUT_MS },
    );
    expect(terminals!.hasActiveTerminals()).toBe(false);
  });

  it('pins the release exit code to the registry release receipt', async () => {
    // The worker answers a released terminal with TERMINAL_RELEASE_EXIT_CODE;
    // read the producer's actual receipt so the two sides cannot drift.
    const registry = new WebTerminalRegistry();
    const created = await registry.create({
      terminalId: 'pin-release',
      workspaceCwd: WORKSPACE_CWD,
      env: process.env,
    });
    expect('error' in created).toBe(false);
    let receipt: { exitCode: number; signal?: number } | undefined;
    registry.addExitListener('pin-release', (e) => {
      receipt = e;
    });
    registry.release('pin-release', WORKSPACE_CWD);
    expect(receipt?.exitCode).toBe(TERMINAL_RELEASE_EXIT_CODE);
    registry.dispose();
  });

  it('keeps the hold for status and cancels creation for terminate mid-create', async () => {
    await start();
    const internals = terminals as unknown as {
      registry: WebTerminalRegistry;
      owners: Map<string, { selector: string; workspaceCwd: string }>;
    };
    // The upgrade admits ownership before the asynchronous create completes.
    internals.owners.set('pending-1', {
      selector: 'session-a',
      workspaceCwd: WORKSPACE_CWD,
    });
    const pending = internals.registry.create({
      terminalId: 'pending-1',
      workspaceCwd: WORKSPACE_CWD,
      env: process.env,
    });
    // Admitted but not yet registered: a missing snapshot here is not a proven
    // exit. Status must keep the hold, not settle it under a pending shell.
    expect(internals.registry.isCreating('pending-1')).toBe(true);
    expect(
      terminals!.control(op('terminal-status', 'pending-1', 'session-a')),
    ).toEqual({ operationId: 'pending-1', state: 'unknown' });
    // Terminate cancels the pending creation so the shell can never start
    // after the hold is discharged, and answers the release receipt.
    expect(
      terminals!.control(op('terminal-terminate', 'pending-1', 'session-a')),
    ).toEqual({
      operationId: 'pending-1',
      state: 'exited',
      evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
    });
    await expect(pending).resolves.toMatchObject({
      error: 'Web terminal creation cancelled',
    });
    expect(internals.registry.readSnapshot('pending-1')).toBeUndefined();
    expect(internals.registry.isCreating('pending-1')).toBe(false);
    // The cancelled creation left a release receipt, so a later status poll
    // settles the hold with a proven end instead of answering unknown forever.
    expect(
      terminals!.control(op('terminal-status', 'pending-1', 'session-a')),
    ).toEqual({
      operationId: 'pending-1',
      state: 'exited',
      evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
    });
  });

  it('reserves an upgrade during context lookup and cannot spawn after termination', async () => {
    let finish!: (directory: string) => void;
    const resolveSessionDirectory = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const port = await start({ resolveSessionDirectory });
    const upgrades = vi.fn();
    server!.on('upgrade', upgrades);
    const first = connect(port, 'term-1', 'harness');
    const second = connect(port, 'term-1', 'harness');
    const refused = Promise.all(
      [first, second].map((request) =>
        expect(request).rejects.toMatchObject({ status: 409 }),
      ),
    );
    await vi.waitFor(() => expect(upgrades).toHaveBeenCalledTimes(2), {
      timeout: WAIT_TIMEOUT_MS,
    });
    await expect(connect(port, 'term-1', 'other')).rejects.toMatchObject({
      status: 409,
    });
    expect(resolveSessionDirectory).toHaveBeenCalledOnce();
    const status = op('terminal-status', 'term-1', 'harness');
    expect(terminals!.control(status).state).toBe('unknown');
    const stopped = terminals!.control(
      op('terminal-terminate', 'term-1', 'harness'),
    );
    expect(stopped).toMatchObject({
      state: 'exited',
      evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE },
    });
    finish(WORKSPACE_CWD);
    await refused;
    expect(terminals!.control(status)).toEqual(stopped);
  });

  it('drops pending upgrades on shutdown without waiting for the mount', async () => {
    const resolveSessionDirectory = vi.fn(() => new Promise<string>(() => {}));
    const port = await start({ resolveSessionDirectory });
    const pending = Array.from(
      { length: MAX_MANAGED_SESSION_TERMINALS },
      (_, i) => connect(port, `closing-${i}`, 'session-a'),
    );
    await vi.waitFor(
      () =>
        expect(resolveSessionDirectory).toHaveBeenCalledTimes(
          MAX_MANAGED_SESSION_TERMINALS,
        ),
      { timeout: WAIT_TIMEOUT_MS },
    );
    await expect(
      connect(port, 'closing-over', 'session-a'),
    ).rejects.toMatchObject({ status: 429 });
    const refused = terminals!.control(
      op('terminal-status', 'closing-over', 'session-a'),
    );
    const failed = Promise.all(
      pending.map((p) =>
        expect(p).rejects.toMatchObject({ code: 'ECONNRESET' }),
      ),
    );
    terminals!.dispose();
    await failed;
    expect(refused).toMatchObject({
      state: 'exited',
      evidence: { exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE },
    });
  });

  it('settles a refused registry admission and lets the same terminal retry', async () => {
    const port = await start({
      resolveSessionDirectory: async () => WORKSPACE_CWD,
    });
    const create = vi
      .spyOn(WebTerminalRegistry.prototype, 'create')
      .mockResolvedValueOnce({
        error: 'Web terminal limit reached',
        retryable: true,
      });
    try {
      const { ws, opened } = open(port, 'full', 'session-a');
      const closed = waitForClose(ws);
      await opened;
      expect(await closed).toBe(1013);
      const status = op('terminal-status', 'full', 'session-a');
      expect(terminals!.control(status)).toMatchObject({
        state: 'exited',
        evidence: { exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE },
      });
      await attachAndEcho(port, 'full', 'session-a');
      expect(terminals!.control(status).state).toBe('running');
    } finally {
      create.mockRestore();
    }
  });

  it('answers unknown for a terminal it never admitted', async () => {
    await start();
    expect(
      terminals!.control(op('terminal-status', 'never', 'session-a')),
    ).toMatchObject({ state: 'unknown' });
  });

  it('does not answer for another Session’s terminal', async () => {
    const port = await start();
    const ws = await attachAndEcho(port, 'ctl-2', 'session-a');
    expect(
      terminals!.control(op('terminal-status', 'ctl-2', 'session-b')),
    ).toMatchObject({ state: 'unknown' });
    ws.terminate();
  });

  it('rejects a malformed operation', async () => {
    await start();
    expect(() => terminals!.control({ kind: 'terminal-status' })).toThrow();
  });

  it('settles a terminal the backend ended by failure', async () => {
    const port = await start();
    const ws = await attachAndEcho(port, 'failed-backend', 'session-a');
    const internals = terminals as unknown as {
      registry: WebTerminalRegistry;
    };
    const sessions = (
      internals.registry as unknown as {
        sessions: Map<string, { failure?: { message: string } }>;
      }
    ).sessions;
    // The backend tore the tree down and reported a failure: no exit code, but
    // a definitively dead terminal.
    sessions.get('failed-backend')!.failure = { message: 'backend failure' };
    expect(
      terminals!.control(op('terminal-status', 'failed-backend', 'session-a')),
    ).toEqual({
      operationId: 'failed-backend',
      state: 'exited',
      evidence: { exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE, exitSignal: null },
    });
    ws.terminate();
  });

  it('settles a failed spawn with a failure end, never a clean exit', async () => {
    await start();
    const internals = terminals as unknown as {
      owners: Map<string, { selector: string; workspaceCwd: string }>;
      registry: WebTerminalRegistry;
    };
    // A failed load/spawn leaves an owner but no session and was never released;
    // finishCreating records a failure end receipt for it.
    internals.owners.set('failed-spawn', {
      selector: 'session-a',
      workspaceCwd: WORKSPACE_CWD,
    });
    (
      internals.registry as unknown as { failedCreations: Set<string> }
    ).failedCreations.add('failed-spawn');
    for (const kind of ['terminal-status', 'terminal-terminate'] as const) {
      const view = terminals!.control(op(kind, 'failed-spawn', 'session-a'));
      expect(view).toEqual({
        operationId: 'failed-spawn',
        state: 'exited',
        evidence: {
          exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE,
          exitSignal: null,
        },
      });
      // A failure end must never be the clean release code.
      expect(view.evidence?.exitCode).not.toBe(TERMINAL_RELEASE_EXIT_CODE);
    }
  });

  it('revokes a stale release receipt when the same terminal id is re-admitted', async () => {
    await start();
    const internals = terminals as unknown as { registry: WebTerminalRegistry };
    const registry = internals.registry;
    // A prior lifecycle released this id (the Web Shell reuses one id per
    // Session across panel reopenings).
    (registry as unknown as { released: Set<string> }).released.add('reuse-id');
    expect(registry.isReleased('reuse-id')).toBe(true);
    // Re-admitting the id must revoke the stale receipt so a later failed
    // re-spawn is not certified as the prior clean exit.
    await registry.create({
      terminalId: 'reuse-id',
      workspaceCwd: WORKSPACE_CWD,
    });
    expect(registry.isReleased('reuse-id')).toBe(false);
    registry.release('reuse-id');
  });
});

describe(
  'ManagedRuntimeTerminals runCommand',
  { timeout: TEST_CEILING },
  () => {
    const commandId = (): string => `cmd-${Date.now()}-${randomUUID()}`;

    it('blocks drain from command admission until exit and refuses new commands once sealed', async () => {
      await start();
      const run = () =>
        terminals!.runCommand(
          'session-a',
          commandId(),
          '.',
          'echo ok',
          new AbortController().signal,
        );
      const command = run();
      expect(terminals!.hasActiveTerminals()).toBe(true);
      await expect(command).resolves.toMatchObject({ exitCode: 0 });
      expect(terminals!.hasActiveTerminals()).toBe(false);
      terminals!.sealAdmission();
      await expect(run()).rejects.toBeInstanceOf(UserShellNotStartedError);
    });

    it('preserves produced output when a command is aborted mid-run', async () => {
      await start();
      const controller = new AbortController();
      const id = commandId();
      const registry = (
        terminals as unknown as { registry: WebTerminalRegistry }
      ).registry;
      const run = terminals!.runCommand(
        'session-a',
        id,
        '.',
        'echo user-shell-marker; sleep 30',
        controller.signal,
      );
      // Wait until the marker is actually buffered before aborting, so the
      // assertion observes output that existed prior to the abort.
      await vi.waitFor(
        () => {
          expect(registry.readSnapshot(id)?.output).toContain(
            'user-shell-marker',
          );
        },
        { timeout: WAIT_TIMEOUT_MS },
      );
      controller.abort();
      const result = await run;
      expect(result.aborted).toBe(true);
      expect(result.exitCode).toBe(TERMINAL_RELEASE_EXIT_CODE);
      // The abort path must replay the bytes produced before the release; the
      // regression released the session first and returned an empty body.
      expect(result.output).toContain('user-shell-marker');
    });

    it('preserves produced output when a live command is terminated', async () => {
      await start();
      const id = commandId();
      const registry = (
        terminals as unknown as { registry: WebTerminalRegistry }
      ).registry;
      const run = terminals!.runCommand(
        'session-a',
        id,
        '.',
        'echo terminate-marker; sleep 30',
        new AbortController().signal,
      );
      await vi.waitFor(
        () => {
          expect(registry.readSnapshot(id)?.output).toContain(
            'terminate-marker',
          );
        },
        { timeout: WAIT_TIMEOUT_MS },
      );
      // A Broker-driven terminate releases the registry entry while the
      // command is still running; it must replay the buffered output instead
      // of an empty body.
      terminals!.control({
        kind: 'terminal-terminate',
        operationId: `terminal-attach:${id}:process`,
        sessionKey: { tenantId: 'tenant-a', sessionId: 'session-a' },
        targetOperationId: id,
      });
      const result = await run;
      expect(result.exitCode).toBe(TERMINAL_RELEASE_EXIT_CODE);
      expect(result.output).toContain('terminate-marker');
    });

    it('preserves produced output when the worker disposes a live command', async () => {
      await start();
      const id = commandId();
      const registry = (
        terminals as unknown as { registry: WebTerminalRegistry }
      ).registry;
      const run = terminals!.runCommand(
        'session-a',
        id,
        '.',
        'echo dispose-marker; sleep 30',
        new AbortController().signal,
      );
      await vi.waitFor(
        () => {
          expect(registry.readSnapshot(id)?.output).toContain('dispose-marker');
        },
        { timeout: WAIT_TIMEOUT_MS },
      );
      // The worker close path releases every live session without the
      // terminate/abort capture; it must replay the buffered output instead
      // of an empty body.
      terminals!.dispose();
      const result = await run;
      expect(result.exitCode).toBe(TERMINAL_RELEASE_EXIT_CODE);
      expect(result.output).toContain('dispose-marker');
    });
  },
);
