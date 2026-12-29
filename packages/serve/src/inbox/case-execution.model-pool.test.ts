/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TurnModelOverride } from '@qwen-code/acp-protocol/child/families/turn-control.js';
import type { InboxAgentModelPool } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRouteHealthTracker } from '../model-route-health.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { InboxModelRoute } from './conversation-model.js';
import { dispatch, fixture } from './case-execution.test-helper.js';
import * as fx from './inbox-fixtures.test-helper.js';
import {
  createInboxRestrictedTurns,
  RestrictedTurnSideEffectFreeFailureError,
} from './restricted-turn.js';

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
): InboxModelRoute {
  return {
    id,
    label: model,
    model,
    protocol: 'openai',
    registryRouteKey,
    endpoint: `https://${model}.example/v1/chat/completions`,
    apiKey: 'secret-never-logged',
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

const flashPool: InboxAgentModelPool = {
  id: 'pool-flash-case',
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

const highPool: InboxAgentModelPool = {
  id: 'pool-high-case',
  name: 'High Maintenance',
  purpose: 'maintenance',
  costTier: 'high',
  members: [
    { modelServiceId: highRoute.id, reasoningEffort: 'high', enabled: true },
  ],
};

describe('case-execution model pool routing and same-pool fallback', () => {
  it('routes dispatch_playbook through Flash pool, falls back on quota, skips same-service efforts, and records redacted modelRouting', async () => {
    const f = await fixture();
    f.settings.modelPools = [highPool, flashPool];
    f.view.modelServiceIds = [
      'm',
      flashARoute.id,
      flashBRoute.id,
      highRoute.id,
    ];
    f.deps.listModelRoutes = () => [flashARoute, flashBRoute, highRoute];

    const seenOverrides: Array<TurnModelOverride | undefined> = [];
    const origAdmit = f.deps.restricted!.admit;
    f.deps.restricted!.admit = vi.fn(async (op) => {
      seenOverrides.push(op.modelOverride);
      if (op.modelOverride?.modelServiceId === flashARoute.id) {
        throw new RestrictedTurnSideEffectFreeFailureError('quota');
      }
      return origAdmit(op);
    });

    await f.decide(dispatch);
    await f.execute();

    const detail = f.store.get(f.id);
    const journal = f.store.journal(f.id);
    expect(detail.case.state).toBe('running');
    expect(seenOverrides).toEqual([
      { modelServiceId: flashARoute.id, reasoningEffort: 'medium' },
      { modelServiceId: flashBRoute.id, reasoningEffort: 'low' },
    ]);
    const expectedRouting = {
      outcome: 'selected',
      poolId: flashPool.id,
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
    };
    expect(detail.case.modelRouting).toEqual(expectedRouting);
    expect(journal.intents[0]?.modelRouting).toEqual(expectedRouting);
    expect(JSON.stringify(detail.case.modelRouting)).not.toContain('secret');
  });

  it('pauses case to awaiting_user on config-invalid or exhausted Flash pool without escalating to High pool', async () => {
    // 1. config-invalid stops immediately on member 1.
    const f1 = await fixture();
    f1.settings.modelPools = [flashPool, highPool];
    f1.view.modelServiceIds = [
      'm',
      flashARoute.id,
      flashBRoute.id,
      highRoute.id,
    ];
    f1.deps.listModelRoutes = () => [flashARoute, flashBRoute, highRoute];
    const seen1: Array<TurnModelOverride | undefined> = [];
    f1.deps.restricted!.admit = vi.fn(async (op) => {
      seen1.push(op.modelOverride);
      throw new RestrictedTurnSideEffectFreeFailureError('config_invalid');
    });

    await f1.decide(dispatch);
    await f1.execute();

    expect(seen1).toHaveLength(1);
    const d1 = f1.store.get(f1.id);
    expect(d1.case.state).toBe('awaiting_user');
    expect(d1.history.at(-1)?.reason).toBe('model_pool_paused:config-invalid');
    expect(d1.case.modelRouting).toMatchObject({
      outcome: 'paused',
      poolId: flashPool.id,
      pauseReason: 'config-invalid',
    });

    // 2. Exhausted Flash pool pauses and never escalates to High pool.
    const f2 = await fixture();
    f2.settings.modelPools = [flashPool, highPool];
    f2.view.modelServiceIds = [
      'm',
      flashARoute.id,
      flashBRoute.id,
      highRoute.id,
    ];
    f2.deps.listModelRoutes = () => [flashARoute, flashBRoute, highRoute];
    const seen2: Array<TurnModelOverride | undefined> = [];
    f2.deps.restricted!.admit = vi.fn(async (op) => {
      seen2.push(op.modelOverride);
      throw new RestrictedTurnSideEffectFreeFailureError('rate_limit');
    });

    await f2.decide(dispatch);
    await f2.execute();

    expect(seen2.map((o) => o?.modelServiceId)).toEqual([
      flashARoute.id,
      flashBRoute.id,
    ]);
    expect(seen2.some((o) => o?.modelServiceId === highRoute.id)).toBe(false);
    const d2 = f2.store.get(f2.id);
    expect(d2.case.state).toBe('awaiting_user');
    expect(d2.history.at(-1)?.reason).toBe(
      'model_pool_paused:no-available-candidate',
    );
    expect(d2.case.modelRouting).toMatchObject({
      outcome: 'paused',
      poolId: flashPool.id,
      pauseReason: 'no-available-candidate',
    });
  });

  it('pauses before reserving when ModelRouteHealthTracker marks all pool members unhealthy', async () => {
    const f = await fixture();
    f.settings.modelPools = [flashPool, highPool];
    f.view.modelServiceIds = [
      'm',
      flashARoute.id,
      flashBRoute.id,
      highRoute.id,
    ];

    const tracker = new ModelRouteHealthTracker({ now: () => 6_000 });
    for (const route of [flashARoute, flashBRoute]) {
      for (let i = 0; i < 2; i++) {
        tracker.recordLocalEvent({
          kind: 'error',
          routeKey: route.registryRouteKey,
          authType: 'openai',
          modelId: route.model,
          durationMs: 50,
          statusCode: 503,
          timestamp: 5_000 + i,
        });
      }
    }

    const admitSpy = vi.fn(f.deps.restricted!.admit);
    f.deps.restricted!.admit = admitSpy;
    f.deps.listModelRoutes = () => [flashARoute, flashBRoute, highRoute];
    f.deps.getModelRouteHealthSnapshot = () => tracker.snapshot();

    await f.decide(dispatch);
    await f.execute();

    expect(admitSpy).not.toHaveBeenCalled();
    const d = f.store.get(f.id);
    expect(d.case.state).toBe('awaiting_user');
    expect(d.history.at(-1)?.reason).toBe(
      'model_pool_paused:no-available-candidate',
    );
    expect(d.case.modelRouting).toMatchObject({
      outcome: 'paused',
      poolId: flashPool.id,
      pauseReason: 'no-available-candidate',
    });
  });

  it('refuses duplicate dispatch when admit fails without sideEffectFree guarantee', async () => {
    const f = await fixture();
    f.settings.modelPools = [flashPool];
    f.view.modelServiceIds = ['m', flashARoute.id, flashBRoute.id];
    f.deps.listModelRoutes = () => [flashARoute, flashBRoute];

    const admitSpy = vi.fn(async () => {
      throw new Error('connection dropped mid-turn');
    });
    f.deps.restricted!.admit = admitSpy;

    await f.decide(dispatch);
    await f.execute();

    expect(admitSpy).toHaveBeenCalledTimes(1);
    expect(f.store.get(f.id).case.state).toBe('awaiting_user');
    expect(f.store.get(f.id).history.at(-1)?.reason).toBe('receipt_unknown');
  });

  it('records an unreadable settings snapshot without dispatching the backup or exposing the error', async () => {
    const f = await fixture();
    f.settings.modelPools = [flashPool];
    f.view.modelServiceIds = ['m', flashARoute.id, flashBRoute.id];
    f.deps.listModelRoutes = () => [flashARoute, flashBRoute];
    f.deps.restricted!.admit = vi.fn(async () => {
      vi.spyOn(f.deps.service, 'current').mockImplementationOnce(() => {
        throw new Error('private settings content');
      });
      throw new RestrictedTurnSideEffectFreeFailureError('quota');
    });
    await f.decide(dispatch);
    await f.execute();
    expect(f.deps.restricted!.admit).toHaveBeenCalledTimes(1);
    const detail = f.store.get(f.id);
    expect(detail.case.state).toBe('awaiting_user');
    expect(detail.history.at(-1)?.reason).toBe(
      'model_pool_paused:settings-unreadable',
    );
    expect(detail.case.modelRouting).toMatchObject({
      outcome: 'paused',
      pauseReason: 'settings-unreadable',
    });
    expect(JSON.stringify(detail)).not.toContain('private settings content');
  });

  it.each(['replace', 'mutate'])(
    'pauses with config-invalid if the selected pool changes between fallback attempts (%s)',
    async (update) => {
      const f = await fixture();
      const original = structuredClone(flashPool);
      f.settings.modelPools = [original, highPool];
      f.view.modelServiceIds = [
        'm',
        flashARoute.id,
        flashBRoute.id,
        highRoute.id,
      ];
      f.deps.listModelRoutes = () => [flashARoute, flashBRoute, highRoute];

      const seenOverrides: Array<TurnModelOverride | undefined> = [];
      f.deps.restricted!.admit = vi.fn(async (op) => {
        seenOverrides.push(op.modelOverride);
        // Simulate an operator disabling the backup member while the loop is in flight.
        const changed =
          update === 'mutate' ? original : structuredClone(original);
        changed.members.find(
          (member) => member.modelServiceId === flashBRoute.id,
        )!.enabled = false;
        f.settings.modelPools = [changed, highPool];
        throw new RestrictedTurnSideEffectFreeFailureError('quota');
      });

      await f.decide(dispatch);
      await f.execute();

      expect(seenOverrides).toEqual([
        { modelServiceId: flashARoute.id, reasoningEffort: 'medium' },
      ]);
      const d = f.store.get(f.id);
      expect(d.case.state).toBe('awaiting_user');
      expect(d.history.at(-1)?.reason).toBe('model_pool_paused:config-invalid');
      expect(d.case.modelRouting).toMatchObject({
        outcome: 'paused',
        poolId: flashPool.id,
        pauseReason: 'config-invalid',
      });
    },
  );

  it('allows restricted-turn to unlink claim and throw RestrictedTurnSideEffectFreeFailureError so retry reuses durable key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-m9-rturn-'));
    tempDirs.push(dir);
    const sessionId = randomUUID();
    const key = randomUUID();
    const caseId = randomUUID();
    const decisionId = randomUUID();
    const rt = mkRt({
      workspaceId: 'ws-1',
      workspaceCwd: dir,
      sessionRuntimeBaseDir: dir,
      primary: true,
      sessions: [mkSum({ sessionId, workspaceCwd: dir })],
    });
    const registry = {
      getByWorkspaceId: () => rt,
      resolveLiveSessionOwner: () => ({ kind: 'found' as const, runtime: rt }),
    } as unknown as WorkspaceRegistry;

    const turns = createInboxRestrictedTurns(registry, join(dir, 'state'));
    const seenParams: Array<Record<string, unknown>> = [];
    const extMethod = vi.fn(
      async (_method: string, params: Record<string, unknown>) => {
        seenParams.push(params);
        return {
          sessionId: params['sessionId'],
          promptId: params['promptId'],
          terminal: 'error',
          failureCode: 'quota',
          sideEffectFree: true,
        };
      },
    );

    await expect(
      turns.run(
        {
          workspaceId: 'ws-1',
          key,
          caseId,
          decisionId,
          sessionId,
          action: 'dispatch_playbook',
          ceiling: 'read-only-workspace',
        },
        'inspect',
        rt,
        { extMethod },
        () => {},
        {
          modelOverride: {
            modelServiceId: flashARoute.id,
            reasoningEffort: 'medium',
          },
          allowSideEffectFreeRetry: true,
        },
      ),
    ).rejects.toBeInstanceOf(RestrictedTurnSideEffectFreeFailureError);

    expect(turns.lookup('ws-1', key)).toBeUndefined();
    expect(seenParams[0]?.['modelOverride']).toEqual({
      modelServiceId: flashARoute.id,
      reasoningEffort: 'medium',
    });
  });

  it('pauses as preferences-unreadable when the preference reader throws', async () => {
    const f = await fixture();
    f.settings.modelPools = [flashPool, highPool];
    f.view.modelServiceIds = [
      'm',
      flashARoute.id,
      flashBRoute.id,
      highRoute.id,
    ];
    f.deps.listModelRoutes = () => [flashARoute, flashBRoute, highRoute];
    f.deps.readPreferences = () => {
      throw new Error('private preference snapshot content');
    };
    await f.decide(dispatch);
    await f.execute();
    expect(f.deps.restricted!.admit).not.toHaveBeenCalled();
    const detail = f.store.get(f.id);
    expect(detail.case.state).toBe('awaiting_user');
    expect(detail.history.at(-1)?.reason).toBe(
      'model_pool_paused:preferences-unreadable',
    );
    expect(detail.case.modelRouting).toMatchObject({
      outcome: 'paused',
      pauseReason: 'preferences-unreadable',
    });
    expect(JSON.stringify(detail)).not.toContain(
      'private preference snapshot content',
    );
  });

  it('routes case dispatch through confirmed preference tiers for high_capability and low_cost', async () => {
    const cases = [
      ['high_capability', highPool, highRoute] as const,
      ['low_cost', flashPool, flashARoute] as const,
    ];
    for (const [preference, expectedPool, expectedRoute] of cases) {
      const f = await fixture();
      f.settings.modelPools = [flashPool, highPool];
      f.view.modelServiceIds = [
        'm',
        flashARoute.id,
        flashBRoute.id,
        highRoute.id,
      ];
      f.deps.listModelRoutes = () => [flashARoute, flashBRoute, highRoute];
      f.deps.readPreferences = () => [
        {
          workspaceId: f.current().workspaceId,
          eventKind: 'pr_attention',
          routine: 'maintenance',
          preference,
        },
      ];
      const seen: Array<TurnModelOverride | undefined> = [];
      const origAdmit = f.deps.restricted!.admit;
      f.deps.restricted!.admit = vi.fn(async (op) => {
        seen.push(op.modelOverride);
        return origAdmit(op);
      });
      await f.decide(dispatch);
      await f.execute();
      expect(seen[0]?.modelServiceId).toBe(expectedRoute.id);
      expect(f.current().modelRouting).toMatchObject({
        outcome: 'selected',
        poolId: expectedPool.id,
      });
    }
  });

  it('distinguishes selection pause causes in held case modelRouting', async () => {
    const fAmbiguous = await fixture();
    fAmbiguous.settings.modelPools = [
      flashPool,
      { ...structuredClone(flashPool), id: 'pool-flash-case-2' },
    ];
    fAmbiguous.view.modelServiceIds = [
      'm',
      flashARoute.id,
      flashBRoute.id,
      highRoute.id,
    ];
    fAmbiguous.deps.listModelRoutes = () => [flashARoute, flashBRoute];
    await fAmbiguous.decide(dispatch);
    await fAmbiguous.execute();
    const ambiguous = fAmbiguous.store.get(fAmbiguous.id).case;
    expect(ambiguous.state).toBe('awaiting_user');
    expect(ambiguous.modelRouting).toMatchObject({
      outcome: 'paused',
      pauseReason: 'config-invalid',
      pauseCause: 'multiple-flash-pools',
    });

    const fPreference = await fixture();
    fPreference.settings.modelPools = [highPool];
    fPreference.view.modelServiceIds = ['m', highRoute.id];
    fPreference.deps.listModelRoutes = () => [highRoute];
    fPreference.deps.readPreferences = () => [
      {
        workspaceId: fPreference.current().workspaceId,
        eventKind: 'pr_attention',
        routine: 'maintenance',
        preference: 'flash',
      },
    ];
    await fPreference.decide(dispatch);
    await fPreference.execute();
    const preference = fPreference.store.get(fPreference.id).case;
    expect(preference.state).toBe('awaiting_user');
    expect(preference.modelRouting).toMatchObject({
      outcome: 'paused',
      pauseReason: 'config-invalid',
      pauseCause: 'missing-preferred-tier-pool',
    });
  });

  it('pauses create_session before reserving when the pool is unhealthy, and clears intents on quota exhaustion', async () => {
    const fHealthy = await fixture();
    fHealthy.sessions.length = 0;
    Object.assign(fHealthy.settings.session, {
      allowCreate: true,
      useWorktree: false,
    });
    fHealthy.settings.limits.maxAttemptsPerCase = 3;
    fHealthy.settings.modelPools = [flashPool];
    fHealthy.view.modelServiceIds = ['m', flashARoute.id, flashBRoute.id];
    fHealthy.deps.listModelRoutes = () => [flashARoute, flashBRoute];
    const tracker = new ModelRouteHealthTracker({ now: () => 6_000 });
    for (const route of [flashARoute, flashBRoute]) {
      for (let index = 0; index < 2; index++) {
        tracker.recordLocalEvent({
          kind: 'error',
          routeKey: route.registryRouteKey,
          authType: 'openai',
          modelId: route.model,
          durationMs: 50,
          statusCode: 503,
          timestamp: 5_000 + index,
        });
      }
    }
    fHealthy.deps.getModelRouteHealthSnapshot = () => tracker.snapshot();
    const healthyAdmit = vi.fn(fHealthy.deps.restricted!.admit);
    fHealthy.deps.restricted!.admit = healthyAdmit;
    await fHealthy.decide({ action: 'create_session' });
    await fHealthy.execute();
    const paused = fHealthy.store.get(fHealthy.id);
    expect(paused.case.state).toBe('awaiting_user');
    expect(paused.history.at(-1)?.reason).toBe(
      'model_pool_paused:no-available-candidate',
    );
    expect(paused.case.modelRouting).toMatchObject({
      outcome: 'paused',
      pauseReason: 'no-available-candidate',
    });
    expect(fHealthy.store.journal(fHealthy.id).intents).toEqual([]);
    expect(healthyAdmit).not.toHaveBeenCalled();

    const fQuota = await fixture();
    fQuota.sessions.length = 0;
    Object.assign(fQuota.settings.session, {
      allowCreate: true,
      useWorktree: false,
    });
    fQuota.settings.limits.maxAttemptsPerCase = 3;
    fQuota.settings.modelPools = [flashPool, highPool];
    fQuota.view.modelServiceIds = [
      'm',
      flashARoute.id,
      flashBRoute.id,
      highRoute.id,
    ];
    fQuota.deps.listModelRoutes = () => [flashARoute, flashBRoute, highRoute];
    const quotaAdmit = vi.fn(async () => {
      throw new RestrictedTurnSideEffectFreeFailureError('quota');
    });
    fQuota.deps.restricted!.admit = quotaAdmit;
    await fQuota.decide({ action: 'create_session' });
    await fQuota.execute();
    const exhausted = fQuota.store.get(fQuota.id);
    expect(exhausted.case.state).toBe('awaiting_user');
    expect(exhausted.history.at(-1)?.reason).toBe(
      'model_pool_paused:no-available-candidate',
    );
    expect(exhausted.case.modelRouting).toMatchObject({
      outcome: 'paused',
      pauseReason: 'no-available-candidate',
    });
    expect(fQuota.store.journal(fQuota.id).intents).toEqual([]);
    expect(fQuota.store.journal(fQuota.id).feedback.at(-1)).toMatchObject({
      outcome: 'model_pool_paused:no-available-candidate',
    });
    expect(quotaAdmit).toHaveBeenCalledTimes(2);
  });

  it('clears stale modelRouting when a retried case runs through the legacy branch', async () => {
    const f = await fixture();
    f.settings.modelPools = [flashPool];
    f.view.modelServiceIds = ['m', flashARoute.id, flashBRoute.id];
    f.deps.listModelRoutes = () => [flashARoute, flashBRoute];
    const originalAdmit = f.deps.restricted!.admit;
    f.deps.restricted!.admit = vi.fn(async () => {
      throw new RestrictedTurnSideEffectFreeFailureError('quota');
    });
    await f.decide(dispatch);
    await f.execute();
    expect(f.current().modelRouting).toMatchObject({
      outcome: 'paused',
      poolId: flashPool.id,
    });

    f.settings.modelPools = undefined;
    f.deps.restricted!.admit = originalAdmit;
    f.store.retry(f.id, f.current().revision);
    await f.decide(dispatch);
    await f.execute();
    expect(f.current().state).toBe('running');
    expect(f.current().modelRouting).toBeUndefined();
  });
});
