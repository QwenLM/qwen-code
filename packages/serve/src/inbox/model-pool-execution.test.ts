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
  classifyInboxModelPoolFailure,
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
const httpRoute = mkRoute(
  'inbox-http:local-1',
  'local-1',
  'openai|local-1|http://127.0.0.1:9999/v1',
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

const prCreationPool: InboxAgentModelPool = {
  id: 'pool-pr-create',
  name: 'PR Creation High',
  purpose: 'pr_creation',
  costTier: 'high',
  members: [
    { modelServiceId: highRoute.id, reasoningEffort: 'xhigh', enabled: true },
  ],
};

describe('model-pool-runtime pure logic', () => {
  it('maps ModelRouteHealthTracker routeKey states strictly by full authorized service ID and excludes inbox-http', () => {
    const tracker = new ModelRouteHealthTracker({ now: () => 2_000 });
    for (let i = 0; i < 2; i++) {
      tracker.recordLocalEvent({
        kind: 'error',
        routeKey: flashARoute.registryRouteKey,
        authType: 'openai',
        modelId: 'flash-a',
        durationMs: 50,
        statusCode: 503,
        timestamp: 1_000 + i,
      });
    }
    tracker.recordLocalEvent({
      kind: 'success',
      routeKey: flashBRoute.registryRouteKey,
      authType: 'openai',
      modelId: 'flash-b',
      durationMs: 30,
      timestamp: 1_000,
    });

    const states = buildInboxModelPoolModelStates({
      routes: [flashARoute, flashBRoute, httpRoute],
      healthSnapshot: tracker.snapshot(),
    });

    expect(states.get(flashARoute.id)?.health).toBe('unhealthy');
    expect(states.get(flashARoute.id)?.failure).toBeUndefined();
    expect(states.get(flashBRoute.id)?.health).toBe('healthy');
    expect(states.has('flash-a')).toBe(false);
    expect(states.has(`${flashARoute.id}:medium`)).toBe(false);
    expect(states.has(httpRoute.id)).toBe(false);

    // Unhealthy route caused by 401 auth failure maps to config-invalid (stops fallback).
    const authTracker = new ModelRouteHealthTracker({ now: () => 2_000 });
    authTracker.recordLocalEvent({
      kind: 'error',
      routeKey: flashARoute.registryRouteKey,
      authType: 'openai',
      modelId: 'flash-a',
      durationMs: 25,
      statusCode: 401,
      failureReason: 'authentication_failed',
      timestamp: 1_500,
    });
    const authStates = buildInboxModelPoolModelStates({
      routes: [flashARoute, flashBRoute],
      healthSnapshot: authTracker.snapshot(),
    });
    expect(authStates.get(flashARoute.id)?.failure).toBe('config-invalid');
    authTracker.recordLocalEvent({
      kind: 'error',
      routeKey: flashBRoute.registryRouteKey,
      authType: 'openai',
      modelId: 'flash-b',
      durationMs: 25,
      statusCode: 402,
      timestamp: 1_500,
    });
    expect(
      buildInboxModelPoolModelStates({
        routes: [flashBRoute],
        healthSnapshot: authTracker.snapshot(),
      }).get(flashBRoute.id)?.failure,
    ).toBe('quota');
  });

  it('selects maintenance pools deterministically and never escalates across pools or purposes', () => {
    const base: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
    };

    // No modelPools -> legacy behavior preserved 100%.
    expect(
      selectAuthorizedInboxModelPool({
        settings: base,
        taskCategory: 'maintenance',
      }),
    ).toEqual({ mode: 'legacy' });

    // Only pr_creation high pool -> legacy (never crosses into pr_creation).
    expect(
      selectAuthorizedInboxModelPool({
        settings: { ...base, modelPools: [prCreationPool] },
        taskCategory: 'maintenance',
      }),
    ).toEqual({ mode: 'legacy' });

    // Both flash and high maintenance pools -> locks flash pool only.
    const selected = selectAuthorizedInboxModelPool({
      settings: {
        ...base,
        modelPools: [highMaintenancePool, flashMaintenancePool, prCreationPool],
      },
      taskCategory: 'maintenance',
    });
    expect(selected).toEqual({ mode: 'pool', pool: flashMaintenancePool });

    // Confirmed flash preference with only high maintenance pool -> fails closed, never escalates.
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
        settings: { ...base, modelPools: [highMaintenancePool] },
        taskCategory: 'maintenance',
        workspaceId: 'ws-1',
        prSignals: ['failingCi'],
        confirmedPreferences: flashPref,
      }),
    ).toMatchObject({ mode: 'pause', reason: 'config-invalid' });

    // Conflicting confirmed preferences -> fails closed.
    const conflictingPrefs: InboxKnowledgePreferenceList = [
      ...flashPref,
      {
        workspaceId: 'ws-1',
        eventKind: 'pr_attention',
        routine: 'maintenance',
        preference: 'high_capability',
      },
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
        confirmedPreferences: conflictingPrefs,
      }),
    ).toMatchObject({ mode: 'pause', reason: 'config-invalid' });
  });

  it('classifies quota vs rate-limit vs config-invalid vs non-retriable lifecycle errors accurately', () => {
    expect(
      classifyInboxModelPoolFailure(
        Object.assign(new Error('You exceeded your current quota'), {
          status: 429,
          code: 'insufficient_quota',
        }),
      ),
    ).toBe('quota');
    expect(
      classifyInboxModelPoolFailure(
        new Error(
          'HTTP 429 {"code":"Throttling.AllocationQuota","message":"Allocated quota exceeded"}',
        ),
      ),
    ).toBe('quota');
    expect(
      classifyInboxModelPoolFailure(
        Object.assign(new Error('Too Many Requests'), { status: 429 }),
      ),
    ).toBe('rate-limit');
    expect(
      classifyInboxModelPoolFailure(
        Object.assign(new Error('Invalid API key'), { status: 401 }),
      ),
    ).toBe('config-invalid');
    expect(
      classifyInboxModelPoolFailure(
        Object.assign(new Error('Forbidden'), { status: 403 }),
      ),
    ).toBe('config-invalid');
    expect(
      classifyInboxModelPoolFailure({
        data: { errorKind: 'model_context_incompatible' },
      }),
    ).toBe('context-incompatible');
    expect(
      classifyInboxModelPoolFailure(
        Object.assign(new Error('Overloaded'), { status: 529 }),
      ),
    ).toBe('service-unavailable');
    expect(
      classifyInboxModelPoolFailure(
        Object.assign(new Error('queue full'), {
          name: 'PromptQueueFullError',
        }),
      ),
    ).toBeUndefined();
    expect(
      classifyInboxModelPoolFailure(
        Object.assign(new Error('aborted'), { name: 'AbortError' }),
      ),
    ).toBeUndefined();
  });

  it('steps down incompatible reasoningEffort within same service while skipping all efforts on service quota', async () => {
    const tried: Array<{ id: string; effort?: string }> = [];
    const res = await executeWithInboxModelPool({
      pool: flashMaintenancePool,
      taskCategory: 'maintenance',
      getRoutes: () => [flashARoute, flashBRoute],
      attempt: async (candidate) => {
        tried.push({
          id: candidate.modelServiceId,
          effort: candidate.reasoningEffort,
        });
        if (
          candidate.modelServiceId === flashARoute.id &&
          candidate.reasoningEffort === 'medium'
        ) {
          return {
            ok: false,
            sideEffectFree: true,
            error: { data: { errorKind: 'model_context_incompatible' } },
          };
        }
        return { ok: true, value: 'done' };
      },
    });
    expect(res.ok).toBe(true);
    expect(tried).toEqual([
      { id: flashARoute.id, effort: 'medium' },
      { id: flashARoute.id, effort: 'low' },
    ]);
    if (res.ok) {
      expect(res.routing).toEqual({
        outcome: 'selected',
        poolId: flashMaintenancePool.id,
        modelServiceId: flashARoute.id,
        reasoningEffort: 'low',
        fallbackReason: 'context-incompatible',
        skipped: [
          {
            modelServiceId: flashARoute.id,
            reasoningEffort: 'medium',
            reason: 'context-incompatible',
          },
        ],
      });
    }
  });
});

