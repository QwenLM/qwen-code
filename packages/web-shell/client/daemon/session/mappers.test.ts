/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonEvent,
  DaemonSessionSupportedCommandsStatus,
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceSkillsStatus,
} from '@qwen-code/sdk/daemon';
import { getCommandDisplayCategory } from '../../utils/commandDisplay.js';
import {
  applyConfigOptions,
  applySessionConfigContext,
  getConfigOptionsUpdate,
  mapWorkflowMode,
  getPlanExecutionMode,
  getReplayContextUsage,
  getReplayTokenCount,
  getReplayTokenUsage,
  mapProviderStatus,
  mapSessionContextModels,
  mapReasoningControls,
  mapSupportedCommands,
  mapWorkspaceSkills,
  selectGoalState,
  selectGoalStateFromRead,
  updateConnectionFromDaemonEvent,
} from './mappers.js';
import type { DaemonConnectionState } from './types.js';

it('preserves resolved model details from the session catalog', () => {
  const details = {
    authType: 'openai',
    baseModelId: 'qwen3.7-max',
    contextLimit: 1_000_000,
    modalities: { image: true, video: true, audio: false, pdf: false },
    baseUrl: 'https://models.example/v1',
    envKey: 'MODEL_API_KEY',
    isRuntime: true,
  };
  const result = mapSessionContextModels({
    v: 1,
    sessionId: 'session-models',
    workspaceCwd: '/workspace',
    state: {
      models: {
        currentModelId: 'qwen-route:v1:one',
        availableModels: [
          { modelId: 'qwen-route:v1:one', name: 'First route', _meta: details },
          {
            modelId: 'qwen-route:v1:two',
            name: 'Text route',
            _meta: { ...details, modalities: {}, isRuntime: false },
          },
        ],
      },
    },
  });
  const { contextLimit, ...expectedDetails } = details;
  expect(result?.models).toEqual([
    {
      id: 'qwen-route:v1:one',
      label: 'First route',
      ...expectedDetails,
      contextWindow: contextLimit,
    },
    {
      id: 'qwen-route:v1:two',
      label: 'Text route',
      ...expectedDetails,
      contextWindow: contextLimit,
      modalities: {},
      isRuntime: false,
    },
  ]);
});

it.each([false, true])(
  'respects an explicit empty catalog while retaining a partial snapshot (catalog: %s)',
  (hasCatalog) => {
    const current: DaemonConnectionState = {
      status: 'connected',
      currentModel: 'qwen3.8-max',
      contextWindow: 1234,
      models: [{ id: 'qwen3.8-max' }],
    };
    const after = applySessionConfigContext(
      current,
      {
        v: 1,
        sessionId: 'observer',
        workspaceCwd: '/workspace',
        state: {
          models: {
            currentModelId: 'qwen3.8-max',
            ...(hasCatalog ? { availableModels: [] } : {}),
          },
        },
      },
      current.models,
    );
    expect(after.models).toEqual(hasCatalog ? [] : current.models);
    expect(after.currentModel).toBe(current.currentModel);
    expect(after.contextWindow).toBe(current.contextWindow);
  },
);

it('clears an observer selection on an empty model switch after logout', () => {
  const after = applyEvent(
    {
      status: 'connected',
      currentModel: 'qwen3.8-max',
      contextWindow: 1234,
    },
    {
      v: 1,
      id: 1,
      type: 'model_switched',
      data: { sessionId: 'observer', modelId: '', subscriptionSignedOut: true },
    } as DaemonEvent,
  );
  expect(after.currentModel).toBeUndefined();
  expect(after.contextWindow).toBeUndefined();
});

it('updates contextWindow from known models on model_switched and preserves it when unknown', () => {
  const models = [
    { id: 'model-a', label: 'Model A', contextWindow: 65_536 },
    { id: 'model-b', label: 'Model B', contextWindow: 262_144 },
    { id: 'model-c', label: 'Model C' },
  ];
  const switched = applyEvent(
    {
      status: 'connected',
      currentModel: 'model-a',
      contextWindow: 65_536,
      models,
    },
    {
      v: 1,
      id: 1,
      type: 'model_switched',
      data: { sessionId: 'session-a', modelId: 'model-b' },
    } as DaemonEvent,
  );
  expect(switched.currentModel).toBe('model-b');
  expect(switched.contextWindow).toBe(262_144);

  const preserved = applyEvent(switched, {
    v: 1,
    id: 2,
    type: 'model_switched',
    data: { sessionId: 'session-a', modelId: 'model-c' },
  } as DaemonEvent);
  expect(preserved.currentModel).toBe('model-c');
  expect(preserved.contextWindow).toBe(262_144);

  const sameModelOverride = applyEvent(
    {
      ...switched,
      contextWindow: 512_000,
    },
    {
      v: 1,
      id: 3,
      type: 'model_switched',
      data: { sessionId: 'session-a', modelId: 'model-b' },
    } as DaemonEvent,
  );
  expect(sameModelOverride.contextWindow).toBe(512_000);
});

function availableCommandsEvent(
  availableCommands: Array<Record<string, unknown>>,
  availableSkills: string[],
): DaemonEvent {
  return {
    id: 1,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands,
        availableSkills,
      },
    },
  } as DaemonEvent;
}

function applyEvent(
  current: DaemonConnectionState,
  event: DaemonEvent,
): DaemonConnectionState {
  let next = current;
  updateConnectionFromDaemonEvent(event, (update) => {
    next = typeof update === 'function' ? update(next) : update;
  });
  return next;
}

it.each(['snapshot', 'update'] as const)(
  'uses command identity to group session Skills from a %s',
  (delivery) => {
    const status = {
      v: 1,
      sessionId: 'session-1',
      availableCommands: [
        {
          name: 'project-skill',
          input: null,
          _meta: { source: 'skill-dir-command' },
        },
        {
          name: 'extension:review',
          input: null,
          _meta: {
            source: 'plugin-command',
            isSkill: true,
            altNames: ['extension-review'],
          },
        },
        {
          name: 'review',
          input: null,
          _meta: { source: 'skill-dir-command', isSkill: false },
        },
        {
          name: 'extension:command',
          input: null,
          _meta: { source: 'plugin-command' },
        },
        { name: 'help', input: null, _meta: { source: 'builtin-command' } },
      ],
      availableSkills: ['project-skill', 'review', 'help', 'catalog-only'],
    } satisfies DaemonSessionSupportedCommandsStatus;

    const { commands } =
      delivery === 'snapshot'
        ? mapSupportedCommands(status)
        : applyEvent(
            { status: 'connected' },
            availableCommandsEvent(
              status.availableCommands,
              status.availableSkills,
            ),
          );

    expect(
      commands?.map((command) => [
        command.name,
        getCommandDisplayCategory(command),
        command.source,
      ]),
    ).toEqual([
      ['project-skill', 'skill', 'skill-dir-command'],
      ['extension:review', 'skill', 'plugin-command'],
      ['review', 'custom', 'skill-dir-command'],
      ['extension:command', 'custom', 'plugin-command'],
      ['help', 'system', 'builtin-command'],
      ['catalog-only', 'skill', undefined],
    ]);
    expect(
      commands?.find((command) => command.name === 'extension:review')
        ?.altNames,
    ).toEqual(['extension-review']);
  },
);

