/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Application, Request, Router } from 'express';
import type { RawData } from 'ws';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import { resolveHostedHarnessWorkUrl } from '../hosted-harness-work-poll.js';
import type {
  createWorkspaceSkillsStatusProvider,
  WorkspaceSkillsStatusProviderOptions,
} from '../workspace-skills-status.js';

import type {
  MountHostedHarnessSubsystemInput,
  MountedHostedHarnessSubsystem,
  mountHostedHarnessSubsystem as MountHostedHarnessSubsystemFn,
} from '../hosted-harness-mount.js';
import type { registerWorkspaceExtensionRoutes } from '../routes/workspace-extensions.js';
import type {
  registerWorkspaceQualifiedVoiceRoutes,
  registerWorkspaceVoiceRoutes,
} from '../routes/workspace-voice.js';
import type { createVoiceWsConnectionHandler } from '../voice/voice-ws.js';
import type { RemoteAccessService } from '../remote-access.js';
import type { registerRemoteAccessRoutes } from '../routes/remote-access.js';
import type { mountMemoryImportRoutes } from '../memory-import.js';

type VoiceWsHandlerOptions = Parameters<
  typeof createVoiceWsConnectionHandler
>[1];
type VoiceWsConnectionFn = ReturnType<typeof createVoiceWsConnectionHandler>;
type RemoteAccessServiceOptions = ConstructorParameters<
  typeof RemoteAccessService
>[0];
type RemoteAccessRouteDeps = Parameters<typeof registerRemoteAccessRoutes>[1];
type MemoryImportRouteDeps = Omit<
  Parameters<typeof mountMemoryImportRoutes>[1],
  'stopSignal'
>;

type RealWorkspaceSkillsStatusProvider = ReturnType<
  typeof createWorkspaceSkillsStatusProvider
>;

type RegisterWorkspaceExtensionRoutesDeps = Parameters<
  typeof registerWorkspaceExtensionRoutes
>[1];

export interface LazyRouteMountOptions {
  /** Synchronous request-path predicate. Non-matching requests skip straight to `next()`. */
  match: (req: Request) => boolean;
  /**
   * Loads the route module and registers its handlers onto the provided router.
   * May return a synchronous or asynchronous cleanup callback invoked on shutdown.
   * `stopSignal` aborts synchronously when `stop()` or `stopSync()` is called.
   */
  register: (
    app: Application,
    stopSignal: AbortSignal,
  ) => Promise<void | (() => void | Promise<void>)>;
}

export interface LazyRouteHandle {
  /** Ensures the route module is loaded and mounted (idempotent). */
  ensureLoaded: () => Promise<Router>;
  /**
   * Tears down any resources registered by the route module, waiting for an
   * in-flight load first so a subsystem that finishes loading during shutdown
   * cannot leak timers or handles. No-op if the module was never loaded.
   */
  stop: () => Promise<void>;
  /**
   * Teardown for the synchronous `app.locals.stop*` hooks. A load still in
   * flight is not awaited here; its cleanup runs as soon as registration
   * completes, because the mount observes that teardown was already requested.
   */
  stopSync: () => void;
}

/**
 * Mounts a low-frequency route subsystem lazily at its exact position in `app`'s
 * middleware stack. Preserves route ordering, auth/CORS/rate-limit middleware
 * order, `req.app`, `req.baseUrl`, `req.route`, and 404 fallthrough.
 */
