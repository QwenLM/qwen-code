/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon-level stay-alive/retry wiring: the close deferral must be tied to the
 * pending-forget marker, and a retention-flush rejection must reset the one-shot
 * close state so a later attempt re-runs the drain instead of force-exiting.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import { ServeAppLifecycleController } from './serve-app-lifecycle.js';
import * as workspaceShutdown from './server/workspace-shutdown.js';
import { WorktreeRetentionFlushError } from './server/workspace-shutdown.js';
import * as daemonLogger from './daemon-logger.js';

function bridge(): HttpAcpBridge {
  return {
    mandatoryLeaseAttested: true,
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    invokeWorkspaceCommand: vi.fn().mockResolvedValue({ configsFailed: 0 }),
    sessionCount: 0,
    pendingPermissionCount: 0,
    activePromptCount: 0,
    activeWork: false,
    activeWorkCoverage: {
      total: 0,
      covered: 0,
      onNegotiatedChannel: 0,
      oldestCoveredReportAt: null,
    },
    lastActivityAt: null,
    getDaemonStatusSnapshot: vi.fn().mockReturnValue({
      limits: {
        maxSessions: 20,
        maxPendingPromptsPerSession: 5,
        eventRingSize: 8_000,
        eventRingMaxBytes: 8 * 1024 * 1024,
        compactedReplayMaxBytes: 4 * 1024 * 1024,
        maxJournalEvents: 10_000,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowth: null,
        channelIdleTimeoutMs: 0,
        sessionIdleTimeoutMs: 1_800_000,
        sessionPromptSettledCloseGraceMs: 0,
      },
      sessionCount: 0,
      pendingPermissionCount: 0,
      channelLive: true,
      permissionPolicy: 'first-responder',
      sessions: [],
    }),
    isChannelLive: vi.fn().mockReturnValue(true),
  } as unknown as HttpAcpBridge;
}