function usageEvent(
  id: number,
  usage: Record<string, unknown>,
  text = '',
): DaemonEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
        _meta: { usage },
      },
    },
  };
}

const turnComplete: DaemonEvent = {
  id: 99,
  v: 1,
  type: 'turn_complete',
  data: { stopReason: 'end_turn' },
};

describe('session title metadata', () => {
  it('keeps manual provenance with a renamed session', () => {
    expect(
      applyEvent(
        { status: 'connected' },
        {
          id: 1,
          v: 1,
          type: 'session_metadata_updated',
          data: {
            sessionId: 'session-1',
            displayName: 'Bug hunt',
            titleSource: 'manual',
          },
        },
      ),
    ).toMatchObject({
      displayName: 'Bug hunt',
      titleSource: 'manual',
    });
  });

  it('keeps manual provenance when a pr-only event echoes the same name', () => {
    const renamed = applyEvent(
      { status: 'connected' },
      {
        id: 1,
        v: 1,
        type: 'session_metadata_updated',
        data: {
          sessionId: 'session-1',
          displayName: 'Bug hunt',
          titleSource: 'manual',
        },
      },
    );
    expect(renamed).toMatchObject({
      displayName: 'Bug hunt',
      titleSource: 'manual',
    });
    expect(
      applyEvent(renamed, {
        id: 2,
        v: 1,
        type: 'session_metadata_updated',
        // The bridge's pr-binding publish echoes the name without a
        // provenance: binding a PR must not wipe the manual title.
        data: {
          sessionId: 'session-1',
          displayName: 'Bug hunt',
          prs: [
            {
              number: 9260,
              url: 'https://github.com/QwenLM/qwen-code/pull/9260',
            },
          ],
        },
      }),
    ).toMatchObject({
      displayName: 'Bug hunt',
      titleSource: 'manual',
    });
  });

  it('drops provenance when an unstamped event changes the name', () => {
    const renamed = applyEvent(
      { status: 'connected' },
      {
        id: 1,
        v: 1,
        type: 'session_metadata_updated',
        data: {
          sessionId: 'session-1',
          displayName: 'Bug hunt',
          titleSource: 'manual',
        },
      },
    );
    const next = applyEvent(renamed, {
      id: 2,
      v: 1,
      type: 'session_metadata_updated',
      data: { sessionId: 'session-1', displayName: 'New name' },
    });
    expect(next.displayName).toBe('New name');
    expect(next.titleSource).toBeUndefined();
  });
});

describe('mapReasoningControls', () => {
  it.each(['default', 'max', null, false, undefined])(
    'accepts only the explicit reset enable value %j',
    (enableValue) => {
      const result = mapReasoningControls([
        {
          id: 'reasoning_effort',
          currentValue: 'none',
          options: [{ value: 'none' }, { value: 'medium' }],
          _meta: {
            'qwenCode/reasoning': { defaultEffort: 'medium', enableValue },
          },
        },
      ]);
      expect(result).toEqual({
        enabled: false,
        effort: 'medium',
        efforts: ['medium'],
        defaultEffort: 'medium',
        ...(enableValue === 'default' ? { enableValue: 'default' } : {}),
      });
    },
  );

  it.each([false, true, 'false', null, undefined])(
    'preserves only an explicit cannot-enable capability %j for tiered and toggle-only controls',
    (canEnable) => {
      for (const toggleOnly of [false, true]) {
        const result = mapReasoningControls([
          {
            id: 'reasoning_effort',
            currentValue: 'none',
            options: [
              { value: 'none' },
              { value: 'default' },
              ...(toggleOnly ? [] : [{ value: 'low' }, { value: 'high' }]),
            ],
            _meta: { 'qwenCode/reasoning': { canEnable, toggleOnly } },
          },
        ]);
        expect(result?.enabled).toBe(false);
        if (canEnable === false)
          expect(result).toHaveProperty('canEnable', false);
        else expect(result).not.toHaveProperty('canEnable');
      }
    },
  );

  it('maps toggle-only reasoning without exposing an effort list', () => {
    expect(
      mapReasoningControls([
        {
          id: 'reasoning_effort',
          currentValue: 'default',
          options: [{ value: 'none' }, { value: 'default' }],
          _meta: {
            'qwenCode/reasoning': { toggleOnly: true },
          },
        },
      ]),
    ).toEqual({
      enabled: true,
      effort: 'default',
      efforts: [],
    });
  });

  it('maps mandatory reasoning without inventing Thinking off', () => {
    expect(
      mapReasoningControls([
        {
          id: 'reasoning_effort',
          currentValue: 'xhigh',
          options: [{ value: 'low' }, { value: 'medium' }, { value: 'xhigh' }],
          _meta: {
            'qwenCode/reasoning': {
              defaultEffort: 'xhigh',
              thinkingMandatory: true,
            },
          },
        },
      ]),
    ).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
      canDisable: false,
    });
  });

  it('does not restore a dormant effort when the daemon confirms default', () => {
    expect(
      mapReasoningControls([
        {
          id: 'reasoning_effort',
          currentValue: 'default',
          options: [
            { value: 'none', name: 'Thinking off' },
            { value: 'default', name: 'Provider default' },
            { value: 'low', name: 'Daemon Low' },
            { value: 'max', name: 'Daemon Max' },
          ],
        },
      ]),
    ).toEqual({
      enabled: true,
      effort: 'default',
      efforts: ['low', 'max'],
    });
  });
});