export function mountLazyRoutes(
  app: Application,
  options: LazyRouteMountOptions,
): LazyRouteHandle {
  let routerPromise: Promise<Router> | undefined;
  let stopFn: (() => void | Promise<void>) | undefined;
  let stopPromise: Promise<void> | undefined;
  const stopController = new AbortController();

  const invokeStop = (): Promise<void> => {
    if (!stopPromise) {
      const fn = stopFn;
      stopFn = undefined;
      if (!fn) return Promise.resolve();
      try {
        stopPromise = Promise.resolve(fn());
      } catch (err) {
        stopPromise = Promise.reject(err);
      }
    }
    return stopPromise;
  };

  const ensureLoaded = (): Promise<Router> => {
    if (!routerPromise) {
      if (stopController.signal.aborted) {
        return Promise.resolve(express.Router());
      }
      routerPromise = (async () => {
        const router = express.Router();
        // Forward `app.locals` so route registrars that inspect or populate
        // `app.locals` interact with the parent Express application.
        Object.defineProperty(router, 'locals', {
          get: () => app.locals,
          configurable: true,
        });
        const cleanup = await options.register(
          router as unknown as Application,
          stopController.signal,
        );
        if (typeof cleanup === 'function') {
          stopFn = cleanup;
          if (stopController.signal.aborted) {
            void invokeStop().catch(() => {});
          }
        }
        return router;
      })().catch((err) => {
        routerPromise = undefined;
        throw err;
      });
    }
    return routerPromise;
  };

  app.use((req, res, next) => {
    if (!options.match(req)) {
      next();
      return;
    }
    ensureLoaded()
      .then((router) => {
        router(req, res, next);
      })
      .catch(next);
  });

  const stop = async (): Promise<void> => {
    stopController.abort();
    const pending = routerPromise;
    if (pending) {
      await pending.catch(() => {});
    }
    await invokeStop();
  };

  const stopSync = (): void => {
    stopController.abort();
    if (stopFn) {
      void invokeStop().catch(() => {});
    }
  };

  return { ensureLoaded, stop, stopSync };
}

/**
 * Defers importing `workspace-skills-status.ts` (and its `ExtensionManager` /
 * `chokidar` dependency graph) until a skills status query actually arrives.
 */
export function createLazyWorkspaceSkillsStatusProvider(
  options: WorkspaceSkillsStatusProviderOptions = {},
): RealWorkspaceSkillsStatusProvider {
  let providerPromise: Promise<RealWorkspaceSkillsStatusProvider> | undefined;
  let loadedProvider: RealWorkspaceSkillsStatusProvider | undefined;
  let watchersArmed = false;
  let closed = false;
  let disposePromise: Promise<void> | undefined;

  const disposeLoadedOnce = (): Promise<void> => {
    const provider = loadedProvider;
    if (!provider) return disposePromise ?? Promise.resolve();
    loadedProvider = undefined;
    disposePromise ??= new Promise<void>((resolve, reject) => {
      try {
        Promise.resolve(provider.dispose?.()).then(() => resolve(), reject);
      } catch (err) {
        reject(err);
      }
    });
    return disposePromise;
  };

  const ensureProvider = (): Promise<RealWorkspaceSkillsStatusProvider> => {
    if (!providerPromise) {
      providerPromise = import('../workspace-skills-status.js')
        .then(({ createWorkspaceSkillsStatusProvider }) => {
          const provider = createWorkspaceSkillsStatusProvider(options);
          loadedProvider = provider;
          if (watchersArmed && !closed) {
            provider.armWatchers?.();
          }
          if (closed) {
            void disposeLoadedOnce().catch(() => {});
          }
          return provider;
        })
        .catch((err) => {
          providerPromise = undefined;
          throw err;
        });
    }
    return providerPromise;
  };

  const getStatus = (async (workspaceCwd: string) => {
    const provider = await ensureProvider();
    return provider(workspaceCwd);
  }) as RealWorkspaceSkillsStatusProvider;

  getStatus.snapshot = async (workspaceCwd: string) => {
    const provider = await ensureProvider();
    return provider.snapshot(workspaceCwd);
  };

  getStatus.invalidate = (workspaceCwd: string) => {
    loadedProvider?.invalidate?.(workspaceCwd);
  };

  getStatus.armWatchers = () => {
    watchersArmed = true;
    if (!closed) {
      loadedProvider?.armWatchers?.();
    }
  };

  getStatus.dispose = async () => {
    closed = true;
    const pending = providerPromise;
    if (pending) {
      await pending.catch(() => {});
    }
    await disposeLoadedOnce();
  };

  return getStatus;
}

/**
 * Schedules a one-shot post-Turn-1 `armWatchers()` pass across deferred skills
 * status providers, cancelling cleanly if shutdown begins first.
 */
