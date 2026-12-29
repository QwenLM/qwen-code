/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import type { InboxModelRoute } from './conversation-model.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRegistry,
} from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { mkColdChats, mkSum } from './inbox-fixtures.test-helper.js';
import { createInboxRestrictedAdmission } from './restricted-admission.js';
import {
  createInboxRestrictedRuntime,
  type InboxRestrictedRuntimeDeps,
} from './restricted-runtime.js';
import type { RestrictedThreadConnection } from './restricted-thread.js';
import { createInboxRestrictedTurns } from './restricted-turn.js';

export function validUserSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    security: { auth: { selectedType: AuthType.USE_OPENAI } },
    model: { name: 'qwen-test' },
    modelProviders: {
      openai: [
        {
          id: 'qwen-test',
          baseUrl: 'http://127.0.0.1:43210/v1',
          envKey: 'INBOX_KEY',
          generationConfig: { contextWindowSize: 32768 },
        },
      ],
    },
    ...overrides,
  };
}

export function validAgentSettings(
  workspaceId: string,
  overrides: Partial<InboxAgentSettings> = {},
): InboxAgentSettings {
  return {
    ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
    mode: 'automatic',
    workspaceIds: [workspaceId],
    modelServiceId: 'openai:qwen-test',
    session: {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      strategy: 'new_per_case',
      allowCreate: true,
      useWorktree: false,
    },
    ...overrides,
  };
}

export interface FakeHandle {
  sessionId: string;
  sourceId: string;
  restore: boolean;
  busy: boolean;
  closed: boolean;
  homeDir: string;
  close: ReturnType<typeof vi.fn>;
  conn: RestrictedThreadConnection;
  finish: () => void;
}