describe('mapProviderStatus reasoning preview', () => {
  it('maps a valid preview onto its model entry', () => {
    const result = mapProviderStatus(
      workspaceProvidersWithConfigOptions([
        {
          id: 'reasoning_effort',
          currentValue: 'xhigh',
          options: [
            { value: 'none' },
            { value: 'low' },
            { value: 'medium' },
            { value: 'xhigh' },
          ],
          _meta: {
            'qwenCode/reasoning': { defaultEffort: 'xhigh' },
          },
        },
      ]),
    );

    expect(result.models[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  it.each([
    { name: 'absent', configOptions: undefined },
    { name: 'empty', configOptions: [] },
    {
      name: 'missing Thinking off',
      configOptions: [
        {
          id: 'reasoning_effort',
          currentValue: 'xhigh',
          options: [{ value: 'default' }, { value: 'xhigh' }],
        },
      ],
    },
    {
      name: 'unknown current value',
      configOptions: [
        {
          id: 'reasoning_effort',
          currentValue: 'bogus',
          options: [{ value: 'none' }, { value: 'low' }],
        },
      ],
    },
  ])('ignores $name preview', ({ configOptions }) => {
    const result = mapProviderStatus(
      workspaceProvidersWithConfigOptions(configOptions),
    );
    expect(result.models[0]?.reasoningPreview).toBeUndefined();
  });
});

function workspaceProvidersWithConfigOptions(
  configOptions: unknown[] | undefined,
): DaemonWorkspaceProvidersStatus {
  return {
    v: 1,
    workspaceCwd: '/workspace',
    initialized: true,
    current: { modelId: 'qwen3.8-max' },
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'qwen-oauth',
        current: true,
        models: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            isCurrent: true,
            isRuntime: false,
            ...(configOptions ? { configOptions } : {}),
          },
        ],
      },
    ],
  };
}

describe('getReplayTokenCount', () => {
  it('returns undefined for an empty array', () => {
    expect(getReplayTokenCount([])).toBeUndefined();
  });

  it('returns undefined when no event carries usage', () => {
    const plainChunk: DaemonEvent = {
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'no usage here' },
        },
      },
    };
    expect(getReplayTokenCount([plainChunk, turnComplete])).toBeUndefined();
  });

  it('returns the latest usage, not the first', () => {
    expect(
      getReplayTokenCount([
        usageEvent(1, { inputTokens: 11_000 }),
        turnComplete,
        usageEvent(3, { inputTokens: 23_000 }),
        turnComplete,
      ]),
    ).toBe(23_000);
  });

  it('restores flat persisted usage and ignores newer subagent usage', () => {
    const usage = { inputTokens: 23_000, totalTokens: 25_000 };
    const events: DaemonEvent[] = [
      usageEvent(1, { inputTokens: 11_000 }),
      {
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage },
        },
      },
      {
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            parentToolCallId: 'agent-1',
            usage: { inputTokens: 1_000 },
          },
        },
      },
    ];

    expect(getReplayTokenUsage(events)).toEqual(usage);
    expect(getReplayTokenCount(events)).toBe(23_000);
  });

  it('returns the latest structured usage fields', () => {
    expect(
      getReplayTokenUsage([
        usageEvent(1, {
          cachedReadTokens: 10,
          inputTokens: 11_000,
          outputTokens: 100,
          thoughtTokens: 5,
          totalTokens: 11_105,
        }),
        turnComplete,
        usageEvent(3, {
          cachedReadTokens: 0,
          inputTokens: 23_279,
          outputTokens: 182,
          thoughtTokens: 0,
          totalTokens: 23_461,
        }),
      ]),
    ).toEqual({
      cachedReadTokens: 0,
      inputTokens: 23_279,
      outputTokens: 182,
      thoughtTokens: 0,
      totalTokens: 23_461,
    });
  });

  it('prefers inputTokens over totalTokens and falls back to totalTokens', () => {
    expect(
      getReplayTokenCount([
        usageEvent(1, { inputTokens: 7_000, totalTokens: 7_500 }),
      ]),
    ).toBe(7_000);
    expect(getReplayTokenCount([usageEvent(1, { totalTokens: 7_500 })])).toBe(
      7_500,
    );
  });

  it('ignores non-positive and non-numeric usage values', () => {
    expect(
      getReplayTokenCount([
        usageEvent(1, { inputTokens: 5_000 }),
        usageEvent(2, { inputTokens: 0 }),
        usageEvent(3, { inputTokens: 'NaN-ish' }),
      ]),
    ).toBe(5_000);
  });

  it('skips events with non-record payloads and keeps scanning', () => {
    const nullData = {
      id: 2,
      v: 1,
      type: 'session_update',
      data: null,
    } as unknown as DaemonEvent;
    expect(
      getReplayTokenCount([usageEvent(1, { inputTokens: 500 }), nullData]),
    ).toBe(500);
  });

  it('skips events whose payload getter throws and keeps scanning', () => {
    const throwing = {
      id: 2,
      v: 1,
      type: 'session_update',
    } as DaemonEvent;
    Object.defineProperty(throwing, 'data', {
      get() {
        throw new Error('bad replay payload');
      },
    });
    expect(
      getReplayTokenCount([usageEvent(1, { inputTokens: 500 }), throwing]),
    ).toBe(500);
  });
});

describe('usage_update context window mapping', () => {
  const usageUpdateEvent = (
    id: number,
    fields: Record<string, unknown>,
    meta?: Record<string, unknown>,
  ): DaemonEvent =>
    ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'usage_update',
          ...fields,
          ...(meta ? { _meta: meta } : {}),
        },
      },
    }) as unknown as DaemonEvent;

  it('restores latest main-session used and size from replay usage_update and skips subagents', () => {
    expect(
      getReplayContextUsage([
        usageUpdateEvent(1, { used: 12_906, size: 1_000_000 }),
        usageUpdateEvent(2, { used: 12_932, size: 1_000_000 }),
        usageUpdateEvent(
          3,
          { used: 500, size: 128_000 },
          { parentToolCallId: 'sub-1' },
        ),
      ]),
    ).toEqual({ tokenCount: 12_932, contextWindow: 1_000_000 });
  });

  it('restores context usage across turn_complete and partial replay updates', () => {
    const usageUpdate = usageUpdateEvent(1, { used: 12_000, size: 64_000 });
    const turnComplete = {
      id: 2,
      v: 1,
      type: 'turn_complete',
      promptId: 'turn_1',
      data: {
        stopReason: 'end_turn',
        _meta: { usageUpdate: { used: 16_000, size: 80_000 } },
      },
    } as unknown as DaemonEvent;

    expect(getReplayContextUsage([usageUpdate, turnComplete])).toEqual({
      tokenCount: 16_000,
      contextWindow: 80_000,
    });
    expect(
      getReplayContextUsage([
        usageUpdate,
        turnComplete,
        usageUpdateEvent(3, { used: 18_000 }),
      ]),
    ).toEqual({ tokenCount: 18_000, contextWindow: 80_000 });
  });

  it('updates connection tokenCount and contextWindow on live usage_update', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      usageUpdateEvent(10, { used: 12_932, size: 1_000_000 }),
    );
    expect(next.tokenCount).toBe(12_932);
    expect(next.contextWindow).toBe(1_000_000);
  });

  it('updates connection tokenCount and contextWindow from turn_complete _meta.usageUpdate', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 7,
        v: 1,
        type: 'turn_complete',
        promptId: 'turn_1',
        data: {
          stopReason: 'end_turn',
          _meta: { usageUpdate: { used: 15_400, size: 1_000_000 } },
        },
      } as unknown as DaemonEvent,
    );
    expect(next.tokenCount).toBe(15_400);
    expect(next.contextWindow).toBe(1_000_000);
  });
});