export function createDeferredSkillsWatcherArmer(
  providers: ReadonlyArray<{ armWatchers?: () => void }>,
  enabled = true,
): { armOnce(): void; cancel(): void } {
  let scheduled = !enabled;
  let cancelled = false;
  let timer: NodeJS.Immediate | undefined;
  return {
    armOnce() {
      if (scheduled || cancelled) return;
      scheduled = true;
      timer = setImmediate(() => {
        timer = undefined;
        if (cancelled) return;
        for (const provider of providers) {
          provider.armWatchers?.();
        }
      });
      timer.unref?.();
    },
    cancel() {
      cancelled = true;
      if (timer !== undefined) {
        clearImmediate(timer);
        timer = undefined;
      }
    },
  };
}

/**
 * Mounts the Hosted Harness subsystem either via a preloaded mounter (from
 * `runQwenServe`) or via a lazy dynamic import (for direct `createServeApp`
 * callers), keeping `hosted-harness-*` and `@google/genai` out of default
 * local `server.ts` startup closures.
 */
export function mountHostedHarnessRoutes(
  app: Application,
  input: Omit<MountHostedHarnessSubsystemInput, 'routeTarget' | 'parentApp'>,
  preloadedMount?: typeof MountHostedHarnessSubsystemFn,
): MountedHostedHarnessSubsystem {
  if (preloadedMount) {
    const mounted = preloadedMount({
      ...input,
      routeTarget: app,
      parentApp: app,
    });
    app.use((req, res, next) => {
      if (req.path === '/capabilities' || req.path === '/health') next();
      else res.sendStatus(404);
    });
    return mounted;
  }

  // Validate work URL synchronously so direct `createServeApp` callers observe
  // the same immediate error as eager mounting rather than a swallowed rejection.
  const eagerPullMode =
    input.configuredWorkUrl !== undefined &&
    input.hostedHarness.instanceId !== undefined;
  if (eagerPullMode) {
    resolveHostedHarnessWorkUrl(input.configuredWorkUrl!);
  }

  let stopped = false;
  let mountedPromise:
    | Promise<
        | {
            router: Router;
            mounted: MountedHostedHarnessSubsystem;
          }
        | undefined
      >
    | undefined;
  const ensureMounted = () => {
    if (stopped) return undefined;
    mountedPromise ??= import('../hosted-harness-mount.js')
      .then(({ mountHostedHarnessSubsystem }) => {
        if (stopped) return undefined;
        const router = express.Router();
        Object.defineProperty(router, 'locals', {
          get: () => app.locals,
          configurable: true,
        });
        const mounted = mountHostedHarnessSubsystem({
          ...input,
          routeTarget: router as unknown as Application,
          parentApp: app,
        });
        return { router, mounted };
      })
      .catch((err) => {
        mountedPromise = undefined;
        throw err;
      });
    return mountedPromise;
  };
  if (eagerPullMode) {
    void ensureMounted()?.catch((err: unknown) => {
      writeStderrLine(
        `qwen serve: hosted harness eager mount failed; pull start will retry on a harness request: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  }
  const stopHostedPackagePreparation = async (): Promise<void> => {
    stopped = true;
    if (!mountedPromise) return;
    const resolved = await mountedPromise.catch(() => undefined);
    await resolved?.mounted.stopHostedPackagePreparation?.();
  };
  const stopHostedSessionImport = async (): Promise<void> => {
    stopped = true;
    if (!mountedPromise) return;
    const resolved = await mountedPromise.catch(() => undefined);
    await resolved?.mounted.stopHostedSessionImport?.();
  };
  const stopHostedWorkPoll = async (): Promise<void> => {
    stopped = true;
    if (!mountedPromise) return;
    const resolved = await mountedPromise.catch(() => undefined);
    await resolved?.mounted.stopHostedWorkPoll?.();
  };
  let drainPromise: Promise<void> | undefined;
  const drainHostedHarness = (): Promise<void> => {
    stopped = true;
    drainPromise ??= (async () => {
      if (!mountedPromise) return;
      const resolved = await mountedPromise.catch(() => undefined);
      if (!resolved) return;
      if (resolved.mounted.drainHostedHarness) {
        await resolved.mounted.drainHostedHarness();
      } else {
        try {
          await resolved.mounted.stopHostedPackagePreparation?.();
        } finally {
          try {
            await resolved.mounted.stopHostedSessionImport?.();
          } finally {
            try {
              await resolved.mounted.stopHostedWorkPoll?.();
            } finally {
              (
                app.locals as { stopHostedMountHandbacks?: () => void }
              ).stopHostedMountHandbacks?.();
            }
          }
        }
      }
    })();
    return drainPromise;
  };
  const sendDraining = (res: express.Response) => {
    res.status(503).json({
      error: 'Hosted harness is shutting down.',
      code: 'hosted_harness_draining',
    });
  };
  app.use((req, res, next) => {
    if (req.path === '/capabilities' || req.path === '/health') {
      next();
      return;
    }
    const pending = mountedPromise ?? ensureMounted();
    if (!pending) {
      sendDraining(res);
      return;
    }
    pending
      .then((resolved) => {
        if (!resolved) {
          sendDraining(res);
          return;
        }
        resolved.router(req, res, (err) => {
          if (err) next(err);
          else res.sendStatus(404);
        });
      })
      .catch(next);
  });
  return {
    stopHostedPackagePreparation,
    stopHostedSessionImport,
    stopHostedWorkPoll,
    drainHostedHarness,
  };
}

/**
 * Mounts workspace extension routes lazily while preserving the 30-second
 * external generation reconciler timer and `app.locals.stopExtensionGenerationReconciler`.
 */
export function mountLazyWorkspaceExtensionRoutes(
  app: Application,
  deps: Omit<
    RegisterWorkspaceExtensionRoutesDeps,
    'runInitialReconcile' | 'onReconcilerStop'
  >,
): () => Promise<void> {
  let reconcilerStopped = false;
  let stopLoadedReconciler: (() => void) | undefined;
  let triggerLoadedReconcile: (() => void) | undefined;
  let bootstrapTimer: ReturnType<typeof setTimeout> | undefined;
  let runInitialReconcile = false;
  let reconcileDue = false;
  let bootstrapAttempts = 0;
  let bootstrapExhausted = false;
  const handle = mountLazyRoutes(app, {
    match: (req) =>
      /^\/(?:workspace\/extensions|extensions|workspaces\/[^/]+\/extensions)(?:\/|$)/i.test(
        req.path,
      ),
    register: async (router) => {
      const startedWithInitialReconcile = runInitialReconcile;
      const { registerWorkspaceExtensionRoutes } = await import(
        '../routes/workspace-extensions.js'
      );
      return registerWorkspaceExtensionRoutes(router, {
        ...deps,
        runInitialReconcile: startedWithInitialReconcile,
        onReconcilerStop: (stop, reconcileNow) => {
          if (reconcilerStopped) {
            stop();
          } else {
            stopLoadedReconciler = stop;
            triggerLoadedReconcile = reconcileNow;
            if (reconcileDue && !startedWithInitialReconcile) {
              reconcileDue = false;
              reconcileNow();
            }
          }
        },
      });
    },
  });
  const scheduleBootstrap = () => {
    if (reconcilerStopped || bootstrapExhausted || bootstrapTimer) return;
    bootstrapTimer = setTimeout(() => {
      bootstrapTimer = undefined;
      if (reconcilerStopped) return;
      if (triggerLoadedReconcile) {
        triggerLoadedReconcile();
        return;
      }
      reconcileDue = true;
      runInitialReconcile = true;
      void handle.ensureLoaded().catch((err: unknown) => {
        runInitialReconcile = false;
        reconcileDue = false;
        writeStderrLine(
          `qwen serve: extension generation reconciler bootstrap failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        bootstrapAttempts += 1;
        if (bootstrapAttempts < 3) scheduleBootstrap();
        else {
          // Only the backoff terminates; later HTTP traffic can still recover.
          bootstrapExhausted = true;
          writeStderrLine(
            'qwen serve: extension generation reconciler bootstrap stopped after 3 failed attempts; HTTP requests can retry.',
          );
        }
      });
    }, 30_000);
    bootstrapTimer.unref();
  };
  scheduleBootstrap();
  const stopReconciler = () => {
    reconcilerStopped = true;
    reconcileDue = false;
    if (bootstrapTimer) {
      clearTimeout(bootstrapTimer);
      bootstrapTimer = undefined;
    }
    stopLoadedReconciler?.();
    stopLoadedReconciler = undefined;
    triggerLoadedReconcile = undefined;
  };
  (
    app.locals as { stopExtensionGenerationReconciler?: () => void }
  ).stopExtensionGenerationReconciler = stopReconciler;
  return async () => {
    stopReconciler();
    await handle.stop();
  };
}

