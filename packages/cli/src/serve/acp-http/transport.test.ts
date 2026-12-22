/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { promises as fs } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import WebSocket from 'ws';
import type {
  BridgeSession,
  BridgeSessionSummary,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  BridgeEvent,
  SessionReplaySnapshot,
} from '@qwen-code/acp-bridge/eventBus';
import type { ServeSessionSupportedCommandsStatus } from '@qwen-code/acp-bridge/status';
import {
  SessionArtifactAuthorizationError,
  SessionArtifactValidationError,
} from '@qwen-code/acp-bridge/sessionArtifacts';
import {
  CancelSentinelCollisionError,
  InvalidClientIdError,
  InvalidPermissionOptionError,
  PermissionForbiddenError,
  PermissionPolicyNotImplementedError,
  PromptQueueFullError,
  SessionLimitExceededError,
  SessionNotFoundError,
  SessionShellClientRequiredError,
  SessionShellDisabledError,
  SystemOverloadedError,
  TotalSessionLimitExceededError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import {
  readSessionPrs,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  SessionIdCaseConflictError,
  SessionService,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  resetHomeEnvBootstrapForTesting,
  SettingScope,
  SETTINGS_DIRECTORY_NAME,
} from '@qwen-code/settings/config/settings.js';
import { WorkspaceVoiceError } from '@qwen-code/serve/support/services/voice-service.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from '../server/session-list.js';
import {
  SetupGithubError,
  type SetupGithubResult,
} from '@qwen-code/serve/support/services/setup-github.js';
import {
  MAX_READ_BYTES,
  MAX_TEXT_CURSOR_CHARS,
  type ResolvedPath,
  type WorkspaceFileSystem,
  type WorkspaceFileSystemFactory,
} from '../fs/index.js';
import {
  WorkspacePermissionRulesSessionRequiredError,
  WorkspaceSettingsPartialPersistError,
  type DaemonWorkspaceService,
} from '../workspace-service/types.js';
import {
  type AcpHttpHandle,
  type MountAcpHttpOptions,
  mountAcpHttp,
} from './index.js';
import { CdpTunnelRegistry } from '../cdp-tunnel/cdp-tunnel-registry.js';
import { isManagedTerminalUpgradePath } from '../managed-local-web.js';
import {
  mountWorkspaceMemoryRememberRoutes,
  WorkspaceRememberTaskLane,
} from '../workspace-remember.js';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceGenerationGuard,
  type WorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  PersistedSessionListCache,
  type PersistedSessionListCacheStatus,
} from '../server/persisted-session-list-cache.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import { CredentialStore } from '../local-control/credentials.js';
import { tagListener } from '../local-control/listener-identity.js';
import { parseAllowOriginPatterns } from '../auth.js';
import {
  MAX_TRUST_REASON_LENGTH,
  MAX_VOICE_MODEL_LENGTH,
} from '../validation-limits.js';
import { AcpDispatcher } from './dispatch.js';
import { ConnectionRegistry } from './connection-registry.js';
import type { TransportStream } from './transport-stream.js';
import { expectWithinLatencyBudget } from '@qwen-code/serve/support/test-utils/latency-budget.js';

const stdioMocks = vi.hoisted(() => ({
  writeStderrLine: vi.fn(),
}));

const setupGithubMocks = vi.hoisted(() => ({
  setupGithub: vi.fn(),
}));

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/serve/support/utils/stdioHelpers.js')
  >('@qwen-code/serve/support/utils/stdioHelpers.js');
  return {
    ...actual,
    writeStderrLine: stdioMocks.writeStderrLine,
  };
});

vi.mock('@qwen-code/serve/support/services/setup-github.js', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/serve/support/services/setup-github.js')
  >('@qwen-code/serve/support/services/setup-github.js');
  return {
    ...actual,
    setupGithub: setupGithubMocks.setupGithub,
  };
});

/**
 * End-to-end transport test: boots a real Express server with the ACP
 * Streamable-HTTP transport mounted over a *fake* bridge, then drives it
 * with a real HTTP client (global fetch + manual SSE parsing). This is
 * the automated form of the design doc's local verification plan — it
 * exercises the actual wire protocol (200/202 conventions, both SSE
 * streams, JSON-RPC framing) without needing a model.
 */

interface PushIterable {
  iterable: AsyncIterable<BridgeEvent>;
  push: (e: Omit<BridgeEvent, 'v'>) => void;
  end: () => void;
}

function pushQueue(signal?: AbortSignal): PushIterable {
  const buf: BridgeEvent[] = [];
  let resolveNext: (() => void) | undefined;
  let done = false;
  let nextId = 1;
  const wake = () => {
    resolveNext?.();
    resolveNext = undefined;
  };
  signal?.addEventListener('abort', () => {
    done = true;
    wake();
  });
  const iterable: AsyncIterable<BridgeEvent> = {
    async *[Symbol.asyncIterator]() {
      while (true) {
        while (buf.length) yield buf.shift()!;
        if (done) return;
        await new Promise<void>((r) => (resolveNext = r));
      }
    },
  };
  return {
    iterable,
    push: (e) => {
      buf.push({ v: 1, id: nextId++, ...e } as BridgeEvent);
      wake();
    },
    end: () => {
      done = true;
      wake();
    },
  };
}

const TEST_WORKSPACE = path.resolve('/ws');

// A controllable fake bridge: tests register what `sendPrompt` should do.
class FakeBridge {
  queues = new Map<string, PushIterable>();
  promptBehavior:
    | ((
        sessionId: string,
        q: PushIterable,
        signal?: AbortSignal,
      ) => Promise<unknown>)
    | undefined;
  lastSetModel: unknown;
  lastSetModelContext: { clientId?: string } | undefined;
  lastSpawnScope: string | undefined;
  lastRequestedSessionId: string | undefined;
  closeShouldThrow = false;
  closeError: Error | undefined;
  killed: string[] = [];
  cancelled: string[] = [];
  workspaceEvents: BridgeEvent[] = [];
  knownClientIdSet = new Set<string>();
  catalogRevision = 0;
  readonly catalogGeneration = 'transport-fake-catalog-generation';
  getSessionCatalogVersion() {
    return {
      generation: this.catalogGeneration,
      revision: this.catalogRevision,
    };
  }
  markSessionCatalogChanged() {
    this.catalogRevision += 1;
  }
  /** When set, spawnOrAttach/loadSession await it (to simulate a slow bridge). */
  gate: Promise<void> | undefined;
  /** `attached` value loadSession returns (false = spawned-from-disk). */
  loadAttached = true;
  branchAttached = false;
  spawnSessionId = 'sess-1';
  honorRequestedSessionId = true;
  spawnAttached = false;
  spawnClientId: string | undefined = 'client-1';
  suspendClientWorkflowApprovals =
    vi.fn<HttpAcpBridge['suspendClientWorkflowApprovals']>();
  loadRequests: Array<{
    sessionId: string;
    historyReplay?: string;
    clientId?: string;
  }> = [];
  resumeRequests: string[] = [];
  replaySnapshot: SessionReplaySnapshot | undefined;
  loadState: Record<string, unknown> = { replayed: true };
  generatedUi: BridgeSession['generatedUi'];
  branchGeneratedUi: BridgeSession['generatedUi'];
  loadPartial: true | undefined;
  loadReplayError: string | undefined;
  branchRequests: Array<{
    sessionId: string;
    name?: string;
    clientId?: string;
  }> = [];
  configGate: Promise<void> | undefined;

  closedSessions: string[] = [];

  async spawnOrAttach(req: { sessionScope?: string; sessionId?: string }) {
    this.lastSpawnScope = req?.sessionScope;
    this.lastRequestedSessionId = req?.sessionId;
    if (this.gate) await this.gate;
    return {
      sessionId:
        this.honorRequestedSessionId && req.sessionId
          ? req.sessionId
          : this.spawnSessionId,
      workspaceCwd: TEST_WORKSPACE,
      attached: this.spawnAttached,
      clientId: this.spawnClientId,
      ...(this.generatedUi ? { generatedUi: this.generatedUi } : {}),
    };
  }
  async killSession(sessionId: string) {
    this.killed.push(sessionId);
    return true;
  }

  loadShouldThrow = false;
  loadError: unknown;

  async loadSession(req: {
    sessionId: string;
    historyReplay?: string;
    clientId?: string;
  }) {
    this.loadRequests.push(req);
    if (this.loadError !== undefined) throw this.loadError;
    if (this.loadShouldThrow) throw new Error('load failed');
    if (this.gate) await this.gate;
    return {
      sessionId: req.sessionId,
      workspaceCwd: TEST_WORKSPACE,
      attached: this.loadAttached,
      clientId: 'client-load',
      state: this.loadState,
      ...(this.generatedUi ? { generatedUi: this.generatedUi } : {}),
      ...(this.loadPartial ? { partial: this.loadPartial } : {}),
      ...(this.loadReplayError ? { replayError: this.loadReplayError } : {}),
    };
  }

  async branchSession(
    sessionId: string,
    req: { name?: string },
    context?: { clientId?: string },
  ) {
    this.branchRequests.push({
      sessionId,
      ...(req.name !== undefined ? { name: req.name } : {}),
      ...(context?.clientId !== undefined
        ? { clientId: context.clientId }
        : {}),
    });
    return {
      sessionId: 'branch-1',
      workspaceCwd: TEST_WORKSPACE,
      attached: this.branchAttached,
      clientId: 'client-branch',
      ...(this.branchGeneratedUi
        ? { generatedUi: this.branchGeneratedUi }
        : {}),
      state: this.loadState,
      displayName: req.name ?? 'Branch',
      forkedFrom: { sessionId, displayName: sessionId },
    };
  }

  getSessionReplaySnapshot(_sessionId: string) {
    return this.replaySnapshot;
  }

  async resumeSession(req: { sessionId: string }) {
    this.resumeRequests.push(req.sessionId);
    return {
      sessionId: req.sessionId,
      workspaceCwd: TEST_WORKSPACE,
      attached: true,
      clientId: 'client-resume',
      state: { resumed: true },
      ...(this.generatedUi ? { generatedUi: this.generatedUi } : {}),
    };
  }

  subscribeThrows = false;
  /** Records every subscribeEvents call so tests can assert the resume cursor. */
  subscribeCalls: Array<{
    sessionId: string;
    lastEventId?: number;
    epoch?: string;
  }> = [];
  /** Parallel to `subscribeCalls`: each subscription's abort signal, so a test
   * can detect when a closed stream's pump has actually stopped server-side. */
  subscribeSignals: Array<AbortSignal | undefined> = [];

  subscribeEvents(
    sessionId: string,
    opts?: { signal?: AbortSignal; lastEventId?: number; epoch?: string },
  ) {
    if (this.subscribeThrows) throw new Error('subscribe failed');
    this.subscribeCalls.push({
      sessionId,
      lastEventId: opts?.lastEventId,
      epoch: opts?.epoch,
    });
    this.subscribeSignals.push(opts?.signal);
    const q = pushQueue(opts?.signal);
    this.queues.set(sessionId, q);
    return q.iterable;
  }

  sendPrompt(sessionId: string, _req: unknown, signal?: AbortSignal) {
    const q = this.queues.get(sessionId);
    if (this.promptBehavior && q) {
      return Promise.resolve(this.promptBehavior(sessionId, q, signal));
    }
    return Promise.resolve({ stopReason: 'end_turn' });
  }

  /**
   * Bus head id the daemon stamps as a deferred reply's WATERMARK (`anchorId`)
   * in `replySession`. Configurable per test so the watermark-ordering path can
   * be exercised end-to-end with a REAL anchor (without this method the daemon's
   * try/catch fell back to `anchorId = undefined`, so every integration test
   * only ever hit the unanchored path).
   */
  sessionLastEventId: number | undefined = undefined;
  getSessionLastEventId(_sessionId: string): number | undefined {
    return this.sessionLastEventId;
  }

  /**
   * Bus epoch token advertised on the SSE response header and paired with
   * resume cursors (DAEMON-001). Configurable per test.
   */
  sessionEventEpoch = 'fake-epoch';
  getSessionEventEpoch(_sessionId: string): string {
    return this.sessionEventEpoch;
  }

  respondToSessionPermission() {
    return true;
  }

  async setSessionModel(
    _s: string,
    req: unknown,
    context?: { clientId?: string },
  ) {
    this.lastSetModel = req;
    this.lastSetModelContext = context;
    return { modelServiceId: 'qwen-max' };
  }

  lastWorkflowMode:
    | { sessionId: string; value: string; context?: { clientId?: string } }
    | undefined;
  async setSessionConfigOption(
    sessionId: string,
    request: { value: string },
    context?: { clientId?: string },
  ) {
    this.lastWorkflowMode = { sessionId, value: request.value, context };
    return { configOptions: [] };
  }

  lastApprovalMode: string | undefined;
  async setSessionApprovalMode(_s: string, mode: string) {
    this.lastApprovalMode = mode;
    return { sessionId: 'sess-1', mode, previous: 'default', persisted: false };
  }

  // Session config options live in the child's session context state.
  async getSessionContextStatus(sessionId: string) {
    if (this.configGate) await this.configGate;
    return {
      v: 1,
      sessionId,
      workspaceCwd: TEST_WORKSPACE,
      state: {
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'qwen-max',
            options: [],
          },
          {
            id: 'reasoning_effort',
            name: 'Reasoning effort',
            category: 'thought_level',
            type: 'select',
            currentValue: 'default',
            options: [],
          },
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'default',
            options: [],
          },
        ],
      },
    };
  }
  async getSessionSupportedCommandsStatus(
    sessionId: string,
  ): Promise<ServeSessionSupportedCommandsStatus> {
    return { v: 1, sessionId, availableCommands: [], availableSkills: [] };
  }
  /** Per-session in-memory pr bindings, mirroring the real bridge's
   * `entry.prs`: a re-created entry (restart/close/archive-restore) starts
   * empty and is only re-hydrated when the serve layer seeds it. */
  metadataPrsBySession = new Map<
    string,
    Array<{ number: number; url: string }>
  >();
  seedSessionPrsCalls: Array<{
    sessionId: string;
    prs: Array<{ number: number; url: string }>;
  }> = [];
  setSessionPrsCalls: Array<{
    sessionId: string;
    prs: Array<{ number: number; url: string }>;
  }> = [];
  /** Shared seed/update call sequence — pins that hydration runs BEFORE the
   * mutation (a seed-after-mutation order would let the bridge publish an
   * event carrying only this-daemon-lifetime bindings). */
  metadataCallLog: Array<'seed' | 'update' | 'set'> = [];

  seedSessionPrs(
    sessionId: string,
    prs: Array<{ number: number; url: string }>,
  ) {
    this.metadataCallLog.push('seed');
    this.seedSessionPrsCalls.push({ sessionId, prs });
    const existing = this.metadataPrsBySession.get(sessionId) ?? [];
    if (existing.length > 0) return;
    this.metadataPrsBySession.set(
      sessionId,
      prs.map(({ number, url }) => ({ number, url })),
    );
  }

  setSessionPrs(
    sessionId: string,
    prs: Array<{ number: number; url: string }>,
  ) {
    this.metadataCallLog.push('set');
    this.setSessionPrsCalls.push({ sessionId, prs });
    this.metadataPrsBySession.set(
      sessionId,
      prs.map(({ number, url }) => ({ number, url })),
    );
  }

  updateSessionMetadata(
    sessionId: string,
    metadata: { displayName?: string; pr?: { number: number; url: string } },
  ) {
    this.metadataCallLog.push('update');
    if (metadata.pr) {
      const bound = metadata.pr;
      const existing = this.metadataPrsBySession.get(sessionId) ?? [];
      const latest = existing[existing.length - 1];
      if (!(latest?.number === bound.number && latest.url === bound.url)) {
        this.metadataPrsBySession.set(sessionId, [
          ...existing.filter((entry) => entry.number !== bound.number),
          { number: bound.number, url: bound.url },
        ]);
      }
    }
    const prs = this.metadataPrsBySession.get(sessionId) ?? [];
    return {
      ...(metadata.displayName !== undefined
        ? { displayName: metadata.displayName }
        : {}),
      ...(prs.length > 0 ? { prs } : {}),
    };
  }

  recordHeartbeat() {
    return { sessionId: 'sess-1', lastSeenAt: Date.now() };
  }

  workspaceSessions: BridgeSessionSummary[] = [];

  listWorkspaceSessions() {
    return this.workspaceSessions;
  }

  getSessionSummary(sessionId: string) {
    const summary = this.workspaceSessions.find(
      (candidate) => candidate.sessionId === sessionId,
    );
    if (summary) return summary;
    if (sessionId === 'sess-1') {
      return { sessionId, workspaceCwd: TEST_WORKSPACE };
    }
    throw new SessionNotFoundError(sessionId);
  }

  detached: Array<{ sessionId: string; clientId?: string }> = [];
  detachThrowsSynchronously = false;

  async cancelSession(sessionId: string) {
    this.cancelled.push(sessionId);
  }
  closeGate: Promise<void> | undefined;
  closeSessionCalls: Array<{ sessionId: string; closeOpts?: unknown }> = [];
  async closeSession(
    sessionId: string,
    _context?: unknown,
    closeOpts?: unknown,
  ) {
    this.closedSessions.push(sessionId);
    this.closeSessionCalls.push({ sessionId, closeOpts });
    if (this.closeGate) await this.closeGate;
    if (this.closeError) throw this.closeError;
    if (this.closeShouldThrow) throw new Error('bridge close failed');
  }
  async deleteSessionAttachments() {}
  detachClient(sessionId: string, clientId?: string): Promise<void> {
    if (this.detachThrowsSynchronously) throw new Error('sync detach failed');
    this.detached.push({ sessionId, clientId });
    return Promise.resolve();
  }
  async preheat() {}

  // Wave 1+2 stubs
  async generateSessionRecap(sessionId: string) {
    return { sessionId, recap: 'test recap' };
  }
  async generateSessionBtw(sessionId: string, question: string) {
    return { sessionId, answer: `re: ${question}` };
  }
  shellCalls: Array<{
    sessionId: string;
    command: string;
    signal?: AbortSignal;
    context?: unknown;
  }> = [];
  shellError: unknown;
  async executeShellCommand(
    sessionId: string,
    command: string,
    signal?: AbortSignal,
    context?: unknown,
  ) {
    this.shellCalls.push({
      sessionId,
      command,
      ...(signal !== undefined ? { signal } : {}),
      ...(context !== undefined ? { context } : {}),
    });
    if (this.shellError !== undefined) throw this.shellError;
    return {
      exitCode: 0,
      output: `$ ${command}`,
      aborted: false,
      timedOut: false,
    };
  }
  async getSessionContextUsageStatus(sessionId: string) {
    return { sessionId, used: 100, total: 1000 };
  }
  lastSessionTasksOptions:
    | { includeWorkflows?: boolean; includeMonitorEvents?: boolean }
    | undefined;
  async getSessionTasksStatus(
    sessionId: string,
    opts?: { includeWorkflows?: boolean; includeMonitorEvents?: boolean },
  ) {
    this.lastSessionTasksOptions = opts;
    return { sessionId, tasks: [] };
  }
  async getSessionTaskRuntime(sessionId: string, taskId: string) {
    return {
      v: 1 as const,
      sessionId,
      taskId,
      runtime: { outputTail: 'ready' },
    };
  }
  async getSessionAgentsStatus(sessionId: string) {
    return { sessionId, tasks: [] };
  }
  async getSessionAgentTrace(sessionId: string, rootAgentId?: string) {
    return {
      v: 1 as const,
      sessionId,
      nodes: [],
      rootAgentIds: rootAgentId ? [rootAgentId] : [],
      warnings: [],
    };
  }
  async listSessionAttachments() {
    return [
      {
        type: 'resource' as const,
        attachmentId: 'notes.txt',
        mimeType: 'text/plain',
        size: 5,
      },
    ];
  }

  lastCancelledTask:
    | {
        sessionId: string;
        taskId: string;
        kind: Parameters<HttpAcpBridge['cancelSessionTask']>[2];
        context: Parameters<HttpAcpBridge['cancelSessionTask']>[3];
        source: Parameters<HttpAcpBridge['cancelSessionTask']>[4];
      }
    | undefined;
  async cancelSessionTask(
    sessionId: string,
    taskId: string,
    kind: Parameters<HttpAcpBridge['cancelSessionTask']>[2],
    context: Parameters<HttpAcpBridge['cancelSessionTask']>[3],
    source?: Parameters<HttpAcpBridge['cancelSessionTask']>[4],
  ) {
    this.lastCancelledTask = { sessionId, taskId, kind, context, source };
    return { cancelled: true };
  }
  lastWorkflowAction:
    | {
        sessionId: string;
        taskId: string;
        action: Parameters<HttpAcpBridge['controlSessionWorkflowTask']>[2];
        context: Parameters<HttpAcpBridge['controlSessionWorkflowTask']>[3];
        input: Parameters<HttpAcpBridge['controlSessionWorkflowTask']>[4];
      }
    | undefined;
  async controlSessionWorkflowTask(
    sessionId: string,
    taskId: string,
    action: Parameters<HttpAcpBridge['controlSessionWorkflowTask']>[2],
    context: Parameters<HttpAcpBridge['controlSessionWorkflowTask']>[3],
    input: Parameters<HttpAcpBridge['controlSessionWorkflowTask']>[4],
  ) {
    this.lastWorkflowAction = { sessionId, taskId, action, context, input };
    return { changed: true, status: 'running' as const };
  }
  lastSavedWorkflowRead: { sessionId: string; name: string } | undefined;
  async getSessionSavedWorkflow(sessionId: string, name: string) {
    this.lastSavedWorkflowRead = { sessionId, name };
    return {
      v: 1 as const,
      sessionId,
      name,
      workflow:
        name === 'deep-review'
          ? {
              v: 1 as const,
              sessionId,
              name,
              source: 'project' as const,
              scriptPath: `${TEST_WORKSPACE}/.qwen/workflows/deep-review.js`,
              script:
                "export const meta = { name: 'deep-review', description: 'd' }",
              meta: { name: 'deep-review', description: 'd' },
            }
          : null,
    };
  }
  async getSessionLspStatus(sessionId: string) {
    return {
      v: 1,
      sessionId,
      workspaceCwd: TEST_WORKSPACE,
      enabled: true,
      configuredServers: 1,
      readyServers: 1,
      failedServers: 0,
      inProgressServers: 0,
      notStartedServers: 0,
      servers: [{ name: 'typescript', status: 'READY', languages: ['ts'] }],
    };
  }
  lastAddedArtifact:
    | {
        sessionId: string;
        artifact: Parameters<HttpAcpBridge['addSessionArtifact']>[1];
        context: Parameters<HttpAcpBridge['addSessionArtifact']>[2];
      }
    | undefined;
  lastArtifactListSessionId: string | undefined;
  lastArtifactListContext:
    | Parameters<HttpAcpBridge['getSessionArtifacts']>[1]
    | undefined;
  lastArtifactListFilter:
    | Parameters<HttpAcpBridge['getSessionArtifacts']>[2]
    | undefined;
  lastRemovedArtifact:
    | {
        sessionId: string;
        artifactId: string;
        context: Parameters<HttpAcpBridge['removeSessionArtifact']>[2];
      }
    | undefined;
  async getSessionArtifacts(
    sessionId: string,
    context: Parameters<HttpAcpBridge['getSessionArtifacts']>[1],
    filter?: Parameters<HttpAcpBridge['getSessionArtifacts']>[2],
  ) {
    this.lastArtifactListSessionId = sessionId;
    this.lastArtifactListContext = context;
    this.lastArtifactListFilter = filter;
    return {
      v: 1,
      sessionId,
      artifacts: [],
      generatedAt: new Date().toISOString(),
      limits: { maxArtifacts: 200 },
    };
  }
  async addSessionArtifact(
    sessionId: string,
    artifact: Parameters<HttpAcpBridge['addSessionArtifact']>[1],
    context: Parameters<HttpAcpBridge['addSessionArtifact']>[2],
  ) {
    this.lastAddedArtifact = { sessionId, artifact, context };
    return { v: 1, sessionId, changes: [] };
  }
  async removeSessionArtifact(
    sessionId: string,
    artifactId: string,
    context: Parameters<HttpAcpBridge['removeSessionArtifact']>[2],
  ) {
    this.lastRemovedArtifact = { sessionId, artifactId, context };
    return {
      v: 1,
      sessionId,
      changes: [{ action: 'removed' as const, artifactId, reason: 'explicit' }],
    };
  }
  async getWorkspaceToolsStatus() {
    return { v: 1, tools: [] };
  }
  async getWorkspaceMcpToolsStatus(serverName: string) {
    return { v: 1, serverName, tools: [] };
  }
  async getWorkspaceMcpResourcesStatus(serverName: string) {
    return { v: 1, serverName, resources: [] };
  }
  runtimeMcpAdds: Array<{
    name: string;
    config: Record<string, unknown>;
    originatorClientId: string;
  }> = [];
  runtimeMcpRemoves: Array<{ name: string; originatorClientId: string }> = [];
  workspaceMemoryRememberCalls: Array<Record<string, unknown>> = [];
  workspaceMemoryForgetCalls: Array<Record<string, unknown>> = [];
  runtimeMcpAddResult: {
    shadowedSettings?: boolean;
    skipped?: boolean;
    reason?: string;
  } = {};
  runtimeMcpAddError: Error | undefined;
  runtimeMcpBeforeAddResolve: (() => Promise<void>) | undefined;
  async addRuntimeMcpServer(
    name: string,
    config: Record<string, unknown>,
    originatorClientId: string,
  ) {
    this.runtimeMcpAdds.push({ name, config, originatorClientId });
    if (this.runtimeMcpAddError) throw this.runtimeMcpAddError;
    await this.runtimeMcpBeforeAddResolve?.();
    return {
      name,
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 0,
      originatorClientId,
      ...this.runtimeMcpAddResult,
    };
  }
  async removeRuntimeMcpServer(name: string, originatorClientId: string) {
    this.runtimeMcpRemoves.push({ name, originatorClientId });
    return {
      name,
      removed: true,
      wasShadowingSettings: false,
      originatorClientId,
    };
  }
  async runWorkspaceMemoryRemember(request: Record<string, unknown>) {
    this.workspaceMemoryRememberCalls.push(request);
    return {
      summary: 'remembered',
      filesTouched: ['/mem/project/remembered.md'],
      touchedScopes: ['project'],
    };
  }
  async runWorkspaceMemoryForget(request: Record<string, unknown>) {
    this.workspaceMemoryForgetCalls.push(request);
    return {
      summary: 'forgot',
      removedEntries: [],
      touchedTopics: [],
      touchedScopes: [],
    };
  }
  async runWorkspaceMemoryDream() {
    return { summary: 'dreamed', touchedTopics: [], dedupedEntries: 0 };
  }
  async isWorkspaceMemoryRememberAvailable() {
    return true;
  }
  publishWorkspaceEvent(event: BridgeEvent) {
    this.workspaceEvents.push(event);
  }
  knownClientIds() {
    return new Set(this.knownClientIdSet);
  }
}

function emptyRules() {
  return { allow: [], ask: [], deny: [] };
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2), 'utf8');
}

// A minimal fake workspace service for dispatch tests.
const fakeWorkspace = {
  async getWorkspaceMcpStatus() {
    return { ok: true, v: 1, workspaceCwd: TEST_WORKSPACE };
  },
  async getWorkspaceSkillsStatus() {
    return { ok: true };
  },
  async getWorkspaceProvidersStatus() {
    return { ok: true };
  },
  async getWorkspaceEnvStatus() {
    return { ok: true };
  },
  async getWorkspacePreflightStatus() {
    return { ok: true };
  },
  async getWorkspaceTrustStatus() {
    return {
      v: 1,
      workspaceCwd: TEST_WORKSPACE,
      folderTrustEnabled: true,
      effective: { state: 'trusted', source: 'file' },
      explicitTrustLevel: 'TRUST_FOLDER',
      requiresDaemonRestartForChanges: true,
    };
  },
  async requestWorkspaceTrustChange(_ctx: unknown, request: unknown) {
    return {
      accepted: true,
      ...(request as Record<string, unknown>),
      requiresOperatorAction: true,
    };
  },
  async grantWorkspaceTrust() {
    return {
      v: 1,
      workspaceCwd: TEST_WORKSPACE,
      folderTrustEnabled: true,
      effective: { state: 'trusted', source: 'file' },
      explicitTrustLevel: 'TRUST_FOLDER',
      requiresDaemonRestartForChanges: false,
    };
  },
  async getWorkspacePermissionsStatus() {
    return {
      v: 1,
      user: { path: '/home/.qwen/settings.json', rules: emptyRules() },
      workspace: { path: '/ws/.qwen/settings.json', rules: emptyRules() },
      merged: emptyRules(),
      isTrusted: true,
    };
  },
  async setWorkspacePermissionRules(_ctx: unknown, request: unknown) {
    const { scope, ruleType, rules } = request as {
      scope: 'user' | 'workspace';
      ruleType: 'allow' | 'ask' | 'deny';
      rules: string[];
    };
    return {
      v: 1,
      user: { path: '/home/.qwen/settings.json', rules: emptyRules() },
      workspace: {
        path: '/ws/.qwen/settings.json',
        rules: {
          ...emptyRules(),
          ...(scope === 'workspace' ? { [ruleType]: rules } : {}),
        },
      },
      merged: {
        ...emptyRules(),
        [ruleType]: rules,
      },
      isTrusted: true,
    };
  },
  async getWorkspaceVoiceStatus() {
    return {
      v: 1,
      workspaceCwd: TEST_WORKSPACE,
      enabled: false,
      mode: 'hold',
      language: '',
      voiceModel: null,
      availableVoiceModels: [],
    };
  },
  async setWorkspaceVoiceSettings(_ctx: unknown, request: unknown) {
    const update = request as {
      enabled?: boolean;
      mode?: 'hold' | 'tap';
      language?: string;
      voiceModel?: string;
    };
    return {
      v: 1,
      workspaceCwd: TEST_WORKSPACE,
      enabled: update.enabled === true,
      mode: update.mode ?? 'hold',
      language: update.language ?? '',
      voiceModel: update.voiceModel ?? null,
      availableVoiceModels:
        update.voiceModel !== undefined
          ? [{ id: update.voiceModel, transport: 'qwen-asr-chat' }]
          : [],
    };
  },
  async setWorkspaceToolEnabled(
    _ctx: unknown,
    toolName: string,
    enabled: boolean,
  ) {
    return { toolName, enabled };
  },
  async initWorkspace() {
    return { path: '/ws/QWEN.md', action: 'created' as const };
  },
  async restartMcpServer() {
    return { ok: true };
  },
  async reload() {
    return {
      env: { updatedKeys: [], removedKeys: [] },
      changedKeys: [],
      childReloaded: false,
    };
  },
} as unknown as DaemonWorkspaceService;

function makeGlobFsFactory(glob: WorkspaceFileSystem['glob']) {
  return {
    assertCanWrite: () => {},
    forRequest: () =>
      ({
        glob,
      }) as unknown as WorkspaceFileSystem,
  } satisfies WorkspaceFileSystemFactory;
}

function resolvedPath(value: string): ResolvedPath {
  return value as ResolvedPath;
}

function makeFileFsFactory(
  overrides: Partial<Record<keyof WorkspaceFileSystem, unknown>>,
) {
  return {
    assertCanWrite: () => {},
    forRequest: () =>
      ({
        resolve: vi.fn(async (input: string) => resolvedPath(`/ws/${input}`)),
        ...overrides,
      }) as unknown as WorkspaceFileSystem,
  } satisfies WorkspaceFileSystemFactory;
}

// ── SSE client helper ────────────────────────────────────────────────
async function* readSse(
  res: Response,
  signal: AbortSignal,
): AsyncGenerator<unknown> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  signal.addEventListener('abort', () => void reader.cancel().catch(() => {}));
  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
      if (dataLine) yield JSON.parse(dataLine.slice('data: '.length));
    }
  }
}

/**
 * Like `readSse` but yields the RAW frame text (so the `id:` resume-cursor
 * line is visible — `readSse` only keeps the parsed `data:` payload).
 */
async function* readSseRaw(
  res: Response,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  signal.addEventListener('abort', () => void reader.cancel().catch(() => {}));
  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      // Skip the `retry:` hint and comment-only heartbeats (no `data:` line).
      if (frame.split('\n').some((l) => l.startsWith('data: '))) yield frame;
    }
  }
}

// The frame budget starts at 15 s: a contended CI runner (many vitest
// workers per CPU) stalls the event loop for seconds, and a 2 s budget
// aborts healthy streams. Call sites that assert silence pass their own.
/** Read the next N RAW data frames (with `id:` lines) from an SSE response. */
async function takeRawFrames(
  res: Response,
  n: number,
  timeoutMs = 15_000,
): Promise<string[]> {
  const out: string[] = [];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    for await (const f of readSseRaw(res, ac.signal)) {
      out.push(f);
      if (out.length >= n) break;
    }
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  return out;
}

/** Read the next N data frames from an SSE response, then abort. */
async function takeFrames(
  res: Response,
  n: number,
  timeoutMs = 15_000,
): Promise<unknown[]> {
  const out: unknown[] = [];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    for await (const f of readSse(res, ac.signal)) {
      out.push(f);
      if (out.length >= n) break;
    }
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  return out;
}

function frameReader(res: Response) {
  const ac = new AbortController();
  const iterator = readSse(res, ac.signal)[Symbol.asyncIterator]();
  return {
    async next(timeoutMs = 15_000): Promise<unknown> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ac.abort();
          reject(new Error('Timed out waiting for SSE frame'));
        }, timeoutMs);
      });
      try {
        const result = await Promise.race([iterator.next(), timeout]);
        if (result.done) throw new Error('SSE stream ended');
        return result.value;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    close(): void {
      ac.abort();
    },
  };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

describe('ACP Streamable HTTP transport (over the wire)', () => {
  const boundWorkspace = TEST_WORKSPACE;
  let server: Server;
  let base: string;
  let bridge: FakeBridge;
  let acpHandle: AcpHttpHandle | undefined;
  let previousRuntimeDir: string | undefined;
  let runtimeDir: string;

  beforeEach(async () => {
    previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-archive-'));
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    stdioMocks.writeStderrLine.mockClear();
    setupGithubMocks.setupGithub.mockReset();
    setupGithubMocks.setupGithub.mockResolvedValue({
      kind: 'github_setup',
      workspaceCwd: TEST_WORKSPACE,
      gitRepoRoot: TEST_WORKSPACE,
      releaseTag: 'v1.2.3',
      readmeUrl: 'https://github.com/QwenLM/qwen-code-action',
      workflows: [],
      gitignore: { path: '.gitignore', status: 'unchanged' },
      warnings: [],
    });
    bridge = new FakeBridge();
    const app = express();
    app.use(express.json());
    const workspaceRememberLane = new WorkspaceRememberTaskLane(
      bridge as unknown as HttpAcpBridge,
    );
    mountWorkspaceMemoryRememberRoutes(app, {
      bridge: bridge as unknown as HttpAcpBridge,
      lane: workspaceRememberLane,
      mutate: () => (_req, _res, next) => next(),
      parseClientId: (req, res) => {
        const raw = req.get('x-qwen-client-id');
        if (raw === undefined || raw === '') return undefined;
        if (!bridge.knownClientIdSet.has(raw)) {
          res.status(400).json({
            error: `Client id "${raw}" is not registered for this workspace`,
            code: 'invalid_client_id',
            clientId: raw,
          });
          return null;
        }
        return raw;
      },
      safeBody: (req) => {
        const raw = req.body;
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          return Object.create(null) as Record<string, unknown>;
        }
        return raw as Record<string, unknown>;
      },
    });
    const archiveCoordinator = new SessionArchiveCoordinator();
    acpHandle = mountAcpHttp(app, bridge as unknown as HttpAcpBridge, {
      boundWorkspace,
      workspace: fakeWorkspace,
      enabled: true,
      workspaceRememberLane,
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge as unknown as HttpAcpBridge],
        getPersistenceTargets: () => [
          {
            workspaceCwd: boundWorkspace,
            runtimeBaseDir: Storage.getRuntimeBaseDir(),
          },
        ],
      }),
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    // Force-close any long-lived SSE sockets a test left open so
    // `server.close()` doesn't hang on them.
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    if (previousRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
    }
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  async function restartServer(opts: {
    sessionShellCommandEnabled?: boolean;
    nextBridge?: FakeBridge;
    fsFactory?: WorkspaceFileSystemFactory;
    boundWorkspace?: string;
    daemonEnv?: Readonly<NodeJS.ProcessEnv>;
    primaryTrusted?: boolean;
    generationGuard?: WorkspaceGenerationGuard;
  }): Promise<void> {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    bridge = opts.nextBridge ?? new FakeBridge();
    const boundWorkspace = opts.boundWorkspace ?? TEST_WORKSPACE;
    const app = express();
    app.use(express.json());
    const workspaceRegistry = opts.generationGuard
      ? createSingleWorkspaceRegistry({
          workspaceId: 'primary',
          workspaceCwd: boundWorkspace,
          sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
          primary: true,
          trusted: opts.primaryTrusted ?? true,
          env: { mode: 'parent-process', overlayKeys: [] },
          bridge: bridge as unknown as WorkspaceRuntime['bridge'],
          workspaceService: fakeWorkspace,
          routeFileSystemFactory: (opts.fsFactory ??
            {}) as WorkspaceFileSystemFactory,
          clientMcpSenderRegistry:
            {} as WorkspaceRuntime['clientMcpSenderRegistry'],
          generationGuard: opts.generationGuard,
        })
      : undefined;
    const archiveCoordinator = new SessionArchiveCoordinator();
    mountAcpHttp(app, bridge as unknown as HttpAcpBridge, {
      boundWorkspace,
      workspace: fakeWorkspace,
      enabled: true,
      daemonEnv: opts.daemonEnv,
      isPrimaryWorkspaceTrusted: () => opts.primaryTrusted ?? true,
      workspaceRegistry,
      fsFactory: opts.fsFactory,
      sessionShellCommandEnabled: opts.sessionShellCommandEnabled,
      workspaceRememberLane: new WorkspaceRememberTaskLane(
        bridge as unknown as HttpAcpBridge,
      ),
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () =>
          workspaceRegistry
            ? workspaceRegistry.listManaged().map((runtime) => runtime.bridge)
            : [bridge as unknown as HttpAcpBridge],
        getPersistenceTargets: () =>
          workspaceRegistry
            ? workspaceRegistry.listManaged().map((runtime) => ({
                workspaceCwd: runtime.workspaceCwd,
                runtimeBaseDir: runtime.sessionRuntimeBaseDir,
              }))
            : [
                {
                  workspaceCwd: boundWorkspace,
                  runtimeBaseDir: Storage.getRuntimeBaseDir(),
                },
              ],
      }),
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    base = `http://127.0.0.1:${addr.port}`;
  }

  async function initializeRaw(): Promise<{
    connId: string;
    body: Record<string, unknown>;
  }> {
    const res = await fetch(`${base}/acp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(res.status).toBe(200);
    const connId = res.headers.get('acp-connection-id');
    expect(connId).toBeTruthy();
    const body = (await res.json()) as Record<string, unknown>;
    return { connId: connId!, body };
  }

  async function initialize(): Promise<string> {
    const { connId, body } = await initializeRaw();
    const result = body['result'] as { protocolVersion: number };
    expect(result.protocolVersion).toBe(1);
    return connId;
  }

  function clientIdForConnection(connId: string): string {
    const clientId = acpHandle?.registry.get(connId)?.clientId;
    expect(clientId).toBeTruthy();
    return clientId!;
  }

  function post(connId: string, msg: unknown) {
    return fetch(`${base}/acp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'acp-connection-id': connId,
      },
      body: JSON.stringify(msg),
    });
  }

  function openStream(connId: string, sessionId?: string) {
    const headers: Record<string, string> = {
      accept: 'text/event-stream',
      'acp-connection-id': connId,
    };
    if (sessionId) headers['acp-session-id'] = sessionId;
    return fetch(`${base}/acp`, { headers });
  }

  // Establish ownership of the fake bridge's session ('sess-1') so the
  // ownership-gated session stream + per-session POSTs are allowed.
  async function newSession(connId: string, id = 99): Promise<void> {
    const conn = acpHandle?.registry.get(connId);
    const needsDeliveryStream =
      conn?.connStream === undefined || conn.connStream.isClosed;
    const deliveryStream = needsDeliveryStream
      ? await openStream(connId)
      : undefined;
    const delivered = deliveryStream
      ? takeFrames(deliveryStream, 1)
      : undefined;
    await post(connId, {
      jsonrpc: '2.0',
      id,
      method: 'session/new',
      params: {},
    });
    if (delivered) {
      await delivered;
    } else {
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  async function withRuntimeDir<T>(
    fn: (runtimeDir: string) => Promise<T>,
  ): Promise<T> {
    return fn(runtimeDir);
  }

  async function writeStoredSession(
    sessionId: string,
    state: 'active' | 'archived' = 'active',
    parentSessionId?: string,
    sourceType?: string,
    sourceId?: string,
  ): Promise<void> {
    const chatsDir = path.join(
      new Storage(TEST_WORKSPACE).getProjectDir(),
      'chats',
      ...(state === 'archived' ? ['archive'] : []),
    );
    await fs.mkdir(chatsDir, { recursive: true });
    const lines = [
      JSON.stringify({
        uuid: `${sessionId}-user-1`,
        parentUuid: null,
        sessionId,
        timestamp: '2026-06-30T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: TEST_WORKSPACE,
      }),
    ];
    if (parentSessionId !== undefined) {
      // Mirror ChatRecordingService.recordParentSession: one `parent_session`
      // system record near the head of the transcript that SessionService
      // rehydrates into the summary's parentSessionId.
      lines.push(
        JSON.stringify({
          uuid: `${sessionId}-parent-1`,
          parentUuid: `${sessionId}-user-1`,
          sessionId,
          timestamp: '2026-06-30T00:00:00.000Z',
          type: 'system',
          subtype: 'parent_session',
          systemPayload: { parentSessionId },
          cwd: TEST_WORKSPACE,
        }),
      );
    }
    if (sourceType !== undefined) {
      lines.push(
        JSON.stringify({
          uuid: `${sessionId}-source-1`,
          parentUuid: `${sessionId}-user-1`,
          sessionId,
          timestamp: '2026-06-30T00:00:00.000Z',
          type: 'system',
          subtype: 'session_source',
          systemPayload: {
            sourceType,
            ...(sourceId !== undefined ? { sourceId } : {}),
          },
          cwd: TEST_WORKSPACE,
        }),
      );
    }
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${lines.join('\n')}\n`,
      'utf8',
    );
  }

  it('initialize → 200 + Acp-Connection-Id; unknown conn → 404', async () => {
    await initialize();
    const bad = await post('nope', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
    });
    expect(bad.status).toBe(404);
  });

  it('initialize omits _qwen/session/shell by default', async () => {
    const { body } = await initializeRaw();
    const result = body['result'] as {
      agentCapabilities: {
        _meta: { qwen: { methods: string[] } };
      };
    };
    expect(result.agentCapabilities._meta.qwen.methods).not.toContain(
      '_qwen/session/shell',
    );
  });

  it('initialize advertises image capability at _meta.imageCapability', async () => {
    const { body } = await initializeRaw();
    const result = body['result'] as {
      agentCapabilities: {
        _meta: { imageCapability: Record<string, unknown> };
      };
    };
    expect(result.agentCapabilities._meta.imageCapability).toEqual({
      autoHandlesWrongModel: true,
      maxBytes: 10380902,
      maxImagesPerTurn: 4,
    });
  });

  it('initialize advertises _qwen/workspace/permissions methods', async () => {
    const { body } = await initializeRaw();
    const result = body['result'] as {
      agentCapabilities: {
        _meta: { qwen: { methods: string[] } };
      };
    };
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/permissions',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/permissions/set',
    );
  });

  it('initialize advertises _qwen/workspace/voice methods', async () => {
    const { body } = await initializeRaw();
    const result = body['result'] as {
      agentCapabilities: {
        _meta: { qwen: { methods: string[] } };
      };
    };
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/voice',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/voice/set',
    );
  });

  it('initialize advertises session organization methods', async () => {
    const { body } = await initializeRaw();
    const result = body['result'] as {
      agentCapabilities: {
        _meta: { qwen: { methods: string[] } };
      };
    };
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/session/update_organization',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/session_groups/list',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/session_groups/create',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/session_groups/update',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/session_groups/delete',
    );
  });

  it('initialize advertises _qwen/workspace/setup-github', async () => {
    const { body } = await initializeRaw();
    const result = body['result'] as {
      agentCapabilities: {
        _meta: { qwen: { methods: string[] } };
      };
    };
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/setup-github',
    );
  });

  it('initialize advertises workspace memory remember methods', async () => {
    const { body } = await initializeRaw();
    const result = body['result'] as {
      agentCapabilities: {
        _meta: { qwen: { methods: string[] } };
      };
    };
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/memory/remember',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/memory/remember/get',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/memory/forget',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/memory/forget/get',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/memory/dream',
    );
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/workspace/memory/dream/get',
    );
  });

  it('initialize advertises _qwen/session/shell when enabled', async () => {
    await restartServer({ sessionShellCommandEnabled: true });
    const { body } = await initializeRaw();
    const result = body['result'] as {
      agentCapabilities: {
        _meta: { qwen: { methods: string[] } };
      };
    };
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/session/shell',
    );
    expect(result.agentCapabilities._meta.qwen.methods).not.toContain(
      '_qwen/session/rewind',
    );
  });

  it('initialize advertises _qwen/session/lsp', async () => {
    const { body } = await initializeRaw();
    const result = body['result'] as {
      agentCapabilities: {
        _meta: { qwen: { methods: string[] } };
      };
    };
    expect(result.agentCapabilities._meta.qwen.methods).toContain(
      '_qwen/session/lsp',
    );
  });

  it('session/new reply rides the connection-scoped stream', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    // Give the SSE handshake a tick before POSTing.
    await new Promise((r) => setTimeout(r, 50));
    const ack = await post(connId, {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: TEST_WORKSPACE },
    });
    expect(ack.status).toBe(202);
    const [frame] = (await got) as Array<{
      id: number;
      result: {
        sessionId: string;
        configOptions: Array<{ id: string }>;
      };
    }>;
    expect(frame.id).toBe(2);
    expect(frame.result.sessionId).toBe('sess-1');
    expect(frame.result.configOptions.map((option) => option.id)).toEqual([
      'model',
      'mode',
    ]);
  });

  it.each([
    ['session/new', true],
    ['session/new', false],
    ['session/load', true],
    ['session/load', false],
    ['session/resume', true],
    ['session/resume', false],
  ] as const)(
    '%s forwards owning-session Generated UI enabled=%s in both wire shapes',
    async (method, enabled) => {
      bridge.generatedUi = {
        version: 1,
        enabled,
        ...(enabled ? {} : { reason: 'setting-disabled' }),
      };
      bridge.loadState = {};
      const connId = await initialize();
      const stream = await openStream(connId);
      const frames = takeFrames(stream, 1);
      const forgedStatus = { version: 1, enabled: !enabled };
      const ack = await post(connId, {
        jsonrpc: '2.0',
        id: 72,
        method,
        params: {
          ...(method === 'session/new'
            ? { cwd: TEST_WORKSPACE }
            : { sessionId: 'loaded-1' }),
          generatedUi: forgedStatus,
          _meta: { generatedUi: forgedStatus },
        },
      });
      expect(ack.status).toBe(202);
      const [reply] = (await frames) as Array<{
        result: Record<string, unknown>;
      }>;
      expect(reply.result['generatedUi']).toEqual(bridge.generatedUi);
      expect(reply.result['_meta']).toMatchObject({
        generatedUi: bridge.generatedUi,
      });
    },
  );

  it.each(['session/new', 'session/load', 'session/resume'])(
    '%s does not grant Generated UI from client or restored-state metadata',
    async (method) => {
      const forgedStatus = { version: 1, enabled: true };
      bridge.loadState = {
        generatedUi: forgedStatus,
        _meta: { generatedUi: forgedStatus, other: { value: 1 } },
      };
      const connId = await initialize();
      const stream = await openStream(connId);
      const frames = takeFrames(stream, 1);
      await post(connId, {
        jsonrpc: '2.0',
        id: 73,
        method,
        params: {
          ...(method === 'session/new'
            ? { cwd: TEST_WORKSPACE }
            : { sessionId: 'loaded-1' }),
          generatedUi: forgedStatus,
          _meta: { generatedUi: forgedStatus },
        },
      });
      const [reply] = (await frames) as Array<{
        result: Record<string, unknown>;
      }>;
      expect(reply.result).not.toHaveProperty('generatedUi');
      expect(reply.result).not.toHaveProperty('_meta.generatedUi');
      if (method === 'session/load') {
        expect(reply.result['_meta']).toEqual({ other: { value: 1 } });
      }
    },
  );

  it.each([true, false, undefined])(
    'session/fork returns the new owner Generated UI enabled=%s without inheriting the parent',
    async (enabled) => {
      bridge.generatedUi = { version: 1, enabled: enabled !== true };
      bridge.branchGeneratedUi =
        enabled === undefined ? undefined : { version: 1, enabled };
      const connId = await initialize();
      const stream = await openStream(connId);
      const frames = takeFrames(stream, 2);
      await newSession(connId);
      await post(connId, {
        jsonrpc: '2.0',
        id: 74,
        method: 'session/fork',
        params: {
          sessionId: 'sess-1',
          generatedUi: bridge.generatedUi,
          _meta: { generatedUi: bridge.generatedUi },
        },
      });
      const [, reply] = (await frames) as Array<{
        result: Record<string, unknown>;
      }>;
      expect(reply.result['sessionId']).toBe('branch-1');
      if (enabled === undefined) {
        expect(reply.result).not.toHaveProperty('generatedUi');
        expect(reply.result).not.toHaveProperty('_meta.generatedUi');
      } else {
        expect(reply.result['generatedUi']).toEqual(bridge.branchGeneratedUi);
        expect(reply.result['_meta']).toMatchObject({
          generatedUi: bridge.branchGeneratedUi,
        });
      }
    },
  );

  it('does not grant session ownership until the reply is delivered', async () => {
    const connId = await initialize();
    await post(connId, {
      jsonrpc: '2.0',
      id: 200,
      method: 'session/new',
      params: { cwd: TEST_WORKSPACE },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    const beforeDelivery = await openStream(connId, 'sess-1');
    expect(beforeDelivery.status).toBe(403);

    const connStream = await openStream(connId);
    const [reply] = (await takeFrames(connStream, 1)) as Array<{
      id: number;
      result: { sessionId: string };
    }>;
    expect(reply).toMatchObject({
      id: 200,
      result: { sessionId: 'sess-1' },
    });

    const afterDelivery = await openStream(connId, 'sess-1');
    expect(afterDelivery.status).toBe(200);
    await afterDelivery.body?.cancel();
  });

  it('does not mutate sessions for ownership-granting notifications', async () => {
    const connId = await initialize();
    await post(connId, {
      jsonrpc: '2.0',
      method: 'session/new',
      params: { cwd: TEST_WORKSPACE },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bridge.lastSpawnScope).toBeUndefined();
    expect(acpHandle?.registry.get(connId)?.ownedSessions.size).toBe(0);
  });

  it('does not load, resume, or fork for notification forms', async () => {
    const connId = await initialize();
    await newSession(connId);

    await post(connId, {
      jsonrpc: '2.0',
      method: 'session/load',
      params: { sessionId: 'loaded-1' },
    });
    await post(connId, {
      jsonrpc: '2.0',
      method: 'session/resume',
      params: { sessionId: 'resumed-1' },
    });
    await post(connId, {
      jsonrpc: '2.0',
      method: 'session/fork',
      params: { sessionId: 'sess-1' },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(bridge.loadRequests).toEqual([]);
    expect(bridge.resumeRequests).toEqual([]);
    expect(bridge.branchRequests).toEqual([]);
    expect(acpHandle?.registry.get(connId)?.ownedSessions).toEqual(
      new Set(['sess-1']),
    );
  });

  it('rolls back an undelivered fresh session when the connection closes', async () => {
    const connId = await initialize();
    await post(connId, {
      jsonrpc: '2.0',
      id: 201,
      method: 'session/new',
      params: { cwd: TEST_WORKSPACE },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await fetch(`${base}/acp`, {
      method: 'DELETE',
      headers: { 'acp-connection-id': connId },
    });
    await waitUntil(() => bridge.killed.includes('sess-1'));
    expect(acpHandle?.registry.get(connId)).toBeUndefined();
  });

  it('continues connection teardown when provisional detach throws synchronously', async () => {
    bridge.spawnAttached = true;
    bridge.detachThrowsSynchronously = true;
    const connId = await initialize();
    await post(connId, {
      jsonrpc: '2.0',
      id: 203,
      method: 'session/new',
      params: { cwd: TEST_WORKSPACE },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    const response = await fetch(`${base}/acp`, {
      method: 'DELETE',
      headers: { 'acp-connection-id': connId },
    });

    expect(response.status).toBe(202);
    expect(acpHandle?.registry.get(connId)).toBeUndefined();
  });

  it('removes an undelivered persistent fork when the connection closes', async () => {
    const connId = await initialize();
    await newSession(connId);
    await writeStoredSession('branch-1');
    const connStream = acpHandle?.registry.get(connId)?.connStream;
    connStream?.close();

    await post(connId, {
      jsonrpc: '2.0',
      id: 202,
      method: 'session/fork',
      params: { sessionId: 'sess-1' },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await fetch(`${base}/acp`, {
      method: 'DELETE',
      headers: { 'acp-connection-id': connId },
    });

    await waitUntil(() => bridge.killed.includes('branch-1'));
    await waitUntil(
      async () =>
        (await new SessionService(TEST_WORKSPACE).getSessionLocation(
          'branch-1',
        )) === undefined,
    );
    expect(acpHandle?.registry.get(connId)).toBeUndefined();
  });

  it('session/new rejects the daemon-owned Live Voice source namespace', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    const ack = await post(connId, {
      jsonrpc: '2.0',
      id: 89,
      method: 'session/new',
      params: {
        cwd: '/ws',
        sourceType: 'default',
        sourceId: 'realtime_voice:p1:h1:a1:forged',
      },
    });
    expect(ack.status).toBe(202);
    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number; message: string };
    }>;
    expect(frame).toMatchObject({
      id: 89,
      error: {
        code: -32602,
        message: expect.stringContaining('reserved'),
      },
    });
  });

  it('session/new rejects standalone before validating sourceId', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    const ack = await post(connId, {
      jsonrpc: '2.0',
      id: 90,
      method: 'session/new',
      params: {
        cwd: '/ws',
        sourceType: 'standalone',
        sourceId: 42,
      },
    });
    expect(ack.status).toBe(202);
    const [frame] = (await got) as Array<{
      id: number;
      error: {
        code: number;
        message: string;
        data?: { errorKind?: string };
      };
    }>;
    expect(frame).toMatchObject({
      id: 90,
      error: {
        code: -32602,
        message: expect.stringContaining('standalone'),
        data: { errorKind: 'reserved_session_source' },
      },
    });
  });

  it.each(['agent-host', 'agent'])(
    'session/new rejects the reserved %s source',
    async (sourceType) => {
      const connId = await initialize();
      const connStream = await openStream(connId);
      const got = takeFrames(connStream, 1);
      await new Promise((r) => setTimeout(r, 50));
      const ack = await post(connId, {
        jsonrpc: '2.0',
        id: 91,
        method: 'session/new',
        params: { cwd: '/ws', sourceType, sourceId: 'ag_x' },
      });
      expect(ack.status).toBe(202);
      const [frame] = (await got) as Array<{
        id: number;
        error: { code: number; data?: { errorKind?: string } };
      }>;
      expect(frame).toMatchObject({
        id: 91,
        error: {
          code: -32602,
          data: { errorKind: 'reserved_session_source' },
        },
      });
    },
  );

  it('maps workspace session admission failures to retryable RPC error data', async () => {
    bridge.spawnOrAttach = async () => {
      throw new SessionLimitExceededError(20);
    };
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    const ack = await post(connId, {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/new',
      params: { cwd: TEST_WORKSPACE },
    });
    expect(ack.status).toBe(202);
    const [frame] = (await got) as Array<{
      id: number;
      error: {
        code: number;
        data: {
          errorKind: string;
          limit: number;
          scope: string;
          retryable: boolean;
        };
      };
    }>;
    expect(frame.id).toBe(3);
    expect(frame.error.code).toBe(-32603);
    expect(frame.error.data).toMatchObject({
      errorKind: 'session_limit_exceeded',
      limit: 20,
      scope: 'workspace',
      retryable: true,
    });
  });

  it('maps total session admission failures to retryable RPC error data', async () => {
    bridge.spawnOrAttach = async () => {
      throw new TotalSessionLimitExceededError(10);
    };
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    const ack = await post(connId, {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/new',
      params: { cwd: TEST_WORKSPACE },
    });
    expect(ack.status).toBe(202);
    const [frame] = (await got) as Array<{
      id: number;
      error: {
        code: number;
        data: {
          errorKind: string;
          limit: number;
          scope: string;
          retryable: boolean;
        };
      };
    }>;
    expect(frame.id).toBe(3);
    expect(frame.error.code).toBe(-32603);
    expect(frame.error.data).toMatchObject({
      errorKind: 'session_limit_exceeded',
      limit: 10,
      scope: 'total',
      retryable: true,
    });
  });

  it('maps load admission failures to retryable RPC error data', async () => {
    bridge.spawnOrAttach = async () => {
      throw new SystemOverloadedError('event_loop_lag', 0.4, 1500);
    };
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    const ack = await post(connId, {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/new',
      params: { cwd: TEST_WORKSPACE },
    });
    expect(ack.status).toBe(202);
    const [frame] = (await got) as Array<{
      id: number;
      error: {
        code: number;
        data: {
          errorKind: string;
          httpStatus: number;
          retryable: boolean;
          reason: string;
          loadRatio: number;
          eventLoopLagP99Ms: number;
        };
      };
    }>;
    expect(frame.id).toBe(3);
    expect(frame.error.code).toBe(-32603);
    expect(frame.error.data).toMatchObject({
      errorKind: 'system_overloaded',
      httpStatus: 503,
      retryable: true,
      reason: 'event_loop_lag',
      loadRatio: 0.4,
      eventLoopLagP99Ms: 1500,
    });
  });

  it.each(['full', 'summary'] as const)(
    'accepts the daemon eventDetailMode extension over ACP: %s',
    async (eventDetailMode) => {
      const send = vi.spyOn(bridge, 'sendPrompt');
      const connId = await initialize();
      await newSession(connId);
      const ack = await post(connId, {
        jsonrpc: '2.0',
        id: 5,
        method: 'session/prompt',
        params: {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'hello' }],
          eventDetailMode,
        },
      });
      expect(ack.status).toBe(202);
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          'sess-1',
          expect.objectContaining({ eventDetailMode }),
          expect.any(AbortSignal),
          expect.anything(),
        ),
      );
    },
  );

  it.each([
    { meta: undefined, context: {} },
    { meta: { 'qwen.daemon.submittedPrompt': 'forged' }, context: {} },
    {
      meta: {
        'qwen.submittedPrompt': 'label',
        'qwen.daemon.channelPromptAuthorization': 'revoked-worker',
      },
      context: {},
    },
    {
      meta: { 'qwen.submittedPrompt': ' original text\n' },
      context: { submittedPrompt: ' original text\n' },
    },
  ])(
    'admits only public submission declarations over ACP HTTP: $meta',
    async ({ meta, context }) => {
      const send = vi.spyOn(bridge, 'sendPrompt');
      const connId = await initialize();
      await newSession(connId);
      const ack = await post(connId, {
        jsonrpc: '2.0',
        id: 5,
        method: 'session/prompt',
        params: {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'wrapper' }],
          ...(meta ? { _meta: meta } : {}),
        },
      });
      expect(ack.status).toBe(202);
      await vi.waitFor(() => expect(send).toHaveBeenCalled());
      expect(send).toHaveBeenCalledWith(
        'sess-1',
        expect.anything(),
        expect.any(AbortSignal),
        expect.objectContaining({
          ...context,
        }),
      );
      if (Object.keys(context).length === 0) {
        expect((send.mock.calls[0] as unknown[])[3]).not.toHaveProperty(
          'submittedPrompt',
        );
      }
    },
  );

  it('prompt streams session/update then the final result', async () => {
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: { sessionUpdate: 'agent_message_chunk' },
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeFrames(sessStream, 2);
    await new Promise((r) => setTimeout(r, 50));
    const ack = await post(connId, {
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
    });
    expect(ack.status).toBe(202);
    const frames = (await got) as Array<Record<string, unknown>>;
    expect(frames[0]['method']).toBe('session/update');
    expect(
      (frames[1] as { id: number; result: { stopReason: string } }).id,
    ).toBe(5);
    expect(
      (frames[1] as { result: { stopReason: string } }).result.stopReason,
    ).toBe('end_turn');
  });

  it('live session/update frames carry an SSE `id:` resume cursor', async () => {
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: { sessionUpdate: 'agent_message_chunk' },
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeRawFrames(sessStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
    });
    const frames = await got;
    // `pushQueue` stamps bus ids from 1, so the first session_update is id 1.
    // The frame MUST carry `id: 1` before its `data:` line — that is the
    // cursor an SSE client echoes as `Last-Event-ID` on reconnect.
    expect(frames[0]).toMatch(/(^|\n)id: 1\ndata: /);
    expect(frames[0]).toContain('"method":"session/update"');
  });

  it('GET Last-Event-ID flows to subscribeEvents as the resume cursor', async () => {
    const connId = await initialize();
    await newSession(connId);

    // Reconnect carrying a cursor → subscribeEvents gets lastEventId=42.
    const resumed = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': 'sess-1',
        'last-event-id': '42',
      },
    });
    await waitUntil(() => bridge.subscribeCalls.length >= 1);
    expect(bridge.subscribeCalls.at(-1)).toEqual({
      sessionId: 'sess-1',
      lastEventId: 42,
    });
    await resumed.body?.cancel().catch(() => {});

    // A non-numeric header is rejected (logged) → live-only (undefined).
    const bad = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': 'sess-1',
        'last-event-id': 'not-a-number',
      },
    });
    await waitUntil(() => bridge.subscribeCalls.length >= 2);
    expect(bridge.subscribeCalls.at(-1)).toEqual({
      sessionId: 'sess-1',
      lastEventId: undefined,
    });
    await bad.body?.cancel().catch(() => {});

    // A fresh stream with no header → live-only (undefined), as before.
    const fresh = await openStream(connId, 'sess-1');
    await waitUntil(() => bridge.subscribeCalls.length >= 3);
    expect(bridge.subscribeCalls.at(-1)).toEqual({
      sessionId: 'sess-1',
      lastEventId: undefined,
    });
    await fresh.body?.cancel().catch(() => {});
  });

  it('GET X-Qwen-Event-Epoch flows to subscribeEvents; invalid values degrade to "not provided"', async () => {
    const connId = await initialize();
    await newSession(connId);

    // Reconnect carrying cursor + epoch → subscribeEvents gets both.
    const resumed = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': 'sess-1',
        'last-event-id': '42',
        'x-qwen-event-epoch': 'epoch-abc',
      },
    });
    await waitUntil(() => bridge.subscribeCalls.length >= 1);
    expect(bridge.subscribeCalls.at(-1)).toEqual({
      sessionId: 'sess-1',
      lastEventId: 42,
      epoch: 'epoch-abc',
    });
    // The stream advertises the CURRENT bus epoch back to the client so it
    // can pair future cursors with it (DAEMON-001).
    expect(resumed.headers.get('x-qwen-event-epoch')).toBe('fake-epoch');
    await resumed.body?.cancel().catch(() => {});

    // An out-of-charset token is rejected (logged) → treated as absent.
    const bad = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': 'sess-1',
        'last-event-id': '42',
        'x-qwen-event-epoch': 'not a valid token!',
      },
    });
    await waitUntil(() => bridge.subscribeCalls.length >= 2);
    expect(bridge.subscribeCalls.at(-1)).toEqual({
      sessionId: 'sess-1',
      lastEventId: 42,
      epoch: undefined,
    });
    await bad.body?.cancel().catch(() => {});
  });

  it('real close-then-reconnect order keeps ownership (no 403) + prompt alive, resumes via Last-Event-ID', async () => {
    let promptSignal: AbortSignal | undefined;
    bridge.promptBehavior = async (_s, q, signal) => {
      promptSignal = signal;
      q.push({
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: { sessionUpdate: 'agent_message_chunk' },
        },
      });
      // Keep the prompt running across the disconnect + reconnect.
      await new Promise((r) => setTimeout(r, 1000));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const s1 = await openStream(connId, 'sess-1');
    await waitUntil(() => bridge.subscribeCalls.length >= 1); // pump subscribed
    const r1 = frameReader(s1);
    const ack = await post(connId, {
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
    });
    expect(ack.status).toBe(202);
    await r1.next(); // first content frame (bus id 1)

    // Close the OLD stream FIRST — the real EventSource/proxy order (the
    // existing reconnect tests overlap streams, hiding this).
    r1.close();
    await s1.body?.cancel().catch(() => {});
    // Wait until the daemon has PROCESSED the close (old pump's signal aborted).
    await waitUntil(() => bridge.subscribeSignals[0]?.aborted === true);

    // Detach-with-grace, NOT teardown: the in-flight prompt must survive.
    expect(promptSignal?.aborted).toBe(false);

    // Reconnect carrying the cursor — must be 200 (ownership kept), not 403.
    const s2 = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': 'sess-1',
        'last-event-id': '1',
      },
    });
    expect(s2.status).toBe(200);
    await waitUntil(() => bridge.subscribeCalls.length >= 2);
    expect(bridge.subscribeCalls.at(-1)).toEqual({
      sessionId: 'sess-1',
      lastEventId: 1,
    });
    expect(promptSignal?.aborted).toBe(false); // still alive after reconnect
    await s2.body?.cancel().catch(() => {});
  });

  it('on resume, a reply buffered during the gap is flushed on replay_complete — AFTER replayed content, NOT on the pre-replay state_resync_required frame', async () => {
    // Guards the core §1.8 ordering invariant end-to-end through the pump:
    // the EventBus emits `state_resync_required` BEFORE the replay frames (then
    // `replay_complete` at the end). If the deferred id-less reply were flushed
    // on the resync frame it would land ahead of the replayed content — the
    // truncated-body failure this PR fixes. It must flush on `replay_complete`.
    let openGate: () => void = () => {};
    const gate = new Promise<void>((r) => {
      openGate = r;
    });
    bridge.promptBehavior = async (_s, _q) => {
      // Hold the prompt open across the disconnect; its result is produced
      // only after the gate opens (i.e. during the detach gap) → buffered.
      await gate;
      return { stopReason: 'end_turn' };
    };

    const connId = await initialize();
    await newSession(connId);
    const s1 = await openStream(connId, 'sess-1');
    await waitUntil(() => bridge.subscribeCalls.length >= 1);
    const ack = await post(connId, {
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'go' }] },
    });
    expect(ack.status).toBe(202);

    // Close s1 → detach-with-grace (old pump's signal aborts).
    await s1.body?.cancel().catch(() => {});
    await waitUntil(() => bridge.subscribeSignals[0]?.aborted === true);

    // Now release the prompt: its result is sent while detached → buffered as an
    // id-less reply. Settle briefly so it lands in the buffer before reconnect
    // (same in-process settle idiom the harness uses elsewhere).
    openGate();
    await new Promise((r) => setTimeout(r, 50));

    // Reconnect carrying a cursor → the buffered id-less reply is DEFERRED.
    const s2 = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': 'sess-1',
        'last-event-id': '0',
      },
    });
    expect(s2.status).toBe(200);
    await waitUntil(() => bridge.subscribeCalls.length >= 2);

    // Drive the resume sequence the real EventBus would: resync FIRST, then the
    // replayed content, then replay_complete.
    const q2 = bridge.queues.get('sess-1')!;
    q2.push({
      type: 'state_resync_required',
      data: { reason: 'ring_evicted' },
    });
    q2.push({
      type: 'session_update',
      data: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'agent_message_chunk', text: 'REPLAYED' },
      },
    });
    q2.push({ type: 'replay_complete', data: { replayedCount: 1 } });

    const r2 = frameReader(s2);
    const order: string[] = [];
    try {
      // Read until we've seen the deferred reply (or a safety cap).
      for (let i = 0; i < 8 && !order.includes('reply'); i++) {
        const f = (await r2.next()) as {
          method?: string;
          result?: unknown;
          params?: { kind?: string; update?: { text?: string } };
        };
        if (f.method === undefined && 'result' in f) order.push('reply');
        else if (f.params?.kind === 'state_resync_required')
          order.push('resync');
        else if (f.params?.update?.text === 'REPLAYED') order.push('content');
        else if (f.params?.kind === 'replay_complete')
          order.push('replay_complete');
      }
    } finally {
      r2.close();
    }

    // The reply must arrive AFTER the replayed content (and thus after the
    // pre-replay resync frame) — not flushed early on state_resync_required.
    expect(order).toContain('reply');
    expect(order).toContain('content');
    expect(order.indexOf('content')).toBeLessThan(order.indexOf('reply'));
    expect(order.indexOf('resync')).toBeLessThan(order.indexOf('content'));
  });

  it('on resume, an ANCHORED deferred reply releases mid-replay at its watermark — after the anchor content, BEFORE replay_complete (end-to-end through getSessionLastEventId)', async () => {
    // Exercises the anchored watermark path end-to-end: `replySession` stamps
    // the reply with `anchorId = getSessionLastEventId(sessionId)` (a real
    // number here, not the undefined fallback), so the reply is held until the
    // pump has DELIVERED content through that id — then released MID-replay,
    // before `replay_complete`. This distinguishes the watermark release from
    // the unanchored "release at replay_complete" path (covered above): the
    // reply must land between the anchor content and the replay boundary, and
    // NOT before the content that precedes its watermark.
    bridge.sessionLastEventId = 2; // reply's watermark anchors at bus id 2.
    let openGate: () => void = () => {};
    const gate = new Promise<void>((r) => {
      openGate = r;
    });
    bridge.promptBehavior = async (_s, _q) => {
      await gate; // result produced during the detach gap → buffered.
      return { stopReason: 'end_turn' };
    };

    const connId = await initialize();
    await newSession(connId);
    const s1 = await openStream(connId, 'sess-1');
    await waitUntil(() => bridge.subscribeCalls.length >= 1);
    const ack = await post(connId, {
      jsonrpc: '2.0',
      id: 7,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'go' }] },
    });
    expect(ack.status).toBe(202);

    // Close s1 → detach-with-grace; release the prompt while detached so its
    // reply buffers as a deferred reply WITH anchorId=2.
    await s1.body?.cancel().catch(() => {});
    await waitUntil(() => bridge.subscribeSignals[0]?.aborted === true);
    openGate();
    await new Promise((r) => setTimeout(r, 50));

    // Reconnect carrying a cursor → replay in flight, the reply is DEFERRED.
    const s2 = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': 'sess-1',
        'last-event-id': '0',
      },
    });
    expect(s2.status).toBe(200);
    await waitUntil(() => bridge.subscribeCalls.length >= 2);

    // Clean replay (no eviction): two id-bearing content frames straddling the
    // watermark, then replay_complete. The reply must release on id=2, NOT id=1.
    const q2 = bridge.queues.get('sess-1')!;
    q2.push({
      type: 'session_update',
      id: 1,
      data: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'agent_message_chunk', text: 'C1' },
      },
    });
    q2.push({
      type: 'session_update',
      id: 2,
      data: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'agent_message_chunk', text: 'C2' },
      },
    });
    q2.push({ type: 'replay_complete', data: { replayedCount: 2 } });

    const r2 = frameReader(s2);
    const order: string[] = [];
    try {
      // Read past the reply through to the replay boundary so the ordering of
      // reply vs replay_complete is observable (the distinguishing assertion).
      for (let i = 0; i < 12 && !order.includes('replay_complete'); i++) {
        const f = (await r2.next()) as {
          method?: string;
          result?: unknown;
          params?: { kind?: string; update?: { text?: string } };
        };
        if (f.method === undefined && 'result' in f) order.push('reply');
        else if (f.params?.update?.text === 'C1') order.push('c1');
        else if (f.params?.update?.text === 'C2') order.push('c2');
        else if (f.params?.kind === 'replay_complete')
          order.push('replay_complete');
      }
    } finally {
      r2.close();
    }

    // Held through the pre-watermark content (c1), released ON the watermark
    // (c2) MID-replay, and BEFORE the replay boundary — the anchor, not the
    // replay_complete boundary, gated the release.
    expect(order).toContain('reply');
    expect(order).toContain('c1');
    expect(order).toContain('c2');
    expect(order).toContain('replay_complete');
    expect(order.indexOf('c1')).toBeLessThan(order.indexOf('c2'));
    expect(order.indexOf('c2')).toBeLessThan(order.indexOf('reply'));
    expect(order.indexOf('reply')).toBeLessThan(
      order.indexOf('replay_complete'),
    );
  });

  it('GET Last-Event-ID past MAX_SAFE_INTEGER → live-only (undefined)', async () => {
    const connId = await initialize();
    await newSession(connId);
    const overflow = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': 'sess-1',
        'last-event-id': '9007199254740992', // MAX_SAFE_INTEGER + 1
      },
    });
    await waitUntil(() => bridge.subscribeCalls.length >= 1);
    expect(bridge.subscribeCalls.at(-1)).toEqual({
      sessionId: 'sess-1',
      lastEventId: undefined,
    });
    await overflow.body?.cancel().catch(() => {});
  });

  it('a replayed permission_request reuses the pending entry (idempotent, same outbound id)', async () => {
    bridge.promptBehavior = async (_s, q) => {
      const perm = {
        requestId: 'perm-1',
        sessionId: 'sess-1',
        toolCall: { name: 'shell' },
        options: [{ optionId: 'allow', name: 'Allow' }],
      };
      q.push({ type: 'permission_request', data: perm });
      // Simulate a ring replay re-delivering the SAME bridge request (a
      // reconnect whose Last-Event-ID precedes the still-pending permission).
      q.push({ type: 'permission_request', data: perm });
      await new Promise((r) => setTimeout(r, 50));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const sess = await openStream(connId, 'sess-1');
    await waitUntil(() => bridge.subscribeCalls.length >= 1);
    const reader = frameReader(sess);
    await post(connId, {
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'go' }] },
    });
    const f1 = (await reader.next()) as { method: string; id: unknown };
    const f2 = (await reader.next()) as { method: string; id: unknown };
    expect(f1.method).toBe('session/request_permission');
    expect(f2.method).toBe('session/request_permission');
    // SAME outbound JSON-RPC id ⇒ one pending entry reused, not a 2nd orphan.
    expect(f1.id).toBe(f2.id);
    reader.close();
  });

  it('permission request round-trips agent→client→agent', async () => {
    let resolvedWith: unknown;
    bridge.respondToSessionPermission = ((
      _s: string,
      _r: string,
      resp: unknown,
    ) => {
      resolvedWith = resp;
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-1',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const reader = frameReader(sessStream);
    try {
      await new Promise((r) => setTimeout(r, 50));
      await post(connId, {
        jsonrpc: '2.0',
        id: 7,
        method: 'session/prompt',
        params: {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'rm' }],
        },
      });
      const reqFrame = (await reader.next()) as {
        id: number;
        method: string;
        params: { _meta: Record<string, { requestId: string }> };
      };
      expect(reqFrame.method).toBe('session/request_permission');
      expect(reqFrame.params._meta['qwen'].requestId).toBe('perm-1');
      // Client answers with a JSON-RPC response echoing the issued id.
      await post(connId, {
        jsonrpc: '2.0',
        id: reqFrame.id,
        result: { outcome: { outcome: 'selected', optionId: 'allow' } },
      });
      await waitUntil(() => resolvedWith !== undefined);
      expect(resolvedWith).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      });
    } finally {
      reader.close();
    }
  });

  it('suspends the designated workflow voter after remote grace while its prompt runs', async () => {
    const connId = await initialize();
    await newSession(connId);
    const conn = acpHandle!.registry.get(connId)!;
    conn.preserveRunningPromptsOnDisconnect = true;
    const originalStream = await openStream(connId, 'sess-1');
    await waitUntil(() => bridge.subscribeCalls.length === 1);
    const binding = conn.sessions.get('sess-1')!;
    const resume = vi.fn();
    bridge.suspendClientWorkflowApprovals.mockReturnValue(resume);
    let finishPrompt!: () => void;
    const promptFinished = new Promise<void>((resolve) => {
      finishPrompt = resolve;
    });
    bridge.promptBehavior = async () => {
      await promptFinished;
      return { stopReason: 'end_turn' };
    };
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 5,
        method: 'session/prompt',
        params: {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'Follow-up' }],
        },
      });
      await waitUntil(() => binding.promptAbort !== undefined);
      conn.detachSessionStream('sess-1', binding.stream!, 1);
      await originalStream.body?.cancel().catch(() => {});
      await waitUntil(
        () => bridge.suspendClientWorkflowApprovals.mock.calls.length > 0,
      );
      expect(
        bridge.suspendClientWorkflowApprovals,
      ).toHaveBeenCalledExactlyOnceWith('sess-1', 'client-1');
      expect(binding.promptAbort?.signal.aborted).toBe(false);
      expect(conn.ownsSession('sess-1')).toBe(true);
      expect(conn.pending.size).toBe(0);
      const resumed = await openStream(connId, 'sess-1');
      expect(resume).toHaveBeenCalledTimes(1);
      await resumed.body?.cancel().catch(() => {});
    } finally {
      finishPrompt();
      await originalStream.body?.cancel().catch(() => {});
    }
  });

  it.each([
    'disconnect',
    'observer RPC error',
    'forbidden vote',
    'cross-connection vote',
    'originator RPC error',
  ] as const)(
    'handles workflow approval copies independently through %s',
    async (failure) => {
      const vote = vi
        .spyOn(bridge, 'respondToSessionPermission')
        .mockReturnValue(true);
      const ownerId = await initialize();
      await newSession(ownerId);
      const owner = acpHandle!.registry.get(ownerId)!;
      const ownerReader = frameReader(await openStream(ownerId, 'sess-1'));
      await waitUntil(() => bridge.queues.has('sess-1'));
      const ownerQueue = bridge.queues.get('sess-1')!;
      const originatorClientId = owner.sessions.get('sess-1')!.clientId;
      expect(originatorClientId).toBe('client-1');
      const observerId = await initialize();
      bridge.spawnClientId = 'observer-client';
      await newSession(observerId);
      const observer = acpHandle!.registry.get(observerId)!;
      const observerReader = frameReader(
        await openStream(observerId, 'sess-1'),
      );
      try {
        await waitUntil(() => bridge.queues.get('sess-1') !== ownerQueue);
        const observerQueue = bridge.queues.get('sess-1')!;
        const permission = {
          type: 'permission_request',
          originatorClientId,
          data: {
            requestId: 'workflow-approval',
            sessionId: 'sess-1',
            toolCall: {
              toolCallId: 'workflow-tool',
              title: 'Edit fixture',
              _meta: {
                workflowApproval: true,
                backgroundWorkflowApproval: true,
              },
            },
            options: [{ optionId: 'allow', name: 'Allow' }],
          },
        } as const;
        ownerQueue.push(permission);
        observerQueue.push(permission);
        const ownerFrame = (await ownerReader.next()) as { id: string };
        // Outbound request ids are minted per connection: each copy has
        // its own.
        const observerFrame = (await observerReader.next()) as { id: string };
        expect(observerFrame.id).not.toBe(ownerFrame.id);
        expect(owner.pending.size).toBe(1);
        expect(observer.pending.size).toBe(1);
        const selected = {
          outcome: { outcome: 'selected', optionId: 'allow' },
        };
        if (failure === 'disconnect') {
          await fetch(`${base}/acp`, {
            method: 'DELETE',
            headers: { 'acp-connection-id': observerId },
          });
          await waitUntil(() => observer.pending.size === 0);
        } else {
          if (failure === 'forbidden vote') {
            vote.mockImplementationOnce(() => {
              throw new PermissionForbiddenError(
                'workflow-approval',
                'sess-1',
                'designated_mismatch',
              );
            });
          }
          const votes =
            failure === 'forbidden vote' || failure === 'cross-connection vote';
          await post(
            failure === 'originator RPC error' ? ownerId : observerId,
            {
              jsonrpc: '2.0',
              // A real observer answers its own copy; a co-owner may also
              // answer the owner's copy by its id.
              id:
                failure === 'observer RPC error'
                  ? observerFrame.id
                  : ownerFrame.id,
              ...(votes
                ? { result: selected }
                : { error: { code: -32603, message: 'Client failure' } }),
            },
          );
          if (votes) {
            await waitUntil(() => vote.mock.calls.length > 0);
          }
        }
        if (failure === 'cross-connection vote') {
          // The vote resolves the approval and drops only the voter's own
          // copy; the owner's copy stays until the bridge reports it
          // resolved.
          expect(vote).toHaveBeenCalledExactlyOnceWith(
            'sess-1',
            'workflow-approval',
            selected,
            expect.any(Object),
          );
          expect(observer.pending.size).toBe(0);
          expect(owner.pending.has(ownerFrame.id)).toBe(true);
          ownerQueue.push({
            type: 'permission_resolved',
            data: { requestId: 'workflow-approval', sessionId: 'sess-1' },
          });
          await waitUntil(() => owner.pending.size === 0);
          return;
        }
        if (failure !== 'originator RPC error') {
          expect(owner.pending.has(ownerFrame.id)).toBe(true);
          expect(vote).toHaveBeenCalledTimes(
            failure === 'forbidden vote' ? 1 : 0,
          );
          await post(ownerId, {
            jsonrpc: '2.0',
            id: ownerFrame.id,
            result: selected,
          });
        }
        await waitUntil(() => owner.pending.size === 0);
        expect(vote).toHaveBeenCalledTimes(
          failure === 'forbidden vote' ? 2 : 1,
        );
        expect(vote.mock.calls.at(-1)).toEqual([
          'sess-1',
          'workflow-approval',
          failure === 'originator RPC error'
            ? { outcome: { outcome: 'cancelled' } }
            : selected,
          expect.any(Object),
        ]);
        if (failure !== 'disconnect') {
          expect(observer.pending.size).toBe(1);
          observerQueue.push({
            type: 'permission_resolved',
            data: { requestId: 'workflow-approval', sessionId: 'sess-1' },
          });
          await waitUntil(() => observer.pending.size === 0);
        }
      } finally {
        ownerReader.close();
        observerReader.close();
      }
    },
  );

  it('ends an origin-less background workflow approval on the holding connection RPC error', async () => {
    // A cron or runtime-goal turn has no originator, so its run's approval
    // carries none: the holder's error must still settle it.
    const vote = vi
      .spyOn(bridge, 'respondToSessionPermission')
      .mockReturnValue(true);
    const ownerId = await initialize();
    await newSession(ownerId);
    const owner = acpHandle!.registry.get(ownerId)!;
    const ownerReader = frameReader(await openStream(ownerId, 'sess-1'));
    try {
      await waitUntil(() => bridge.queues.has('sess-1'));
      bridge.queues.get('sess-1')!.push({
        type: 'permission_request',
        data: {
          requestId: 'workflow-approval',
          sessionId: 'sess-1',
          toolCall: {
            toolCallId: 'workflow-tool',
            title: 'Edit fixture',
            _meta: { workflowApproval: true, backgroundWorkflowApproval: true },
          },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      const frame = (await ownerReader.next()) as { id: string };
      expect(owner.pending.size).toBe(1);
      await post(ownerId, {
        jsonrpc: '2.0',
        id: frame.id,
        error: { code: -32603, message: 'Client failure' },
      });
      await waitUntil(() => owner.pending.size === 0);
      expect(vote).toHaveBeenCalledExactlyOnceWith(
        'sess-1',
        'workflow-approval',
        { outcome: { outcome: 'cancelled' } },
        expect.any(Object),
      );
    } finally {
      ownerReader.close();
    }
  });

  it('cross-connection permission response resolves for a co-owned session', async () => {
    let resolvedWith: unknown;
    let voteCount = 0;
    bridge.respondToSessionPermission = ((
      sessionId: string,
      requestId: string,
      resp: unknown,
    ) => {
      voteCount += 1;
      resolvedWith = { sessionId, requestId, resp };
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-cross',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      return { stopReason: 'end_turn' };
    };
    const streamConnId = await initialize();
    await newSession(streamConnId);
    const voterConnId = await initialize();
    await newSession(voterConnId, 100);
    const sessStream = await openStream(streamConnId, 'sess-1');
    const reader = frameReader(sessStream);
    try {
      await post(streamConnId, {
        jsonrpc: '2.0',
        id: 7,
        method: 'session/prompt',
        params: {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'rm' }],
        },
      });
      const reqFrame = (await reader.next()) as { id: string };
      await post(voterConnId, {
        jsonrpc: '2.0',
        id: reqFrame.id,
        result: { outcome: { outcome: 'selected', optionId: 'allow' } },
      });
      await waitUntil(() => resolvedWith !== undefined);
      expect(resolvedWith).toEqual({
        sessionId: 'sess-1',
        requestId: 'perm-cross',
        resp: { outcome: { outcome: 'selected', optionId: 'allow' } },
      });
      expect(voteCount).toBe(1);
      // The resolved entry must be removed so a duplicate vote on the same id
      // can't reach the bridge again — locks down the cross-connection cleanup
      // (dropResolvedPermission) that is the core of this PR.
      await post(voterConnId, {
        jsonrpc: '2.0',
        id: reqFrame.id,
        result: { outcome: { outcome: 'selected', optionId: 'allow' } },
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(voteCount).toBe(1);
    } finally {
      reader.close();
    }
  });

  it('session/permission method resolves cross-connection for a co-owned session', async () => {
    let resolvedWith: unknown;
    let voteCount = 0;
    bridge.respondToSessionPermission = ((
      sessionId: string,
      requestId: string,
      resp: unknown,
    ) => {
      voteCount += 1;
      resolvedWith = { sessionId, requestId, resp };
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-cross-method',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 300));
      return { stopReason: 'end_turn' };
    };
    const streamConnId = await initialize();
    await newSession(streamConnId);
    const voterConnId = await initialize();
    await newSession(voterConnId, 100); // co-owns sess-1
    const sessStream = await openStream(streamConnId, 'sess-1');
    const sessReader = frameReader(sessStream);
    const voterConnStream = await openStream(voterConnId);
    const voterReader = frameReader(voterConnStream);
    try {
      await post(streamConnId, {
        jsonrpc: '2.0',
        id: 7,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      await sessReader.next(); // request_permission registers the entry on A
      // Connection B (co-owner) votes via the session/permission method.
      await post(voterConnId, {
        jsonrpc: '2.0',
        id: 41,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-cross-method',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      // Ack {} is delivered on B's connection stream.
      const ack = (await voterReader.next()) as {
        id: number;
        result?: unknown;
      };
      expect(ack).toEqual({ jsonrpc: '2.0', id: 41, result: {} });
      expect(resolvedWith).toEqual({
        sessionId: 'sess-1',
        requestId: 'perm-cross-method',
        resp: { outcome: { outcome: 'selected', optionId: 'allow' } },
      });
      expect(voteCount).toBe(1);
      // B has no pending entry of its own (only A streamed the request), so its
      // vote must NOT delete A's sibling entry — under the consensus policy that
      // would drop a still-needed co-owner request. A's entry therefore survives,
      // and a second vote still routes through to the bridge (rather than the
      // handler 404-ing on a wrongly-deleted entry).
      await post(voterConnId, {
        jsonrpc: '2.0',
        id: 42,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-cross-method',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      const ack2 = (await voterReader.next()) as {
        id: number;
        result?: unknown;
      };
      expect(ack2).toEqual({ jsonrpc: '2.0', id: 42, result: {} });
      expect(voteCount).toBe(2);
    } finally {
      sessReader.close();
      voterReader.close();
    }
  });

  it('session/permission forwards AskUserQuestion answers and drops unknown fields', async () => {
    let forwarded: unknown;
    bridge.respondToSessionPermission = ((
      _sessionId: string,
      _requestId: string,
      resp: unknown,
    ) => {
      forwarded = resp;
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-ans',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 43,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      await sessReader.next(); // request_permission
      await post(connId, {
        jsonrpc: '2.0',
        id: 44,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-ans',
          // Extra outcome sub-field (`force`) and top-level junk (`bogus`) must
          // be stripped; the AskUserQuestion `answers` map must be forwarded.
          outcome: { outcome: 'selected', optionId: 'allow', force: true },
          answers: { q1: 'a1', q2: 'a2' },
          bogus: 'nope',
        },
      });
      const ack = (await connReader.next()) as { id: number; result?: unknown };
      expect(ack).toEqual({ jsonrpc: '2.0', id: 44, result: {} });
      expect(forwarded).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
        answers: { q1: 'a1', q2: 'a2' },
      });
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it('session/permission drops a malformed answers payload (non-string values)', async () => {
    let forwarded: unknown;
    bridge.respondToSessionPermission = ((
      _sessionId: string,
      _requestId: string,
      resp: unknown,
    ) => {
      forwarded = resp;
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-bad-ans',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 51,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      await sessReader.next(); // request_permission
      await post(connId, {
        jsonrpc: '2.0',
        id: 52,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-bad-ans',
          outcome: { outcome: 'selected', optionId: 'allow' },
          // Non-string value → not an object map of strings → dropped.
          answers: { q1: 42 },
        },
      });
      expect((await connReader.next()) as unknown).toMatchObject({ id: 52 });
      // The vote still lands, but the malformed answers are not forwarded.
      expect(forwarded).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      });
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it('session/permission forwards an object _meta and drops a non-object _meta', async () => {
    const seen: unknown[] = [];
    bridge.respondToSessionPermission = ((
      _sessionId: string,
      _requestId: string,
      resp: unknown,
    ) => {
      seen.push(resp);
      return true;
    }) as never;
    let nextReq = 0;
    bridge.promptBehavior = async (_s, q) => {
      nextReq += 1;
      q.push({
        type: 'permission_request',
        data: {
          requestId: `perm-meta-${nextReq}`,
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      // Round 1: object _meta is preserved verbatim (nested shape survives).
      await post(connId, {
        jsonrpc: '2.0',
        id: 45,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'a' }] },
      });
      await sessReader.next();
      await post(connId, {
        jsonrpc: '2.0',
        id: 46,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-meta-1',
          outcome: { outcome: 'selected', optionId: 'allow' },
          _meta: { qwen: { trace: 't1' } },
        },
      });
      expect((await connReader.next()) as unknown).toMatchObject({ id: 46 });
      expect(seen.at(-1)).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
        _meta: { qwen: { trace: 't1' } },
      });
      // Round 2: a non-object _meta (string) is dropped, not forwarded.
      await post(connId, {
        jsonrpc: '2.0',
        id: 47,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'b' }] },
      });
      await sessReader.next();
      await post(connId, {
        jsonrpc: '2.0',
        id: 48,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-meta-2',
          outcome: { outcome: 'selected', optionId: 'allow' },
          _meta: 'not-an-object',
        },
      });
      expect((await connReader.next()) as unknown).toMatchObject({ id: 48 });
      expect(seen.at(-1)).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      });
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it('session/permission runs the cancel fallback and rethrows on an unexpected bridge error', async () => {
    const calls: Array<{ requestId: string; resp: unknown }> = [];
    bridge.respondToSessionPermission = ((
      _sessionId: string,
      requestId: string,
      resp: unknown,
    ) => {
      calls.push({ requestId, resp });
      // First call (the vote) throws an unmapped error; the cancel fallback's
      // call (cancelled outcome) is allowed through.
      if (
        (resp as { outcome?: { outcome?: string } })?.outcome?.outcome !==
        'cancelled'
      ) {
        throw new Error('unexpected bridge failure');
      }
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-boom',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 49,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      await sessReader.next(); // request_permission
      await post(connId, {
        jsonrpc: '2.0',
        id: 50,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-boom',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      const frame = (await connReader.next()) as {
        id: number;
        error: { code: number };
      };
      // Unmapped error → generic INTERNAL_ERROR from the outer dispatcher catch.
      expect(frame.id).toBe(50);
      expect(frame.error.code).toBe(-32603);
      // The cancel fallback ran: the bridge saw a second call carrying the
      // cancelled outcome.
      expect(
        calls.some(
          (c) =>
            (c.resp as { outcome?: { outcome?: string } })?.outcome?.outcome ===
            'cancelled',
        ),
      ).toBe(true);
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it('ignores cross-connection permission responses for unowned sessions', async () => {
    const votes: unknown[] = [];
    bridge.respondToSessionPermission = ((
      _sessionId: string,
      _requestId: string,
      resp: unknown,
    ) => {
      votes.push(resp);
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-unowned',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 60));
      return { stopReason: 'end_turn' };
    };
    const streamConnId = await initialize();
    await newSession(streamConnId);
    const voterConnId = await initialize();
    const sessStream = await openStream(streamConnId, 'sess-1');
    const reader = frameReader(sessStream);
    try {
      await post(streamConnId, {
        jsonrpc: '2.0',
        id: 7,
        method: 'session/prompt',
        params: {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'rm' }],
        },
      });
      const reqFrame = (await reader.next()) as { id: string };
      await post(voterConnId, {
        jsonrpc: '2.0',
        id: reqFrame.id,
        result: { outcome: { outcome: 'selected', optionId: 'allow' } },
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(votes).toEqual([]);

      await post(streamConnId, {
        jsonrpc: '2.0',
        id: reqFrame.id,
        result: { outcome: { outcome: 'selected', optionId: 'allow' } },
      });
      await waitUntil(() => votes.length === 1);
    } finally {
      reader.close();
    }
  });

  it('session/permission resolves by bridge request id and replies on the connection stream', async () => {
    let resolvedWith: unknown;
    bridge.respondToSessionPermission = ((
      sessionId: string,
      requestId: string,
      resp: unknown,
    ) => {
      resolvedWith = { sessionId, requestId, resp };
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-route',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 7,
        method: 'session/prompt',
        params: {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'rm' }],
        },
      });
      await sessReader.next();
      await post(connId, {
        jsonrpc: '2.0',
        id: 8,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-route',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      const ack = (await connReader.next()) as {
        id: number;
        result?: unknown;
      };
      expect(ack).toEqual({ jsonrpc: '2.0', id: 8, result: {} });
      expect(resolvedWith).toEqual({
        sessionId: 'sess-1',
        requestId: 'perm-route',
        resp: { outcome: { outcome: 'selected', optionId: 'allow' } },
      });
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it('session/permission without requestId → INVALID_PARAMS', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/permission',
      params: { outcome: { outcome: 'selected', optionId: 'allow' } },
    });
    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number; message: string; data?: { httpStatus?: number } };
    }>;
    expect(frame.error.code).toBe(-32602);
    expect(frame.error.message).toContain('`requestId` is required');
    expect(frame.error.data?.httpStatus).toBe(400);
  });

  it.each([
    ['non-object outcome', 'nope'],
    ['unrecognized outcome value', { outcome: 'maybe' }],
    ['selected missing optionId', { outcome: 'selected' }],
    ['selected empty optionId', { outcome: 'selected', optionId: '' }],
    ['selected non-string optionId', { outcome: 'selected', optionId: 123 }],
  ])(
    'session/permission rejects %s → INVALID_PARAMS',
    async (_label, outcome) => {
      const connId = await initialize();
      const connStream = await openStream(connId);
      const got = takeFrames(connStream, 1);
      await new Promise((r) => setTimeout(r, 50));
      await post(connId, {
        jsonrpc: '2.0',
        id: 21,
        method: 'session/permission',
        params: { requestId: 'perm-bad', outcome },
      });
      const [frame] = (await got) as Array<{
        id: number;
        error: {
          code: number;
          message: string;
          data?: { httpStatus?: number };
        };
      }>;
      expect(frame.error.code).toBe(-32602);
      expect(frame.error.message).toContain('`outcome` must be');
      // Carries the same { httpStatus: 400 } envelope as the handler's other
      // error paths, not a bare INVALID_PARAMS from the outer catch.
      expect(frame.error.data?.httpStatus).toBe(400);
    },
  );

  it('session/permission with outcome `cancelled` resolves the bridge', async () => {
    let resolvedWith: unknown;
    bridge.respondToSessionPermission = ((
      sessionId: string,
      requestId: string,
      resp: unknown,
    ) => {
      resolvedWith = { sessionId, requestId, resp };
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-cancel',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 22,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      await sessReader.next();
      await post(connId, {
        jsonrpc: '2.0',
        id: 23,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-cancel',
          outcome: { outcome: 'cancelled' },
        },
      });
      const ack = (await connReader.next()) as { id: number; result?: unknown };
      expect(ack).toEqual({ jsonrpc: '2.0', id: 23, result: {} });
      expect(resolvedWith).toEqual({
        sessionId: 'sess-1',
        requestId: 'perm-cancel',
        resp: { outcome: { outcome: 'cancelled' } },
      });
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it('session/permission infers sessionId and retains the entry when the bridge rejects the vote', async () => {
    // The bridge mediator has nothing to resolve (already voted/cancelled).
    bridge.respondToSessionPermission = (() => false) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-rej',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 300));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 24,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      await sessReader.next();
      // No `sessionId` param: the handler must infer it from the pending
      // entry (the `sessionId === undefined` lookup branch).
      await post(connId, {
        jsonrpc: '2.0',
        id: 25,
        method: 'session/permission',
        params: {
          requestId: 'perm-rej',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      const first = (await connReader.next()) as {
        id: number;
        error: {
          code: number;
          message: string;
          data?: { httpStatus?: number };
        };
      };
      expect(first.id).toBe(25);
      expect(first.error.code).toBe(-32602);
      expect(first.error.message).toContain('not accepted');
      expect(first.error.data?.httpStatus).toBe(409);
      // A rejected vote must NOT delete the pending entry. A retry on the same
      // requestId (still no sessionId) must therefore still resolve to the
      // entry and hit the bridge again (409), NOT fall through to the 404
      // "no pending permission request" path.
      await post(connId, {
        jsonrpc: '2.0',
        id: 26,
        method: 'session/permission',
        params: {
          requestId: 'perm-rej',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      const second = (await connReader.next()) as {
        id: number;
        error: {
          code: number;
          message: string;
          data?: { httpStatus?: number };
        };
      };
      expect(second.id).toBe(26);
      expect(second.error.data?.httpStatus).toBe(409);
      expect(second.error.message).toContain('not accepted');
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it('session/permission rejects a sessionId that does not match the pending requestId', async () => {
    const resolved: unknown[] = [];
    bridge.respondToSessionPermission = ((
      _s: string,
      _r: string,
      resp: unknown,
    ) => {
      resolved.push(resp);
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-mismatch',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 30,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      await sessReader.next();
      // requestId belongs to sess-1, but the client claims sess-WRONG.
      await post(connId, {
        jsonrpc: '2.0',
        id: 31,
        method: 'session/permission',
        params: {
          sessionId: 'sess-WRONG',
          requestId: 'perm-mismatch',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      const frame = (await connReader.next()) as {
        id: number;
        error: {
          code: number;
          message: string;
          data?: { httpStatus?: number };
        };
      };
      expect(frame.id).toBe(31);
      expect(frame.error.code).toBe(-32602);
      expect(frame.error.data?.httpStatus).toBe(409);
      expect(frame.error.message).toContain('does not belong');
      // The mismatched vote must not have reached the bridge.
      expect(resolved).toEqual([]);
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it('session/permission returns 404 when no pending request matches the requestId', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 27,
      method: 'session/permission',
      params: {
        requestId: 'does-not-exist',
        outcome: { outcome: 'selected', optionId: 'allow' },
      },
    });
    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number; message: string; data?: { httpStatus?: number } };
    }>;
    expect(frame.id).toBe(27);
    expect(frame.error.code).toBe(-32602);
    expect(frame.error.data?.httpStatus).toBe(404);
    expect(frame.error.message).toContain('No pending permission request');
  });

  it('session/permission returns 404 (not 409) when requestId misses on an owned session', async () => {
    // Regression: in the scoped route a sessionId is always supplied, so an
    // unknown/stale requestId must still resolve to 404 (which DaemonClient/
    // REST translate to `false`) rather than falling through to the bridge and
    // surfacing its `false` as a thrown 409.
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 32,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'unknown-req',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      const frame = (await connReader.next()) as {
        id: number;
        error: {
          code: number;
          message: string;
          data?: { httpStatus?: number };
        };
      };
      expect(frame.id).toBe(32);
      expect(frame.error.data?.httpStatus).toBe(404);
      expect(frame.error.message).toContain('No pending permission request');
    } finally {
      connReader.close();
    }
  });

  it('session/permission maps InvalidPermissionOptionError to a 400 invalid_option_id', async () => {
    bridge.respondToSessionPermission = (() => {
      throw new InvalidPermissionOptionError('perm-opt', 'forged');
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-opt',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 33,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      await sessReader.next(); // request_permission
      await post(connId, {
        jsonrpc: '2.0',
        id: 34,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-opt',
          outcome: { outcome: 'selected', optionId: 'forged' },
        },
      });
      const frame = (await connReader.next()) as {
        id: number;
        error: {
          code: number;
          message: string;
          data?: {
            httpStatus?: number;
            code?: string;
            optionId?: string;
            requestId?: string;
          };
        };
      };
      expect(frame.id).toBe(34);
      expect(frame.error.code).toBe(-32602);
      expect(frame.error.data?.httpStatus).toBe(400);
      expect(frame.error.data?.code).toBe('invalid_option_id');
      expect(frame.error.data?.optionId).toBe('forged');
      expect(frame.error.data?.requestId).toBe('perm-opt');
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it('session/permission maps PermissionForbiddenError to a 403 permission_forbidden', async () => {
    bridge.respondToSessionPermission = (() => {
      throw new PermissionForbiddenError(
        'perm-fbd',
        'sess-1',
        'designated_mismatch',
      );
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-fbd',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 35,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      await sessReader.next(); // request_permission
      await post(connId, {
        jsonrpc: '2.0',
        id: 36,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-fbd',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      const frame = (await connReader.next()) as {
        id: number;
        error: {
          code: number;
          message: string;
          data?: {
            httpStatus?: number;
            code?: string;
            reason?: string;
            sessionId?: string;
            requestId?: string;
          };
        };
      };
      expect(frame.id).toBe(36);
      expect(frame.error.data?.httpStatus).toBe(403);
      expect(frame.error.data?.code).toBe('permission_forbidden');
      expect(frame.error.data?.reason).toBe('designated_mismatch');
      expect(frame.error.data?.sessionId).toBe('sess-1');
      expect(frame.error.data?.requestId).toBe('perm-fbd');
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it.each([
    {
      name: 'PermissionPolicyNotImplementedError to a 501 permission_policy_not_implemented',
      reqId: 'perm-pol',
      makeErr: () => new PermissionPolicyNotImplementedError('future_policy'),
      httpStatus: 501,
      code: 'permission_policy_not_implemented',
      check: (data: Record<string, unknown>) =>
        expect(data['policy']).toBe('future_policy'),
    },
    {
      name: 'CancelSentinelCollisionError to a 500 cancel_sentinel_collision',
      reqId: 'perm-sent',
      makeErr: () =>
        new CancelSentinelCollisionError('perm-sent', '__cancel__'),
      httpStatus: 500,
      code: 'cancel_sentinel_collision',
      check: (data: Record<string, unknown>) => {
        expect(data['requestId']).toBe('perm-sent');
        expect(data['sentinel']).toBe('__cancel__');
      },
    },
  ])('session/permission maps $name', async (tc) => {
    bridge.respondToSessionPermission = (() => {
      throw tc.makeErr();
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: tc.reqId,
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    const sessStream = await openStream(connId, 'sess-1');
    const sessReader = frameReader(sessStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 37,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      await sessReader.next(); // request_permission
      await post(connId, {
        jsonrpc: '2.0',
        id: 38,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: tc.reqId,
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      const frame = (await connReader.next()) as {
        id: number;
        error: { code: number; data?: Record<string, unknown> };
      };
      expect(frame.id).toBe(38);
      expect(frame.error.data?.['httpStatus']).toBe(tc.httpStatus);
      expect(frame.error.data?.['code']).toBe(tc.code);
      tc.check(frame.error.data ?? {});
    } finally {
      connReader.close();
      sessReader.close();
    }
  });

  it('session/permission rejects a vote from a connection that does not own the session', async () => {
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-unowned-method',
          sessionId: 'sess-1',
          toolCall: { name: 'shell' },
          options: [{ optionId: 'allow', name: 'Allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const ownerConnId = await initialize();
    await newSession(ownerConnId);
    const voterConnId = await initialize();
    const ownerSess = await openStream(ownerConnId, 'sess-1');
    const ownerReader = frameReader(ownerSess);
    const voterStream = await openStream(voterConnId);
    const voterGot = takeFrames(voterStream, 1);
    try {
      await post(ownerConnId, {
        jsonrpc: '2.0',
        id: 28,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'rm' }] },
      });
      // Wait for the request_permission frame so the pending entry is
      // registered on the owner connection before the unowned vote arrives.
      await ownerReader.next();
      await post(voterConnId, {
        jsonrpc: '2.0',
        id: 29,
        method: 'session/permission',
        params: {
          sessionId: 'sess-1',
          requestId: 'perm-unowned-method',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      const [frame] = (await voterGot) as Array<{
        id: number;
        error: {
          code: number;
          message: string;
          data?: { httpStatus?: number };
        };
      }>;
      expect(frame.id).toBe(29);
      expect(frame.error.code).toBe(-32602);
      expect(frame.error.message).toContain('not owned by this connection');
      expect(frame.error.data?.httpStatus).toBe(403);
    } finally {
      ownerReader.close();
    }
  });

  it('standard session/set_config_option (model) routes to the bridge', async () => {
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeFrames(sessStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 9,
      method: 'session/set_config_option',
      params: { sessionId: 'sess-1', configId: 'model', value: 'qwen-max' },
    });
    const [frame] = (await got) as Array<{
      id: number;
      result: { configOptions: unknown };
    }>;
    expect(frame.id).toBe(9);
    expect(bridge.lastSetModel).toMatchObject({ modelId: 'qwen-max' });
  });

  it('session/set_config_option (workflow_mode) reaches the same session owner with its lease', async () => {
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeFrames(sessStream, 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 91,
      method: 'session/set_config_option',
      params: { sessionId: 'sess-1', configId: 'workflow_mode', value: 'on' },
    });
    const [frame] = (await got) as Array<{ id: number; result?: unknown }>;
    expect(frame).toMatchObject({ id: 91, result: {} });
    expect(bridge.lastWorkflowMode).toMatchObject({
      sessionId: 'sess-1',
      value: 'on',
      context: { clientId: expect.any(String) },
    });
  });

  it.each(['on', 'off'])(
    'rejects Workflow mode %s on an untrusted primary but keeps other setters available',
    async (value) => {
      await restartServer({ primaryTrusted: false });
      const connId = await initialize();
      await newSession(connId);
      const reader = frameReader(await openStream(connId, 'sess-1'));
      await post(connId, {
        jsonrpc: '2.0',
        id: 91,
        method: 'session/set_config_option',
        params: { sessionId: 'sess-1', configId: 'workflow_mode', value },
      });
      expect(await reader.next()).toMatchObject({
        id: 91,
        error: {
          code: -32003,
          data: { errorKind: 'untrusted_workspace', httpStatus: 403 },
        },
      });
      expect(bridge.lastWorkflowMode).toBeUndefined();

      for (const [id, configId, configValue] of [
        [92, 'model', 'qwen-max'],
        [93, 'mode', 'default'],
      ] as const) {
        await post(connId, {
          jsonrpc: '2.0',
          id,
          method: 'session/set_config_option',
          params: { sessionId: 'sess-1', configId, value: configValue },
        });
        expect(await reader.next()).toMatchObject({ id, result: {} });
      }
      expect(bridge.lastSetModel).toMatchObject({ modelId: 'qwen-max' });
      expect(bridge.lastApprovalMode).toBe('default');
      reader.close();
    },
  );

  it.each([false, true])(
    'shapes Workflow mode across HTTP ACP surfaces for workspace trust %s',
    async (trusted) => {
      await restartServer({ primaryTrusted: trusted });
      const context = await bridge.getSessionContextStatus('sess-1');
      const workflow = {
        id: 'workflow_mode',
        name: 'Workflow mode',
        category: 'other',
        type: 'select',
        currentValue: 'off',
        options: [],
        _meta: { 'qwen.workflowMode': { available: false, effective: false } },
      };
      const configOptions = [...context.state.configOptions, workflow];
      const contextSpy = vi
        .spyOn(bridge, 'getSessionContextStatus')
        .mockImplementation(async (sessionId) => ({
          ...context,
          sessionId,
          state: { configOptions },
        }));
      bridge.loadState = { configOptions, _meta: { marker: 'preserved' } };
      const expectedRoutable = configOptions.filter(
        (option) =>
          option.id !== 'reasoning_effort' &&
          (trusted || option.id !== 'workflow_mode'),
      );
      const expectedRaw = configOptions.filter(
        (option) => trusted || option.id !== 'workflow_mode',
      );
      const connId = await initialize();
      const connection = frameReader(await openStream(connId));
      await post(connId, {
        jsonrpc: '2.0',
        id: 90,
        method: 'session/new',
        params: {},
      });
      expect(await connection.next()).toMatchObject({
        id: 90,
        result: { configOptions: expectedRoutable },
      });

      await post(connId, {
        jsonrpc: '2.0',
        id: 91,
        method: '_qwen/session/context',
        params: { sessionId: 'sess-1' },
      });
      expect(await connection.next()).toMatchObject({
        id: 91,
        result: { state: { configOptions: expectedRaw } },
      });

      for (const [id, method] of [
        [92, 'session/load'],
        [93, 'session/resume'],
        [94, 'session/fork'],
      ] as const) {
        await post(connId, {
          jsonrpc: '2.0',
          id,
          method,
          params: { sessionId: 'sess-1' },
        });
        expect(await connection.next()).toMatchObject({
          id,
          result: { configOptions: expectedRoutable },
        });
      }

      contextSpy.mockRejectedValueOnce(new Error('context unavailable'));
      await post(connId, {
        jsonrpc: '2.0',
        id: 95,
        method: 'session/load',
        params: { sessionId: 'sess-1' },
      });
      expect(await connection.next()).toMatchObject({
        id: 95,
        result: { configOptions: expectedRaw, _meta: { marker: 'preserved' } },
      });

      const session = frameReader(await openStream(connId, 'sess-1'));
      const update = { sessionUpdate: 'config_option_update', configOptions };
      bridge.queues.get('sess-1')?.push({
        type: 'session_update',
        data: { sessionId: 'sess-1', update },
      });
      expect(await session.next()).toMatchObject({
        method: 'session/update',
        params: { update: { configOptions: expectedRoutable } },
      });
      if (trusted) {
        await post(connId, {
          jsonrpc: '2.0',
          id: 96,
          method: 'session/set_config_option',
          params: {
            sessionId: 'sess-1',
            configId: 'workflow_mode',
            value: 'off',
          },
        });
        expect(await session.next()).toMatchObject({
          id: 96,
          result: { configOptions: expectedRoutable },
        });
        expect(bridge.lastWorkflowMode).toMatchObject({
          value: 'off',
          context: { clientId: expect.any(String) },
        });
      }
      expect(configOptions).toHaveLength(4);
      expect(update.configOptions).toBe(configOptions);
      session.close();
      connection.close();
    },
  );

  it.each(['_qwen/session/context', 'session/load', 'session/resume'])(
    'omits Workflow mode from trusted SSH raw state for %s',
    async (method) => {
      await restartServer({
        fsFactory: {
          sshWorkspace: { host: 'host', directory: '/srv/project' },
        } as WorkspaceFileSystemFactory,
      });
      const context = await bridge.getSessionContextStatus('sess-1');
      const workflow = {
        id: 'workflow_mode',
        name: 'Workflow mode',
        category: 'other',
        type: 'select',
        currentValue: 'on',
        options: [],
      };
      const configOptions = [...context.state.configOptions, workflow];
      const contextSpy = vi
        .spyOn(bridge, 'getSessionContextStatus')
        .mockImplementation(async (sessionId) => ({
          ...context,
          sessionId,
          state: { configOptions },
        }));
      bridge.loadState = { configOptions, _meta: { marker: 'preserved' } };
      const resume = bridge.resumeSession.bind(bridge);
      vi.spyOn(bridge, 'resumeSession').mockImplementation(async (request) => {
        const session = await resume(request);
        return { ...session, state: { ...session.state, ...bridge.loadState } };
      });
      const connId = await initialize();
      const connection = frameReader(await openStream(connId));
      await post(connId, {
        jsonrpc: '2.0',
        id: 90,
        method: 'session/new',
        params: {},
      });
      expect(await connection.next()).toMatchObject({ id: 90, result: {} });

      if (method !== '_qwen/session/context') {
        contextSpy.mockRejectedValueOnce(new Error('context unavailable'));
      }
      await post(connId, {
        jsonrpc: '2.0',
        id: 91,
        method,
        params: { sessionId: 'sess-1' },
      });
      expect(await connection.next()).toMatchObject({
        id: 91,
        result:
          method === '_qwen/session/context'
            ? { state: { configOptions: context.state.configOptions } }
            : {
                configOptions: context.state.configOptions,
                _meta: { marker: 'preserved' },
              },
      });
      expect(configOptions.at(-1)).toBe(workflow);
      expect(bridge.loadState['configOptions']).toBe(configOptions);
      connection.close();
    },
  );

  it('session/set_config_option (mode) routes to setSessionApprovalMode', async () => {
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeFrames(sessStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 10,
      method: 'session/set_config_option',
      params: { sessionId: 'sess-1', configId: 'mode', value: 'yolo' },
    });
    await got;
    expect(bridge.lastApprovalMode).toBe('yolo');
  });

  it('_qwen/workspace/mcp introspection reaches the bridge', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 12,
      method: '_qwen/workspace/mcp',
    });
    const [frame] = (await got) as Array<{
      id: number;
      result: { ok: boolean };
    }>;
    expect(frame.id).toBe(12);
    expect(frame.result.ok).toBe(true);
  });

  it('session/list returns REST-compatible session summary fields', async () => {
    bridge.workspaceSessions = [
      {
        sessionId: '11111111-bbbb-cccc-dddd-eeeeeeeeeeee',
        workspaceCwd: TEST_WORKSPACE,
        createdAt: '2026-06-30T00:00:00.000Z',
        updatedAt: '2026-06-30T00:01:00.000Z',
        displayName: 'Listed Session',
        clientCount: 1,
        hasActivePrompt: false,
        isArchived: false,
      },
    ];

    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 13,
      method: 'session/list',
      params: { workspaceCwd: TEST_WORKSPACE },
    });

    const [frame] = (await got) as Array<{
      id: number;
      result: { sessions: Array<Record<string, unknown>> };
    }>;
    expect(frame.id).toBe(13);
    expect(frame.result.sessions[0]).toMatchObject({
      sessionId: '11111111-bbbb-cccc-dddd-eeeeeeeeeeee',
      workspaceCwd: TEST_WORKSPACE,
      cwd: TEST_WORKSPACE,
      createdAt: '2026-06-30T00:00:00.000Z',
      updatedAt: '2026-06-30T00:01:00.000Z',
      displayName: 'Listed Session',
      title: 'Listed Session',
      clientCount: 1,
      hasActivePrompt: false,
      isArchived: false,
    });
    expect(frame.result.sessions[0]).not.toHaveProperty('archivedAt');
  });

  it('session/list carries the artifact count and the pending-restore marker', async () => {
    bridge.workspaceSessions = [
      {
        sessionId: '11111111-bbbb-cccc-dddd-eeeeeeeeeeee',
        workspaceCwd: TEST_WORKSPACE,
        createdAt: '2026-06-30T00:00:00.000Z',
        updatedAt: '2026-06-30T00:01:00.000Z',
        displayName: 'Counted Session',
        clientCount: 1,
        hasActivePrompt: false,
        isArchived: false,
        artifactCount: 3,
      },
      {
        sessionId: '22222222-bbbb-cccc-dddd-eeeeeeeeeeee',
        workspaceCwd: TEST_WORKSPACE,
        createdAt: '2026-06-30T00:00:00.000Z',
        updatedAt: '2026-06-30T00:02:00.000Z',
        displayName: 'Restoring Session',
        clientCount: 1,
        hasActivePrompt: false,
        isArchived: false,
        artifactCountPending: true,
      },
    ];

    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 13,
      method: 'session/list',
      params: { workspaceCwd: TEST_WORKSPACE },
    });

    const [frame] = (await got) as Array<{
      id: number;
      result: { sessions: Array<Record<string, unknown>> };
    }>;
    expect(frame.id).toBe(13);
    const counted = frame.result.sessions.find(
      (session) =>
        session['sessionId'] === '11111111-bbbb-cccc-dddd-eeeeeeeeeeee',
    );
    expect(counted).toMatchObject({ artifactCount: 3 });
    expect(counted).not.toHaveProperty('artifactCountPending');
    const restoring = frame.result.sessions.find(
      (session) =>
        session['sessionId'] === '22222222-bbbb-cccc-dddd-eeeeeeeeeeee',
    );
    expect(restoring).toMatchObject({ artifactCountPending: true });
    expect(restoring).not.toHaveProperty('artifactCount');
  });

  it('cancels session/list without buffering an error when the connection is destroyed', async () => {
    let loadSignal: AbortSignal | undefined;
    const listSessionsSpy = vi
      .spyOn(SessionService.prototype, 'listSessions')
      .mockImplementation(async (options) => {
        const signal = options?.signal;
        expect(signal).toBeDefined();
        loadSignal = signal;
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        });
        return { items: [], nextCursor: undefined, hasMore: false };
      });

    try {
      const connId = await initialize();
      const conn = acpHandle?.registry.get(connId);
      expect(conn).toBeDefined();
      const bufferedBefore = conn!.getDiagnostic().bufferedConnectionFrames;
      const logCallsBefore = stdioMocks.writeStderrLine.mock.calls.length;
      await post(connId, {
        jsonrpc: '2.0',
        id: 130,
        method: 'session/list',
        params: { workspaceCwd: TEST_WORKSPACE, view: 'organized' },
      });
      await waitUntil(() => loadSignal !== undefined);

      const deleted = await fetch(`${base}/acp`, {
        method: 'DELETE',
        headers: { 'acp-connection-id': connId },
      });
      expect(deleted.status).toBe(202);
      await waitUntil(() => loadSignal?.aborted === true);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(conn!.abortSignal.aborted).toBe(true);
      expect(conn!.getDiagnostic().bufferedConnectionFrames).toBe(
        bufferedBefore,
      );
      const cancellationLogs = stdioMocks.writeStderrLine.mock.calls
        .slice(logCallsBefore)
        .flat();
      expect(
        cancellationLogs.some(
          (line) =>
            typeof line === 'string' && line.includes('/acp dispatch error'),
        ),
      ).toBe(false);
    } finally {
      listSessionsSpy.mockRestore();
    }
  });

  it('keeps a shared session/list scan alive when one connection is destroyed', async () => {
    let loadSignal: AbortSignal | undefined;
    let resolveScan!: (value: {
      items: [];
      nextCursor: undefined;
      hasMore: false;
    }) => void;
    let rejectScan!: (reason?: unknown) => void;
    const scan = new Promise<{
      items: [];
      nextCursor: undefined;
      hasMore: false;
    }>((resolve, reject) => {
      resolveScan = resolve;
      rejectScan = reject;
    });
    const listSessionsSpy = vi
      .spyOn(SessionService.prototype, 'listSessions')
      .mockImplementation(async (options) => {
        const signal = options?.signal;
        expect(signal).toBeDefined();
        loadSignal = signal;
        signal?.addEventListener('abort', () => rejectScan(signal.reason), {
          once: true,
        });
        return scan;
      });
    // The scan is cancelled the moment its waiter count reaches zero, and a
    // request only becomes a waiter once it reaches `lookup()`. Posting both
    // requests and waiting for the loader proves only that the *first* one
    // attached: on a loaded runner the second can still be resolving params
    // when the DELETE below tears the first connection down, which drops the
    // count to zero, aborts the shared scan, and leaves the second request
    // answering from a rejected promise. Watch `lookup()` for the
    // single-flight join so the DELETE never lands before the second waiter
    // is attached.
    const lookupStatuses: PersistedSessionListCacheStatus[] = [];
    const originalLookup = PersistedSessionListCache.prototype.lookup;
    const lookupSpy = vi
      .spyOn(PersistedSessionListCache.prototype, 'lookup')
      .mockImplementation(function (
        this: PersistedSessionListCache,
        ...args: Parameters<typeof originalLookup>
      ) {
        const lookupPromise = originalLookup.apply(this, args);
        void lookupPromise.then(
          (lookup) => {
            lookupStatuses.push(lookup.status);
          },
          () => {},
        );
        return lookupPromise;
      });

    try {
      const firstConnId = await initialize();
      const secondConnId = await initialize();
      const secondStream = await openStream(secondConnId);
      const secondFrame = takeFrames(secondStream, 1);
      await Promise.all([
        post(firstConnId, {
          jsonrpc: '2.0',
          id: 131,
          method: 'session/list',
          params: { workspaceCwd: TEST_WORKSPACE, view: 'organized' },
        }),
        post(secondConnId, {
          jsonrpc: '2.0',
          id: 132,
          method: 'session/list',
          params: { workspaceCwd: TEST_WORKSPACE, view: 'organized' },
        }),
      ]);
      await waitUntil(() => loadSignal !== undefined);
      expect(listSessionsSpy).toHaveBeenCalledTimes(1);
      await waitUntil(
        () =>
          lookupStatuses.filter((status) => status === 'single_flight')
            .length === 1,
        10_000,
      );

      const deleted = await fetch(`${base}/acp`, {
        method: 'DELETE',
        headers: { 'acp-connection-id': firstConnId },
      });
      expect(deleted.status).toBe(202);
      expect(loadSignal?.aborted).toBe(false);

      resolveScan({ items: [], nextCursor: undefined, hasMore: false });
      await expect(secondFrame).resolves.toEqual([
        expect.objectContaining({
          id: 132,
          result: expect.objectContaining({ sessions: [] }),
        }),
      ]);
    } finally {
      resolveScan({ items: [], nextCursor: undefined, hasMore: false });
      lookupSpy.mockRestore();
      listSessionsSpy.mockRestore();
    }
  });

  it('_qwen/sessions/archive rejects invalid batch params', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 14,
      method: '_qwen/sessions/archive',
      params: { sessionIds: 'not-an-array' },
    });

    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number; message: string };
    }>;
    expect(frame.id).toBe(14);
    expect(frame.error.code).toBe(-32602);
    expect(frame.error.message).toContain('sessionIds');
  });

  it('_qwen/sessions/archive rejects a non-boolean conflict repair option', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 141,
      method: '_qwen/sessions/archive',
      params: { sessionIds: ['session-1'], resolveConflicts: 'yes' },
    });

    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number; message: string };
    }>;
    expect(frame.id).toBe(141);
    expect(frame.error.code).toBe(-32602);
    expect(frame.error.message).toContain('resolveConflicts');
  });

  it('_qwen/sessions/archive rejects a non-boolean idle guard', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 144,
      method: '_qwen/sessions/archive',
      params: { sessionIds: ['session-1'], requireIdle: 'yes' },
    });

    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number; message: string };
    }>;
    expect(frame.id).toBe(144);
    expect(frame.error.code).toBe(-32602);
    expect(frame.error.message).toContain('requireIdle');
  });

  it('_qwen/sessions/delete rejects a non-boolean idle guard', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 145,
      method: '_qwen/sessions/delete',
      params: { sessionIds: ['session-1'], requireIdle: 'yes' },
    });

    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number; message: string };
    }>;
    expect(frame.id).toBe(145);
    expect(frame.error.code).toBe(-32602);
    expect(frame.error.message).toContain('requireIdle');
  });

  it('_qwen/sessions/unarchive returns per-id result buckets', async () => {
    const sessionId = '22222222-bbbb-cccc-dddd-eeeeeeeeeeee';
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 15,
      method: '_qwen/sessions/unarchive',
      params: { sessionIds: [sessionId] },
    });

    const [frame] = (await got) as Array<{
      id: number;
      result: {
        unarchived: string[];
        alreadyActive: string[];
        resolvedConflicts: string[];
        notFound: string[];
        errors: unknown[];
      };
    }>;
    expect(frame.id).toBe(15);
    expect(frame.result).toEqual({
      unarchived: [],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [sessionId],
      errors: [],
    });
  });

  it('_qwen/sessions archive and unarchive repair conflicts only when requested', async () => {
    await withRuntimeDir(async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440142';
      await writeStoredSession(sessionId, 'active');
      await writeStoredSession(sessionId, 'archived');
      const connId = await initialize();
      const connStream = await openStream(connId);
      const reader = frameReader(connStream);

      await post(connId, {
        jsonrpc: '2.0',
        id: 142,
        method: '_qwen/sessions/archive',
        params: { sessionIds: [sessionId], resolveConflicts: true },
      });
      expect(await reader.next()).toMatchObject({
        id: 142,
        result: {
          archived: [sessionId],
          resolvedConflicts: [sessionId],
          errors: [],
        },
      });

      await writeStoredSession(sessionId, 'active');
      await post(connId, {
        jsonrpc: '2.0',
        id: 143,
        method: '_qwen/sessions/unarchive',
        params: { sessionIds: [sessionId], resolveConflicts: true },
      });
      expect(await reader.next()).toMatchObject({
        id: 143,
        result: {
          unarchived: [sessionId],
          resolvedConflicts: [sessionId],
          errors: [],
        },
      });
      reader.close();
    });
  });

  it('unknown method → JSON-RPC method-not-found on conn stream', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, { jsonrpc: '2.0', id: 11, method: 'bogus/method' });
    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number };
    }>;
    expect(frame.error.code).toBe(-32601);
  });

  it('session stream for an unowned session → 403', async () => {
    const connId = await initialize();
    // No session/new → connection does not own 'sess-1'.
    const res = await openStream(connId, 'sess-1');
    expect(res.status).toBe(403);
  });

  it('prompt for an unowned session → INVALID_PARAMS on conn stream', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 13,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
    });
    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number };
    }>;
    expect(frame.error.code).toBe(-32602);
  });

  it('Acp-Session-Id header that disagrees with params.sessionId → INVALID_PARAMS', async () => {
    // Cross-check fires before ownership, so no session/new needed (and
    // skipping it keeps a buffered session/new reply off the conn stream).
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await fetch(`${base}/acp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'acp-connection-id': connId,
        'acp-session-id': 'sess-1',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 14,
        method: 'session/prompt',
        params: { sessionId: 'OTHER', prompt: [{ type: 'text', text: 'x' }] },
      }),
    });
    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number };
    }>;
    expect(frame.error.code).toBe(-32602);
  });

  it('session/load owns the session + replies state on the conn stream', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/load',
      params: { sessionId: 'loaded-1' },
    });
    const [frame] = (await got) as Array<{
      id: number;
      result: { replayed: boolean };
    }>;
    expect(frame.id).toBe(20);
    expect(frame.result.replayed).toBe(true);
    // Ownership was granted, so the session stream is now allowed.
    const sess = await openStream(connId, 'loaded-1');
    expect(sess.status).toBe(200);
    await sess.body?.cancel(); // release the long-lived SSE socket
  });

  it('session/fork owns the restored v1 branch', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 2);
    await new Promise((r) => setTimeout(r, 50));
    await newSession(connId);
    await post(connId, {
      jsonrpc: '2.0',
      id: 21,
      method: 'session/fork',
      params: { sessionId: 'sess-1', name: 'Forked' },
    });
    const frames = (await got) as Array<{
      id: number;
      result: { sessionId: string };
    }>;
    expect(frames[1]).toMatchObject({
      id: 21,
      result: { sessionId: 'branch-1' },
    });
    expect(bridge.branchRequests).toEqual([
      {
        sessionId: 'sess-1',
        name: 'Forked',
        clientId: 'client-1',
      },
    ]);
    expect(bridge.loadRequests).toEqual([]);
    const sessionStream = await openStream(connId, 'branch-1');
    expect(sessionStream.status).toBe(200);
    await post(connId, {
      jsonrpc: '2.0',
      id: 22,
      method: 'session/set_model',
      params: { sessionId: 'branch-1', modelId: 'qwen-max' },
    });
    await vi.waitFor(() =>
      expect(bridge.lastSetModelContext).toMatchObject({
        clientId: 'client-branch',
      }),
    );
    await sessionStream.body?.cancel();
  });

  it.each([
    { attached: true, cleanup: 'detach' },
    { attached: false, cleanup: 'kill' },
  ] as const)(
    '$cleanup a restored fork when the connection closes before the reply',
    async ({ attached, cleanup }) => {
      let releaseBranch!: () => void;
      const branchGate = new Promise<void>((resolve) => {
        releaseBranch = resolve;
      });
      bridge.branchAttached = attached;
      const originalBranch = bridge.branchSession.bind(bridge);
      vi.spyOn(bridge, 'branchSession').mockImplementation(async (...args) => {
        const result = await originalBranch(...args);
        await branchGate;
        return result;
      });
      const connId = await initialize();
      await newSession(connId);
      await post(connId, {
        jsonrpc: '2.0',
        id: 24,
        method: 'session/fork',
        params: { sessionId: 'sess-1', name: 'Forked' },
      });
      await vi.waitFor(() => expect(bridge.branchRequests).toHaveLength(1));

      await fetch(`${base}/acp`, {
        method: 'DELETE',
        headers: { 'acp-connection-id': connId },
      });
      releaseBranch();

      if (cleanup === 'detach') {
        await vi.waitFor(() =>
          expect(bridge.detached).toContainEqual({
            sessionId: 'branch-1',
            clientId: 'client-branch',
          }),
        );
        expect(bridge.killed).not.toContain('branch-1');
      } else {
        await vi.waitFor(() => expect(bridge.killed).toContain('branch-1'));
        expect(bridge.detached).not.toContainEqual(
          expect.objectContaining({ sessionId: 'branch-1' }),
        );
      }
    },
  );

  it.each(['live', 'buffered'] as const)(
    'session/load returns an internal error when its %s response cannot be serialized',
    async (mode) => {
      bridge.loadState = { value: 1n };
      const connId = await initialize();
      const connStream = mode === 'live' ? await openStream(connId) : undefined;

      await post(connId, {
        jsonrpc: '2.0',
        id: 21,
        method: 'session/load',
        params: { sessionId: 'loaded-1' },
      });

      const stream = connStream ?? (await openStream(connId));
      const reader = frameReader(stream);
      try {
        const failure = (await reader.next()) as {
          id: number;
          error: { code: number; message: string };
        };
        expect(failure).toMatchObject({
          id: 21,
          error: {
            code: -32603,
            message: 'Response delivery failed',
          },
        });
        expect(acpHandle?.registry.get(connId)?.destroyed).toBe(false);
        expect(acpHandle?.registry.get(connId)?.ownsSession('loaded-1')).toBe(
          false,
        );
        expect(bridge.detached).toContainEqual({
          sessionId: 'loaded-1',
          clientId: 'client-load',
        });

        await post(connId, {
          jsonrpc: '2.0',
          id: 22,
          method: 'authenticate',
        });
        await expect(reader.next()).resolves.toMatchObject({
          id: 22,
          result: {},
        });
      } finally {
        reader.close();
      }
    },
  );

  it('answers session replies on the connection stream when the pre-attach queue overflows', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const reader = frameReader(connStream);
    try {
      await post(connId, {
        jsonrpc: '2.0',
        id: 899,
        method: 'session/new',
        params: {},
      });
      await expect(reader.next()).resolves.toMatchObject({ id: 899 });

      const promptIds = Array.from({ length: 257 }, (_, index) => 900 + index);
      for (const [index, id] of promptIds.entries()) {
        const response = await post(connId, {
          jsonrpc: '2.0',
          id,
          method: 'session/prompt',
          params: {
            sessionId: 'sess-1',
            prompt: [{ type: 'text', text: 'fill detached reply queue' }],
          },
        });
        expect(response.status).toBe(202);
        if (index < 256) {
          await waitUntil(
            () => acpHandle?.getSnapshot().bufferedSessionFrames === index + 1,
          );
        }
      }

      const replies: Array<{
        id: number;
        error: { code: number; message: string };
      }> = [];
      for (let index = 0; index < promptIds.length; index += 1) {
        replies.push(
          (await reader.next(5000)) as {
            id: number;
            error: { code: number; message: string };
          },
        );
      }

      expect(
        replies
          .map(({ id, error }) => ({ id, error }))
          .sort((a, b) => a.id - b.id),
      ).toEqual(
        promptIds.map((id) => ({
          id,
          error: {
            code: -32603,
            message: 'Response delivery failed',
          },
        })),
      );
      const conn = acpHandle?.registry.get(connId);
      expect(conn?.destroyed).toBe(false);
      expect(conn?.sessions.has('sess-1')).toBe(false);
      expect(acpHandle?.getSnapshot().preAttach).toMatchObject({
        usedFrames: 0,
        usedBytes: 0,
        pendingDeliveryFrames: 0,
      });
    } finally {
      reader.close();
    }
  });

  it('session/load reports partial replay status under qwen _meta', async () => {
    bridge.generatedUi = { version: 1, enabled: true };
    bridge.loadState = {
      replayed: true,
      generatedUi: { version: 1, enabled: false },
      _meta: {
        generatedUi: { version: 1, enabled: false },
        qwen: { existing: 'kept' },
        other: { value: 1 },
      },
    };
    bridge.loadPartial = true;
    bridge.loadReplayError = 'replay boom';
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/load',
      params: { sessionId: 'loaded-1' },
    });
    const [frame] = (await got) as Array<{
      id: number;
      result: {
        replayed: boolean;
        generatedUi?: BridgeSession['generatedUi'];
        partial?: boolean;
        replayError?: string;
        _meta?: {
          qwen?: {
            existing?: string;
            sessionLoadReplay?: {
              partial?: boolean;
              replayError?: string;
            };
          };
          other?: { value?: number };
        };
      };
    }>;
    expect(frame.id).toBe(20);
    expect(frame.result).not.toHaveProperty('partial');
    expect(frame.result).not.toHaveProperty('replayError');
    expect(frame.result.generatedUi).toEqual(bridge.generatedUi);
    expect(frame.result._meta).toEqual({
      generatedUi: bridge.generatedUi,
      qwen: {
        existing: 'kept',
        sessionLoadReplay: {
          partial: true,
          replayError: 'replay boom',
        },
      },
      other: { value: 1 },
    });
  });

  it('session/load uses response-mode and replays the snapshot on initial session stream attach', async () => {
    bridge.replaySnapshot = {
      lastEventId: 3,
      compactedTurns: [
        {
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            sessionId: 'loaded-1',
            update: { sessionUpdate: 'user_message_chunk' },
          },
        } as BridgeEvent,
        {
          v: 1,
          id: 2,
          type: 'model_switched',
          data: { modelId: 'qwen3' },
        } as BridgeEvent,
      ],
      liveJournal: [
        {
          v: 1,
          id: 3,
          type: 'session_update',
          data: {
            sessionId: 'loaded-1',
            update: { sessionUpdate: 'agent_message_chunk' },
          },
        } as BridgeEvent,
      ],
    };
    const connId = await initialize();
    const connStream = await openStream(connId);
    const loadReply = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/load',
      params: { sessionId: 'loaded-1' },
    });
    const [reply] = (await loadReply) as Array<{
      id: number;
      result: { replayed: boolean; compactedReplay?: unknown };
    }>;
    expect(reply).toMatchObject({
      id: 20,
      result: { replayed: true },
    });
    expect(reply.result).not.toHaveProperty('compactedReplay');
    expect(bridge.loadRequests).toHaveLength(1);
    expect(bridge.loadRequests[0]).toMatchObject({
      sessionId: 'loaded-1',
      clientId: clientIdForConnection(connId),
      historyReplay: 'response',
    });

    const sess = await openStream(connId, 'loaded-1');
    const framesPromise = takeFrames(sess, 4, 1000);
    await waitUntil(() => bridge.subscribeCalls.length >= 1);
    expect(bridge.subscribeCalls[0]).toEqual({
      sessionId: 'loaded-1',
      lastEventId: 3,
    });
    bridge.queues.get('loaded-1')!.push({
      type: 'replay_complete',
      data: { replayedCount: 0 },
    });

    const frames = (await framesPromise) as Array<{
      method: string;
      params: {
        update?: { sessionUpdate?: string };
        kind?: string;
      };
    }>;
    expect(frames).toHaveLength(4);
    expect(frames[0]).toMatchObject({
      method: 'session/update',
      params: { update: { sessionUpdate: 'user_message_chunk' } },
    });
    expect(frames[1]).toMatchObject({
      method: '_qwen/notify',
      params: { kind: 'model_switched', data: { modelId: 'qwen3' } },
    });
    expect(frames[2]).toMatchObject({
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk' } },
    });
    expect(frames[3]).toMatchObject({
      method: '_qwen/notify',
      params: { kind: 'replay_complete' },
    });
  });

  it('arms initial load replay before an already-owned load reply is delivered', async () => {
    bridge.replaySnapshot = {
      lastEventId: 1,
      compactedTurns: [
        {
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            sessionId: 'sess-1',
            update: { sessionUpdate: 'agent_message_chunk' },
          },
        } as BridgeEvent,
      ],
      liveJournal: [],
    };
    const connId = await initialize();
    const connStream = await openStream(connId);
    const initialReply = takeFrames(connStream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 19,
      method: 'session/new',
      params: {},
    });
    await initialReply;
    acpHandle?.registry.get(connId)?.connStream?.close();

    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/load',
      params: { sessionId: 'sess-1' },
    });
    await waitUntil(
      () => acpHandle?.getSnapshot().bufferedConnectionFrames === 1,
    );

    const sessionStream = await openStream(connId, 'sess-1');
    const sessionReader = frameReader(sessionStream);
    const replayed = (await sessionReader.next(1000)) as {
      method: string;
      params: { update?: { sessionUpdate?: string } };
    };
    expect(replayed).toMatchObject({
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk' } },
    });
    await waitUntil(() => bridge.subscribeCalls.length === 1);
    bridge.queues.get('sess-1')!.push({
      type: 'replay_complete',
      data: { replayedCount: 0 },
    });
    await expect(sessionReader.next()).resolves.toMatchObject({
      method: '_qwen/notify',
      params: { kind: 'replay_complete' },
    });

    const replacementConnStream = await openStream(connId);
    const replacementConnReader = frameReader(replacementConnStream);
    await expect(replacementConnReader.next()).resolves.toMatchObject({
      id: 20,
    });

    const secondSessionStream = await openStream(connId, 'sess-1');
    const secondSessionReader = frameReader(secondSessionStream);
    await waitUntil(() => bridge.subscribeCalls.length === 2);
    expect(bridge.subscribeCalls[1]).toEqual({ sessionId: 'sess-1' });
    sessionReader.close();
    secondSessionReader.close();
    replacementConnReader.close();
  });

  it('does not arm initial replay on a replacement session generation', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    await post(connId, {
      jsonrpc: '2.0',
      id: 19,
      method: 'session/new',
      params: {},
    });
    await expect(connReader.next()).resolves.toMatchObject({ id: 19 });

    let releaseConfig!: () => void;
    bridge.configGate = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/load',
      params: { sessionId: 'sess-1' },
    });
    await waitUntil(() => bridge.loadRequests.length === 1);

    const conn = acpHandle?.registry.get(connId);
    expect(conn).toBeDefined();
    conn!.closeSessionStream('sess-1');
    const replacement = conn!.getOrCreateSession('sess-1');
    replacement.clientId = 'new-generation';
    conn!.ownSession('sess-1');
    releaseConfig();

    await expect(connReader.next()).resolves.toMatchObject({
      id: 20,
      error: { code: -32603 },
    });
    expect(replacement.initialReplayPending).not.toBe(true);
    expect(replacement.clientId).toBe('new-generation');
    expect(conn!.ownsSession('sess-1')).toBe(true);
    expect(bridge.detached).toContainEqual({
      sessionId: 'sess-1',
      clientId: 'client-load',
    });
    connReader.close();
  });

  it('emits the stderr breadcrumb only when the initial replay snapshot is degraded', async () => {
    const makeSnapshot = (
      sessionId: string,
      degraded: boolean,
    ): SessionReplaySnapshot => ({
      lastEventId: 1,
      compactedTurns: [
        {
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            sessionId,
            update: { sessionUpdate: 'user_message_chunk' },
          },
        } as BridgeEvent,
      ],
      liveJournal: [],
      ...(degraded ? { degraded: true } : {}),
    });
    const degradedLine = (calls: unknown[][]) =>
      calls.some(
        ([line]) =>
          typeof line === 'string' && line.includes('DEGRADED snapshot'),
      );

    const connId = await initialize();
    const connStream = await openStream(connId);
    // One reply frame per session/load; await each BEFORE opening the
    // session stream — the GET must not race conn.ownSession() or the
    // handler 403s and subscribeEvents never fires.
    const replies = frameReader(connStream);
    await new Promise((r) => setTimeout(r, 50));

    // Healthy snapshot: no operator breadcrumb.
    bridge.replaySnapshot = makeSnapshot('deg-0', false);
    await post(connId, {
      jsonrpc: '2.0',
      id: 30,
      method: 'session/load',
      params: { sessionId: 'deg-0' },
    });
    await replies.next();
    stdioMocks.writeStderrLine.mockClear();
    await openStream(connId, 'deg-0');
    await waitUntil(() => bridge.subscribeCalls.length >= 1);
    expect(degradedLine(stdioMocks.writeStderrLine.mock.calls)).toBe(false);

    // Degraded snapshot (DAEMON-008): breadcrumb names the session.
    bridge.replaySnapshot = makeSnapshot('deg-1', true);
    await post(connId, {
      jsonrpc: '2.0',
      id: 31,
      method: 'session/load',
      params: { sessionId: 'deg-1' },
    });
    await replies.next();
    stdioMocks.writeStderrLine.mockClear();
    await openStream(connId, 'deg-1');
    await waitUntil(() => bridge.subscribeCalls.length >= 2);
    expect(degradedLine(stdioMocks.writeStderrLine.mock.calls)).toBe(true);
    expect(
      stdioMocks.writeStderrLine.mock.calls.some(
        ([line]) => typeof line === 'string' && line.includes('deg-1'),
      ),
    ).toBe(true);
    replies.close();
  });

  it('defers prompt replies until initial load replay completes', async () => {
    bridge.replaySnapshot = {
      lastEventId: 1,
      compactedTurns: [],
      liveJournal: [
        {
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            sessionId: 'loaded-1',
            update: { sessionUpdate: 'agent_message_chunk' },
          },
        } as BridgeEvent,
      ],
    };
    const connId = await initialize();
    const connStream = await openStream(connId);
    const loadReply = takeFrames(connStream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/load',
      params: { sessionId: 'loaded-1' },
    });
    await loadReply;

    const sess = await openStream(connId, 'loaded-1');
    const framesPromise = takeFrames(sess, 3, 1000);
    await waitUntil(() => bridge.subscribeCalls.length >= 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 21,
      method: 'session/prompt',
      params: {
        sessionId: 'loaded-1',
        prompt: [{ type: 'text', text: 'hi' }],
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    bridge.queues.get('loaded-1')!.push({
      type: 'replay_complete',
      data: { replayedCount: 0 },
    });

    const frames = (await framesPromise) as Array<{
      id?: number;
      method?: string;
      params?: { kind?: string; update?: { sessionUpdate?: string } };
      result?: { stopReason?: string };
    }>;
    expect(frames[0]).toMatchObject({
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk' } },
    });
    expect(frames[1]).toMatchObject({
      method: '_qwen/notify',
      params: { kind: 'replay_complete' },
    });
    expect(frames[2]).toMatchObject({
      id: 21,
      result: { stopReason: 'end_turn' },
    });
  });

  it('continues initial load replay from Last-Event-ID after reconnect', async () => {
    bridge.replaySnapshot = {
      lastEventId: 2,
      compactedTurns: [],
      liveJournal: [
        {
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            sessionId: 'loaded-1',
            update: { sessionUpdate: 'user_message_chunk' },
          },
        } as BridgeEvent,
        {
          v: 1,
          id: 2,
          type: 'session_update',
          data: {
            sessionId: 'loaded-1',
            update: { sessionUpdate: 'agent_message_chunk' },
          },
        } as BridgeEvent,
      ],
    };
    const connId = await initialize();
    const connStream = await openStream(connId);
    const loadReply = takeFrames(connStream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/load',
      params: { sessionId: 'loaded-1' },
    });
    await loadReply;

    const firstStream = await openStream(connId, 'loaded-1');
    const [firstFrame] = (await takeFrames(firstStream, 1, 1000)) as Array<{
      method: string;
      params: { update?: { sessionUpdate?: string } };
    }>;
    expect(firstFrame).toMatchObject({
      method: 'session/update',
      params: { update: { sessionUpdate: 'user_message_chunk' } },
    });
    const subscribeCountBeforeReconnect = bridge.subscribeCalls.length;

    const resumed = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': 'loaded-1',
        'last-event-id': '1',
      },
    });
    const framesPromise = takeFrames(resumed, 2, 1000);
    await waitUntil(
      () => bridge.subscribeCalls.length > subscribeCountBeforeReconnect,
    );
    expect(bridge.subscribeCalls.at(-1)).toEqual({
      sessionId: 'loaded-1',
      lastEventId: 2,
    });
    bridge.queues.get('loaded-1')!.push({
      type: 'replay_complete',
      data: { replayedCount: 0 },
    });

    const frames = (await framesPromise) as Array<{
      method: string;
      params: { kind?: string; update?: { sessionUpdate?: string } };
    }>;
    expect(frames[0]).toMatchObject({
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk' } },
    });
    expect(frames[1]).toMatchObject({
      method: '_qwen/notify',
      params: { kind: 'replay_complete' },
    });
  });

  it('does not rewind initial replay subscription behind Last-Event-ID', async () => {
    bridge.replaySnapshot = {
      lastEventId: 2,
      compactedTurns: [],
      liveJournal: [
        {
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            sessionId: 'loaded-1',
            update: { sessionUpdate: 'user_message_chunk' },
          },
        } as BridgeEvent,
        {
          v: 1,
          id: 2,
          type: 'session_update',
          data: {
            sessionId: 'loaded-1',
            update: { sessionUpdate: 'agent_message_chunk' },
          },
        } as BridgeEvent,
      ],
    };
    const connId = await initialize();
    const connStream = await openStream(connId);
    const loadReply = takeFrames(connStream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/load',
      params: { sessionId: 'loaded-1' },
    });
    await loadReply;

    const resumed = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': 'loaded-1',
        'last-event-id': '5',
      },
    });
    await waitUntil(() => bridge.subscribeCalls.length >= 1);

    expect(bridge.subscribeCalls.at(-1)).toEqual({
      sessionId: 'loaded-1',
      lastEventId: 5,
    });
    await resumed.body?.cancel();
  });

  it('session/resume forwards approval mode and the restored session identity', async () => {
    const originalResume = bridge.resumeSession.bind(bridge);
    const resume = vi
      .spyOn(bridge, 'resumeSession')
      .mockImplementation(async (req) => ({
        ...(await originalResume(req)),
        sourceType: 'recorded-source',
        sourceId: 'recorded-owner-source',
        sourcePersisted: false,
        parentSessionPersisted: true,
      }));
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/resume',
      params: { sessionId: 'resumed-1', approvalMode: 'yolo' },
    });
    const [frame] = (await got) as Array<{
      result: Record<string, unknown>;
    }>;
    expect(resume).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'resumed-1',
        approvalMode: 'yolo',
      }),
    );
    expect(frame.result).toMatchObject({
      sessionId: 'resumed-1',
      workspaceCwd: TEST_WORKSPACE,
      attached: true,
      clientId: 'client-resume',
      sourceType: 'recorded-source',
      sourceId: 'recorded-owner-source',
      sourcePersisted: false,
      parentSessionPersisted: true,
      resumed: true,
    });
  });

  it('session/load forwards approval mode when restoring a session', async () => {
    const load = vi.spyOn(bridge, 'loadSession');
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/load',
      params: { sessionId: 'loaded-1', approvalMode: 'yolo' },
    });
    const [frame] = (await got) as Array<{
      id: number;
      result: Record<string, unknown>;
    }>;
    expect(frame.id).toBe(20);
    expect(load).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'loaded-1',
        approvalMode: 'yolo',
      }),
    );
  });

  it.each(['session/load', 'session/resume'])(
    '%s rejects an invalid approval mode without restoring',
    async (method) => {
      const load = vi.spyOn(bridge, 'loadSession');
      const resume = vi.spyOn(bridge, 'resumeSession');
      const connId = await initialize();
      const connStream = await openStream(connId);
      const got = takeFrames(connStream, 1);
      await post(connId, {
        jsonrpc: '2.0',
        id: 20,
        method,
        params: {
          sessionId: method === 'session/load' ? 'loaded-1' : 'resumed-1',
          approvalMode: 'bypass-all-checks',
        },
      });
      const [frame] = (await got) as Array<{
        error: { code: number; message: string };
      }>;
      expect(frame.error).toMatchObject({ code: -32602 });
      expect(frame.error.message).toContain('invalid approvalMode');
      expect(load).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
    },
  );

  it('session/resume owns the session + replies state', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 21,
      method: 'session/resume',
      params: { sessionId: 'resumed-1' },
    });
    const [frame] = (await got) as Array<{
      id: number;
      result: { resumed: boolean };
    }>;
    expect(frame.id).toBe(21);
    expect(frame.result.resumed).toBe(true);
  });

  it.each(['session/load', 'session/resume'])(
    '%s rejects archived sessions',
    async (method) => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440123';
      await withRuntimeDir(async () => {
        const chatsDir = path.join(
          new Storage(TEST_WORKSPACE).getProjectDir(),
          'chats',
          'archive',
        );
        await fs.mkdir(chatsDir, { recursive: true });
        await fs.writeFile(
          path.join(chatsDir, `${sessionId}.jsonl`),
          `${JSON.stringify({
            uuid: `${sessionId}-user-1`,
            parentUuid: null,
            sessionId,
            timestamp: '2026-06-30T00:00:00.000Z',
            type: 'user',
            message: { role: 'user', parts: [{ text: 'archived' }] },
            cwd: TEST_WORKSPACE,
          })}\n`,
          'utf8',
        );

        const connId = await initialize();
        const connStream = await openStream(connId);
        const got = takeFrames(connStream, 1);
        await new Promise((r) => setTimeout(r, 50));
        await post(connId, {
          jsonrpc: '2.0',
          id: 211,
          method,
          params: { sessionId },
        });

        const [frame] = (await got) as Array<{
          id: number;
          error: { code: number; data?: { errorKind?: string } };
        }>;
        expect(frame.id).toBe(211);
        expect(frame.error.code).toBe(-32603);
        expect(frame.error.data?.errorKind).toBe('session_archived');
      });
    },
  );

  it.each(['session/load', 'session/resume'])(
    '%s rejects an archived mixed-case transcript restored by its canonical id',
    async (method) => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440124';
      const storageSessionId = sessionId.toUpperCase();
      await withRuntimeDir(async () => {
        await writeStoredSession(storageSessionId, 'archived');

        const connId = await initialize();
        const connStream = await openStream(connId);
        const got = takeFrames(connStream, 1);
        await new Promise((r) => setTimeout(r, 50));
        await post(connId, {
          jsonrpc: '2.0',
          id: 212,
          method,
          params: { sessionId },
        });

        const [frame] = (await got) as Array<{
          id: number;
          error: { code: number; data?: { errorKind?: string } };
        }>;
        expect(frame.id).toBe(212);
        expect(frame.error.code).toBe(-32603);
        // The resolver-adopted storage spelling must reach
        // assertSessionLoadable — the request spelling would miss the
        // archived uppercase file on a case-sensitive filesystem and skip
        // this error entirely.
        expect(frame.error.data?.errorKind).toBe('session_archived');
      });
    },
  );

  it.each(['session/load', 'session/resume'] as const)(
    '%s restores an active/archive conflicted session from its active copy',
    async (method) => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440321';
        await writeStoredSession(sessionId);
        await writeStoredSession(sessionId, 'archived');

        const connId = await initialize();
        const connStream = await openStream(connId);
        const got = takeFrames(connStream, 1);
        await new Promise((r) => setTimeout(r, 50));
        await post(connId, {
          jsonrpc: '2.0',
          id: 212,
          method,
          params: { sessionId },
        });

        const [frame] = (await got) as Array<{
          id: number;
          result?: unknown;
          error?: { code: number; message: string };
        }>;
        // Loads read the active copy (CLI resume parity): a session left in
        // both states by a crashed archive stays loadable over ACP.
        expect(frame.id).toBe(212);
        expect(frame.error).toBeUndefined();
        expect(frame.result).toEqual(expect.any(Object));
      });
    },
  );

  it('session/load preserves sanitized session writer RPC errors', async () => {
    await withRuntimeDir(async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440322';
      await writeStoredSession(sessionId);
      bridge.loadError = Object.assign(new Error('private lock details'), {
        code: -32020,
        data: { errorKind: 'session_writer_conflict' },
      });

      const connId = await initialize();
      const connStream = await openStream(connId);
      const got = takeFrames(connStream, 1);
      await new Promise((r) => setTimeout(r, 50));
      await post(connId, {
        jsonrpc: '2.0',
        id: 213,
        method: 'session/load',
        params: { sessionId },
      });

      const [frame] = (await got) as Array<{
        id: number;
        error: {
          code: number;
          message: string;
          data?: { errorKind?: string };
        };
      }>;
      expect(frame).toEqual({
        id: 213,
        error: {
          code: -32020,
          message: 'This session is already open in another Qwen process.',
          data: { errorKind: 'session_writer_conflict' },
        },
        jsonrpc: '2.0',
      });
    });
  });

  it('session/load reports an archive conflict while restore is in flight', async () => {
    await withRuntimeDir(async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440124';
      await writeStoredSession(sessionId);
      let loadStarted!: () => void;
      let releaseLoad!: () => void;
      const loadStartedPromise = new Promise<void>((resolve) => {
        loadStarted = resolve;
      });
      const loadReleasedPromise = new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
      bridge.loadSession = async (req) => {
        loadStarted();
        await loadReleasedPromise;
        return {
          sessionId: req.sessionId,
          workspaceCwd: TEST_WORKSPACE,
          attached: true,
          clientId: 'client-load',
          state: { replayed: true },
        };
      };

      const connId = await initialize();
      const stream = await openStream(connId);
      const reader = frameReader(stream);
      await post(connId, {
        jsonrpc: '2.0',
        id: 212,
        method: 'session/load',
        params: { sessionId },
      });
      await loadStartedPromise;

      await post(connId, {
        jsonrpc: '2.0',
        id: 213,
        method: '_qwen/sessions/archive',
        params: { sessionIds: [sessionId] },
      });
      expect(await reader.next()).toMatchObject({
        id: 213,
        result: {
          archived: [],
          errors: [
            {
              sessionId,
              error: expect.stringContaining('is being archived or unarchived'),
            },
          ],
        },
      });

      releaseLoad();
      expect(await reader.next()).toMatchObject({
        id: 212,
        result: { replayed: true },
      });
      reader.close();
    });
  });

  it.each(['session/load', 'session/resume'] as const)(
    '%s re-seeds the persisted parent lineage into the bridge restore call',
    async (method) => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440130';
        const parentId = '550e8400-e29b-41d4-a716-446655440131';
        // A restored sub-session carries its parent only on disk; the bridge
        // creates the live entry without it, so the dispatcher must recover it
        // from the transcript and pass it to load/resume.
        await writeStoredSession(sessionId, 'active', parentId);

        let loadParent: unknown = 'unset';
        let resumeParent: unknown = 'unset';
        bridge.loadSession = async (req) => {
          loadParent = (req as { parentSessionId?: string }).parentSessionId;
          return {
            sessionId: req.sessionId,
            workspaceCwd: TEST_WORKSPACE,
            attached: true,
            clientId: 'client-load',
            state: { replayed: true },
          };
        };
        bridge.resumeSession = async (req) => {
          resumeParent = (req as { parentSessionId?: string }).parentSessionId;
          return {
            sessionId: req.sessionId,
            workspaceCwd: TEST_WORKSPACE,
            attached: true,
            clientId: 'client-resume',
            state: { resumed: true },
          };
        };

        const connId = await initialize();
        const stream = await openStream(connId);
        const reader = frameReader(stream);
        await post(connId, {
          jsonrpc: '2.0',
          id: 214,
          method,
          params: { sessionId },
        });
        expect(await reader.next()).toMatchObject({ id: 214 });
        reader.close();

        if (method === 'session/load') {
          expect(loadParent).toBe(parentId);
        } else {
          expect(resumeParent).toBe(parentId);
        }
      });
    },
  );

  it.each(['session/load', 'session/resume'] as const)(
    '%s normalizes mixed-case caller UUIDs before restore',
    async (method) => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440132';
        const mixedCaseSessionId = sessionId.toUpperCase();
        await writeStoredSession(sessionId);

        let restoredSessionId: string | undefined;
        bridge.loadSession = async (req) => {
          restoredSessionId = req.sessionId;
          return {
            sessionId: req.sessionId,
            workspaceCwd: TEST_WORKSPACE,
            attached: true,
            clientId: 'client-load',
            state: { replayed: true },
          };
        };
        bridge.resumeSession = async (req) => {
          restoredSessionId = req.sessionId;
          return {
            sessionId: req.sessionId,
            workspaceCwd: TEST_WORKSPACE,
            attached: true,
            clientId: 'client-resume',
            state: { resumed: true },
          };
        };

        const connId = await initialize();
        const stream = await openStream(connId);
        const reader = frameReader(stream);
        await post(connId, {
          jsonrpc: '2.0',
          id: 216,
          method,
          params: { sessionId: mixedCaseSessionId },
        });
        expect(await reader.next()).toMatchObject({ id: 216 });
        reader.close();

        expect(restoredSessionId).toBe(sessionId);

        const sessionStream = await openStream(connId, mixedCaseSessionId);
        expect(sessionStream.status).toBe(200);
        const sessionReader = frameReader(sessionStream);
        await post(connId, {
          jsonrpc: '2.0',
          id: 217,
          method: 'session/prompt',
          params: {
            sessionId: mixedCaseSessionId,
            prompt: [{ type: 'text', text: 'continue after restore' }],
          },
        });
        expect(await sessionReader.next()).toMatchObject({
          id: 217,
          result: { stopReason: 'end_turn' },
        });
        sessionReader.close();
      });
    },
  );

  it.each([
    ['session/load', 'standalone', '550e8400-e29b-41d4-a716-446655440133'],
    ['session/resume', 'standalone', '550e8400-e29b-41d4-a716-446655440134'],
    ['session/load', 'agent', '550e8400-e29b-41d4-a716-446655440135'],
    ['session/resume', 'agent', '550e8400-e29b-41d4-a716-446655440136'],
  ] as const)(
    '%s strips %s source metadata on the generic surface',
    async (method, sourceType, sessionId) => {
      await withRuntimeDir(async () => {
        await writeStoredSession(sessionId, 'active', undefined, sourceType);
        const loadCount = bridge.loadRequests.length;
        const resumeCount = bridge.resumeRequests.length;

        const connId = await initialize();
        const stream = await openStream(connId);
        const reader = frameReader(stream);
        await post(connId, {
          jsonrpc: '2.0',
          id: 218,
          method,
          params: { sessionId },
        });
        // Generic (non-isolated) restore keeps loading legacy
        // reserved-source transcripts; only the isolated Conversations
        // surface hides them (parity with the REST restore handler).
        expect(await reader.next()).toMatchObject({
          id: 218,
          result: expect.any(Object),
        });
        reader.close();

        expect(
          method === 'session/load'
            ? bridge.loadRequests.length
            : bridge.resumeRequests.length,
        ).toBe((method === 'session/load' ? loadCount : resumeCount) + 1);
        const restoreRequest =
          method === 'session/load'
            ? bridge.loadRequests.at(-1)
            : bridge.resumeRequests.at(-1);
        expect(restoreRequest).not.toHaveProperty('sourceType');
        expect(restoreRequest).not.toHaveProperty('sourceId');
      });
    },
  );

  it.each(['session/load', 'session/resume'] as const)(
    '%s restores mixed-case reserved-source transcripts on the generic surface',
    async (method) => {
      await withRuntimeDir(async () => {
        const sessionId =
          method === 'session/load'
            ? '550e8400-e29b-41d4-a716-446655440133'
            : '550e8400-e29b-41d4-a716-446655440134';
        const storageSessionId = sessionId.toUpperCase();
        await writeStoredSession(
          storageSessionId,
          'active',
          undefined,
          'standalone',
        );
        const findSessionId = vi
          .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
          .mockResolvedValue(storageSessionId);
        const readCreationMetadata = vi
          .spyOn(SessionService.prototype, 'readCreationMetadata')
          .mockImplementation(async (candidateId) =>
            candidateId === storageSessionId
              ? { sourceType: 'standalone' }
              : {},
          );
        const loadCount = bridge.loadRequests.length;
        const resumeCount = bridge.resumeRequests.length;

        try {
          const connId = await initialize();
          const stream = await openStream(connId);
          const reader = frameReader(stream);
          await post(connId, {
            jsonrpc: '2.0',
            id: 219,
            method,
            params: { sessionId },
          });
          // Generic (non-isolated) restore keeps loading legacy
          // reserved-source transcripts; only the isolated Conversations
          // surface hides them (parity with the REST restore handler).
          expect(await reader.next()).toMatchObject({
            id: 219,
            result: expect.any(Object),
          });
          reader.close();

          expect(findSessionId).toHaveBeenCalledWith(sessionId);
          expect(readCreationMetadata).toHaveBeenCalledWith(storageSessionId);
          expect(
            method === 'session/load'
              ? bridge.loadRequests.length
              : bridge.resumeRequests.length,
          ).toBe((method === 'session/load' ? loadCount : resumeCount) + 1);
          const restoreRequest =
            method === 'session/load'
              ? bridge.loadRequests.at(-1)
              : bridge.resumeRequests.at(-1);
          expect(restoreRequest).not.toHaveProperty('sourceType');
          expect(restoreRequest).not.toHaveProperty('sourceId');
        } finally {
          readCreationMetadata.mockRestore();
          findSessionId.mockRestore();
        }
      });
    },
  );

  it.each(['session/load', 'session/resume'] as const)(
    '%s rejects ordinary case conflicts before bridge dispatch',
    async (method) => {
      await withRuntimeDir(async () => {
        const sessionId =
          method === 'session/load'
            ? '550e8400-e29b-41d4-a716-446655440142'
            : '550e8400-e29b-41d4-a716-446655440143';
        const findSessionId = vi
          .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
          .mockRejectedValue(new SessionIdCaseConflictError(sessionId));
        const loadCount = bridge.loadRequests.length;
        const resumeCount = bridge.resumeRequests.length;

        try {
          const connId = await initialize();
          const stream = await openStream(connId);
          const reader = frameReader(stream);
          await post(connId, {
            jsonrpc: '2.0',
            id: 220,
            method,
            params: { sessionId },
          });
          expect(await reader.next()).toMatchObject({
            id: 220,
            error: {
              data: expect.objectContaining({
                errorKind: 'session_conflict',
                sessionId,
              }),
            },
          });
          reader.close();

          expect(bridge.loadRequests).toHaveLength(loadCount);
          expect(bridge.resumeRequests).toHaveLength(resumeCount);
        } finally {
          findSessionId.mockRestore();
        }
      });
    },
  );

  it.each(['session/load', 'session/resume'] as const)(
    '%s takes the shared restore guard on the request session id',
    async (method) => {
      await withRuntimeDir(async () => {
        const sessionId =
          method === 'session/load'
            ? '550e8400-e29b-41d4-a716-446655440145'
            : '550e8400-e29b-41d4-a716-446655440146';
        const storageSessionId = sessionId.toUpperCase();
        await writeStoredSession(storageSessionId);
        const runSharedMany = vi.spyOn(
          SessionArchiveCoordinator.prototype,
          'runSharedMany',
        );
        const findSessionId = vi.spyOn(
          SessionService.prototype,
          'findSessionIdIgnoringCase',
        );

        try {
          const connId = await initialize();
          const stream = await openStream(connId);
          const reader = frameReader(stream);
          await post(connId, {
            jsonrpc: '2.0',
            id: 230,
            method,
            params: { sessionId },
          });
          expect(await reader.next()).toMatchObject({
            id: 230,
            result: expect.any(Object),
          });
          reader.close();

          // Parity with the REST restore handler: the coordinator
          // canonicalizes lock keys, so holding the request spelling
          // alone contends with the raw-spelled exclusive batch locks
          // (pinned in session-archive.test.ts).
          expect(runSharedMany).toHaveBeenCalledWith(
            [sessionId],
            expect.any(Function),
          );
          expect(findSessionId).toHaveBeenCalledTimes(1);
        } finally {
          findSessionId.mockRestore();
          runSharedMany.mockRestore();
        }
      });
    },
  );

  it.each(['session/load', 'session/resume'] as const)(
    '%s keeps a differently spelled both-states conflict strict',
    async (method) => {
      await withRuntimeDir(async () => {
        const sessionId =
          method === 'session/load'
            ? '550e8400-e29b-41d4-a716-446655440149'
            : '550e8400-e29b-41d4-a716-44665544014a';
        const storageSessionId = sessionId.toUpperCase();
        await writeStoredSession(storageSessionId, 'active');
        await writeStoredSession(storageSessionId, 'archived');

        const connId = await initialize();
        const stream = await openStream(connId);
        const reader = frameReader(stream);
        await post(connId, {
          jsonrpc: '2.0',
          id: 231,
          method,
          params: { sessionId },
        });
        expect(await reader.next()).toMatchObject({
          id: 231,
          error: {
            data: expect.objectContaining({ errorKind: 'session_conflict' }),
          },
        });
        reader.close();
      });
    },
  );

  it.each(['session/load', 'session/resume'] as const)(
    '%s preserves a known case conflict without secondary classification',
    async (method) => {
      await withRuntimeDir(async () => {
        const sessionId =
          method === 'session/load'
            ? '550e8400-e29b-41d4-a716-44665544014b'
            : '550e8400-e29b-41d4-a716-44665544014c';
        const storageSessionId = sessionId.toUpperCase();
        const conflict = new SessionIdCaseConflictError(
          sessionId,
          storageSessionId,
        );
        const findSessionId = vi
          .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
          .mockRejectedValue(conflict);
        const getSessionLocation = vi
          .spyOn(SessionService.prototype, 'getSessionLocation')
          .mockRejectedValue(
            Object.assign(new Error('catalog failed'), { code: 'EIO' }),
          );

        try {
          const connId = await initialize();
          const stream = await openStream(connId);
          const reader = frameReader(stream);
          await post(connId, {
            jsonrpc: '2.0',
            id: 232,
            method,
            params: { sessionId },
          });
          expect(await reader.next()).toMatchObject({
            id: 232,
            error: {
              message: expect.stringContaining(
                'Delete the session with POST /sessions/delete',
              ),
              data: expect.objectContaining({ errorKind: 'session_conflict' }),
            },
          });
          reader.close();
          expect(getSessionLocation).not.toHaveBeenCalled();
        } finally {
          getSessionLocation.mockRestore();
          findSessionId.mockRestore();
        }
      });
    },
  );

  it.each(['session/load', 'session/resume'] as const)(
    '%s delegates legacy standalone adoption before generic restore gates',
    async (method) => {
      const sessionId =
        method === 'session/load'
          ? '550e8400-e29b-41d4-a716-446655440160'
          : '550e8400-e29b-41d4-a716-446655440161';
      await writeStoredSession(sessionId, 'active', undefined, 'default');
      const materializeConversationDirectory = vi.fn(
        async () => `/live/conversation-${sessionId}`,
      );
      const restoreLegacyForCompatibility = vi.fn(
        async (action: 'load' | 'resume', restoredSessionId: string) => ({
          sessionId: restoredSessionId,
          workspaceCwd: TEST_WORKSPACE,
          currentCwd: `/live/conversation-${restoredSessionId}`,
          attached: false,
          clientId: 'standalone-client',
          state: { adopted: true } as never,
          sourceType: 'standalone' as const,
          context: { kind: 'standalone' as const },
          projectlessOutputDirectory: `/live/conversation-${restoredSessionId}`,
          workingDirectory: { state: 'ready' as const },
        }),
      );
      const archiveCoordinator = new SessionArchiveCoordinator();
      const registry = new ConnectionRegistry();
      const rememberLane = new WorkspaceRememberTaskLane(
        bridge as unknown as HttpAcpBridge,
      );
      const dispatcher = new AcpDispatcher(
        bridge as unknown as HttpAcpBridge,
        TEST_WORKSPACE,
        () => process.env,
        fakeWorkspace,
        rememberLane,
        createRequestedSessionIdAdmission({
          archiveCoordinator,
          getBridges: () => [bridge as unknown as HttpAcpBridge],
          getPersistenceTargets: () => [
            {
              workspaceCwd: TEST_WORKSPACE,
              runtimeBaseDir: Storage.getRuntimeBaseDir(),
            },
          ],
        }),
        undefined,
        undefined,
        false,
        registry,
        archiveCoordinator,
        () => true,
        () => undefined,
        {
          materializeConversationDirectory,
          isSessionActive: () => false,
        },
        Storage.getRuntimeBaseDir(),
        () => ({
          bridge: bridge as unknown as HttpAcpBridge,
          sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
          workspaceId: 'conversations',
        }),
        { restoreLegacyForCompatibility },
      );
      const conn = registry.create(true)!;
      const frames: unknown[] = [];
      conn.attachConnStream({
        kind: 'sse',
        isClosed: false,
        async send(message: unknown): Promise<void> {
          frames.push(message);
        },
        async sendSerialized(payload: Buffer) {
          frames.push(JSON.parse(payload.toString('utf8')));
          return 'delivered' as const;
        },
        close(): void {},
      } satisfies TransportStream);

      try {
        await dispatcher.handle(conn, {
          jsonrpc: '2.0',
          id: 216,
          method,
          params: { sessionId, approvalMode: 'yolo' },
        });
        await waitUntil(() => frames.length > 0);
        expect(frames).toContainEqual(
          expect.objectContaining({
            id: 216,
            result: expect.objectContaining({ adopted: true }),
          }),
        );
        expect(restoreLegacyForCompatibility).toHaveBeenCalledWith(
          method === 'session/load' ? 'load' : 'resume',
          sessionId,
          { clientId: expect.any(String), approvalMode: 'yolo' },
        );
        expect(bridge.loadRequests).toEqual([]);
        expect(bridge.resumeRequests).toEqual([]);
        expect(materializeConversationDirectory).not.toHaveBeenCalled();
      } finally {
        registry.dispose();
        rememberLane.dispose();
      }
    },
  );

  it('keeps the bridge key canonical while isolating mixed-case storage', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440135';
    const storageSessionId = sessionId.toUpperCase();
    const explicitSessionId = '550e8400-e29b-41d4-a716-446655440136';
    const materializeConversationDirectory = vi.fn(
      async (candidateId: string) => `/live/conversation-${candidateId}`,
    );
    await writeStoredSession(storageSessionId, 'active', undefined, 'default');
    await writeStoredSession(
      explicitSessionId,
      'active',
      undefined,
      'standalone',
    );
    const changeSessionCwd = vi.fn(
      async (candidateId: string, request: { path: string }) => ({
        sessionId: candidateId,
        previousCwd: TEST_WORKSPACE,
        newCwd: request.path,
        warnings: [],
      }),
    );
    Object.assign(bridge, { changeSessionCwd });
    const archiveCoordinator = new SessionArchiveCoordinator();
    const registry = new ConnectionRegistry();
    const rememberLane = new WorkspaceRememberTaskLane(
      bridge as unknown as HttpAcpBridge,
    );
    const dispatcher = new AcpDispatcher(
      bridge as unknown as HttpAcpBridge,
      TEST_WORKSPACE,
      () => process.env,
      fakeWorkspace,
      rememberLane,
      createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge as unknown as HttpAcpBridge],
        getPersistenceTargets: () => [
          {
            workspaceCwd: TEST_WORKSPACE,
            runtimeBaseDir: Storage.getRuntimeBaseDir(),
          },
        ],
      }),
      undefined,
      undefined,
      false,
      registry,
      archiveCoordinator,
      () => true,
      () => undefined,
      {
        materializeConversationDirectory,
        isSessionActive: () => false,
      },
      Storage.getRuntimeBaseDir(),
    );
    const conn = registry.create(true)!;
    const frames: unknown[] = [];
    let resolverSpy: { mockRestore(): void } | undefined;
    conn.attachConnStream({
      kind: 'sse',
      isClosed: false,
      async send(message: unknown): Promise<void> {
        frames.push(message);
      },
      async sendSerialized(payload: Buffer) {
        frames.push(JSON.parse(payload.toString('utf8')));
        return 'delivered' as const;
      },
      close(): void {},
    } satisfies TransportStream);

    try {
      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 217,
        method: 'session/load',
        params: { sessionId },
      });
      await waitUntil(() => frames.length > 0);
      expect(frames).toContainEqual(
        expect.objectContaining({ id: 217, result: expect.any(Object) }),
      );
      expect(bridge.loadRequests).toContainEqual(
        expect.objectContaining({ sessionId }),
      );
      // The private directory follows the live entry, so it is keyed on the
      // canonical id even though storage keeps the mixed-case spelling.
      expect(materializeConversationDirectory).toHaveBeenCalledWith(sessionId);
      expect(materializeConversationDirectory).not.toHaveBeenCalledWith(
        storageSessionId,
      );
      expect(changeSessionCwd).toHaveBeenCalledWith(sessionId, {
        path: `/live/conversation-${sessionId}`,
        allowedRoots: [TEST_WORKSPACE],
        managedRelocation: 'live-conversation',
      });

      const loadCount = bridge.loadRequests.length;
      const materializeCount =
        materializeConversationDirectory.mock.calls.length;
      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 218,
        method: 'session/load',
        params: { sessionId: explicitSessionId },
      });
      await waitUntil(() =>
        frames.some(
          (frame) =>
            typeof frame === 'object' &&
            frame !== null &&
            'id' in frame &&
            frame.id === 218,
        ),
      );
      expect(frames).toContainEqual(
        expect.objectContaining({
          id: 218,
          error: expect.objectContaining({
            message: expect.stringContaining('No session with id'),
          }),
        }),
      );
      expect(bridge.loadRequests).toHaveLength(loadCount);
      expect(materializeConversationDirectory).toHaveBeenCalledTimes(
        materializeCount,
      );

      resolverSpy = vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockRejectedValueOnce(new SessionIdCaseConflictError(sessionId));
      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 219,
        method: 'session/load',
        params: { sessionId },
      });
      await waitUntil(() =>
        frames.some(
          (frame) =>
            typeof frame === 'object' &&
            frame !== null &&
            'id' in frame &&
            frame.id === 219,
        ),
      );
      expect(frames).toContainEqual(
        expect.objectContaining({
          id: 219,
          error: expect.objectContaining({
            data: expect.objectContaining({
              errorKind: 'session_conflict',
              sessionId,
            }),
          }),
        }),
      );
      expect(bridge.loadRequests).toHaveLength(loadCount);
      expect(materializeConversationDirectory).toHaveBeenCalledTimes(
        materializeCount,
      );
    } finally {
      resolverSpy?.mockRestore();
      registry.dispose();
      rememberLane.dispose();
    }
  });

  it('replies the full persisted binding history when binding a pr over ACP after an entry re-creation', async () => {
    // Daemon restart / close / archive-restore re-creates the bridge entry
    // with an empty in-memory pr list. Binding a new PR over ACP must then
    // reply (and broadcast) the FULL persisted history from the sidecar —
    // the `SessionMetadataUpdate.prs` contract is "full binding list after
    // the update", not just this daemon lifetime's bindings.
    const sessionId = '550e8400-e29b-41d4-a716-446655440137';
    const runtimeBaseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-acp-pr-metadata-'),
    );
    const archiveCoordinator = new SessionArchiveCoordinator();
    const registry = new ConnectionRegistry();
    const rememberLane = new WorkspaceRememberTaskLane(
      bridge as unknown as HttpAcpBridge,
    );
    const dispatcher = new AcpDispatcher(
      bridge as unknown as HttpAcpBridge,
      TEST_WORKSPACE,
      () => process.env,
      fakeWorkspace,
      rememberLane,
      createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge as unknown as HttpAcpBridge],
        getPersistenceTargets: () => [
          { workspaceCwd: TEST_WORKSPACE, runtimeBaseDir },
        ],
      }),
      undefined,
      undefined,
      false,
      registry,
      archiveCoordinator,
      () => true,
      () => undefined,
      undefined,
      runtimeBaseDir,
    );
    const conn = registry.create(true)!;
    conn.ownSession(sessionId);
    conn.getOrCreateSession(sessionId).clientId = 'client-pr-metadata';
    const frames: unknown[] = [];
    conn.attachConnStream({
      kind: 'sse',
      isClosed: false,
      async send(message: unknown): Promise<void> {
        frames.push(message);
      },
      async sendSerialized(payload: Buffer) {
        frames.push(JSON.parse(payload.toString('utf8')));
        return 'delivered' as const;
      },
      close(): void {},
    } satisfies TransportStream);

    try {
      const service = new SessionService(TEST_WORKSPACE, { runtimeBaseDir });
      const sidecarPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      // History persisted before the "restart"; the bridge entry is fresh.
      await upsertSessionPr(sidecarPath, {
        number: 9100,
        url: 'https://github.com/o/r/pull/9100',
      });

      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 471,
        method: '_qwen/session/update_metadata',
        params: {
          sessionId,
          metadata: {
            pr: {
              number: 9101,
              url: 'https://github.com/o/r/pull/9101',
              state: 'merged',
            },
          },
        },
      });
      await waitUntil(() =>
        frames.some(
          (frame) =>
            typeof frame === 'object' &&
            frame !== null &&
            'id' in frame &&
            (frame as { id: unknown }).id === 471,
        ),
      );

      const reply = frames.find(
        (frame) =>
          typeof frame === 'object' &&
          frame !== null &&
          'id' in frame &&
          (frame as { id: unknown }).id === 471,
      ) as
        | {
            result?: {
              prs?: Array<{
                number: number;
                url: string;
                state?: string;
                source?: string;
              }>;
            };
          }
        | undefined;
      // The reply echoes the persisted state: the dispatch persistence arm
      // must carry `state` into the sidecar write, not drop it.
      expect(reply?.result?.prs).toEqual([
        { number: 9100, url: 'https://github.com/o/r/pull/9100' },
        {
          number: 9101,
          url: 'https://github.com/o/r/pull/9101',
          state: 'merged',
          source: 'create',
        },
      ]);
      // The entry must be re-hydrated from the sidecar BEFORE the mutation
      // so the `session_metadata_updated` event payload is complete too.
      expect(bridge.metadataCallLog).toEqual(['seed', 'update', 'set']);
      expect(bridge.seedSessionPrsCalls).toHaveLength(1);
      expect(bridge.seedSessionPrsCalls[0]?.sessionId).toBe(sessionId);
      expect(
        bridge.seedSessionPrsCalls[0]?.prs.map((entry) => entry.number),
      ).toEqual([9100]);
      // After the upsert, dispatch reconciles the live entry to the
      // authoritative persisted list — the bridge merge caps positionally
      // while the sidecar caps by provenance authority, and the two
      // diverge past the list limit.
      expect(bridge.setSessionPrsCalls).toHaveLength(1);
      expect(bridge.setSessionPrsCalls[0]?.sessionId).toBe(sessionId);
      expect(
        bridge.setSessionPrsCalls[0]?.prs.map((entry) => entry.number),
      ).toEqual([9100, 9101]);
      const persisted = await readSessionPrs(sidecarPath);
      expect(persisted?.map((entry) => entry.number)).toEqual([9100, 9101]);
      expect(persisted?.find((entry) => entry.number === 9101)?.state).toBe(
        'merged',
      );
    } finally {
      registry.dispose();
      rememberLane.dispose();
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });

  it('reconciles the active persisted session catalog without full rescan on ACP update_metadata and session/close (R1-12)', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440199';
    const runtimeBaseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-acp-reconcile-'),
    );
    const chatsDir = path.join(
      new Storage(TEST_WORKSPACE, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: 'u-1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-08-10T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'initial acp session' }] },
        cwd: TEST_WORKSPACE,
      })}\n`,
      'utf8',
    );

    const archiveCoordinator = new SessionArchiveCoordinator();
    const registry = new ConnectionRegistry();
    const rememberLane = new WorkspaceRememberTaskLane(
      bridge as unknown as HttpAcpBridge,
    );
    const dispatcher = new AcpDispatcher(
      bridge as unknown as HttpAcpBridge,
      TEST_WORKSPACE,
      () => process.env,
      fakeWorkspace,
      rememberLane,
      createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge as unknown as HttpAcpBridge],
        getPersistenceTargets: () => [
          { workspaceCwd: TEST_WORKSPACE, runtimeBaseDir },
        ],
      }),
      undefined,
      undefined,
      false,
      registry,
      archiveCoordinator,
      () => true,
      () => undefined,
      undefined,
      runtimeBaseDir,
    );
    const conn = registry.create(true)!;
    conn.ownSession(sessionId);
    conn.getOrCreateSession(sessionId).clientId = 'client-acp-reconcile';
    const frames: unknown[] = [];
    conn.attachConnStream({
      kind: 'sse',
      isClosed: false,
      async send(message: unknown): Promise<void> {
        frames.push(message);
      },
      async sendSerialized(payload: Buffer) {
        frames.push(JSON.parse(payload.toString('utf8')));
        return 'delivered' as const;
      },
      close(): void {},
    } satisfies TransportStream);

    clearPersistedSessionListCacheForTest();
    const listSessionsSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const reconcileSpy = vi.spyOn(
      PersistedSessionListCache.prototype,
      'reconcile',
    );
    const invalidateSpy = vi.spyOn(
      PersistedSessionListCache.prototype,
      'invalidate',
    );
    const listBridge = {
      listWorkspaceSessions: () => [],
      getSessionCatalogVersion: () => ({ generation: 1, revision: 0 }),
    } as unknown as Parameters<typeof listWorkspaceSessionsForResponse>[0];

    try {
      const warm = await listWorkspaceSessionsForResponse(
        listBridge,
        TEST_WORKSPACE,
        { view: 'organized', size: 20 },
        { runtimeBaseDir, mergeLive: false },
      );
      expect(warm.sessions.map((s) => s.sessionId)).toEqual([sessionId]);
      expect(listSessionsSpy).toHaveBeenCalledTimes(1);

      // 1. ACP _qwen/session/update_metadata reconciles active scope for sessionId.
      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 501,
        method: '_qwen/session/update_metadata',
        params: {
          sessionId,
          metadata: { displayName: 'Renamed over ACP' },
        },
      });
      await waitUntil(() =>
        frames.some(
          (f) =>
            typeof f === 'object' &&
            f !== null &&
            'id' in f &&
            (f as { id: unknown }).id === 501,
        ),
      );
      expect(reconcileSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceCwd: TEST_WORKSPACE,
          archiveState: 'active',
        }),
        { sessionIds: [sessionId] },
      );
      expect(invalidateSpy).not.toHaveBeenCalled();

      await listWorkspaceSessionsForResponse(
        listBridge,
        TEST_WORKSPACE,
        { view: 'organized', size: 20 },
        { runtimeBaseDir, mergeLive: false },
      );
      if (process.platform !== 'darwin') {
        expect(listSessionsSpy).toHaveBeenCalledTimes(1);
      }

      // 2. ACP session/close reconciles active scope for sessionId without full wipe.
      reconcileSpy.mockClear();
      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 502,
        method: 'session/close',
        params: { sessionId },
      });
      await waitUntil(() =>
        frames.some(
          (f) =>
            typeof f === 'object' &&
            f !== null &&
            'id' in f &&
            (f as { id: unknown }).id === 502,
        ),
      );
      expect(reconcileSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceCwd: TEST_WORKSPACE,
          archiveState: 'active',
        }),
        { sessionIds: [sessionId] },
      );
      expect(invalidateSpy).not.toHaveBeenCalled();

      await listWorkspaceSessionsForResponse(
        listBridge,
        TEST_WORKSPACE,
        { view: 'organized', size: 20 },
        { runtimeBaseDir, mergeLive: false },
      );
      if (process.platform !== 'darwin') {
        expect(listSessionsSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      listSessionsSpy.mockRestore();
      reconcileSpy.mockRestore();
      invalidateSpy.mockRestore();
      clearPersistedSessionListCacheForTest();
      registry.dispose();
      rememberLane.dispose();
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });

  it('replies the persisted sidecar list, not the bridge echo, when they disagree over ACP', async () => {
    // The in-memory list can diverge from the sidecar when an earlier
    // upsert failed after the bridge already recorded the binding. The
    // reply contract is the AUTHORITATIVE persisted list (what the REST
    // routes echo), not this-daemon memory.
    const sessionId = '550e8400-e29b-41d4-a716-446655440138';
    const runtimeBaseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-acp-pr-disagree-'),
    );
    const archiveCoordinator = new SessionArchiveCoordinator();
    const registry = new ConnectionRegistry();
    const rememberLane = new WorkspaceRememberTaskLane(
      bridge as unknown as HttpAcpBridge,
    );
    const dispatcher = new AcpDispatcher(
      bridge as unknown as HttpAcpBridge,
      TEST_WORKSPACE,
      () => process.env,
      fakeWorkspace,
      rememberLane,
      createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge as unknown as HttpAcpBridge],
        getPersistenceTargets: () => [
          { workspaceCwd: TEST_WORKSPACE, runtimeBaseDir },
        ],
      }),
      undefined,
      undefined,
      false,
      registry,
      archiveCoordinator,
      () => true,
      () => undefined,
      undefined,
      runtimeBaseDir,
    );
    const conn = registry.create(true)!;
    conn.ownSession(sessionId);
    conn.getOrCreateSession(sessionId).clientId = 'client-pr-disagree';
    const frames: unknown[] = [];
    conn.attachConnStream({
      kind: 'sse',
      isClosed: false,
      async send(message: unknown): Promise<void> {
        frames.push(message);
      },
      async sendSerialized(payload: Buffer) {
        frames.push(JSON.parse(payload.toString('utf8')));
        return 'delivered' as const;
      },
      close(): void {},
    } satisfies TransportStream);

    try {
      const service = new SessionService(TEST_WORKSPACE, { runtimeBaseDir });
      const sidecarPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      await upsertSessionPr(sidecarPath, {
        number: 9100,
        url: 'https://github.com/o/r/pull/9100',
      });
      // This-daemon memory holds a binding whose persistence failed earlier.
      bridge.metadataPrsBySession.set(sessionId, [
        { number: 9999, url: 'https://github.com/o/r/pull/9999' },
      ]);

      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 472,
        method: '_qwen/session/update_metadata',
        params: {
          sessionId,
          metadata: {
            pr: { number: 9101, url: 'https://github.com/o/r/pull/9101' },
          },
        },
      });
      await waitUntil(() =>
        frames.some(
          (frame) =>
            typeof frame === 'object' &&
            frame !== null &&
            'id' in frame &&
            (frame as { id: unknown }).id === 472,
        ),
      );

      const reply = frames.find(
        (frame) =>
          typeof frame === 'object' &&
          frame !== null &&
          'id' in frame &&
          (frame as { id: unknown }).id === 472,
      ) as
        | { result?: { prs?: Array<{ number: number; url: string }> } }
        | undefined;
      expect(reply?.result?.prs?.map((entry) => entry.number)).toEqual([
        9100, 9101,
      ]);
    } finally {
      registry.dispose();
      rememberLane.dispose();
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });

  it('session/prompt reports an archive conflict while prompt is in flight', async () => {
    await withRuntimeDir(async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440127';
      await writeStoredSession(sessionId);
      let promptStarted!: () => void;
      let releasePrompt!: () => void;
      const promptStartedPromise = new Promise<void>((resolve) => {
        promptStarted = resolve;
      });
      const promptReleasedPromise = new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });
      bridge.promptBehavior = async () => {
        promptStarted();
        await promptReleasedPromise;
        return { stopReason: 'end_turn' };
      };

      const connId = await initialize();
      const connStream = await openStream(connId);
      const connReader = frameReader(connStream);
      await post(connId, {
        jsonrpc: '2.0',
        id: 217,
        method: 'session/load',
        params: { sessionId },
      });
      expect(await connReader.next()).toMatchObject({ id: 217 });

      const sessionStream = await openStream(connId, sessionId);
      const sessionReader = frameReader(sessionStream);
      await post(connId, {
        jsonrpc: '2.0',
        id: 218,
        method: 'session/prompt',
        params: {
          sessionId,
          prompt: [{ type: 'text', text: 'hold archive gate' }],
        },
      });
      await promptStartedPromise;

      await post(connId, {
        jsonrpc: '2.0',
        id: 219,
        method: '_qwen/sessions/archive',
        params: { sessionIds: [sessionId] },
      });
      expect(await connReader.next()).toMatchObject({
        id: 219,
        result: {
          archived: [],
          errors: [
            {
              sessionId,
              error: expect.stringContaining('is being archived or unarchived'),
            },
          ],
        },
      });
      expect(bridge.closedSessions).toEqual([]);

      releasePrompt();
      expect(await sessionReader.next()).toMatchObject({
        id: 218,
        result: { stopReason: 'end_turn' },
      });
      connReader.close();
      sessionReader.close();
    });
  });

  it('_qwen/session/heartbeat does not wait for archive gate', async () => {
    await withRuntimeDir(async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440130';
      await writeStoredSession(sessionId);
      let closeStarted!: () => void;
      let releaseClose!: () => void;
      const closeStartedPromise = new Promise<void>((resolve) => {
        closeStarted = resolve;
      });
      const closeReleasedPromise = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      bridge.closeSession = async (sid: string) => {
        bridge.closedSessions.push(sid);
        closeStarted();
        await closeReleasedPromise;
      };

      const connId = await initialize();
      const stream = await openStream(connId);
      const reader = frameReader(stream);
      await post(connId, {
        jsonrpc: '2.0',
        id: 220,
        method: 'session/load',
        params: { sessionId },
      });
      expect(await reader.next()).toMatchObject({ id: 220 });

      await post(connId, {
        jsonrpc: '2.0',
        id: 221,
        method: '_qwen/sessions/archive',
        params: { sessionIds: [sessionId] },
      });
      await closeStartedPromise;

      await post(connId, {
        jsonrpc: '2.0',
        id: 222,
        method: '_qwen/session/heartbeat',
        params: { sessionId },
      });
      expect(await reader.next()).toMatchObject({
        id: 222,
        result: { sessionId: 'sess-1' },
      });

      releaseClose();
      expect(await reader.next()).toMatchObject({
        id: 221,
        result: { archived: [sessionId], errors: [] },
      });
      reader.close();
    });
  });

  it('ACP catalog mutations advance the bridge catalog revision with exact no-op semantics', async () => {
    await withRuntimeDir(async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440131';
      await writeStoredSession(sessionId);
      const revision = () => bridge.getSessionCatalogVersion().revision;

      const connId = await initialize();
      const stream = await openStream(connId);
      const reader = frameReader(stream);

      const v0 = revision();
      await post(connId, {
        jsonrpc: '2.0',
        id: 230,
        method: '_qwen/sessions/archive',
        params: { sessionIds: [sessionId] },
      });
      expect(await reader.next()).toMatchObject({
        id: 230,
        result: { archived: [sessionId], errors: [] },
      });
      expect(revision()).toBeGreaterThan(v0);

      const v1 = revision();
      await post(connId, {
        jsonrpc: '2.0',
        id: 231,
        method: '_qwen/sessions/unarchive',
        params: { sessionIds: [sessionId] },
      });
      expect(await reader.next()).toMatchObject({
        id: 231,
        result: { unarchived: [sessionId], errors: [] },
      });
      expect(revision()).toBeGreaterThan(v1);

      const v2 = revision();
      await post(connId, {
        jsonrpc: '2.0',
        id: 232,
        method: '_qwen/session/update_organization',
        params: { sessionId, isPinned: true },
      });
      expect(await reader.next()).toMatchObject({
        id: 232,
        result: { sessionId, isPinned: true },
      });
      expect(revision()).toBeGreaterThan(v2);

      const v3 = revision();
      await post(connId, {
        jsonrpc: '2.0',
        id: 233,
        method: '_qwen/workspace/session_groups/create',
        params: { name: 'acp-group', color: 'blue' },
      });
      const created = (await reader.next()) as {
        result?: { group?: { id?: string } };
      };
      const groupId = created.result?.group?.id;
      expect(typeof groupId).toBe('string');
      expect(revision()).toBeGreaterThan(v3);

      const v4 = revision();
      await post(connId, {
        jsonrpc: '2.0',
        id: 236,
        method: '_qwen/workspace/session_groups/update',
        params: { groupId, name: 'acp-group-renamed' },
      });
      expect(await reader.next()).toMatchObject({
        id: 236,
        result: { group: { id: groupId, name: 'acp-group-renamed' } },
      });
      expect(revision()).toBeGreaterThan(v4);

      // A group delete that reports `deleted: false` changes nothing.
      const v5 = revision();
      await post(connId, {
        jsonrpc: '2.0',
        id: 234,
        method: '_qwen/workspace/session_groups/delete',
        params: { groupId: 'missing-group' },
      });
      expect(await reader.next()).toMatchObject({
        id: 234,
        result: { deleted: false },
      });
      expect(revision()).toBe(v5);

      await post(connId, {
        jsonrpc: '2.0',
        id: 235,
        method: '_qwen/workspace/session_groups/delete',
        params: { groupId },
      });
      expect(await reader.next()).toMatchObject({
        id: 235,
        result: { deleted: true },
      });
      expect(revision()).toBeGreaterThan(v5);

      reader.close();
    });
  });

  it('session/load allows concurrent restores for the same session', async () => {
    await withRuntimeDir(async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440126';
      await writeStoredSession(sessionId);
      let releaseLoad!: () => void;
      bridge.gate = new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });

      const connId = await initialize();
      const stream = await openStream(connId);
      const got = takeFrames(stream, 2);
      await post(connId, {
        jsonrpc: '2.0',
        id: 214,
        method: 'session/load',
        params: { sessionId },
      });
      await post(connId, {
        jsonrpc: '2.0',
        id: 215,
        method: 'session/load',
        params: { sessionId },
      });

      releaseLoad();
      const frames = (await got) as Array<{
        id: number;
        result?: { replayed?: boolean };
        error?: { data?: { errorKind?: string } };
      }>;
      expect(frames.map((frame) => frame.id).sort()).toEqual([214, 215]);
      expect(frames).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 214,
            result: expect.objectContaining({ replayed: true }),
          }),
          expect.objectContaining({
            id: 215,
            result: expect.objectContaining({ replayed: true }),
          }),
        ]),
      );
      expect(frames.some((frame) => frame.error)).toBe(false);
    });
  });

  it('session/close holds archive gate while close is in flight', async () => {
    await withRuntimeDir(async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440125';
      await writeStoredSession(sessionId);
      const connId = await initialize();
      const stream = await openStream(connId);
      const reader = frameReader(stream);
      await post(connId, {
        jsonrpc: '2.0',
        id: 214,
        method: 'session/load',
        params: { sessionId },
      });
      expect(await reader.next()).toMatchObject({ id: 214 });

      let closeStarted!: () => void;
      let releaseClose!: () => void;
      let secondCloseStarted!: () => void;
      const closeStartedPromise = new Promise<void>((resolve) => {
        closeStarted = resolve;
      });
      const closeReleasedPromise = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const secondCloseStartedPromise = new Promise<void>((resolve) => {
        secondCloseStarted = resolve;
      });
      let closeCount = 0;
      bridge.closeSession = async (sid: string) => {
        bridge.closedSessions.push(sid);
        closeCount++;
        if (closeCount === 1) {
          closeStarted();
          await closeReleasedPromise;
        } else {
          secondCloseStarted();
        }
      };

      await post(connId, {
        jsonrpc: '2.0',
        id: 215,
        method: 'session/close',
        params: { sessionId },
      });
      await closeStartedPromise;

      await post(connId, {
        jsonrpc: '2.0',
        id: 216,
        method: '_qwen/sessions/archive',
        params: { sessionIds: [sessionId] },
      });
      const archiveFrame = await reader.next();
      const raceResult = await Promise.race([
        secondCloseStartedPromise.then(() => 'second-close-started'),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 25)),
      ]);
      expect(archiveFrame).toMatchObject({
        id: 216,
        error: {
          code: -32603,
          data: { errorKind: 'session_archiving', sessionId },
        },
      });
      expect(raceResult).toBe('blocked');

      releaseClose();
      expect(await reader.next()).toMatchObject({
        id: 215,
        result: {},
      });
      reader.close();
    });
  });

  it('session/close falls back to the shared gate for its own in-flight prompt', async () => {
    let promptStarted!: () => void;
    let promptAborted!: () => void;
    const promptStartedPromise = new Promise<void>((resolve) => {
      promptStarted = resolve;
    });
    const promptAbortedPromise = new Promise<void>((resolve) => {
      promptAborted = resolve;
    });
    bridge.promptBehavior = async (_s, _q, signal) => {
      promptStarted();
      if (signal === undefined) throw new Error('missing prompt signal');
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            promptAborted();
            resolve();
          },
          { once: true },
        );
      });
      return { stopReason: 'cancelled' };
    };

    const connId = await initialize();
    const connStream = await openStream(connId);
    const connReader = frameReader(connStream);
    await post(connId, {
      jsonrpc: '2.0',
      id: 230,
      method: 'session/new',
      params: {},
    });
    expect(await connReader.next()).toMatchObject({ id: 230 });
    const sessionStream = await openStream(connId, 'sess-1');

    await post(connId, {
      jsonrpc: '2.0',
      id: 231,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-1',
        prompt: [{ type: 'text', text: 'hold shared gate' }],
      },
    });
    await promptStartedPromise;

    await post(connId, {
      jsonrpc: '2.0',
      id: 232,
      method: 'session/close',
      params: { sessionId: 'sess-1' },
    });

    await promptAbortedPromise;
    const frames = [await connReader.next(), await connReader.next()];
    expect(frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 231 }),
        expect.objectContaining({ id: 232, result: {} }),
      ]),
    );
    expect(bridge.closedSessions).toEqual(['sess-1']);
    connReader.close();
    await sessionStream.body?.cancel().catch(() => {});
  });

  it('session/close reaches the bridge + replies on the conn stream', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    // 2 frames: the session/new reply (establishes ownership), then close.
    const got = takeFrames(connStream, 2);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 99,
      method: 'session/new',
      params: {},
    });
    await new Promise((r) => setTimeout(r, 30));
    await post(connId, {
      jsonrpc: '2.0',
      id: 22,
      method: 'session/close',
      params: { sessionId: 'sess-1' },
    });
    const frames = (await got) as Array<{ id: number }>;
    expect(frames.map((f) => f.id)).toContain(22);
    expect(bridge.closedSessions).toContain('sess-1');
  });

  it('initialize clamps protocolVersion to [1, 1]', async () => {
    for (const [requested, expected] of [
      [0, 1],
      [-3, 1],
      [99, 1],
      ['bad', 1],
    ] as Array<[unknown, number]>) {
      const res = await fetch(`${base}/acp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: requested },
        }),
      });
      const body = (await res.json()) as {
        result: { protocolVersion: number };
      };
      expect(body.result.protocolVersion).toBe(expected);
    }
  });

  it('session/load failure routes the error to the connection stream', async () => {
    bridge.loadShouldThrow = true;
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 30,
      method: 'session/load',
      params: { sessionId: 'x' },
    });
    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number };
    }>;
    expect(frame.id).toBe(30);
    expect(frame.error.code).toBe(-32603);
  });

  it('connection teardown detaches the session client from the bridge', async () => {
    const connId = await initialize();
    await newSession(connId);
    await fetch(`${base}/acp`, {
      method: 'DELETE',
      headers: { 'acp-connection-id': connId },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(bridge.detached.some((d) => d.sessionId === 'sess-1')).toBe(true);
  });

  it('malformed permission response still releases the bridge (cancel fallback)', async () => {
    const votes: Array<{ outcome?: { outcome?: string } }> = [];
    // Emulate the real bridge: throw on a vote with no `outcome`.
    bridge.respondToSessionPermission = ((
      _s: string,
      _r: string,
      resp: unknown,
    ) => {
      const r = resp as { outcome?: { outcome?: string } };
      if (!r?.outcome?.outcome) throw new Error('invalid permission response');
      votes.push(r);
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-x',
          sessionId: 'sess-1',
          toolCall: {},
          options: [{ optionId: 'allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeFrames(sessStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 50,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'x' }] },
    });
    const [reqFrame] = (await got) as Array<{ id: string }>;
    // Client answers with a malformed result (no outcome) → bridge throws →
    // fallback must still cancel so the mediator is released.
    await post(connId, { jsonrpc: '2.0', id: reqFrame.id, result: {} });
    await new Promise((r) => setTimeout(r, 50));
    expect(votes).toContainEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('cross-connection malformed permission result still releases the bridge (cancel fallback)', async () => {
    const votes: Array<{ outcome?: { outcome?: string } }> = [];
    bridge.respondToSessionPermission = ((
      _s: string,
      _r: string,
      resp: unknown,
    ) => {
      const r = resp as { outcome?: { outcome?: string } };
      if (!r?.outcome?.outcome) throw new Error('invalid permission response');
      votes.push(r);
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-xc',
          sessionId: 'sess-1',
          toolCall: {},
          options: [{ optionId: 'allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 60));
      return { stopReason: 'end_turn' };
    };
    const streamConnId = await initialize();
    await newSession(streamConnId);
    const voterConnId = await initialize();
    await newSession(voterConnId, 100); // co-owns sess-1
    const sessStream = await openStream(streamConnId, 'sess-1');
    const got = takeFrames(sessStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(streamConnId, {
      jsonrpc: '2.0',
      id: 7,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'x' }] },
    });
    const [reqFrame] = (await got) as Array<{ id: string }>;
    // Connection B (a co-owner) answers connection A's request via the legacy
    // path with a malformed result. parsePermissionResponse — added for this
    // path so co-owners can't bypass the whitelist — throws, and the cancel
    // fallback must still release the mediator.
    await post(voterConnId, { jsonrpc: '2.0', id: reqFrame.id, result: {} });
    await new Promise((r) => setTimeout(r, 50));
    expect(votes).toContainEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('a second concurrent prompt aborts the first', async () => {
    let firstSignal: AbortSignal | undefined;
    bridge.promptBehavior = async (_s, _q, signal) => {
      if (!firstSignal) {
        firstSignal = signal;
        await new Promise<void>((r) =>
          signal?.addEventListener('abort', () => r(), { once: true }),
        );
        return { stopReason: 'cancelled' };
      }
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const drain = takeFrames(sessStream, 2); // both prompt results
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 60,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'a' }] },
    });
    await new Promise((r) => setTimeout(r, 30));
    await post(connId, {
      jsonrpc: '2.0',
      id: 61,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'b' }] },
    });
    await drain;
    expect(firstSignal?.aborted).toBe(true);
  });

  it('subscribeEvents throwing closes the session stream promptly (no zombie)', async () => {
    bridge.subscribeThrows = true;
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    // The guarantee is that the server CLOSES the stream (not a zombie that
    // heartbeats forever). A safety abort at 3s distinguishes "server closed"
    // (loop ends fast) from "zombie" (only our timeout ends it); record which
    // happened — a boolean holds on every lane, while elapsed time on the
    // shared pool is placement noise.
    const ac = new AbortController();
    let safetyAbortFired = false;
    const timer = setTimeout(() => {
      safetyAbortFired = true;
      ac.abort();
    }, 3000);
    const start = Date.now();
    try {
      for await (const _f of readSse(sessStream, ac.signal)) {
        // drain
      }
    } finally {
      clearTimeout(timer);
      ac.abort();
    }
    // A zombie stream ends only via the safety abort; the close must not.
    expect(safetyAbortFired).toBe(false);
    // Server-initiated close arrives well under the 3s safety timeout; the
    // elapsed bound only means something off the shared pool.
    expectWithinLatencyBudget(Date.now() - start, 1500);
  });

  it('concurrent session/close calls the bridge exactly once (no TOCTOU double-close)', async () => {
    const connId = await initialize();
    await newSession(connId);
    await Promise.all([
      post(connId, {
        jsonrpc: '2.0',
        id: 70,
        method: 'session/close',
        params: { sessionId: 'sess-1' },
      }),
      post(connId, {
        jsonrpc: '2.0',
        id: 71,
        method: 'session/close',
        params: { sessionId: 'sess-1' },
      }),
    ]);
    await new Promise((r) => setTimeout(r, 50));
    expect(bridge.closedSessions.filter((s) => s === 'sess-1')).toHaveLength(1);
  });

  it('clean iterator end closes the session stream (no zombie)', async () => {
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    await new Promise((r) => setTimeout(r, 50));
    // Subprocess ends cleanly → bridge event iterator returns done.
    bridge.queues.get('sess-1')?.end();
    const ac = new AbortController();
    let safetyAbortFired = false;
    const timer = setTimeout(() => {
      safetyAbortFired = true;
      ac.abort();
    }, 3000);
    const start = Date.now();
    try {
      for await (const _f of readSse(sessStream, ac.signal)) {
        // drain
      }
    } finally {
      clearTimeout(timer);
      ac.abort();
    }
    // A zombie stream ends only via the safety abort; the close must not.
    expect(safetyAbortFired).toBe(false);
    expectWithinLatencyBudget(Date.now() - start, 1500);
  });

  it('session-stream reconnect does NOT abort the in-flight prompt', async () => {
    let promptSignal: AbortSignal | undefined;
    bridge.promptBehavior = async (_s, q, signal) => {
      promptSignal = signal;
      q.push({
        type: 'session_update',
        data: { sessionId: 'sess-1', update: {} },
      });
      await new Promise((r) => setTimeout(r, 200));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const s1 = await openStream(connId, 'sess-1');
    await new Promise((r) => setTimeout(r, 40));
    await post(connId, {
      jsonrpc: '2.0',
      id: 80,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
    });
    await new Promise((r) => setTimeout(r, 40));
    // Reconnect: install the NEW stream and let it attach FIRST, then drop the
    // old one. This deterministically exercises the invariant under test —
    // the old (now-stale) stream's close must NOT abort the prompt because a
    // newer stream is already the session's current one (install-before-close
    // + identity-guarded onClose). (Attaching s2 before dropping s1 avoids a
    // test-only race between s1.close and s2.attach under full-suite load.)
    const s2 = await openStream(connId, 'sess-1');
    await new Promise((r) => setTimeout(r, 40));
    await s1.body?.cancel();
    await new Promise((r) => setTimeout(r, 40));
    // The prompt must survive the reconnect.
    expect(promptSignal?.aborted).toBe(false);
    await s2.body?.cancel();
  });

  it('prompt response is delivered even if the session closes mid-flight', async () => {
    // Prompt resolves only after we close the session — exercises the
    // binding-gone fallback (reply must ride the connection stream).
    let release: () => void = () => {};
    bridge.promptBehavior = async (_s, _q) => {
      await new Promise<void>((r) => (release = r));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const sessStream = await openStream(connId, 'sess-1');
    // The helper already delivered the session/new ownership grant. This
    // stream carries the close ack and fallback prompt reply.
    const connFrames = takeFrames(connStream, 2);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 90,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
    });
    await new Promise((r) => setTimeout(r, 30));
    // Close the session while the prompt is still in flight, then let it resolve.
    await post(connId, {
      jsonrpc: '2.0',
      id: 91,
      method: 'session/close',
      params: { sessionId: 'sess-1' },
    });
    await new Promise((r) => setTimeout(r, 30));
    release();
    const frames = (await connFrames) as Array<{ id: number }>;
    // The prompt's id-90 response must appear (on the conn stream, since the
    // session binding is gone) — not silently dropped.
    expect(frames.map((f) => f.id)).toContain(90);
    await sessStream.body?.cancel();
  });

  it('session/set_config_option rejects empty value (INVALID_PARAMS)', async () => {
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeFrames(sessStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 41,
      method: 'session/set_config_option',
      params: { sessionId: 'sess-1', configId: 'model', value: '' },
    });
    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number };
    }>;
    expect(frame.error.code).toBe(-32602);
  });

  it('session/set_config_option rejects an invalid mode value', async () => {
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeFrames(sessStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 42,
      method: 'session/set_config_option',
      params: { sessionId: 'sess-1', configId: 'mode', value: 'bogus-mode' },
    });
    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number };
    }>;
    expect(frame.error.code).toBe(-32602);
    expect(bridge.lastApprovalMode).toBeUndefined();
  });

  it('session/set_config_option rejects ids outside the routable set', async () => {
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeFrames(sessStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 44,
      method: 'session/set_config_option',
      params: {
        sessionId: 'sess-1',
        configId: 'reasoning_effort',
        value: 'high',
      },
    });
    const [frame] = (await got) as Array<{
      id: number;
      error: { code: number; message: string };
    }>;
    expect(frame.error.code).toBe(-32602);
    expect(frame.error.message).toContain(
      'ConfigId not supported by this transport: reasoning_effort',
    );
    expect(frame.error.message).toContain(
      '(supported: model, mode, workflow_mode)',
    );
    expect(bridge.lastSetModel).toBeUndefined();
    expect(bridge.lastApprovalMode).toBeUndefined();
  });

  it('session/set_config_option without an id writes no response for an unroutable configId', async () => {
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    await new Promise((r) => setTimeout(r, 50));
    const ack = await post(connId, {
      jsonrpc: '2.0',
      method: 'session/set_config_option',
      params: {
        sessionId: 'sess-1',
        configId: 'reasoning_effort',
        value: 'high',
      },
    });
    expect(ack.status).toBe(202);
    const frames = await takeFrames(sessStream, 1, 300);
    expect(frames).toHaveLength(0);
    expect(bridge.lastSetModel).toBeUndefined();
    expect(bridge.lastApprovalMode).toBeUndefined();
  });

  it('session/new forwards legacy model and approval mode, returning the created identity', async () => {
    const spawn = vi.spyOn(bridge, 'spawnOrAttach');
    const connId = await initialize();
    const stream = await openStream(connId);
    const got = takeFrames(stream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 429,
      method: 'session/new',
      params: {
        modelServiceId: 'selected-model(openai)',
        approvalMode: 'yolo',
      },
    });
    const [frame] = (await got) as Array<{ result: Record<string, unknown> }>;
    expect(frame.result).toMatchObject({
      sessionId: 'sess-1',
      workspaceCwd: TEST_WORKSPACE,
      attached: false,
      clientId: 'client-1',
    });
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        modelServiceId: 'selected-model(openai)',
        approvalMode: 'yolo',
        sessionScope: 'thread',
      }),
    );
  });

  it('session/new preserves the legacy model application failure result', async () => {
    const originalSpawn = bridge.spawnOrAttach.bind(bridge);
    const spawn = vi
      .spyOn(bridge, 'spawnOrAttach')
      .mockImplementation(async (req) => ({
        ...(await originalSpawn(req)),
        modelApplied: false,
      }));
    const connId = await initialize();
    const stream = await openStream(connId);
    const got = takeFrames(stream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 429,
      method: 'session/new',
      params: { modelServiceId: 'selected-model(openai)' },
    });
    const [frame] = (await got) as Array<{
      result: Record<string, unknown>;
    }>;
    expect(frame.result).toMatchObject({
      sessionId: 'sess-1',
      modelApplied: false,
    });
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        modelServiceId: 'selected-model(openai)',
      }),
    );
  });

  it.each([42, '', ' ', 'x'.repeat(257), 'bad\nmodel'])(
    'session/new rejects an invalid legacy model selection (%s) without spawning',
    async (modelServiceId) => {
      const spawn = vi.spyOn(bridge, 'spawnOrAttach');
      const connId = await initialize();
      const stream = await openStream(connId);
      const got = takeFrames(stream, 1);
      await post(connId, {
        jsonrpc: '2.0',
        id: 429,
        method: 'session/new',
        params: { modelServiceId },
      });
      const [frame] = (await got) as Array<{
        error: { code: number; message: string };
      }>;
      expect(frame.error).toMatchObject({ code: -32602 });
      expect(frame.error.message).toContain('invalid modelServiceId');
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('session/new rejects an invalid approval mode without spawning', async () => {
    const spawn = vi.spyOn(bridge, 'spawnOrAttach');
    const connId = await initialize();
    const stream = await openStream(connId);
    const got = takeFrames(stream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 429,
      method: 'session/new',
      params: { approvalMode: 'bypass-all-checks' },
    });
    const [frame] = (await got) as Array<{
      error: { code: number; message: string };
    }>;
    expect(frame.error).toMatchObject({ code: -32602 });
    expect(frame.error.message).toContain('invalid approvalMode');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('session/new forwards startup selection and returns its actual confirmation', async () => {
    const startupConfig = {
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'high',
    };
    const startupConfigApplied = {
      ...startupConfig,
      effectiveReasoning: { state: 'enabled', effort: 'high' },
    };
    const session = {
      sessionId: 'startup',
      workspaceCwd: TEST_WORKSPACE,
      attached: false,
      clientId: 'startup-client',
      modelApplied: true,
      startupConfigApplied,
    };
    const spawn = vi
      .spyOn(bridge, 'spawnOrAttach')
      .mockResolvedValueOnce(session);
    const connId = await initialize();
    const stream = await openStream(connId);
    const got = takeFrames(stream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 430,
      method: 'session/new',
      params: { startupConfig },
    });
    const [frame] = (await got) as Array<{ result: Record<string, unknown> }>;
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ startupConfig, sessionScope: 'thread' }),
    );
    expect(frame.result).toMatchObject({
      modelApplied: true,
      startupConfigApplied,
    });
  });

  it.each([
    { startupConfig: {} },
    {
      startupConfig: { modelServiceId: 'x', reasoningEffort: 'high' },
      sessionScope: 'single',
    },
    {
      startupConfig: { modelServiceId: 'x', reasoningEffort: 'high' },
      modelServiceId: 'legacy',
    },
  ])(
    'session/new rejects invalid startup request without spawning %j',
    async (params) => {
      const spawn = vi.spyOn(bridge, 'spawnOrAttach');
      const connId = await initialize();
      const stream = await openStream(connId);
      const got = takeFrames(stream, 1);
      await post(connId, {
        jsonrpc: '2.0',
        id: 431,
        method: 'session/new',
        params,
      });
      const [frame] = (await got) as Array<{
        error: { data: Record<string, unknown> };
      }>;
      expect(frame.error.data).toMatchObject({
        errorKind: 'invalid_startup_config',
        httpStatus: 400,
      });
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('session/new maps a definite startup rejection to an explicit 422 RPC error', async () => {
    vi.spyOn(bridge, 'spawnOrAttach').mockRejectedValueOnce(
      new SessionStartupConfigError(
        'startup_config_rejected',
        'unsupported effort',
      ),
    );
    const connId = await initialize();
    const stream = await openStream(connId);
    const got = takeFrames(stream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 432,
      method: 'session/new',
      params: { startupConfig: { modelServiceId: 'm' } },
    });
    const [frame] = (await got) as Array<{
      error: { code: number; data: Record<string, unknown> };
    }>;
    expect(frame.error).toMatchObject({
      // A rejected selection is caller input, not a daemon fault; the
      // REST-equivalent status travels in data.httpStatus.
      code: -32602,
      data: { errorKind: 'startup_config_rejected', httpStatus: 422 },
    });
  });

  it('session/new rolls back the persisted recording after a definite startup rejection so the caller id stays retryable', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440005';
    // The spawn persists its recording before the selection is rejected
    // and the bridge closes the live session.
    vi.spyOn(bridge, 'spawnOrAttach').mockImplementationOnce(async () => {
      await writeStoredSession(sessionId);
      throw new SessionStartupConfigError(
        'startup_config_rejected',
        'unsupported effort',
      );
    });
    const connId = await initialize();
    const stream = await openStream(connId);
    const reader = frameReader(stream);
    await post(connId, {
      jsonrpc: '2.0',
      id: 445,
      method: 'session/new',
      params: {
        startupConfig: { modelServiceId: 'm' },
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    const frame = (await reader.next()) as {
      error: { code: number; data: Record<string, unknown> };
    };
    expect(frame.error).toMatchObject({
      code: -32602,
      data: { errorKind: 'startup_config_rejected', httpStatus: 422 },
    });
    expect(bridge.killed).toContain(sessionId);

    await post(connId, {
      jsonrpc: '2.0',
      id: 446,
      method: 'session/new',
      params: { _meta: { 'qwen-code/sessionId': sessionId } },
    });
    const retryFrame = (await reader.next()) as {
      result: { sessionId: string };
    };
    expect(retryFrame.result.sessionId).toBe(sessionId);
    reader.close();
  });

  it('session/new rolls back the persisted recording after a definite startup rejection when the daemon generated the id', async () => {
    // No `_meta['qwen-code/sessionId']`: only the rejection's own
    // `sessionId` can name the recording the spawn persisted before the
    // selection was rejected.
    const spawnedId = '550e8400-e29b-41d4-a716-446655440098';
    vi.spyOn(bridge, 'spawnOrAttach').mockImplementationOnce(async () => {
      await writeStoredSession(spawnedId);
      throw new SessionStartupConfigError(
        'startup_config_rejected',
        'unsupported effort',
        spawnedId,
      );
    });
    const connId = await initialize();
    const stream = await openStream(connId);
    const reader = frameReader(stream);
    await post(connId, {
      jsonrpc: '2.0',
      id: 449,
      method: 'session/new',
      params: { startupConfig: { modelServiceId: 'm' } },
    });
    const frame = (await reader.next()) as {
      error: { code: number; data: Record<string, unknown> };
    };
    expect(frame.error).toMatchObject({
      code: -32602,
      data: { errorKind: 'startup_config_rejected', httpStatus: 422 },
    });
    expect(bridge.killed).toContain(spawnedId);
    await expect(
      new SessionService(TEST_WORKSPACE).findSessionIdIgnoringCase(spawnedId),
    ).resolves.toBeUndefined();
    reader.close();
  });

  it('session/new logs when the definite-rejection recording rollback is refused', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440097';
    // The session reads as live only after the spawn attempt — reporting it
    // earlier would trip the admission's live-conflict before the spawn.
    let spawned = false;
    vi.spyOn(bridge, 'spawnOrAttach').mockImplementationOnce(async () => {
      spawned = true;
      await writeStoredSession(sessionId);
      throw new SessionStartupConfigError(
        'startup_config_rejected',
        'unsupported effort',
        sessionId,
      );
    });
    // The orphan kill is refused (the session stays live), so the rollback
    // removes nothing — the refusal must still leave a diagnostic.
    vi.spyOn(bridge, 'killSession').mockResolvedValue(false);
    const realGetSummary = bridge.getSessionSummary.bind(bridge);
    bridge.getSessionSummary = (id: string) => {
      if (spawned && id === sessionId) {
        return {
          sessionId: id,
          workspaceCwd: TEST_WORKSPACE,
          createdAt: '2026-06-30T00:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: true,
        };
      }
      return realGetSummary(id);
    };
    const connId = await initialize();
    const stream = await openStream(connId);
    const reader = frameReader(stream);
    await post(connId, {
      jsonrpc: '2.0',
      id: 450,
      method: 'session/new',
      params: {
        startupConfig: { modelServiceId: 'm' },
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    const frame = (await reader.next()) as {
      error: { code: number; data: Record<string, unknown> };
    };
    expect(frame.error).toMatchObject({
      code: -32602,
      data: { errorKind: 'startup_config_rejected', httpStatus: 422 },
    });
    expect(stdioMocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'startup rejection recording rollback was inconclusive; the session id may stay occupied',
      ),
    );

    // The rollback was refused, so the id stays occupied: a retry of the
    // same id conflicts with the still-live session instead of attaching.
    await post(connId, {
      jsonrpc: '2.0',
      id: 451,
      method: 'session/new',
      params: { _meta: { 'qwen-code/sessionId': sessionId } },
    });
    const retryFrame = (await reader.next()) as {
      error: { code: number; data: Record<string, unknown> };
    };
    expect(retryFrame.error).toMatchObject({
      code: -32602,
      data: {
        httpStatus: 409,
        errorKind: 'session_id_conflict',
        conflict: 'live',
      },
    });
    reader.close();
  });

  it('session/new keeps the persisted recording when a startup failure outcome is uncertain', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440006';
    vi.spyOn(bridge, 'spawnOrAttach').mockImplementationOnce(async () => {
      await writeStoredSession(sessionId);
      throw new Error('transport closed');
    });
    const connId = await initialize();
    const stream = await openStream(connId);
    const reader = frameReader(stream);
    await post(connId, {
      jsonrpc: '2.0',
      id: 447,
      method: 'session/new',
      params: {
        startupConfig: { modelServiceId: 'm' },
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    const frame = (await reader.next()) as {
      error: { code: number; data: Record<string, unknown> };
    };
    expect(frame.error.code).toBe(-32603);
    expect(frame.error.data).not.toMatchObject({
      errorKind: 'startup_config_rejected',
    });
    expect(bridge.killed).not.toContain(sessionId);

    // The recording survives, so a corrected retry of the same id still
    // answers the persisted-admission conflict instead of attaching.
    await post(connId, {
      jsonrpc: '2.0',
      id: 448,
      method: 'session/new',
      params: { _meta: { 'qwen-code/sessionId': sessionId } },
    });
    const retryFrame = (await reader.next()) as {
      error: { code: number; data: Record<string, unknown> };
    };
    expect(retryFrame.error).toMatchObject({
      code: -32602,
      data: {
        httpStatus: 409,
        errorKind: 'session_id_conflict',
        conflict: 'persisted',
      },
    });
    reader.close();
  });

  it('session/new always uses thread scope (ACP standard compliance)', async () => {
    // ACP standard: session/new MUST create a new isolated session.
    // sessionScope param is ignored; bridge always gets 'thread'.
    const connId = await initialize();
    await post(connId, {
      jsonrpc: '2.0',
      id: 43,
      method: 'session/new',
      params: { sessionScope: 'single' }, // ignored
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(bridge.lastSpawnScope).toBe('thread');

    // Even 'bogus' is ignored (not rejected) — param is simply not read
    const c2 = await initialize();
    await post(c2, {
      jsonrpc: '2.0',
      id: 44,
      method: 'session/new',
      params: { sessionScope: 'bogus' },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(bridge.lastSpawnScope).toBe('thread');
  });

  it('session/new validates, normalizes, and forwards caller-supplied sessionId meta', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 440,
      method: 'session/new',
      params: {
        _meta: {
          'qwen-code/sessionId': '550E8400-E29B-41D4-A716-446655440000',
        },
      },
    });

    const [frame] = (await got) as Array<{
      result: { sessionId: string };
    }>;
    expect(bridge.lastRequestedSessionId).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    );
    expect(frame.result.sessionId).toBe('550e8400-e29b-41d4-a716-446655440000');
  });

  it('pins fallback sessionId persistence admission to the mount runtime base', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440004';
    await writeStoredSession(sessionId);
    const laterRuntimeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-acp-later-runtime-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = laterRuntimeDir;

    try {
      const connId = await initialize();
      const connStream = await openStream(connId);
      const got = takeFrames(connStream, 1);
      await post(connId, {
        jsonrpc: '2.0',
        id: 443,
        method: 'session/new',
        params: {
          _meta: { 'qwen-code/sessionId': sessionId },
        },
      });

      const [frame] = (await got) as Array<{
        error: { code: number; data: Record<string, unknown> };
      }>;
      expect(frame.error).toMatchObject({
        code: -32602,
        data: {
          httpStatus: 409,
          errorKind: 'session_id_conflict',
          conflict: 'persisted',
        },
      });
      expect(bridge.lastRequestedSessionId).toBeUndefined();
    } finally {
      process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
      await fs.rm(laterRuntimeDir, { recursive: true, force: true });
    }
  });

  it('session/new rejects invalid sessionId meta without spawning', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 441,
      method: 'session/new',
      params: { _meta: { 'qwen-code/sessionId': '../../escape' } },
    });

    const [frame] = (await got) as Array<{
      error: { code: number; data: Record<string, unknown> };
    }>;
    expect(frame.error).toMatchObject({
      code: -32602,
      data: { httpStatus: 400, errorKind: 'invalid_session_id' },
    });
    expect(bridge.lastRequestedSessionId).toBeUndefined();
  });

  it('session/new removes a mismatched orphan and reports a protocol error', async () => {
    bridge.honorRequestedSessionId = false;
    bridge.spawnSessionId = '550e8400-e29b-41d4-a716-446655440999';
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 442,
      method: 'session/new',
      params: {
        _meta: {
          'qwen-code/sessionId': '550e8400-e29b-41d4-a716-446655440000',
        },
      },
    });

    const [frame] = (await got) as Array<{
      error: { code: number; data: Record<string, unknown> };
    }>;
    expect(frame.error).toMatchObject({
      code: -32603,
      data: { httpStatus: 500, errorKind: 'session_id_not_honored' },
    });
    expect(bridge.killed).toContain('550e8400-e29b-41d4-a716-446655440999');
  });

  it('session/new rolls back a mismatched attach without killing it', async () => {
    bridge.honorRequestedSessionId = false;
    bridge.spawnSessionId = 'existing-session';
    bridge.spawnAttached = true;
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await post(connId, {
      jsonrpc: '2.0',
      id: 444,
      method: 'session/new',
      params: {
        _meta: {
          'qwen-code/sessionId': '550e8400-e29b-41d4-a716-446655440000',
        },
      },
    });

    const [frame] = (await got) as Array<{
      error: { code: number; data: Record<string, unknown> };
    }>;
    expect(frame.error).toMatchObject({
      code: -32603,
      data: { httpStatus: 500, errorKind: 'session_id_not_honored' },
    });
    expect(bridge.detached).toContainEqual({
      sessionId: 'existing-session',
      clientId: 'client-1',
    });
    expect(bridge.killed).not.toContain('existing-session');
  });

  it('session/prompt with empty prompt → INVALID_PARAMS', async () => {
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeFrames(sessStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 45,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [] },
    });
    const [frame] = (await got) as Array<{ error: { code: number } }>;
    expect(frame.error.code).toBe(-32602);
  });

  it('session/prompt queue cap error includes stable JSON-RPC data', async () => {
    bridge.promptBehavior = () => {
      throw new PromptQueueFullError(5, 5, 'sess-1');
    };
    const connId = await initialize();
    await newSession(connId);
    const sessStream = await openStream(connId, 'sess-1');
    const got = takeFrames(sessStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 46,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
    });

    const [frame] = (await got) as Array<{
      error: { code: number; data: Record<string, unknown> };
    }>;
    expect(frame.error.code).toBe(-32603);
    expect(frame.error.data).toMatchObject({
      errorKind: 'prompt_queue_full',
      sessionId: 'sess-1',
      limit: 5,
      pendingCount: 5,
    });
  });

  it('session/close runs local cleanup even if the bridge close throws', async () => {
    bridge.closeShouldThrow = true;
    bridge.getSessionSummary = () => {
      throw new Error('session already gone');
    };
    const connId = await initialize();
    await newSession(connId); // creates + owns sess-1
    await new Promise((r) => setTimeout(r, 30));
    await post(connId, {
      jsonrpc: '2.0',
      id: 46,
      method: 'session/close',
      params: { sessionId: 'sess-1' },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(bridge.closedSessions).toContain('sess-1'); // bridge was called (then threw)
    // Local teardown ran in `finally` despite the throw → session unowned now.
    const after = await openStream(connId, 'sess-1');
    expect(after.status).toBe(403);
  });

  it('session/close can be retried when the bridge reports a live refusal', async () => {
    bridge.closeError = new Error('close drain refused');
    const connId = await initialize();
    await newSession(connId);

    await post(connId, {
      jsonrpc: '2.0',
      id: 146,
      method: 'session/close',
      params: { sessionId: 'sess-1' },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const stillOwned = await openStream(connId, 'sess-1');
    expect(stillOwned.status).toBe(200);

    bridge.closeError = undefined;
    await post(connId, {
      jsonrpc: '2.0',
      id: 147,
      method: 'session/close',
      params: { sessionId: 'sess-1' },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bridge.closedSessions).toEqual(['sess-1', 'sess-1']);
    const closed = await openStream(connId, 'sess-1');
    expect(closed.status).toBe(403);
    await stillOwned.body?.cancel().catch(() => {});
  });

  it('connection cap → 503 on initialize', async () => {
    const app2 = express();
    app2.use(express.json());
    const archiveCoordinator = new SessionArchiveCoordinator();
    mountAcpHttp(app2, bridge as unknown as HttpAcpBridge, {
      boundWorkspace: TEST_WORKSPACE,
      workspace: fakeWorkspace,
      enabled: true,
      maxConnections: 1,
      workspaceRememberLane: new WorkspaceRememberTaskLane(
        bridge as unknown as HttpAcpBridge,
      ),
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge as unknown as HttpAcpBridge],
        getPersistenceTargets: () => [
          {
            workspaceCwd: TEST_WORKSPACE,
            runtimeBaseDir: Storage.getRuntimeBaseDir(),
          },
        ],
      }),
    });
    const srv = app2.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/acp`;
    const init = (n: number) =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: n, method: 'initialize' }),
      });
    const r1 = await init(1);
    expect(r1.status).toBe(200);
    const r2 = await init(2);
    expect(r2.status).toBe(503);
    expect(r2.headers.get('retry-after')).toBe('5');
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });

  it('session/cancel aborts the in-flight prompt and calls the bridge', async () => {
    let promptSignal: AbortSignal | undefined;
    bridge.promptBehavior = async (_s, _q, signal) => {
      promptSignal = signal;
      await new Promise((r) => setTimeout(r, 300));
      return { stopReason: 'cancelled' };
    };
    const connId = await initialize();
    await newSession(connId);
    const sess = await openStream(connId, 'sess-1');
    await new Promise((r) => setTimeout(r, 40));
    await post(connId, {
      jsonrpc: '2.0',
      id: 50,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
    });
    await new Promise((r) => setTimeout(r, 40));
    await post(connId, {
      jsonrpc: '2.0',
      id: 51,
      method: 'session/cancel',
      params: { sessionId: 'sess-1' },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(promptSignal?.aborted).toBe(true);
    expect(bridge.cancelled).toContain('sess-1');
    await sess.body?.cancel();
  });

  it('session/new rejects bad cwd (non-string + relative) → INVALID_PARAMS', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 2);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 60,
      method: 'session/new',
      params: { cwd: 123 },
    });
    await post(connId, {
      jsonrpc: '2.0',
      id: 61,
      method: 'session/new',
      params: { cwd: 'rel/path' },
    });
    const frames = (await got) as Array<{
      id: number;
      error?: { code: number };
    }>;
    for (const f of frames) expect(f.error?.code).toBe(-32602);
  });

  it('session/new orphan: DELETE before spawn resolves removes the persisted session', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440126';
    bridge.spawnSessionId = sessionId;
    await writeStoredSession(sessionId);
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    let release: () => void = () => {};
    bridge.gate = new Promise<void>((r) => (release = r));
    const connId = await initialize();
    await post(connId, {
      jsonrpc: '2.0',
      id: 70,
      method: 'session/new',
      params: {},
    });
    await new Promise((r) => setTimeout(r, 30)); // spawnOrAttach now awaiting the gate
    await fetch(`${base}/acp`, {
      method: 'DELETE',
      headers: { 'acp-connection-id': connId },
    });
    release(); // spawn resolves AFTER destroy
    await vi.waitFor(() => {
      expect(bridge.killed).toContain(sessionId);
      expect(removeSession).toHaveBeenCalledWith(
        sessionId,
        expect.objectContaining({
          assertStorageUnchanged: expect.any(Function),
        }),
      );
    });
    removeSession.mockRestore();
  });

  it('session/load orphan (attached:false) → killSession, not detach', async () => {
    let release: () => void = () => {};
    bridge.gate = new Promise<void>((r) => (release = r));
    bridge.loadAttached = false; // restore SPAWNED from disk → must be killed
    const connId = await initialize();
    await post(connId, {
      jsonrpc: '2.0',
      id: 80,
      method: 'session/load',
      params: { sessionId: 'sess-1' },
    });
    await new Promise((r) => setTimeout(r, 30));
    await fetch(`${base}/acp`, {
      method: 'DELETE',
      headers: { 'acp-connection-id': connId },
    });
    release();
    await vi.waitFor(() => {
      expect(bridge.killed).toContain('sess-1');
    });
    expect(bridge.detached.some((d) => d.sessionId === 'sess-1')).toBe(false);
  });

  it('_qwen/* introspection methods reach the bridge (conn-routed)', async () => {
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 3);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 200,
      method: '_qwen/session/context',
      params: { sessionId: 'sess-1' },
    });
    await post(connId, {
      jsonrpc: '2.0',
      id: 201,
      method: '_qwen/session/heartbeat',
      params: { sessionId: 'sess-1' },
    });
    await post(connId, {
      jsonrpc: '2.0',
      id: 202,
      method: '_qwen/workspace/skills',
    });
    const ids = ((await got) as Array<{ id?: number }>).map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining([200, 201, 202]));
  });

  it('_qwen/workspace/set_tool_enabled + restart_mcp_server validate name', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 3);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 210,
      method: '_qwen/workspace/set_tool_enabled',
      params: { toolName: '', enabled: true },
    });
    await post(connId, {
      jsonrpc: '2.0',
      id: 211,
      method: '_qwen/workspace/restart_mcp_server',
      params: { serverName: '' },
    });
    await post(connId, {
      jsonrpc: '2.0',
      id: 212,
      method: '_qwen/workspace/set_tool_enabled',
      params: { toolName: 'shell', enabled: false },
    });
    const frames = (await got) as Array<{
      id: number;
      error?: { code: number };
      result?: unknown;
    }>;
    const byId = Object.fromEntries(frames.map((f) => [f.id, f]));
    expect(byId[210].error?.code).toBe(-32602);
    expect(byId[211].error?.code).toBe(-32602);
    expect(byId[212].result).toBeDefined();
  });

  it('dispatches _qwen/workspace/trust', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 213,
      method: '_qwen/workspace/trust',
      params: {},
    });
    const frames = (await got) as Array<{ id: number; result?: unknown }>;
    expect(frames[0]).toMatchObject({
      id: 213,
      result: {
        v: 1,
        workspaceCwd: TEST_WORKSPACE,
        folderTrustEnabled: true,
      },
    });
  });

  it('dispatches _qwen/workspace/trust/request', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 214,
      method: '_qwen/workspace/trust/request',
      params: { desiredState: 'untrusted', reason: 'remote user request' },
    });
    const frames = (await got) as Array<{ id: number; result?: unknown }>;
    expect(frames[0]).toMatchObject({
      id: 214,
      result: {
        accepted: true,
        desiredState: 'untrusted',
        reason: 'remote user request',
        requiresOperatorAction: true,
      },
    });
  });

  it.each([
    {
      params: { desiredState: 'unknown' },
      message: '`desiredState` must be "trusted" or "untrusted"',
    },
    {
      params: {
        desiredState: 'trusted',
        reason: 'x'.repeat(MAX_TRUST_REASON_LENGTH + 1),
      },
      message: `\`reason\` must be a string up to ${MAX_TRUST_REASON_LENGTH} chars`,
    },
  ])(
    'rejects invalid _qwen/workspace/trust/request params: $message',
    async ({ params, message }) => {
      const requestSpy = vi.spyOn(fakeWorkspace, 'requestWorkspaceTrustChange');
      const connId = await initialize();
      const connStream = await openStream(connId);
      const got = takeFrames(connStream, 1);
      await new Promise((r) => setTimeout(r, 50));
      await post(connId, {
        jsonrpc: '2.0',
        id: 215,
        method: '_qwen/workspace/trust/request',
        params,
      });
      const frames = (await got) as Array<{
        id: number;
        error?: { code: number; message: string };
      }>;
      expect(frames[0]).toMatchObject({
        id: 215,
        error: { code: -32602, message },
      });
      expect(requestSpy).not.toHaveBeenCalled();
      requestSpy.mockRestore();
    },
  );

  it('rejects _qwen/workspace/trust/request when folder trust is disabled', async () => {
    const trustSpy = vi
      .spyOn(fakeWorkspace, 'getWorkspaceTrustStatus')
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: TEST_WORKSPACE,
        folderTrustEnabled: false,
        effective: { state: 'trusted', source: 'disabled' },
        explicitTrustLevel: null,
        requiresDaemonRestartForChanges: true,
      });
    const requestSpy = vi.spyOn(fakeWorkspace, 'requestWorkspaceTrustChange');

    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 215,
      method: '_qwen/workspace/trust/request',
      params: { desiredState: 'trusted' },
    });

    const frames = (await got) as Array<{
      id: number;
      error?: { code: number; message: string };
    }>;
    expect(frames[0]).toMatchObject({
      id: 215,
      error: {
        code: -32600,
        message: 'Folder trust is disabled for this workspace',
      },
    });
    expect(requestSpy).not.toHaveBeenCalled();
    trustSpy.mockRestore();
    requestSpy.mockRestore();
  });

  it('dispatches _qwen/workspace/trust/grant', async () => {
    // The pre-write status must differ from the post-write grant result on
    // the asserted fields, so the reply below can only be satisfied by the
    // grant result — not by the dispatcher echoing the pre-write status.
    const trustSpy = vi
      .spyOn(fakeWorkspace, 'getWorkspaceTrustStatus')
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: TEST_WORKSPACE,
        folderTrustEnabled: true,
        effective: { state: 'untrusted', source: 'file' },
        explicitTrustLevel: null,
        requiresDaemonRestartForChanges: true,
      });
    // A real grant notifies the trust monitor, whose reconcile closes this
    // generation before the reply is built, so the spy closes it too.
    const generationGuard = createWorkspaceGenerationGuard();
    const grant = fakeWorkspace.grantWorkspaceTrust.bind(fakeWorkspace);
    const grantSpy = vi
      .spyOn(fakeWorkspace, 'grantWorkspaceTrust')
      .mockImplementation(async (ctx) => {
        generationGuard.close();
        return grant(ctx);
      });
    await restartServer({ generationGuard });
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 216,
      method: '_qwen/workspace/trust/grant',
      params: {},
    });
    const frames = (await got) as Array<{ id: number; result?: unknown }>;
    expect(frames[0]).toMatchObject({
      id: 216,
      result: {
        v: 1,
        workspaceCwd: TEST_WORKSPACE,
        folderTrustEnabled: true,
        effective: { state: 'trusted', source: 'file' },
      },
    });
    expect(grantSpy).toHaveBeenCalledTimes(1);
    trustSpy.mockRestore();
    grantSpy.mockRestore();
  });

  it('rejects _qwen/workspace/trust/grant when folder trust is disabled', async () => {
    const trustSpy = vi
      .spyOn(fakeWorkspace, 'getWorkspaceTrustStatus')
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: TEST_WORKSPACE,
        folderTrustEnabled: false,
        effective: { state: 'trusted', source: 'disabled' },
        explicitTrustLevel: null,
        requiresDaemonRestartForChanges: true,
      });
    const grantSpy = vi.spyOn(fakeWorkspace, 'grantWorkspaceTrust');

    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 217,
      method: '_qwen/workspace/trust/grant',
      params: {},
    });

    const frames = (await got) as Array<{
      id: number;
      error?: { code: number; message: string };
    }>;
    expect(frames[0]).toMatchObject({
      id: 217,
      error: {
        code: -32600,
        message: 'Folder trust is disabled for this workspace',
      },
    });
    expect(grantSpy).not.toHaveBeenCalled();
    trustSpy.mockRestore();
    grantSpy.mockRestore();
  });

  it('dispatches _qwen/workspace/permissions', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 216,
      method: '_qwen/workspace/permissions',
      params: {},
    });
    const frames = (await got) as Array<{ id: number; result?: unknown }>;
    expect(frames[0]).toMatchObject({
      id: 216,
      result: {
        v: 1,
        isTrusted: true,
        workspace: { path: '/ws/.qwen/settings.json' },
      },
    });
  });

  it('dispatches _qwen/workspace/permissions/set', async () => {
    const setSpy = vi.spyOn(fakeWorkspace, 'setWorkspacePermissionRules');
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 217,
      method: '_qwen/workspace/permissions/set',
      params: {
        scope: 'workspace',
        ruleType: 'deny',
        rules: [' Read(.env) ', 'Read(.env)'],
      },
    });
    const frames = (await got) as Array<{ id: number; result?: unknown }>;
    expect(frames[0]).toMatchObject({
      id: 217,
      result: {
        workspace: { rules: { deny: ['Read(.env)'] } },
        merged: { deny: ['Read(.env)'] },
      },
    });
    expect(setSpy).toHaveBeenCalledWith(expect.any(Object), {
      scope: 'workspace',
      ruleType: 'deny',
      rules: ['Read(.env)'],
    });
    setSpy.mockRestore();
  });

  it.each([
    {
      params: {
        scope: 'project',
        ruleType: 'deny',
        rules: ['Read(.env)'],
      },
      message: '`scope` must be "user" or "workspace"',
    },
    {
      params: {
        scope: 'workspace',
        ruleType: 'block',
        rules: ['Read(.env)'],
      },
      message: '`ruleType` must be "allow", "ask", or "deny"',
    },
  ])(
    'rejects invalid _qwen/workspace/permissions/set params: $message',
    async ({ params, message }) => {
      const setSpy = vi.spyOn(fakeWorkspace, 'setWorkspacePermissionRules');
      const connId = await initialize();
      const connStream = await openStream(connId);
      const got = takeFrames(connStream, 1);
      await new Promise((r) => setTimeout(r, 50));
      await post(connId, {
        jsonrpc: '2.0',
        id: 218,
        method: '_qwen/workspace/permissions/set',
        params,
      });
      const frames = (await got) as Array<{
        id: number;
        error?: { code: number; message: string };
      }>;
      expect(frames[0]).toMatchObject({
        id: 218,
        error: { code: -32602, message },
      });
      expect(setSpy).not.toHaveBeenCalled();
      setSpy.mockRestore();
    },
  );

  it('preserves already-stored malformed permission rules through ACP permissions/set', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-'));
    const workspace = path.join(scratch, 'workspace');
    const home = path.join(scratch, 'home');
    const originalQwenHome = process.env['QWEN_HOME'];
    const setSpy = vi.spyOn(fakeWorkspace, 'setWorkspacePermissionRules');
    try {
      process.env['QWEN_HOME'] = home;
      resetHomeEnvBootstrapForTesting();
      await fs.mkdir(workspace, { recursive: true });
      await writeJson(
        path.join(workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
        { permissions: { allow: ['Bash(git *'] } },
      );
      await restartServer({ boundWorkspace: workspace });
      const connId = await initialize();
      const connStream = await openStream(connId);
      const got = takeFrames(connStream, 1);
      await new Promise((r) => setTimeout(r, 50));
      await post(connId, {
        jsonrpc: '2.0',
        id: 218,
        method: '_qwen/workspace/permissions/set',
        params: {
          scope: 'workspace',
          ruleType: 'allow',
          rules: ['Bash(git *', 'Bash(git status)'],
        },
      });
      const frames = (await got) as Array<{ id: number; result?: unknown }>;
      expect(frames[0]).toMatchObject({ id: 218, result: { v: 1 } });
      expect(setSpy).toHaveBeenCalledWith(expect.any(Object), {
        scope: 'workspace',
        ruleType: 'allow',
        rules: ['Bash(git *', 'Bash(git status)'],
      });
    } finally {
      if (originalQwenHome === undefined) {
        delete process.env['QWEN_HOME'];
      } else {
        process.env['QWEN_HOME'] = originalQwenHome;
      }
      resetHomeEnvBootstrapForTesting();
      setSpy.mockRestore();
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });

  it('maps _qwen/workspace/permissions/set missing live session to INVALID_PARAMS', async () => {
    const setSpy = vi
      .spyOn(fakeWorkspace, 'setWorkspacePermissionRules')
      .mockRejectedValueOnce(
        new WorkspacePermissionRulesSessionRequiredError(),
      );
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 218,
      method: '_qwen/workspace/permissions/set',
      params: {
        scope: 'workspace',
        ruleType: 'deny',
        rules: ['Read(.env)'],
      },
    });
    const frames = (await got) as Array<{
      id: number;
      error?: { code: number; data?: { errorKind?: string } };
    }>;
    expect(frames[0]).toMatchObject({
      id: 218,
      error: {
        code: -32602,
        data: { errorKind: 'permission_session_required' },
      },
    });
    setSpy.mockRestore();
  });

  it('dispatches _qwen/workspace/voice', async () => {
    const getSpy = vi.spyOn(fakeWorkspace, 'getWorkspaceVoiceStatus');
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 2);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 219,
      method: '_qwen/workspace/voice',
      params: { includeModels: false },
    });
    await post(connId, {
      jsonrpc: '2.0',
      id: 220,
      method: '_qwen/workspace/voice',
      params: { includeModels: 'no' },
    });
    const frames = (await got) as Array<{
      id: number;
      result?: unknown;
      error?: { code: number; message: string };
    }>;
    expect(frames[0]).toMatchObject({
      id: 219,
      result: {
        v: 1,
        workspaceCwd: TEST_WORKSPACE,
        enabled: false,
      },
    });
    expect(getSpy).toHaveBeenCalledWith(expect.anything(), {
      includeModels: false,
    });
    expect(frames[1]).toMatchObject({
      id: 220,
      error: { code: -32602 },
    });
    getSpy.mockRestore();
  });

  it('dispatches _qwen/workspace/voice/set', async () => {
    const setSpy = vi.spyOn(fakeWorkspace, 'setWorkspaceVoiceSettings');
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 219,
      method: '_qwen/workspace/voice/set',
      params: {
        enabled: true,
        mode: 'tap',
        language: ' english ',
        voiceModel: ' qwen3-asr-flash ',
      },
    });
    const frames = (await got) as Array<{ id: number; result?: unknown }>;
    expect(frames[0]).toMatchObject({
      id: 219,
      result: {
        enabled: true,
        mode: 'tap',
        language: 'english',
        voiceModel: 'qwen3-asr-flash',
      },
    });
    expect(setSpy).toHaveBeenCalledWith(expect.any(Object), {
      enabled: true,
      mode: 'tap',
      language: 'english',
      voiceModel: 'qwen3-asr-flash',
    });
    setSpy.mockRestore();
  });

  it('maps _qwen/workspace/voice/set validation errors to invalid params', async () => {
    const setSpy = vi
      .spyOn(fakeWorkspace, 'setWorkspaceVoiceSettings')
      .mockRejectedValueOnce(
        new WorkspaceVoiceError(
          400,
          'unknown_voice_model',
          'Voice model is not configured.',
        ),
      );
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 220,
      method: '_qwen/workspace/voice/set',
      params: { voiceModel: 'missing' },
    });
    const frames = (await got) as Array<{
      id: number;
      error?: { code: number; data?: { errorKind?: string } };
    }>;
    expect(frames[0]).toMatchObject({
      id: 220,
      error: {
        code: -32602,
        data: { errorKind: 'unknown_voice_model' },
      },
    });
    setSpy.mockRestore();
  });

  it('maps _qwen/workspace/voice/set partial persist errors to structured internal errors', async () => {
    const setSpy = vi
      .spyOn(fakeWorkspace, 'setWorkspaceVoiceSettings')
      .mockRejectedValueOnce(
        new WorkspaceSettingsPartialPersistError(
          'batch failed',
          [
            {
              scope: SettingScope.Workspace,
              key: 'voiceModel',
              value: 'qwen3-asr-flash',
            },
          ],
          new Error('disk full'),
        ),
      );
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 223,
      method: '_qwen/workspace/voice/set',
      params: { voiceModel: 'qwen3-asr-flash' },
    });
    const frames = (await got) as Array<{
      id: number;
      error?: {
        code: number;
        message?: string;
        data?: { errorKind?: string; committedKeys?: string[] };
      };
    }>;
    expect(frames[0]).toMatchObject({
      id: 223,
      error: {
        code: -32603,
        message: 'batch failed',
        data: {
          errorKind: 'partial_persist_error',
          committedKeys: ['voiceModel'],
        },
      },
    });
    setSpy.mockRestore();
  });

  it('rejects overlong _qwen/workspace/voice/set voiceModel values', async () => {
    const setSpy = vi.spyOn(fakeWorkspace, 'setWorkspaceVoiceSettings');
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 222,
      method: '_qwen/workspace/voice/set',
      params: { voiceModel: 'x'.repeat(MAX_VOICE_MODEL_LENGTH + 1) },
    });
    const frames = (await got) as Array<{
      id: number;
      error?: { code: number; message?: string };
    }>;
    expect(frames[0]).toMatchObject({
      id: 222,
      error: {
        code: -32602,
        message: `\`voiceModel\` exceeds the ${MAX_VOICE_MODEL_LENGTH}-character limit`,
      },
    });
    expect(setSpy).not.toHaveBeenCalled();
    setSpy.mockRestore();
  });

  it('rejects _qwen/workspace/voice/set with no recognized update fields', async () => {
    const setSpy = vi.spyOn(fakeWorkspace, 'setWorkspaceVoiceSettings');
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 221,
      method: '_qwen/workspace/voice/set',
      params: { enabled_: true },
    });
    const frames = (await got) as Array<{
      id: number;
      error?: { code: number; message?: string };
    }>;
    expect(frames[0]).toMatchObject({
      id: 221,
      error: {
        code: -32602,
        message:
          'At least one of `enabled`, `mode`, `language`, or `voiceModel` must be provided',
      },
    });
    expect(setSpy).not.toHaveBeenCalled();
    setSpy.mockRestore();
  });

  it('dispatches _qwen/workspace/setup-github', async () => {
    await restartServer({
      fsFactory: makeFileFsFactory({}),
      daemonEnv: { HTTPS_PROXY: 'http://runtime-proxy.example:8080' },
    });
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 221,
      method: '_qwen/workspace/setup-github',
      params: { consent: true },
    });
    const frames = (await got) as Array<{ id: number; result?: unknown }>;

    expect(frames[0]).toMatchObject({
      id: 221,
      result: {
        kind: 'github_setup',
        workspaceCwd: TEST_WORKSPACE,
        releaseTag: 'v1.2.3',
      },
    });
    expect(setupGithubMocks.setupGithub).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: TEST_WORKSPACE,
        workspaceRoot: TEST_WORKSPACE,
        proxy: 'http://runtime-proxy.example:8080',
        abortSignal: expect.any(AbortSignal),
        fileOps: expect.any(Object),
      }),
    );
    expect(bridge.workspaceEvents).toContainEqual(
      expect.objectContaining({
        type: 'github_setup_completed',
        data: expect.objectContaining({ releaseTag: 'v1.2.3' }),
      }),
    );
  });

  it('rejects _qwen/workspace/setup-github without consent', async () => {
    await restartServer({ fsFactory: makeFileFsFactory({}) });
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 222,
      method: '_qwen/workspace/setup-github',
      params: { consent: false },
    });
    const frames = (await got) as Array<{
      id: number;
      error?: { code: number; data?: { errorKind?: string } };
    }>;

    expect(frames[0]).toMatchObject({
      id: 222,
      error: {
        code: -32602,
        data: { errorKind: 'github_setup_consent_required' },
      },
    });
    expect(setupGithubMocks.setupGithub).not.toHaveBeenCalled();
  });

  it('maps _qwen/workspace/setup-github without fsFactory to an internal error', async () => {
    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 222,
      method: '_qwen/workspace/setup-github',
      params: { consent: true },
    });
    const frames = (await got) as Array<{
      id: number;
      error?: { code: number; data?: { errorKind?: string } };
    }>;

    expect(frames[0]).toMatchObject({
      id: 222,
      error: { code: -32603, data: { errorKind: 'internal_error' } },
    });
    expect(setupGithubMocks.setupGithub).not.toHaveBeenCalled();
  });

  it('includes partial setup-github results in ACP errors', async () => {
    await restartServer({ fsFactory: makeFileFsFactory({}) });
    const partial: SetupGithubResult = {
      kind: 'github_setup',
      workspaceCwd: TEST_WORKSPACE,
      gitRepoRoot: TEST_WORKSPACE,
      releaseTag: 'v1.2.3',
      readmeUrl: 'https://github.com/QwenLM/qwen-code-action',
      workflows: [
        {
          sourcePath: 'qwen-invoke.yml',
          path: '.github/workflows/qwen-invoke.yml',
          status: 'failed',
          error: `ENOSPC: open ${path.join(TEST_WORKSPACE, '.github', 'workflows', 'qwen-invoke.yml')}`,
        },
      ],
      gitignore: { path: '.gitignore', status: 'created' },
      warnings: [],
      partial: true,
    };
    setupGithubMocks.setupGithub.mockRejectedValueOnce(
      new SetupGithubError(
        'github_workflow_write_failed',
        'Unable to write .github/workflows/qwen-invoke.yml.',
        500,
        partial,
      ),
    );

    const connId = await initialize();
    const connStream = await openStream(connId);
    const got = takeFrames(connStream, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 222,
      method: '_qwen/workspace/setup-github',
      params: { consent: true },
    });
    const frames = (await got) as Array<{
      id: number;
      error?: { code: number; data?: unknown };
    }>;
    const sanitizedPartial = {
      ...partial,
      workflows: [
        {
          ...partial.workflows[0],
          error: `ENOSPC: open <workspace>${path.sep}.github${path.sep}workflows${path.sep}qwen-invoke.yml`,
        },
      ],
    };

    expect(frames[0]).toMatchObject({
      id: 222,
      error: {
        code: -32603,
        data: {
          errorKind: 'github_workflow_write_failed',
          partial: true,
          result: sanitizedPartial,
        },
      },
    });
  });

  it('translateEvent: stream_error + client_evicted → _qwen/notify with kind', async () => {
    const connId = await initialize();
    await newSession(connId);
    const sess = await openStream(connId, 'sess-1');
    const got = takeFrames(sess, 2);
    await new Promise((r) => setTimeout(r, 50));
    const q = bridge.queues.get('sess-1');
    q?.push({ type: 'stream_error', data: { error: 'boom' } });
    q?.push({ type: 'client_evicted', data: { reason: 'slow' } });
    const frames = (await got) as Array<{
      method: string;
      params: { kind: string };
    }>;
    expect(frames.every((f) => f.method === '_qwen/notify')).toBe(true);
    const kinds = frames.map((f) => f.params.kind);
    expect(kinds).toEqual(
      expect.arrayContaining(['stream_error', 'client_evicted']),
    );
    // (takeFrames already locked + aborted `sess`; afterEach force-closes.)
  });

  it('filters config_option_update through the same routable option allowlist', async () => {
    const connId = await initialize();
    await newSession(connId);
    const stream = await openStream(connId, 'sess-1');
    const got = takeFrames(stream, 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const workflow = {
      id: 'workflow_mode',
      currentValue: 'on',
      _meta: { 'qwen.workflowMode': { available: true, effective: true } },
    };
    bridge.queues.get('sess-1')?.push({
      type: 'session_update',
      data: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            { id: 'model' },
            { id: 'mode' },
            workflow,
            { id: 'reasoning_effort' },
          ],
        },
      },
    });
    const [frame] = await got;
    expect(frame).toMatchObject({
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [{ id: 'model' }, { id: 'mode' }, workflow],
        },
      },
    });
  });

  it('keeps availableSkillDetails verbatim on pumped session_update frames (#9234)', async () => {
    // Mirror of the SSE redaction tests: the SDK/browser surface strips
    // `_meta.availableSkillDetails`, while the /acp surface passes it through
    // verbatim (compact metadata from current CLIs, or legacy body-bearing
    // details from older/third-party ACP agents).
    const connId = await initialize();
    await newSession(connId);
    const sess = await openStream(connId, 'sess-1');
    const got = takeFrames(sess, 1);
    await new Promise((r) => setTimeout(r, 50));
    const skillDetails = [
      { name: 'bugfix', body: 'skill body', filePath: '/skills/bugfix' },
    ];
    bridge.queues.get('sess-1')?.push({
      type: 'session_update',
      data: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'help', description: 'Help' },
            { name: 'workflows', description: 'Manage workflows' },
          ],
          _meta: {
            availableSkills: ['bugfix'],
            availableSkillDetails: skillDetails,
          },
        },
      },
    });
    const frames = (await got) as Array<{
      method: string;
      params: {
        sessionId: string;
        update: { _meta?: { availableSkillDetails?: unknown } };
      };
    }>;
    expect(frames[0]).toMatchObject({
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'help', description: 'Help' },
            { name: 'workflows', description: 'Manage workflows' },
          ],
          _meta: {
            availableSkills: ['bugfix'],
            availableSkillDetails: skillDetails,
          },
        },
      },
    });
  });

  it('session/load while a session/close is in-flight → rejected (TOCTOU guard)', async () => {
    let releaseClose: () => void = () => {};
    bridge.closeGate = new Promise<void>((r) => (releaseClose = r));
    const connId = await initialize();
    await newSession(connId);
    const connStream = await openStream(connId);
    const reader = frameReader(connStream);
    await new Promise((r) => setTimeout(r, 50));
    // close is now in flight (awaiting closeGate) → sess-1 is "closing".
    void post(connId, {
      jsonrpc: '2.0',
      id: 300,
      method: 'session/close',
      params: { sessionId: 'sess-1' },
    });
    await new Promise((r) => setTimeout(r, 30));
    await post(connId, {
      jsonrpc: '2.0',
      id: 301,
      method: 'session/load',
      params: { sessionId: 'sess-1' },
    });
    // The load reject is the only frame this stream is owed — the
    // session/new reply rode the delivery stream newSession opened, and a
    // replayed duplicate of it may or may not precede the reject. Read
    // until the reject lands instead of counting frames.
    let loadReply:
      | { id: number; error?: { code: number; message: string } }
      | undefined;
    for (;;) {
      const frame = (await reader.next()) as {
        id: number;
        error?: { code: number; message: string };
      };
      if (frame.id === 301) {
        loadReply = frame;
        break;
      }
    }
    // Transient server-side race → INTERNAL_ERROR (-32603), not INVALID_PARAMS.
    expect(loadReply?.error?.code).toBe(-32603); // "being closed; retry"
    expect(loadReply?.error?.message).toContain('being closed');
    releaseClose();
  });

  it('session/close while load is in-flight → close rejected by archive gate', async () => {
    // The archive coordinator now covers the whole load/restore await, so a
    // same-id close that starts during load is rejected before it can mark the
    // session closing or tear down the just-restored binding.
    let releaseLoad: () => void = () => {};
    const connId = await initialize();
    await newSession(connId); // own sess-1 so session/close passes requireOwned
    // Arm the gates only AFTER ownership is established — otherwise newSession's
    // own spawnOrAttach would block on bridge.gate and never grant ownership.
    bridge.gate = new Promise<void>((r) => (releaseLoad = r));
    const connStream = await openStream(connId);
    const reader = frameReader(connStream);
    const frameTimeoutMs = process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
      ? 60_000
      : 2_000;
    let loadReply: { id: number; result?: { replayed?: boolean } } | undefined;
    try {
      // Load goes in-flight (awaits bridge.gate); pre-await closingSessions empty.
      void post(connId, {
        jsonrpc: '2.0',
        id: 340,
        method: 'session/load',
        params: { sessionId: 'sess-1' },
      });
      await waitUntil(
        () =>
          bridge.loadRequests.some((request) => request.sessionId === 'sess-1'),
        frameTimeoutMs,
      );
      // Close starts DURING the load and is rejected by the archive gate.
      void post(connId, {
        jsonrpc: '2.0',
        id: 341,
        method: 'session/close',
        params: { sessionId: 'sess-1' },
      });
      const closeReply = (await reader.next(frameTimeoutMs)) as {
        id: number;
        error?: {
          code: number;
          message: string;
          data?: { errorKind?: string };
        };
      };
      expect(closeReply).toMatchObject({
        id: 341,
        error: { code: -32603, data: { errorKind: 'session_archiving' } },
      });
      releaseLoad();
      loadReply = (await reader.next(frameTimeoutMs)) as typeof loadReply;
    } finally {
      releaseLoad();
      reader.close();
    }
    expect(loadReply).toMatchObject({ id: 340, result: { replayed: true } });
    expect(bridge.detached.some((d) => d.sessionId === 'sess-1')).toBe(false);
    expect(bridge.killed).not.toContain('sess-1');

    const retryCloseStream = await openStream(connId);
    const retryCloseReader = frameReader(retryCloseStream);
    await post(connId, {
      jsonrpc: '2.0',
      id: 342,
      method: 'session/close',
      params: { sessionId: 'sess-1' },
    });
    expect(await retryCloseReader.next()).toMatchObject({
      id: 342,
      result: {},
    });
    retryCloseReader.close();
    expect(bridge.closedSessions).toEqual(['sess-1']);
  });

  it('double-failure permission vote → pending retained + retried on teardown', async () => {
    // Core R14 invariant: when BOTH the vote and the immediate cancel throw a
    // non-"not found" error, resolveClientResponse must RETAIN the pending
    // entry so connection teardown's abandonPendingForSession can retry the
    // cancel (otherwise the bridge mediator is stuck forever). Retention is
    // observable as a SECOND cancel attempt during teardown.
    const calls: unknown[] = [];
    const contexts: unknown[] = [];
    bridge.respondToSessionPermission = ((
      _s: string,
      _r: string,
      resp: unknown,
      context: unknown,
    ) => {
      calls.push(resp);
      contexts.push(context);
      throw new Error('mediator unavailable'); // vote AND every cancel fail
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-d',
          sessionId: 'sess-1',
          toolCall: {},
          options: [{ optionId: 'allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 100));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const sess = await openStream(connId, 'sess-1');
    const reader = frameReader(sess);
    try {
      await new Promise((r) => setTimeout(r, 50));
      await post(connId, {
        jsonrpc: '2.0',
        id: 350,
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'x' }] },
      });
      const reqFrame = (await reader.next()) as { id: string };
      // Vote → respondToSessionPermission throws → immediate cancel ALSO throws.
      await post(connId, {
        jsonrpc: '2.0',
        id: reqFrame.id,
        result: { outcome: { outcome: 'selected', optionId: 'allow' } },
      });
      await waitUntil(
        () =>
          calls.filter((c) => JSON.stringify(c).includes('cancelled')).length >=
          1,
      );
      // Teardown retries the cancel. This only happens if the entry was
      // retained after the immediate cancel failed.
      await fetch(`${base}/acp`, {
        method: 'DELETE',
        headers: { 'acp-connection-id': connId },
      });
      await waitUntil(() => {
        const cancels = calls.filter((c) =>
          JSON.stringify(c).includes('cancelled'),
        );
        return cancels.length >= 2 && calls.length >= 3;
      });
      const cancels = calls.filter((c) =>
        JSON.stringify(c).includes('cancelled'),
      );
      // 1 vote + ≥2 cancels (immediate fail + teardown retry). If the entry
      // were dropped unconditionally after the failed immediate cancel, there
      // would be exactly ONE cancel — so ≥2 is the retention invariant.
      expect(cancels.length).toBeGreaterThanOrEqual(2);
      expect(calls.length).toBeGreaterThanOrEqual(3);
      expect(contexts[0]).not.toHaveProperty('abandonedPermission');
      for (const context of contexts.slice(1)) {
        expect(context).toMatchObject({ abandonedPermission: true });
      }
    } finally {
      reader.close();
    }
  });

  it('client error response to a permission request → cancellation', async () => {
    let resolvedWith: unknown;
    let resolvedContext: unknown;
    bridge.respondToSessionPermission = ((
      _s: string,
      _r: string,
      resp: unknown,
      context: unknown,
    ) => {
      resolvedWith = resp;
      resolvedContext = context;
      return true;
    }) as never;
    bridge.promptBehavior = async (_s, q) => {
      q.push({
        type: 'permission_request',
        data: {
          requestId: 'perm-e',
          sessionId: 'sess-1',
          toolCall: {},
          options: [{ optionId: 'allow' }],
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      return { stopReason: 'end_turn' };
    };
    const connId = await initialize();
    await newSession(connId);
    const sess = await openStream(connId, 'sess-1');
    const got = takeFrames(sess, 1);
    await new Promise((r) => setTimeout(r, 50));
    await post(connId, {
      jsonrpc: '2.0',
      id: 310,
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'x' }] },
    });
    const [reqFrame] = (await got) as Array<{ id: string }>;
    // Client answers with a JSON-RPC ERROR (not result) → treated as cancel.
    await post(connId, {
      jsonrpc: '2.0',
      id: reqFrame.id,
      error: { code: -32000, message: 'user declined' },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(resolvedWith).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(resolvedContext).toMatchObject({ abandonedPermission: true });
  });

  it('DELETE without a connection id → 400', async () => {
    const res = await fetch(`${base}/acp`, { method: 'DELETE' });
    expect(res.status).toBe(400);
  });

  it('DELETE tears the connection down (subsequent POST 404)', async () => {
    const connId = await initialize();
    const del = await fetch(`${base}/acp`, {
      method: 'DELETE',
      headers: { 'acp-connection-id': connId },
    });
    expect(del.status).toBe(202);
    const after = await post(connId, {
      jsonrpc: '2.0',
      id: 12,
      method: 'session/new',
    });
    expect(after.status).toBe(404);
  });

  // ── Wave 1+2: new _qwen/* method tests ──────────────────────────

  describe('protocol compliance', () => {
    it('POST non-JSON Content-Type → 415', async () => {
      const res = await fetch(`${base}/acp`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{}',
      });
      expect(res.status).toBe(415);
    });

    it('POST batch JSON-RPC array → 501', async () => {
      const res = await fetch(`${base}/acp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'foo' }]),
      });
      expect(res.status).toBe(501);
    });

    it('GET without text/event-stream Accept → 406', async () => {
      const connId = await initialize();
      const res = await fetch(`${base}/acp`, {
        headers: {
          accept: 'application/json',
          'acp-connection-id': connId,
        },
      });
      expect(res.status).toBe(406);
    });

    it('POST missing Acp-Connection-Id → 400', async () => {
      const res = await fetch(`${base}/acp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'session/list',
        }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe('session extension methods', () => {
    it('_qwen/session/recap returns recap', async () => {
      const recap = vi.spyOn(bridge, 'generateSessionRecap');
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 50,
        method: '_qwen/session/recap',
        params: { sessionId: 'sess-1', trigger: 'automatic' },
      });
      await post(connId, {
        jsonrpc: '2.0',
        id: 51,
        method: '_qwen/session/recap',
        params: { sessionId: 'sess-1' },
      });
      const frames = await takeFrames(await streamRes, 3);
      expect(recap).toHaveBeenNthCalledWith(
        1,
        'sess-1',
        expect.objectContaining({ trigger: 'automatic' }),
      );
      expect(recap).toHaveBeenNthCalledWith(
        2,
        'sess-1',
        expect.not.objectContaining({ trigger: expect.anything() }),
      );
      expect(frames[1]).toMatchObject({
        result: { sessionId: 'sess-1', recap: 'test recap' },
      });
      expect(frames[2]).toMatchObject({
        result: { sessionId: 'sess-1', recap: 'test recap' },
      });
    });

    it('_qwen/session/btw validates question length', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 51,
        method: '_qwen/session/btw',
        params: { sessionId: 'sess-1', question: '' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/session/btw returns answer', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 52,
        method: '_qwen/session/btw',
        params: { sessionId: 'sess-1', question: 'what?' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: { answer: 're: what?' },
      });
    });

    it('_qwen/session/shell returns stable disabled error by default', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 53,
        method: '_qwen/session/shell',
        params: { sessionId: 'sess-1', command: '' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        error: {
          code: -32602,
          data: { errorKind: 'session_shell_disabled' },
        },
      });
      expect(bridge.shellCalls).toHaveLength(0);
      expect(
        stdioMocks.writeStderrLine.mock.calls.some(([line]) =>
          line.includes('/acp session/shell session='),
        ),
      ).toBe(false);
      expect(
        stdioMocks.writeStderrLine.mock.calls.some(([line]) =>
          line.includes('/acp dispatch error'),
        ),
      ).toBe(false);
    });

    it('_qwen/session/shell rejects unowned session when enabled', async () => {
      await restartServer({ sessionShellCommandEnabled: true });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 54,
        method: '_qwen/session/shell',
        params: { sessionId: 'sess-1', command: 'pwd' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
      expect(bridge.shellCalls).toHaveLength(0);
      expect(
        stdioMocks.writeStderrLine.mock.calls.some(([line]) =>
          line.includes('/acp session/shell session='),
        ),
      ).toBe(false);
    });

    it('_qwen/session/shell requires an owned bridge-stamped clientId when enabled', async () => {
      const nextBridge = new FakeBridge();
      nextBridge.spawnClientId = undefined;
      await restartServer({
        sessionShellCommandEnabled: true,
        nextBridge,
      });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 55,
        method: '_qwen/session/shell',
        params: { sessionId: 'sess-1', command: 'pwd' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        error: {
          code: -32602,
          data: { errorKind: 'client_id_required' },
        },
      });
      expect(bridge.shellCalls).toHaveLength(0);
    });

    it('_qwen/session/shell rejects empty command when enabled', async () => {
      await restartServer({ sessionShellCommandEnabled: true });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 56,
        method: '_qwen/session/shell',
        params: { sessionId: 'sess-1', command: '' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({ error: { code: -32602 } });
      expect(bridge.shellCalls).toHaveLength(0);
    });

    it('_qwen/session/shell returns result', async () => {
      await restartServer({ sessionShellCommandEnabled: true });
      const connId = await initialize();
      const streamRes = openStream(connId);
      const command = 'ls\nFAKE\r\x1b[31m';
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 57,
        method: '_qwen/session/shell',
        params: { sessionId: 'sess-1', command },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: { exitCode: 0, output: `$ ${command}` },
      });
      const shellLog = stdioMocks.writeStderrLine.mock.calls
        .map(([line]) => line)
        .find((line) => line.includes('session/shell'));
      expect(shellLog).toContain('cmd=ls FAKE  [31m');
      expect(shellLog).not.toContain('\n');
      expect(shellLog).not.toContain('\r');
      expect(shellLog).not.toContain('\x1b');
      expect(bridge.shellCalls).toEqual([
        {
          sessionId: 'sess-1',
          command,
          signal: expect.any(AbortSignal),
          context: { clientId: 'client-1', fromLoopback: true },
        },
      ]);
      expect(bridge.shellCalls[0]?.signal?.aborted).toBe(false);
    });

    it('_qwen/session/shell maps bridge shell policy errors to RPC errorKind', async () => {
      await restartServer({ sessionShellCommandEnabled: true });
      bridge.shellError = new SessionShellDisabledError();
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 58,
        method: '_qwen/session/shell',
        params: { sessionId: 'sess-1', command: 'pwd' },
      });
      const disabledFrames = await takeFrames(await streamRes, 2);
      expect(disabledFrames[1]).toMatchObject({
        error: {
          code: -32602,
          data: { errorKind: 'session_shell_disabled' },
        },
      });

      await restartServer({ sessionShellCommandEnabled: true });
      bridge.shellError = new SessionShellClientRequiredError();
      const connId2 = await initialize();
      const streamRes2 = openStream(connId2);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId2, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId2, {
        jsonrpc: '2.0',
        id: 59,
        method: '_qwen/session/shell',
        params: { sessionId: 'sess-1', command: 'pwd' },
      });
      const clientRequiredFrames = await takeFrames(await streamRes2, 2);
      expect(clientRequiredFrames[1]).toMatchObject({
        error: {
          code: -32602,
          data: { errorKind: 'client_id_required' },
        },
      });
    });

    it('_qwen/session/shell preserves InvalidClientIdError invalid params mapping', async () => {
      await restartServer({ sessionShellCommandEnabled: true });
      bridge.shellError = new InvalidClientIdError('sess-1', 'client-2');
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 60,
        method: '_qwen/session/shell',
        params: { sessionId: 'sess-1', command: 'pwd' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/session/shell does not map arbitrary error names as shell policy errors', async () => {
      await restartServer({ sessionShellCommandEnabled: true });
      bridge.shellError = Object.assign(new Error('fake policy'), {
        name: 'SessionShellDisabledError',
      });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 61,
        method: '_qwen/session/shell',
        params: { sessionId: 'sess-1', command: 'pwd' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        error: {
          code: -32603,
          data: { errorKind: 'internal' },
        },
      });
    });

    it('_qwen/session/detach succeeds', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 55,
        method: '_qwen/session/detach',
        params: { sessionId: 'sess-1' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({ result: { ok: true } });
      expect(bridge.detached.length).toBeGreaterThan(0);
    });

    it('_qwen/session/context_usage returns usage', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 56,
        method: '_qwen/session/context_usage',
        params: { sessionId: 'sess-1' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: { sessionId: 'sess-1', used: 100 },
      });
    });

    it('_qwen/session/tasks returns tasks', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 57,
        method: '_qwen/session/tasks',
        params: {
          sessionId: 'sess-1',
          includeWorkflows: true,
          includeMonitorEvents: true,
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: { sessionId: 'sess-1', tasks: [] },
      });
      expect(bridge.lastSessionTasksOptions).toEqual({
        includeWorkflows: true,
        includeMonitorEvents: true,
      });
    });

    it.each<[string, unknown, unknown, boolean, boolean]>([
      ['sess-1', 'bg_1', undefined, true, true],
      ['sess-1', 'bg_1', 32768, true, true],
      ['sess-1', 'bg_1', 0, true, false],
      ['sess-1', 'bg_1', 1.5, true, false],
      ['sess-1', 'bg_1', '8k', true, false],
      ['sess-1', '', undefined, true, false],
      ['sess-1', 123, undefined, true, false],
      ['other-session', 'bg_1', undefined, false, false],
    ])(
      '_qwen/session/task_runtime validates ownership, task id, and tailBytes: %s / %s / %s',
      async (sessionId, taskId, tailBytes, owned, valid) => {
        const read = vi.spyOn(bridge, 'getSessionTaskRuntime');
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 99,
          method: 'session/new',
          params: {},
        });
        await new Promise((r) => setTimeout(r, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 58,
          method: '_qwen/session/task_runtime',
          params: {
            sessionId,
            taskId,
            ...(tailBytes !== undefined ? { tailBytes } : {}),
          },
        });
        const frames = await takeFrames(await streamRes, 2);
        if (valid) {
          expect(frames[1]).toMatchObject({
            result: { sessionId, taskId, runtime: { outputTail: 'ready' } },
          });
          expect(read).toHaveBeenCalledWith(
            sessionId,
            taskId,
            ...(tailBytes !== undefined ? [{ tailBytes }] : []),
          );
        } else {
          expect(frames[1]).toMatchObject({
            error: {
              code: -32602,
              message: expect.stringContaining(
                !owned
                  ? 'not owned'
                  : tailBytes !== undefined
                    ? 'tailBytes'
                    : 'taskId',
              ),
            },
          });
          expect(read).not.toHaveBeenCalled();
        }
        read.mockRestore();
      },
    );

    it('_qwen/session/tasks/cancel forwards the task and trusted client context', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 58,
        method: '_qwen/session/tasks/cancel',
        params: {
          sessionId: 'sess-1',
          taskId: 'workflow-1',
          kind: 'workflow',
          clientId: 'forged-client',
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({ result: { cancelled: true } });
      expect(bridge.lastCancelledTask).toEqual({
        sessionId: 'sess-1',
        taskId: 'workflow-1',
        kind: 'workflow',
        context: { clientId: 'client-1', fromLoopback: true },
      });
    });

    it('_qwen/session/tasks/cancel forwards cron cancellation and trusted client context', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 68,
        method: '_qwen/session/tasks/cancel',
        params: {
          sessionId: 'sess-1',
          taskId: 'cron-1',
          kind: 'cron',
          clientId: 'forged-client',
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({ result: { cancelled: true } });
      expect(bridge.lastCancelledTask).toEqual({
        sessionId: 'sess-1',
        taskId: 'cron-1',
        kind: 'cron',
        context: { clientId: 'client-1', fromLoopback: true },
      });
    });

    it.each(['wakeup', 'cron'] as const)(
      '_qwen/session/tasks/cancel forwards an explicit %s source',
      async (source) => {
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 99,
          method: 'session/new',
          params: {},
        });
        await new Promise((r) => setTimeout(r, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 69,
          method: '_qwen/session/tasks/cancel',
          params: {
            sessionId: 'sess-1',
            taskId: 'shared-cron',
            kind: 'cron',
            source,
            clientId: 'forged-client',
          },
        });
        const frames = await takeFrames(await streamRes, 2);
        expect(frames[1]).toMatchObject({ result: { cancelled: true } });
        expect(bridge.lastCancelledTask).toEqual({
          sessionId: 'sess-1',
          taskId: 'shared-cron',
          kind: 'cron',
          context: { clientId: 'client-1', fromLoopback: true },
          source,
        });
      },
    );

    it('_qwen/session/tasks/cancel rejects an unknown cron source without executing the bridge', async () => {
      const cancel = vi.spyOn(bridge, 'cancelSessionTask');
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 71,
        method: '_qwen/session/tasks/cancel',
        params: {
          sessionId: 'sess-1',
          taskId: 'shared-cron',
          kind: 'cron',
          source: 'bogus',
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        error: {
          code: -32602,
        },
      });
      expect(cancel).not.toHaveBeenCalled();
      cancel.mockRestore();
    });

    it('_qwen/session/tasks/cancel rejects non-cron invalid source without executing the bridge', async () => {
      const cancel = vi.spyOn(bridge, 'cancelSessionTask');
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 70,
        method: '_qwen/session/tasks/cancel',
        params: {
          sessionId: 'sess-1',
          taskId: 'task-1',
          kind: 'agent',
          source: 'wakeup',
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        error: {
          code: -32602,
          message: '`source` is valid only for kind "cron"',
        },
      });
      expect(cancel).not.toHaveBeenCalled();
      cancel.mockRestore();
    });

    it('_qwen/session/tasks/workflow_action forwards the action result and trusted client context', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 59,
        method: '_qwen/session/tasks/workflow_action',
        params: {
          sessionId: 'sess-1',
          taskId: 'workflow-1',
          action: 'retry',
          clientId: 'forged-client',
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: { changed: true, status: 'running' },
      });
      expect(bridge.lastWorkflowAction).toEqual({
        sessionId: 'sess-1',
        taskId: 'workflow-1',
        action: 'retry',
        context: { clientId: 'client-1', fromLoopback: true },
        // A control action carries no start input, whatever the caller sends.
        input: undefined,
      });
    });

    it('_qwen/session/tasks/workflow_action forwards the start input of a run-script call', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 58,
        method: '_qwen/session/tasks/workflow_action',
        params: {
          sessionId: 'sess-1',
          taskId: 'definition-7',
          action: 'run-script',
          script: 'return 1',
          args: { question: 'which tables grew?' },
          sourceRef: { id: 'definition-7', revision: 'rev-3' },
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: { changed: true, status: 'running' },
      });
      expect(bridge.lastWorkflowAction).toMatchObject({
        sessionId: 'sess-1',
        taskId: 'definition-7',
        action: 'run-script',
        input: {
          script: 'return 1',
          args: { question: 'which tables grew?' },
          sourceRef: { id: 'definition-7', revision: 'rev-3' },
        },
      });
    });

    it('fails the Workflow surfaces closed for an untrusted workspace', async () => {
      await restartServer({ primaryTrusted: false });
      bridge.getSessionSupportedCommandsStatus = async (
        sessionId: string,
      ): Promise<ServeSessionSupportedCommandsStatus> => ({
        v: 1,
        sessionId,
        availableCommands: [
          { name: 'init', description: 'Initialize', input: null },
          { name: 'workflows', description: 'Manage workflows', input: null },
        ],
        availableSkills: [],
        workflowsEnabled: true,
        savedWorkflows: [{ name: 'slow-phases', source: 'project' as const }],
      });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));

      const sessionStream = await openStream(connId, 'sess-1');
      const sessionFrame = takeFrames(sessionStream, 1);
      await new Promise((r) => setTimeout(r, 30));
      bridge.queues.get('sess-1')?.push({
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'init', description: 'Initialize' },
              { name: 'workflows', description: 'Manage workflows' },
            ],
          },
        },
      });

      await post(connId, {
        jsonrpc: '2.0',
        id: 60,
        method: '_qwen/session/supported_commands',
        params: { sessionId: 'sess-1' },
      });
      await post(connId, {
        jsonrpc: '2.0',
        id: 61,
        method: '_qwen/session/tasks/cancel',
        params: { sessionId: 'sess-1', taskId: 'wf-1', kind: 'workflow' },
      });
      await post(connId, {
        jsonrpc: '2.0',
        id: 62,
        method: '_qwen/session/tasks/workflow_action',
        params: {
          sessionId: 'sess-1',
          taskId: 'slow-phases',
          action: 'run-saved',
        },
      });
      await post(connId, {
        jsonrpc: '2.0',
        id: 63,
        method: '_qwen/session/tasks',
        params: { sessionId: 'sess-1', includeWorkflows: true },
      });
      // Exactly the five replies this stream carries: session/new plus the
      // four extension calls above — the session_update push rides the
      // session stream, not this one.
      const frames = await takeFrames(await streamRes, 5);
      const byId = new Map(
        frames
          .filter(
            (frame): frame is { id: number; result?: unknown } =>
              typeof frame === 'object' &&
              frame !== null &&
              'id' in frame &&
              typeof frame.id === 'number',
          )
          .map((frame) => [frame.id, frame]),
      );
      expect(byId.get(60)).toMatchObject({
        result: {
          workflowsEnabled: false,
          savedWorkflows: [],
          availableCommands: [{ name: 'init', description: 'Initialize' }],
        },
      });
      expect(byId.get(61)).toMatchObject({
        result: { cancelled: false, reason: 'disabled' },
      });
      expect(byId.get(62)).toMatchObject({ result: { changed: false } });
      expect(byId.get(63)).toMatchObject({
        result: { sessionId: 'sess-1', tasks: [] },
      });
      await expect(sessionFrame).resolves.toEqual([
        expect.objectContaining({
          method: 'session/update',
          params: expect.objectContaining({
            update: expect.objectContaining({
              sessionUpdate: 'available_commands_update',
              availableCommands: [{ name: 'init', description: 'Initialize' }],
            }),
          }),
        }),
      ]);
      // The untrusted-workspace gate fail-closes the read path too: the
      // includeWorkflows opt-in must not reach the child.
      expect(bridge.lastSessionTasksOptions).toEqual({
        includeWorkflows: false,
      });
      expect(bridge.lastCancelledTask).toBeUndefined();
      expect(bridge.lastWorkflowAction).toBeUndefined();
    });

    it('_qwen/session/agents returns agents', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 58,
        method: '_qwen/session/agents',
        params: { sessionId: 'sess-1' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: { sessionId: 'sess-1', tasks: [] },
      });
    });

    it('_qwen/session/agent_trace returns persisted lineage', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 59,
        method: '_qwen/session/agent_trace',
        params: { sessionId: 'sess-1', rootAgentId: 'root-1' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: {
          sessionId: 'sess-1',
          rootAgentIds: ['root-1'],
          nodes: [],
        },
      });
    });

    it('_qwen/session/attachments returns attachments', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 59,
        method: '_qwen/session/attachments',
        params: { sessionId: 'sess-1' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: {
          attachments: [{ attachmentId: 'notes.txt', size: 5 }],
        },
      });
    });

    it('_qwen/session/lsp returns status', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 57,
        method: '_qwen/session/lsp',
        params: { sessionId: 'sess-1' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: {
          sessionId: 'sess-1',
          enabled: true,
          configuredServers: 1,
          readyServers: 1,
          servers: [{ name: 'typescript', status: 'READY' }],
        },
      });
    });

    it('_qwen/session/saved_workflow returns the definition envelope', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 63,
        method: '_qwen/session/saved_workflow',
        params: { sessionId: 'sess-1', name: 'deep-review' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        id: 63,
        result: {
          sessionId: 'sess-1',
          name: 'deep-review',
          workflow: {
            source: 'project',
            meta: { name: 'deep-review', description: 'd' },
          },
        },
      });
      expect(bridge.lastSavedWorkflowRead).toEqual({
        sessionId: 'sess-1',
        name: 'deep-review',
      });
    });

    it('_qwen/session/saved_workflow fails closed for an untrusted workspace', async () => {
      await restartServer({ primaryTrusted: false });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 64,
        method: '_qwen/session/saved_workflow',
        params: { sessionId: 'sess-1', name: 'deep-review' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        id: 64,
        result: { sessionId: 'sess-1', name: 'deep-review', workflow: null },
      });
      expect(bridge.lastSavedWorkflowRead).toBeUndefined();
    });

    it('_qwen/session/artifacts returns the session artifact snapshot', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 58,
        method: '_qwen/session/artifacts',
        params: {
          sessionId: 'sess-1',
          turnId: 'turn-1',
          turnIds: ['turn,2', 'turn-3'],
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: {
          v: 1,
          sessionId: 'sess-1',
          artifacts: [],
          limits: { maxArtifacts: 200 },
        },
      });
      expect(bridge.lastArtifactListSessionId).toBe('sess-1');
      expect(bridge.lastArtifactListContext).toEqual({
        clientId: 'client-1',
        fromLoopback: true,
      });
      expect(bridge.lastArtifactListFilter).toEqual({
        turnId: 'turn-1',
        turnIds: ['turn,2', 'turn-3'],
      });
    });

    it('_qwen/session/artifacts/add forwards only public artifact fields', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 58,
        method: '_qwen/session/artifacts/add',
        params: {
          sessionId: 'sess-1',
          title: 'Lineage',
          kind: 'link',
          storage: 'external_url',
          url: 'https://example.test/lineage',
          metadata: { table: 'fact_orders' },
          retention: 'ephemeral',
          clientRetained: false,
          turnId: 'turn-rpc-1',
          source: 'tool',
          trustedPublisher: true,
          clientId: 'forged-client',
          toolName: 'forged-tool',
          hookEventName: 'forged-hook',
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: { v: 1, sessionId: 'sess-1', changes: [] },
      });
      expect(bridge.lastAddedArtifact?.sessionId).toBe('sess-1');
      expect(bridge.lastAddedArtifact?.artifact).toMatchObject({
        title: 'Lineage',
        kind: 'link',
        storage: 'external_url',
        url: 'https://example.test/lineage',
        metadata: { table: 'fact_orders' },
        retention: 'ephemeral',
        clientRetained: false,
        turnId: 'turn-rpc-1',
      });
      const artifact = bridge.lastAddedArtifact?.artifact as
        | Record<string, unknown>
        | undefined;
      expect(artifact).not.toHaveProperty('sessionId');
      expect(artifact).not.toHaveProperty('source');
      expect(artifact).not.toHaveProperty('trustedPublisher');
      expect(artifact).not.toHaveProperty('clientId');
      expect(artifact).not.toHaveProperty('toolName');
      expect(artifact).not.toHaveProperty('hookEventName');
      expect(bridge.lastAddedArtifact?.context).toEqual({
        clientId: 'client-1',
        fromLoopback: true,
      });
    });

    it('_qwen/session/artifacts/add maps artifact validation errors to invalid params', async () => {
      bridge.addSessionArtifact = async () => {
        throw new SessionArtifactValidationError(
          'url must use http or https',
          'url',
        );
      };
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 59,
        method: '_qwen/session/artifacts/add',
        params: {
          sessionId: 'sess-1',
          title: 'Bad URL',
          url: 'file:///tmp/report.html',
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        error: {
          code: -32602,
          data: { errorKind: 'artifact_validation_failed', field: 'url' },
        },
      });
    });

    it('_qwen/session/artifacts/remove forwards artifact id', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 59,
        method: '_qwen/session/artifacts/remove',
        params: {
          sessionId: 'sess-1',
          artifactId: 'artifact-1',
        },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        result: {
          v: 1,
          sessionId: 'sess-1',
          changes: [
            {
              action: 'removed',
              artifactId: 'artifact-1',
              reason: 'explicit',
            },
          ],
        },
      });
      expect(bridge.lastRemovedArtifact).toMatchObject({
        sessionId: 'sess-1',
        artifactId: 'artifact-1',
        context: {
          clientId: 'client-1',
          fromLoopback: true,
        },
      });
    });

    it('_qwen/session/artifacts/remove rejects missing artifact id', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 60,
        method: '_qwen/session/artifacts/remove',
        params: { sessionId: 'sess-1' },
      });
      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        error: {
          code: -32602,
          message: '`artifactId` is required',
        },
      });
      expect(bridge.lastRemovedArtifact).toBeUndefined();
    });

    it('_qwen/session/artifacts/remove maps artifact authorization errors', async () => {
      bridge.removeSessionArtifact = async () => {
        throw new SessionArtifactAuthorizationError(
          'sess-1',
          'artifact-1',
          'client-owner',
          'client-other',
        );
      };
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {},
      });
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 61,
        method: '_qwen/session/artifacts/remove',
        params: { sessionId: 'sess-1', artifactId: 'artifact-1' },
      });

      const frames = await takeFrames(await streamRes, 2);
      expect(frames[1]).toMatchObject({
        error: {
          code: -32600,
          message: 'artifact artifact-1 is owned by a different client',
          data: {
            errorKind: 'artifact_forbidden',
            sessionId: 'sess-1',
            artifactId: 'artifact-1',
          },
        },
      });
    });

    it('_qwen/session/artifacts/add reports an archive conflict while mutating', async () => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440131';
        await writeStoredSession(sessionId);
        let addStarted!: () => void;
        let releaseAdd!: () => void;
        const addStartedPromise = new Promise<void>((resolve) => {
          addStarted = resolve;
        });
        const addReleasedPromise = new Promise<void>((resolve) => {
          releaseAdd = resolve;
        });
        bridge.addSessionArtifact = async (sessionId, artifact, context) => {
          bridge.lastAddedArtifact = { sessionId, artifact, context };
          addStarted();
          await addReleasedPromise;
          return { v: 1, sessionId, changes: [] };
        };

        const connId = await initialize();
        const stream = await openStream(connId);
        const reader = frameReader(stream);
        await post(connId, {
          jsonrpc: '2.0',
          id: 99,
          method: 'session/load',
          params: { sessionId },
        });
        expect(await reader.next()).toMatchObject({ id: 99 });

        await post(connId, {
          jsonrpc: '2.0',
          id: 60,
          method: '_qwen/session/artifacts/add',
          params: {
            sessionId,
            title: 'Lineage',
            url: 'https://example.test/lineage',
          },
        });
        await addStartedPromise;

        await post(connId, {
          jsonrpc: '2.0',
          id: 61,
          method: '_qwen/sessions/archive',
          params: { sessionIds: [sessionId] },
        });
        expect(await reader.next()).toMatchObject({
          id: 61,
          result: {
            archived: [],
            errors: [
              {
                sessionId,
                error: expect.stringContaining(
                  'is being archived or unarchived',
                ),
              },
            ],
          },
        });

        releaseAdd();
        expect(await reader.next()).toMatchObject({
          id: 60,
          result: { v: 1, sessionId, changes: [] },
        });
        reader.close();
      });
    });

    it('_qwen/session/artifacts/remove reports an archive conflict while mutating', async () => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440132';
        await writeStoredSession(sessionId);
        let removeStarted!: () => void;
        let releaseRemove!: () => void;
        const removeStartedPromise = new Promise<void>((resolve) => {
          removeStarted = resolve;
        });
        const removeReleasedPromise = new Promise<void>((resolve) => {
          releaseRemove = resolve;
        });
        bridge.removeSessionArtifact = async (
          sessionId,
          artifactId,
          context,
        ) => {
          bridge.lastRemovedArtifact = {
            sessionId,
            artifactId,
            context,
          };
          removeStarted();
          await removeReleasedPromise;
          return {
            v: 1,
            sessionId,
            changes: [{ action: 'removed', artifactId, reason: 'explicit' }],
          };
        };

        const connId = await initialize();
        const stream = await openStream(connId);
        const reader = frameReader(stream);
        await post(connId, {
          jsonrpc: '2.0',
          id: 99,
          method: 'session/load',
          params: { sessionId },
        });
        expect(await reader.next()).toMatchObject({ id: 99 });

        await post(connId, {
          jsonrpc: '2.0',
          id: 62,
          method: '_qwen/session/artifacts/remove',
          params: { sessionId, artifactId: 'artifact-1' },
        });
        await removeStartedPromise;

        await post(connId, {
          jsonrpc: '2.0',
          id: 63,
          method: '_qwen/sessions/archive',
          params: { sessionIds: [sessionId] },
        });
        expect(await reader.next()).toMatchObject({
          id: 63,
          result: {
            archived: [],
            errors: [
              {
                sessionId,
                error: expect.stringContaining(
                  'is being archived or unarchived',
                ),
              },
            ],
          },
        });

        releaseRemove();
        expect(await reader.next()).toMatchObject({
          id: 62,
          result: {
            v: 1,
            sessionId,
            changes: [
              {
                action: 'removed',
                artifactId: 'artifact-1',
                reason: 'explicit',
              },
            ],
          },
        });
        reader.close();
      });
    });

    it('session methods reject unowned session', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 58,
        method: '_qwen/session/recap',
        params: { sessionId: 'unknown-session' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });
  });

  describe('workspace methods', () => {
    it('maps a closed runtime generation to a retryable RPC error', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      await restartServer({ generationGuard });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((resolve) => setTimeout(resolve, 30));
      generationGuard.close();
      await post(connId, {
        jsonrpc: '2.0',
        id: 592,
        method: '_qwen/workspace/mcp',
        params: {},
      });

      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        id: 592,
        error: {
          code: -32603,
          data: {
            errorKind: 'workspace_runtime_unavailable',
            httpStatus: 503,
            retryable: true,
          },
        },
      });
    });

    it('rejects trusted-only methods after primary trust is revoked', async () => {
      await restartServer({ primaryTrusted: false });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 59,
        method: '_qwen/workspace/memory/write',
        params: { content: 'blocked' },
      });

      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        error: {
          data: {
            errorKind: 'untrusted_workspace',
            httpStatus: 403,
          },
        },
      });
    });

    it.each([
      '_qwen/sessions/delete',
      '_qwen/sessions/archive',
      '_qwen/sessions/unarchive',
    ])('gates lifecycle method %s by trust and generation', async (method) => {
      await restartServer({ primaryTrusted: false });
      const untrustedConnId = await initialize();
      const untrustedStream = await openStream(untrustedConnId);
      const untrustedFrames = takeFrames(untrustedStream, 1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await post(untrustedConnId, {
        jsonrpc: '2.0',
        id: 594,
        method,
        params: { sessionIds: ['session-1'] },
      });
      await expect(untrustedFrames).resolves.toEqual([
        expect.objectContaining({
          id: 594,
          error: expect.objectContaining({
            data: expect.objectContaining({
              errorKind: 'untrusted_workspace',
              httpStatus: 403,
            }),
          }),
        }),
      ]);

      const generationGuard = createWorkspaceGenerationGuard();
      await restartServer({ generationGuard });
      const closedConnId = await initialize();
      const closedStream = await openStream(closedConnId);
      const closedFrames = takeFrames(closedStream, 1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      generationGuard.close();
      await post(closedConnId, {
        jsonrpc: '2.0',
        id: 595,
        method,
        params: { sessionIds: ['session-1'] },
      });
      await expect(closedFrames).resolves.toEqual([
        expect.objectContaining({
          id: 595,
          error: expect.objectContaining({
            data: expect.objectContaining({
              errorKind: 'workspace_runtime_unavailable',
              httpStatus: 503,
            }),
          }),
        }),
      ]);
    });

    it.each([
      [
        '_qwen/workspace/session_groups/create',
        { workspaceCwd: TEST_WORKSPACE, name: 'Blocked', color: 'blue' },
      ],
      [
        '_qwen/workspace/session_groups/update',
        { workspaceCwd: TEST_WORKSPACE, groupId: 'blocked', name: 'Blocked' },
      ],
      [
        '_qwen/workspace/session_groups/delete',
        { workspaceCwd: TEST_WORKSPACE, groupId: 'blocked' },
      ],
    ])(
      'rejects untrusted session group mutation %s',
      async (method, params) => {
        await restartServer({ primaryTrusted: false });
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((resolve) => setTimeout(resolve, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 590,
          method,
          params,
        });

        const frames = await takeFrames(await streamRes, 1);
        expect(frames[0]).toMatchObject({
          id: 590,
          error: {
            data: {
              errorKind: 'untrusted_workspace',
              httpStatus: 403,
            },
          },
        });
      },
    );

    it('rejects a sensitive response when its runtime generation closes in flight', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let releaseRead!: () => void;
      const readReleased = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const statusSpy = vi
        .spyOn(fakeWorkspace, 'getWorkspaceMcpStatus')
        .mockImplementationOnce(async () => {
          markStarted();
          await readReleased;
          return {
            v: 1,
            workspaceCwd: TEST_WORKSPACE,
            initialized: false,
            servers: [],
          };
        });
      await restartServer({ generationGuard });
      const connId = await initialize();
      const stream = await openStream(connId);
      const reader = frameReader(stream);

      const posting = post(connId, {
        jsonrpc: '2.0',
        id: 591,
        method: '_qwen/workspace/mcp',
        params: {},
      });
      await started;
      generationGuard.close();
      releaseRead();
      await posting;

      expect(await reader.next()).toMatchObject({
        id: 591,
        error: {
          data: {
            errorKind: 'workspace_runtime_unavailable',
            httpStatus: 503,
          },
        },
      });
      reader.close();
      statusSpy.mockRestore();
    });

    it('rejects a session group mutation when its generation closes in flight', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      const createSpy = vi
        .spyOn(SessionOrganizationService.prototype, 'createGroup')
        .mockImplementationOnce(async ({ name, color }) => {
          generationGuard.close();
          return {
            id: 'stale-group',
            name,
            color,
            order: 0,
            createdAt: '2026-07-24T00:00:00.000Z',
            updatedAt: '2026-07-24T00:00:00.000Z',
          };
        });
      try {
        await restartServer({ generationGuard });
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((resolve) => setTimeout(resolve, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 593,
          method: '_qwen/workspace/session_groups/create',
          params: {
            workspaceCwd: TEST_WORKSPACE,
            name: 'Stale',
            color: 'blue',
          },
        });

        const frames = await takeFrames(await streamRes, 1);
        expect(frames[0]).toMatchObject({
          id: 593,
          error: {
            data: {
              errorKind: 'workspace_runtime_unavailable',
              httpStatus: 503,
              retryable: true,
            },
          },
        });
      } finally {
        createSpy.mockRestore();
      }
    });

    it('_qwen/workspace/tools returns tools', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 60,
        method: '_qwen/workspace/tools',
        params: {},
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ result: { v: 1, tools: [] } });
    });

    it('session organization methods persist groups and organized list state', async () => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440010';
        await writeStoredSession(sessionId);
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        const reader = frameReader(await streamRes);

        await post(connId, {
          jsonrpc: '2.0',
          id: 70,
          method: '_qwen/workspace/session_groups/create',
          params: {
            workspaceCwd: TEST_WORKSPACE,
            name: 'Frontend',
            color: '#12ABEF',
          },
        });
        const createFrame = (await reader.next()) as {
          result: { group: { id: string; name: string; color: string } };
        };
        const group = createFrame.result.group;
        expect(group).toMatchObject({
          name: 'Frontend',
          color: '#12abef',
        });

        await post(connId, {
          jsonrpc: '2.0',
          id: 71,
          method: '_qwen/session/update_organization',
          params: {
            sessionId,
            isPinned: true,
            groupId: group.id,
          },
        });
        expect(await reader.next()).toMatchObject({
          result: {
            sessionId,
            isPinned: true,
            groupId: group.id,
          },
        });

        await post(connId, {
          jsonrpc: '2.0',
          id: 72,
          method: 'session/list',
          params: {
            workspaceCwd: TEST_WORKSPACE,
            view: 'organized',
            group: group.id,
            _meta: { size: 20 },
          },
        });
        expect(await reader.next()).toMatchObject({
          result: {
            sessions: [
              {
                sessionId,
                isPinned: true,
                groupId: group.id,
              },
            ],
          },
        });

        await post(connId, {
          jsonrpc: '2.0',
          id: 73,
          method: '_qwen/workspace/session_groups/delete',
          params: { workspaceCwd: TEST_WORKSPACE, groupId: group.id },
        });
        expect(await reader.next()).toMatchObject({
          result: { deleted: true },
        });

        await post(connId, {
          jsonrpc: '2.0',
          id: 74,
          method: 'session/list',
          params: {
            workspaceCwd: TEST_WORKSPACE,
            view: 'organized',
            group: 'ungrouped',
            _meta: { size: 20 },
          },
        });
        expect(await reader.next()).toMatchObject({
          result: {
            sessions: [
              {
                sessionId,
                isPinned: true,
                groupId: null,
              },
            ],
          },
        });
        reader.close();
      });
    });

    it('session mutations invalidate active and archived organized catalogs', async () => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440017';
        await writeStoredSession(sessionId);
        const connId = await initialize();
        const stream = await openStream(connId);
        const reader = frameReader(stream);

        const list = async (
          id: number,
          archiveState: 'active' | 'archived',
        ) => {
          await post(connId, {
            jsonrpc: '2.0',
            id,
            method: 'session/list',
            params: {
              workspaceCwd: TEST_WORKSPACE,
              view: 'organized',
              archiveState,
            },
          });
          return (await reader.next()) as {
            result: { sessions: Array<Record<string, unknown>> };
          };
        };

        await expect(list(75, 'active')).resolves.toMatchObject({
          result: { sessions: [{ sessionId }] },
        });
        await expect(list(76, 'archived')).resolves.toMatchObject({
          result: { sessions: [] },
        });

        await post(connId, {
          jsonrpc: '2.0',
          id: 77,
          method: '_qwen/sessions/archive',
          params: { sessionIds: [sessionId] },
        });
        expect(await reader.next()).toMatchObject({
          id: 77,
          result: { archived: [sessionId], errors: [] },
        });

        await expect(list(78, 'active')).resolves.toMatchObject({
          result: { sessions: [] },
        });
        const archivedRow = (await list(79, 'archived')).result.sessions[0];
        expect(archivedRow).toMatchObject({
          sessionId,
          isArchived: true,
          archivedAt: expect.any(String),
        });
        expect(
          Number.isFinite(Date.parse(String(archivedRow?.['archivedAt']))),
        ).toBe(true);

        await post(connId, {
          jsonrpc: '2.0',
          id: 80,
          method: '_qwen/sessions/unarchive',
          params: { sessionIds: [sessionId] },
        });
        expect(await reader.next()).toMatchObject({
          id: 80,
          result: { unarchived: [sessionId], errors: [] },
        });
        const activeRow = (await list(81, 'active')).result.sessions[0];
        expect(activeRow).toMatchObject({
          sessionId,
          isArchived: false,
        });
        expect(activeRow).not.toHaveProperty('archivedAt');
        await expect(list(82, 'archived')).resolves.toMatchObject({
          result: { sessions: [] },
        });
        const legacyId = '550e8400-e29b-41d4-a716-446655440019';
        await writeStoredSession(legacyId, 'archived');
        const legacyRow = (await list(825, 'archived')).result.sessions[0];
        expect(legacyRow).toMatchObject({
          sessionId: legacyId,
          isArchived: true,
        });
        expect(legacyRow).not.toHaveProperty('archivedAt');

        await post(connId, {
          jsonrpc: '2.0',
          id: 83,
          method: '_qwen/sessions/delete',
          params: { sessionIds: [sessionId] },
        });
        expect(await reader.next()).toMatchObject({
          id: 83,
          result: { removed: [sessionId], errors: [] },
        });
        await expect(list(84, 'active')).resolves.toMatchObject({
          result: { sessions: [] },
        });
        // legacyId is never deleted, so it remains the sole archived row.
        const finalRows = (await list(85, 'archived')).result.sessions;
        expect(finalRows).toMatchObject([{ sessionId: legacyId }]);
        expect(finalRows[0]).not.toHaveProperty('archivedAt');
        reader.close();
      });
    });

    it('_qwen/session/update_organization assigns a color echoed by session/list', async () => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440011';
        await writeStoredSession(sessionId);
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        const reader = frameReader(await streamRes);

        await post(connId, {
          jsonrpc: '2.0',
          id: 80,
          method: '_qwen/session/update_organization',
          params: { sessionId, color: 'purple' },
        });
        expect(await reader.next()).toMatchObject({
          result: { sessionId, color: 'purple', groupId: null },
        });

        await post(connId, {
          jsonrpc: '2.0',
          id: 81,
          method: 'session/list',
          params: {
            workspaceCwd: TEST_WORKSPACE,
            view: 'organized',
            group: 'all',
            _meta: { size: 20 },
          },
        });
        expect(await reader.next()).toMatchObject({
          result: {
            sessions: [{ sessionId, color: 'purple', groupId: null }],
          },
        });
        reader.close();
      });
    });

    it('session/list organized default source includes legacy sessions', async () => {
      await withRuntimeDir(async () => {
        const legacyId = '550e8400-e29b-41d4-a716-446655440014';
        const defaultId = '550e8400-e29b-41d4-a716-446655440015';
        const scheduledId = '550e8400-e29b-41d4-a716-446655440016';
        await writeStoredSession(legacyId);
        await writeStoredSession(defaultId, 'active', undefined, 'default');
        await writeStoredSession(
          scheduledId,
          'active',
          undefined,
          'scheduled_task',
          'task-1',
        );
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        const reader = frameReader(await streamRes);

        await post(connId, {
          jsonrpc: '2.0',
          id: 87,
          method: 'session/list',
          params: {
            workspaceCwd: TEST_WORKSPACE,
            view: 'organized',
            group: 'all',
            sourceType: 'default',
            _meta: { size: 20 },
          },
        });
        const frame = (await reader.next()) as {
          result: { sessions: Array<{ sessionId: string }> };
        };
        expect(
          frame.result.sessions.map((session) => session.sessionId),
        ).toEqual(expect.arrayContaining([legacyId, defaultId]));
        expect(
          frame.result.sessions.map((session) => session.sessionId),
        ).not.toContain(scheduledId);
        reader.close();
      });
    });

    it('session/list group=ungrouped excludes color-tagged sessions', async () => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440012';
        await writeStoredSession(sessionId);
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        const reader = frameReader(await streamRes);

        // Tag the session with a color and no named group.
        await post(connId, {
          jsonrpc: '2.0',
          id: 82,
          method: '_qwen/session/update_organization',
          params: { sessionId, color: 'red' },
        });
        expect(await reader.next()).toMatchObject({
          result: { sessionId, color: 'red', groupId: null },
        });

        // A color tag is its own sidebar bucket, so the session is not
        // "ungrouped" even though it belongs to no named group. The server
        // filter must agree with that taxonomy for REST/ACP consumers.
        await post(connId, {
          jsonrpc: '2.0',
          id: 83,
          method: 'session/list',
          params: {
            workspaceCwd: TEST_WORKSPACE,
            view: 'organized',
            group: 'ungrouped',
            _meta: { size: 20 },
          },
        });
        expect(await reader.next()).toMatchObject({
          result: { sessions: [] },
        });
        reader.close();
      });
    });

    it('session/list group=<id> excludes sessions that also carry a color tag', async () => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440013';
        await writeStoredSession(sessionId);
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        const reader = frameReader(await streamRes);

        await post(connId, {
          jsonrpc: '2.0',
          id: 84,
          method: '_qwen/workspace/session_groups/create',
          params: {
            workspaceCwd: TEST_WORKSPACE,
            name: 'Frontend',
            color: 'blue',
          },
        });
        const createFrame = (await reader.next()) as {
          result: { group: { id: string } };
        };
        const groupId = createFrame.result.group.id;

        // An SDK/API consumer can set both groupId and color in one update —
        // the core store keeps both. The sidebar gives color precedence, so the
        // named-group filter must not surface this session under the group.
        await post(connId, {
          jsonrpc: '2.0',
          id: 85,
          method: '_qwen/session/update_organization',
          params: { sessionId, groupId, color: 'red' },
        });
        expect(await reader.next()).toMatchObject({
          result: { sessionId, groupId, color: 'red' },
        });

        await post(connId, {
          jsonrpc: '2.0',
          id: 86,
          method: 'session/list',
          params: {
            workspaceCwd: TEST_WORKSPACE,
            view: 'organized',
            group: groupId,
            _meta: { size: 20 },
          },
        });
        expect(await reader.next()).toMatchObject({
          result: { sessions: [] },
        });
        reader.close();
      });
    });

    it('session/list rejects group filter without organized view', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 75,
        method: 'session/list',
        params: {
          workspaceCwd: TEST_WORKSPACE,
          group: 'pinned',
        },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        id: 75,
        error: {
          code: -32602,
          message: '`group` requires `view` to be "organized"',
        },
      });
    });

    it('session/list rejects an empty parentSessionId', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 76,
        method: 'session/list',
        params: {
          workspaceCwd: TEST_WORKSPACE,
          parentSessionId: '',
        },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        id: 76,
        error: {
          code: -32602,
          message: '`parentSessionId` must be a non-empty string',
        },
      });
    });

    it('session/list rejects parentSessionId with the organized view', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 77,
        method: 'session/list',
        params: {
          workspaceCwd: TEST_WORKSPACE,
          view: 'organized',
          parentSessionId: 'parent-1',
        },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        id: 77,
        error: {
          code: -32602,
          message: '`parentSessionId` is not supported with `view` "organized"',
        },
      });
    });

    it('session/list?parentSessionId returns only that parent’s children, each tagged with parentSessionId', async () => {
      await withRuntimeDir(async () => {
        const parentId = '550e8400-e29b-41d4-a716-446655440020';
        const otherParentId = '550e8400-e29b-41d4-a716-446655440021';
        const childOfParent = '550e8400-e29b-41d4-a716-446655440022';
        const childOfOther = '550e8400-e29b-41d4-a716-446655440023';
        await writeStoredSession(parentId);
        await writeStoredSession(childOfParent, 'active', parentId);
        await writeStoredSession(childOfOther, 'active', otherParentId);

        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 78,
          method: 'session/list',
          params: {
            workspaceCwd: TEST_WORKSPACE,
            parentSessionId: parentId,
            _meta: { size: 20 },
          },
        });
        const frames = (await takeFrames(await streamRes, 1)) as Array<{
          id: number;
          result: {
            sessions: Array<{ sessionId: string; parentSessionId?: string }>;
          };
        }>;
        expect(frames[0].id).toBe(78);
        const sessions = frames[0].result.sessions;
        // Only the child of the requested parent surfaces — not the parent
        // itself and not the sibling under a different parent.
        expect(sessions.map((s) => s.sessionId)).toEqual([childOfParent]);
        expect(sessions[0]!.parentSessionId).toBe(parentId);
      });
    });

    it.each([
      {
        params: { isPinned: true },
        message: '`sessionId` is required',
      },
      {
        params: { sessionId: 'session-1', isPinned: 'yes' },
        message: '`isPinned` must be a boolean',
      },
      {
        params: { sessionId: 'session-1', groupId: 1 },
        message: '`groupId` must be a string or null',
      },
      {
        params: { sessionId: 'session-1', color: 'pink' },
        message: '`color` must be a supported color or null',
      },
    ])(
      '_qwen/session/update_organization rejects invalid params: $message',
      async ({ params, message }) => {
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 76,
          method: '_qwen/session/update_organization',
          params,
        });
        const frames = await takeFrames(await streamRes, 1);
        expect(frames[0]).toMatchObject({
          id: 76,
          error: {
            code: -32602,
            message,
          },
        });
      },
    );

    it('_qwen/workspace/mcp/tools rejects missing serverName', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 61,
        method: '_qwen/workspace/mcp/tools',
        params: {},
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/workspace/mcp/tools returns tools', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 62,
        method: '_qwen/workspace/mcp/tools',
        params: { serverName: 'fs' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: { serverName: 'fs', tools: [] },
      });
    });

    it('_qwen/workspace/mcp/resources rejects missing serverName', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 64,
        method: '_qwen/workspace/mcp/resources',
        params: {},
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/workspace/mcp/resources returns resources', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 65,
        method: '_qwen/workspace/mcp/resources',
        params: { serverName: 'fs' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: { serverName: 'fs', resources: [] },
      });
    });

    it('_qwen/workspace/mcp/servers/add rejects missing name', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 63,
        method: '_qwen/workspace/mcp/servers/add',
        params: { config: {} },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/workspace/mcp/servers/remove rejects missing name', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 64,
        method: '_qwen/workspace/mcp/servers/remove',
        params: {},
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/sessions/delete rejects non-array', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 65,
        method: '_qwen/sessions/delete',
        params: { sessionIds: 'not-array' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/sessions/delete rejects >100 ids', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      const ids = Array.from({ length: 101 }, (_, i) => `s${i}`);
      await post(connId, {
        jsonrpc: '2.0',
        id: 66,
        method: '_qwen/sessions/delete',
        params: { sessionIds: ids },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/sessions/delete sanitizes stderr close errors', async () => {
      const lineSep = '\u2028';
      const bidiOverride = '\u202e';
      bridge.closeError = new Error(
        `close\nFAILED\r\x1b[31m${lineSep}${bidiOverride}`,
      );
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 67,
        method: '_qwen/sessions/delete',
        params: { sessionIds: [`sess${lineSep}FAKE\r\x1b[31m`] },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: { removed: [], notFound: [] },
      });
      const deleteLog = stdioMocks.writeStderrLine.mock.calls
        .map(([line]) => line)
        .find((line) => line.includes('sessions/delete'));
      expect(deleteLog).toContain(
        'closeSession(sess FAK) failed: close FAILED  [31m',
      );
      expect(deleteLog).not.toContain('\n');
      expect(deleteLog).not.toContain('\r');
      expect(deleteLog).not.toContain('\x1b');
      expect(deleteLog).not.toContain(lineSep);
      expect(deleteLog).not.toContain(bidiOverride);
    });

    it('_qwen/sessions/delete forwards requireIdle: true to bridge.closeSession', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440199';
      await withRuntimeDir(async () => {
        await writeStoredSession(sessionId);
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 146,
          method: '_qwen/sessions/delete',
          params: { sessionIds: [sessionId], requireIdle: true },
        });
        const frames = await takeFrames(await streamRes, 1);
        expect(frames[0]).toMatchObject({
          id: 146,
          result: { removed: [sessionId], notFound: [], errors: [] },
        });
        expect(bridge.closeSessionCalls.at(-1)).toEqual({
          sessionId,
          closeOpts: { forDeletion: true, requireIdle: true },
        });
      });
    });

    it('_qwen/sessions/delete sanitizes stderr remove errors', async () => {
      const lineSep = '\u2028';
      const bidiOverride = '\u202e';
      const sessionId = '550e8400-e29b-41d4-a716-446655440127';
      const removeError = `remove\nFAILED\r\x1b[31m${lineSep}${bidiOverride}`;
      await withRuntimeDir(async () => {
        await writeStoredSession(sessionId);
        const removeSessionSpy = vi
          .spyOn(SessionService.prototype, 'removeSession')
          .mockRejectedValueOnce(new Error(removeError));

        try {
          const connId = await initialize();
          const streamRes = openStream(connId);
          await new Promise((r) => setTimeout(r, 30));
          await post(connId, {
            jsonrpc: '2.0',
            id: 68,
            method: '_qwen/sessions/delete',
            params: { sessionIds: [sessionId] },
          });
          const frames = await takeFrames(await streamRes, 1);
          expect(frames[0]).toMatchObject({
            result: {
              removed: [],
              notFound: [],
              errors: [{ sessionId, error: removeError }],
            },
          });
          expect(removeSessionSpy).toHaveBeenCalledWith(
            sessionId,
            expect.objectContaining({
              assertStorageUnchanged: expect.any(Function),
            }),
          );

          const deleteLog = stdioMocks.writeStderrLine.mock.calls
            .map(([line]) => line)
            .find((line) => line.includes('sessions/delete'));
          expect(deleteLog).toContain('remove FAILED  [31m');
          expect(deleteLog).not.toContain('\n');
          expect(deleteLog).not.toContain('\r');
          expect(deleteLog).not.toContain('\x1b');
          expect(deleteLog).not.toContain(lineSep);
          expect(deleteLog).not.toContain(bidiOverride);
        } finally {
          removeSessionSpy.mockRestore();
        }
      });
    });

    it('_qwen/sessions/delete warns via stderr when worktree sidecar unlink fails', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-44665544012a';
      await withRuntimeDir(async () => {
        await writeStoredSession(sessionId);
        const sidecarPath = path.join(
          new Storage(TEST_WORKSPACE).getProjectDir(),
          'chats',
          `${sessionId}.worktree.json`,
        );
        // A directory at the sidecar path makes unlinkSync fail on every
        // platform (EISDIR / EPERM), even under root or Windows.
        await fs.mkdir(sidecarPath);

        try {
          const connId = await initialize();
          const streamRes = openStream(connId);
          await new Promise((r) => setTimeout(r, 30));
          await post(connId, {
            jsonrpc: '2.0',
            id: 6801,
            method: '_qwen/sessions/delete',
            params: { sessionIds: [sessionId] },
          });
          const frames = await takeFrames(await streamRes, 1);
          expect(frames[0]).toMatchObject({
            result: {
              removed: [sessionId],
              notFound: [],
              errors: [],
            },
          });

          const warningLog = stdioMocks.writeStderrLine.mock.calls
            .map(([line]) => line)
            .find((line) => line.includes('worktree sidecar not removed'));
          expect(warningLog).toContain(
            'qwen serve: worktree sidecar not removed:',
          );
          expect(warningLog).toContain(`${sessionId}.worktree.json`);
        } finally {
          await fs.rm(sidecarPath, { recursive: true, force: true });
        }
      });
    });

    it('_qwen/sessions/delete deletes available ids when another id is loading', async () => {
      await withRuntimeDir(async () => {
        const sidOk = '550e8400-e29b-41d4-a716-446655440128';
        const sidBusy = '550e8400-e29b-41d4-a716-446655440129';
        await writeStoredSession(sidOk);
        await writeStoredSession(sidBusy);
        let loadStarted!: () => void;
        let releaseLoad!: () => void;
        const loadStartedPromise = new Promise<void>((resolve) => {
          loadStarted = resolve;
        });
        const loadReleasedPromise = new Promise<void>((resolve) => {
          releaseLoad = resolve;
        });
        bridge.loadSession = async (req) => {
          if (req.sessionId === sidBusy) {
            loadStarted();
            await loadReleasedPromise;
          }
          return {
            sessionId: req.sessionId,
            workspaceCwd: TEST_WORKSPACE,
            attached: true,
            clientId: 'client-load',
            state: { replayed: true },
          };
        };

        const connId = await initialize();
        const stream = await openStream(connId);
        const reader = frameReader(stream);
        await post(connId, {
          jsonrpc: '2.0',
          id: 70,
          method: 'session/load',
          params: { sessionId: sidBusy },
        });
        await loadStartedPromise;

        await post(connId, {
          jsonrpc: '2.0',
          id: 71,
          method: '_qwen/sessions/delete',
          params: { sessionIds: [sidOk, sidBusy] },
        });
        expect(await reader.next()).toMatchObject({
          id: 71,
          result: {
            removed: [sidOk],
            notFound: [],
            errors: [expect.objectContaining({ sessionId: sidBusy })],
          },
        });
        expect(bridge.closedSessions).toEqual([sidOk]);

        releaseLoad();
        expect(await reader.next()).toMatchObject({
          id: 70,
          result: { replayed: true },
        });
        reader.close();
      });
    });

    it('_qwen/sessions/archive returns session_archiving while delete owns the gate', async () => {
      const sessionId = 'delete-archive-race';
      let firstCloseStarted!: () => void;
      let releaseFirstClose!: () => void;
      let secondCloseStarted!: () => void;
      const firstCloseStartedPromise = new Promise<void>((resolve) => {
        firstCloseStarted = resolve;
      });
      const firstCloseReleasedPromise = new Promise<void>((resolve) => {
        releaseFirstClose = resolve;
      });
      const secondCloseStartedPromise = new Promise<void>((resolve) => {
        secondCloseStarted = resolve;
      });
      let closeCount = 0;
      bridge.closeSession = async (sid: string) => {
        bridge.closedSessions.push(sid);
        closeCount++;
        if (closeCount === 1) {
          firstCloseStarted();
          await firstCloseReleasedPromise;
        } else {
          secondCloseStarted();
        }
      };
      const connId = await initialize();
      const stream = await openStream(connId);
      const reader = frameReader(stream);
      const deletePost = post(connId, {
        jsonrpc: '2.0',
        id: 69,
        method: '_qwen/sessions/delete',
        params: { sessionIds: [sessionId] },
      });
      await deletePost;
      await firstCloseStartedPromise;

      const archivePost = post(connId, {
        jsonrpc: '2.0',
        id: 70,
        method: '_qwen/sessions/archive',
        params: { sessionIds: [sessionId] },
      });
      await archivePost;
      const raceResult = await Promise.race([
        secondCloseStartedPromise.then(() => 'archive-started'),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 25)),
      ]);

      releaseFirstClose();
      try {
        expect(raceResult).toBe('blocked');
        const frames = [await reader.next(), await reader.next()];
        expect(frames).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: 69,
              result: expect.objectContaining({ notFound: [sessionId] }),
            }),
            expect.objectContaining({
              id: 70,
              error: expect.objectContaining({
                data: {
                  errorKind: 'session_archiving',
                  sessionId,
                },
              }),
            }),
          ]),
        );
      } finally {
        reader.close();
      }
    });

    it('_qwen/sessions/delete returns session_archiving during archive gate', async () => {
      await withRuntimeDir(async () => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440132';
        await writeStoredSession(sessionId);
        let closeStarted!: () => void;
        let releaseClose!: () => void;
        const closeStartedPromise = new Promise<void>((resolve) => {
          closeStarted = resolve;
        });
        const closeReleasedPromise = new Promise<void>((resolve) => {
          releaseClose = resolve;
        });
        bridge.closeSession = async (sid: string) => {
          bridge.closedSessions.push(sid);
          closeStarted();
          await closeReleasedPromise;
        };
        const connId = await initialize();
        const stream = await openStream(connId);
        const reader = frameReader(stream);
        await post(connId, {
          jsonrpc: '2.0',
          id: 72,
          method: '_qwen/sessions/archive',
          params: { sessionIds: [sessionId] },
        });
        await closeStartedPromise;

        await post(connId, {
          jsonrpc: '2.0',
          id: 73,
          method: '_qwen/sessions/delete',
          params: { sessionIds: [sessionId] },
        });
        expect(await reader.next()).toMatchObject({
          id: 73,
          error: {
            data: { errorKind: 'session_archiving', sessionId },
          },
        });

        releaseClose();
        try {
          expect(await reader.next()).toMatchObject({
            id: 72,
            result: expect.objectContaining({ archived: [sessionId] }),
          });
        } finally {
          reader.close();
        }
      });
    });
  });

  describe('auth methods', () => {
    it('_qwen/workspace/auth/status returns empty when no registry', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 70,
        method: '_qwen/workspace/auth/status',
        params: {},
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: { pendingDeviceFlows: [] },
      });
    });

    it('_qwen/workspace/auth/device_flow/start rejects without registry', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 71,
        method: '_qwen/workspace/auth/device_flow/start',
        params: { providerId: 'test' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32603 } });
    });
  });

  describe('memory methods', () => {
    it('_qwen/workspace/memory/remember queues and polls hidden tasks', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      const reader = frameReader(await streamRes);
      try {
        await post(connId, {
          jsonrpc: '2.0',
          id: 79,
          method: '_qwen/workspace/memory/remember',
          params: { content: 'remember this', contextMode: 'clean' },
        });
        const queued = (await reader.next()) as {
          result: { taskId: string; status: string; contextMode: string };
        };
        expect(queued.result).toMatchObject({
          status: 'queued',
          contextMode: 'clean',
        });

        await new Promise((resolve) => setTimeout(resolve, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 80,
          method: '_qwen/workspace/memory/remember/get',
          params: { taskId: queued.result.taskId },
        });
        const completed = (await reader.next()) as {
          result: { status: string; result: { summary: string } };
        };
        expect(completed.result).toMatchObject({
          status: 'completed',
          result: { summary: 'Memory update completed.' },
        });
      } finally {
        reader.close();
      }
    });

    it.each([false, true])(
      '_qwen/workspace/memory/forget queues and polls hidden tasks with availability %s',
      async (available) => {
        vi.spyOn(
          bridge,
          'isWorkspaceMemoryRememberAvailable',
        ).mockResolvedValue(available);
        const connId = await initialize();
        const streamRes = openStream(connId);
        const reader = frameReader(await streamRes);
        try {
          await post(connId, {
            jsonrpc: '2.0',
            id: 82,
            method: '_qwen/workspace/memory/forget',
            params: { query: 'old preference' },
          });
          const queued = (await reader.next()) as {
            result: { taskId: string; status: string };
          };
          expect(queued.result).toMatchObject({
            status: 'queued',
          });

          await new Promise((resolve) => setTimeout(resolve, 30));
          await post(connId, {
            jsonrpc: '2.0',
            id: 83,
            method: '_qwen/workspace/memory/forget/get',
            params: { taskId: queued.result.taskId },
          });
          const completed = (await reader.next()) as {
            result: { status: string; result: { summary: string } };
          };
          expect(completed.result).toMatchObject({
            status: 'completed',
            result: { summary: 'forgot' },
          });
        } finally {
          reader.close();
        }
      },
    );

    it('_qwen/workspace/memory/forget carries a scope through, and omits it when unscoped', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      const reader = frameReader(await streamRes);
      try {
        await post(connId, {
          jsonrpc: '2.0',
          id: 84,
          method: '_qwen/workspace/memory/forget',
          params: { query: 'stale project note', scope: 'project' },
        });
        const scoped = (await reader.next()) as {
          result: { taskId: string; status: string; scope?: string };
        };
        // The dispatcher's `...(rawScope ? { scope: rawScope } : {})` is the
        // only thing carrying the caller's scope into the destructive lane;
        // until now no test over the wire drove either direction of it.
        expect(scoped.result.scope).toBe('project');

        await post(connId, {
          jsonrpc: '2.0',
          id: 85,
          method: '_qwen/workspace/memory/forget',
          params: { query: 'anything' },
        });
        const unscoped = (await reader.next()) as {
          result: { taskId: string; status: string };
        };
        expect(unscoped.result).not.toHaveProperty('scope');

        await new Promise((resolve) => setTimeout(resolve, 40));
        // A `scope: undefined` reaching the bridge reads as a requested scope
        // to anything checking for the key, so the omitted arm is asserted
        // strictly rather than by value.
        expect(bridge.workspaceMemoryForgetCalls).toStrictEqual([
          { query: 'stale project note', scope: 'project' },
          { query: 'anything' },
        ]);
      } finally {
        reader.close();
      }
    });

    it('_qwen/workspace/memory/forget rejects oversized queries', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      const reader = frameReader(await streamRes);
      try {
        await post(connId, {
          jsonrpc: '2.0',
          id: 85,
          method: '_qwen/workspace/memory/forget',
          params: { query: 'x'.repeat(64 * 1024 + 1) },
        });
        const frame = (await reader.next()) as {
          error: { code: number; message: string };
        };
        expect(frame.error.code).toBe(-32602);
        expect(frame.error.message).toContain('`query` exceeds');
      } finally {
        reader.close();
      }
    });

    it('_qwen/workspace/memory/dream queues and polls hidden tasks', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      const reader = frameReader(await streamRes);
      try {
        await post(connId, {
          jsonrpc: '2.0',
          id: 84,
          method: '_qwen/workspace/memory/dream',
          params: {},
        });
        const queued = (await reader.next()) as {
          result: { taskId: string; status: string };
        };
        expect(queued.result).toMatchObject({
          status: 'queued',
        });

        await new Promise((resolve) => setTimeout(resolve, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 85,
          method: '_qwen/workspace/memory/dream/get',
          params: { taskId: queued.result.taskId },
        });
        const completed = (await reader.next()) as {
          result: { status: string; result: { summary: string } };
        };
        expect(completed.result).toMatchObject({
          status: 'completed',
          result: { summary: 'dreamed' },
        });
      } finally {
        reader.close();
      }
    });

    it('shares remember task state between REST and ACP transports', async () => {
      const connId = await initialize();
      const clientId = clientIdForConnection(connId);
      bridge.knownClientIdSet.add(clientId);

      const streamRes = openStream(connId);
      const reader = frameReader(await streamRes);
      try {
        const restRes = await fetch(`${base}/workspace/memory/remember`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-qwen-client-id': clientId,
          },
          body: JSON.stringify({
            content: 'remember via rest',
            contextMode: 'workspace',
          }),
        });
        expect(restRes.status).toBe(202);
        const restTask = (await restRes.json()) as {
          taskId: string;
          status: string;
        };
        expect(restTask.status).toBe('queued');

        await new Promise((resolve) => setTimeout(resolve, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 81,
          method: '_qwen/workspace/memory/remember/get',
          params: { taskId: restTask.taskId },
        });
        let completed:
          | {
              result: {
                taskId: string;
                status: string;
                result: { summary: string };
              };
            }
          | undefined;
        for (let i = 0; i < 3; i++) {
          const frame = (await reader.next()) as {
            id?: number;
            result?: {
              taskId: string;
              status: string;
              result: { summary: string };
            };
          };
          if (frame.id === 81) {
            completed = frame as typeof completed;
            break;
          }
        }
        expect(completed).toBeDefined();
        expect(completed!.result).toMatchObject({
          taskId: restTask.taskId,
          status: 'completed',
          result: { summary: 'Memory update completed.' },
        });
      } finally {
        reader.close();
      }
    });

    it('_qwen/workspace/memory/write rejects non-string content', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 80,
        method: '_qwen/workspace/memory/write',
        params: { content: 123 },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/workspace/memory/write rejects invalid scope', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 81,
        method: '_qwen/workspace/memory/write',
        params: { content: 'hi', scope: 'invalid' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/workspace/memory/write rejects invalid mode', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 82,
        method: '_qwen/workspace/memory/write',
        params: { content: 'hi', mode: 'invalid' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });
  });

  describe('file methods', () => {
    it('_qwen/file/read rejects without fsFactory (503-equivalent)', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 90,
        method: '_qwen/file/read',
        params: { path: 'test.txt' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32603 } });
    });

    it('_qwen/file/read rejects missing path', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 91,
        method: '_qwen/file/read',
        params: {},
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/file/read forwards valid window parameters', async () => {
      const readText = vi.fn(async () => ({
        content: 'hello',
        meta: { truncated: false },
      }));
      await restartServer({
        fsFactory: makeFileFsFactory({ readText }),
      });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 92,
        method: '_qwen/file/read',
        params: { path: 'test.txt', maxBytes: 10, line: 2, limit: 1 },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: { path: 'test.txt', content: 'hello', truncated: false },
      });
      expect(readText).toHaveBeenCalledWith(resolvedPath('/ws/test.txt'), {
        maxBytes: 10,
        line: 2,
        limit: 1,
      });
    });

    it('_qwen/file/read preserves defaults when window parameters are omitted', async () => {
      const readText = vi.fn(async () => ({
        content: 'hello',
        meta: { truncated: false },
      }));
      await restartServer({
        fsFactory: makeFileFsFactory({ readText }),
      });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 92,
        method: '_qwen/file/read',
        params: { path: 'test.txt' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: { path: 'test.txt', content: 'hello', truncated: false },
      });
      expect(readText).toHaveBeenCalledWith(resolvedPath('/ws/test.txt'), {
        maxBytes: undefined,
        line: undefined,
        limit: undefined,
        cursor: undefined,
      });
    });

    it('_qwen/file/read forwards a valid cursor and returns paged content', async () => {
      const readText = vi.fn(async () => ({
        content: 'page-two',
        meta: { truncated: true, nextCursor: 'cursor-2' },
      }));
      await restartServer({
        fsFactory: makeFileFsFactory({ readText }),
      });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 93,
        method: '_qwen/file/read',
        params: { path: 'test.txt', cursor: 'cursor-1' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: {
          path: 'test.txt',
          content: 'page-two',
          truncated: true,
          nextCursor: 'cursor-2',
        },
      });
      expect(readText).toHaveBeenCalledWith(resolvedPath('/ws/test.txt'), {
        maxBytes: undefined,
        line: undefined,
        limit: undefined,
        cursor: 'cursor-1',
      });
    });

    it.each([
      { maxBytes: 0 },
      { maxBytes: MAX_READ_BYTES + 1 },
      { maxBytes: 1.5 },
      { maxBytes: '1' },
      { maxBytes: null },
      { line: 0 },
      { line: Number.MAX_SAFE_INTEGER + 1 },
      { line: 1.5 },
      { line: '2' },
      { line: null },
      { limit: 0 },
      { limit: 2001 },
      { limit: 1.5 },
      { limit: '1' },
      { limit: null },
      { cursor: '' },
      { cursor: 123 },
      { cursor: 'x'.repeat(MAX_TEXT_CURSOR_CHARS + 1) },
    ])('_qwen/file/read rejects invalid window params (%j)', async (params) => {
      const readText = vi.fn(async () => ({
        content: 'hello',
        meta: { truncated: false },
      }));
      await restartServer({
        fsFactory: makeFileFsFactory({ readText }),
      });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 92,
        method: '_qwen/file/read',
        params: { path: 'test.txt', ...params },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
      expect(readText).not.toHaveBeenCalled();
    });

    it('_qwen/file/read_bytes forwards valid window parameters', async () => {
      const readBytesWindow = vi.fn(async () => ({
        buffer: Buffer.from('ell'),
        offset: 1,
        sizeBytes: 5,
        returnedBytes: 3,
        truncated: true,
      }));
      await restartServer({
        fsFactory: makeFileFsFactory({ readBytesWindow }),
      });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 93,
        method: '_qwen/file/read_bytes',
        params: { path: 'test.txt', offset: 1, maxBytes: 3 },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: {
          path: 'test.txt',
          offset: 1,
          sizeBytes: 5,
          returnedBytes: 3,
          truncated: true,
        },
      });
      expect(readBytesWindow).toHaveBeenCalledWith(
        resolvedPath('/ws/test.txt'),
        { offset: 1, maxBytes: 3 },
      );
    });

    it('_qwen/file/read_bytes preserves defaults when window parameters are omitted', async () => {
      const readBytesWindow = vi.fn(async () => ({
        buffer: Buffer.from('hello'),
        offset: 0,
        sizeBytes: 5,
        returnedBytes: 5,
        truncated: false,
      }));
      await restartServer({
        fsFactory: makeFileFsFactory({ readBytesWindow }),
      });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 93,
        method: '_qwen/file/read_bytes',
        params: { path: 'test.txt' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: {
          path: 'test.txt',
          offset: 0,
          sizeBytes: 5,
          returnedBytes: 5,
          truncated: false,
        },
      });
      expect(readBytesWindow).toHaveBeenCalledWith(
        resolvedPath('/ws/test.txt'),
        { offset: undefined, maxBytes: undefined },
      );
    });

    it.each([
      { offset: -1 },
      { offset: Number.MAX_SAFE_INTEGER + 1 },
      { offset: 1.5 },
      { offset: '1' },
      { offset: null },
      { maxBytes: 0 },
      { maxBytes: MAX_READ_BYTES + 1 },
      { maxBytes: 1.5 },
      { maxBytes: '1' },
      { maxBytes: null },
    ])(
      '_qwen/file/read_bytes rejects invalid window params (%j)',
      async (params) => {
        const readBytesWindow = vi.fn(async () => ({
          buffer: Buffer.from('hello'),
          offset: 0,
          sizeBytes: 5,
          returnedBytes: 5,
          truncated: false,
        }));
        await restartServer({
          fsFactory: makeFileFsFactory({ readBytesWindow }),
        });
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 93,
          method: '_qwen/file/read_bytes',
          params: { path: 'test.txt', ...params },
        });
        const frames = await takeFrames(await streamRes, 1);
        expect(frames[0]).toMatchObject({ error: { code: -32602 } });
        expect(readBytesWindow).not.toHaveBeenCalled();
      },
    );

    it('_qwen/file/write rejects missing content', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 92,
        method: '_qwen/file/write',
        params: { path: 'test.txt' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/file/edit rejects missing oldText/newText', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 93,
        method: '_qwen/file/edit',
        params: { path: 'test.txt' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it.each([
      {
        method: '_qwen/file/write',
        params: { path: 'test.txt', content: 'new content' },
      },
      {
        method: '_qwen/file/edit',
        params: { path: 'test.txt', oldText: 'old', newText: 'new' },
      },
    ])(
      '$method rejects success when its runtime generation closes in flight',
      async ({ method, params }) => {
        const generationGuard = createWorkspaceGenerationGuard();
        const closeGeneration = async () => {
          generationGuard.close();
          return { writtenBytes: 3 };
        };
        await restartServer({
          generationGuard,
          fsFactory: makeFileFsFactory({
            writeTextOverwrite: closeGeneration,
            edit: closeGeneration,
          }),
        });
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((resolve) => setTimeout(resolve, 30));

        await post(connId, {
          jsonrpc: '2.0',
          id: 95,
          method,
          params,
        });

        const frames = await takeFrames(await streamRes, 1);
        expect(frames[0]).toMatchObject({
          id: 95,
          error: {
            data: {
              errorKind: 'workspace_runtime_unavailable',
              httpStatus: 503,
              retryable: true,
            },
          },
        });
      },
    );

    it('_qwen/file/glob rejects missing pattern', async () => {
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 94,
        method: '_qwen/file/glob',
        params: {},
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({ error: { code: -32602 } });
    });

    it('_qwen/file/glob honors a valid maxResults limit', async () => {
      const glob = vi.fn(async () => [
        resolvedPath('a'),
        resolvedPath('b'),
        resolvedPath('c'),
      ]);
      await restartServer({ fsFactory: makeGlobFsFactory(glob) });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 95,
        method: '_qwen/file/glob',
        params: { pattern: '**/*', maxResults: 2 },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: {
          pattern: '**/*',
          matches: ['a', 'b'],
          truncated: true,
        },
      });
      expect(glob).toHaveBeenCalledWith('**/*', { maxResults: 3 });
    });

    it('_qwen/file/glob defaults maxResults when omitted', async () => {
      const glob = vi.fn(async () => []);
      await restartServer({ fsFactory: makeGlobFsFactory(glob) });
      const connId = await initialize();
      const streamRes = openStream(connId);
      await new Promise((r) => setTimeout(r, 30));
      await post(connId, {
        jsonrpc: '2.0',
        id: 95,
        method: '_qwen/file/glob',
        params: { pattern: '**/*' },
      });
      const frames = await takeFrames(await streamRes, 1);
      expect(frames[0]).toMatchObject({
        result: {
          pattern: '**/*',
          matches: [],
          truncated: false,
        },
      });
      expect(glob).toHaveBeenCalledWith('**/*', { maxResults: 5001 });
    });

    it.each([0, -1, 1.5, 50_001, '2', null])(
      '_qwen/file/glob rejects invalid maxResults (%s)',
      async (maxResults) => {
        const glob = vi.fn(async () => []);
        await restartServer({ fsFactory: makeGlobFsFactory(glob) });
        const connId = await initialize();
        const streamRes = openStream(connId);
        await new Promise((r) => setTimeout(r, 30));
        await post(connId, {
          jsonrpc: '2.0',
          id: 95,
          method: '_qwen/file/glob',
          params: { pattern: '**/*', maxResults },
        });
        const frames = await takeFrames(await streamRes, 1);
        expect(frames[0]).toMatchObject({ error: { code: -32602 } });
        expect(glob).not.toHaveBeenCalled();
      },
    );
  });
});

// ── WebSocket transport security tests ────────────────────────────────
describe('ACP WebSocket transport security', () => {
  let server: Server;
  let lanServer: Server | undefined;
  let acpHandle: AcpHttpHandle | undefined;
  // When set, each upgrade consumes the next queued address, so a test can
  // address N distinct throttle keys through one socket and then push any
  // address again to replay it.
  let remoteAddressQueue: string[] | undefined;
  let port: number;
  let lanPort: number;
  let bridge: FakeBridge;
  let previousCdpMcpCommand: string | undefined;
  let credentialStore: CredentialStore | undefined;
  let desktopRelayCredential: string | undefined;

  beforeEach(() => {
    previousCdpMcpCommand = process.env['QWEN_CDP_MCP_COMMAND'];
  });

  async function yieldImmediate(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  function startServer(
    opts: {
      token?: string;
      allowedOrigins?: {
        allowAny: boolean;
        origins: Set<string>;
        loopbackPortWildcards?: Array<{
          protocol: string;
          hostname: string;
        }>;
      };
      checkRate?: (key: string, tier: string) => boolean;
      cdpTunnelOverWs?: boolean;
      daemonEnv?: Readonly<NodeJS.ProcessEnv>;
      localControlToken?: string;
      webShellToken?: string;
      hostname?: string;
      reportedLocalPort?: number;
      reportedRemoteAddress?: string;
      reportedRemoteAddressQueue?: boolean;
      managedTerminalUpgrade?: MountAcpHttpOptions['managedTerminalUpgrade'];
      desktopRelaySessionId?: string;
    } = {},
  ) {
    return new Promise<void>((resolve) => {
      bridge = new FakeBridge();
      const app = express();
      app.use(express.json());
      const archiveCoordinator = new SessionArchiveCoordinator();
      const credentials =
        opts.localControlToken ||
        opts.webShellToken ||
        opts.desktopRelaySessionId
          ? new CredentialStore(opts.token)
          : undefined;
      credentialStore = credentials;
      desktopRelayCredential = opts.desktopRelaySessionId
        ? credentials!.createDesktopRelayCredential({
            acpPath: '/acp',
            sessionId: opts.desktopRelaySessionId,
          })
        : undefined;
      if (opts.webShellToken)
        credentials!.addWebShellToken(
          'test-web-shell-device',
          opts.webShellToken,
        );
      if (opts.localControlToken) {
        credentials!.addPairingToken('test-pairing', opts.localControlToken);
      }
      const handle = mountAcpHttp(app, bridge as unknown as HttpAcpBridge, {
        boundWorkspace: TEST_WORKSPACE,
        workspace: fakeWorkspace,
        enabled: true,
        daemonEnv: opts.daemonEnv,
        token: opts.token,
        credentials,
        allowedOrigins: opts.allowedOrigins,
        hostname: opts.hostname,
        workspaceRememberLane: new WorkspaceRememberTaskLane(
          bridge as unknown as HttpAcpBridge,
        ),
        archiveCoordinator,
        requestedSessionIdAdmission: createRequestedSessionIdAdmission({
          archiveCoordinator,
          getBridges: () => [bridge as unknown as HttpAcpBridge],
          getPersistenceTargets: () => [
            {
              workspaceCwd: TEST_WORKSPACE,
              runtimeBaseDir: Storage.getRuntimeBaseDir(),
            },
          ],
        }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        checkRate: opts.checkRate as any,
        clientMcpOverWs: opts.desktopRelaySessionId !== undefined,
        managedTerminalUpgrade: opts.managedTerminalUpgrade,
        ...(opts.cdpTunnelOverWs
          ? {
              cdpTunnelOverWs: true,
              cdpTunnelRegistry: new CdpTunnelRegistry(),
            }
          : {}),
      });
      const listeningServer = app.listen(0, '127.0.0.1', () => {
        port = (listeningServer.address() as AddressInfo).port;
        if (opts.reportedLocalPort !== undefined) {
          listeningServer.prependListener('upgrade', (_request, socket) => {
            Object.defineProperty(socket, 'localPort', {
              configurable: true,
              value: opts.reportedLocalPort,
            });
          });
        }
        if (opts.reportedRemoteAddress !== undefined) {
          listeningServer.prependListener('upgrade', (_request, socket) => {
            Object.defineProperty(socket, 'remoteAddress', {
              configurable: true,
              value: opts.reportedRemoteAddress,
            });
          });
        }
        if (opts.reportedRemoteAddressQueue) {
          remoteAddressQueue = [];
          listeningServer.prependListener('upgrade', (_request, socket) => {
            Object.defineProperty(socket, 'remoteAddress', {
              configurable: true,
              value: remoteAddressQueue?.shift() ?? '127.0.0.1',
            });
          });
        }
        handle?.attachServer(listeningServer);
        acpHandle = handle;
        if (!opts.localControlToken) {
          resolve();
          return;
        }
        const localServer = createServer(app);
        localServer.listen(0, '127.0.0.1', () => {
          lanPort = (localServer.address() as AddressInfo).port;
          const authority = `127.0.0.1:${lanPort}`;
          tagListener(localServer, {
            kind: 'local-control',
            authority,
            origin: `http://${authority}`,
          });
          handle?.attachServer(localServer);
          lanServer = localServer;
          resolve();
        });
      });
      server = listeningServer;
    });
  }

  afterEach(async () => {
    lanServer?.closeAllConnections?.();
    await new Promise<void>((r) => lanServer?.close(() => r()) ?? r());
    lanServer = undefined;
    server?.closeAllConnections?.();
    await new Promise<void>((r) => server?.close(() => r()) ?? r());
    if (previousCdpMcpCommand === undefined) {
      delete process.env['QWEN_CDP_MCP_COMMAND'];
    } else {
      process.env['QWEN_CDP_MCP_COMMAND'] = previousCdpMcpCommand;
    }
  });

  function enableCdpMcpCommand() {
    process.env['QWEN_CDP_MCP_COMMAND'] = process.execPath;
  }

  function wsConnect(
    opts: { headers?: Record<string, string> } = {},
  ): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, {
        headers: opts.headers,
      });
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  }

  function wsConnectRaw(
    host: string,
    origin?: string,
    extraHeaders: Record<string, string> = {},
    requestPath = '/acp',
  ): Promise<{ code: number }> {
    return new Promise((resolve) => {
      const headers: Record<string, string> = { ...extraHeaders };
      if (origin) headers['Origin'] = origin;
      const ws = new WebSocket(`ws://${host}:${port}${requestPath}`, {
        headers,
        handshakeTimeout: 2000,
      });
      ws.once('open', () => {
        ws.close();
        resolve({ code: 101 });
      });
      ws.once('unexpected-response', (_req, res) => {
        resolve({ code: res.statusCode ?? 0 });
      });
      ws.once('error', () => resolve({ code: 0 }));
    });
  }

  // Raw bytes keep dot-only selectors intact instead of normalizing them away
  // during URL parsing. This is a fixture, not an HTTP client URL factory.
  async function rawTerminalUpgrade(
    requestPath: string,
    authority = `127.0.0.1:${port}`,
  ): Promise<{ statusLine: string; clientError?: string }> {
    return await new Promise((resolve, reject) => {
      let data = '';
      let clientError: string | undefined;
      const socket = connect({ port, host: '127.0.0.1' }, () => {
        socket.write(
          [
            `GET ${requestPath} HTTP/1.1`,
            `Host: ${authority}`,
            'Connection: Upgrade',
            'Upgrade: websocket',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13',
            'Sec-WebSocket-Protocol: qwen-ws',
            `Origin: http://127.0.0.1:${port}`,
            '',
            '',
          ].join('\r\n'),
        );
      });
      const timeout = setTimeout(() => {
        socket.destroy();
        reject(new Error('Raw terminal upgrade timed out'));
      }, 3000);
      socket.setEncoding('latin1');
      socket.on('data', (chunk: string) => {
        data += chunk;
      });
      socket.once('error', (error) => {
        clientError = error.message;
      });
      socket.once('close', () => {
        clearTimeout(timeout);
        resolve({ statusLine: data.split('\r\n')[0] ?? '', clientError });
      });
    });
  }

  function wsConnectLocalControl(
    token: string,
    headers: Record<string, string> = {},
    requestPath = '/acp',
  ): Promise<{ code: number; socket?: WebSocket }> {
    return new Promise((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${lanPort}${requestPath}`,
        ['qwen-ws', bearerProto(token)],
        {
          headers: {
            Origin: `http://127.0.0.1:${lanPort}`,
            ...headers,
          },
          handshakeTimeout: 2000,
        },
      );
      ws.once('open', () => resolve({ code: 101, socket: ws }));
      ws.once('unexpected-response', (_req, res) =>
        resolve({ code: res.statusCode ?? 0 }),
      );
      ws.once('error', () => resolve({ code: 0 }));
    });
  }

  function sendRpc(ws: WebSocket, msg: unknown): Promise<unknown> {
    return new Promise((resolve) => {
      ws.once('message', (data) => resolve(JSON.parse(data.toString())));
      ws.send(JSON.stringify(msg));
    });
  }

  function initializeCdpBridge(ws: WebSocket, id = 1): Promise<unknown> {
    return sendRpc(ws, {
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        clientInfo: { name: 'qwen-cdp-bridge', version: '1.0.0' },
      },
    });
  }

  // ── Host allowlist ──────────────────────────────────────────────────
  it('rejects a primary desktop relay credential on the local-control listener', async () => {
    await startServer({
      token: 'runtime-token',
      localControlToken: 'pairing-token',
      desktopRelaySessionId: 'session-1',
    });
    const result = await wsConnectLocalControl(desktopRelayCredential!);
    result.socket?.close();
    expect(result.code).toBe(401);
    const primary = await wsConnect({
      headers: { Authorization: `Bearer ${desktopRelayCredential!}` },
    });
    primary.close();
  });

  it('limits a desktop relay credential to one ACP connection, client, server, and session', async () => {
    await startServer({
      token: 'runtime-token',
      desktopRelaySessionId: 'session-1',
    });
    const credential = desktopRelayCredential!;
    const ws = await wsConnect({
      headers: { Authorization: `Bearer ${credential}` },
    });

    await expect(
      sendRpc(ws, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'qwen-desktop-relay', version: '1.0.0' },
        },
      }),
    ).resolves.toMatchObject({ result: expect.any(Object) });
    await expect(
      sendRpc(ws, {
        type: 'mcp_register',
        server: 'desktop-node-repl',
        sessionId: 'other-session',
      }),
    ).resolves.toMatchObject({ code: 'credential_scope_violation' });
    await expect(
      sendRpc(ws, {
        type: 'mcp_register',
        server: 'other-server',
        sessionId: 'session-1',
      }),
    ).resolves.toMatchObject({ code: 'credential_scope_violation' });
    await expect(
      sendRpc(ws, {
        type: 'mcp_register',
        server: 'desktop-node-repl',
        sessionId: 'session-1',
      }),
    ).resolves.toMatchObject({ code: 'not_wired' });

    const replay = await wsConnectRaw('127.0.0.1', undefined, {
      Authorization: `Bearer ${credential}`,
    });
    expect(replay.code).toBe(401);

    const wrongClientCredential = credentialStore!.createDesktopRelayCredential(
      {
        acpPath: '/acp',
        sessionId: 'session-1',
      },
    )!;
    const wrongClient = await wsConnect({
      headers: { Authorization: `Bearer ${wrongClientCredential}` },
    });
    await expect(
      sendRpc(wrongClient, {
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { clientInfo: { name: 'other-client', version: '1.0.0' } },
      }),
    ).resolves.toMatchObject({ error: { code: -32600 } });

    const frameOnlyCredential = credentialStore!.createDesktopRelayCredential({
      acpPath: '/acp',
      sessionId: 'session-1',
    })!;
    const frameOnly = await wsConnect({
      headers: { Authorization: `Bearer ${frameOnlyCredential}` },
    });
    await sendRpc(frameOnly, {
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: {
        clientInfo: { name: 'qwen-desktop-relay', version: '1.0.0' },
      },
    });
    const closed = new Promise<number>((resolve) =>
      frameOnly.once('close', (code) => resolve(code)),
    );
    frameOnly.send(
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/new' }),
    );
    await expect(closed).resolves.toBe(1008);
    ws.close();
    wrongClient.close();
  });

  it('accepts WS upgrade with loopback Host header', async () => {
    await startServer();
    const result = await wsConnectRaw('127.0.0.1', undefined);
    // The Host header will be 127.0.0.1:PORT which is in the allowlist
    expect(result.code).toBe(101);
  });

  it('accepts the exact IPv4 loopback Host and Origin the daemon binds', async () => {
    await startServer({ hostname: '127.0.0.2' });
    const result = await wsConnectRaw('127.0.0.1', `http://127.0.0.2:${port}`, {
      Host: `127.0.0.2:${port}`,
    });
    expect(result.code).toBe(101);
  });

  it.each([
    { port: 80, authority: 'localhost', scheme: 'http', expectedCode: 101 },
    { port: 80, authority: 'localhost', scheme: 'https', expectedCode: 403 },
    {
      port: 80,
      authority: '127.0.0.2',
      scheme: 'http',
      expectedCode: 101,
    },
    {
      port: 80,
      authority: '127.0.0.2',
      scheme: 'https',
      expectedCode: 403,
    },
    { port: 443, authority: 'localhost', scheme: 'https', expectedCode: 101 },
    { port: 443, authority: 'localhost', scheme: 'http', expectedCode: 403 },
    {
      port: 443,
      authority: '127.0.0.2',
      scheme: 'https',
      expectedCode: 101,
    },
    {
      port: 443,
      authority: '127.0.0.2',
      scheme: 'http',
      expectedCode: 403,
    },
  ])(
    'handles port-less $scheme://$authority on reported port $port with code $expectedCode',
    async ({ port: reportedLocalPort, authority, scheme, expectedCode }) => {
      await startServer({
        hostname: '127.0.0.2',
        reportedLocalPort,
      });
      const result = await wsConnectRaw(
        '127.0.0.1',
        `${scheme}://${authority}`,
        { Host: authority },
      );
      expect(result.code).toBe(expectedCode);
    },
  );

  // ── CSWSH origin check ─────────────────────────────────────────────
  it.each([
    ['http://qwen.test:4170', 'device-token', 101],
    ['http://qwen.test:4170', 'wrong', 401],
    ['http://evil.test', 'device-token', 403],
    ['https://qwen.test:4170', 'device-token', 403],
  ])(
    'checks non-loopback primary device access from %s with %s',
    async (origin, token, code) => {
      await startServer({
        hostname: '0.0.0.0',
        token: 'runtime-token',
        webShellToken: 'device-token',
      });
      const result = await wsConnectRaw('127.0.0.1', origin, {
        Host: 'qwen.test:4170',
        Authorization: `Bearer ${token}`,
      });
      expect(result.code).toBe(code);
    },
  );

  it.each([
    ['[fd00::1]:4170', 'http://[fd00::1]:4170', 101],
    ['[fd00::1]:4170', 'http://fd00::1:4170', 403],
    ['[fd00::1]:4170', 'http://[fd00::2]:4170', 403],
    // RFC 7230 §5.4: a browser omits the scheme-default port from Origin;
    // only the URL-parse normalization matches `Host: qwen.test:80` to it.
    ['qwen.test:80', 'http://qwen.test', 101],
    ['qwen.test:4170', 'http://qwen.test', 403],
  ])(
    'checks non-loopback primary device access with Host %s and origin %s',
    async (host, origin, code) => {
      await startServer({
        hostname: '0.0.0.0',
        token: 'runtime-token',
        webShellToken: 'device-token',
      });
      const result = await wsConnectRaw('127.0.0.1', origin, {
        Host: host,
        Authorization: 'Bearer device-token',
      });
      expect(result.code).toBe(code);
    },
  );

  it('applies the loopback Host allowlist on a short-spelled loopback bind', async () => {
    // `127.1` is the inet_aton short form Node binds as 127.0.0.1: the
    // listener is loopback, so a rebound Host/Origin pair must fail the
    // loopback allowlist even with a valid device credential — the bind must
    // not classify as an authenticated remote one.
    await startServer({
      hostname: '127.1',
      token: 'runtime-token',
      webShellToken: 'device-token',
    });
    const rebound = await wsConnectRaw('127.0.0.1', 'http://evil.test:4170', {
      Host: 'evil.test:4170',
      Authorization: 'Bearer device-token',
    });
    expect(rebound.code).toBe(403);
    const legit = await wsConnectRaw('127.0.0.1', `http://127.0.0.1:${port}`, {
      Authorization: 'Bearer device-token',
    });
    expect(legit.code).toBe(101);
  });

  it('applies the loopback Host allowlist on a token-less non-loopback bind', async () => {
    // A token-less daemon never classifies as an authenticated remote bind:
    // the upgrade carries no credential at all, so the rebound Host/Origin
    // pair must fail the loopback Host allowlist rather than pass an
    // "Origin agrees with Host" check.
    await startServer({ hostname: '0.0.0.0' });
    const rebound = await wsConnectRaw('127.0.0.1', 'http://evil.test:4170', {
      Host: 'evil.test:4170',
    });
    expect(rebound.code).toBe(403);
    const legit = await wsConnectRaw('127.0.0.1', `http://127.0.0.1:${port}`);
    expect(legit.code).toBe(101);
  });

  it('applies the loopback Host allowlist on a token-less specific non-loopback bind', async () => {
    await startServer({ hostname: '192.168.1.100' });
    const rebound = await wsConnectRaw('127.0.0.1', 'http://evil.test:4170', {
      Host: 'evil.test:4170',
    });
    expect(rebound.code).toBe(403);
    const legit = await wsConnectRaw('127.0.0.1', `http://127.0.0.1:${port}`);
    expect(legit.code).toBe(101);
  });

  it('rejects WS upgrade with cross-origin Origin header', async () => {
    await startServer();
    const result = await wsConnectRaw('127.0.0.1', 'https://evil.com');
    expect(result.code).toBe(403);
  });

  // The dedupe key is `category@address`, not the rendered reason. The reason
  // embeds client-controlled text, so a client that varies it must still be
  // throttled: both attempts fold into one key and only one line is written.
  it('throttles a client that varies the rejected origin', async () => {
    await startServer();
    const lines = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const before = lines().length;
      expect(
        (await wsConnectRaw('127.0.0.1', 'chrome-extension://aaaa')).code,
      ).toBe(403);
      expect(
        (await wsConnectRaw('127.0.0.1', 'chrome-extension://bbbb')).code,
      ).toBe(403);
      expect(lines().length - before).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs a repeated identical upgrade rejection once per window (#13966)', async () => {
    await startServer();
    const rejections = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    const before = rejections().length;

    for (let i = 0; i < 5; i++) {
      const result = await wsConnectRaw(
        '127.0.0.1',
        'chrome-extension://abcdefghijklmnop',
      );
      expect(result.code).toBe(403);
    }
    expect(rejections().length - before).toBe(1);
    expect(String(rejections().at(-1)![0])).toContain(
      'origin-not-allowed chrome-extension://abcdefghijklmnop',
    );

    // The key is the rejection category, not the rendered reason: a client
    // that varies the Origin would otherwise mint a fresh key per attempt and
    // never be throttled. The distinct detail is therefore folded into the
    // same window, but the next emitted line still names the attempt count.
    const otherOrigin = await wsConnectRaw('127.0.0.1', 'https://evil.com');
    expect(otherOrigin.code).toBe(403);
    expect(rejections().length - before).toBe(1);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      expect(
        (await wsConnectRaw('127.0.0.1', 'chrome-extension://abcdefghijklmnop'))
          .code,
      ).toBe(403);
      expect(rejections().length - before).toBe(2);
      expect(String(rejections().at(-1)![0])).toContain('suppressed=5 ');
      // The detail is still reported on the line that does get written.
      expect(String(rejections().at(-1)![0])).toContain(
        '"origin-not-allowed chrome-extension://abcdefghijklmnop"',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes a suppressed burst on dispose so the count is never lost', async () => {
    await startServer();
    const origin = 'chrome-extension://abcdefghijklmnop';
    const rejections = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    const before = rejections().length;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let i = 0; i < 5; i++) {
        expect((await wsConnectRaw('127.0.0.1', origin)).code).toBe(403);
      }
      // One line during the burst; the other four are only a count in memory.
      expect(rejections().length - before).toBe(1);
      acpHandle?.dispose();
      const shutdown = rejections().at(-1)!;
      expect(String(shutdown[0])).toContain('suppressed=4 ');
      expect(String(shutdown[0])).toContain('at shutdown');
      // Idempotent: a second dispose must not repeat the summary.
      acpHandle?.dispose();
      expect(rejections().length - before).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports how many distinct reasons a single key folded away', async () => {
    await startServer();
    const rejections = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    const before = rejections().length;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect(
        (await wsConnectRaw('127.0.0.1', 'chrome-extension://aaaa')).code,
      ).toBe(403);
      expect(
        (await wsConnectRaw('127.0.0.1', 'https://attacker.example')).code,
      ).toBe(403);
      expect(rejections().length - before).toBe(1);

      vi.setSystemTime(Date.now() + 61_000);
      expect(
        (await wsConnectRaw('127.0.0.1', 'chrome-extension://aaaa')).code,
      ).toBe(403);
      // The count says two reasons were folded in, so the one reason quoted
      // on the line cannot be read as the only caller of that key.
      expect(String(rejections().at(-1)![0])).toContain(
        'suppressed=1 reasons=2 ',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps the distinct reasons one key retains', async () => {
    await startServer();
    const rejections = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    const before = rejections().length;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Each attempt carries a distinct Origin, all folding onto one key; the
      // suppression must not retain every one of them.
      for (let i = 0; i < 40; i++) {
        expect(
          (await wsConnectRaw('127.0.0.1', `https://varied-${i}.example`)).code,
        ).toBe(403);
      }
      expect(rejections().length - before).toBe(1);

      vi.setSystemTime(Date.now() + 61_000);
      expect(
        (await wsConnectRaw('127.0.0.1', 'https://varied-final.example')).code,
      ).toBe(403);
      const line = String(rejections().at(-1)![0]);
      expect(line).toContain('suppressed=39 ');
      // The retained set is capped, and the freshly written line's reason is
      // what the next count carries — not one per attempt.
      expect(line).toMatch(/reasons=\d+ /);
      expect(Number(/reasons=(\d+)/.exec(line)![1])).toBeLessThanOrEqual(17);
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts the oldest key once the suppressed-key map is full', async () => {
    // 256 distinct rejected peers fill the map exactly; the 257th overflows it
    // and must evict the head of the insertion order. The replayed head then
    // logs (it is gone). The surviving last key does not, even though the
    // overflow removed exactly one entry.
    await startServer({ reportedRemoteAddressQueue: true });
    if (remoteAddressQueue === undefined) throw new Error('no queue');
    const queue = remoteAddressQueue;
    const origin = 'chrome-extension://abcdefghijklmnop';
    const rejections = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    const reject = () => wsConnectRaw('127.0.0.1', origin);
    const peer = (i: number) => `10.9.${i >> 8}.${i & 255}`;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = rejections().length;
      for (let i = 0; i < 257; i++) queue.push(peer(i));
      for (let i = 0; i < 257; i++) {
        expect((await reject()).code).toBe(403);
      }
      // Every attempt had its own key, so every one logged.
      expect(rejections().length - start).toBe(257);

      // The head was evicted by the 257th insert: replaying it logs.
      const before = rejections().length;
      queue.push(peer(0));
      expect((await reject()).code).toBe(403);
      expect(rejections().length - before).toBe(1);
      // The tail survived: replaying it inside the window is suppressed.
      queue.push(peer(256));
      expect((await reject()).code).toBe(403);
      expect(rejections().length - before).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-keys a re-logged entry to the tail of the eviction order', async () => {
    // A key that logs again must move to the end of the insertion order (the
    // delete-before-set re-insert). Otherwise it stays at the head and the next
    // overflow evicts the client that is retrying hardest, restarting its
    // window on every attempt and bringing the #13966 flood back for exactly
    // the retry loop this change targets.
    await startServer({ reportedRemoteAddressQueue: true });
    if (remoteAddressQueue === undefined) throw new Error('no queue');
    const queue = remoteAddressQueue;
    const origin = 'chrome-extension://abcdefghijklmnop';
    const rejections = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    const reject = () => wsConnectRaw('127.0.0.1', origin);
    const peer = (i: number) => `10.8.${i >> 8}.${i & 255}`;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Fill the map and let the window pass.
      for (let i = 0; i < 256; i++) queue.push(peer(i));
      for (let i = 0; i < 256; i++) {
        expect((await reject()).code).toBe(403);
      }
      vi.setSystemTime(Date.now() + 61_000);
      // Re-log the head key; with the re-insert it moves to the tail.
      queue.push(peer(0));
      expect((await reject()).code).toBe(403);
      // One overflow now evicts peer(1), the oldest, not peer(0).
      queue.push(peer(256));
      expect((await reject()).code).toBe(403);

      // peer(0) is still present: a replay inside this window is suppressed.
      const before = rejections().length;
      queue.push(peer(0));
      expect((await reject()).code).toBe(403);
      expect(rejections().length - before).toBe(0);
      // peer(1) was evicted: a replay logs.
      queue.push(peer(1));
      expect((await reject()).code).toBe(403);
      expect(rejections().length - before).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keys the throttle by listener so a LAN probe is not folded into primary', async () => {
    await startServer({
      token: 'runtime-token',
      localControlToken: 'pairing-token-123',
    });
    const rejections = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    const before = rejections().length;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // A wrong runtime bearer on the primary listener, ...
      expect(
        (
          await wsConnectRaw('127.0.0.1', `http://127.0.0.1:${port}`, {
            Authorization: 'Bearer wrong',
          })
        ).code,
      ).toBe(401);
      // ...and a wrong pairing token on the LAN listener within the same
      // window. One shared key would hide the second probe entirely.
      expect((await wsConnectLocalControl('also-wrong')).code).toBe(401);
      expect(rejections().length - before).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs an upgrade rejection again when the wall clock steps backwards', async () => {
    await startServer();
    const origin = 'chrome-extension://abcdefghijklmnop';
    const rejections = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect((await wsConnectRaw('127.0.0.1', origin)).code).toBe(403);
      const before = rejections().length;

      // A backwards NTP step makes `now - last` negative; without the clamp
      // that satisfies `< interval` and pins the key suppressed until wall
      // time catches back up.
      vi.setSystemTime(Date.now() - 120_000);
      expect((await wsConnectRaw('127.0.0.1', origin)).code).toBe(403);
      expect(rejections().length).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a client-supplied header from forging the suppressed count', async () => {
    await startServer();
    const origin = 'chrome-extension://abcdefghijklmnop';
    const rejections = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    const before = rejections().length;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect((await wsConnectRaw('127.0.0.1', origin)).code).toBe(403);
      // Header values may contain spaces and parentheses, so a client that
      // pastes the note's own shape into Origin must not be able to write it
      // into a log line that also carries the real count.
      // Same rejection category as the first attempt, so the two share a
      // throttle key and stay inside one window.
      const forged = await wsConnectRaw(
        '127.0.0.1',
        'chrome-extension://evil.test/(99999 similar suppressed since the last line)',
      );
      expect(forged.code).toBe(403);
      expect(rejections().length - before).toBe(1);

      vi.setSystemTime(Date.now() + 61_000);
      expect((await wsConnectRaw('127.0.0.1', origin)).code).toBe(403);
      const last = String(rejections().at(-1)![0]);
      expect(last).toContain('suppressed=1 ');
      expect(last).not.toContain('99999');
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs the same upgrade rejection again once the window elapses (#13966)', async () => {
    await startServer();
    const origin = 'chrome-extension://abcdefghijklmnop';
    const rejections = () =>
      stdioMocks.writeStderrLine.mock.calls.filter(([line]) =>
        String(line).includes('WebSocket upgrade rejected'),
      );
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect((await wsConnectRaw('127.0.0.1', origin)).code).toBe(403);
      const withinWindow = rejections().length;
      expect((await wsConnectRaw('127.0.0.1', origin)).code).toBe(403);
      expect(rejections()).toHaveLength(withinWindow);

      vi.setSystemTime(Date.now() + 61_000);
      expect((await wsConnectRaw('127.0.0.1', origin)).code).toBe(403);
      expect(rejections().length).toBeGreaterThan(withinWindow);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses Managed terminal upgrades on a non-primary listener', async () => {
    stdioMocks.writeStderrLine.mockClear();
    const forward = vi.fn();
    await startServer({
      localControlToken: 'pairing',
      managedTerminalUpgrade: { matches: () => true, forward },
    });
    const result = await wsConnectLocalControl(
      'pairing',
      {},
      '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1',
    );
    expect(result.code).toBe(403);
    expect(forward).not.toHaveBeenCalled();
    expect(stdioMocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('managed-terminal-primary-loopback-required'),
    );
  });

  it('refuses Managed terminal upgrades on a non-loopback socket when bound to loopback', async () => {
    stdioMocks.writeStderrLine.mockClear();
    const forward = vi.fn();
    await startServer({
      hostname: '127.0.0.1',
      token: 'runtime-token',
      webShellToken: 'device-token',
      reportedRemoteAddress: '203.0.113.10',
      managedTerminalUpgrade: { matches: () => true, forward },
    });
    const result = await wsConnectRaw(
      '127.0.0.1',
      undefined,
      { Authorization: 'Bearer device-token' },
      '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1',
    );
    expect(result.code).toBe(403);
    expect(forward).not.toHaveBeenCalled();
    expect(stdioMocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('managed-terminal-primary-loopback-required'),
    );
  });

  it('leaves ordinary ACP and near-miss terminal paths outside the Managed relay', async () => {
    const forward = vi.fn();
    await startServer({
      managedTerminalUpgrade: {
        matches: isManagedTerminalUpgradePath,
        forward,
      },
    });
    const acp = await wsConnectRaw('127.0.0.1', undefined);
    expect(acp.code).toBe(101);
    expect(forward).not.toHaveBeenCalled();
    const nearMiss = await wsConnectRaw(
      '127.0.0.1',
      undefined,
      {},
      '/api/agent/web-shell/v1/sessions/sess-1/terminal/',
    );
    expect(nearMiss.code).not.toBe(101);
    expect(forward).not.toHaveBeenCalled();
  });

  it('keeps the Managed terminal Host allowlist on loopback binds', async () => {
    const forwarded: string[] = [];
    await startServer({
      hostname: '127.0.0.1',
      token: 'runtime-token',
      managedTerminalUpgrade: {
        matches: isManagedTerminalUpgradePath,
        forward: (request, socket) => {
          forwarded.push(request.url ?? '');
          socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        },
      },
    });
    const rejected = await rawTerminalUpgrade(
      '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1',
      'attacker.invalid',
    );
    expect(rejected.statusLine).toBe('HTTP/1.1 403 Forbidden');
    expect(forwarded).toEqual([]);
    const accepted = await rawTerminalUpgrade(
      '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1',
    );
    expect(accepted.statusLine).toBe('HTTP/1.1 101 Switching Protocols');
    expect(forwarded).toEqual([
      '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1',
    ]);
  });

  it('rejects dot-only Managed terminal selectors while preserving ordinary dotted selectors', async () => {
    const forwarded: string[] = [];
    await startServer({
      managedTerminalUpgrade: {
        matches: isManagedTerminalUpgradePath,
        forward: (request, socket) => {
          forwarded.push(request.url ?? '');
          socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        },
      },
    });
    for (const session of ['sess-1', 'tenant.v1']) {
      const result = await rawTerminalUpgrade(
        `/api/agent/web-shell/v1/sessions/${session}/terminal?terminalId=t1&replay=1`,
      );
      expect(result.statusLine).toBe('HTTP/1.1 101 Switching Protocols');
      expect(result.clientError).toBeUndefined();
    }
    for (const selector of ['.', '..']) {
      const result = await rawTerminalUpgrade(
        `/api/agent/web-shell/v1/sessions/${selector}/terminal?terminalId=t1&replay=1`,
      );
      expect(result.statusLine).not.toContain('101');
    }
    expect(forwarded).toEqual([
      '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1',
      '/api/agent/web-shell/v1/sessions/tenant.v1/terminal?terminalId=t1&replay=1',
    ]);
  });

  it("rejects cross-origin WS upgrade even when allow-origin '*' is configured", async () => {
    await startServer({
      token: 'secret-token-123',
      allowedOrigins: { allowAny: true, origins: new Set() },
    });
    const result = await wsConnectRaw('127.0.0.1', 'https://evil.com', {
      Authorization: 'Bearer secret-token-123',
    });
    expect(result.code).toBe(403);
  });

  it('allows WS upgrade from an explicitly allowlisted extension origin', async () => {
    await startServer({
      token: 'secret-token-123',
      allowedOrigins: {
        allowAny: false,
        origins: new Set(['chrome-extension://abcdefghijklmnop']),
      },
    });
    const result = await wsConnectRaw(
      '127.0.0.1',
      'chrome-extension://abcdefghijklmnop',
      { Authorization: 'Bearer secret-token-123' },
    );
    expect(result.code).toBe(101);
  });

  it('allows a WS upgrade from a loopback port wildcard origin', async () => {
    await startServer({
      token: 'secret-token-123',
      allowedOrigins: parseAllowOriginPatterns(['http://127.0.0.1:*']),
    });
    const wildcard = await wsConnectRaw('127.0.0.1', 'http://127.0.0.1:54321', {
      Authorization: 'Bearer secret-token-123',
    });
    expect(wildcard.code).toBe(101);
    for (const origin of [
      'https://evil.com',
      'http://localhost:54321',
      'https://127.0.0.1:54321',
    ]) {
      const foreign = await wsConnectRaw('127.0.0.1', origin, {
        Authorization: 'Bearer secret-token-123',
      });
      expect(foreign.code).toBe(403);
    }
  });

  it('does not register chrome-devtools MCP without an explicit CDP MCP command', async () => {
    delete process.env['QWEN_CDP_MCP_COMMAND'];
    stdioMocks.writeStderrLine.mockClear();
    await startServer({ cdpTunnelOverWs: true });
    const ws = await wsConnect();
    await initializeCdpBridge(ws);

    await yieldImmediate();
    expect(bridge.runtimeMcpAdds).toHaveLength(0);
    expect(bridge.runtimeMcpRemoves).toHaveLength(0);
    expect(stdioMocks.writeStderrLine).toHaveBeenCalledWith(
      'qwen serve: set QWEN_CDP_MCP_COMMAND to enable browser automation MCP (no adapter is bundled)',
    );

    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
  });

  it('treats a whitespace-only CDP MCP command as unset', async () => {
    process.env['QWEN_CDP_MCP_COMMAND'] = '   ';
    stdioMocks.writeStderrLine.mockClear();
    await startServer({ cdpTunnelOverWs: true });
    const ws = await wsConnect();
    await initializeCdpBridge(ws);

    await yieldImmediate();
    expect(bridge.runtimeMcpAdds).toHaveLength(0);
    expect(stdioMocks.writeStderrLine).toHaveBeenCalledWith(
      'qwen serve: set QWEN_CDP_MCP_COMMAND to enable browser automation MCP (no adapter is bundled)',
    );

    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
  });

  it('dynamically registers chrome-devtools MCP for an active CDP bridge', async () => {
    enableCdpMcpCommand();
    await startServer({ cdpTunnelOverWs: true });
    const ws = await wsConnect();
    await initializeCdpBridge(ws);

    await vi.waitFor(() => expect(bridge.runtimeMcpAdds).toHaveLength(1));
    expect(bridge.runtimeMcpAdds[0]).toMatchObject({
      name: 'chrome-devtools',
      originatorClientId: expect.any(String),
    });
    expect(bridge.runtimeMcpAdds[0]?.config).toMatchObject({
      command: process.execPath,
      args: expect.arrayContaining([
        '--wsEndpoint',
        `ws://127.0.0.1:${port}/cdp`,
      ]),
    });

    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
    await vi.waitFor(() => expect(bridge.runtimeMcpRemoves).toHaveLength(1));
    expect(bridge.runtimeMcpRemoves[0]).toMatchObject({
      name: 'chrome-devtools',
      originatorClientId: bridge.runtimeMcpAdds[0]?.originatorClientId,
    });
  });

  it('passes a custom CDP MCP command through to the runtime config', async () => {
    process.env['QWEN_CDP_MCP_COMMAND'] = '/opt/process/cdp-adapter';
    await startServer({
      cdpTunnelOverWs: true,
      daemonEnv: { QWEN_CDP_MCP_COMMAND: '/opt/custom/cdp-adapter' },
    });
    const ws = await wsConnect();
    await initializeCdpBridge(ws);

    await vi.waitFor(() => expect(bridge.runtimeMcpAdds).toHaveLength(1));
    expect(bridge.runtimeMcpAdds[0]?.config).toMatchObject({
      command: '/opt/custom/cdp-adapter',
    });

    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
  });

  it('keeps chrome-devtools MCP registered while a replacement CDP bridge is active', async () => {
    enableCdpMcpCommand();
    await startServer({ cdpTunnelOverWs: true });
    const first = await wsConnect();
    await initializeCdpBridge(first, 1);
    await vi.waitFor(() => expect(bridge.runtimeMcpAdds).toHaveLength(1));

    const second = await wsConnect();
    await initializeCdpBridge(second, 2);

    first.close();
    await new Promise<void>((resolve) => first.once('close', () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bridge.runtimeMcpRemoves).toHaveLength(0);

    second.close();
    await new Promise<void>((resolve) => second.once('close', () => resolve()));
    await vi.waitFor(() => expect(bridge.runtimeMcpRemoves).toHaveLength(1));
    expect(bridge.runtimeMcpRemoves[0]).toMatchObject({
      name: 'chrome-devtools',
      originatorClientId: expect.any(String),
    });
  });

  it('removes chrome-devtools MCP when settings already define it', async () => {
    enableCdpMcpCommand();
    stdioMocks.writeStderrLine.mockClear();
    await startServer({ cdpTunnelOverWs: true });
    bridge.runtimeMcpAddResult = { shadowedSettings: true };
    const ws = await wsConnect();
    await initializeCdpBridge(ws);

    await vi.waitFor(() => expect(bridge.runtimeMcpRemoves).toHaveLength(1));
    expect(bridge.runtimeMcpRemoves[0]).toMatchObject({
      name: 'chrome-devtools',
      originatorClientId: bridge.runtimeMcpAdds[0]?.originatorClientId,
    });
    expect(stdioMocks.writeStderrLine).toHaveBeenCalledWith(
      'qwen serve: chrome-devtools runtime MCP skipped because settings already define it',
    );
    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
  });

  it('retries chrome-devtools MCP registration after a skipped result', async () => {
    enableCdpMcpCommand();
    stdioMocks.writeStderrLine.mockClear();
    await startServer({ cdpTunnelOverWs: true });
    bridge.runtimeMcpAddResult = {
      skipped: true,
      reason: 'budget_exceeded',
    };

    const first = await wsConnect();
    await initializeCdpBridge(first, 1);

    await vi.waitFor(() => expect(bridge.runtimeMcpAdds).toHaveLength(1));
    expect(bridge.runtimeMcpRemoves).toHaveLength(0);
    expect(stdioMocks.writeStderrLine).toHaveBeenCalledWith(
      'qwen serve: chrome-devtools runtime MCP skipped: budget_exceeded',
    );

    bridge.runtimeMcpAddResult = {};
    const second = await wsConnect();
    await initializeCdpBridge(second, 2);

    await vi.waitFor(() => expect(bridge.runtimeMcpAdds).toHaveLength(2));
    second.close();
    await new Promise<void>((resolve) => second.once('close', () => resolve()));
    await vi.waitFor(() => expect(bridge.runtimeMcpRemoves).toHaveLength(1));
    first.close();
    await new Promise<void>((resolve) => first.once('close', () => resolve()));
  });

  it('removes chrome-devtools MCP if the CDP bridge disconnects during registration', async () => {
    enableCdpMcpCommand();
    await startServer({ cdpTunnelOverWs: true });
    let releaseAdd: (() => void) | undefined;
    bridge.runtimeMcpBeforeAddResolve = () =>
      new Promise<void>((resolve) => {
        releaseAdd = resolve;
      });

    const ws = await wsConnect();
    await initializeCdpBridge(ws);
    await vi.waitFor(() => expect(bridge.runtimeMcpAdds).toHaveLength(1));
    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
    releaseAdd?.();

    await vi.waitFor(() => expect(bridge.runtimeMcpRemoves).toHaveLength(1));
    expect(bridge.runtimeMcpRemoves[0]).toMatchObject({
      name: 'chrome-devtools',
      originatorClientId: bridge.runtimeMcpAdds[0]?.originatorClientId,
    });
  });

  it('retries chrome-devtools MCP registration after add failure', async () => {
    enableCdpMcpCommand();
    stdioMocks.writeStderrLine.mockClear();
    await startServer({ cdpTunnelOverWs: true });
    bridge.runtimeMcpAddError = new Error('add failed');
    const first = await wsConnect();
    await initializeCdpBridge(first, 1);

    await vi.waitFor(() => {
      expect(stdioMocks.writeStderrLine).toHaveBeenCalledWith(
        'qwen serve: failed to add chrome-devtools runtime MCP: add failed',
      );
    });

    bridge.runtimeMcpAddError = undefined;
    const second = await wsConnect();
    await initializeCdpBridge(second, 2);

    await vi.waitFor(() => expect(bridge.runtimeMcpAdds).toHaveLength(2));
    second.close();
    await new Promise<void>((resolve) => second.once('close', () => resolve()));
    await vi.waitFor(() => expect(bridge.runtimeMcpRemoves).toHaveLength(1));
    first.close();
    await new Promise<void>((resolve) => first.once('close', () => resolve()));
  });

  it('retries chrome-devtools MCP registration while the ACP channel is unavailable', async () => {
    enableCdpMcpCommand();
    stdioMocks.writeStderrLine.mockClear();
    await startServer({ cdpTunnelOverWs: true });
    bridge.runtimeMcpAddError = Object.assign(new Error('no channel'), {
      data: { errorKind: 'acp_channel_unavailable' },
    });

    const ws = await wsConnect();
    await initializeCdpBridge(ws);

    await vi.waitFor(() => expect(bridge.runtimeMcpAdds).toHaveLength(2), {
      timeout: 1_500,
    });
    bridge.runtimeMcpAddError = undefined;

    await vi.waitFor(() => expect(bridge.runtimeMcpAdds).toHaveLength(3), {
      timeout: 1_500,
    });
    expect(stdioMocks.writeStderrLine).not.toHaveBeenCalledWith(
      expect.stringContaining('failed to add chrome-devtools runtime MCP'),
    );

    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
    await vi.waitFor(() => expect(bridge.runtimeMcpRemoves).toHaveLength(1));
  });

  it('stops retrying chrome-devtools MCP registration after ACP channel retry exhaustion', async () => {
    enableCdpMcpCommand();
    stdioMocks.writeStderrLine.mockClear();
    await startServer({ cdpTunnelOverWs: true });
    bridge.runtimeMcpAddError = Object.assign(new Error('no channel'), {
      data: { errorKind: 'acp_channel_unavailable' },
    });

    const ws = await wsConnect();
    await initializeCdpBridge(ws);

    await vi.waitFor(
      () => {
        expect(stdioMocks.writeStderrLine).toHaveBeenCalledWith(
          'qwen serve: failed to add chrome-devtools runtime MCP: no channel',
        );
      },
      { timeout: 7_000 },
    );
    expect(bridge.runtimeMcpAdds).toHaveLength(21);

    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
  }, 10_000);

  it('skips chrome-devtools MCP registration when /cdp requires auth', async () => {
    enableCdpMcpCommand();
    stdioMocks.writeStderrLine.mockClear();
    await startServer({
      cdpTunnelOverWs: true,
      token: 'secret-token-123',
    });
    const ws = await wsConnect({
      headers: { Authorization: 'Bearer secret-token-123' },
    });
    await initializeCdpBridge(ws);

    expect(bridge.runtimeMcpAdds).toHaveLength(0);
    expect(stdioMocks.writeStderrLine).toHaveBeenCalledWith(
      'qwen serve: chrome-devtools runtime MCP skipped because /cdp requires bearer auth',
    );
    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
  });

  it('rejects WS upgrade with a loopback Origin header on a different port', async () => {
    await startServer();
    const result = await wsConnectRaw('127.0.0.1', 'http://localhost:3000');
    expect(result.code).toBe(403);
  });

  it('allows WS upgrade with a loopback Origin header on the daemon port', async () => {
    await startServer();
    const result = await wsConnectRaw('127.0.0.1', `http://localhost:${port}`);
    expect(result.code).toBe(101);
  });

  // ── Bearer token auth ──────────────────────────────────────────────
  it('rejects WS upgrade without token when token is configured', async () => {
    await startServer({ token: 'secret-token-123' });
    const result = await wsConnectRaw('127.0.0.1');
    expect(result.code).toBe(401);
  });

  it('rejects WS upgrade with wrong token', async () => {
    await startServer({ token: 'secret-token-123' });
    const result = await new Promise<{ code: number }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, {
        headers: { Authorization: 'Bearer wrong-token' },
        handshakeTimeout: 2000,
      });
      ws.once('open', () => {
        ws.close();
        resolve({ code: 101 });
      });
      ws.once('unexpected-response', (_req, res) =>
        resolve({ code: res.statusCode ?? 0 }),
      );
      ws.once('error', () => resolve({ code: 0 }));
    });
    expect(result.code).toBe(401);
  });

  it('allows WS upgrade with correct token', async () => {
    await startServer({ token: 'secret-token-123' });
    const ws = await wsConnect({
      headers: { Authorization: 'Bearer secret-token-123' },
    });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  // ── Bearer token via Sec-WebSocket-Protocol (browser clients) ──────
  // Browsers can't set an Authorization header on a WebSocket, so the token
  // rides in a `qwen-bearer.<base64url(token)>` subprotocol that the upgrade
  // listener decodes (extractUpgradeBearer). Matches the web-shell encoder.
  function bearerProto(token: string): string {
    return `qwen-bearer.${Buffer.from(token).toString('base64url')}`;
  }
  // Non-secret marker the web-shell offers alongside the bearer subprotocol so
  // the daemon can select it (never the secret) and the handshake completes.
  const WS_AUTH_SUBPROTOCOL = 'qwen-ws';

  it('accepts the pairing token and advertised Origin only on the LAN listener', async () => {
    await startServer({
      token: 'runtime-token',
      localControlToken: 'pairing-token',
    });

    const paired = await wsConnectLocalControl('pairing-token');
    expect(paired.code).toBe(101);
    paired.socket?.terminate();

    expect((await wsConnectLocalControl('runtime-token')).code).toBe(401);
    expect(
      (
        await wsConnectLocalControl('pairing-token', {
          Origin: 'http://evil.example',
        })
      ).code,
    ).toBe(403);
    expect(
      (
        await wsConnectLocalControl('pairing-token', {
          Host: 'evil.example',
        })
      ).code,
    ).toBe(403);
  });

  it('uses remote listener origins and credentials without changing primary access', async () => {
    await startServer({ token: 'operator', localControlToken: 'pairing' });
    credentialStore!.setRemoteToken('remote-token');
    const origin = `http://127.0.0.1:${lanPort}`;
    tagListener(lanServer!, {
      kind: 'remote-access',
      authority: `127.0.0.1:${lanPort}`,
      origin,
      allowedOrigins: {
        allows: (candidate) => candidate === 'http://localhost:5273',
      },
    });
    const accepted = await wsConnectLocalControl('remote-token', {
      Origin: 'http://localhost:5273',
    });
    expect(accepted.code).toBe(101);
    const closed = new Promise<void>((resolve) =>
      accepted.socket!.once('close', () => resolve()),
    );
    expect(
      (
        await wsConnectLocalControl('operator', {
          Origin: 'http://localhost:5273',
        })
      ).code,
    ).toBe(401);
    expect(
      (await wsConnectLocalControl('remote-token', { Origin: origin })).code,
    ).toBe(403);
    const primary = await wsConnect({
      headers: { Authorization: 'Bearer operator' },
    });
    acpHandle!.detachServer(lanServer!);
    await closed;
    expect(primary.readyState).toBe(WebSocket.OPEN);
    primary.terminate();
  });

  it('terminates LAN WebSockets when their listener is detached', async () => {
    await startServer({ localControlToken: 'pairing-token' });
    const paired = await wsConnectLocalControl('pairing-token');
    expect(paired.code).toBe(101);

    // The detach must be SELECTIVE: a client on the primary listener (the
    // operator's own loopback Web Shell / desktop session) stays connected
    // while only the LAN (phone) sockets are cut.
    const primary = await wsConnect();
    expect(primary.readyState).toBe(WebSocket.OPEN);

    const closed = new Promise<void>((resolve) =>
      paired.socket!.once('close', () => resolve()),
    );
    acpHandle!.detachServer(lanServer!);
    await closed;
    expect(paired.socket!.readyState).toBe(WebSocket.CLOSED);
    expect(primary.readyState).toBe(WebSocket.OPEN);
    primary.close();
  });

  function wsConnectWithSubprotocols(
    protocols: string[],
  ): Promise<{ code: number; protocol: string }> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, protocols, {
        handshakeTimeout: 2000,
      });
      ws.once('open', () => {
        const { protocol } = ws;
        ws.close();
        resolve({ code: 101, protocol });
      });
      ws.once('unexpected-response', (_req, res) =>
        resolve({ code: res.statusCode ?? 0, protocol: '' }),
      );
      ws.once('error', () => resolve({ code: 0, protocol: '' }));
    });
  }

  it('falls back to bearer subprotocol when Authorization bearer is empty', async () => {
    await startServer({ token: 'secret-token-123' });
    const result = await new Promise<{ code: number }>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/acp`,
        [WS_AUTH_SUBPROTOCOL, bearerProto('secret-token-123')],
        {
          headers: { Authorization: 'Bearer ' },
          handshakeTimeout: 2000,
        },
      );
      ws.once('open', () => {
        ws.close();
        resolve({ code: 101 });
      });
      ws.once('unexpected-response', (_req, res) =>
        resolve({ code: res.statusCode ?? 0 }),
      );
      ws.once('error', () => resolve({ code: 0 }));
    });
    expect(result.code).toBe(101);
  });

  it('never echoes the secret subprotocol back in the handshake', async () => {
    await startServer({ token: 'secret-token-123' });
    const result = await wsConnectWithSubprotocols([
      WS_AUTH_SUBPROTOCOL,
      bearerProto('secret-token-123'),
    ]);
    expect(result.code).toBe(101);
    // The daemon selects the non-secret marker, never the bearer value.
    expect(result.protocol).toBe(WS_AUTH_SUBPROTOCOL);
    expect(result.protocol).not.toContain('qwen-bearer.');
  });

  it('selects a non-secret subprotocol, never the bearer one', async () => {
    await startServer({ token: 'secret-token-123' });
    const result = await wsConnectWithSubprotocols([
      'acp.v1',
      bearerProto('secret-token-123'),
    ]);
    expect(result.code).toBe(101);
    expect(result.protocol).toBe('acp.v1');
  });

  it('rejects WS upgrade with a wrong token in the subprotocol', async () => {
    await startServer({ token: 'secret-token-123' });
    const result = await wsConnectWithSubprotocols([
      WS_AUTH_SUBPROTOCOL,
      bearerProto('wrong-token'),
    ]);
    expect(result.code).toBe(401);
  });

  it('rejects WS upgrade with a malformed bearer subprotocol', async () => {
    await startServer({ token: 'secret-token-123' });
    // `----` is a valid subprotocol token but decodes to garbage bytes (not the
    // token) — exercises the non-throwing decode + constant-time mismatch path.
    const result = await wsConnectWithSubprotocols([
      WS_AUTH_SUBPROTOCOL,
      'qwen-bearer.----',
    ]);
    expect(result.code).toBe(401);
  });

  it('ignores the subprotocol on a no-token loopback daemon', async () => {
    await startServer();
    const result = await wsConnectWithSubprotocols([
      WS_AUTH_SUBPROTOCOL,
      bearerProto('anything'),
    ]);
    expect(result.code).toBe(101);
  });

  // ── maxPayload ─────────────────────────────────────────────────────
  it('closes WS on oversized frame (>10MB)', async () => {
    await startServer();
    const ws = await wsConnect();
    const closed = new Promise<number>((resolve) => {
      ws.once('close', (code) => resolve(code));
      ws.once('error', () => {});
    });
    try {
      ws.send('x'.repeat(10 * 1024 * 1024 + 1));
    } catch {
      // ws may throw synchronously for oversized payloads
    }
    const code = await closed;
    expect(code).toBe(1009); // 1009 = message too big
  });

  // ── Initialize timeout ─────────────────────────────────────────────
  it('requires initialize as first message', async () => {
    await startServer();
    const ws = await wsConnect();
    const reply = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'session/new',
      params: {},
    });
    expect(reply).toMatchObject({ error: { code: -32600 } });
    ws.close();
  });

  // ── Message serialization ──────────────────────────────────────────
  it('serializes concurrent WS messages (no race)', async () => {
    await startServer();
    const ws = await wsConnect();
    // Initialize first
    const initReply = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    expect(initReply).toMatchObject({ result: { protocolVersion: 1 } });
    // Send two messages rapidly — both should succeed without race
    const replies: unknown[] = [];
    const done = new Promise<void>((resolve) => {
      ws.on('message', (data) => {
        replies.push(JSON.parse(data.toString()));
        if (replies.length >= 2) resolve();
      });
    });
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: {},
      }),
    );
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/list',
        params: {},
      }),
    );
    await done;
    const ids = replies.map((r) => (r as { id: number }).id).sort();
    expect(ids).toEqual([2, 3]);
    ws.close();
  });

  // ── Rate limiter ───────────────────────────────────────────────────
  it('enforces rate limits on WS messages', async () => {
    let callCount = 0;
    await startServer({
      checkRate: () => {
        callCount++;
        return callCount <= 2;
      },
    });
    const ws = await wsConnect();
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    // First two post-init messages should pass
    const r1 = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/list',
      params: {},
    });
    expect(r1).toMatchObject({ id: 2 });
    const r2 = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/list',
      params: {},
    });
    expect(r2).toMatchObject({ id: 3 });
    // Third should be rate-limited
    const r3 = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 4,
      method: 'session/list',
      params: {},
    });
    expect(r3).toMatchObject({ error: { message: 'Rate limit exceeded' } });
    ws.close();
  });

  it('classifies _qwen/workspace/trust as a WS read method', async () => {
    const tiers: string[] = [];
    await startServer({
      checkRate: (_key, tier) => {
        tiers.push(tier);
        return true;
      },
    });
    const ws = await wsConnect();
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    const res = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/trust',
      params: {},
    });

    expect(res).toMatchObject({ id: 2, result: { v: 1 } });
    expect(tiers).toEqual(['read']);
    ws.close();
  });

  it('classifies session definition reads as WS read methods', async () => {
    const tiers: string[] = [];
    await startServer({
      checkRate: (_key, tier) => {
        tiers.push(tier);
        return true;
      },
    });
    const ws = await wsConnect();
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/session/attachments',
      params: { sessionId: 'session-1' },
    });
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 3,
      method: '_qwen/session/saved_workflow',
      params: { sessionId: 'missing-session', name: 'deep-review' },
    });

    expect(tiers).toEqual(['read', 'read']);
    ws.close();
  });

  it('classifies _qwen/workspace/trust/request as a WS mutation method', async () => {
    const tiers: string[] = [];
    await startServer({
      checkRate: (_key, tier) => {
        tiers.push(tier);
        return true;
      },
    });
    const ws = await wsConnect();
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    const res = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/trust/request',
      params: { desiredState: 'untrusted' },
    });

    expect(res).toMatchObject({
      id: 2,
      result: { accepted: true, desiredState: 'untrusted' },
    });
    expect(tiers).toEqual(['mutation']);
    ws.close();
  });

  it('classifies _qwen/workspace/trust/grant as a WS mutation method', async () => {
    const tiers: string[] = [];
    await startServer({
      checkRate: (_key, tier) => {
        tiers.push(tier);
        return true;
      },
    });
    const ws = await wsConnect();
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    const res = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/trust/grant',
      params: {},
    });

    expect(res).toMatchObject({
      id: 2,
      result: { effective: { state: 'trusted' } },
    });
    expect(tiers).toEqual(['mutation']);
    ws.close();
  });

  it('classifies _qwen/workspace/permissions as a WS read method', async () => {
    const tiers: string[] = [];
    await startServer({
      checkRate: (_key, tier) => {
        tiers.push(tier);
        return true;
      },
    });
    const ws = await wsConnect();
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    const res = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/permissions',
      params: {},
    });

    expect(res).toMatchObject({ id: 2, result: { v: 1 } });
    expect(tiers).toEqual(['read']);
    ws.close();
  });

  it('classifies _qwen/workspace/permissions/set as a WS mutation method', async () => {
    const tiers: string[] = [];
    await startServer({
      checkRate: (_key, tier) => {
        tiers.push(tier);
        return true;
      },
    });
    const ws = await wsConnect();
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    const res = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/permissions/set',
      params: {
        scope: 'workspace',
        ruleType: 'deny',
        rules: ['Read(.env)'],
      },
    });

    expect(res).toMatchObject({
      id: 2,
      result: { merged: { deny: ['Read(.env)'] } },
    });
    expect(tiers).toEqual(['mutation']);
    ws.close();
  });

  it('classifies _qwen/workspace/voice as a WS read method', async () => {
    const tiers: string[] = [];
    await startServer({
      checkRate: (_key, tier) => {
        tiers.push(tier);
        return true;
      },
    });
    const ws = await wsConnect();
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    const res = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/voice',
      params: {},
    });

    expect(res).toMatchObject({ id: 2, result: { v: 1 } });
    expect(tiers).toEqual(['read']);
    ws.close();
  });

  it('classifies _qwen/workspace/voice/set as a WS mutation method', async () => {
    const tiers: string[] = [];
    await startServer({
      checkRate: (_key, tier) => {
        tiers.push(tier);
        return true;
      },
    });
    const ws = await wsConnect();
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    const res = await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/voice/set',
      params: { enabled: false },
    });

    expect(res).toMatchObject({
      id: 2,
      result: { enabled: false },
    });
    expect(tiers).toEqual(['mutation']);
    ws.close();
  });

  it('classifies _qwen/workspace/setup-github as a WS mutation method', async () => {
    const tiers: string[] = [];
    await startServer({
      checkRate: (_key, tier) => {
        tiers.push(tier);
        return true;
      },
    });
    const ws = await wsConnect();
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    await sendRpc(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/setup-github',
      params: { consent: true },
    });

    expect(tiers).toEqual(['mutation']);
    ws.close();
  });
});
