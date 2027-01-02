/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import type { ModelRouteHealthEvent } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { InboxModelRoute } from './conversation-model.js';
import {
  createRuntimeFixture,
  validUserSettings,
} from './restricted-runtime.test-helper.js';
import { RestrictedTurnSideEffectFreeFailureError } from './restricted-turn.js';

describe('restricted turn model override capability checks', () => {
  it('fails closed with context_incompatible when configured model reasoning efforts exclude the requested effort', async () => {
    const baseUrl = 'http://127.0.0.1:43210/v1';
    const route: InboxModelRoute = {
      id: 'qwen-route:v1:limited',
      label: 'qwen-test',
      model: 'qwen-test',
      protocol: 'openai',
      registryRouteKey: getModelPreferenceKey(
        AuthType.USE_OPENAI,
        'qwen-test',
        baseUrl,
      ),
      endpoint: 'https://example.invalid/v1',
      apiKey: 'sk-user-only',
    };
    const f = await createRuntimeFixture({
      listModelRoutes: () => [route],
    });
    const defaults = validUserSettings();
    f.setUserSettings({
      ...defaults,
      modelProviders: {
        openai: [
          {
            ...defaults.modelProviders!['openai'][0],
            capabilities: {
              reasoning: {
                thinking: true,
                efforts: ['low'],
                defaultEffort: 'low',
                disableField: 'reasoning_effort',
              },
            },
          },
        ],
      },
    });
    const op = f.makeOp();
    await f.admission.admit(op);

    const turnInput = (key: string) => ({
      workspaceId: f.workspaceId,
      sessionId: op.sessionId,
      key,
      caseId: op.caseId,
      decisionId: op.decisionId,
      action: 'dispatch_playbook' as const,
    });

    await expect(
      f.runtime.runReadOnlyTurn(
        turnInput(randomUUID()),
        'diagnose with high effort',
        () => {},
        {
          modelOverride: {
            modelServiceId: route.id,
            reasoningEffort: 'high',
          },
        },
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof RestrictedTurnSideEffectFreeFailureError &&
        error.failureCode === 'context_incompatible',
    );

    const supportedKey = randomUUID();
    const row = await f.runtime.runReadOnlyTurn(
      turnInput(supportedKey),
      'diagnose with low effort',
      () => {},
      {
        modelOverride: {
          modelServiceId: route.id,
          reasoningEffort: 'low',
        },
      },
    );
    expect(row.terminal).toBe('completed');
    expect(f.turns.completedTurn(f.workspaceId, supportedKey)).toMatchObject({
      turnId: row.turnId,
      ceiling: 'read-only-workspace',
    });

    // generationConfig.reasoning === false without declared capabilities also fails closed.
    const fNoThink = await createRuntimeFixture({
      listModelRoutes: () => [route],
    });
    const noThinkDefaults = validUserSettings();
    fNoThink.setUserSettings({
      ...noThinkDefaults,
      modelProviders: {
        openai: [
          {
            ...noThinkDefaults.modelProviders!['openai'][0],
            generationConfig: {
              contextWindowSize: 32768,
              reasoning: false,
            },
          },
        ],
      },
    });
    const noThinkOp = fNoThink.makeOp();
    await fNoThink.admission.admit(noThinkOp);
    await expect(
      fNoThink.runtime.runToolFreeTurn(
        {
          workspaceId: fNoThink.workspaceId,
          sessionId: noThinkOp.sessionId,
          key: randomUUID(),
          caseId: noThinkOp.caseId,
          decisionId: noThinkOp.decisionId,
          action: 'dispatch_playbook',
        },
        'diagnose without thinking',
        () => {},
        {
          modelOverride: {
            modelServiceId: route.id,
            reasoningEffort: 'low',
          },
        },
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof RestrictedTurnSideEffectFreeFailureError &&
        error.failureCode === 'context_incompatible',
    );
  });

  it('accepts forwarded route health for path-less base URLs using the daemon registry key', async () => {
    const rawBaseUrl = 'https://api.deepseek.com';
    const route: InboxModelRoute = {
      id: 'qwen-route:v1:pathless',
      label: 'qwen-test',
      model: 'qwen-test',
      protocol: 'openai',
      registryRouteKey: getModelPreferenceKey(
        AuthType.USE_OPENAI,
        'qwen-test',
        rawBaseUrl,
      ),
      endpoint: 'https://api.deepseek.com/v1',
      apiKey: 'sk-user-only',
    };
    const events: ModelRouteHealthEvent[] = [];
    const f = await createRuntimeFixture({
      listModelRoutes: () => [route],
      onModelRouteHealth: (event) => events.push(event),
    });
    const defaults = validUserSettings();
    f.setUserSettings({
      ...defaults,
      modelProviders: {
        openai: [
          {
            ...defaults.modelProviders!['openai'][0],
            baseUrl: rawBaseUrl,
          },
        ],
      },
    });
    const op = f.makeOp();
    await f.admission.admit(op);
    const row = await f.runtime.runToolFreeTurn(
      {
        workspaceId: f.workspaceId,
        sessionId: op.sessionId,
        key: randomUUID(),
        caseId: op.caseId,
        decisionId: op.decisionId,
        action: 'dispatch_playbook',
      },
      'diagnose',
      () => {},
      { modelOverride: { modelServiceId: route.id } },
    );
    expect(row.terminal).toBe('completed');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      routeKey: route.registryRouteKey,
      modelId: route.model,
      authType: AuthType.USE_OPENAI,
    });
  });
});
