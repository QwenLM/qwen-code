/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isSlowTestHost } from '@qwen-code/serve/support/test-utils/slow-test-host.js';
import { comparableBridgeOptions } from '@qwen-code/serve/support/test-utils/bridge-options.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
  type BridgeFreshSessionAdmission,
  type BridgeOptions,
  type BridgeSessionSummary,
} from './acp-session-bridge.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import type { WorkspaceFileSystemFactory } from './fs/workspace-file-system.js';
import { Storage } from '@qwen-code/qwen-code-core';
import type { DaemonLogger } from './daemon-logger.js';
import type { getServeAppLifecycle } from './serve-app-lifecycle.js';
import { MAX_SESSION_RESTORE_TIMEOUT_MS } from '@qwen-code/acp-bridge/sessionRestoreTimeout';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
import type { StartScheduledTaskKeepaliveOptions } from './scheduled-task-keepalive.js';

const WS_BOUND = path.resolve('/work/bound');

function makeBridge(
  sessionCount = 0,
  liveSessionIds?: ReadonlySet<string>,
): AcpSessionBridge {
  const getSessionSummary = (sessionId: string): BridgeSessionSummary => {
    if (liveSessionIds && !liveSessionIds.has(sessionId)) {
      throw new SessionNotFoundError(sessionId);
    }
    return {
      sessionId,
      workspaceCwd: WS_BOUND,
      createdAt: '2026-05-17T12:00:00.000Z',
      clientCount: 1,
      hasActivePrompt: false,
    };
  };

  return {
    get sessionCount() {
      return sessionCount;
    },
    getSessionSummary,
    getDaemonStatusSnapshot: () => ({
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
      sessionCount,
      pendingPermissionCount: 0,
      channelLive: true,
      permissionPolicy: 'first-responder',
      sessions: [],
    }),
    activePromptCount: 0,
    lastActivityAt: null,
    isChannelLive: () => true,
    spawnOrAttach: vi.fn(),
    async shutdown() {},
    killAllSync() {},
  } as unknown as AcpSessionBridge;
}

// The ecs-qwen pool runs several jobs at once; under that contention these
// tests pass alone in milliseconds but blow the 15s ceiling without any
// real hang. Give that pool the raised budget its other suites already use.
const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