describe('runQwenServe retention close wiring', () => {
  let tmpDir: string;
  let handle: RunHandle | undefined;

  afterEach(async () => {
    await handle?.close().catch(() => undefined);
    handle = undefined;
    vi.restoreAllMocks();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('forwards a pending-forget deferral and surfaces the retention flush rejection without force-exiting (R7-S12)', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-retention-close-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );

    const closeOptions: Array<{
      deferCloseUntilDrain?: () => boolean;
    }> = [];
    const realClose = ServeAppLifecycleController.prototype.close;
    vi.spyOn(ServeAppLifecycleController.prototype, 'close').mockImplementation(
      async function (this: ServeAppLifecycleController, options) {
        closeOptions.push(options ?? {});
        return realClose.call(this, options);
      },
    );

    // A pending-forget marker is what keeps the listener open across the
    // aborted attempt; without it the controller closes the socket and caches
    // the rejection, which is the wedged state this wiring exists to avoid.
    vi.spyOn(workspaceShutdown, 'hasPendingForgetClaimsForApp').mockReturnValue(
      true,
    );
    let drainRuns = 0;
    const flushError = new WorktreeRetentionFlushError([
      new Error('claim capture refused'),
    ]);
    vi.spyOn(
      workspaceShutdown,
      'shutdownWorkspaceBridgesAndDrainRetention',
    ).mockImplementation(async () => {
      drainRuns += 1;
      return drainRuns === 1 ? flushError : undefined;
    });

    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );

    await expect(handle.close()).rejects.toBeInstanceOf(
      WorktreeRetentionFlushError,
    );
    const forwarded = closeOptions.find(
      (options) => typeof options.deferCloseUntilDrain === 'function',
    );
    expect(forwarded).toBeDefined();
    expect(forwarded!.deferCloseUntilDrain!()).toBe(true);
    expect(drainRuns).toBe(1);

    // The flush rejection must reach the caller as a retention error rather
    // than being swallowed into an ordinary teardown warning, and the daemon
    // must still be alive (no force-exit) afterwards. The second-signal retry
    // itself is pinned end-to-end by the real `--retry-signal` daemon chain;
    // at this layer the lifecycle controller short-circuits a repeat close.
    expect(drainRuns).toBe(1);
    expect(process.exitCode).not.toBe(1);
    handle = undefined;
  }, 60_000);

  async function startWithDrainError(error: Error) {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-retention-retry-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    vi.spyOn(workspaceShutdown, 'hasPendingForgetClaimsForApp').mockReturnValue(
      true,
    );
    let drainRuns = 0;
    vi.spyOn(
      workspaceShutdown,
      'shutdownWorkspaceBridgesAndDrainRetention',
    ).mockImplementation(async () => {
      drainRuns += 1;
      // Throw rather than return: the returned-error path goes through
      // finish(), which leaves `shuttingDown` true so a repeat signal already
      // force-exits. The retryable abort — the one that resets the one-shot
      // state — is the thrown path.
      throw error;
    });
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    // The force path is the only one that logs "forcing exit"; the runtime
    // bridges are already disposed by the first close, so killAllSync is not
    // observable here.
    const warnings: string[] = [];
    const realInit = daemonLogger.initDaemonLogger;
    vi.spyOn(daemonLogger, 'initDaemonLogger').mockImplementation(
      async (...args) => {
        const logger = await realInit(...args);
        const realWarn = logger.warn.bind(logger);
        logger.warn = (message: string, ...rest: unknown[]) => {
          warnings.push(message);
          return (realWarn as (...a: unknown[]) => unknown)(message, ...rest);
        };
        return logger;
      },
    );
    // Capture the daemon's own SIGTERM listener instead of emitting a real
    // signal: vitest/tinypool install their own handlers and would tear the
    // worker down.
    let sigterm: ((signal: NodeJS.Signals) => unknown) | undefined;
    const realOn = process.on.bind(process);
    vi.spyOn(process, 'on').mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === 'SIGTERM') sigterm = listener as typeof sigterm;
      return realOn(event, listener);
    }) as typeof process.on);
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );
    // Identity, not the production predicate: exactly one drain rejects here
    // and the rethrow is as-is, so an independent oracle keeps the precondition
    // from moving in lockstep with the code it polices.
    await expect(handle.close()).rejects.toBe(error);
    expect(drainRuns).toBe(1);
    // First signal = graceful drain: the abort must leave the process alive.
    // Without this, a handler that force-exits immediately stays invisible —
    // the later signal force-exits anyway, so every case here would pass.
    expect(exitSpy).not.toHaveBeenCalled();
    expect(sigterm).toBeDefined();
    return {
      exitSpy,
      getDrainRuns: () => drainRuns,
      sigterm: sigterm!,
      forcedExitLogged: () => warnings.some((w) => w.includes('forcing exit')),
    };
  }

  it('escalates a repeat signal after a cached-teardown retention abort (R13-2)', async () => {
    // ProcessRegistry.shutdown() caches its rejection for the instance's life,
    // so retrying the same drain can never succeed. The next signal must take
    // the force path instead of looping until the supervisor's SIGKILL.
    const { exitSpy, getDrainRuns, sigterm, forcedExitLogged } =
      await startWithDrainError(
        new workspaceShutdown.WorktreeRetentionUncertainTeardownError([
          new AggregateError([new Error('child refuses to exit')]),
        ]),
      );
    await sigterm('SIGTERM');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(forcedExitLogged()).toBe(true);
    expect(getDrainRuns()).toBe(1);
    handle = undefined;
  }, 60_000);

  it('does not force-kill on a genuine flush failure (R13-3)', async () => {
    // A storage fault is repairable, so the escalation must stay specific to
    // the cached-teardown case: the next signal must not SIGKILL the children.
    // The graceful drain re-entry itself is not observable here — the lifecycle
    // controller short-circuits a repeat close — and is pinned by the real
    // `--retry-signal` daemon chain instead. The exitSpy oracle pins that the
    // handler returns without exiting at all: a catch that falls through to
    // process.exit(1) never logs "forcing exit", so the warning check alone
    // would stay green through that regression.
    const { exitSpy, sigterm, forcedExitLogged } = await startWithDrainError(
      new WorktreeRetentionFlushError([new Error('claim capture refused')]),
    );
    await sigterm('SIGTERM');
    expect(forcedExitLogged()).toBe(false);
    expect(exitSpy).not.toHaveBeenCalled();
    handle = undefined;
  }, 60_000);

  it('escalates when the teardown error arrives wrapped (R13-4)', async () => {
    // A wrapped teardown error must still escalate. Subclass off index 0 also
    // reds a subclass-only `errors[0]` traversal: the flush gate still passes,
    // so the abort stays retryable and no force exit happens. A mutant that
    // degrades the shared traversal fails the flush gate too and force-exits
    // via finish(), so depth/index coverage there is the predicate unit test.
    const { exitSpy, sigterm, forcedExitLogged } = await startWithDrainError(
      new AggregateError([
        new Error('bridge shutdown failed'),
        new workspaceShutdown.WorktreeRetentionUncertainTeardownError([
          new Error('child refuses to exit'),
        ]),
      ]),
    );
    await sigterm('SIGTERM');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(forcedExitLogged()).toBe(true);
    handle = undefined;
  }, 60_000);
});