describe('mapWorkspaceSkills', () => {
  it('returns empty commands and skills for undefined status', () => {
    expect(mapWorkspaceSkills(undefined)).toEqual({ commands: [], skills: [] });
  });

  it('maps workspace skills into skill slash commands', () => {
    const status: DaemonWorkspaceSkillsStatus = {
      v: 1,
      workspaceCwd: '/ws',
      initialized: true,
      skills: [
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review a GitHub pull request',
          level: 'bundled',
          modelInvocable: true,
          argumentHint: '<pr-number>',
        },
        {
          kind: 'skill',
          status: 'ok',
          name: 'deep-research',
          description: '',
          level: 'bundled',
          modelInvocable: false,
        },
        {
          kind: 'skill',
          status: 'disabled',
          name: 'disabled-skill',
          description: 'Disabled in settings',
          level: 'project',
          modelInvocable: true,
        },
      ],
    };

    const result = mapWorkspaceSkills(status);

    expect(result.skills).toEqual(['review', 'deep-research']);
    expect(result.commands).toEqual([
      {
        name: 'review',
        description: 'Review a GitHub pull request',
        displayCategory: 'skill',
        argumentHint: '<pr-number>',
        raw: {
          name: 'review',
          description: 'Review a GitHub pull request',
          input: { hint: '<pr-number>' },
          _meta: { source: 'skill' },
        },
      },
      {
        name: 'deep-research',
        description: '',
        displayCategory: 'skill',
        raw: {
          name: 'deep-research',
          description: '',
          input: null,
          _meta: { source: 'skill' },
        },
      },
    ]);
  });
});