describe('createServeApp default bridge wiring', () => {
  afterEach(() => {
    vi.doUnmock('./acp-session-bridge.js');
    vi.doUnmock('./scheduled-task-keepalive.js');
    vi.doUnmock('./server/session-restore.js');
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it.skipIf(process.platform === 'win32')(
    'forwards daemonLog to the embedded workflow-history reader',
    async () => {
      const workspaceCwd = WS_BOUND;
      const runtimeBaseDir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-embedded-rt-')),
      );
      let bridgeOptions: BridgeOptions | undefined;
      let lifecycle: ReturnType<typeof getServeAppLifecycle> | undefined;
      const runtimeBaseDirSpy = vi
        .spyOn(Storage, 'getRuntimeBaseDir')
        .mockReturnValue(runtimeBaseDir);
      try {
        const workflowDir = new Storage(
          workspaceCwd,
          runtimeBaseDir,
        ).getWorkflowRunsDir();
        await fs.mkdir(path.dirname(workflowDir), { recursive: true });
        await fs.symlink(workflowDir, workflowDir, 'dir');
        const daemonLog: DaemonLogger = {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          raw: vi.fn(),
          setPort: vi.fn(),
          getLogPath: () => '',
          getDaemonId: () => 'test-daemon',
          getStatus: () => ({
            runId: '00000000000000000000000000000000',
            mode: 'stderr-only',
            health: 'ok',
            issues: [],
            droppedRecords: 0,
            droppedBytes: 0,
          }),
          flush: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        };
        vi.doMock('./acp-session-bridge.js', async () => {
          const actual = await vi.importActual<
            typeof import('./acp-session-bridge.js')
          >('./acp-session-bridge.js');
          return {
            ...actual,
            createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
              bridgeOptions = opts;
              const bridge = makeBridge();
              bridge.getSessionTasksStatus = async (
                sessionId,
                { includeWorkflows } = {},
              ) => ({
                v: 1,
                sessionId,
                now: 1,
                tasks: includeWorkflows
                  ? await opts.readLocalWorkflowHistory!({
                      workspaceCwd,
                      effectiveCwd: workspaceCwd,
                      anchor: 'workspace',
                    })
                  : [],
              });
              return bridge;
            }),
          };
        });

        const { createServeApp } = await import('./server.js');
        const { getServeAppLifecycle: getFreshServeAppLifecycle } =
          await import('./serve-app-lifecycle.js');
        const app = createServeApp(
          {
            port: 0,
            hostname: '127.0.0.1',
            workspace: workspaceCwd,
          } as Parameters<typeof createServeApp>[0],
          undefined,
          { daemonLog, primaryWorkspaceTrusted: true },
        );
        lifecycle = getFreshServeAppLifecycle(app);
        expect(lifecycle).toBeDefined();
        expect(bridgeOptions).toBeDefined();
        bridgeOptions!.sessionLifecycle!({
          type: 'registered',
          sessionId: 'embedded-history',
          workspaceCwd,
          reason: 'spawn',
        });
        const response = await request(app)
          .get('/session/embedded-history/tasks?includeWorkflows=true')
          .set('Host', '127.0.0.1:0');
        expect(response.status).toBe(200);
        expect(response.body.tasks).toEqual([]);
        expect(daemonLog.warn).toHaveBeenCalledExactlyOnceWith(
          'skipping unreadable workflow dir',
          expect.objectContaining({ directory: workflowDir, errno: 'ELOOP' }),
        );
      } finally {
        await lifecycle?.close();
        runtimeBaseDirSpy.mockRestore();
        await fs.rm(runtimeBaseDir, { recursive: true, force: true });
      }
    },
  );

  it('wires the internally-created bridge lifecycle into the workspace registry', async () => {
    let sessionLifecycle: BridgeOptions['sessionLifecycle'];
    let bridgeOptions: BridgeOptions | undefined;
    const liveSessionIds = new Set<string>();
    const bridge = makeBridge(0, liveSessionIds);
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          bridgeOptions = opts;
          sessionLifecycle = opts.sessionLifecycle;
          return bridge;
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );
    const locals = app.locals as { workspaceRegistry?: WorkspaceRegistry };

    expect(sessionLifecycle).toBeDefined();
    expect(bridgeOptions).toMatchObject({
      delegateReadTextFileToClient: false,
      artifactSnapshotRuntimeBaseDir: Storage.getRuntimeBaseDir(),
    });
    await expect(
      bridgeOptions!.fileSystem!.writeText({
        path: '/var/tmp/qwen-default-embed-external.txt',
        content: 'must-not-write',
        sessionId: 'session-default-embed',
        _meta: {
          'qwen-code/tool-write-origin': {
            version: 1,
            source: 'write_file',
          },
        },
      }),
    ).rejects.toMatchObject({ kind: 'untrusted_workspace' });
    liveSessionIds.add('session-indexed');
    sessionLifecycle!({
      type: 'registered',
      sessionId: 'session-indexed',
      workspaceCwd: WS_BOUND,
      reason: 'spawn',
    });
    expect(
      locals.workspaceRegistry!.resolveLiveSessionOwner('session-indexed'),
    ).toEqual({
      kind: 'found',
      runtime: locals.workspaceRegistry!.primary,
    });
    liveSessionIds.delete('session-indexed');
    sessionLifecycle!({
      type: 'removed',
      sessionId: 'session-indexed',
      workspaceCwd: WS_BOUND,
      reason: 'client_close',
    });
    expect(
      locals.workspaceRegistry!.resolveLiveSessionOwner('session-indexed'),
    ).toEqual({
      kind: 'not_found',
    });
  });

  it('keeps the same-host write route disabled for an injected filesystem factory', async () => {
    let bridgeOptions: BridgeOptions | undefined;
    const bridge = makeBridge();
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          bridgeOptions = opts;
          return bridge;
        }),
      };
    });
    const boundaryError = Object.assign(new Error('outside workspace'), {
      kind: 'path_outside_workspace',
    });
    const writeSameHostToolText = vi.fn(async () => undefined);
    const fsFactory = {
      assertCanWrite: vi.fn(),
      writeSameHostToolText,
      forRequest: () =>
        ({
          resolve: vi.fn(async () => {
            throw boundaryError;
          }),
        }) as never,
    } satisfies WorkspaceFileSystemFactory;

    const { createServeApp } = await import('./server.js');
    createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { fsFactory },
    );

    await expect(
      bridgeOptions!.fileSystem!.writeText({
        path: '/var/tmp/qwen-injected-factory-external.txt',
        content: 'must-not-write',
        sessionId: 'session-injected-factory',
        _meta: {
          'qwen-code/tool-write-origin': {
            version: 1,
            source: 'write_file',
          },
        },
      }),
    ).rejects.toBe(boundaryError);
    expect(writeSameHostToolText).not.toHaveBeenCalled();
  });

  it('pairs the default Bridge only when opted in, keeping its factory and other options', async () => {
    const bridgeOptions: BridgeOptions[] = [];
    const spawnFactories: Array<{ extraArgs?: string[]; factory: unknown }> =
      [];
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createSpawnChannelFactory: vi.fn(
          (options: Parameters<typeof actual.createSpawnChannelFactory>[0]) => {
            const factory = actual.createSpawnChannelFactory(options);
            spawnFactories.push({ extraArgs: options?.extraArgs, factory });
            return factory;
          },
        ),
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          bridgeOptions.push(opts);
          return makeBridge();
        }),
      };
    });
    const { createServeApp } = await import('./server.js');
    const { defaultSpawnChannelFactory } = await import(
      './acp-session-bridge.js'
    );
    const managed = {
      factory: vi.fn(),
      evaluate: vi.fn(() => ({ status: 'compatible' as const })),
    };
    // The spawn factories each build created.
    const spawnedBy = new Map<BridgeOptions, unknown[]>();
    const build = (
      extra: Record<string, unknown>,
      deps: Parameters<typeof createServeApp>[2] = {},
    ): BridgeOptions => {
      const before = bridgeOptions.length;
      const spawnedBefore = spawnFactories.length;
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: WS_BOUND,
          ...extra,
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        deps,
      );
      expect(bridgeOptions).toHaveLength(before + 1);
      const built = bridgeOptions[before]!;
      spawnedBy.set(
        built,
        spawnFactories.slice(spawnedBefore).map((created) => created.factory),
      );
      return built;
    };
    const managedChildProcesses = {
      registry: new ProcessRegistry(),
      policy: createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
        mode: 'admit',
      }),
    };
    const plain = build({});
    const plainWithArgs = build({ experimentalLsp: true });
    const engineOnly = build({}, { managedExecutionEngine: managed });
    const paired = build({ experimentalPairedEngines: true });
    const pairedWithArgs = build({
      experimentalPairedEngines: true,
      experimentalLsp: true,
    });
    const pairedWithEngine = build(
      { experimentalPairedEngines: true },
      { managedExecutionEngine: managed },
    );
    const plainWithChildren = build({}, { managedChildProcesses });
    const pairedWithChildren = build(
      { experimentalPairedEngines: true },
      { managedChildProcesses },
    );
    // Options that are off or unset by default, so a paired Bridge that reset
    // one would differ.
    const enabled = {
      token: 'secret',
      enableSessionShell: true,
      restoreAskUserQuestion: true,
      maxSessions: 7,
      maxPendingPromptsPerSession: 8,
      eventRingSize: 1234,
      eventRingMaxBytes: 1_234_567,
      compactedReplayMaxBytes: 2_345_678,
      maxJournalEvents: 3456,
      maxJournalBytes: 4_567_890,
      initializeTimeoutMs: 12_345,
      permissionResponseTimeoutMs: 56_789,
    };
    const plainEnabled = build(enabled);
    const pairedEnabled = build({
      ...enabled,
      experimentalPairedEngines: true,
    });
    expect(plain.eventRingMaxBytes).toBeUndefined();
    expect(plainEnabled).toMatchObject({
      eventRingMaxBytes: 1_234_567,
      sessionShellCommandEnabled: true,
      initializeTimeoutMs: 12_345,
      permissionResponseTimeoutMs: 56_789,
    });
    const withArgs = spawnFactories.filter((created) =>
      created.extraArgs?.includes('--experimental-lsp'),
    );
    expect(withArgs).toHaveLength(2);
    for (const options of [plainWithChildren, pairedWithChildren]) {
      expect(spawnedBy.get(options)).toHaveLength(1);
    }

    // Without the opt-in the Bridge is built as before, even with an engine.
    for (const options of [
      plain,
      plainWithArgs,
      engineOnly,
      plainWithChildren,
    ]) {
      expect(options.executionEngines).toBeUndefined();
    }
    expect(plain.channelFactory).toBeUndefined();
    expect(engineOnly.channelFactory).toBeUndefined();
    expect(plainWithArgs.channelFactory).toBe(withArgs[0]!.factory);
    expect(plainWithChildren.channelFactory).toBe(
      spawnedBy.get(plainWithChildren)![0],
    );
    expect(managed.evaluate).not.toHaveBeenCalled();

    // With it, only the channel factory is replaced by the pair.
    expect(comparableBridgeOptions([paired])).toEqual(
      comparableBridgeOptions([plain]),
    );
    expect(comparableBridgeOptions([pairedWithArgs])).toEqual(
      comparableBridgeOptions([plainWithArgs]),
    );
    expect(comparableBridgeOptions([pairedWithEngine])).toEqual(
      comparableBridgeOptions([engineOnly]),
    );
    expect(comparableBridgeOptions([pairedWithChildren])).toEqual(
      comparableBridgeOptions([plainWithChildren]),
    );
    expect(comparableBridgeOptions([pairedEnabled])).toEqual(
      comparableBridgeOptions([plainEnabled]),
    );
    for (const options of [
      paired,
      pairedWithArgs,
      pairedWithEngine,
      pairedWithChildren,
      pairedEnabled,
    ]) {
      expect(options.channelFactory).toBeUndefined();
    }
    expect(paired.executionEngines!.legacy).toBe(defaultSpawnChannelFactory);
    expect(pairedWithArgs.executionEngines!.legacy).toBe(withArgs[1]!.factory);
    expect(pairedWithChildren.executionEngines!.legacy).toBe(
      spawnedBy.get(pairedWithChildren)![0],
    );
    await expect(paired.executionEngines!.managed(WS_BOUND)).rejects.toThrow(
      'No Managed execution engine is available in this host.',
    );
    const spawn = {
      operation: 'spawn' as const,
      request: { workspaceCwd: WS_BOUND },
      daemonOwnedStandalone: false,
    };
    await expect(paired.executionEngines!.select(spawn)).resolves.toBe(
      'legacy',
    );
    expect(pairedWithEngine.executionEngines!.managed).toBe(managed.factory);
    await expect(
      pairedWithEngine.executionEngines!.select(spawn),
    ).resolves.toBe('managed');
    expect(managed.evaluate).toHaveBeenCalledTimes(1);
  });

  it('wires total admission into the internally-created bridge', async () => {
    let freshSessionAdmission: BridgeFreshSessionAdmission | undefined;
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          freshSessionAdmission = opts.freshSessionAdmission;
          return makeBridge(1);
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
        maxTotalSessions: 1,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );

    expect(freshSessionAdmission).toBeDefined();
    let rejection: unknown;
    try {
      freshSessionAdmission!({
        operation: 'spawn',
        workspaceCwd: WS_BOUND,
      });
    } catch (err) {
      rejection = err;
    }
    expect(rejection).toMatchObject({
      name: 'TotalSessionLimitExceededError',
      limit: 1,
      scope: 'total',
      operation: 'spawn',
      workspaceCwd: WS_BOUND,
    });
  });

  it('reports disabled load admission on the default-bridge path when opted out', async () => {
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn(() => makeBridge()),
      };
    });

    const { createServeApp } = await import('./server.js');
    const { DISABLED_LOAD_ADMISSION_SNAPSHOT } = await import(
      './load-admission.js'
    );
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
        loadAdmission: false,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );
    const res = await request(app)
      .get('/daemon/status')
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(200);
    expect(res.body.runtime.loadAdmission).toEqual(
      DISABLED_LOAD_ADMISSION_SNAPSHOT,
    );
  });

  it('enables load admission by default on the default-bridge path', async () => {
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn(() => makeBridge()),
      };
    });

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );
    const res = await request(app)
      .get('/daemon/status')
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(200);
    expect(res.body.runtime.loadAdmission).toMatchObject({
      enabled: true,
      overloaded: false,
    });
  });

  it('wires the effective restore timeout into the direct bridge', async () => {
    const bridgeOptions: BridgeOptions[] = [];
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          bridgeOptions.push(opts);
          return makeBridge();
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    createServeApp({
      port: 0,
      hostname: '127.0.0.1',
      mode: 'http-bridge',
      workspace: WS_BOUND,
      initializeTimeoutMs: 90_000,
    });

    expect(bridgeOptions).toHaveLength(1);
    expect(bridgeOptions[0]).toMatchObject({
      initializeTimeoutMs: 90_000,
      sessionRestoreTimeoutMs: 90_000,
    });
  });

  it('does not let a short initialize timeout lower the restore budget', async () => {
    const bridgeOptions: BridgeOptions[] = [];
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          bridgeOptions.push(opts);
          return makeBridge();
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    createServeApp({
      port: 0,
      hostname: '127.0.0.1',
      mode: 'http-bridge',
      workspace: WS_BOUND,
      initializeTimeoutMs: 10_000,
    });

    expect(bridgeOptions).toHaveLength(1);
    expect(bridgeOptions[0]).toMatchObject({
      initializeTimeoutMs: 10_000,
      sessionRestoreTimeoutMs: 60_000,
    });
  });

  it.each([
    {
      label: 'derives the scheduled-task budget from the restore budget',
      sessionRestoreTimeoutMs: 90_000,
      expected: 100_000,
    },
    {
      label: 'passes the disable sentinel when the derived value overflows',
      sessionRestoreTimeoutMs: MAX_SESSION_RESTORE_TIMEOUT_MS,
      expected: MAX_SESSION_RESTORE_TIMEOUT_MS + 1,
    },
  ])('$label', async ({ sessionRestoreTimeoutMs, expected }) => {
    // Without this, deleting the `loadTimeoutMs` / `reviveTimeoutMs` arguments
    // ships green and both helpers silently fall back to their own 70s
    // defaults — so boot rehydrate and keepalive revive would preempt a
    // longer in-flight restore while the non-abortable bridge restore keeps
    // running.
    type RestoreSession = StartScheduledTaskKeepaliveOptions['restoreSession'];
    let rehydrateOpts:
      | { loadTimeoutMs?: number; restoreSession?: RestoreSession }
      | undefined;
    let keepaliveOpts:
      | { reviveTimeoutMs?: number; restoreSession?: RestoreSession }
      | undefined;
    const restoredSession = { sessionId: 'task-session' };
    const restoreSessionCore = vi
      .fn()
      .mockResolvedValue({ kind: 'restored', session: restoredSession });
    vi.doMock('./server/session-restore.js', async () => ({
      ...(await vi.importActual<typeof import('./server/session-restore.js')>(
        './server/session-restore.js',
      )),
      restoreSessionCore,
    }));
    vi.doMock('./scheduled-task-keepalive.js', async () => {
      const actual = await vi.importActual<
        typeof import('./scheduled-task-keepalive.js')
      >('./scheduled-task-keepalive.js');
      return {
        ...actual,
        rehydrateScheduledTaskSessions: vi.fn(
          async (opts: NonNullable<typeof rehydrateOpts>) => {
            rehydrateOpts = opts;
            return { attempted: 0, restored: 0, failed: 0 };
          },
        ),
        startScheduledTaskKeepalive: vi.fn(
          (opts: NonNullable<typeof keepaliveOpts>) => {
            keepaliveOpts = opts;
            return { stop: () => {} };
          },
        ),
      };
    });
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn(() => makeBridge()),
      };
    });

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: WS_BOUND,
        sessionRestoreTimeoutMs,
      },
      undefined,
      // Keepalive and rehydrate only run when the daemon manages task sessions
      // and the workspace is trusted.
      { manageScheduledTaskSessions: true, primaryWorkspaceTrusted: true },
    );
    await vi.waitFor(() => expect(rehydrateOpts).toBeDefined());

    expect(rehydrateOpts?.loadTimeoutMs).toBe(expected);
    expect(keepaliveOpts?.reviveTimeoutMs).toBe(expected);
    const registry = (app.locals as { workspaceRegistry: WorkspaceRegistry })
      .workspaceRegistry;
    const runtime = registry.primary;
    for (const callback of [
      rehydrateOpts?.restoreSession,
      keepaliveOpts?.restoreSession,
    ]) {
      expect(callback).toBeTypeOf('function');
      await expect(
        callback!({
          sessionId: 'task-session',
          workspaceCwd: WS_BOUND,
          sourceType: 'scheduled_task',
          sourceId: 'task-1',
        }),
      ).resolves.toBe(restoredSession);
      expect(restoreSessionCore).toHaveBeenLastCalledWith(
        expect.objectContaining({
          action: 'resume',
          runtime,
          workspaceCwd: WS_BOUND,
          sessionId: 'task-session',
          restoreSource: { sourceType: 'scheduled_task', sourceId: 'task-1' },
          assertRuntimeGenerationOpen: expect.any(Function),
        }),
      );
    }
    registry.primaryEntry.current!.guard.close();
    await expect(
      keepaliveOpts!.restoreSession!({
        sessionId: 'task-session',
        workspaceCwd: WS_BOUND,
      }),
    ).rejects.toMatchObject({ code: 'workspace_generation_closed' });
    expect(restoreSessionCore).toHaveBeenCalledTimes(2);
  });
});

