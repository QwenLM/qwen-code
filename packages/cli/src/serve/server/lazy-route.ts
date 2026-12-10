/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Application, Request, Router } from 'express';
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
import type { createVoiceWsConnectionHandler } from '../voice/voice-ws.js';
import type { RemoteAccessService } from '../remote-access.js';
import type { registerRemoteAccessRoutes } from '../routes/remote-access.js';

type VoiceWsHandlerOptions = Parameters<
  typeof createVoiceWsConnectionHandler
>[1];
type VoiceWsConnectionFn = ReturnType<typeof createVoiceWsConnectionHandler>;
type RemoteAccessServiceOptions = ConstructorParameters<
  typeof RemoteAccessService
>[0];
type RemoteAccessRouteDeps = Parameters<typeof registerRemoteAccessRoutes>[1];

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
   */
  register: (app: Application) => Promise<void | (() => void | Promise<void>)>;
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
  let stopped = false;

  const invokeStop = (): void | Promise<void> => {
    const fn = stopFn;
    stopFn = undefined;
    return fn?.();
  };

  const ensureLoaded = (): Promise<Router> => {
    if (!routerPromise) {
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
        );
        if (typeof cleanup === 'function') {
          stopFn = cleanup;
          if (stopped) {
            await invokeStop();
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
    stopped = true;
    const pending = routerPromise;
    if (pending) {
      await pending.catch(() => {});
    }
    await invokeStop();
  };

  const stopSync = (): void => {
    stopped = true;
    if (stopFn) {
      void Promise.resolve(invokeStop()).catch(() => {});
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
  let closed = false;

  const ensureProvider = (): Promise<RealWorkspaceSkillsStatusProvider> => {
    if (!providerPromise) {
      providerPromise = import('../workspace-skills-status.js')
        .then(({ createWorkspaceSkillsStatusProvider }) => {
          const provider = createWorkspaceSkillsStatusProvider(options);
          loadedProvider = provider;
          if (closed) {
            void provider.dispose?.().catch(() => {});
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

  getStatus.dispose = async () => {
    closed = true;
    const pending = providerPromise;
    if (pending) {
      await pending.catch(() => {});
    }
    await loadedProvider?.dispose?.();
  };

  return getStatus;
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

  let mountedPromise:
    | Promise<{
        router: Router;
        mounted: MountedHostedHarnessSubsystem;
      }>
    | undefined;
  const ensureMounted = () => {
    mountedPromise ??= import('../hosted-harness-mount.js').then(
      ({ mountHostedHarnessSubsystem }) => {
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
      },
    );
    return mountedPromise;
  };
  if (
    input.configuredWorkUrl !== undefined &&
    input.hostedHarness.instanceId !== undefined
  ) {
    void ensureMounted().catch(() => {});
  }
  const drainHostedHarness = async (): Promise<void> => {
    if (!mountedPromise) return;
    const { mounted } = await mountedPromise;
    if (mounted.drainHostedHarness) {
      await mounted.drainHostedHarness();
    } else {
      await mounted.stopHostedPackagePreparation?.();
      await mounted.stopHostedWorkPoll?.();
    }
  };
  app.use((req, res, next) => {
    if (req.path === '/capabilities' || req.path === '/health') {
      next();
      return;
    }
    ensureMounted()
      .then(({ router }) => {
        router(req, res, (err) => {
          if (err) next(err);
          else res.sendStatus(404);
        });
      })
      .catch(next);
  });
  return { drainHostedHarness };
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
  let bootstrapTimer: ReturnType<typeof setTimeout> | undefined;
  let runInitialReconcile = false;
  const handle = mountLazyRoutes(app, {
    match: (req) =>
      /^\/(?:workspace\/extensions|extensions|workspaces\/[^/]+\/extensions)(?:\/|$)/i.test(
        req.path,
      ),
    register: async (router) => {
      if (bootstrapTimer) {
        clearTimeout(bootstrapTimer);
        bootstrapTimer = undefined;
      }
      const { registerWorkspaceExtensionRoutes } = await import(
        '../routes/workspace-extensions.js'
      );
      return registerWorkspaceExtensionRoutes(router, {
        ...deps,
        runInitialReconcile,
        onReconcilerStop: (stop) => {
          if (reconcilerStopped) {
            stop();
          } else {
            stopLoadedReconciler = stop;
          }
        },
      });
    },
  });
  bootstrapTimer = setTimeout(() => {
    bootstrapTimer = undefined;
    if (reconcilerStopped) return;
    runInitialReconcile = true;
    void handle.ensureLoaded().catch(() => {});
  }, 30_000);
  bootstrapTimer.unref();
  (
    app.locals as { stopExtensionGenerationReconciler?: () => void }
  ).stopExtensionGenerationReconciler = () => {
    reconcilerStopped = true;
    if (bootstrapTimer) {
      clearTimeout(bootstrapTimer);
      bootstrapTimer = undefined;
    }
    stopLoadedReconciler?.();
    stopLoadedReconciler = undefined;
  };
  return handle.stop;
}

/** Lazily loads `voice-ws.ts` on the first WebSocket voice connection. */
export function createLazyVoiceWsConnectionHandler(
  workspaceCwd: string,
  options: VoiceWsHandlerOptions,
): VoiceWsConnectionFn {
  return (ws, req) => {
    void import('../voice/voice-ws.js')
      .then(({ createVoiceWsConnectionHandler }) =>
        createVoiceWsConnectionHandler(workspaceCwd, options)(ws, req),
      )
      .catch(() => {
        try {
          ws.close(1011, 'Voice handler unavailable.');
        } catch {
          // Socket already closed.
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
      return async () => {
        await service.dispose();
      };
    },
  });
}