describe('updateConnectionFromDaemonEvent', () => {
  it('accepts absolute summary counts from the main session including rewinds', () => {
    const event = (count: unknown, parentToolCallId?: string): DaemonEvent => ({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'session_info_update',
          _meta: { contextSummaryCount: count, parentToolCallId },
        },
      },
    });
    const first = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      event(10),
    );
    expect(first.contextSummaryCount).toBe(10);
    expect(applyEvent(first, event(11, 'child'))).toBe(first);
    for (const invalid of [undefined, -1, 1.5, '11'])
      expect(applyEvent(first, event(invalid))).toBe(first);
    expect(applyEvent(first, event(0)).contextSummaryCount).toBe(0);
  });
  it('updates and clears the authoritative Goal snapshot', () => {
    const goal = {
      goalId: 'goal-1',
      revision: 2,
      objective: 'ship safely',
      status: 'active',
      evidenceCursor: { recordId: 'record-1' },
      turnCount: 3,
      activeTimeMs: 4_000,
      tokensUsed: 1_234,
      tokenBudget: 30_000_000,
      createdAt: 10,
      updatedAt: 20,
    };
    const active = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: { goalState: { v: 2, goal, activity: 'running' } },
          },
        },
      } as DaemonEvent,
    );
    expect(active.goalState).toEqual({
      v: 2,
      goal,
      activity: 'running',
    });

    const cleared = applyEvent(active, {
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          _meta: { goalState: { v: 2, goal: null, activity: 'idle' } },
        },
      },
    } as DaemonEvent);
    expect(cleared.goalState).toEqual({
      v: 2,
      goal: null,
      activity: 'idle',
    });
  });

  it('does not regress the same Goal to an older revision', () => {
    const goal = {
      goalId: 'goal-1',
      revision: 7,
      objective: 'newer objective',
      status: 'paused' as const,
      evidenceCursor: { recordId: 'record-1' },
      turnCount: 3,
      activeTimeMs: 4_000,
      createdAt: 10,
      updatedAt: 30,
    };
    const current: DaemonConnectionState = {
      status: 'connected',
      workspaceCwd: '/workspace',
      goalState: { v: 2, goal, activity: 'idle' },
    };
    const next = applyEvent(current, {
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          _meta: {
            goalState: {
              v: 2,
              activity: 'running',
              goal: { ...goal, revision: 6, status: 'active', updatedAt: 20 },
            },
          },
        },
      },
    } as DaemonEvent);

    expect(next.goalState).toBe(current.goalState);
  });

  it('orders equal-revision Goal snapshots by updatedAt', () => {
    const current = {
      v: 2 as const,
      activity: 'idle' as const,
      goal: {
        goalId: 'goal-1',
        revision: 7,
        objective: 'ship safely',
        status: 'paused' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 3,
        activeTimeMs: 4_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const stale = {
      ...current,
      activity: 'running' as const,
      goal: { ...current.goal, status: 'active' as const, updatedAt: 20 },
    };

    expect(selectGoalState(current, stale)).toBe(current);
  });

  it('holds a bare-null Goal read back from the Goal it never observed', () => {
    // The stamp is what separates "the daemon cleared the goal I read" from
    // "the daemon answered before the goal I now hold existed".
    const created = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-new',
        revision: 1,
        objective: 'ship safely',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: 10,
        updatedAt: 20,
      },
    };
    const bareNull = { v: 2 as const, goal: null, activity: 'idle' as const };

    // Issued while goal-less: cannot clear the goal that landed meanwhile...
    expect(selectGoalStateFromRead(created, bareNull, undefined)).toBe(created);
    // ...and leaves no tombstone, so the goal's own later frames still apply.
    expect(selectGoalState(created, { ...created, activity: 'idle' })).toEqual({
      ...created,
      activity: 'idle',
    });
    // Issued while holding this goal: the clear is authoritative.
    expect(
      selectGoalStateFromRead(created, bareNull, 'goal-new').goal,
    ).toBeNull();
    // A tombstoned clear is authoritative whatever the read observed.
    expect(
      selectGoalStateFromRead(
        created,
        {
          ...bareNull,
          clearedGoal: { goalId: 'goal-new', revision: 2, updatedAt: 30 },
        },
        undefined,
      ).goal,
    ).toBeNull();
  });

  it('does not resurrect a cleared Goal from a stale snapshot', () => {
    const active = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 7,
        objective: 'ship safely',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 3,
        activeTimeMs: 4_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const cleared = selectGoalState(active, {
      v: 2,
      goal: null,
      activity: 'idle',
    });

    expect(selectGoalState(cleared, active)).toBe(cleared);
  });

  it('does not resurrect a replaced Goal from a stale snapshot', () => {
    // A replacement mints a new goalId and `goal-runtime` sends no
    // `clearedGoal` tombstone for it, so the replaced goal's ordering identity
    // is the only thing that can reject its late frames.
    const replaced = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-a',
        revision: 4,
        objective: 'first objective',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-a' },
        turnCount: 2,
        activeTimeMs: 2_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const replacement = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-b',
        revision: 1,
        objective: 'replacement objective',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-b' },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: 40,
        updatedAt: 50,
      },
    };

    const current = selectGoalState(replaced, replacement);
    expect(current).toBe(replacement);
    expect(selectGoalState(current, replaced)).toBe(current);
  });

  it('keeps rejecting a replaced Goal across further replacements', () => {
    const first = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-a',
        revision: 4,
        objective: 'first objective',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-a' },
        turnCount: 2,
        activeTimeMs: 2_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const second = {
      ...first,
      goal: {
        ...first.goal,
        goalId: 'goal-b',
        revision: 1,
        objective: 'second objective',
        updatedAt: 50,
      },
    };
    const third = {
      ...first,
      goal: {
        ...first.goal,
        goalId: 'goal-c',
        revision: 1,
        objective: 'third objective',
        updatedAt: 70,
      },
    };

    const current = selectGoalState(selectGoalState(first, second), third);
    expect(current).toBe(third);
    expect(selectGoalState(current, first)).toBe(current);
    expect(selectGoalState(current, second)).toBe(current);
  });

  it('does not resurrect a cleared Goal after a new Goal starts', () => {
    const active = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 7,
        objective: 'ship safely',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 3,
        activeTimeMs: 4_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const cleared = selectGoalState(active, {
      v: 2,
      goal: null,
      activity: 'idle',
    });
    const next = selectGoalState(cleared, {
      ...active,
      goal: {
        ...active.goal,
        goalId: 'goal-2',
        revision: 1,
        objective: 'next objective',
        updatedAt: 60,
      },
    });

    // The cleared goal's identity survives the new goal, so a frame the daemon
    // emitted before the clear cannot come back over it.
    expect(selectGoalState(next, active)).toBe(next);
  });

  it('accepts a superseded Goal again when the daemon advances its revision', () => {
    const first = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-a',
        revision: 4,
        objective: 'first objective',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-a' },
        turnCount: 2,
        activeTimeMs: 2_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const second = {
      ...first,
      goal: {
        ...first.goal,
        goalId: 'goal-b',
        revision: 1,
        objective: 'second objective',
        updatedAt: 50,
      },
    };
    const revived = {
      ...first,
      goal: { ...first.goal, revision: 5, updatedAt: 80 },
    };

    const current = selectGoalState(first, second);
    expect(selectGoalState(current, revived)).toBe(revived);
  });

  it('does not apply a delayed clear tombstone to a replacement Goal', () => {
    const replacement = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-h',
        revision: 1,
        objective: 'replacement',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-h' },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: 40,
        updatedAt: 50,
      },
    };
    const current: DaemonConnectionState = {
      status: 'connected',
      workspaceCwd: '/workspace',
      goalState: replacement,
    };
    const next = applyEvent(current, {
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          _meta: {
            goalState: {
              v: 2,
              goal: null,
              activity: 'idle',
              clearedGoal: {
                goalId: 'goal-g',
                revision: 4,
                updatedAt: 30,
              },
            },
          },
        },
      },
    } as DaemonEvent);

    expect(next.goalState).toBe(replacement);
  });

  it('carries limitKind through from the wire', () => {
    // The mapper rebuilds the Goal record field-by-field after validating it,
    // which is exactly how a newly added field gets dropped in silence. No
    // client logic keys off `limitKind` any more (resumability is decided by
    // status alone; the reducer resumes an evidence-limited Goal by restarting
    // its window), but the wire copy is the client's only copy of the record
    // -- the pin is that mapping does not quietly narrow it.
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'usage_limited',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                  lastReason: 'evidence catalog exhausted',
                  limitKind: 'evidence_catalog',
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    expect(next.goalState?.goal).toMatchObject({
      status: 'usage_limited',
      limitKind: 'evidence_catalog',
    });
  });

  it('carries a token_budget limitKind through from the wire', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'usage_limited',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                  lastReason: 'The Goal spent its autonomous token budget.',
                  limitKind: 'token_budget',
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    expect(next.goalState?.goal).toMatchObject({
      status: 'usage_limited',
      limitKind: 'token_budget',
    });
  });

  it.each(['turn_budget', 'time_budget'])(
    'carries a %s limitKind through from the wire',
    (limitKind) => {
      // The mapper enumerates the kinds by value, so a kind it does not name
      // is dropped on the live path even though the daemon sent it.
      const next = applyEvent(
        { status: 'connected', workspaceCwd: '/workspace' },
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'idle',
                  goal: {
                    goalId: 'goal-1',
                    revision: 3,
                    objective: 'ship it',
                    status: 'usage_limited',
                    evidenceCursor: { recordId: 'record-1' },
                    turnCount: 20,
                    activeTimeMs: 1_800_000,
                    turnBudget: 20,
                    activeTimeBudgetMs: 1_800_000,
                    createdAt: 1,
                    updatedAt: 2,
                    limitKind,
                  },
                },
              },
            },
          },
        } as DaemonEvent,
      );

      expect(next.goalState?.goal).toMatchObject({
        limitKind,
        turnBudget: 20,
        activeTimeBudgetMs: 1_800_000,
      });
    },
  );

  it('leaves out the cadence ceilings when the daemon omits them', () => {
    // Spreading them in unconditionally would leave `turnBudget: undefined` on
    // the record, which renders the same but does not compare the same.
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'running',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'active',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    const goal = next.goalState?.goal;
    expect(goal).toBeDefined();
    expect(Object.keys(goal!)).not.toContain('turnBudget');
    expect(Object.keys(goal!)).not.toContain('activeTimeBudgetMs');
  });

  it('drops the checkpoint health an older daemon still sends', () => {
    // Goals no longer run evidence checkpoints and no surface draws these
    // two fields, so the field-by-field rebuild leaves them behind.
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'active',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                  checkpointStalls: 2,
                  lastCheckpointFailure: 'Error: provider failed',
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    expect(next.goalState?.goal).toMatchObject({ status: 'active' });
    expect(next.goalState?.goal).not.toHaveProperty('checkpointStalls');
    expect(next.goalState?.goal).not.toHaveProperty('lastCheckpointFailure');
  });

  it('drops an unknown limitKind rather than passing it through', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'paused',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                  limitKind: 'not-a-kind',
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    expect(next.goalState?.goal?.limitKind).toBeUndefined();
  });

  it('leaves out the spend keys when the daemon omits them', () => {
    // Older daemons send neither field. Spreading them in unconditionally
    // would leave `tokensUsed: undefined` on the record, which reads the same
    // to the renderer but not to the structural comparisons this state goes
    // through.
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'running',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'active',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    const goal = next.goalState?.goal;
    expect(goal).toBeDefined();
    expect(Object.keys(goal!)).not.toContain('tokensUsed');
    expect(Object.keys(goal!)).not.toContain('tokenBudget');
  });

  it('ignores malformed Goal snapshots', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      workspaceCwd: '/workspace',
      goalState: { v: 2, goal: null, activity: 'idle' },
    };
    const next = applyEvent(current, {
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          _meta: { goalState: { v: 2, goal: {}, activity: 'running' } },
        },
      },
    } as DaemonEvent);

    expect(next.goalState).toBe(current.goalState);
  });

  it('updates and clears the current git branch', () => {
    const changed = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace', gitBranch: 'main' },
      {
        v: 1,
        type: 'git_branch_changed',
        data: { workspaceCwd: '/workspace', branch: 'feature/web-shell' },
      },
    );
    expect(changed.gitBranch).toBe('feature/web-shell');

    const cleared = applyEvent(changed, {
      v: 1,
      type: 'git_branch_changed',
      data: { workspaceCwd: '/workspace', branch: null },
    });
    expect(cleared.gitBranch).toBeUndefined();
  });

  it('ignores git branch changes from a previous workspace', () => {
    const current = {
      status: 'connected' as const,
      workspaceCwd: '/workspace/current',
      gitBranch: 'main',
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_branch_changed',
      data: { workspaceCwd: '/workspace/previous', branch: 'stale-branch' },
    });

    expect(next).toBe(current);
  });

  it('ignores git branch changes for standalone sessions', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      sessionContext: { kind: 'standalone' },
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_branch_changed',
      data: { branch: 'internal-runtime-branch' },
    });

    expect(next).toBe(current);
  });

  it('ignores git branch changes for Live sessions', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      sessionContext: { kind: 'live' },
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_branch_changed',
      data: { branch: 'internal-runtime-branch' },
    });

    expect(next).toBe(current);
  });

  it('stores the enriched git status pushed for the current workspace', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        v: 1,
        type: 'git_status_changed',
        data: {
          v: 2,
          workspaceCwd: '/workspace',
          branch: 'main',
          staged: 2,
          computedAt: 1_700_000_000_000,
        },
      },
    );

    expect(next.gitStatus).toMatchObject({
      workspaceCwd: '/workspace',
      branch: 'main',
      staged: 2,
    });
  });

  it('ignores git status pushes from a previous workspace', () => {
    const current = {
      status: 'connected' as const,
      workspaceCwd: '/workspace/current',
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_status_changed',
      data: {
        v: 2,
        workspaceCwd: '/workspace/previous',
        branch: 'stale-branch',
        staged: 9,
      },
    });

    expect(next).toBe(current);
  });

  it('ignores git status pushes for standalone sessions', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      sessionContext: { kind: 'standalone' },
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_status_changed',
      data: { v: 2, branch: 'main', staged: 3 },
    });

    expect(next).toBe(current);
  });

  it('ignores git status pushes for Live sessions', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      sessionContext: { kind: 'live' },
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_status_changed',
      data: {
        v: 2,
        branch: 'internal-runtime-branch',
        staged: 1,
      },
    });

    expect(next).toBe(current);
  });

  it('replaces commands and skills from an available_commands_update', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      availableCommandsEvent(
        [{ name: 'review', description: 'Review a PR', input: null }],
        ['review'],
      ),
    );

    expect(next.commands?.map((command) => command.name)).toEqual(['review']);
    expect(next.skills).toEqual(['review']);
  });

  it('maps command aliases from available_commands_update metadata', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      availableCommandsEvent(
        [
          {
            name: 'compress',
            description: 'Compress context',
            input: null,
            _meta: { source: 'builtin-command', altNames: ['summarize'] },
          },
        ],
        [],
      ),
    );

    expect(next.commands).toEqual([
      expect.objectContaining({
        name: 'compress',
        source: 'builtin-command',
        altNames: ['summarize'],
      }),
    ]);
  });

  it('reads nested availableSkills from the daemon wire shape', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'review', description: 'Review a PR', input: null },
            ],
            _meta: { availableSkills: ['review'] },
          },
        },
      } as DaemonEvent,
    );

    expect(next.skills).toEqual(['review']);
  });

  it('prefers flat availableSkills when both wire shapes are present', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [],
            availableSkills: ['flat-skill'],
            _meta: { availableSkills: ['nested-skill'] },
          },
        },
      } as DaemonEvent,
    );

    expect(next.skills).toEqual(['flat-skill']);
  });

  it('clears stale commands when the update reports an empty list', () => {
    // The daemon snapshot is authoritative: a list that shrank to empty must
    // not leave the previous commands autocompleting. Keying on length would
    // preserve the stale entries.
    const next = applyEvent(
      {
        status: 'connected',
        workspaceCwd: '/workspace',
        commands: [
          {
            name: 'review',
            description: '',
            raw: { name: 'review', description: '', input: null },
          },
        ],
        skills: ['review'],
      },
      availableCommandsEvent([], []),
    );

    expect(next.commands).toEqual([]);
    expect(next.skills).toEqual([]);
  });
});

