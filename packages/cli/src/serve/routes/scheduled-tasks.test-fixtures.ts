/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import express from 'express';
import type { Request } from 'express';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  BridgeClientRequestContext,
  CloseSessionOpts,
} from '@qwen-code/acp-bridge';
import {
  registerScheduledTasksRoutes,
  registerWorkspaceQualifiedScheduledTasksRoutes,
} from './scheduled-tasks.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { ChannelDeliveryAuthorizationStore } from '../channel-delivery-authorization.js';
import { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';

export function safeBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object'
    ? (req.body as Record<string, unknown>)
    : {};
}
/** Stub session bridge: mints sequential fake session ids and records spawns /
 * closes so tests can assert binding and rollback without a real child. */
export interface StubBridge {
  spawnOrAttach(req: {
    workspaceCwd: string;
    modelServiceId?: string;
    sessionScope?: 'single' | 'thread';
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  }): Promise<{ sessionId: string; modelApplied?: boolean }>;
  sendPrompt(
    sessionId: string,
    req: { sessionId: string; prompt: Array<{ type: 'text'; text: string }> },
    signal?: AbortSignal,
    context?: { onPromptAdmitted?: () => void },
  ): Promise<unknown>;
  closeSession(
    sessionId: string,
    context?: BridgeClientRequestContext,
    opts?: CloseSessionOpts,
  ): Promise<unknown>;
  ensureDefaultSessionPersisted(sessionId: string): Promise<void>;
  updateSessionMetadata(
    sessionId: string,
    metadata: {
      displayName?: string;
      titleSource?: 'manual' | 'auto';
    },
  ): unknown;
  getSessionSummary(sessionId: string): {
    sessionId: string;
    workspaceCwd: string;
    hasActivePrompt: boolean;
    pendingInteractionCount?: number;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  };
  listWorkspaceSessions(workspaceCwd: string): Array<{
    sessionId: string;
    workspaceCwd: string;
  }>;
  getSessionWakeupStatus(sessionId: string): Promise<{
    v: 1;
    sessionId: string;
    pendingWakeup: null | {
      id: string;
      fireAtMs: number;
      createdAt: number;
      prompt: string;
      todoWorkChainId?: string;
    };
  }>;
  wakeupBySession: Map<
    string,
    {
      id: string;
      fireAtMs: number;
      createdAt: number;
      prompt: string;
      todoWorkChainId?: string;
    }
  >;
  wakeupFailSessions: Set<string>;
  wakeupStatusCalls: string[];
  listSessionsError?: Error | null;
  liveSessions: Map<
    string,
    {
      sessionId: string;
      workspaceCwd: string;
      hasActivePrompt: boolean;
      pendingInteractionCount?: number;
      parentSessionId?: string;
      sourceType?: string;
      sourceId?: string;
    }
  >;
  markSessionCatalogChanged: ReturnType<typeof vi.fn>;
  spawned: string[];
  spawnScopes: Array<'single' | 'thread' | undefined>;
  spawnSources: Array<{ sourceType?: string; sourceId?: string }>;
  spawnParents: Array<string | undefined>;
  spawnModels: Array<string | undefined>;
  prompts: Array<{ sessionId: string; text: string }>;
  closed: string[];
  closeOptions: Array<CloseSessionOpts | undefined>;
  persisted: string[];
  named: Array<{
    sessionId: string;
    displayName?: string;
    titleSource?: 'manual' | 'auto';
  }>;
  failNext: boolean | Error;
  modelApplied?: boolean;
  persistenceError?: Error;
}