describe('createServeApp load admission factory injection', () => {
  it('uses the injected monitor factory and wires its verdict into admission', async () => {
    const factory = vi.fn(() => ({
      snapshot: () => ({
        enabled: true,
        overloaded: true,
        reason: 'cpu_load' as const,
        loadRatio: 3,
        eventLoopLagP99Ms: 1,
        sampledAtMs: 1,
      }),
      dispose: vi.fn(),
    }));
    let captured: Record<string, unknown> | undefined;
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: Record<string, unknown>) => {
          captured = opts;
          return makeBridge();
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { createLoadAdmissionMonitor: factory },
    );
    expect(factory).toHaveBeenCalledTimes(1);

    const admission = captured?.['freshSessionAdmission'] as
      | ((ctx: { operation: string; workspaceCwd: string }) => unknown)
      | undefined;
    expect(admission).toBeTypeOf('function');
    expect(() =>
      admission!({ operation: 'spawn', workspaceCwd: WS_BOUND }),
    ).toThrow('System overloaded');

    // The fake bridge does not enforce admission internally, so the HTTP
    // refusal is pinned by the real-bridge E2E rig; here the status verdict
    // proves the injected monitor reaches the app's status projection.
    const res = await request(app)
      .get('/daemon/status')
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(200);
    expect(res.body.runtime.loadAdmission).toMatchObject({
      enabled: true,
      overloaded: true,
      reason: 'cpu_load',
    });
  });

  describe('createServeApp load admission failure cleanup', () => {
    it('disposes the monitor when the default bridge rejects an invalid ring', async () => {
      vi.doUnmock('./acp-session-bridge.js');
      vi.resetModules();
      const [intervalSpy, clearIntervalSpy] = [
        vi.spyOn(globalThis, 'setInterval'),
        vi.spyOn(globalThis, 'clearInterval'),
      ];
      const [{ createLoadAdmissionMonitor }, { createServeApp }] =
        await Promise.all([
          import('./load-admission.js'),
          import('./server.js'),
        ]);
      const monitor = createLoadAdmissionMonitor();
      const dispose = vi.spyOn(monitor, 'dispose');
      const factory = vi.fn(() => monitor);
      try {
        expect(() =>
          createServeApp(
            {
              workspace: WS_BOUND,
              hostname: '127.0.0.1',
              eventRingSize: 0,
            } as Parameters<typeof createServeApp>[0],
            () => 0,
            { createLoadAdmissionMonitor: factory },
          ),
        ).toThrow(/Invalid eventRingSize: 0/);
        expect(factory).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledTimes(1);
        const timer = intervalSpy.mock.results.find(
          (result, index) => intervalSpy.mock.calls[index]?.[1] === 2000,
        )?.value;
        expect(timer).toBeDefined();
        expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
      } finally {
        monitor.dispose();
      }
    });

    it('rejects unsafe origins before creating the default monitor', async () => {
      vi.doUnmock('./acp-session-bridge.js');
      vi.resetModules();
      const [{ createLoadAdmissionMonitor }, { createServeApp }] =
        await Promise.all([
          import('./load-admission.js'),
          import('./server.js'),
        ]);
      const monitor = createLoadAdmissionMonitor();
      const dispose = vi.spyOn(monitor, 'dispose');
      const factory = vi.fn(() => monitor);
      try {
        expect(() =>
          createServeApp(
            {
              workspace: WS_BOUND,
              hostname: '127.0.0.1',
              allowOrigins: ['*'],
            } as Parameters<typeof createServeApp>[0],
            () => 0,
            { createLoadAdmissionMonitor: factory },
          ),
        ).toThrow(/Refusing to start with --allow-origin/);
        expect(factory).not.toHaveBeenCalled();
        expect(dispose).not.toHaveBeenCalled();
      } finally {
        monitor.dispose();
      }
    });

    it.each([
      {
        scenario: 'missing authentication',
        requireAuth: false,
        token: undefined,
        javaUrl: 'http://127.0.0.1:1',
        error: /requires an authenticated loopback daemon/,
      },
      {
        scenario: 'invalid Java URL',
        requireAuth: true,
        token: 'test-token',
        javaUrl: 'invalid-url',
        error: /Invalid URL/,
      },
      {
        scenario: 'non-loopback Java URL',
        requireAuth: true,
        token: 'test-token',
        javaUrl: 'https://example.com',
        error: /Managed local Java URL must be a loopback HTTP origin/,
      },
      {
        scenario: 'Java URL with non-root path',
        requireAuth: true,
        token: 'test-token',
        javaUrl: 'http://127.0.0.1:8080/prefix',
        error: /Managed local Java URL must be a loopback HTTP origin/,
      },
    ])(
      'rejects invalid managed local Web settings before creating a monitor: $scenario',
      async ({ requireAuth, token, javaUrl, error }) => {
        vi.doUnmock('./acp-session-bridge.js');
        vi.resetModules();
        const [{ createLoadAdmissionMonitor }, { createServeApp }] =
          await Promise.all([
            import('./load-admission.js'),
            import('./server.js'),
          ]);
        const monitor = createLoadAdmissionMonitor();
        const dispose = vi.spyOn(monitor, 'dispose');
        const factory = vi.fn(() => monitor);
        try {
          expect(() =>
            createServeApp(
              {
                workspace: WS_BOUND,
                hostname: '127.0.0.1',
                requireAuth,
                token,
              } as Parameters<typeof createServeApp>[0],
              () => 0,
              {
                managedLocalWeb: {
                  javaUrl,
                  signingKey: 'fixture-key',
                  tenantId: 'fixture-tenant',
                  actorId: 'fixture-actor',
                  productScope: 'qwen-code',
                  agentId: 'fixture-agent',
                },
                createLoadAdmissionMonitor: factory,
              },
            ),
          ).toThrow(error);
          expect(factory).not.toHaveBeenCalled();
          expect(dispose).not.toHaveBeenCalled();
        } finally {
          monitor.dispose();
        }
      },
    );

    it('does not construct a monitor for an opted-out invalid bridge', async () => {
      vi.doUnmock('./acp-session-bridge.js');
      vi.resetModules();
      const [{ createLoadAdmissionMonitor }, { createServeApp }] =
        await Promise.all([
          import('./load-admission.js'),
          import('./server.js'),
        ]);
      const factory = vi.fn(() => createLoadAdmissionMonitor());
      try {
        expect(() =>
          createServeApp(
            {
              workspace: WS_BOUND,
              hostname: '127.0.0.1',
              eventRingSize: 0,
              loadAdmission: false,
            } as Parameters<typeof createServeApp>[0],
            () => 0,
            { createLoadAdmissionMonitor: factory },
          ),
        ).toThrow(/Invalid eventRingSize: 0/);
        expect(factory).not.toHaveBeenCalled();
      } finally {
        factory.mock.results.forEach((result) => {
          if (result.type === 'return') result.value.dispose();
        });
      }
    });
  });
});