export async function createRuntimeFixture(
  opts: {
    maxConcurrentThreads?: number;
    idleTimeoutMs?: number;
    connectImpl?: InboxRestrictedRuntimeDeps['connect'];
    listModelRoutes?: () => readonly InboxModelRoute[];
    onModelRouteHealth?: InboxRestrictedRuntimeDeps['onModelRouteHealth'];
  } = {},
) {
  const sessions: BridgeSessionSummary[] = [];
  const f = await mkColdChats('restricted-rt-', {
    sessions,
    bridge: {
      hasSessionOrPendingRegistration: (id: string) =>
        sessions.some((s) => s.sessionId === id),
      reservePrivateSession: vi.fn(),
    },
  });
  onTestFinished(() => rm(f.base, { recursive: true, force: true }));

  const stateDir = join(f.base, 'state');
  mkdirSync(stateDir, { mode: 0o700 });
  const bundle = join(f.base, 'cli.js');
  writeFileSync(bundle, '// fake bundle\n');

  const guard = createWorkspaceGenerationGuard();
  Object.assign(f.rt, { generationGuard: guard });
  const workspaceId = f.rt.workspaceId;

  let managedState: 'active' | 'draining' | undefined = 'active';
  const registry = {
    primary: f.rt,
    list: () => [f.rt],
    getByWorkspaceId: (id: string) => (id === workspaceId ? f.rt : undefined),
    getManagedEntryByWorkspaceId: (id: string) =>
      id === workspaceId && managedState
        ? {
            state: managedState,
            current: { runtime: f.rt, guard },
          }
        : undefined,
    resolveLiveSessionOwner: (id: string) =>
      sessions.some((s) => s.sessionId === id)
        ? { kind: 'found' as const, runtime: f.rt }
        : { kind: 'not_found' as const },
  } as unknown as WorkspaceRegistry;

  let agentSettings = validAgentSettings(workspaceId);
  let userSettings = validUserSettings();
  let env: Record<string, string | undefined> = { INBOX_KEY: 'sk-user-only' };
  let closing = false;
  let aot = false;
  let cliPath = bundle;

  const ids = createRequestedSessionIdAdmission({
    archiveCoordinator: new SessionArchiveCoordinator(),
    getBridges: () => [f.rt.bridge],
    getPersistenceTargets: () => [
      {
        workspaceCwd: f.ws,
        runtimeBaseDir: f.rt.sessionRuntimeBaseDir,
      },
    ],
  });
  const handles: FakeHandle[] = [];
  const turns = createInboxRestrictedTurns(registry, stateDir);

  const defaultConnect: NonNullable<
    InboxRestrictedRuntimeDeps['connect']
  > = async (
    options,
    runtime,
    sessionId,
    sourceId,
    restore,
    guardFn,
    signal,
  ) => {
    guardFn();
    if (signal?.aborted) throw new Error('aborted');
    options.inheritedModel(runtime);
    const homeDir = mkdtempSync(join(stateDir, 'worker-'));
    if (!restore) {
      await f.write(
        `${sessionId}.jsonl`,
        JSON.stringify({
          sessionId,
          cwd: f.ws,
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'inbox-agent', sourceId },
        }) + '\n',
      );
    }
    sessions.push(
      mkSum({
        sessionId,
        workspaceCwd: f.ws,
        sourceType: 'inbox-agent',
        sourceId,
      }),
    );
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const rec: FakeHandle = {
      sessionId,
      sourceId,
      restore,
      busy: false,
      closed: false,
      homeDir,
      finish: () => {
        if (rec.closed) return;
        rec.closed = true;
        const idx = sessions.findIndex((s) => s.sessionId === sessionId);
        if (idx >= 0) sessions.splice(idx, 1);
        rmSync(homeDir, { recursive: true, force: true });
        resolveExit();
      },
      close: vi.fn(async () => {
        rec.finish();
      }),
      conn: undefined as unknown as RestrictedThreadConnection,
    };
    rec.conn = {
      close: rec.close,
      exited,
      isBusy: () => rec.busy,
      isClosed: () => rec.closed,
      run: async (operation, onModelRouteHealth) => {
        if (rec.closed || rec.busy) throw new Error('Restricted thread busy');
        let entered = false;
        try {
          return await operation({
            extMethod: async (
              _method: string,
              params: Record<string, unknown>,
            ) => {
              if (entered) throw new Error('Restricted thread busy');
              entered = true;
              rec.busy = true;
              const promptId = String(params['promptId']);
              const turnId = `turn-${sessionId.slice(0, 8)}`;
              const modelRoute = params['modelRoute'] as
                | { model?: unknown; baseUrl?: unknown }
                | undefined;
              if (
                onModelRouteHealth &&
                typeof modelRoute?.model === 'string' &&
                typeof modelRoute.baseUrl === 'string'
              ) {
                onModelRouteHealth({
                  kind: 'success',
                  routeKey: getModelPreferenceKey(
                    AuthType.USE_OPENAI,
                    modelRoute.model,
                    modelRoute.baseUrl,
                  ),
                  authType: AuthType.USE_OPENAI,
                  modelId: modelRoute.model,
                  sessionId,
                  timestamp: Date.now(),
                  durationMs: 1,
                });
              }
              const transcriptPath = runWithWorkspaceRuntimeStorage(
                runtime,
                () =>
                  createWorkspaceRuntimeSessionService(
                    runtime,
                  ).getSessionTranscriptPath(sessionId),
              );
              await writeFile(
                transcriptPath,
                JSON.stringify({
                  uuid: randomUUID(),
                  parentUuid: null,
                  version: '0.30.9',
                  sessionId,
                  cwd: f.ws,
                  timestamp: new Date().toISOString(),
                  type: 'system',
                  subtype: 'turn_result',
                  promptId: turnId,
                  systemPayload: {
                    promptId,
                    state: 'completed',
                    stopReason: 'end_turn',
                    endedAt: Date.now(),
                  },
                }) + '\n',
                { flag: 'a' },
              );
              return { sessionId, promptId, terminal: 'completed', turnId };
            },
          } as unknown as Parameters<
            Parameters<RestrictedThreadConnection['run']>[0]
          >[0]);
        } finally {
          rec.busy = false;
        }
      },
    };
    handles.push(rec);
    return rec.conn;
  };

  const runtime = createInboxRestrictedRuntime({
    registry,
    stateDir,
    requestedSessionIdAdmission: ids,
    readAgentSettings: () => agentSettings,
    readUserSettings: () => userSettings,
    readEnv: () => env,
    listModelRoutes: opts.listModelRoutes,
    onModelRouteHealth: opts.onModelRouteHealth,
    isClosing: () => closing,
    turns,
    maxConcurrentThreads: opts.maxConcurrentThreads,
    idleTimeoutMs: opts.idleTimeoutMs,
    findCliEntryPath: () => cliPath,
    isAotMode: () => aot,
    connect: opts.connectImpl ?? defaultConnect,
  });

  const admission = createInboxRestrictedAdmission({
    registry,
    stateDir,
    supportsCreate: runtime.canCreate,
    createThread: runtime.createThread,
  });

  const makeOp = (sessionId = randomUUID(), key = randomUUID()) => ({
    workspaceId,
    key,
    runtime: f.rt,
    cwd: f.ws,
    sessionScope: 'thread' as const,
    action: 'create_session' as const,
    sessionId,
    caseId: randomUUID(),
    decisionId: randomUUID(),
    head: 'a'.repeat(40),
    prNumber: 7,
    assertCurrent: vi.fn(),
  });

  return {
    ...f,
    workspaceId,
    stateDir,
    bundle,
    guard,
    sessions,
    registry,
    ids,
    turns,
    handles,
    runtime,
    admission,
    makeOp,
    setAgentSettings: (next: InboxAgentSettings) => {
      agentSettings = next;
    },
    getAgentSettings: () => agentSettings,
    setUserSettings: (next: Settings) => {
      userSettings = next;
    },
    setEnv: (next: Record<string, string | undefined>) => {
      env = next;
    },
    setClosing: (next: boolean) => {
      closing = next;
    },
    setAot: (next: boolean) => {
      aot = next;
    },
    setCliPath: (next: string) => {
      cliPath = next;
    },
    setManagedState: (next: 'active' | 'draining' | undefined) => {
      managedState = next;
    },
  };
}