export function makeStubBridge(): StubBridge {
  let seq = 0;
  const bridge: StubBridge = {
    spawned: [],
    spawnScopes: [],
    spawnSources: [],
    spawnParents: [],
    spawnModels: [],
    prompts: [],
    closed: [],
    closeOptions: [],
    persisted: [],
    named: [],
    markSessionCatalogChanged: vi.fn(),
    failNext: false,
    liveSessions: new Map(),
    wakeupBySession: new Map(),
    wakeupFailSessions: new Set(),
    wakeupStatusCalls: [],
    listSessionsError: null,
    async spawnOrAttach(req) {
      if (bridge.failNext) {
        const error = bridge.failNext;
        bridge.failNext = false;
        throw error === true ? new Error('spawn failed') : error;
      }
      const sessionId = `sess-${++seq}`;
      bridge.spawned.push(sessionId);
      bridge.spawnScopes.push(req.sessionScope);
      bridge.spawnParents.push(req.parentSessionId);
      bridge.spawnModels.push(req.modelServiceId);
      bridge.spawnSources.push({
        ...(req.sourceType !== undefined ? { sourceType: req.sourceType } : {}),
        ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
      });
      bridge.liveSessions.set(sessionId, {
        sessionId,
        workspaceCwd: req.workspaceCwd,
        hasActivePrompt: false,
        ...(req.sourceType !== undefined ? { sourceType: req.sourceType } : {}),
      });
      return {
        sessionId,
        ...(req.modelServiceId !== undefined &&
        bridge.modelApplied !== undefined
          ? { modelApplied: bridge.modelApplied }
          : {}),
      };
    },
    async sendPrompt(sessionId, req, _signal, context) {
      bridge.prompts.push({ sessionId, text: req.prompt[0]?.text ?? '' });
      context?.onPromptAdmitted?.();
      return { stopReason: 'end_turn' };
    },
    async closeSession(sessionId, _context, opts) {
      bridge.closed.push(sessionId);
      bridge.closeOptions.push(opts);
      bridge.liveSessions.delete(sessionId);
      return undefined;
    },
    async ensureDefaultSessionPersisted(sessionId: string) {
      if (bridge.persistenceError) throw bridge.persistenceError;
      if (!bridge.liveSessions.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      bridge.persisted.push(sessionId);
    },
    updateSessionMetadata(sessionId, metadata) {
      bridge.named.push({ sessionId, ...metadata });
      return metadata;
    },
    getSessionSummary(sessionId) {
      const summary = bridge.liveSessions.get(sessionId);
      if (!summary) throw new SessionNotFoundError(sessionId);
      return summary;
    },
    listWorkspaceSessions(workspaceCwd) {
      if (bridge.listSessionsError) throw bridge.listSessionsError;
      return [...bridge.liveSessions.values()]
        .filter((summary) => summary.workspaceCwd === workspaceCwd)
        .map((summary) => ({
          sessionId: summary.sessionId,
          workspaceCwd: summary.workspaceCwd,
        }));
    },
    async getSessionWakeupStatus(sessionId) {
      bridge.wakeupStatusCalls.push(sessionId);
      if (bridge.wakeupFailSessions.has(sessionId)) {
        throw new Error(`session ${sessionId} no longer exists`);
      }
      const pending = bridge.wakeupBySession.get(sessionId);
      return {
        v: 1 as const,
        sessionId,
        pendingWakeup: pending ? { ...pending } : null,
      };
    },
  };
  return bridge;
}

export function addLiveSession(
  bridge: StubBridge,
  sessionId: string,
  workspaceCwd: string,
  options: {
    busy?: boolean;
    pendingInteractionCount?: number;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  } = {},
): void {
  bridge.liveSessions.set(sessionId, {
    sessionId,
    workspaceCwd,
    hasActivePrompt: options.busy === true,
    ...(options.pendingInteractionCount !== undefined
      ? { pendingInteractionCount: options.pendingInteractionCount }
      : {}),
    ...(options.parentSessionId !== undefined
      ? { parentSessionId: options.parentSessionId }
      : {}),
    ...(options.sourceType ? { sourceType: options.sourceType } : {}),
    ...(options.sourceId ? { sourceId: options.sourceId } : {}),
  });
}

export interface Harness {
  app: express.Application;
  scratch: string;
  workspace: string;
  bridge: StubBridge;
  cleanupSession: ReturnType<typeof vi.fn>;
  channelDeliveryAuthorizations: ChannelDeliveryAuthorizationStore;
}

export async function makeHarness(
  runtimeTrusted?: boolean,
  generationGuard?: WorkspaceRuntime['generationGuard'],
): Promise<Harness> {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-route-'));
  const workspace = path.join(scratch, 'workspace');
  await fsp.mkdir(workspace, { recursive: true });
  // The durable tasks file lands under the runtime base dir, not the real
  // ~/.qwen — redirect it into the scratch dir for the duration of the test.
  Storage.setRuntimeBaseDir(scratch);

  const bridge = makeStubBridge();
  const channelDeliveryAuthorizations = new ChannelDeliveryAuthorizationStore();
  const getRuntime =
    runtimeTrusted === undefined
      ? undefined
      : () =>
          ({
            workspaceId: 'primary',
            workspaceCwd: workspace,
            sessionRuntimeBaseDir: scratch,
            primary: true,
            trusted: runtimeTrusted,
            bridge,
            generationGuard,
          }) as unknown as WorkspaceRuntime;
  const cleanupSession = vi.fn(
    async (_runtime: WorkspaceRuntime, sessionId: string) => {
      await bridge.closeSession(sessionId);
      await new SessionService(workspace, {
        runtimeBaseDir: scratch,
      }).removeSession(sessionId);
    },
  );
  const app = express();
  app.use(express.json());
  registerScheduledTasksRoutes(app, {
    boundWorkspace: workspace,
    // Non-strict mutate is a passthrough (matches the loopback web-shell).
    mutate: () => (_req, _res, next) => next(),
    safeBody,
    bridge,
    channelDeliveryAuthorizations,
    ...(getRuntime ? { getRuntime, cleanupSession } : {}),
  });
  return {
    app,
    scratch,
    workspace,
    bridge,
    cleanupSession,
    channelDeliveryAuthorizations,
  };
}

export async function teardown(h: Harness): Promise<void> {
  Storage.setRuntimeBaseDir(null);
  await fsp.rm(h.scratch, { recursive: true, force: true });
}

export interface QualifiedRuntime {
  workspaceId: string;
  workspaceCwd: string;
  sessionRuntimeBaseDir: string;
  trusted: boolean;
  provenance?: 'existing' | 'live-conversation';
  bridge: StubBridge;
}

export interface QualifiedHarness {
  app: express.Application;
  scratch: string;
  primary: QualifiedRuntime;
  secondary: QualifiedRuntime;
  untrusted: QualifiedRuntime;
  activity: ConversationRuntimeActivityGate;
  workspaceRegistry: WorkspaceRegistry;
}

/** A registry stub exposing only what the qualified route resolver touches:
 * lookup by id, lookup by cwd, and list (for the mismatch fallback). */
export function makeStubRegistry(
  runtimes: QualifiedRuntime[],
): WorkspaceRegistry {
  const asRuntime = (r: QualifiedRuntime) => r as unknown as WorkspaceRuntime;
  const entries = runtimes.map((runtime, index) => ({
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    primary: index === 0,
    removable: index !== 0,
    get internal() {
      return runtime.provenance === 'live-conversation';
    },
    registrationIds: [],
    lastGenerationId: 1,
    state: 'active' as const,
    current: {
      generationId: 1,
      policyRevision: 'test',
      runtime: asRuntime(runtime),
      guard: {
        closed: false,
        assertOpen: () => {},
        close: () => {},
      },
    },
    configuredRevision: 'test',
    appliedRevision: 'test',
  }));
  return {
    list: () =>
      runtimes
        .filter((runtime) => runtime.provenance !== 'live-conversation')
        .map(asRuntime),
    listEntries: () => entries.filter((entry) => !entry.internal),
    listAll: () => runtimes.map(asRuntime),
    listAllEntries: () => entries,
    getEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id),
    getEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
    getManagedEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id),
    getManagedEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
    getByWorkspaceId: (id: string) => {
      const found = runtimes.find((r) => r.workspaceId === id);
      return found?.provenance === 'live-conversation'
        ? undefined
        : found
          ? asRuntime(found)
          : undefined;
    },
    getByWorkspaceCwd: (cwd: string) => {
      const found = runtimes.find((r) => r.workspaceCwd === cwd);
      return found?.provenance === 'live-conversation'
        ? undefined
        : found
          ? asRuntime(found)
          : undefined;
    },
    getManagedByWorkspaceId: (id: string) => {
      const found = runtimes.find((runtime) => runtime.workspaceId === id);
      return found ? asRuntime(found) : undefined;
    },
    getManagedByWorkspaceCwd: (cwd: string) => {
      const found = runtimes.find((runtime) => runtime.workspaceCwd === cwd);
      return found ? asRuntime(found) : undefined;
    },
    resolveLiveSessionOwner: (sessionId: string) => {
      const matches = runtimes.filter((runtime) => {
        try {
          runtime.bridge.getSessionSummary(sessionId);
          return true;
        } catch (error) {
          if (error instanceof SessionNotFoundError) return false;
          throw error;
        }
      });
      if (matches.length === 0) return { kind: 'not_found' };
      if (matches.length === 1) {
        return { kind: 'found', runtime: asRuntime(matches[0]!) };
      }
      return { kind: 'ambiguous', runtimes: matches.map(asRuntime) };
    },
  } as unknown as WorkspaceRegistry;
}