describe('executor + runtime-adapter model pool execution', () => {
  function setupRuntimeHarness(opts: {
    settings?: InboxAgentSettings;
    routes?: () => readonly InboxModelRoute[];
    healthTracker?: ModelRouteHealthTracker;
    preferences?: InboxKnowledgePreferenceList;
    onSendPrompt: (
      override: TurnModelOverride | undefined,
      emit: (event: BridgeEvent) => void,
    ) => Promise<void>;
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-m9-exec-'));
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
    const setSessionModelSpy = vi.fn();

    const sessionSummary = mkSum({ sessionId, workspaceCwd: dir });
    const rt = mkRt({
      workspaceId: 'ws-1',
      workspaceCwd: dir,
      primary: true,
      sessions: [sessionSummary],
      bridge: {
        setSessionModel: setSessionModelSpy,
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
                    event.type === 'turn_error' ||
                    event.type === 'turn_complete'
                      ? { promptId, ...(event.data as object) }
                      : event.data,
                });
              })
              .then(() => {
                sessionSummary.hasTurnError = false;
                return { stopReason: 'end_turn' as const };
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

    const inboxEvents = [
      {
        id: 'ev-1',
        version: 'v1',
        kind: 'pr_attention',
        workspaceId: 'ws-1',
        sessionId,
        summary: 'PR #10 CI failing',
        occurredAt: 1,
      },
    ];

    const deps = createInboxRuntimeExecutorDeps({
      workspaceRegistry: registry,
      archiveCoordinator: new SessionArchiveCoordinator(),
      events: () => inboxEvents,
      auditFilePath,
      collectPrWatches: async () => new Map(),
      modelRouteHealthTracker: opts.healthTracker,
      readInboxAgentSettings: () => opts.settings,
      listModelRoutes:
        opts.routes ?? (() => [flashARoute, flashBRoute, highRoute]),
      readConfirmedPreferences: () => opts.preferences ?? [],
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

    return {
      executor,
      action,
      overrides,
      setSessionModelSpy,
      auditFilePath,
      sessionSummary,
    };
  }

  it('falls back within Flash pool on 429 quota, skips same-service efforts, never touches setSessionModel, and persists redacted audit', async () => {
    const settings: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
      modelPools: [flashMaintenancePool, highMaintenancePool, prCreationPool],
    };

    const { executor, action, overrides, setSessionModelSpy, auditFilePath } =
      setupRuntimeHarness({
        settings,
        onSendPrompt: async (override, emit) => {
          // Synthetic pre-LLM lifecycle carrier with empty text must NOT be mistaken for model delivery.
          emit({
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '' },
                _meta: { executionLifecycle: { v: 1, kind: 'request' } },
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
    // Member 0 (flashA medium) failed with quota -> skipped Member 1 (flashA low) -> ran Member 2 (flashB low).
    expect(overrides).toEqual([
      { modelServiceId: flashARoute.id, reasoningEffort: 'medium' },
      { modelServiceId: flashBRoute.id, reasoningEffort: 'low' },
    ]);
    // Developer's manual session model is never mutated via setSessionModel.
    expect(setSessionModelSpy).not.toHaveBeenCalled();
    expect(result?.modelRouting).toEqual({
      outcome: 'selected',
      poolId: flashMaintenancePool.id,
      modelServiceId: flashBRoute.id,
      reasoningEffort: 'low',
      fallbackReason: 'quota',
      skipped: [
        {
          modelServiceId: flashARoute.id,
          reasoningEffort: 'medium',
          reason: 'quota',
        },
        {
          modelServiceId: flashARoute.id,
          reasoningEffort: 'low',
          reason: 'quota',
        },
      ],
    });
    // Audit serialization contains zero secrets/URLs/prompts and reloads cleanly.
    const serialized = JSON.stringify(result?.modelRouting);
    expect(serialized).not.toContain('secret-api-key');
    expect(serialized).not.toContain('https://');
    expect(serialized).not.toContain('Check failing CI');

    const reloaded = createInboxActionExecutor({
      auditFilePath,
      getTrustedRuntime: () => undefined,
      isEventVersionCurrent: () => true,
      isSessionIdle: async () => true,
      hasActivePrWatch: async () => false,
      dispatchPrompt: async () => ({ ok: true }),
      archiveSession: async () => ({ ok: true }),
      unarchiveSession: async () => ({ ok: true }),
    });
    expect(reloaded.listAudit()[0]?.modelRouting).toEqual(result?.modelRouting);
    executor.registerCandidates([action]);
    const [retry] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
    });
    expect(retry?.status).toBe('succeeded');
    expect(retry?.modelRouting).toEqual(result?.modelRouting);
    expect(overrides).toHaveLength(2);
  });

  it('skips unhealthy route proactively via ModelRouteHealthTracker without sending a wasted prompt', async () => {
    const tracker = new ModelRouteHealthTracker({ now: () => 3_000 });
    for (let i = 0; i < 2; i++) {
      tracker.recordLocalEvent({
        kind: 'error',
        routeKey: flashARoute.registryRouteKey,
        authType: 'openai',
        modelId: 'flash-a',
        durationMs: 100,
        statusCode: 503,
        timestamp: 2_000 + i,
      });
    }
    const settings: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
      modelPools: [flashMaintenancePool, highMaintenancePool],
    };

    const { executor, action, overrides } = setupRuntimeHarness({
      settings,
      healthTracker: tracker,
      onSendPrompt: async (_override, emit) => {
        emit({
          v: 1,
          type: 'session_update',
          data: { update: { sessionUpdate: 'agent_message_chunk' } },
        });
      },
    });

    const [result] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
    });

    expect(result?.status).toBe('succeeded');
    expect(overrides).toEqual([
      { modelServiceId: flashBRoute.id, reasoningEffort: 'low' },
    ]);
    expect(result?.modelRouting?.fallbackReason).toBe('service-unavailable');
  });

  it('prevents duplicate dispatch when output or tool_call already occurred before error', async () => {
    const settings: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
      modelPools: [flashMaintenancePool],
    };

    const { executor, action, overrides } = setupRuntimeHarness({
      settings,
      onSendPrompt: async (_override, emit) => {
        emit({
          v: 1,
          type: 'session_update',
          data: { update: { sessionUpdate: 'tool_call' } },
        });
        throw Object.assign(new Error('Too Many Requests'), { status: 429 });
      },
    });

    const [result] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
    });

    expect(overrides).toHaveLength(1);
    expect(overrides[0]?.modelServiceId).toBe(flashARoute.id);
    expect(result?.status).toBe('succeeded');
  });

  it('stops immediately on config-invalid, pauses on exhaustion without escalating to high pool, and respects allowFallback=false', async () => {
    const settings: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
      modelPools: [flashMaintenancePool, highMaintenancePool],
    };

    // 1. config-invalid stops on first member.
    const cfg = setupRuntimeHarness({
      settings,
      onSendPrompt: async (_override, emit) => {
        emit({ v: 1, type: 'turn_error', data: { message: '401' } });
        throw Object.assign(new Error('Invalid API key'), { status: 401 });
      },
    });
    const [cfgRes] = await cfg.executor.execute({
      actionIds: [cfg.action.actionId],
      confirmed: true,
    });
    expect(cfgRes?.status).toBe('failed');
    expect(cfg.overrides).toHaveLength(1);
    expect(cfgRes?.modelRouting).toMatchObject({
      outcome: 'paused',
      poolId: flashMaintenancePool.id,
      pauseReason: 'config-invalid',
    });

    // 2. Exhausted Flash pool pauses and NEVER escalates to highMaintenancePool.
    const exhausted = setupRuntimeHarness({
      settings,
      onSendPrompt: async (_override, emit) => {
        emit({ v: 1, type: 'turn_error', data: { message: 'quota' } });
        throw Object.assign(new Error('insufficient_quota'), { status: 429 });
      },
    });
    const [exRes] = await exhausted.executor.execute({
      actionIds: [exhausted.action.actionId],
      confirmed: true,
    });
    expect(exRes?.status).toBe('failed');
    expect(exhausted.overrides.map((o) => o?.modelServiceId)).toEqual([
      flashARoute.id,
      flashBRoute.id,
    ]);
    expect(
      exhausted.overrides.some((o) => o?.modelServiceId === highRoute.id),
    ).toBe(false);
    expect(exRes?.modelRouting).toMatchObject({
      outcome: 'paused',
      poolId: flashMaintenancePool.id,
      pauseReason: 'no-available-candidate',
    });

    // A pool can forbid fallback.
    const noFallback = setupRuntimeHarness({
      settings: {
        ...settings,
        modelPools: [{ ...flashMaintenancePool, allowFallback: false }],
      },
      onSendPrompt: async (_override, emit) => {
        emit({ v: 1, type: 'turn_error', data: { message: '429' } });
        throw Object.assign(new Error('Too Many Requests'), { status: 429 });
      },
    });
    const [nfRes] = await noFallback.executor.execute({
      actionIds: [noFallback.action.actionId],
      confirmed: true,
    });
    expect(nfRes?.status).toBe('failed');
    expect(noFallback.overrides).toHaveLength(1);
    expect(nfRes?.modelRouting).toMatchObject({
      outcome: 'paused',
      poolId: flashMaintenancePool.id,
      pauseReason: 'no-available-candidate',
    });
  });

  it('pauses on pool edits even if both provider routes still exist', async () => {
    const settings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist' as const,
      modelPools: [structuredClone(flashMaintenancePool)],
    };
    const { executor, action, overrides } = setupRuntimeHarness({
      settings,
      onSendPrompt: async (_, emit) => {
        settings.modelPools[0]!.members[2]!.enabled = false;
        emit({ v: 1, type: 'turn_error', data: { message: '429' } });
        throw Object.assign(new Error('Too Many Requests'), { status: 429 });
      },
    });
    const [result] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
    });
    expect(result?.modelRouting?.pauseReason).toBe('config-invalid');
    expect(overrides).toHaveLength(1);
  });

  it.each([
    ['changesRequested', flashARoute.id],
    ['unresolvedThreads', highRoute.id],
  ])(
    'uses only observed %s evidence for a review action',
    async (signal, expected) => {
      const { executor, action, overrides } = setupRuntimeHarness({
        settings: {
          ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
          mode: 'assist',
          modelPools: [flashMaintenancePool, highMaintenancePool],
        },
        preferences: [
          {
            workspaceId: 'ws-1',
            eventKind: 'pr_attention',
            routine: 'maintenance',
            prSignal: 'unresolvedThreads',
            preference: 'high_capability',
          },
        ],
        onSendPrompt: async () => {},
      });
      executor.registerCandidates([
        { ...action, playbookId: 'address_pr_review', prSignals: [signal] },
      ]);
      await executor.execute({ actionIds: [action.actionId], confirmed: true });
      expect(overrides[0]?.modelServiceId).toBe(expected);
    },
  );

  it('refuses a member revoked mid-execution and preserves legacy path when modelPools is omitted', async () => {
    const settings: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
      modelPools: [flashMaintenancePool],
    };
    let liveRoutes: InboxModelRoute[] = [flashARoute, flashBRoute];

    const revoked = setupRuntimeHarness({
      settings,
      routes: () => liveRoutes,
      onSendPrompt: async (override, emit) => {
        // Revoke flashB before fallback resolution runs.
        liveRoutes = [flashARoute];
        emit({ v: 1, type: 'turn_error', data: { message: '429' } });
        throw Object.assign(new Error('Too Many Requests'), { status: 429 });
      },
    });
    const [revRes] = await revoked.executor.execute({
      actionIds: [revoked.action.actionId],
      confirmed: true,
    });
    expect(revRes?.status).toBe('failed');
    expect(revoked.overrides).toHaveLength(1);
    expect(revRes?.modelRouting).toMatchObject({
      outcome: 'paused',
      pauseReason: 'config-invalid',
    });

    // Legacy path: no modelPools -> dispatches without turnModelOverride.
    const legacy = setupRuntimeHarness({
      settings: {
        ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
        mode: 'assist',
      },
      onSendPrompt: async () => {},
    });
    const [legRes] = await legacy.executor.execute({
      actionIds: [legacy.action.actionId],
      confirmed: true,
    });
    expect(legRes?.status).toBe('succeeded');
    expect(legacy.overrides).toEqual([undefined]);
    expect(legRes?.modelRouting).toBeUndefined();
  });

  it('releases idempotency key after proven side-effect-free exhaustion so a later retry on the same session actually executes', async () => {
    const settings: InboxAgentSettings = {
      ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
      mode: 'assist',
      modelPools: [flashMaintenancePool],
    };
    let recovered = false;
    const h = setupRuntimeHarness({
      settings,
      onSendPrompt: async (_override, emit) => {
        if (!recovered) {
          emit({ v: 1, type: 'turn_error', data: { message: 'quota' } });
          throw Object.assign(new Error('insufficient_quota'), { status: 429 });
        }
        emit({
          v: 1,
          type: 'session_update',
          data: { update: { sessionUpdate: 'agent_message_chunk' } },
        });
      },
    });

    const [first] = await h.executor.execute({
      actionIds: [h.action.actionId],
      confirmed: true,
    });
    expect(first?.status).toBe('failed');
    expect(h.overrides).toHaveLength(2);

    // Operator refills quota, clears session error state, and retries the same event.
    recovered = true;
    h.sessionSummary.hasTurnError = false;
    const retryAction = {
      ...h.action,
      actionId: 'act-2',
      issuedAt: Date.now(),
    };
    h.executor.registerCandidates([retryAction]);
    const [second] = await h.executor.execute({
      actionIds: [retryAction.actionId],
      confirmed: true,
    });
    expect(second?.status).toBe('succeeded');
    expect(h.overrides).toHaveLength(3);
    expect(h.overrides[2]).toEqual({
      modelServiceId: flashARoute.id,
      reasoningEffort: 'medium',
    });
  });

  it('fails closed without retrying when bridge lacks subscribeEvents so zero-side-effect cannot be proven', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-m9-nosub-'));
    tempDirs.push(dir);
    const sessionId = randomUUID();
    const overrides: Array<TurnModelOverride | undefined> = [];
    const rt = mkRt({
      workspaceId: 'ws-1',
      workspaceCwd: dir,
      primary: true,
      sessions: [mkSum({ sessionId, workspaceCwd: dir })],
      bridge: {
        // subscribeEvents intentionally omitted.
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
              Object.assign(new Error('Too Many Requests'), { status: 429 }),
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
            id: 'ev-nosub',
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
      actionId: 'act-nosub',
      kind: 'dispatch_playbook' as const,
      workspaceId: 'ws-1',
      sessionId,
      eventId: 'ev-nosub',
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
    expect(overrides).toHaveLength(1);
  });
});
