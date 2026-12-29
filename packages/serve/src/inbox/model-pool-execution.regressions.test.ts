/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AcpSessionBridge,
  TurnModelOverride,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentModelPool,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRouteHealthTracker } from '../model-route-health.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { InboxModelRoute } from './conversation-model.js';
import { createInboxActionExecutor } from './executor.js';
import * as fx from './inbox-fixtures.test-helper.js';
import {
  buildInboxModelPoolModelStates,
  executeWithInboxModelPool,
  selectAuthorizedInboxModelPool,
  type InboxKnowledgePreferenceList,
} from './model-pool-runtime.js';
import { createInboxRuntimeExecutorDeps } from './runtime-adapter.js';

type SendPromptContext = NonNullable<
  Parameters<AcpSessionBridge['sendPrompt']>[3]
>;

const { mkRt, mkSum } = fx;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function mkRoute(
  id: string,
  model: string,
  registryRouteKey: string,
  endpoint = `https://${model}.example/v1/chat/completions`,
): InboxModelRoute {
  return {
    id,
    label: model,
    model,
    protocol: 'openai',
    registryRouteKey,
    endpoint,
    apiKey: 'secret-api-key-never-logged',
  };
}

const flashARoute = mkRoute(
  'qwen-route:v1:flash-a',
  'flash-a',
  'openai|flash-a|https://flash-a.example/v1',
);
const flashBRoute = mkRoute(
  'qwen-route:v1:flash-b',
  'flash-b',
  'openai|flash-b|https://flash-b.example/v1',
);
const highRoute = mkRoute(
  'qwen-route:v1:high-a',
  'high-a',
  'openai|high-a|https://high-a.example/v1',
);

const flashMaintenancePool: InboxAgentModelPool = {
  id: 'pool-flash-maint',
  name: 'Flash Maintenance',
  purpose: 'maintenance',
  costTier: 'flash',
  members: [
    {
      modelServiceId: flashARoute.id,
      reasoningEffort: 'medium',
      enabled: true,
    },
    { modelServiceId: flashARoute.id, reasoningEffort: 'low', enabled: true },
    { modelServiceId: flashBRoute.id, reasoningEffort: 'low', enabled: true },
  ],
};

const highMaintenancePool: InboxAgentModelPool = {
  id: 'pool-high-maint',
  name: 'High Maintenance',
  purpose: 'maintenance',
  costTier: 'high',
  members: [
    { modelServiceId: highRoute.id, reasoningEffort: 'high', enabled: true },
  ],
};

const flashPoolB: InboxAgentModelPool = {
  id: 'pool-flash-maint-b',
  name: 'Flash Maintenance B',
  purpose: 'maintenance',
  costTier: 'flash',
  members: [
    { modelServiceId: flashBRoute.id, reasoningEffort: 'low', enabled: true },
  ],
};

const highPoolB: InboxAgentModelPool = {
  id: 'pool-high-maint-b',
  name: 'High Maintenance B',
  purpose: 'maintenance',
  costTier: 'high',
  members: [
    { modelServiceId: highRoute.id, reasoningEffort: 'high', enabled: true },
  ],
};