describe('createServeApp load admission with injected workspace registry', () => {
  it('never builds a monitor and reports disabled when a registry is injected', async () => {
    const factory = vi.fn(() => ({
      snapshot: () => ({
        enabled: true,
        overloaded: true,
        reason: 'cpu_load' as const,
        loadRatio: 3,
        eventLoopLagP99Ms: 1,
        sampledAtMs: 1,
      }),
      dispose: vi.fn(),
    }));
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn(() => makeBridge()),
      };
    });

    const { createServeApp } = await import('./server.js');
    const { createWorkspaceRegistry } = await import('./workspace-registry.js');
    const { ClientMcpSenderRegistry } = await import(
      './acp-http/client-mcp-sender-registry.js'
    );
    const { DISABLED_LOAD_ADMISSION_SNAPSHOT } = await import(
      './load-admission.js'
    );
    const registry = createWorkspaceRegistry([
      {
        workspaceId: 'primary',
        workspaceCwd: WS_BOUND,
        sessionRuntimeBaseDir: '/tmp/wiring-registry-runtime',
        primary: true,
        trusted: true,
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: makeBridge(),
        workspaceService: {} as never,
        routeFileSystemFactory: {} as never,
        clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
      } as never,
    ]);
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { createLoadAdmissionMonitor: factory, workspaceRegistry: registry },
    );
    expect(factory).not.toHaveBeenCalled();
    const res = await request(app)
      .get('/daemon/status')
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(200);
    expect(res.body.runtime.loadAdmission).toEqual(
      DISABLED_LOAD_ADMISSION_SNAPSHOT,
    );
  });

  it('wires the disk space monitor factory into /daemon/status and disposes it on app drain', async () => {
    const GIB = 1024 ** 3;
    const dispose = vi.fn();
    const diskSnapshot = {
      enabled: true,
      level: 'critical' as const,
      sampledAtMs: 1_700_000_000_000,
      mounts: [
        {
          deviceKey: 'dev:1',
          probePath: '/work/bound',
          paths: ['/work/bound'],
          roles: ['workspace' as const],
          level: 'critical' as const,
          reason: 'bytes' as const,
          freeBytes: 500 * 1024 ** 2,
          totalBytes: 100 * GIB,
          freeRatio: 0.005,
          freeInodes: null,
          totalInodes: null,
          freeInodeRatio: null,
          warnEnterBytes: 5 * GIB,
          warnExitBytes: 6 * GIB,
          critEnterBytes: 1 * GIB,
          critExitBytes: 1.5 * GIB,
          warnEnterInodes: null,
          warnExitInodes: null,
          critEnterInodes: null,
          critExitInodes: null,
        },
      ],
    };
    const diskFactory = vi.fn(() => ({
      snapshot: () => diskSnapshot,
      refresh: async () => diskSnapshot,
      dispose,
    }));

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
        loadAdmission: false,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { createDiskSpaceMonitor: diskFactory },
    );
    expect(diskFactory).toHaveBeenCalledTimes(1);

    const res = await request(app)
      .get('/daemon/status')
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('error');
    expect(res.body.runtime.diskSpace).toEqual(diskSnapshot);
    expect(res.body.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'daemon_disk_critical',
          severity: 'error',
        }),
      ]),
    );

    const { getServeAppLifecycle } = await import('./serve-app-lifecycle.js');
    await getServeAppLifecycle(app).close();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('never refuses POST /session because the disk monitor reports critical', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440042';
    const bridge = makeBridge();
    const spawnOrAttach = vi.mocked(bridge.spawnOrAttach);
    const workspace = mkdtempSync(path.join(tmpdir(), 'qwen-disk-admission-'));
    spawnOrAttach.mockResolvedValue({
      sessionId,
      workspaceCwd: workspace,
      attached: false,
    });
    // Shared by both assertions, so the premise cannot silently go missing:
    // this snapshot must be visible on /daemon/status before the POST matters.
    const diskSnapshot = {
      enabled: true,
      level: 'critical' as const,
      sampledAtMs: 1_700_000_000_000,
      mounts: [],
    };
    let closeApp: (() => Promise<void>) | undefined;
    try {
      const { createServeApp } = await import('./server.js');
      const app = createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace,
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          bridge,
          getDiskSpaceSnapshot: () => diskSnapshot,
          // An injected bridge bypasses total admission (createServeApp only
          // builds it for the internally-created bridge), so this arm pins the
          // route's disk-only behaviour. The admission predicate itself is
          // exercised under the same disk pressure in the next arm.
          getLoadAdmissionSnapshot: () => ({
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.2,
            eventLoopLagP99Ms: 12,
            sampledAtMs: 1_700_000_000_000,
          }),
        },
      );
      const { getServeAppLifecycle } = await import('./serve-app-lifecycle.js');
      const lifecycle = getServeAppLifecycle(app);
      closeApp = () => lifecycle.close();

      const status = await request(app)
        .get('/daemon/status?detail=summary')
        .set('Host', '127.0.0.1:0');
      expect(status.body.runtime.diskSpace.level).toBe('critical');
      expect(status.body.runtime.loadAdmission.enabled).toBe(true);
      expect(status.body.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'daemon_disk_critical' }),
        ]),
      );

      const created = await request(app)
        .post('/session')
        .set('Host', '127.0.0.1:0')
        .send({});
      // The critical snapshot reaches the status monitor, but admission is a
      // separate load-only concern: disk pressure must stay advisory at the
      // producer too, not only in the sidebar's enabled New Session button.
      expect(created.body.code).not.toBe('system_overloaded');
      expect(created.body.code).not.toBe('daemon_disk_critical');
      expect(created.status).toBe(200);
      expect(created.body.sessionId).toBe(sessionId);
      expect(spawnOrAttach).toHaveBeenCalledTimes(1);
    } finally {
      await closeApp?.();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('admits a fresh session through the real admission predicate while disk is critical', async () => {
    // The internally-created bridge is the only path that wires total admission,
    // so capture the predicate createServeApp installs and run it under the same
    // critical disk snapshot with load admission enabled and healthy.
    let admission: BridgeFreshSessionAdmission | undefined;
    const bridge = makeBridge();
    vi.mocked(bridge.spawnOrAttach).mockResolvedValue({
      sessionId: '550e8400-e29b-41d4-a716-446655440043',
      workspaceCwd: WS_BOUND,
      attached: false,
    });
    // This describe has no module-resetting hook, and the previous arm already
    // imported server.js: without a reset the mock below would never be seen.
    vi.resetModules();
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          admission = opts.freshSessionAdmission;
          return bridge;
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      {
        getDiskSpaceSnapshot: () => ({
          enabled: true,
          level: 'critical' as const,
          sampledAtMs: 1_700_000_000_000,
          mounts: [],
        }),
        getLoadAdmissionSnapshot: () => ({
          enabled: true,
          overloaded: false,
          reason: null,
          loadRatio: 0.2,
          eventLoopLagP99Ms: 12,
          sampledAtMs: 1_700_000_000_000,
        }),
      },
    );
    const { getServeAppLifecycle } = await import('./serve-app-lifecycle.js');
    try {
      const status = await request(app)
        .get('/daemon/status?detail=summary')
        .set('Host', '127.0.0.1:0');
      expect(status.body.runtime.diskSpace.level).toBe('critical');
      expect(status.body.runtime.loadAdmission.enabled).toBe(true);

      expect(admission).toBeDefined();
      // Runs the real load-only predicate: disk pressure must not make it throw.
      expect(() =>
        admission!({ operation: 'spawn', workspaceCwd: WS_BOUND }),
      ).not.toThrow();

      const created = await request(app)
        .post('/session')
        .set('Host', '127.0.0.1:0')
        .send({});
      expect(created.status).toBe(200);
      expect(bridge.spawnOrAttach).toHaveBeenCalledTimes(1);
    } finally {
      await getServeAppLifecycle(app).close();
      vi.doUnmock('./acp-session-bridge.js');
      vi.resetModules();
    }
  });
});