type WorkspaceVoiceRouteDeps = Parameters<
  typeof registerWorkspaceVoiceRoutes
>[1];
type WorkspaceQualifiedVoiceRouteDeps = Parameters<
  typeof registerWorkspaceQualifiedVoiceRoutes
>[1];

/** Lazily mounts primary and workspace-qualified Voice HTTP routes. */
export function mountLazyVoiceRoutes(
  app: Application,
  primaryDeps: WorkspaceVoiceRouteDeps,
  workspaceDeps: WorkspaceQualifiedVoiceRouteDeps,
): LazyRouteHandle {
  return mountLazyRoutes(app, {
    match: (req) =>
      /^\/(?:workspace|workspaces\/[^/]+)\/voice(?:\/|$)/i.test(req.path),
    register: async (router) => {
      const {
        registerWorkspaceVoiceRoutes,
        registerWorkspaceQualifiedVoiceRoutes,
      } = await import('../routes/workspace-voice.js');
      registerWorkspaceVoiceRoutes(router, primaryDeps);
      registerWorkspaceQualifiedVoiceRoutes(router, workspaceDeps);
    },
  });
}

const MAX_VOICE_COLD_BUFFER_BYTES = 1024 * 1024;

function rawDataByteLength(data: RawData): number {
  if (Buffer.isBuffer(data) || data instanceof ArrayBuffer) {
    return data.byteLength;
  }
  if (Array.isArray(data)) {
    let total = 0;
    for (const chunk of data) total += chunk.byteLength;
    return total;
  }
  return Buffer.byteLength(String(data));
}

