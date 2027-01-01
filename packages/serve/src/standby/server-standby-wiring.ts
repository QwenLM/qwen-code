/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import type { StandbyChannelPool } from '@qwen-code/acp-bridge/standbyChannelPool';
import type { LoadCompiledExtensionCatalogOptions } from '@qwen-code/qwen-code-core/extension/compiled-extension-catalog.js';
import type { ExecutionSandboxSettings } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import type { ChannelDeliveryAuthorizationStore } from '../channel-delivery-authorization.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type { WorkspaceRuntimeProvenance } from '../managed-scratch-workspace.js';
import {
  registerStandbyControlRoutes,
  type PendingDirectBindRequest,
  type StandbyBindStateReader,
} from '../routes/standby-control.js';
import {
  registerCompiledIndexControlRoutes,
  type CompiledIndexControlHandle,
} from './compiled-index-control.js';
import {
  registerBootstrapAndPromptRoutes,
  type BootstrapAndPromptHandle,
  type FusedAttemptTurnLookupHandler,
} from './bootstrap-and-prompt.js';
import type { WorkspaceManagementHandle } from '../routes/workspace-management.js';
import type { StandbyPrimaryReadinessProvider } from '../routes/workspace-runtime.js';
import type { ServeAppLifecycleController } from '../serve-app-lifecycle.js';
import type { SendBridgeError } from '../server/error-response.js';
import { safeBody } from '../server/request-helpers.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import type { ServeOptions } from '../types.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

export interface ServeAppStandbyDeps {
  disposeUnpublishedWorkspaceRuntime?: (
    runtime: WorkspaceRuntime,
  ) => Promise<void>;
  standbyPool?: StandbyChannelPool;
  registerPendingDirectBind?: (
    canonicalWorkspaceCwd: string,
    request: PendingDirectBindRequest,
  ) => () => void;
  onStandbyBindStateReady?: (reader: StandbyBindStateReader) => void;
  worktreeRetentionInitialDelayMs?: number;
  compiledIndexCatalogOptions?: LoadCompiledExtensionCatalogOptions;
  fusedAttemptTurnLookupWaitMs?: number;
}

export interface ServerStandbyWiring {
  readonly isBoundWorkspace: (workspaceCwd: string) => boolean;
  readonly isPinnedWorkspace: (workspaceCwd: string) => boolean;
  readonly capabilitiesRouteOptions: {
    standbyOnly: boolean;
    isStandbyBoundWorkspace: (workspaceCwd: string) => boolean;
  };
  readonly runtimeRouteOptions: {
    standbyPrimaryReadiness?: StandbyPrimaryReadinessProvider;
  };
  readonly lifecycleRouteOptions: {
    beforePrimaryChildReload?: (runtime: WorkspaceRuntime) => Promise<void>;
  };
  readonly sessionRouteOptions: {
    handleFusedAttemptTurnLookup?: FusedAttemptTurnLookupHandler;
  };
  mountControl(
    app: Application,
    workspaceManagementHandle: WorkspaceManagementHandle,
    serveAppLifecycle: ServeAppLifecycleController,
  ): void;
  shouldSkipScheduledKeepalive(runtime: WorkspaceRuntime): boolean;
  sealAndWait(): Promise<void>;
}

