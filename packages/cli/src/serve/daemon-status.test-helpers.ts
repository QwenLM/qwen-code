/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import type { WorkspaceRegistry } from './workspace-registry.js';
import type { AcpHttpHandle, AcpHttpSnapshot } from './acp-http/index.js';
import type {
  AcpSessionBridge,
  BridgeDaemonStatusSnapshot,
} from './acp-session-bridge.js';
import { DeviceFlowRegistry } from './auth/device-flow.js';
import type { BuildDaemonStatusOptions } from './daemon-status.js';
import type { ChannelWorkerSnapshot } from './channel-worker-supervisor.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';
import type { HostMemorySnapshot } from './host-memory-monitor.js';
import type { RateLimiterInstance, RateLimitTier } from './rate-limit.js';
import type { DaemonWorkspaceService } from './workspace-service/index.js';
import type { DaemonLogger } from './daemon-logger.js';
import type { LoadAdmissionSnapshot } from './load-admission.js';
import { registerDaemonStatusRoutes } from './routes/daemon-status.js';

export const BASE_WORKSPACE = '/work/status';

export const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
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
};

interface MakeOptionsInput {
  bridgeSnapshot?: BridgeDaemonStatusSnapshot;
  acpSnapshot?: ReturnType<AcpHttpHandle['registry']['getSnapshot']>;
  acpAggregate?: AcpHttpSnapshot;
  rateLimitHits?: Record<RateLimitTier, number>;
  rateLimitEnabled?: boolean;
  mcpStatus?: unknown;
  toolsStatus?: unknown;
  hooksStatus?: unknown;
  extensionsStatus?: unknown;
  channelWorkerSnapshot?: ChannelWorkerSnapshot;
  perfSnapshot?: {
    eventLoop: { meanMs: number; p50Ms: number; p99Ms: number; maxMs: number };
    promptQueueWait: {
      count: number;
      meanMs: number;
      maxMs: number;
      lastMs: number | null;
    };
    pipe: {
      inbound: { count: number; totalBytes: number; maxBytes: number };
      outbound: { count: number; totalBytes: number; maxBytes: number };
    };
  };
  activePromptCount?: number;
  pendingPromptTotal?: number;
  lastActivityAt?: number | null;
  totalAdmissionLiveCount?: number;
  totalAdmissionInFlight?: number;
  loadAdmissionSnapshot?: LoadAdmissionSnapshot;
  diskSpaceSnapshot?: DiskSpaceSnapshot;
  hostMemorySnapshot?: HostMemorySnapshot;
  daemonLog?: DaemonLogger;
  writerIdleTimeoutMs?: number;
}