function setupRuntimeHarness(opts: {
  settings?: InboxAgentSettings;
  routes?: () => readonly InboxModelRoute[];
  healthTracker?: ModelRouteHealthTracker;
  preferences?: InboxKnowledgePreferenceList;
  readConfirmedPreferences?: () => InboxKnowledgePreferenceList;
  stopReason?: 'end_turn' | 'cancelled';
  onSendPrompt: (
    override: TurnModelOverride | undefined,
    emit: (event: BridgeEvent) => void,
  ) => Promise<void>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-m9-reg-'));
  tempDirs.push(dir);
  const sessionId = randomUUID();
  const auditFilePath = join(dir, 'audit.json');
  const eventsBuffer: BridgeEvent[] = [];
  let nextId = 1;
  const waiters = new Set<() => void>();
  const emit = (event: Omit<BridgeEvent, 'id'> | BridgeEvent) => {
    const full: BridgeEvent = { ...event, id: nextId++ };
    eventsBuffer.push(full);
    for (const wake of waiters) wake();
  };

  const overrides: Array<TurnModelOverride | undefined> = [];
  const sessionSummary = mkSum({ sessionId, workspaceCwd: dir });
  const rt = mkRt({
    workspaceId: 'ws-1',
    workspaceCwd: dir,
    primary: true,
    sessions: [sessionSummary],
    bridge: {
      setSessionModel: vi.fn(),
      getSessionLastEventId: () => eventsBuffer.length,
      async *subscribeEvents(
        _sessionId: string,
        subOpts?: { lastEventId?: number; signal?: AbortSignal },
      ) {
        let cursor = subOpts?.lastEventId ?? 0;
        while (!subOpts?.signal?.aborted) {
          while (cursor < eventsBuffer.length) {
            yield eventsBuffer[cursor++]!;
          }
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              waiters.delete(wake);
              resolve();
            };
            const wake = () => {
              subOpts?.signal?.removeEventListener('abort', onAbort);
              waiters.delete(wake);
              resolve();
            };
            waiters.add(wake);
            subOpts?.signal?.addEventListener('abort', onAbort, {
              once: true,
            });
          });
        }
      },
      sendPrompt: vi.fn(
        (
          _sessionId: string,
          _prompt: unknown,
          _signal: AbortSignal | undefined,
          context?: SendPromptContext,
        ) => {
          context?.onPromptAdmitted?.();
          overrides.push(context?.turnModelOverride);
          const promptId = context?.promptId ?? 'p1';
          return opts
            .onSendPrompt(context?.turnModelOverride, (event) => {
              if (event.type === 'turn_error') {
                sessionSummary.hasTurnError = true;
              }
              emit({
                ...event,
                data:
                  event.type === 'turn_error' || event.type === 'turn_complete'
                    ? { promptId, ...(event.data as object) }
                    : event.data,
              });
            })
            .then(() => {
              sessionSummary.hasTurnError = false;
              return {
                stopReason: opts.stopReason ?? ('end_turn' as const),
              };
            });
        },
      ),
    },
  });

  const registry = {
    primary: rt,
    getByWorkspaceId: (id: string) => (id === 'ws-1' ? rt : undefined),
    getManagedEntryByWorkspaceId: () => undefined,
    resolveLiveSessionOwner: (sid: string) =>
      sid === sessionId
        ? { kind: 'found' as const, runtime: rt }
        : { kind: 'not_found' as const },
  } as unknown as WorkspaceRegistry;

  const deps = createInboxRuntimeExecutorDeps({
    workspaceRegistry: registry,
    archiveCoordinator: new SessionArchiveCoordinator(),
    events: () => [
      {
        id: 'ev-1',
        version: 'v1',
        kind: 'pr_attention',
        workspaceId: 'ws-1',
        sessionId,
        summary: 'PR #10 CI failing',
        occurredAt: 1,
      },
    ],
    auditFilePath,
    collectPrWatches: async () => new Map(),
    modelRouteHealthTracker: opts.healthTracker,
    readInboxAgentSettings: () => opts.settings,
    listModelRoutes:
      opts.routes ?? (() => [flashARoute, flashBRoute, highRoute]),
    readConfirmedPreferences:
      opts.readConfirmedPreferences ?? (() => opts.preferences ?? []),
  });

  const executor = createInboxActionExecutor(deps);
  const action = {
    actionId: 'act-1',
    kind: 'dispatch_playbook' as const,
    workspaceId: 'ws-1',
    sessionId,
    eventId: 'ev-1',
    eventVersion: 'v1',
    playbookId: 'investigate_pr_ci',
    title: 'Investigate CI failure',
    reason: 'CI failing',
    promptText: 'Check failing CI on PR #10',
    issuedAt: Date.now(),
  };
  executor.registerCandidates([action]);
  return { executor, action, overrides };
}