export function createServerStandbyWiring(params: {
  enabled: boolean;
  deps: ServeAppStandbyDeps & {
    liveConversationWorkspace?: { readonly rootPath: string };
    channelDeliveryAuthorizations?: ChannelDeliveryAuthorizationStore;
    executionSandbox?: ExecutionSandboxSettings;
    createWorkspaceRuntime?: (
      cwd: string,
      options: { provenance: WorkspaceRuntimeProvenance; trusted?: boolean },
    ) => Promise<WorkspaceRuntime>;
  };
  opts?: Pick<ServeOptions, 'promptDeadlineMs'>;
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator?: SessionArchiveCoordinator;
  requestedSessionIdAdmission?: RequestedSessionIdAdmission;
  sendBridgeError?: SendBridgeError;
  onFirstTurnSettled?: () => void;
  isClosing: () => boolean;
  daemonLog?: DaemonLogger;
}): ServerStandbyWiring {
  const { enabled, deps, workspaceRegistry, isClosing, daemonLog } = params;
  const standbyBindStateRef: { current?: StandbyBindStateReader } = {};
  let mountedStandbyBindState: StandbyBindStateReader | undefined;
  let mountedCompiledIndexHandle: CompiledIndexControlHandle | undefined;
  let mountedBootstrapHandle: BootstrapAndPromptHandle | undefined;

  const isBoundWorkspace = (workspaceCwd: string): boolean =>
    standbyBindStateRef.current?.isBoundWorkspaceCwd(workspaceCwd) === true;
  const isPinnedWorkspace = (workspaceCwd: string): boolean =>
    standbyBindStateRef.current?.isPinnedWorkspaceCwd(workspaceCwd) === true;

  const isStandbyPrimaryReady = (): boolean =>
    standbyBindStateRef.current?.isBound() === true ||
    deps.standbyPool?.snapshot().state === 'ready' ||
    standbyBindStateRef.current?.isBindingFromReadyPool() === true;

  const canStandbyPrimaryBecomeReady = (afterWait = false): boolean => {
    if (isStandbyPrimaryReady()) return true;
    if (standbyBindStateRef.current?.isBinding() === true) return true;
    const snap = deps.standbyPool?.snapshot();
    if (!snap || snap.state === 'disposed' || snap.circuitOpen) return false;
    return afterWait ? snap.state === 'warming' : true;
  };

  const primaryReadiness: StandbyPrimaryReadinessProvider | undefined = enabled
    ? {
        isVirtualActive: (workspaceCwd: string) =>
          !isBoundWorkspace(workspaceCwd),
        isReady: isStandbyPrimaryReady,
        canBecomeReady: canStandbyPrimaryBecomeReady,
        waitForReady: async (timeoutMs: number) => {
          if (isStandbyPrimaryReady()) return true;
          const ac = new AbortController();
          let bindTimer: NodeJS.Timeout | undefined;
          const waiters: Array<Promise<boolean>> = [];
          if (deps.standbyPool) {
            waiters.push(deps.standbyPool.waitForReady(timeoutMs, ac.signal));
          }
          if (standbyBindStateRef.current?.isBinding() === true) {
            waiters.push(
              new Promise<boolean>((resolve) => {
                const onAbort = () => {
                  clearTimeout(bindTimer);
                  resolve(false);
                };
                ac.signal.addEventListener('abort', onAbort, { once: true });
                bindTimer = setTimeout(() => {
                  ac.signal.removeEventListener('abort', onAbort);
                  resolve(false);
                }, timeoutMs);
                bindTimer.unref();
                void standbyBindStateRef.current?.waitForInFlightBind().then(
                  (bound) => {
                    clearTimeout(bindTimer);
                    ac.signal.removeEventListener('abort', onAbort);
                    resolve(bound);
                  },
                  () => {
                    clearTimeout(bindTimer);
                    ac.signal.removeEventListener('abort', onAbort);
                    resolve(false);
                  },
                );
              }),
            );
          }
          if (waiters.length === 0) return isStandbyPrimaryReady();
          try {
            if (waiters.length === 1) {
              const ready = await waiters[0]!;
              return ready || isStandbyPrimaryReady();
            }
            const ready = await new Promise<boolean>((resolve) => {
              let remaining = waiters.length;
              let settled = false;
              for (const waiter of waiters) {
                void waiter.then(
                  (ok) => {
                    if (settled) return;
                    if (ok || isStandbyPrimaryReady()) {
                      settled = true;
                      resolve(true);
                      return;
                    }
                    remaining -= 1;
                    if (remaining === 0) {
                      settled = true;
                      resolve(isStandbyPrimaryReady());
                    }
                  },
                  () => {
                    if (settled) return;
                    remaining -= 1;
                    if (remaining === 0) {
                      settled = true;
                      resolve(isStandbyPrimaryReady());
                    }
                  },
                );
              }
            });
            return ready || isStandbyPrimaryReady();
          } finally {
            ac.abort();
            clearTimeout(bindTimer);
          }
        },
      }
    : undefined;

  const beforePrimaryChildReload = enabled
    ? async (runtime: WorkspaceRuntime) => {
        if (
          !runtime.primary ||
          (runtime.bridge.isWorkspaceControlLive?.() ??
            runtime.bridge.isChannelLive?.()) === true
        ) {
          return;
        }
        await standbyBindStateRef.current?.bindPrimaryWorkspaceLazily(runtime);
      }
    : undefined;

  return {
    isBoundWorkspace,
    isPinnedWorkspace,
    capabilitiesRouteOptions: {
      standbyOnly: enabled,
      isStandbyBoundWorkspace: isPinnedWorkspace,
    },
    runtimeRouteOptions: primaryReadiness
      ? { standbyPrimaryReadiness: primaryReadiness }
      : {},
    lifecycleRouteOptions: beforePrimaryChildReload
      ? { beforePrimaryChildReload }
      : {},
    sessionRouteOptions: enabled
      ? {
          handleFusedAttemptTurnLookup: (req, res, next) => {
            if (mountedBootstrapHandle) {
              mountedBootstrapHandle.handleFusedAttemptTurnLookup(
                req,
                res,
                next,
              );
            } else {
              next();
            }
          },
        }
      : {},
    mountControl(app, workspaceManagementHandle, serveAppLifecycle) {
      if (!enabled) return;
      const reportDiagnostic = (line: string) => {
        if (daemonLog) {
          daemonLog.error(line);
        } else {
          writeStderrLine(line);
        }
      };
      if (
        params.archiveCoordinator &&
        params.requestedSessionIdAdmission &&
        params.sendBridgeError
      ) {
        const bootstrapHandle = registerBootstrapAndPromptRoutes(app, {
          workspaceRegistry,
          archiveCoordinator: params.archiveCoordinator,
          requestedSessionIdAdmission: params.requestedSessionIdAdmission,
          sendBridgeError: params.sendBridgeError,
          daemonLog,
          promptDeadlineMs: params.opts?.promptDeadlineMs,
          channelDeliveryAuthorizations: deps.channelDeliveryAuthorizations,
          executionSandbox: deps.executionSandbox,
          onFirstTurnSettled: params.onFirstTurnSettled,
          isClosing,
          fusedAttemptTurnLookupWaitMs: deps.fusedAttemptTurnLookupWaitMs,
        });
        mountedBootstrapHandle = bootstrapHandle;
        serveAppLifecycle.addAppDrain(() => bootstrapHandle.sealAndWait());
      }
      const compiledIndexHandle = registerCompiledIndexControlRoutes(app, {
        workspaceRegistry,
        safeBody,
        isClosing,
        onDiagnosticLine: reportDiagnostic,
        catalogOptions: deps.compiledIndexCatalogOptions,
        waitForInFlightBind: () =>
          standbyBindStateRef.current?.waitForInFlightBind() ??
          Promise.resolve(false),
      });
      mountedCompiledIndexHandle = compiledIndexHandle;
      serveAppLifecycle.addAppDrain(() => compiledIndexHandle.sealAndWait());
      const standbyBindState = registerStandbyControlRoutes(app, {
        workspaceRegistry,
        safeBody,
        ...(deps.liveConversationWorkspace
          ? {
              reservedWorkspaceRoots: [deps.liveConversationWorkspace.rootPath],
            }
          : {}),
        isClosing,
        isStandbyPoolReady: () =>
          deps.standbyPool?.snapshot().state === 'ready',
        onDiagnosticLine: reportDiagnostic,
        createWorkspaceRuntime: deps.createWorkspaceRuntime,
        disposeUnpublishedRuntime: deps.disposeUnpublishedWorkspaceRuntime,
        publishStandbyBoundRuntime:
          workspaceManagementHandle.publishStandbyBoundRuntime,
        registerPendingDirectBind: deps.registerPendingDirectBind,
        onPrimaryWorkspaceBound: (primaryRuntime) => {
          if (isClosing()) return;
          const startKeepalive = app.locals[
            'startScheduledTaskKeepaliveForWorkspace'
          ] as
            | ((runtime: WorkspaceRuntime, initialDelayMs?: number) => void)
            | undefined;
          startKeepalive?.(
            primaryRuntime,
            deps.worktreeRetentionInitialDelayMs,
          );
        },
        getActiveCompiledIndexState: () =>
          compiledIndexHandle.getActiveCompiledIndexState(),
      });
      mountedStandbyBindState = standbyBindState;
      standbyBindStateRef.current = standbyBindState;
      serveAppLifecycle.addAppDrain(() => standbyBindState.sealAndWait());
      const compositeStandbyHandle: StandbyBindStateReader = {
        ...standbyBindState,
        sealAndWait: async () => {
          await Promise.all([
            standbyBindState.sealAndWait(),
            compiledIndexHandle.sealAndWait(),
            mountedBootstrapHandle?.sealAndWait(),
          ]);
        },
      };
      (
        app.locals as { standbyBindHandle?: StandbyBindStateReader }
      ).standbyBindHandle = compositeStandbyHandle;
      deps.onStandbyBindStateReady?.(standbyBindState);
    },
    shouldSkipScheduledKeepalive(runtime) {
      return (
        enabled && runtime.primary && !isBoundWorkspace(runtime.workspaceCwd)
      );
    },
    async sealAndWait() {
      await Promise.all([
        mountedStandbyBindState?.sealAndWait(),
        mountedCompiledIndexHandle?.sealAndWait(),
        mountedBootstrapHandle?.sealAndWait(),
      ]);
    },
  };
}