export function makeOptions(
  input: MakeOptionsInput = {},
): BuildDaemonStatusOptions {
  const registry = new DeviceFlowRegistry({
    events: { publish: () => {} },
    resolveProvider: () => undefined,
    scheduleInterval: () => fakeInterval(),
    clearScheduledInterval: () => {},
  });
  const bridge = {
    getDaemonStatusSnapshot: () => input.bridgeSnapshot ?? BASE_BRIDGE_SNAPSHOT,
    getWorkspaceToolsStatus: async () =>
      input.toolsStatus ?? okStatus({ tools: [] }),
    activePromptCount: input.activePromptCount ?? 0,
    pendingPromptTotal: input.pendingPromptTotal,
    lastActivityAt: input.lastActivityAt ?? null,
  } as unknown as AcpSessionBridge;
  const workspace = {
    getWorkspaceMcpStatus: async () =>
      input.mcpStatus ?? okStatus({ servers: [] }),
    getWorkspaceSkillsStatus: async () => okStatus({ skills: [] }),
    getWorkspaceProvidersStatus: async () => okStatus({ providers: [] }),
    getWorkspaceEnvStatus: async () => okStatus({ cells: [] }),
    getWorkspacePreflightStatus: async () => okStatus({ cells: [] }),
    getWorkspaceHooksStatus: async () =>
      input.hooksStatus ?? okStatus({ hooks: [], events: {} }),
    getWorkspaceExtensionsStatus: async () =>
      input.extensionsStatus ?? okStatus({ extensions: [] }),
  } as unknown as DaemonWorkspaceService;

  return {
    opts: {
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
      rateLimit: input.rateLimitEnabled,
      writerIdleTimeoutMs: input.writerIdleTimeoutMs,
    },
    boundWorkspace: BASE_WORKSPACE,
    bridge,
    workspace,
    qwenCodeVersion: 'test',
    daemonLog: input.daemonLog,
    ...(input.acpSnapshot
      ? {
          acpHandle: {
            registry: { getSnapshot: () => input.acpSnapshot },
            getSnapshot: () =>
              input.acpAggregate ?? {
                connectionCount: input.acpSnapshot!.connectionCount,
                connectionStreams: input.acpSnapshot!.connectionStreams,
                sessionStreams: input.acpSnapshot!.sessionStreams,
                sseStreams: input.acpSnapshot!.sseStreams,
                wsStreams: input.acpSnapshot!.wsStreams,
                pendingClientRequests: input.acpSnapshot!.pendingClientRequests,
                bufferedConnectionFrames:
                  input.acpSnapshot!.bufferedConnectionFrames,
                bufferedSessionFrames: input.acpSnapshot!.bufferedSessionFrames,
                pendingDeliveryFrames: input.acpSnapshot!.pendingDeliveryFrames,
                preAttach: {
                  usedFrames: input.acpSnapshot!.preAttachOwnedFrames,
                  usedBytes: input.acpSnapshot!.preAttachOwnedBytes,
                  pendingDeliveryFrames:
                    input.acpSnapshot!.pendingDeliveryFrames,
                  highWaterFrames: input.acpSnapshot!.preAttachOwnedFrames,
                  highWaterBytes: input.acpSnapshot!.preAttachOwnedBytes,
                  guardFailures: input.acpSnapshot!.preAttachGuardFailures,
                },
                mounts: [
                  {
                    workspaceId: null,
                    primary: true,
                    connectionCount: input.acpSnapshot!.connectionCount,
                    wsStreams: input.acpSnapshot!.wsStreams,
                    preAttachGuardFailures:
                      input.acpSnapshot!.preAttachGuardFailures,
                  },
                ],
                connections: [],
              },
          } as unknown as AcpHttpHandle,
        }
      : {}),
    ...(input.rateLimitHits
      ? { rateLimiter: makeRateLimiter(input.rateLimitHits) }
      : {}),
    getRestSseActive: () => 0,
    getStreamOccupancy: () => ({
      total: 0,
      bySurface: {
        restEvents: 0,
        agentEvents: 0,
        generation: 0,
        artifactLibrary: 0,
        hostedEvents: 0,
        acpSse: 0,
        acpWs: 0,
        daemonLink: 0,
        sessionSearch: 0,
      },
      byListener: { primary: 0, 'local-control': 0, 'remote-access': 0 },
    }),
    features: ['health', 'daemon_status'],
    protocolVersions: { current: 'v1', supported: ['v1'] },
    supportedDeviceFlowProviders: ['qwen-oauth'],
    deviceFlowRegistry: registry,
    sessionShellCommandEnabled: false,
    ...(input.channelWorkerSnapshot
      ? { getChannelWorkerSnapshot: () => input.channelWorkerSnapshot! }
      : {}),
    ...(input.perfSnapshot
      ? { getPerfSnapshot: () => input.perfSnapshot! }
      : {}),
    ...(input.totalAdmissionInFlight === undefined
      ? {}
      : {
          getTotalSessionAdmissionSnapshot: () => ({
            liveCount:
              input.totalAdmissionLiveCount ??
              (input.bridgeSnapshot ?? BASE_BRIDGE_SNAPSHOT).sessionCount,
            inFlight: input.totalAdmissionInFlight!,
          }),
        }),
    ...(input.loadAdmissionSnapshot
      ? { getLoadAdmissionSnapshot: () => input.loadAdmissionSnapshot! }
      : {}),
    ...(input.diskSpaceSnapshot
      ? { getDiskSpaceSnapshot: () => input.diskSpaceSnapshot! }
      : {}),
    ...(input.hostMemorySnapshot
      ? { getHostMemorySnapshot: () => input.hostMemorySnapshot! }
      : {}),
  };
}

export function okStatus(
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return {
    v: 1,
    workspaceCwd: BASE_WORKSPACE,
    initialized: true,
    ...extra,
  };
}

function makeRateLimiter(
  hits: Record<RateLimitTier, number>,
): RateLimiterInstance {
  const middleware: RequestHandler = (_req, _res, next) => next();
  return {
    middleware,
    checkRate: () => true,
    reset: () => {},
    setDraining: () => {},
    dispose: () => {},
    getHitCounts: () => hits,
  };
}

function fakeInterval(): ReturnType<typeof setInterval> {
  return {
    ref: () => {},
    unref: () => {},
  } as unknown as ReturnType<typeof setInterval>;
}

export function captureStatusRoute(base = makeOptions()) {
  let routeHandler:
    | ((req: Request, res: Response) => Promise<void>)
    | undefined;
  const app = {
    get: (_path: string, handler: typeof routeHandler) => {
      routeHandler = handler;
    },
  } as unknown as Application;
  registerDaemonStatusRoutes(app, {
    opts: base.opts,
    boundWorkspace: base.boundWorkspace,
    bridge: base.bridge,
    workspaceRegistry: {
      list: () => [],
      listAll: () => [],
    } as unknown as WorkspaceRegistry,
    workspace: base.workspace,
    getAcpHandle: () => undefined,
    getRateLimiter: () => undefined,
    getRestSseActive: base.getRestSseActive,
    getStreamOccupancy: base.getStreamOccupancy,
    currentServeFeatures: () => [],
    getSupportedDeviceFlowProviders: () => [],
    deviceFlowRegistry: base.deviceFlowRegistry,
    sessionShellCommandEnabled: false,
  });
  return {
    poll: async () => {
      let statusCode = 0;
      let body: Record<string, unknown> | undefined;
      const res = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(value: Record<string, unknown>) {
          body = value;
          return this;
        },
      } as unknown as Response;
      await routeHandler!({ query: {} } as unknown as Request, res);
      return { statusCode, body: body! };
    },
  };
}