describe('Plan connection state', () => {
  it.each(['approval_mode_changed', 'session_snapshot'])(
    'maps workflow and execution permission together from %s',
    (type) => {
      const planning = applyEvent(
        { status: 'connected' },
        {
          id: 1,
          v: 1,
          type,
          data: {
            next: 'plan',
            currentApprovalMode: 'plan',
            planExecutionMode: 'yolo',
          },
        },
      );
      expect(planning).toMatchObject({
        currentMode: 'plan',
        planExecutionMode: 'yolo',
      });
      const done = applyEvent(planning, {
        id: 2,
        v: 1,
        type,
        data: { next: 'yolo', currentApprovalMode: 'yolo' },
      });
      expect(done.currentMode).toBe('yolo');
      expect(done.planExecutionMode).toBeUndefined();
    },
  );

  it('ignores approval_mode_changed targeting another session', () => {
    const current = {
      status: 'connected' as const,
      sessionId: 'sess-b',
      currentMode: 'plan',
      planExecutionMode: 'default',
    };
    const next = applyEvent(current, {
      id: 1,
      v: 1,
      type: 'approval_mode_changed',
      data: {
        sessionId: 'sess-a',
        previous: 'default',
        next: 'yolo',
        persisted: true,
      },
    });
    expect(next).toBe(current);

    const matching = applyEvent(current, {
      id: 2,
      v: 1,
      type: 'approval_mode_changed',
      data: {
        sessionId: 'sess-b',
        previous: 'plan',
        next: 'auto-edit',
        persisted: false,
      },
    });
    expect(matching.currentMode).toBe('auto-edit');
    expect(matching.planExecutionMode).toBeUndefined();
  });

  it('reads execution permission only while the context is in Plan', () => {
    const context = {
      v: 1 as const,
      sessionId: 's',
      workspaceCwd: '/workspace',
      state: {
        modes: {
          currentModeId: 'plan',
          _meta: { planExecutionMode: 'auto-edit' },
        },
      },
    };
    expect(getPlanExecutionMode(context)).toBe('auto-edit');
    context.state.modes.currentModeId = 'default';
    expect(getPlanExecutionMode(context)).toBeUndefined();
  });
});