/**
 * Lazily loads `voice-ws.ts` on the first WebSocket voice connection.
 * Buffers frames received while the dynamic import is in flight and aborts
 * attachment if the socket closes before the module resolves so neither early
 * `start` frames nor voice leases are lost.
 */
export function createLazyVoiceWsConnectionHandler(
  workspaceCwd: string,
  options: VoiceWsHandlerOptions,
): VoiceWsConnectionFn {
  let handlerPromise: Promise<VoiceWsConnectionFn> | undefined;
  const loadHandler = (): Promise<VoiceWsConnectionFn> => {
    if (!handlerPromise) {
      handlerPromise = import('../voice/voice-ws.js')
        .then(({ createVoiceWsConnectionHandler }) =>
          createVoiceWsConnectionHandler(workspaceCwd, options),
        )
        .catch((err) => {
          handlerPromise = undefined;
          throw err;
        });
    }
    return handlerPromise;
  };

  return (ws, req) => {
    const openState = ws.OPEN ?? 1;
    const closedState = ws.CLOSED ?? 3;
    const absorbUntilClose = () => {
      if (ws.readyState === closedState) return;
      const noopError = () => {};
      ws.on('error', noopError);
      ws.once('close', () => {
        ws.off('error', noopError);
      });
    };
    if (ws.readyState !== openState) {
      absorbUntilClose();
      return;
    }
    const buffered: Array<[RawData, boolean]> = [];
    let bufferedBytes = 0;
    let closedBeforeAttach = false;
    const onMessage = (data: RawData, isBinary: boolean) => {
      if (closedBeforeAttach) return;
      bufferedBytes += rawDataByteLength(data);
      if (bufferedBytes > MAX_VOICE_COLD_BUFFER_BYTES) {
        closedBeforeAttach = true;
        buffered.length = 0;
        if (ws.readyState === openState) {
          try {
            ws.close(1009, 'Message too big.');
          } catch {
            // Socket already closed.
          }
        }
        return;
      }
      buffered.push([data, isBinary]);
    };
    const onError = () => {
      closedBeforeAttach = true;
      buffered.length = 0;
    };
    const onClosed = () => {
      closedBeforeAttach = true;
      buffered.length = 0;
      ws.off('error', onError);
    };
    ws.on('message', onMessage);
    ws.once('close', onClosed);
    ws.on('error', onError);

    void loadHandler()
      .then((handler) => {
        ws.off('message', onMessage);
        if (closedBeforeAttach || ws.readyState !== openState) {
          buffered.length = 0;
          if (ws.readyState === closedState) {
            ws.off('close', onClosed);
            ws.off('error', onError);
          }
          return;
        }
        try {
          handler(ws, req);
        } finally {
          ws.off('close', onClosed);
          if (
            Number(ws.readyState) === closedState ||
            ws.listenerCount('error') > 1
          ) {
            ws.off('error', onError);
          } else {
            ws.once('close', () => {
              ws.off('error', onError);
            });
          }
        }
        const queued = buffered.splice(0);
        for (const [data, isBinary] of queued) {
          if (ws.readyState !== openState) break;
          ws.emit('message', data, isBinary);
        }
      })
      .catch(() => {
        ws.off('message', onMessage);
        buffered.length = 0;
        if (ws.readyState === openState) {
          try {
            ws.close(1011, 'Voice handler unavailable.');
          } catch {
            // Socket already closed.
          }
        }
        if (ws.readyState === closedState) {
          ws.off('close', onClosed);
          ws.off('error', onError);
        }
      });
  };
}

