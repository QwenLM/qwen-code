/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentModelPool,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelRouteHealthTracker } from '../model-route-health.js';
import {
  buildInboxModelPoolModelStates,
  executeWithInboxModelPool,
  selectAuthorizedInboxModelPool,
  type InboxKnowledgePreferenceList,
} from './model-pool-runtime.js';
import {
  cleanupModelPoolTempDirs,
  flashARoute,
  flashBRoute,
  flashMaintenancePool,
  flashPoolB,
  highMaintenancePool,
  highPoolB,
  highRoute,
  mkRoute,
  setupRuntimeHarness,
} from './model-pool-execution.test-helper.js';

afterEach(cleanupModelPoolTempDirs);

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
    const { executor, action, overrides } = setupRuntimeHarness({
      eventStream: false,
      settings: {
        ...structuredClone(DEFAULT_INBOX_AGENT_SETTINGS),
        mode: 'assist',
        modelPools: [flashMaintenancePool],
      },
      routes: () => [flashARoute, flashBRoute],
      onSendPrompt: async () => {
        throw Object.assign(new Error('Invalid model override'), {
          data: { errorKind: 'model_config_invalid' },
        });
      },
    });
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
    const { executor, action, overrides } = setupRuntimeHarness({
      readInboxAgentSettings: () => {
        throw new Error('secret settings parse failure');
      },
      routes: () => [flashARoute],
      onSendPrompt: async () => {},
    });
    const [res] = await executor.execute({
      actionIds: [action.actionId],
      confirmed: true,
    });
    expect(overrides).toHaveLength(0);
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
