/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import type { PermissionPolicy } from '@qwen-code/acp-bridge';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { ChannelFactory } from '@qwen-code/acp-bridge/channel';
import { MAX_CHANNEL_CONTROL_WORKSPACES } from '@qwen-code/acp-bridge/channelControlTimeouts';
import type { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { resolveSessionRestoreTimeoutMs } from '@qwen-code/acp-bridge/sessionRestoreTimeout';
import type { StandbyChannelPool } from '@qwen-code/acp-bridge/standbyChannelPool';
import {
  getServeProtocolVersions,
  type ServeFeature,
} from '../capabilities.js';
import { positiveFiniteOrNull } from '../daemon-status.js';
import type { WorkspaceRuntimeProvenance } from '../managed-scratch-workspace.js';
import type {
  PendingDirectBindRequest,
  StandbyBindStateReader,
} from '../routes/standby-control.js';
import {
  formatStandbyCapabilitiesFeatures,
  PR1_STANDBY_CAPABILITY_FLAGS,
} from '../standby-capabilities.js';
import {
  CAPABILITIES_SCHEMA_VERSION,
  type CapabilitiesEnvelope,
  type ServeOptions,
} from '../types.js';
import { workspaceRegistrationId } from '../workspace-registration-store.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

export interface BuildBootstrapCapabilitiesInput {
  opts: ServeOptions;
  boundWorkspace: string;
  primaryWorkspaceTrusted?: boolean;
  qwenCodeVersion?: string;
  serveFeatures: ReadonlyArray<ServeFeature | string>;
  permissionPolicy: PermissionPolicy | undefined;
  shell: CapabilitiesEnvelope['shell'];
  advertisedMaxSessions: (value: number | undefined) => number | null;
  advertisedMaxPendingPromptsPerSession: (
    value: number | undefined,
  ) => number | null;
}

export function buildBootstrapCapabilities(
  input: BuildBootstrapCapabilitiesInput,
): CapabilitiesEnvelope {
  const standbyOnly = input.opts.standbyOnly === true;
  return {
    v: CAPABILITIES_SCHEMA_VERSION,
    sessionCloseRequireIdle: true,
    inboxPrTasksAvailable: false,
    protocolVersions: getServeProtocolVersions(),
    ...(input.qwenCodeVersion
      ? { qwenCodeVersion: input.qwenCodeVersion }
      : {}),
    shell: input.shell,
    mode: input.opts.mode,
    features: standbyOnly
      ? formatStandbyCapabilitiesFeatures(
          input.serveFeatures,
          PR1_STANDBY_CAPABILITY_FLAGS,
        )
      : ([...input.serveFeatures] as ServeFeature[]),
    modelServices: [],
    workspaceCwd: input.boundWorkspace,
    ...(standbyOnly
      ? {
          workspaces: [
            {
              id: workspaceRegistrationId(input.boundWorkspace),
              cwd: input.boundWorkspace,
              primary: true,
              trusted: input.primaryWorkspaceTrusted === true,
            },
          ],
        }
      : {}),
    transports: ['rest'],
    policy: { permission: input.permissionPolicy ?? 'first-responder' },
    limits: {
      maxRegisteredWorkspaces: input.opts.maxRegisteredWorkspaces,
      maxChannelControlWorkspaces: MAX_CHANNEL_CONTROL_WORKSPACES,
      ...(input.opts.maxTotalSessions !== undefined
        ? {
            maxSessionsPerWorkspace: input.advertisedMaxSessions(
              input.opts.maxSessions,
            ),
            maxTotalSessions: positiveFiniteOrNull(input.opts.maxTotalSessions),
          }
        : {}),
      maxPendingPromptsPerSession: input.advertisedMaxPendingPromptsPerSession(
        input.opts.maxPendingPromptsPerSession,
      ),
      sessionRestoreTimeoutMs: resolveSessionRestoreTimeoutMs(input.opts),
    },
  };
}

export function createCachedBootstrapTrustReader(
  readTrusted: () => Promise<boolean>,
): () => Promise<boolean> {
  let cached: Promise<boolean> | undefined;
  return () => (cached ??= readTrusted().catch(() => false));
}

export interface ServeStandbyRuntimeBridge {
  getStandbyPoolOptions(
    opts: ServeOptions,
    shouldPreheat: boolean,
    pinnedExecutionSandbox: unknown,
  ): {
    enabled: boolean;
    standbyOnly: boolean;
    standbyPoolSize?: number;
    standbyReplenish?: ServeOptions['standbyReplenish'];
    hasLiveBoundChild: () => boolean;
  };
  getChannelFactoryOptions(standbyPool: StandbyChannelPool | undefined): {
    standbyPool?: StandbyChannelPool;
    consumeDirectBindRequest?: (
      workspaceCwd: string,
    ) => PendingDirectBindRequest | undefined;
  };
  wrapPrimaryChannelFactory(
    inner: ChannelFactory,
    primaryWorkspaceCwd: string,
    getExpectedRuntime?: () => WorkspaceRuntime | undefined,
  ): ChannelFactory;
  bindLiveChildCheck(
    processRegistry: ProcessRegistry,
    standbyPool: StandbyChannelPool | undefined,
    workspaceRegistry: WorkspaceRegistry,
  ): void;
  assertProvenanceAllowed(provenance: WorkspaceRuntimeProvenance): void;
  isBoundWorkspaceCwd(cwd: string): boolean;
  getServeAppDeps(
    standbyPool: StandbyChannelPool | undefined,
    disposeUnpublishedWorkspaceRuntime: (
      runtime: WorkspaceRuntime,
    ) => Promise<void>,
  ): {
    disposeUnpublishedWorkspaceRuntime: (
      runtime: WorkspaceRuntime,
    ) => Promise<void>;
    standbyPool?: StandbyChannelPool;
    registerPendingDirectBind: (
      canonicalWorkspaceCwd: string,
      request: PendingDirectBindRequest,
    ) => () => void;
    onStandbyBindStateReady: (reader: StandbyBindStateReader) => void;
  };
}

export function createServeStandbyRuntimeBridge(
  standbyOnly: boolean,
): ServeStandbyRuntimeBridge {
  const pendingDirectBinds = new Map<string, PendingDirectBindRequest>();
  let standbyBindStateRef: StandbyBindStateReader | undefined;
  let hasLiveBoundChildRef: () => boolean = () => false;

  const registerPendingDirectBind = (
    canonicalWorkspaceCwd: string,
    request: PendingDirectBindRequest,
  ): (() => void) => {
    pendingDirectBinds.set(canonicalWorkspaceCwd, request);
    return () => {
      if (pendingDirectBinds.get(canonicalWorkspaceCwd) === request) {
        pendingDirectBinds.delete(canonicalWorkspaceCwd);
      }
    };
  };

  return {
    getStandbyPoolOptions(opts, shouldPreheat, pinnedExecutionSandbox) {
      return {
        enabled: (shouldPreheat || standbyOnly) && !pinnedExecutionSandbox,
        standbyOnly,
        ...(opts.standbyPoolSize !== undefined
          ? { standbyPoolSize: opts.standbyPoolSize }
          : {}),
        ...(opts.standbyReplenish !== undefined
          ? { standbyReplenish: opts.standbyReplenish }
          : {}),
        hasLiveBoundChild: () => hasLiveBoundChildRef(),
      };
    },
    getChannelFactoryOptions(standbyPool) {
      return {
        ...(standbyPool ? { standbyPool } : {}),
        consumeDirectBindRequest: (workspaceCwd: string) => {
          const pending = pendingDirectBinds.get(workspaceCwd);
          if (pending) {
            pendingDirectBinds.delete(workspaceCwd);
          }
          return pending;
        },
      };
    },
    wrapPrimaryChannelFactory(inner, primaryWorkspaceCwd, getExpectedRuntime) {
      if (!standbyOnly) return inner;
      return async (workspaceCwd, overrides, signal, startup) => {
        const latch = standbyBindStateRef?.beginPrimarySpawnLatch(
          primaryWorkspaceCwd,
          getExpectedRuntime,
        );
        const releaseDirectBind =
          latch && !pendingDirectBinds.has(workspaceCwd)
            ? registerPendingDirectBind(workspaceCwd, {
                standbyOnlyLightweightBootstrap: true,
              })
            : undefined;
        try {
          if (latch && startup) {
            startup.onStartupSettled = (outcome) => {
              if (outcome.ok) {
                latch.commit(outcome.channel.pid);
              } else {
                latch.rollback(outcome.error);
              }
            };
            return await inner(workspaceCwd, overrides, signal, startup);
          }
          try {
            const channel = await inner(
              workspaceCwd,
              overrides,
              signal,
              startup,
            );
            latch?.commit(channel.pid);
            return channel;
          } catch (error) {
            latch?.rollback(error);
            throw error;
          }
        } finally {
          releaseDirectBind?.();
        }
      };
    },
    bindLiveChildCheck(processRegistry, standbyPool, workspaceRegistry) {
      hasLiveBoundChildRef = () =>
        processRegistry.committedProcessCount >
          (standbyPool?.standbyOwnedProcessCount ?? 0) ||
        workspaceRegistry
          .listManaged()
          .some((entry) => entry.bridge.isChannelLive?.() === true);
    },
    assertProvenanceAllowed(provenance) {
      if (provenance === 'standby-bound' && !standbyOnly) {
        throw new Error(
          'Standby-bound runtime provenance is only available in --standby-only mode',
        );
      }
    },
    isBoundWorkspaceCwd: (cwd) =>
      standbyBindStateRef?.isBoundWorkspaceCwd(cwd) === true,
    getServeAppDeps(standbyPool, disposeUnpublishedWorkspaceRuntime) {
      return {
        disposeUnpublishedWorkspaceRuntime,
        ...(standbyPool ? { standbyPool } : {}),
        registerPendingDirectBind,
        onStandbyBindStateReady: (reader) => {
          standbyBindStateRef = reader;
        },
      };
    },
  };
}

export function createUnpublishedWorkspaceRuntimeDisposer(deps: {
  runtimeCleanupPromises: WeakMap<WorkspaceRuntime, Promise<void>>;
  getCoordinator: (
    runtime: WorkspaceRuntime,
  ) => { dispose(): void } | undefined;
  getSubSessionStopper: (
    runtime: WorkspaceRuntime,
  ) => ((reason?: 'workspace_stopped') => void | Promise<void>) | undefined;
  shutdownBridges: WeakSet<AcpSessionBridge>;
  stopUnpublishedBridge: (
    bridge: AcpSessionBridge,
    reason?: 'workspace_removed',
  ) => Promise<boolean>;
  removeArrayValue: <T>(values: T[], value: T) => void;
  subSessionStoppers: Array<() => void | Promise<void>>;
  runtimeBridges: AcpSessionBridge[];
  internalRuntimeBridgesForCleanup: AcpSessionBridge[];
  runtimeReleases: WeakMap<WorkspaceRuntime, () => void>;
}): (unpublished: WorkspaceRuntime) => Promise<void> {
  return (unpublished) => {
    const existing = deps.runtimeCleanupPromises.get(unpublished);
    if (existing) return existing;
    const cleanup = (async () => {
      unpublished.generationGuard?.close();
      deps.getCoordinator(unpublished)?.dispose();
      const stopSubSessions = deps.getSubSessionStopper(unpublished);
      try {
        await stopSubSessions?.('workspace_stopped');
      } catch {
        // Continue to bridge teardown.
      }
      let bridgeStopped = false;
      try {
        if (deps.shutdownBridges.has(unpublished.bridge)) {
          bridgeStopped = true;
        } else {
          bridgeStopped = await deps.stopUnpublishedBridge(
            unpublished.bridge,
            'workspace_removed',
          );
        }
      } finally {
        if (bridgeStopped) {
          if (stopSubSessions) {
            deps.removeArrayValue(deps.subSessionStoppers, stopSubSessions);
          }
          deps.removeArrayValue(deps.runtimeBridges, unpublished.bridge);
          deps.removeArrayValue(
            deps.internalRuntimeBridgesForCleanup,
            unpublished.bridge,
          );
          deps.shutdownBridges.add(unpublished.bridge);
          deps.runtimeReleases.get(unpublished)?.();
          deps.runtimeReleases.delete(unpublished);
        }
      }
    })();
    deps.runtimeCleanupPromises.set(unpublished, cleanup);
    void cleanup.catch(() => {
      if (deps.runtimeCleanupPromises.get(unpublished) === cleanup) {
        deps.runtimeCleanupPromises.delete(unpublished);
      }
    });
    return cleanup;
  };
}

export async function completeRuntimeWithStandbyWarmup(
  standbyOnly: boolean,
  managedStandbyPool: StandbyChannelPool | undefined,
  completeRuntimeStartup: () => Promise<void>,
): Promise<void> {
  if (standbyOnly) {
    // Start standby warmup before publishing runtimeApp so early
    // /runtime/ensure or /qwen/control/standby/bind calls see an
    // already-warming slot without racing.
    managedStandbyPool?.scheduleInitialWarmup();
  }
  await completeRuntimeStartup();
  if (!standbyOnly) {
    // Arm only once startup is proven. A failed readiness path already
    // killed the pool, and a disposed pool ignores this call.
    managedStandbyPool?.scheduleInitialWarmup();
  }
}

interface SealableStandbyBindHandle {
  sealAndWait?: () => Promise<void>;
}

export interface StandbyBindDrainState {
  readonly handle: SealableStandbyBindHandle | undefined;
  readonly wait: Promise<void> | undefined;
}

export function beginStandbyBindDrain(
  initiallyMountedApp: Application | undefined,
): StandbyBindDrainState {
  const handle = initiallyMountedApp?.locals?.['standbyBindHandle'] as
    | SealableStandbyBindHandle
    | undefined;
  return {
    handle,
    wait: handle?.sealAndWait?.(),
  };
}

export async function finishStandbyBindDrain(
  initial: StandbyBindDrainState,
  appForCleanup: Application | undefined,
): Promise<void> {
  const currentHandle = appForCleanup?.locals?.['standbyBindHandle'] as
    | SealableStandbyBindHandle
    | undefined;
  await initial.wait;
  if (currentHandle !== initial.handle) {
    await currentHandle?.sealAndWait?.();
  }
}