/** Lazily mounts `/remote-access` and creates `RemoteAccessService` on first hit. */
export function mountLazyRemoteAccessRoutes(
  app: Application,
  serviceOptions: Omit<RemoteAccessServiceOptions, 'app'>,
  routeDeps: Omit<RemoteAccessRouteDeps, 'service'>,
): LazyRouteHandle {
  return mountLazyRoutes(app, {
    match: (req) => /^\/remote-access(?:\/|$)/i.test(req.path),
    register: async (router) => {
      const [{ RemoteAccessService }, { registerRemoteAccessRoutes }] =
        await Promise.all([
          import('../remote-access.js'),
          import('../routes/remote-access.js'),
        ]);
      const service = new RemoteAccessService({ app, ...serviceOptions });
      app.locals['remoteAccessService'] = service;
      registerRemoteAccessRoutes(router, { ...routeDeps, service });
      // Fire-and-forget per the shutdown drain contract in run-qwen-serve.ts:
      // awaiting dispose() inside an app drain lets a wedged disable hang close.
      return () => {
        void service.dispose().catch(() => {});
      };
    },
  });
}

/**
 * Lazily mounts `/workspaces/:workspace/memory/import` while still kicking
 * startup recovery asynchronously, exposing `app.locals.stopMemoryImport`, and
 * draining in-flight recovery/import work on shutdown.
 */
export function mountLazyMemoryImportRoutes(
  app: Application,
  deps: MemoryImportRouteDeps,
): LazyRouteHandle {
  const handle = mountLazyRoutes(app, {
    match: (req) =>
      /^\/workspaces\/[^/]+\/memory\/import(?:\/|$)/i.test(req.path),
    register: async (router, stopSignal) => {
      const { mountMemoryImportRoutes } = await import('../memory-import.js');
      if (stopSignal.aborted) return;
      return mountMemoryImportRoutes(router, { ...deps, stopSignal });
    },
  });
  (app.locals as { stopMemoryImport?: () => void }).stopMemoryImport =
    handle.stopSync;
  void handle.ensureLoaded().catch((err: unknown) => {
    writeStderrLine(
      `qwen serve: memory-import recovery failed: ${String(err)}`,
    );
  });
  return handle;
}
