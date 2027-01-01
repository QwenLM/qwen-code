/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { tokenPlanProvider } from '@qwen-code/qwen-code-core/providers/all-providers.js';
import { type CommandContext } from './types.js';
import { effortCommand } from './effort-command.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// t() returns the key verbatim so assertions can match on the key text.
vi.mock('@qwen-code/serve/support/i18n/index.js', () => ({
  t: vi.fn((key: string) => key),
}));

describe('effortCommand', () => {
  let setReasoningEffort: ReturnType<typeof vi.fn>;
  let getReasoningEffort: ReturnType<typeof vi.fn>;
  let setValue: ReturnType<typeof vi.fn>;
  let context: CommandContext;

  beforeEach(() => {
    // Stateful by default so the read-back in the success path mirrors the real
    // Config: setReasoningEffort lands the tier, getReasoningEffort reflects it.
    let currentEffort: string | undefined;
    setReasoningEffort = vi.fn((effort?: string) => {
      currentEffort = effort;
    });
    getReasoningEffort = vi.fn(() => currentEffort);
    setValue = vi.fn();
    context = createMockCommandContext({
      services: {
        config: {
          getReasoningEffort,
          setReasoningEffort,
          getModelPreferenceKey: () => undefined,
          getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
        } as unknown as Config,
        settings: {
          setValue,
          isTrusted: true,
          user: { settings: {} },
          workspace: { settings: {} },
        } as never,
      },
    });
  });

  it('opens the picker dialog when called with no args interactively', async () => {
    const res = await effortCommand.action!(context, '');
    expect(res).toMatchObject({ type: 'dialog', dialog: 'effort' });
    expect(setReasoningEffort).not.toHaveBeenCalled();
  });

  it('does not open an empty picker for a toggle-only model', async () => {
    Object.assign(context.services.config!, {
      getModel: () => 'toggle-model',
      getAuthType: () => 'openai',
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            toggleOnly: true,
            disableField: 'enable_thinking',
          },
        },
      }),
    });
    const res = await effortCommand.action!(context, '');
    expect(res).toMatchObject({ type: 'message', messageType: 'info' });
  });

  it('does not answer an explicit tier with an empty choice list', async () => {
    Object.assign(context.services.config!, {
      getModel: () => 'toggle-model',
      getAuthType: () => 'openai',
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            toggleOnly: true,
            disableField: 'enable_thinking',
          },
        },
      }),
    });
    const res = await effortCommand.action!(context, 'medium');
    expect(res).toMatchObject({ type: 'message', messageType: 'info' });
    expect(res).not.toMatchObject({ messageType: 'error' });
    expect(JSON.stringify(res)).not.toContain('Choose one of:');
    expect(setReasoningEffort).not.toHaveBeenCalled();
  });

  it('lists tiers when called with no args non-interactively', async () => {
    const nonInteractive = { ...context, executionMode: 'non_interactive' };
    const res = await effortCommand.action!(
      nonInteractive as typeof context,
      '',
    );
    expect(res).toMatchObject({ type: 'message', messageType: 'info' });
    expect(getReasoningEffort).toHaveBeenCalled();
    expect(setReasoningEffort).not.toHaveBeenCalled();
  });

  it.each(['low', 'high', 'max'] as const)(
    'reports the effective state for saved %s without changing settings',
    async (effort) => {
      // deepseek-v4-pro on Token Plan offers only high/max, so a saved low
      // falls back to the provider default.
      const spec = tokenPlanProvider.models!.find(
        (m) => m.id === 'deepseek-v4-pro',
      )!;
      Object.assign(context.services.config!, {
        getModel: () => spec.id,
        getAuthType: () => 'openai',
        getResolvedModelConfig: () => spec,
      });
      getReasoningEffort.mockReturnValue(effort);
      const res = await effortCommand.action!(
        { ...context, executionMode: 'non_interactive' },
        '',
      );
      expect((res as { content: string }).content).toContain(
        effort === 'low'
          ? 'using the model/provider default'
          : 'Current reasoning effort:',
      );
      expect(setValue).not.toHaveBeenCalled();
      expect(setReasoningEffort).not.toHaveBeenCalled();
    },
  );

  it('keeps an ACP tier selection available over a flat provider field', async () => {
    Object.assign(context.services.config!, {
      getModel: () => 'alias',
      getContentGeneratorConfig: () => ({
        model: 'alias',
        authType: 'openai',
        baseUrl: 'https://proxy.example/v1',
        extra_body: { reasoning_effort: 'low' },
      }),
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            disableField: 'enable_thinking',
            efforts: ['low', 'high'],
          },
        },
      }),
    });
    const setSessionEffort = vi.fn();
    context.session.setReasoningEffort = setSessionEffort;
    await effortCommand.action!(context, 'high');
    expect(setSessionEffort).toHaveBeenCalledWith('high');
    expect(setValue).not.toHaveBeenCalled();
  });

  it.each([
    [false, undefined, 'Thinking is off.'],
    [undefined, { enabled: false }, 'Thinking is off.'],
    [undefined, undefined, 'Using the model default ({{effort}}).'],
    [undefined, { effort: 'low' }, 'Current reasoning effort:'],
  ] as const)(
    'reports reasoning %j with override %j without saving',
    async (reasoning, override, expected) => {
      Object.assign(context.services.config!, {
        getModel: () => 'qwen3-27b',
        getContentGeneratorConfig: () => ({
          model: 'qwen3-27b',
          authType: 'openai',
          baseUrl: 'https://proxy.example/v1',
          reasoning,
          extra_body: { reasoning: override },
        }),
        getResolvedModelConfig: () => ({
          capabilities: {
            reasoning: {
              thinking: true,
              disableField: 'enable_thinking',
              efforts: ['low', 'high'],
              defaultEffort: 'high',
            },
          },
        }),
      });
      const result = await effortCommand.action!(
        { ...context, executionMode: 'non_interactive' },
        '',
      );
      expect(result).toMatchObject({
        content: expect.stringContaining(expected),
      });
      if (override) {
        expect(await effortCommand.action!(context, 'high')).toMatchObject({
          messageType: 'error',
          content: expect.stringContaining('extra_body'),
        });
      }
      expect(setValue).not.toHaveBeenCalled();
      expect(setReasoningEffort).not.toHaveBeenCalled();
    },
  );

  it('sets and persists a valid tier', async () => {
    const res = await effortCommand.action!(context, 'high');
    expect(setReasoningEffort).toHaveBeenCalledWith('high');
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'model.reasoningEffort',
      'high',
    );
    expect(res).toMatchObject({ messageType: 'info' });
  });

  it('persists effort for the active model route when preferences are enabled', async () => {
    const route = 'openai/model.v2';
    const settings = context.services.settings!;
    const preferences = { [route]: { reasoning: { effort: 'high' } } };
    const setModelPreferences = vi.fn();
    Object.assign(settings, {
      forScope: () => ({ settings: {} }),
      merged: { model: { preferences } },
    });
    Object.assign(context.services.config!, {
      getModelPreferenceKey: () => route,
      setModelPreferences,
    });

    await effortCommand.action!(context, 'high');

    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      ['model', 'preferences', route, 'reasoning', 'effort'],
      'high',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(setModelPreferences).toHaveBeenCalledWith(preferences, 'reasoning');
    expect(setReasoningEffort).not.toHaveBeenCalled();
  });

  it('reports thinking is still off when policy disables reasoning', async () => {
    const route = 'openai/model.v2';
    const settings = context.services.settings!;
    const setModelPreferences = vi.fn();
    Object.assign(settings, {
      forScope: () => ({ settings: {} }),
      merged: { model: { preferences: {} } },
      system: {
        settings: {
          model: {
            preferences: { [route]: { reasoning: { enabled: false } } },
          },
        },
      },
    });
    Object.assign(context.services.config!, {
      getModelPreferenceKey: () => route,
      setModelPreferences,
    });
    setReasoningEffort.mockImplementation(() => {});
    getReasoningEffort.mockReturnValue(undefined);

    const res = await effortCommand.action!(context, 'high');

    expect(setReasoningEffort).toHaveBeenCalledWith('high');
    expect(setValue).not.toHaveBeenCalled();
    expect(setModelPreferences).not.toHaveBeenCalled();
    expect(getReasoningEffort()).toBeUndefined();
    expect((res as { content: string }).content).toContain(
      'Thinking is still off',
    );
    expect((res as { content: string }).content).not.toContain(
      'policy prevents saving it',
    );
  });

  it('applies a policy-locked effort live without writing settings and reports policy', async () => {
    const route = 'openai/model.v2';
    const settings = context.services.settings!;
    const setModelPreferences = vi.fn();
    const generation: { reasoning?: false | { effort?: string } } = {};
    const sources: Record<string, unknown> = {};
    Object.assign(settings, {
      forScope: () => ({ settings: {} }),
      merged: { model: { preferences: {} } },
      system: {
        settings: {
          model: {
            preferences: { [route]: { reasoning: { effort: 'low' } } },
          },
        },
      },
    });
    Object.assign(context.services.config!, {
      getContentGeneratorConfig: () => generation,
      getContentGeneratorConfigSources: () => sources,
      getModelsConfig: () => ({
        getGenerationConfig: () => generation,
        getGenerationConfigSources: () => sources,
      }),
      getReasoningEffort: () =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      getModelPreferenceKey: () => route,
      setModelPreferences,
    });

    const res = await effortCommand.action!(context, 'high');

    expect(setValue).not.toHaveBeenCalled();
    expect(setModelPreferences).not.toHaveBeenCalled();
    expect(context.services.config!.getReasoningEffort()).toBe('high');
    expect(res).toMatchObject({ messageType: 'info' });
    expect((res as { content: string }).content).toContain(
      'policy prevents saving it',
    );
  });

  it('applies live and reports policy when effort is pin-locked but thinking was saved off', async () => {
    const route = 'openai/model.v2';
    const settings = context.services.settings!;
    const setModelPreferences = vi.fn();
    const generation: { reasoning?: false | { effort?: string } } = {
      reasoning: false,
    };
    const sources: Record<string, unknown> = {};
    Object.assign(settings, {
      forScope: () => ({
        settings: {
          model: {
            preferences: {
              [route]: { reasoning: { enabled: false, effort: 'low' } },
            },
          },
        },
      }),
      merged: { model: { preferences: {} } },
      system: {
        settings: {
          model: {
            preferences: { [route]: { reasoning: { effort: 'low' } } },
          },
        },
      },
    });
    Object.assign(context.services.config!, {
      getContentGeneratorConfig: () => generation,
      getContentGeneratorConfigSources: () => sources,
      getModelsConfig: () => ({
        getGenerationConfig: () => generation,
        getGenerationConfigSources: () => sources,
      }),
      getReasoningEffort: () =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      getModelPreferenceKey: () => route,
      setModelPreferences,
    });

    const res = await effortCommand.action!(context, 'high');

    expect(setValue).not.toHaveBeenCalled();
    expect(setModelPreferences).not.toHaveBeenCalled();
    expect(context.services.config!.getReasoningEffort()).toBe('high');
    expect((res as { content: string }).content).toContain(
      'policy prevents saving it',
    );
  });

  it('clears a prior disabled reasoning flag when persisting an effort tier', async () => {
    const route = 'openai/model.v2';
    const settings = context.services.settings!;
    const setModelPreferences = vi.fn();
    Object.assign(settings, {
      forScope: () => ({
        settings: {
          model: {
            preferences: {
              [route]: { reasoning: { enabled: false, effort: 'low' } },
            },
          },
        },
      }),
      merged: {
        model: { preferences: { [route]: { reasoning: { effort: 'high' } } } },
      },
    });
    Object.assign(context.services.config!, {
      getModelPreferenceKey: () => route,
      setModelPreferences,
    });

    await effortCommand.action!(context, 'high');

    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      ['model', 'preferences', route, 'reasoning', 'effort'],
      'high',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      ['model', 'preferences', route, 'reasoning', 'enabled'],
      undefined,
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(setModelPreferences).toHaveBeenCalled();
  });

  it('keeps a valid tier session-local when persistence is disabled', async () => {
    const res = await effortCommand.action!(
      {
        ...context,
        executionPolicy: {
          allowSessionReset: false,
          allowWorkspaceSettingsWrite: false,
          persistModelSelection: false,
          blockedBuiltinCommandNames: [],
        },
      },
      'high',
    );

    expect(setReasoningEffort).toHaveBeenCalledWith('high');
    expect(setValue).not.toHaveBeenCalled();
    expect(res).toMatchObject({ messageType: 'info' });
  });

  it('reports thinking is disabled when setReasoningEffort is a no-op', async () => {
    // Simulate `reasoning: false`: setReasoningEffort no-ops, so the tier never
    // lands. The command must still persist it but report it has not taken
    // effect rather than a misleading "Reasoning effort: high".
    setReasoningEffort.mockImplementation(() => {});
    getReasoningEffort.mockReturnValue(undefined);
    const res = await effortCommand.action!(context, 'high');
    expect(setReasoningEffort).toHaveBeenCalledWith('high');
    // Still persisted for future sessions.
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'model.reasoningEffort',
      'high',
    );
    expect(res).toMatchObject({ messageType: 'info' });
    expect((res as { content: string }).content).toContain(
      'thinking is currently disabled',
    );
  });

  it('reports a static override while thinking is disabled', async () => {
    setReasoningEffort.mockImplementation(() => {});
    getReasoningEffort.mockReturnValue(undefined);
    const getReasoningEffortOverride = vi.fn().mockReturnValue({
      source: 'extra_body',
      field: 'thinking_budget',
    });
    (context.services.config as unknown as Record<string, unknown>)[
      'getReasoningEffortOverride'
    ] = getReasoningEffortOverride;

    const res = await effortCommand.action!(context, 'high');

    expect((res as { content: string }).content).toContain(
      'thinking is currently disabled',
    );
    expect((res as { content: string }).content).toContain(
      'will still have higher priority',
    );
  });

  it('reports a higher-priority static thinking knob', async () => {
    const getReasoningEffortOverride = vi.fn().mockReturnValue({
      source: 'extra_body',
      field: 'thinking_budget',
    });
    (context.services.config as unknown as Record<string, unknown>)[
      'getReasoningEffortOverride'
    ] = getReasoningEffortOverride;

    const res = await effortCommand.action!(context, 'max');

    expect(setReasoningEffort).toHaveBeenCalledWith('max');
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'model.reasoningEffort',
      'max',
    );
    expect(res).toMatchObject({ messageType: 'info' });
    expect((res as { content: string }).content).toContain('higher priority');
    expect((res as { content: string }).content).toContain(
      'will remain effective',
    );
  });

  it('normalizes aliases such as x-high', async () => {
    await effortCommand.action!(context, 'x-high');
    expect(setReasoningEffort).toHaveBeenCalledWith('xhigh');
  });

  it('rejects an unknown tier without mutating config or settings', async () => {
    const res = await effortCommand.action!(context, 'turbo');
    expect(setReasoningEffort).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(res).toMatchObject({ messageType: 'error' });
  });

  it('rejects a tier outside the resolved model capability', async () => {
    Object.assign(context.services.config!, {
      getModel: () => 'deepseek-v4-pro',
      getAuthType: () => 'openai',
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['high', 'max'],
            defaultEffort: 'high',
            disableField: 'thinking',
          },
        },
      }),
    });
    const res = await effortCommand.action!(context, 'low');
    expect(res).toMatchObject({ messageType: 'error' });
    expect(setReasoningEffort).not.toHaveBeenCalled();
  });

  it('rejects a tier the built-in table rules out, with no declaration', async () => {
    // gpt-5-pro accepts only `high`, and the wire path already re-tiers anything
    // else, so the command must not offer or persist it (#17411).
    Object.assign(context.services.config!, {
      getModel: () => 'gpt-5-pro',
      getAuthType: () => 'openai',
      getResolvedModelConfig: () => undefined,
    });
    const res = await effortCommand.action!(context, 'low');
    expect(res).toMatchObject({ messageType: 'error' });
    expect((res as { content: string }).content).toContain('Choose one of:');
    expect(setReasoningEffort).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
  });

  it('does not offer tier autocompletion (tiers are hinted via argumentHint)', () => {
    // No completion so bare `/effort` opens the picker instead of auto-picking
    // the first tier; `/effort <tier>` still parses in the action above.
    expect(effortCommand.completion).toBeUndefined();
    expect(effortCommand.argumentHint).toBe('[low|medium|high|xhigh|max]');
  });
});