export async function makeQualifiedHarness(): Promise<QualifiedHarness> {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-wsq-'));
  Storage.setRuntimeBaseDir(scratch);

  const mkRuntime = async (
    name: string,
    trusted: boolean,
  ): Promise<QualifiedRuntime> => {
    const workspaceCwd = path.join(scratch, name);
    await fsp.mkdir(workspaceCwd, { recursive: true });
    return {
      workspaceId: `id-${name}`,
      workspaceCwd,
      sessionRuntimeBaseDir: path.join(scratch, `runtime-${name}`),
      trusted,
      bridge: makeStubBridge(),
    };
  };

  const primary = await mkRuntime('primary', true);
  const secondary = await mkRuntime('secondary', true);
  const untrusted = await mkRuntime('untrusted', false);
  const runtimes = [primary, secondary, untrusted];
  const activity = new ConversationRuntimeActivityGate();
  const workspaceRegistry = makeStubRegistry(runtimes);

  const app = express();
  app.use(express.json());
  // Both surfaces share the app, as in the real server: the primary's own
  // cron file behind `/scheduled-tasks`, every workspace behind the qualified
  // route. `bridge`-per-runtime comes from the registry.
  registerScheduledTasksRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    mutate: () => (_req, _res, next) => next(),
    safeBody,
    bridge: primary.bridge,
    getRuntime: () => primary as unknown as WorkspaceRuntime,
    workspaceRegistry,
  });
  registerWorkspaceQualifiedScheduledTasksRoutes(app, {
    workspaceRegistry,
    mutate: () => (_req, _res, next) => next(),
    safeBody,
    manageScheduledTaskSessions: true,
    conversationRuntimeActivity: activity,
  });
  return {
    app,
    scratch,
    primary,
    secondary,
    untrusted,
    activity,
    workspaceRegistry,
  };
}