describe('background execution state', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 10,
  };
  it('starts explicitly and ignores another execution terminal', () => {
    const started = applyEvent(
      { status: 'connected' },
      {
        v: 1,
        id: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Continue' },
            _meta: {
              source: 'background_notification_turn_started',
              backgroundTurn,
            },
          },
        },
      },
    );
    expect(started.backgroundTurn).toEqual(backgroundTurn);
    const stale = applyEvent(started, {
      ...turnComplete,
      data: { promptId: 'older-turn' },
    });
    expect(stale).toBe(started);
    expect(
      applyEvent(stale, { ...turnComplete, data: { promptId: 'auto-1' } })
        .backgroundTurn,
    ).toBeUndefined();
  });
  it('does not infer running state from arbitrary persisted reply metadata', () => {
    expect(
      applyEvent(
        { status: 'connected' },
        {
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              _meta: {
                source: 'background_notification_response',
                backgroundTurn,
              },
            },
          },
        },
      ).backgroundTurn,
    ).toBeUndefined();
  });
});

it('does not revive a completed background turn from its repeated start', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const finished = applyEvent(
    { status: 'connected', backgroundTurn },
    { ...turnComplete, data: { promptId: 'auto-1' } },
  );
  const replayed = applyEvent(finished, {
    v: 1,
    id: 100,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        _meta: {
          source: 'background_notification_turn_started',
          backgroundTurn,
        },
      },
    },
  });
  expect(replayed.backgroundTurn).toBeUndefined();
});