describe('model-pool-execution review regressions', () => {
  it('uses top-level provider lastError instead of stale local health and recognises not_found reason', () => {
    const tracker = new ModelRouteHealthTracker({ now: () => 2_000 });
    tracker.recordLocalEvent({
      kind: 'error',
      routeKey: flashARoute.registryRouteKey,
      authType: 'openai',
      modelId: 'flash-a',
      durationMs: 25,
      statusCode: 401,
      timestamp: 1_500,
    });
    const snapshot = tracker.snapshot();
    const row = snapshot.routes.find(
      (candidate) => candidate.routeKey === flashARoute.registryRouteKey,
    )!;
    row.status = 'unhealthy';
    row.lastError = {
      at: 1_800,
      statusCode: 429,
      failureReason: 'rate_limited',
    };
    const states = buildInboxModelPoolModelStates({
      routes: [flashARoute],
      healthSnapshot: snapshot,
    });
    expect(states.get(flashARoute.id)?.failure).toBe('rate-limit');

    const notFoundByReason = buildInboxModelPoolModelStates({
      routes: [flashARoute],
      healthSnapshot: {
        ...snapshot,
        routes: [
          {
            ...row,
            lastError: { at: 1_800, failureReason: 'not_found' },
            local: undefined,
          },
        ],
      },
    });
    expect(notFoundByReason.get(flashARoute.id)?.failure).toBe(
      'config-invalid',
    );
    const notFoundByStatus = buildInboxModelPoolModelStates({
      routes: [flashARoute],
      healthSnapshot: {
        ...snapshot,
        routes: [
          {
            ...row,
            lastError: { at: 1_800, statusCode: 404 },
            local: undefined,
          },
        ],
      },
    });
    expect(notFoundByStatus.get(flashARoute.id)?.failure).toBe(
      'config-invalid',
    );
  });

  it('distinguishes ambiguous pool pause causes and routes low_cost and high_capability preferences accurately', () => {
    const base: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
    };
    const flashPref: InboxKnowledgePreferenceList = [
      {
        workspaceId: 'ws-1',
        eventKind: 'pr_attention',
        routine: 'maintenance',
        preference: 'flash',
      },
    ];

    expect(
      selectAuthorizedInboxModelPool({
        settings: { ...base, modelPools: [flashMaintenancePool, flashPoolB] },
        taskCategory: 'maintenance',
      }),
    ).toMatchObject({
      mode: 'pause',
      reason: 'config-invalid',
      cause: 'multiple-flash-pools',
    });
    expect(
      selectAuthorizedInboxModelPool({
        settings: {
          ...base,
          modelPools: [highMaintenancePool, highPoolB],
        },
        taskCategory: 'maintenance',
      }),
    ).toMatchObject({
      mode: 'pause',
      reason: 'config-invalid',
      cause: 'multiple-high-pools',
    });
    expect(
      selectAuthorizedInboxModelPool({
        settings: { ...base, modelPools: [flashMaintenancePool, flashPoolB] },
        taskCategory: 'maintenance',
        workspaceId: 'ws-1',
        prSignals: ['failingCi'],
        confirmedPreferences: flashPref,
      }),
    ).toMatchObject({
      mode: 'pause',
      reason: 'config-invalid',
      cause: 'multiple-preferred-tier-pools',
    });
    expect(
      selectAuthorizedInboxModelPool({
        settings: { ...base, modelPools: [highMaintenancePool] },
        taskCategory: 'maintenance',
        workspaceId: 'ws-1',
        prSignals: ['failingCi'],
        confirmedPreferences: flashPref,
      }),
    ).toMatchObject({
      mode: 'pause',
      reason: 'config-invalid',
      cause: 'missing-preferred-tier-pool',
    });

    const lowCostPref: InboxKnowledgePreferenceList = [
      { ...flashPref[0]!, preference: 'low_cost' },
    ];
    expect(
      selectAuthorizedInboxModelPool({
        settings: {
          ...base,
          modelPools: [flashMaintenancePool, highMaintenancePool],
        },
        taskCategory: 'maintenance',
        workspaceId: 'ws-1',
        prSignals: ['failingCi'],
        confirmedPreferences: lowCostPref,
      }),
    ).toEqual({ mode: 'pool', pool: flashMaintenancePool });

    const highPref: InboxKnowledgePreferenceList = [
      { ...flashPref[0]!, preference: 'high_capability' },
    ];
    expect(
      selectAuthorizedInboxModelPool({
        settings: {
          ...base,
          modelPools: [flashMaintenancePool, highMaintenancePool],
        },
        taskCategory: 'maintenance',
        workspaceId: 'ws-1',
        prSignals: ['failingCi'],
        confirmedPreferences: highPref,
      }),
    ).toEqual({ mode: 'pool', pool: highMaintenancePool });
  });

  it('keeps the newest skipped audit entries when more than 16 members fail', async () => {
    const routes = Array.from({ length: 18 }, (_, index) =>
      mkRoute(
        `qwen-route:v1:skip-${index}`,
        `skip-${index}`,
        `openai|skip-${index}|https://skip-${index}.example/v1`,
      ),
    );
    const pool: InboxAgentModelPool = {
      id: 'pool-many',
      name: 'Many Members',
      purpose: 'maintenance',
      costTier: 'flash',
      members: routes.map((route) => ({
        modelServiceId: route.id,
        reasoningEffort: 'low' as const,
        enabled: true,
      })),
    };
    const snapshot = {
      v: 1 as const,
      generatedAt: 2_000,
      windowMs: 60_000,
      activeSessionWindowMs: 600_000,
      routes: routes.map((route, index) => ({
        routeKey: route.registryRouteKey,
        authType: 'openai',
        modelId: route.model,
        activeSessions: 0,
        source: 'provider' as const,
        status: 'unhealthy' as const,
        updatedAt: 1_900,
        lastError: {
          at: 1_900,
          ...(index === routes.length - 1
            ? { statusCode: 401 }
            : { statusCode: 429 }),
        },
      })),
    };
    let attempts = 0;
    const result = await executeWithInboxModelPool({
      pool,
      taskCategory: 'maintenance',
      getRoutes: () => routes,
      getHealthSnapshot: () => snapshot,
      attempt: async () => {
        attempts++;
        return { ok: true, value: 'never' };
      },
    });
    expect(attempts).toBe(0);
    expect(result).toMatchObject({
      ok: false,
      paused: true,
      routing: {
        outcome: 'paused',
        pauseReason: 'config-invalid',
      },
    });
    if (!result.ok && result.paused) {
      expect(result.routing.skipped).toHaveLength(16);
      expect(result.routing.skipped?.at(-1)).toMatchObject({
        modelServiceId: routes.at(-1)!.id,
        reason: 'config-invalid',
      });
    }
  });

  it('ignores text-bearing pre-LLM carrier frames and still falls back on quota', async () => {
    const settings: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
      modelPools: [flashMaintenancePool],
    };
    const { executor, action, overrides } = setupRuntimeHarness({
      settings,
      onSendPrompt: async (override, emit) => {
        emit({
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Compression diagnostic' },
              _meta: {
                qwenDiscreteMessage: true,
                source: 'chat_compression',
              },
            },
          },
        });
        emit({
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'background notice' },
              _meta: {
                discreteMessage: true,
                source: 'background_notification',
              },
            },
          },
        });
        emit({
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'background source notice' },
              _meta: { source: 'background_notification' },
            },
          },
        });
        if (override?.modelServiceId === flashARoute.id) {
          emit({ v: 1, type: 'turn_error', data: { message: 'quota' } });
          throw Object.assign(new Error('You exceeded your current quota'), {
            status: 429,
            code: 'insufficient_quota',
          });
        }
        emit({
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Working on CI' },
            },
          },
        });
      },
    });
    const [result] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
    });
    expect(result?.status).toBe('succeeded');
    expect(overrides).toEqual([
      { modelServiceId: flashARoute.id, reasoningEffort: 'medium' },
      { modelServiceId: flashBRoute.id, reasoningEffort: 'low' },
    ]);
  });

  it.each([false, true])(
    'treats a cancelled pool turn as a non-retriable failure without selected routing (turn_complete=%s)',
    async (emitTurnComplete) => {
      const settings: InboxAgentSettings = {
        ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
        mode: 'assist',
        modelPools: [flashMaintenancePool],
      };
      const { executor, action, overrides } = setupRuntimeHarness({
        settings,
        stopReason: 'cancelled',
        onSendPrompt: async (_override, emit) => {
          if (emitTurnComplete) {
            emit({
              v: 1,
              type: 'turn_complete',
              data: { stopReason: 'cancelled' },
            });
          }
        },
      });
      const [result] = await executor.execute({
        actionIds: [action.actionId],
        confirmed: true,
      });
      expect(result?.status).not.toBe('succeeded');
      expect(overrides).toHaveLength(1);
      expect(result?.modelRouting?.outcome).not.toBe('selected');
    },
  );

  it('pauses as preferences-unreadable without leaking preference errors', async () => {
    const settings: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
      modelPools: [flashMaintenancePool, highMaintenancePool],
    };
    const { executor, action } = setupRuntimeHarness({
      settings,
      readConfirmedPreferences: () => {
        throw new Error('secret preference snapshot content');
      },
      onSendPrompt: async () => {},
    });
    const [result] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
    });
    expect(result?.status).toBe('failed');
    expect(result?.modelRouting).toMatchObject({
      outcome: 'paused',
      pauseReason: 'preferences-unreadable',
    });
    expect(JSON.stringify(result)).not.toContain('secret preference snapshot');
  });

  it('pins pre-LLM override errors as side-effect-free even without event stream', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-m9-prellem-'));
    tempDirs.push(dir);
    const sessionId = randomUUID();
    const overrides: Array<TurnModelOverride | undefined> = [];
    const rt = mkRt({
      workspaceId: 'ws-1',
      workspaceCwd: dir,
      primary: true,
      sessions: [mkSum({ sessionId, workspaceCwd: dir })],
      bridge: {
        sendPrompt: vi.fn(
          (
            _sid: string,
            _prompt: unknown,
            _sig: AbortSignal | undefined,
            ctx?: SendPromptContext,
          ) => {
            ctx?.onPromptAdmitted?.();
            overrides.push(ctx?.turnModelOverride);
            return Promise.reject(
              Object.assign(new Error('Invalid model override'), {
                data: { errorKind: 'model_config_invalid' },
              }),
            );
          },
        ),
      },
    });
    const registry = {
      primary: rt,
      getByWorkspaceId: (id: string) => (id === 'ws-1' ? rt : undefined),
      getManagedEntryByWorkspaceId: () => undefined,
      resolveLiveSessionOwner: () => ({ kind: 'found' as const, runtime: rt }),
    } as unknown as WorkspaceRegistry;
    const executor = createInboxActionExecutor(
      createInboxRuntimeExecutorDeps({
        workspaceRegistry: registry,
        archiveCoordinator: new SessionArchiveCoordinator(),
        events: () => [
          {
            id: 'ev-prellem',
            version: 'v1',
            kind: 'pr_attention',
            workspaceId: 'ws-1',
            sessionId,
            summary: 'CI failing',
            occurredAt: 1,
          },
        ],
        auditFilePath: join(dir, 'audit.json'),
        collectPrWatches: async () => new Map(),
        readInboxAgentSettings: () => ({
          ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
          mode: 'assist',
          modelPools: [flashMaintenancePool],
        }),
        listModelRoutes: () => [flashARoute, flashBRoute],
      }),
    );
    const action = {
      actionId: 'act-prellem',
      kind: 'dispatch_playbook' as const,
      workspaceId: 'ws-1',
      sessionId,
      eventId: 'ev-prellem',
      eventVersion: 'v1',
      playbookId: 'investigate_pr_ci',
      title: 'Check CI',
      reason: 'CI failing',
      promptText: 'Check CI',
      issuedAt: Date.now(),
    };
    executor.registerCandidates([action]);
    const [res] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
    });
    expect(overrides).toHaveLength(1);
    expect(res?.status).toBe('failed');
    expect(res?.modelRouting).toMatchObject({
      outcome: 'paused',
      pauseReason: 'config-invalid',
    });
  });

  it('stays in legacy mode when no maintenance pool exists even if preferences fail', async () => {
    const settings: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
      modelPools: [
        {
          id: 'pool-pr-only',
          name: 'PR Only',
          purpose: 'pr_creation',
          costTier: 'high',
          members: [
            {
              modelServiceId: highRoute.id,
              reasoningEffort: 'xhigh',
              enabled: true,
            },
          ],
        },
      ],
    };
    const { executor, action, overrides } = setupRuntimeHarness({
      settings,
      readConfirmedPreferences: () => {
        throw new Error('corrupt preference file');
      },
      onSendPrompt: async () => {},
    });
    const [res] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
    });
    expect(res?.status).toBe('succeeded');
    expect(overrides).toEqual([undefined]);
  });

  it('pauses as settings-unreadable without leaking errors when settings read throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-m9-settings-err-'));
    tempDirs.push(dir);
    const sessionId = randomUUID();
    const rt = mkRt({
      workspaceId: 'ws-1',
      workspaceCwd: dir,
      primary: true,
      sessions: [mkSum({ sessionId, workspaceCwd: dir })],
      bridge: { sendPrompt: vi.fn() },
    });
    const registry = {
      primary: rt,
      getByWorkspaceId: (id: string) => (id === 'ws-1' ? rt : undefined),
      getManagedEntryByWorkspaceId: () => undefined,
      resolveLiveSessionOwner: () => ({ kind: 'found' as const, runtime: rt }),
    } as unknown as WorkspaceRegistry;
    const executor = createInboxActionExecutor(
      createInboxRuntimeExecutorDeps({
        workspaceRegistry: registry,
        archiveCoordinator: new SessionArchiveCoordinator(),
        events: () => [
          {
            id: 'ev-settings-err',
            version: 'v1',
            kind: 'pr_attention',
            workspaceId: 'ws-1',
            sessionId,
            summary: 'CI failing',
            occurredAt: 1,
          },
        ],
        auditFilePath: join(dir, 'audit.json'),
        collectPrWatches: async () => new Map(),
        readInboxAgentSettings: () => {
          throw new Error('secret settings parse failure');
        },
        listModelRoutes: () => [flashARoute],
      }),
    );
    const action = {
      actionId: 'act-settings-err',
      kind: 'dispatch_playbook' as const,
      workspaceId: 'ws-1',
      sessionId,
      eventId: 'ev-settings-err',
      eventVersion: 'v1',
      playbookId: 'investigate_pr_ci',
      title: 'Check CI',
      reason: 'CI failing',
      promptText: 'Check CI',
      issuedAt: Date.now(),
    };
    executor.registerCandidates([action]);
    const [res] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
    });
    expect(res?.status).toBe('failed');
    expect(res?.modelRouting).toEqual({
      outcome: 'paused',
      pauseReason: 'settings-unreadable',
    });
    expect(JSON.stringify(res)).not.toContain('secret settings parse failure');
  });

  it('omits selected routing on pre-aborted signal and ignores backgroundTurn carrier frames', async () => {
    const settings: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
      modelPools: [flashMaintenancePool],
    };
    const abort = new AbortController();
    abort.abort();
    const { executor, action, overrides } = setupRuntimeHarness({
      settings,
      onSendPrompt: async () => {},
    });
    const [abortedRes] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
      signal: abort.signal,
    });
    expect(overrides).toHaveLength(0);
    expect(abortedRes?.status).toBe('skipped_stale');
    expect(abortedRes?.modelRouting?.outcome).not.toBe('selected');

    const {
      executor: bgExec,
      action: bgAction,
      overrides: bgOverrides,
    } = setupRuntimeHarness({
      settings,
      onSendPrompt: async (override, emit) => {
        emit({
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              _meta: { backgroundTurn: true },
            },
          },
        });
        if (override?.modelServiceId === flashARoute.id) {
          emit({ v: 1, type: 'turn_error', data: { message: 'quota' } });
          throw Object.assign(new Error('quota'), {
            status: 429,
            code: 'insufficient_quota',
          });
        }
        emit({
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Real response' },
            },
          },
        });
      },
    });
    const [bgRes] = await bgExec.execute({
      actionIds: [bgAction.actionId],
      confirmed: true,
    });
    expect(bgRes?.status).toBe('succeeded');
    expect(bgOverrides).toHaveLength(2);
  });
});