describe('Workflow mode configuration', () => {
  const option = (requested: boolean, available = true) => ({
    id: 'workflow_mode',
    type: 'select',
    currentValue: requested ? 'on' : 'off',
    options: [{ value: 'off' }, { value: 'on' }],
    _meta: {
      'qwen.workflowMode': { available, effective: requested && available },
    },
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'maps requested=%s independently of available=%s',
    (requested, available) => {
      expect(mapWorkflowMode([option(requested, available)])).toEqual({
        workflowModeStatus: 'ready',
        workflowMode: {
          requested,
          available,
          effective: requested && available,
        },
      });
    },
  );

  it.each([
    ['missing metadata', { ...option(true), _meta: undefined }],
    [
      'nonboolean availability',
      {
        ...option(true),
        _meta: { 'qwen.workflowMode': { available: 'true', effective: true } },
      },
    ],
    [
      'contradictory effectiveness',
      {
        ...option(true),
        _meta: { 'qwen.workflowMode': { available: false, effective: true } },
      },
    ],
    ['invalid requested value', { ...option(true), currentValue: true }],
    ['missing off choice', { ...option(true), options: [{ value: 'on' }] }],
    [
      'invalid reason',
      {
        ...option(true),
        _meta: {
          'qwen.workflowMode': { available: true, effective: true, reason: 7 },
        },
      },
    ],
  ])('does not advertise malformed %s as off', (_name, invalid) => {
    expect(mapWorkflowMode([invalid])).toEqual({
      workflowModeStatus: 'unknown',
      workflowMode: undefined,
    });
  });

  it('distinguishes duplicate/unknown data from authoritative omission', () => {
    expect(
      mapWorkflowMode([option(true), option(false)]).workflowModeStatus,
    ).toBe('unknown');
    expect(mapWorkflowMode(undefined).workflowModeStatus).toBe('unknown');
    const current: DaemonConnectionState = {
      status: 'connected',
      workflowMode: { requested: true, available: true, effective: true },
      workflowModeStatus: 'ready',
      context: {
        v: 1,
        sessionId: 's',
        workspaceCwd: '/workspace',
        state: { configOptions: [option(true)] },
      },
    };
    expect(applyConfigOptions(current, undefined)).toMatchObject({
      workflowMode: current.workflowMode,
      workflowModeStatus: 'unknown',
      context: current.context,
    });
    expect(applyConfigOptions(current, [])).toMatchObject({
      workflowMode: undefined,
      workflowModeStatus: 'unsupported',
      context: { state: { configOptions: [] } },
    });
  });

  it.each([false, true])(
    'reads wrapped=%s config notifications without treating a synthetic snapshot as omission',
    (wrapped) => {
      const update = {
        sessionUpdate: 'config_option_update',
        configOptions: [option(true)],
      };
      const event = {
        v: 1,
        type: 'session_update',
        data: wrapped ? { update } : update,
      } as DaemonEvent;
      expect(getConfigOptionsUpdate(event)).toEqual({
        configOptions: update.configOptions,
      });
      const persistedUpdate = {
        ...update,
        _meta: { 'qwenCode/reasoningSelectionPersisted': true },
      };
      expect(
        getConfigOptionsUpdate({
          ...event,
          data: wrapped ? { update: persistedUpdate } : persistedUpdate,
        } as DaemonEvent),
      ).toEqual({
        configOptions: update.configOptions,
        reasoningPersisted: true,
      });
      expect(
        getConfigOptionsUpdate({
          v: 1,
          type: 'session_snapshot',
          data: { sessionId: 's' },
        } as DaemonEvent),
      ).toBeUndefined();
    },
  );
});

it('preserves reasoningPreview and description when applySessionConfigContext updates models', () => {
  const providers = workspaceProvidersWithConfigOptions([
    {
      id: 'reasoning_effort',
      currentValue: 'high',
      options: [{ value: 'none' }, { value: 'low' }, { value: 'high' }],
      _meta: { 'qwenCode/reasoning': { defaultEffort: 'high' } },
    },
  ]);
  providers.providers[0]!.models[0]!.description = 'Flagship coding model';
  const current: DaemonConnectionState = {
    status: 'connected',
    providers,
    models: mapProviderStatus(providers).models,
  };
  const after = applySessionConfigContext(
    current,
    {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      state: {
        models: {
          currentModelId: 'qwen3.8-max',
          availableModels: [{ modelId: 'qwen3.8-max', name: 'Qwen 3.8 Max' }],
        },
      },
    },
    current.models,
  );
  expect(after.models).toEqual([
    expect.objectContaining({
      id: 'qwen3.8-max',
      description: 'Flagship coding model',
      reasoningPreview: {
        enabled: true,
        effort: 'high',
        efforts: ['low', 'high'],
        defaultEffort: 'high',
      },
    }),
  ]);
});

it('preserves provider route metadata when session context replaces model details', () => {
  const providers = workspaceProvidersWithConfigOptions(undefined);
  const providerModel = providers.providers[0]!.models[0]!;
  providerModel.preferenceKey = 'qwen-oauth/qwen3.8-max#route-a';
  providerModel.registryRouteKey = 'route-a';
  providerModel.endpointHost = 'api.example.test';
  const current: DaemonConnectionState = {
    status: 'connected',
    providers,
    models: mapProviderStatus(providers).models,
  };
  const after = applySessionConfigContext(
    current,
    {
      v: 1,
      sessionId: 'session-route',
      workspaceCwd: '/workspace',
      state: {
        models: {
          currentModelId: 'qwen3.8-max',
          availableModels: [{ modelId: 'qwen3.8-max', name: 'Qwen 3.8 Max' }],
        },
      },
    },
    current.models,
  );
  expect(after.models?.[0]).toMatchObject({
    id: 'qwen3.8-max',
    preferenceKey: 'qwen-oauth/qwen3.8-max#route-a',
    registryRouteKey: 'route-a',
    endpointHost: 'api.example.test',
  });
});

describe('model turn boundary mapping', () => {
  it('maps model_pending_changed only onto the matching session', () => {
    const base: DaemonConnectionState = {
      status: 'connected',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
    };
    const other = applyEvent(base, {
      v: 1,
      type: 'model_pending_changed',
      data: {
        sessionId: 'session-2',
        revision: 4,
        epoch: 'e1',
        id: 'pending-x',
        modelId: 'beta',
      },
    } as DaemonEvent);
    expect(other).toBe(base);

    const pending = applyEvent(base, {
      v: 1,
      type: 'model_pending_changed',
      data: {
        sessionId: 'session-1',
        revision: 4,
        epoch: 'e1',
        id: 'pending-1',
        modelId: 'beta',
      },
    } as DaemonEvent);
    expect(pending.modelBoundary).toEqual({
      sessionId: 'session-1',
      revision: 4,
      epoch: 'e1',
      id: 'pending-1',
      modelId: 'beta',
    });

    const cleared = applyEvent(pending, {
      v: 1,
      type: 'model_pending_changed',
      data: { sessionId: 'session-1', revision: 5, epoch: 'e1' },
    } as DaemonEvent);
    expect(cleared.modelBoundary).toEqual({
      sessionId: 'session-1',
      revision: 5,
      epoch: 'e1',
      id: undefined,
      modelId: undefined,
    });

    const stale = applyEvent(cleared, {
      v: 1,
      type: 'model_pending_changed',
      data: {
        sessionId: 'session-1',
        revision: 3,
        epoch: 'e1',
        id: 'pending-old',
        modelId: 'alpha',
      },
    } as DaemonEvent);
    expect(stale.modelBoundary).toBe(cleared.modelBoundary);
  });

  it('ignores malformed model_pending_changed snapshots', () => {
    const base: DaemonConnectionState = {
      status: 'connected',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      modelBoundary: {
        sessionId: 'session-1',
        revision: 3,
        epoch: 'e1',
        id: 'pending-1',
        modelId: 'beta',
      },
    };
    const baseData = { sessionId: 'session-1', epoch: 'e1' };
    for (const data of [
      { ...baseData, revision: -1 },
      { ...baseData, revision: 4, epoch: 123 },
      { ...baseData, revision: 4, id: '' },
      { ...baseData, revision: 4, id: 'intent' },
      { ...baseData, revision: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const next = applyEvent(base, {
        v: 1,
        type: 'model_pending_changed',
        data,
      } as unknown as DaemonEvent);
      expect(next).toBe(base);
    }
  });

  it('keeps the newer boundary when session context carries a stale revision', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      modelBoundary: {
        sessionId: 'session-1',
        revision: 5,
        epoch: 'e1',
        id: 'pending-1',
        modelId: 'beta',
      },
    };
    const context = (revision: number, id?: string, modelId?: string) => ({
      v: 1 as const,
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      state: {
        modelBoundary: {
          revision,
          epoch: 'e1',
          ...(id ? { id } : {}),
          ...(modelId ? { modelId } : {}),
        },
      },
    });
    const stale = applySessionConfigContext(
      current,
      context(4, 'pending-old', 'alpha'),
      current.models,
    );
    expect(stale.modelBoundary).toBe(current.modelBoundary);

    const fresh = applySessionConfigContext(
      current,
      context(6),
      current.models,
    );
    expect(fresh.modelBoundary).toMatchObject({
      sessionId: 'session-1',
      revision: 6,
      epoch: 'e1',
    });
    expect(fresh.modelBoundary?.id).toBeUndefined();
  });
});
