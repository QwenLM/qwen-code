/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  bootAcpAgent,
  lastSessionMock,
  makeSessionSettings,
  mockConfig,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { runAcpAgent } from './acpAgent.js';
import { Session } from './session/Session.js';
import {
  AuthType,
  type ContentGeneratorConfig,
  type ContentGeneratorConfigSources,
} from '@qwen-code/qwen-code-core';
import type { SetSessionConfigOptionResponse } from '@agentclientprotocol/sdk';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('exposes and applies the ACP reasoning effort selector', async () => {
    const sessionId = 'reasoning-effort-session';
    const innerConfig = await setupSessionMocks(sessionId);
    let currentEffort: string | undefined;
    innerConfig.getReasoningEffort = vi.fn(() => currentEffort);
    innerConfig.setReasoningEffort = vi.fn((effort: string | undefined) => {
      currentEffort = effort;
    });

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const session = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as {
        configOptions: Array<{
          id: string;
          category?: string;
          currentValue: string;
          options: Array<{
            value: string;
            name: string;
            description: string;
          }>;
        }>;
      };

      expect(
        session.configOptions.find(
          (option) => option.id === 'reasoning_effort',
        ),
      ).toMatchObject({
        category: 'thought_level',
        currentValue: 'default',
        options: [
          { value: 'none', name: 'Thinking off' },
          { value: 'default', name: 'Default' },
          { value: 'low', name: 'Low', description: expect.any(String) },
          { value: 'medium', name: 'Medium', description: expect.any(String) },
          { value: 'high', name: 'High', description: expect.any(String) },
          {
            value: 'xhigh',
            name: 'Extra high',
            description: expect.any(String),
          },
          { value: 'max', name: 'Max', description: expect.any(String) },
        ],
      });

      const selected = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'xhigh',
      })) as { configOptions: typeof session.configOptions };
      expect(innerConfig.setReasoningEffort).toHaveBeenCalledWith('xhigh');
      expect(
        selected.configOptions.find(
          (option) => option.id === 'reasoning_effort',
        )?.currentValue,
      ).toBe('xhigh');

      const reset = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'default',
      })) as { configOptions: typeof session.configOptions };
      expect(innerConfig.setReasoningEffort).toHaveBeenLastCalledWith(
        undefined,
      );
      expect(
        reset.configOptions.find((option) => option.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('default');

      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'ultra',
        }),
      ).rejects.toThrow(
        'Unknown reasoning effort: ultra. Choose one of: default, none, low, medium, high, xhigh, max',
      );
      expect(innerConfig.setReasoningEffort).toHaveBeenCalledTimes(2);

      innerConfig.setReasoningEffort.mockImplementation(() => {});
      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'xhigh',
        }),
      ).rejects.toThrow(
        'Reasoning effort cannot be applied while thinking is disabled',
      );
      expect(innerConfig.setReasoningEffort).toHaveBeenCalledTimes(3);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('does not re-enable an explicitly disabled generic model with a tier', async () => {
    const sessionId = 'generic-disabled-reasoning-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation: {
      reasoning?: false | { effort?: string };
    } = { reasoning: false };
    innerConfig.getModel = vi.fn().mockReturnValue('claude-opus-4-6');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );
    innerConfig.setReasoningEffort = vi.fn((effort: string | undefined) => {
      if (generation.reasoning === false) return;
      generation.reasoning = effort ? { effort } : undefined;
    });

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });

      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'high',
          _meta: { 'qwenCode/persistReasoningSelection': true },
        }),
      ).rejects.toThrow(
        'Reasoning effort cannot be applied while thinking is disabled',
      );
      expect(generation.reasoning).toBe(false);
      expect(lastSessionMock?.persistReasoningSelection).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('lets a tier re-enable a generic model whose thinking was turned off by its saved preference', async () => {
    const sessionId = 'generic-saved-off-reasoning-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const route = 'openai/custom-chat#route';
    const generation: {
      reasoning?: false | { effort?: string };
    } = { reasoning: false };
    const settings = makeSessionSettings({
      mcpServers: {},
      model: {
        preferences: { [route]: { reasoning: { enabled: false } } },
      },
    });
    vi.mocked(loadSettings).mockReturnValue(settings);
    innerConfig.getModel = vi.fn().mockReturnValue('custom-chat');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getContentGeneratorConfigSources: vi.fn(() => ({
        reasoning: { kind: 'settings', settingsPath: 'model.preferences' },
      })),
      getModelPreferenceKey: vi.fn(() => route),
    });
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );
    innerConfig.setReasoningEffort = vi.fn((effort: string | undefined) => {
      if (generation.reasoning === false) return;
      generation.reasoning = effort ? { effort } : undefined;
    });

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.getSettings.mockReturnValue(settings);

      const selected = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'low',
        _meta: { 'qwenCode/persistModelReasoningPreference': true },
      })) as SetSessionConfigOptionResponse;

      expect(generation.reasoning).toEqual({ effort: 'low' });
      expect(
        selected.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('low');
      expect(
        lastSessionMock!.persistModelReasoningPreference,
      ).toHaveBeenCalledWith('low');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('keeps rejecting a tier when system policy cuts reasoning off', async () => {
    const sessionId = 'generic-policy-off-reasoning-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const route = 'openai/custom-chat#route';
    const generation: {
      reasoning?: false | { effort?: string };
    } = { reasoning: false };
    const settings = Object.assign(makeSessionSettings({ mcpServers: {} }), {
      system: {
        settings: {
          model: {
            preferences: { [route]: { reasoning: { enabled: false } } },
          },
        },
      },
    });
    vi.mocked(loadSettings).mockReturnValue(settings);
    innerConfig.getModel = vi.fn().mockReturnValue('custom-chat');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getContentGeneratorConfigSources: vi.fn(() => ({
        reasoning: { kind: 'settings', settingsPath: 'model.preferences' },
      })),
      getModelPreferenceKey: vi.fn(() => route),
    });
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );
    innerConfig.setReasoningEffort = vi.fn();

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.getSettings.mockReturnValue(settings);

      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'low',
          _meta: { 'qwenCode/persistModelReasoningPreference': true },
        }),
      ).rejects.toThrow(
        'Reasoning effort cannot be applied while thinking is disabled',
      );
      expect(generation.reasoning).toBe(false);
      expect(innerConfig.setReasoningEffort).not.toHaveBeenCalled();
      expect(
        lastSessionMock!.persistModelReasoningPreference,
      ).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('enables a toggle-only model whose configured default disables thinking', async () => {
    const sessionId = 'qwen37-toggle-disabled-default-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation: {
      reasoning?: false | { effort?: string };
    } = { reasoning: false };
    const rebuildable: {
      reasoning?: false | { effort?: string };
    } = { reasoning: false };
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.7-plus');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig.getModelsConfig(), {
      getGenerationConfig: vi.fn(() => rebuildable),
    });
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.getDefaultReasoningConfig.mockReturnValue(false);

      const disabled = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'none',
        _meta: { 'qwenCode/persistModelReasoningPreference': true },
      })) as SetSessionConfigOptionResponse;
      expect(generation.reasoning).toBe(false);
      expect(
        disabled.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('none');

      const enabled = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'default',
        _meta: { 'qwenCode/persistModelReasoningPreference': true },
      })) as SetSessionConfigOptionResponse;

      expect(generation.reasoning).toEqual({});
      expect(rebuildable.reasoning).toEqual({});
      expect(
        enabled.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('default');
      expect(
        lastSessionMock!.persistModelReasoningPreference,
      ).toHaveBeenLastCalledWith('default');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('re-enables a generic model after selecting none in the same session', async () => {
    const sessionId = 'generic-same-session-off-reasoning-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation: {
      reasoning?: false | { effort?: string };
    } = {};
    const sources: Record<string, unknown> = {};
    const settings = makeSessionSettings({ mcpServers: {} });
    vi.mocked(loadSettings).mockReturnValue(settings);
    innerConfig.getModel = vi.fn().mockReturnValue('custom-chat');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getContentGeneratorConfigSources: vi.fn(() => sources),
      getModelPreferenceKey: vi.fn(() => 'openai/custom-chat#route'),
    });
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );
    innerConfig.setReasoningEffort = vi.fn((effort?: string) => {
      generation.reasoning = effort ? { effort } : undefined;
    });

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.getSettings.mockReturnValue(settings);

      await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'none',
        _meta: { 'qwenCode/persistModelReasoningPreference': true },
      });
      expect(generation.reasoning).toBe(false);
      expect(sources['reasoning']).toEqual({
        kind: 'programmatic',
        detail: 'reasoning selection',
      });

      const enabled = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'low',
        _meta: { 'qwenCode/persistModelReasoningPreference': true },
      })) as SetSessionConfigOptionResponse;

      expect(generation.reasoning).toEqual({ effort: 'low' });
      expect(
        enabled.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('low');
      expect(
        lastSessionMock!.persistModelReasoningPreference,
      ).toHaveBeenLastCalledWith('low');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('rejects enabling a configured model when system policy disables reasoning', async () => {
    const sessionId = 'configured-policy-off-reasoning-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const route = 'openai/qwen3.8-max#policy';
    const generation: {
      model: string;
      reasoning?: false | { effort?: string };
    } = { model: 'qwen3.8-max', reasoning: false };
    const settings = Object.assign(makeSessionSettings({ mcpServers: {} }), {
      system: {
        settings: {
          model: {
            preferences: { [route]: { reasoning: { enabled: false } } },
          },
        },
      },
    });
    vi.mocked(loadSettings).mockReturnValue(settings);
    innerConfig.getModel = vi.fn(() => generation.model);
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getModelPreferenceKey: vi.fn(() => route),
      getContentGeneratorConfigSources: vi.fn(() => ({
        reasoning: { kind: 'settings', settingsPath: 'model.preferences' },
      })),
    });
    innerConfig.getReasoningEffort = vi.fn(() => undefined);

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.getSettings.mockReturnValue(settings);

      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'low',
          _meta: { 'qwenCode/persistModelReasoningPreference': true },
        }),
      ).rejects.toThrow(
        'Reasoning effort cannot be applied while thinking is disabled',
      );
      expect(generation.reasoning).toBe(false);
      expect(
        lastSessionMock!.persistModelReasoningPreference,
      ).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([undefined, { effort: 'high' }] as const)(
    'rejects enabling when system policy disables reasoning even if generation.reasoning is %j',
    async (initialReasoning) => {
      const sessionId = 'policy-off-unloaded-reasoning-session';
      const innerConfig = await setupSessionMocks(sessionId);
      const route = 'openai/qwen3.8-max#policy';
      const generation: {
        model: string;
        reasoning?: false | { effort?: string };
      } = {
        model: 'qwen3.8-max',
        ...(initialReasoning === undefined
          ? {}
          : { reasoning: { ...initialReasoning } }),
      };
      const settings = Object.assign(makeSessionSettings({ mcpServers: {} }), {
        system: {
          settings: {
            model: {
              preferences: { [route]: { reasoning: { enabled: false } } },
            },
          },
        },
      });
      vi.mocked(loadSettings).mockReturnValue(settings);
      innerConfig.getModel = vi.fn(() => generation.model);
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      Object.assign(innerConfig, {
        getModelPreferenceKey: vi.fn(() => route),
      });
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );

      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        lastSessionMock!.getSettings.mockReturnValue(settings);

        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'reasoning_effort',
            value: 'low',
            _meta: { 'qwenCode/persistModelReasoningPreference': true },
          }),
        ).rejects.toThrow(
          'Reasoning effort cannot be applied while thinking is disabled',
        );
        expect(generation.reasoning).toEqual(initialReasoning);
        expect(
          lastSessionMock!.persistModelReasoningPreference,
        ).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('rejects disabling thinking when system policy keeps reasoning enabled', async () => {
    const sessionId = 'policy-on-reasoning-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const route = 'openai/qwen3.8-max#policy';
    const generation: {
      model: string;
      reasoning?: false | { effort?: string };
    } = { model: 'qwen3.8-max', reasoning: { effort: 'high' } };
    const settings = Object.assign(makeSessionSettings({ mcpServers: {} }), {
      system: {
        settings: {
          model: {
            preferences: { [route]: { reasoning: { enabled: true } } },
          },
        },
      },
    });
    vi.mocked(loadSettings).mockReturnValue(settings);
    innerConfig.getModel = vi.fn(() => generation.model);
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getModelPreferenceKey: vi.fn(() => route),
    });
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.getSettings.mockReturnValue(settings);

      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'none',
          _meta: { 'qwenCode/persistModelReasoningPreference': true },
        }),
      ).rejects.toThrow(
        'Reasoning effort cannot be disabled while system policy keeps thinking enabled',
      );
      expect(generation.reasoning).toEqual({ effort: 'high' });
      expect(
        lastSessionMock!.persistModelReasoningPreference,
      ).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('keeps thinking enabled when resetting to default under an enabled system policy', async () => {
    const sessionId = 'policy-on-default-reset-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const route = 'openai/qwen3.8-max#policy-on-default';
    const generation: {
      model: string;
      reasoning?: false | { effort?: string };
    } = { model: 'qwen3.8-max', reasoning: { effort: 'high' } };
    const settings = Object.assign(makeSessionSettings({ mcpServers: {} }), {
      system: {
        settings: {
          model: {
            preferences: { [route]: { reasoning: { enabled: true } } },
          },
        },
      },
    });
    vi.mocked(loadSettings).mockReturnValue(settings);
    innerConfig.getModel = vi.fn(() => generation.model);
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getModelPreferenceKey: vi.fn(() => route),
      getResolvedModelConfig: vi.fn(() => ({
        generationConfig: { reasoning: false },
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['low', 'high'],
            disableField: 'reasoning_effort',
          },
        },
      })),
    });
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.getSettings.mockReturnValue(settings);

      const reset = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'default',
        _meta: { 'qwenCode/persistModelReasoningPreference': true },
      })) as SetSessionConfigOptionResponse;

      expect(generation.reasoning).toEqual({});
      expect(
        reset.configOptions.find((option) => option.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('default');
      expect(
        lastSessionMock!.persistModelReasoningPreference,
      ).toHaveBeenCalledWith('default');
      expect(
        lastSessionMock!.setSessionReasoningSelection,
      ).toHaveBeenLastCalledWith('default', {
        previousReasoningEffort: 'high',
        nextReasoningEffort: 'default',
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('preserves explicit enabled reasoning for a generic model reset under an enabled system policy', async () => {
    const sessionId = 'generic-policy-on-default-reset-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const route = 'openai/custom-policy-chat#policy-on-default';
    const generation: {
      model: string;
      reasoning?: false | { effort?: string };
    } = { model: 'custom-policy-chat', reasoning: { effort: 'high' } };
    const settings = Object.assign(makeSessionSettings({ mcpServers: {} }), {
      system: {
        settings: {
          model: {
            preferences: { [route]: { reasoning: { enabled: true } } },
          },
        },
      },
    });
    vi.mocked(loadSettings).mockReturnValue(settings);
    innerConfig.getModel = vi.fn(() => generation.model);
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getModelPreferenceKey: vi.fn(() => route),
      getResolvedModelConfig: vi.fn(() => ({
        generationConfig: { reasoning: false },
      })),
    });
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );
    innerConfig.setReasoningEffort = vi.fn((effort?: string) => {
      generation.reasoning = effort ? { effort } : undefined;
    });

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.getSettings.mockReturnValue(settings);

      const reset = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'default',
        _meta: { 'qwenCode/persistModelReasoningPreference': true },
      })) as SetSessionConfigOptionResponse;

      expect(generation.reasoning).toEqual({});
      expect(
        reset.configOptions.find((option) => option.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('default');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('rejects a default reset under an enabled system policy when a fixed request override disables thinking', async () => {
    const sessionId = 'generic-policy-on-fixed-override-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const route = 'openai/custom-policy-override#policy-on-default';
    const generation: {
      model: string;
      reasoning?: false | { effort?: string };
      extra_body?: Record<string, unknown>;
    } = {
      model: 'custom-policy-override',
      reasoning: { effort: 'high' },
      extra_body: { enable_thinking: false },
    };
    const settings = Object.assign(makeSessionSettings({ mcpServers: {} }), {
      system: {
        settings: {
          model: {
            preferences: { [route]: { reasoning: { enabled: true } } },
          },
        },
      },
    });
    vi.mocked(loadSettings).mockReturnValue(settings);
    innerConfig.getModel = vi.fn(() => generation.model);
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getModelPreferenceKey: vi.fn(() => route),
      getResolvedModelConfig: vi.fn(() => ({
        generationConfig: { reasoning: false },
      })),
    });
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.getSettings.mockReturnValue(settings);

      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'default',
          _meta: { 'qwenCode/persistModelReasoningPreference': true },
        }),
      ).rejects.toThrow(
        'Reasoning effort cannot be applied while thinking is disabled',
      );
      expect(generation.reasoning).toEqual({ effort: 'high' });
      expect(generation.extra_body).toEqual({ enable_thinking: false });
      expect(
        lastSessionMock!.persistModelReasoningPreference,
      ).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([
    {
      label: 'nested thinking disable',
      disableField: 'thinking' as const,
      extraBody: {
        thinking: { type: 'disabled' },
      },
    },
    {
      label: 'chat template disable',
      disableField: 'enable_thinking' as const,
      extraBody: {
        chat_template_kwargs: { enable_thinking: false },
      },
    },
  ])(
    'rejects selections under an enabled system policy when extra_body uses a $label',
    async ({ disableField, extraBody }) => {
      const sessionId = `policy-on-${disableField}-disable-session`;
      const innerConfig = await setupSessionMocks(sessionId);
      const route = `openai/custom-policy-${disableField}#policy-on`;
      const generation: {
        model: string;
        reasoning?: false | { effort?: string };
        extra_body?: Record<string, unknown>;
      } = {
        model: `custom-policy-${disableField}`,
        reasoning: { effort: 'high' },
        extra_body: structuredClone(extraBody),
      };
      const settings = Object.assign(makeSessionSettings({ mcpServers: {} }), {
        system: {
          settings: {
            model: {
              preferences: { [route]: { reasoning: { enabled: true } } },
            },
          },
        },
      });
      vi.mocked(loadSettings).mockReturnValue(settings);
      innerConfig.getModel = vi.fn(() => generation.model);
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      Object.assign(innerConfig, {
        getModelPreferenceKey: vi.fn(() => route),
        getResolvedModelConfig: vi.fn(() => ({
          generationConfig: {},
          capabilities: {
            reasoning: {
              thinking: true,
              disableField,
              efforts: ['low', 'high'],
              defaultEffort: 'high',
            },
          },
        })),
      });
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );

      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        lastSessionMock!.getSettings.mockReturnValue(settings);

        for (const value of ['high', 'default']) {
          await expect(
            agent.setSessionConfigOption({
              sessionId,
              configId: 'reasoning_effort',
              value,
              _meta: { 'qwenCode/persistModelReasoningPreference': true },
            }),
          ).rejects.toThrow(`Reasoning selection was not applied: ${value}`);
          expect(generation.reasoning).toEqual({ effort: 'high' });
          expect(generation.extra_body).toEqual(extraBody);
        }
        expect(
          lastSessionMock!.persistModelReasoningPreference,
        ).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['high', 'default'])(
    'lets extra_body enable_thinking override samplingParams disable under an enabled system policy (%s)',
    async (value) => {
      const sessionId = `policy-on-overridden-disable-${value}`;
      const innerConfig = await setupSessionMocks(sessionId);
      const route = `openai/custom-policy-overridden-${value}#policy-on`;
      const generation: {
        model: string;
        reasoning?: false | { effort?: string };
        samplingParams?: Record<string, unknown>;
        extra_body?: Record<string, unknown>;
      } = {
        model: `custom-policy-overridden-${value}`,
        reasoning: { effort: 'high' },
        samplingParams: { enable_thinking: false },
        extra_body: { enable_thinking: true },
      };
      const settings = Object.assign(makeSessionSettings({ mcpServers: {} }), {
        system: {
          settings: {
            model: {
              preferences: { [route]: { reasoning: { enabled: true } } },
            },
          },
        },
      });
      vi.mocked(loadSettings).mockReturnValue(settings);
      innerConfig.getModel = vi.fn(() => generation.model);
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      Object.assign(innerConfig, {
        getModelPreferenceKey: vi.fn(() => route),
        getResolvedModelConfig: vi.fn(() => ({
          generationConfig: { reasoning: false },
        })),
      });
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );

      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        lastSessionMock!.getSettings.mockReturnValue(settings);

        const result = (await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value,
          _meta: { 'qwenCode/persistModelReasoningPreference': true },
        })) as SetSessionConfigOptionResponse;

        expect(
          result.configOptions.find((item) => item.id === 'reasoning_effort')
            ?.currentValue,
        ).toBe(value === 'default' ? 'default' : 'high');
        expect(
          lastSessionMock!.persistModelReasoningPreference,
        ).toHaveBeenCalledWith(value);
        expect(generation.samplingParams).toEqual({
          enable_thinking: false,
        });
        expect(generation.extra_body).toEqual({ enable_thinking: true });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    [
      'persist and persistModelPreference',
      {
        'qwenCode/persistReasoningSelection': true,
        'qwenCode/persistModelReasoningPreference': true,
      },
    ],
    [
      'seed and persistModelPreference',
      {
        'qwenCode/seedReasoningDefault': true,
        'qwenCode/persistModelReasoningPreference': true,
      },
    ],
    [
      'seed with explicit persist=false',
      {
        'qwenCode/seedReasoningDefault': true,
        'qwenCode/persistReasoningSelection': false,
      },
    ],
    [
      'non-boolean persist flag',
      { 'qwenCode/persistModelReasoningPreference': 'yes' },
    ],
  ])(
    'rejects conflicting reasoning persistence meta: %s',
    async (_name, meta) => {
      const sessionId = 'conflicting-reasoning-meta-session';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
      const generation = {
        model: 'qwen3.8-max',
        reasoning: { effort: 'high' },
      };
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      innerConfig.getReasoningEffort = vi.fn(() => 'high');

      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });

        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'reasoning_effort',
            value: 'high',
            _meta: meta,
          }),
        ).rejects.toThrow(
          'Reasoning persistence flags must be mutually exclusive booleans',
        );
        expect(
          lastSessionMock!.persistModelReasoningPreference,
        ).not.toHaveBeenCalled();
        expect(
          lastSessionMock!.persistReasoningSelection,
        ).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    ['claude-opus-4-6', 'none'],
    ['qwen3.8-max', 'medium'],
  ] as const)(
    'restores persisted %s reasoning %s after daemon authentication',
    async (model, selection) => {
      const sessionId = 'persisted-none-auth-session';
      const innerConfig = await setupSessionMocks(sessionId);
      const extraBody = { enable_thinking: false, seed: 7 };
      const samplingParams = { thinking_budget: 1024, temperature: 0.2 };
      const generation: {
        model: string;
        reasoning?: false | { effort?: string };
        extra_body?: Record<string, unknown>;
        samplingParams?: Record<string, unknown>;
      } = { model, reasoning: false };
      const settings = makeSessionSettings({
        mcpServers: {},
        model: { reasoningEffort: selection },
      });
      vi.mocked(loadSettings).mockReturnValue(settings);
      innerConfig.getModel = vi.fn(() => generation.model);
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      innerConfig.refreshAuth = vi.fn(async () => {
        generation.reasoning =
          selection === 'none' ? undefined : { effort: selection };
        generation.extra_body = extraBody;
        generation.samplingParams = samplingParams;
      });

      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });

        expect(generation.reasoning).toEqual(
          selection === 'none' ? false : { effort: selection },
        );
        if (model === 'qwen3.8-max') {
          expect(generation.extra_body).toEqual({ seed: 7 });
          expect(generation.samplingParams).toEqual({ temperature: 0.2 });
        }
        expect(extraBody).toEqual({ enable_thinking: false, seed: 7 });
        expect(samplingParams).toEqual({
          thinking_budget: 1024,
          temperature: 0.2,
        });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([false, { effort: 'medium', budget_tokens: 42000 }] as const)(
    'resets to canonical reasoning defaults %j rather than a previous selection',
    async (defaultReasoning) => {
      const sessionId = 'canonical-default-reasoning-session';
      const innerConfig = await setupSessionMocks(sessionId);
      const generation: {
        reasoning?: false | { effort?: string; budget_tokens?: number };
      } = { reasoning: { effort: 'max' } };
      innerConfig.getModel = vi.fn().mockReturnValue('claude-opus-4-6');
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      innerConfig.setReasoningEffort = vi.fn((effort: string | undefined) => {
        if (generation.reasoning === false) return;
        const next = { ...generation.reasoning };
        if (effort) next.effort = effort;
        else delete next.effort;
        generation.reasoning = Object.keys(next).length ? next : undefined;
      });
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        lastSessionMock!.getDefaultReasoningConfig.mockReturnValue(
          defaultReasoning,
        );
        const reset = (await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'default',
          _meta: { 'qwenCode/persistReasoningSelection': true },
        })) as SetSessionConfigOptionResponse;
        expect(generation.reasoning).toEqual(defaultReasoning);
        expect(
          reset.configOptions.find((item) => item.id === 'reasoning_effort')
            ?.currentValue,
        ).toBe(defaultReasoning === false ? 'none' : 'medium');
        expect(lastSessionMock!.persistReasoningSelection).toHaveBeenCalledWith(
          'default',
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('rolls back live reasoning and request overrides if persistence fails', async () => {
    const sessionId = 'failed-reasoning-persistence';
    const innerConfig = await setupSessionMocks(sessionId);
    const before = {
      reasoning: { effort: 'low' },
      extra_body: { seed: 7 },
      samplingParams: { reasoning_effort: 'low' },
    };
    const generation = { ...before };
    const rebuildable = { reasoning: before.reasoning };
    Object.assign(innerConfig.getModelsConfig(), {
      getGenerationConfig: () => rebuildable,
    });
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    innerConfig.getReasoningEffort = vi.fn(() => generation.reasoning.effort);
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.persistReasoningSelection.mockImplementation(() => {
        throw new Error('settings are read-only');
      });
      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'medium',
          _meta: { 'qwenCode/persistReasoningSelection': true },
        }),
      ).rejects.toThrow('settings are read-only');
      expect(generation).toEqual(before);
      expect(rebuildable.reasoning).toEqual(before.reasoning);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('rolls back explicit DeepSeek off provenance when persisting default fails', async () => {
    const sessionId = 'deepseek-failed-default';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation: ContentGeneratorConfig = {
      model: 'deepseek-flash',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://api.deepseek.com/v1',
      reasoning: false,
      extra_body: {
        thinking: { type: 'disabled' },
        reasoning: { effort: 'max' },
      },
    };
    const before = structuredClone(generation);
    const rebuildable = { ...generation };
    const source = {
      kind: 'settings',
      settingsPath: 'model.reasoningEffort',
    } as const;
    const sources: ContentGeneratorConfigSources = { reasoning: source };
    const rebuildableSources: ContentGeneratorConfigSources = {
      reasoning: source,
    };
    Object.assign(innerConfig.getModelsConfig(), {
      getGenerationConfig: () => rebuildable,
      getGenerationConfigSources: () => rebuildableSources,
    });
    innerConfig.getModel = vi.fn(() => generation.model);
    innerConfig.getAuthType = vi.fn(() => AuthType.USE_OPENAI);
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getContentGeneratorConfigSources: vi.fn(() => sources),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.getDefaultReasoningConfig.mockReturnValue(false);
      lastSessionMock!.persistReasoningSelection.mockImplementation(() => {
        throw new Error('settings are read-only');
      });
      const request = {
        sessionId,
        configId: 'reasoning_effort',
        value: 'default',
        _meta: { 'qwenCode/persistReasoningSelection': true },
      };
      await expect(agent.setSessionConfigOption(request)).rejects.toThrow(
        'settings are read-only',
      );
      expect(generation).toEqual(before);
      expect(rebuildable.reasoning).toBe(false);
      expect(sources['reasoning']).toEqual(source);
      expect(rebuildableSources['reasoning']).toEqual(source);
      lastSessionMock!.persistReasoningSelection.mockImplementation(
        () => undefined,
      );
      const reset = (await agent.setSessionConfigOption(
        request,
      )) as SetSessionConfigOptionResponse;
      expect(
        reset.configOptions.find((option) => option.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('none');
      expect(generation.reasoning).toBe(false);
      expect(sources['reasoning']).toBeUndefined();
      expect(rebuildableSources['reasoning']).toBeUndefined();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('reconciles session reasoning after a workspace model-name reload', async () => {
    const cfg = await setupSessionMocks('model-name-reload');
    const settings = makeSessionSettings({
      mcpServers: {},
      model: { name: 'qwen3.8-max', reasoningEffort: 'none' },
    });
    let reasoningEffort: 'none' | 'low' = 'none';
    settings.reloadScopeFromDisk = vi.fn(() => {
      settings.merged.model = { name: 'qwen3.7-plus', reasoningEffort };
      return true;
    });
    let model = 'qwen3.8-max';
    cfg.getModel = vi.fn(() => model);
    const switchModel = vi.fn(async (_authType: string, modelId: string) => {
      model = modelId;
    });
    Object.assign(cfg, { switchModel });
    vi.mocked(loadSettings).mockReturnValue(settings);
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
      expect(switchModel).toHaveBeenCalledWith('api-key', 'qwen3.7-plus');
      expect(
        lastSessionMock!.reloadReasoningForModelChange,
      ).toHaveBeenCalledOnce();
      expect(
        lastSessionMock!.reloadReasoningForModelChange.mock
          .invocationCallOrder[0],
      ).toBeGreaterThan(switchModel.mock.invocationCallOrder[0]);

      reasoningEffort = 'low';
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {});
      expect(switchModel).toHaveBeenCalledOnce();
      expect(
        lastSessionMock!.reloadReasoningForModelChange,
      ).toHaveBeenCalledOnce();
      expect(lastSessionMock!.reloadReasoningSelection).toHaveBeenCalledOnce();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([
    'https://api.deepseek.com/v1',
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
  ])(
    'restores persisted DeepSeek effort over a disabled profile after authentication at %s',
    async (baseUrl) => {
      const innerConfig = await setupSessionMocks('deepseek-persisted-effort');
      const generation: ContentGeneratorConfig = {
        model: 'deepseek-flash',
        authType: AuthType.USE_OPENAI,
        baseUrl,
        reasoning: false,
      };
      vi.mocked(loadSettings).mockReturnValue(
        makeSessionSettings({ model: { reasoningEffort: 'max' } }),
      );
      innerConfig.getModel = vi.fn(() => generation.model);
      innerConfig.getAuthType = vi.fn(() => AuthType.USE_OPENAI);
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      innerConfig.refreshAuth = vi.fn(async () => {
        generation.reasoning = false;
      });
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const session = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as SetSessionConfigOptionResponse;
        expect(generation.reasoning).toEqual({ effort: 'max' });
        expect(
          session.configOptions.find(
            (option) => option.id === 'reasoning_effort',
          )?.currentValue,
        ).toBe('max');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('projects DeepSeek-V4 controls and restores persisted max effort on third-party Anthropic proxies', async () => {
    const idealab = 'https://idealab.alibaba-inc.com/api/anthropic';
    const setupProxy = async (
      sessionId: string,
      reasoningEffort: 'max' | 'xhigh',
      reasoning: ContentGeneratorConfig['reasoning'],
      clearOnAuth: boolean,
    ) => {
      const innerConfig = await setupSessionMocks(sessionId);
      const generation: ContentGeneratorConfig = {
        model: 'DeepSeek/deepseek-v4.1-flash',
        authType: AuthType.USE_ANTHROPIC,
        baseUrl: idealab,
        reasoning,
      };
      vi.mocked(loadSettings).mockReturnValue(
        makeSessionSettings({ model: { reasoningEffort } }),
      );
      innerConfig.getModel = vi.fn(() => generation.model);
      innerConfig.getAuthType = vi.fn(() => AuthType.USE_ANTHROPIC);
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      innerConfig.refreshAuth = vi.fn(async () => {
        if (clearOnAuth) generation.reasoning = undefined;
      });
      return { generation, ...(await bootAcpAgent()) };
    };

    const maxRun = await setupProxy('ds-proxy-max', 'max', undefined, true);
    try {
      const session = (await maxRun.agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as SetSessionConfigOptionResponse;
      expect(maxRun.generation.reasoning).toEqual({ effort: 'max' });
      expect(
        session.configOptions.find((entry) => entry.id === 'reasoning_effort'),
      ).toMatchObject({
        currentValue: 'max',
        options: ['none', 'low', 'high', 'max'].map((value) => ({ value })),
      });
      await expect(
        maxRun.agent.setSessionConfigOption({
          sessionId: 'ds-proxy-max',
          configId: 'reasoning_effort',
          value: 'xhigh',
        }),
      ).rejects.toThrow();
    } finally {
      mockConnectionState.resolve();
      await maxRun.agentPromise;
    }

    const xh = await setupProxy(
      'ds-proxy-xhigh',
      'xhigh',
      { effort: 'xhigh' },
      false,
    );
    try {
      const s = (await xh.agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as SetSessionConfigOptionResponse;
      const opt = s.configOptions.find((e) => e.id === 'reasoning_effort');
      expect(opt?.currentValue).toBe('high');
    } finally {
      mockConnectionState.resolve();
      await xh.agentPromise;
    }
  });

  it.each([
    ['https://api.deepseek.com/v1', ['low', 'high', 'max'], false],
    ['https://api.deepseek.com/v1', ['low', 'high', 'max'], true],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ['high', 'max'],
      false,
    ],
  ] as const)(
    'projects and changes DeepSeek reasoning on the selected %s route',
    async (baseUrl, efforts, legacyDeclaration) => {
      const sessionId = 'deepseek-reasoning-session';
      const innerConfig = await setupSessionMocks(sessionId);
      const switchField = baseUrl.includes('dashscope')
        ? 'enable_thinking'
        : 'thinking';
      const generation: ContentGeneratorConfig = {
        model: 'deepseek-v4-pro',
        authType: AuthType.USE_OPENAI,
        baseUrl,
        extra_body: {
          [switchField]:
            switchField === 'thinking' ? { type: 'disabled' } : false,
          reasoning: { effort: 'max', budget_tokens: 8192 },
        },
      };
      if (legacyDeclaration) {
        generation.reasoningSnapshot = [
          {
            id: generation.model,
            authType: AuthType.USE_OPENAI,
            baseUrl,
            reasoning: {
              thinking: true,
              efforts,
              defaultEffort: 'high',
              disableField: 'thinking',
            },
          },
        ];
      }
      innerConfig.getModel = vi.fn().mockReturnValue(generation.model);
      innerConfig.getAuthType = vi.fn().mockReturnValue(AuthType.USE_OPENAI);
      innerConfig.getCurrentModelRegistryBaseUrl = vi.fn(() => baseUrl);
      innerConfig.getAllConfiguredModels = vi.fn(() => [
        {
          id: generation.model,
          authType: AuthType.USE_OPENAI,
          label: 'Official',
          baseUrl: 'https://api.deepseek.com/v1',
          registryBaseUrl: 'https://api.deepseek.com/v1',
        },
        {
          id: generation.model,
          authType: AuthType.USE_OPENAI,
          label: 'MaaS',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          registryBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        },
      ]);
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );

      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const session = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as SetSessionConfigOptionResponse;
        expect(
          session.configOptions.find((item) => item.id === 'model')
            ?.currentValue,
        ).toMatch(/^qwen-route:v1:/);
        expect(
          session.configOptions.find((item) => item.id === 'reasoning_effort'),
        ).toMatchObject({
          currentValue: 'none',
          options: [{ value: 'none' }, ...efforts.map((value) => ({ value }))],
        });
        const enabled = (await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'default',
        })) as SetSessionConfigOptionResponse;
        expect(
          enabled.configOptions.find((item) => item.id === 'reasoning_effort')
            ?.currentValue,
        ).toBe('high');
        expect(generation.extra_body).toEqual({
          reasoning: { budget_tokens: 8192 },
        });

        const selected = (await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'max',
          _meta: { 'qwenCode/persistReasoningSelection': true },
        })) as SetSessionConfigOptionResponse;
        expect(generation.reasoning).toEqual({ effort: 'max' });
        expect(
          selected.configOptions.find((item) => item.id === 'reasoning_effort')
            ?.currentValue,
        ).toBe('max');
        expect(lastSessionMock?.persistReasoningSelection).toHaveBeenCalledWith(
          'max',
        );

        const disabled = (await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'none',
        })) as SetSessionConfigOptionResponse;
        expect(generation.reasoning).toBe(false);
        expect(
          disabled.configOptions.find((item) => item.id === 'reasoning_effort')
            ?.currentValue,
        ).toBe('none');
        Object.assign(lastSessionMock!, {
          setMode: vi.fn().mockResolvedValue({}),
        });
        for (const [override, expected] of [
          [
            { reasoning_effort: 'xhigh' },
            baseUrl.includes('dashscope') ? 'max' : 'high',
          ],
          [{ reasoning: { effort: 'max' } }, 'max'],
        ] as const) {
          generation.reasoning = { effort: 'low' };
          generation.extra_body = override;
          const refreshed = (await agent.setSessionConfigOption({
            sessionId,
            configId: 'mode',
            value: 'default',
          })) as SetSessionConfigOptionResponse;
          expect(
            refreshed.configOptions.find(
              (item) => item.id === 'reasoning_effort',
            )?.currentValue,
          ).toBe(expected);
        }
        await agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'high',
        });
        expect(generation.extra_body).toEqual({});
        expect(generation.reasoning).toEqual({ effort: 'high' });
        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'reasoning_effort',
            value: 'medium',
          }),
        ).rejects.toThrow('Unknown reasoning effort: medium');
        if (!efforts.some((effort) => effort === 'low')) {
          await expect(
            agent.setSessionConfigOption({
              sessionId,
              configId: 'reasoning_effort',
              value: 'low',
            }),
          ).rejects.toThrow('Unknown reasoning effort: low');
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('projects qwen3.8-max reasoning controls through one ACP option', async () => {
    const sessionId = 'qwen38-reasoning-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation: {
      reasoning?: false | { effort?: string; budget_tokens?: number };
    } = { reasoning: { effort: 'high' } };
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );
    innerConfig.setReasoningEffort = vi.fn((effort: string | undefined) => {
      generation.reasoning = effort ? { effort } : {};
    });

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const session = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as {
        configOptions: Array<{
          id: string;
          currentValue: string;
          options: Array<{ value: string }>;
        }>;
      };
      const option = session.configOptions.find(
        (item) => item.id === 'reasoning_effort',
      );
      expect(
        session.configOptions.filter((item) => item.id === 'effort'),
      ).toEqual([]);
      expect(option).toMatchObject({
        currentValue: 'xhigh',
        options: [
          { value: 'none' },
          { value: 'low' },
          { value: 'medium' },
          { value: 'xhigh' },
        ],
      });

      const medium = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'medium',
        _meta: { 'qwenCode/persistReasoningSelection': true },
      })) as SetSessionConfigOptionResponse;
      expect(lastSessionMock?.persistReasoningSelection).toHaveBeenCalledWith(
        'medium',
      );
      expect(medium._meta).toEqual({
        'qwenCode/reasoningSelectionPersisted': true,
      });
      expect(generation.reasoning).toEqual({ effort: 'medium' });
      expect(
        medium.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('medium');

      const disabled = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'none',
      })) as SetSessionConfigOptionResponse;
      expect(generation.reasoning).toBe(false);
      expect(
        disabled.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('none');

      const enabled = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'medium',
      })) as SetSessionConfigOptionResponse;
      expect(generation.reasoning).toEqual({ effort: 'medium' });
      expect(
        enabled.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('medium');

      const reset = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'default',
        _meta: { 'qwenCode/persistReasoningSelection': true },
      })) as SetSessionConfigOptionResponse;
      expect(
        lastSessionMock?.persistReasoningSelection,
      ).toHaveBeenLastCalledWith('default');
      expect(
        lastSessionMock?.setSessionReasoningSelection,
      ).toHaveBeenCalledTimes(4);
      expect(lastSessionMock?.setSessionReasoningSelection.mock.calls).toEqual([
        [
          'medium',
          { previousReasoningEffort: 'xhigh', nextReasoningEffort: 'medium' },
        ],
        [
          'none',
          { previousReasoningEffort: 'medium', nextReasoningEffort: 'none' },
        ],
        [
          'medium',
          { previousReasoningEffort: 'none', nextReasoningEffort: 'medium' },
        ],
        [
          'default',
          { previousReasoningEffort: 'medium', nextReasoningEffort: 'xhigh' },
        ],
      ]);
      expect(generation.reasoning).toBeUndefined();
      expect(
        reset.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('xhigh');

      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'high',
        }),
      ).rejects.toThrow(
        'Unknown reasoning effort: high. Choose one of: none, low, medium, xhigh',
      );
      expect(generation.reasoning).toBeUndefined();

      const remembered = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'none',
        _meta: { 'qwenCode/persistModelReasoningPreference': true },
      })) as SetSessionConfigOptionResponse;
      expect(
        lastSessionMock?.persistModelReasoningPreference,
      ).toHaveBeenCalledWith('none');
      expect(remembered._meta).toEqual({
        'qwenCode/reasoningSelectionPersisted': true,
        'qwenCode/reasoningSelectionPersistedScope': 'user',
      });
      expect(generation.reasoning).toBe(false);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([{ enabled: false }, { effort: 'low' }])(
    'rejects conflicts and only persists an applicable tier over %j',
    async (reasoning) => {
      const sessionId = 'generic-static-reasoning';
      const innerConfig = await setupSessionMocks(sessionId);
      const generation = {
        model: 'qwen3-27b',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://proxy.example/v1',
        extra_body: { reasoning },
      };
      const original = structuredClone(generation);
      Object.assign(innerConfig, {
        getModel: () => generation.model,
        getContentGeneratorConfig: () => generation,
        getResolvedModelConfig: () => ({
          generationConfig: {},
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
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        const persist = (value: string) =>
          agent.setSessionConfigOption({
            sessionId,
            configId: 'reasoning_effort',
            value,
            _meta: { 'qwenCode/persistReasoningSelection': true },
          });
        await expect(persist('high')).rejects.toThrow(
          'Remove the reasoning override',
        );
        expect(generation).toEqual(original);
        expect(
          lastSessionMock?.persistReasoningSelection,
        ).not.toHaveBeenCalled();
        if ('effort' in reasoning) {
          await persist('low');
          expect(
            lastSessionMock?.persistReasoningSelection,
          ).toHaveBeenCalledWith('low');
          expect(generation.extra_body).toEqual(original.extra_body);
        } else {
          await expect(persist('default')).rejects.toThrow(
            'Unknown reasoning effort',
          );
          expect(
            lastSessionMock?.persistReasoningSelection,
          ).not.toHaveBeenCalled();
          expect(
            lastSessionMock?.setSessionReasoningSelection,
          ).not.toHaveBeenCalled();
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('makes qwen3.8-max effort mutable over a static request override', async () => {
    const sessionId = 'qwen38-static-reasoning-override';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation: {
      reasoning?: false | { effort?: string };
      samplingParams?: Record<string, unknown>;
    } = {
      reasoning: false,
      samplingParams: { reasoning_effort: 'high' },
    };
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );
    innerConfig.getReasoningEffortOverride = vi.fn(() =>
      generation.samplingParams?.['reasoning_effort'] === undefined
        ? undefined
        : {
            source: 'samplingParams' as const,
            field: 'reasoning_effort' as const,
          },
    );

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const session = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as SetSessionConfigOptionResponse;
      expect(
        session.configOptions.find((item) => item.id === 'reasoning_effort'),
      ).toMatchObject({
        currentValue: 'none',
        options: [
          { value: 'none' },
          { value: 'low' },
          { value: 'medium' },
          { value: 'xhigh' },
        ],
      });

      const selected = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'medium',
      })) as SetSessionConfigOptionResponse;
      expect(generation.samplingParams).toEqual({});
      expect(generation.reasoning).toEqual({ effort: 'medium' });
      expect(
        selected.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('medium');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([
    [false, 'none'],
    [true, 'medium'],
  ] as const)(
    'projects a static budget over unified thinking disable with mandatory=%s as %s',
    async (thinkingMandatory, expectedValue) => {
      const sessionId = `qwen38-disabled-budget-${thinkingMandatory}`;
      const innerConfig = await setupSessionMocks(sessionId);
      const generation: {
        thinkingMandatory?: true;
        reasoning: false;
        samplingParams: Record<string, unknown>;
      } = {
        ...(thinkingMandatory ? { thinkingMandatory: true as const } : {}),
        reasoning: false,
        samplingParams: { thinking_budget: 4097 },
      };
      innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      innerConfig.getReasoningEffort = vi.fn().mockReturnValue(undefined);
      innerConfig.getReasoningEffortOverride = vi.fn(() => ({
        source: 'samplingParams' as const,
        field: 'thinking_budget' as const,
      }));

      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const session = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as SetSessionConfigOptionResponse;
        expect(
          session.configOptions.find((item) => item.id === 'reasoning_effort')
            ?.currentValue,
        ).toBe(expectedValue);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('re-enables qwen3.8-max after a static thinking disable', async () => {
    const sessionId = 'qwen38-static-thinking-disable';
    const innerConfig = await setupSessionMocks(sessionId);
    const extraBody = { enable_thinking: false, seed: 7 };
    const samplingParams = { thinking_budget: 2048, temperature: 0.2 };
    const generation: {
      reasoning?: false | { effort?: string };
      extra_body?: Record<string, unknown>;
      samplingParams?: Record<string, unknown>;
    } = {
      reasoning: { effort: 'low' },
      extra_body: extraBody,
      samplingParams,
    };
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );
    innerConfig.getReasoningEffortOverride = vi.fn(() =>
      generation.extra_body?.['enable_thinking'] === false
        ? {
            source: 'extra_body' as const,
            field: 'enable_thinking' as const,
          }
        : generation.samplingParams?.['thinking_budget'] !== undefined
          ? {
              source: 'samplingParams' as const,
              field: 'thinking_budget' as const,
            }
          : undefined,
    );

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const session = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as SetSessionConfigOptionResponse;
      expect(
        session.configOptions.find((item) => item.id === 'reasoning_effort'),
      ).toMatchObject({
        currentValue: 'none',
        options: [
          { value: 'none' },
          { value: 'low' },
          { value: 'medium' },
          { value: 'xhigh' },
        ],
      });

      const selected = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'xhigh',
      })) as SetSessionConfigOptionResponse;
      expect(generation.extra_body).toEqual({ seed: 7 });
      expect(generation.samplingParams).toEqual({ temperature: 0.2 });
      expect(generation.extra_body).not.toBe(extraBody);
      expect(generation.samplingParams).not.toBe(samplingParams);
      expect(extraBody).toEqual({ enable_thinking: false, seed: 7 });
      expect(samplingParams).toEqual({
        thinking_budget: 2048,
        temperature: 0.2,
      });
      expect(generation.reasoning).toEqual({ effort: 'xhigh' });
      expect(
        selected.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('xhigh');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('returns qwen3.8-max to default after a static thinking disable', async () => {
    const sessionId = 'qwen38-static-thinking-default';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation: {
      reasoning?: false | { effort?: string };
      extra_body?: Record<string, unknown>;
      samplingParams?: Record<string, unknown>;
    } = {
      reasoning: { effort: 'low' },
      extra_body: { enable_thinking: false, seed: 7 },
      samplingParams: { thinking_budget: 2048, temperature: 0.2 },
    };
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );
    innerConfig.getReasoningEffortOverride = vi.fn(() =>
      generation.extra_body?.['enable_thinking'] === false
        ? {
            source: 'extra_body' as const,
            field: 'enable_thinking' as const,
          }
        : generation.samplingParams?.['thinking_budget'] !== undefined
          ? {
              source: 'samplingParams' as const,
              field: 'thinking_budget' as const,
            }
          : undefined,
    );

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });

      const reset = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'default',
        _meta: { 'qwenCode/persistReasoningSelection': true },
      })) as SetSessionConfigOptionResponse;

      expect(generation.extra_body).toEqual({ seed: 7 });
      expect(generation.samplingParams).toEqual({ temperature: 0.2 });
      expect(generation.reasoning).toBeUndefined();
      expect(
        reset.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('xhigh');
      expect(
        lastSessionMock?.persistReasoningSelection,
      ).toHaveBeenLastCalledWith('default');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('reloads sibling workspace sessions after persisting a model preference', async () => {
    const config = await setupSessionMocks('reload-a');
    config.getModel = vi.fn(() => 'gpt-5.5');
    config.getReasoningEffort = vi.fn(() => 'high');
    const { agent, agentPromise } = await bootAcpAgent();
    const newSession = () => agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const a = (await newSession()) as { sessionId: string };
    const reloadA = vi.fn(() => true);
    const sessionA = lastSessionMock! as unknown as Record<string, unknown>;
    sessionA['reloadWorkspaceModelPreferences'] = reloadA;
    const saved = { persisted: true, scope: 'user' };
    sessionA['persistModelReasoningPreference'] = vi.fn(() => saved);
    Object.assign(config, { usesWorkspaceModelPreferences: () => true });
    const bConfig = await setupSessionMocks('reload-b');
    await newSession();
    const reloadB = vi.fn(() => true);
    const sessionB = lastSessionMock! as unknown as Record<string, unknown>;
    sessionB['reloadWorkspaceModelPreferences'] = reloadB;
    Object.assign(bConfig, { usesWorkspaceModelPreferences: () => true });
    await agent.setSessionConfigOption({
      sessionId: a.sessionId,
      configId: 'reasoning_effort',
      value: 'high',
      _meta: { 'qwenCode/persistModelReasoningPreference': true },
    });
    expect(reloadB).toHaveBeenCalledTimes(1);
    expect(reloadA).not.toHaveBeenCalled();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    [4096, 'low'],
    [4097, 'medium'],
    [16384, 'medium'],
    [16385, 'xhigh'],
  ] as const)(
    'projects a static qwen3.8-max thinking budget of %i as %s',
    async (thinkingBudget, expectedEffort) => {
      const sessionId = `qwen38-static-thinking-budget-${thinkingBudget}`;
      const innerConfig = await setupSessionMocks(sessionId);
      const generation: {
        reasoning?: false | { effort?: string };
        samplingParams?: Record<string, unknown>;
      } = {
        samplingParams: { thinking_budget: thinkingBudget },
      };
      innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      innerConfig.getReasoningEffort = vi.fn(() =>
        generation.reasoning ? generation.reasoning.effort : undefined,
      );
      innerConfig.getReasoningEffortOverride = vi.fn(() => ({
        source: 'samplingParams' as const,
        field: 'thinking_budget' as const,
      }));

      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const session = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as SetSessionConfigOptionResponse;
        expect(
          session.configOptions.find((item) => item.id === 'reasoning_effort')
            ?.currentValue,
        ).toBe(expectedEffort);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    { modelId: 'qwen-plus', value: 'high', opaque: false },
    { modelId: 'qwen-plus', value: 'medium', opaque: true },
  ])(
    'hides and rejects unsupported reasoning for $modelId with opaque=$opaque',
    async ({ modelId, value, opaque }) => {
      const sessionId = 'unsupported-reasoning';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.getModel = vi.fn().mockReturnValue(modelId);
      if (opaque) {
        innerConfig.getAuthType = vi.fn().mockReturnValue('openai');
        innerConfig.getCurrentModelRegistryBaseUrl = vi
          .fn()
          .mockReturnValue('https://one.example/v1');
        innerConfig.getAllConfiguredModels = vi.fn().mockReturnValue(
          ['one', 'two'].map((name) => ({
            id: modelId,
            label: name,
            authType: 'openai',
            baseUrl: `https://${name}.example/v1`,
            registryBaseUrl: `https://${name}.example/v1`,
          })),
        );
      }
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        const session = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
        })) as SetSessionConfigOptionResponse;
        if (opaque) {
          expect(
            session.configOptions.find((item) => item.id === 'model')
              ?.currentValue,
          ).toMatch(/^qwen-route:v1:/);
        }
        expect(
          session.configOptions.find((item) => item.id === 'reasoning_effort'),
        ).toBeUndefined();
        await expect(
          agent.setSessionConfigOption({
            sessionId,
            configId: 'reasoning_effort',
            value,
          }),
        ).rejects.toThrow('Reasoning is not supported by the current model');
        expect(innerConfig.setReasoningEffort).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('projects toggle-only Qwen reasoning without effort tiers', async () => {
    const sessionId = 'qwen37-toggle-reasoning-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation: {
      reasoning?: false | { effort?: string };
    } = {};
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.7-plus');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    innerConfig.getReasoningEffort = vi.fn(() =>
      generation.reasoning ? generation.reasoning.effort : undefined,
    );

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const session = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as {
        configOptions: Array<{
          id: string;
          currentValue: string;
          options: Array<{ value: string }>;
          _meta?: Record<string, unknown>;
        }>;
      };
      const option = session.configOptions.find(
        (item) => item.id === 'reasoning_effort',
      );
      expect(option).toMatchObject({
        currentValue: 'default',
        options: [{ value: 'none' }, { value: 'default' }],
        _meta: {
          'qwenCode/reasoning': { toggleOnly: true },
        },
      });

      const disabled = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'none',
      })) as SetSessionConfigOptionResponse;
      expect(generation.reasoning).toBe(false);
      expect(
        disabled.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('none');

      const enabled = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'default',
      })) as SetSessionConfigOptionResponse;
      expect(generation.reasoning).toBeUndefined();
      expect(
        lastSessionMock?.setSessionReasoningSelection,
      ).toHaveBeenLastCalledWith('default', {
        previousReasoningEffort: 'none',
        nextReasoningEffort: 'default',
      });
      expect(
        enabled.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('default');

      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'low',
        }),
      ).rejects.toThrow(
        'Unknown reasoning effort: low. Choose one of: none, default',
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('keeps qwen3.8-max effort controls when thinking is mandatory', async () => {
    const sessionId = 'qwen38-mandatory-thinking-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation = {
      reasoning: { effort: 'medium' },
      thinkingMandatory: true,
    };
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    innerConfig.getReasoningEffort = vi.fn(() => generation.reasoning.effort);

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const session = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as {
        configOptions: Array<{
          id: string;
          currentValue: string;
          options: Array<{ value: string }>;
        }>;
      };
      const option = session.configOptions.find(
        (item) => item.id === 'reasoning_effort',
      );
      expect(option).toMatchObject({
        currentValue: 'medium',
        options: [{ value: 'low' }, { value: 'medium' }, { value: 'xhigh' }],
        _meta: {
          'qwenCode/reasoning': {
            defaultEffort: 'xhigh',
            thinkingMandatory: true,
          },
        },
      });

      const selected = (await agent.setSessionConfigOption({
        sessionId,
        configId: 'reasoning_effort',
        value: 'xhigh',
      })) as SetSessionConfigOptionResponse;
      expect(generation.reasoning).toEqual({ effort: 'xhigh' });
      expect(
        selected.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('xhigh');

      await expect(
        agent.setSessionConfigOption({
          sessionId,
          configId: 'reasoning_effort',
          value: 'none',
        }),
      ).rejects.toThrow(
        'Unknown reasoning effort: none. Choose one of: low, medium, xhigh',
      );
      expect(generation.reasoning).toEqual({ effort: 'xhigh' });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('reports the model default when mandatory thinking strips a static disable', async () => {
    const sessionId = 'qwen38-mandatory-static-disable-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation: {
      thinkingMandatory: true;
      reasoning: { effort: string };
      extra_body: Record<string, unknown>;
    } = {
      thinkingMandatory: true,
      reasoning: { effort: 'low' },
      extra_body: { enable_thinking: false },
    };
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    innerConfig.getReasoningEffort = vi.fn(() => generation.reasoning.effort);
    innerConfig.getReasoningEffortOverride = vi.fn(() => ({
      source: 'extra_body' as const,
      field: 'enable_thinking' as const,
    }));

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const session = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as SetSessionConfigOptionResponse;
      expect(
        session.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('xhigh');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('reports the model default when mandatory thinking strips a static effort while disabled', async () => {
    const sessionId = 'qwen38-mandatory-disabled-static-effort-session';
    const innerConfig = await setupSessionMocks(sessionId);
    const generation: {
      thinkingMandatory: true;
      reasoning: false;
      samplingParams: Record<string, unknown>;
    } = {
      thinkingMandatory: true,
      reasoning: false,
      samplingParams: { reasoning_effort: 'low' },
    };
    innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    innerConfig.getReasoningEffort = vi.fn().mockReturnValue(undefined);
    innerConfig.getReasoningEffortOverride = vi.fn(() => ({
      source: 'samplingParams' as const,
      field: 'reasoning_effort' as const,
    }));

    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const session = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as SetSessionConfigOptionResponse;
      expect(
        session.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('xhigh');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([
    {
      description: 'hide discontinued qwen-oauth for other auth types',
      authType: 'openai',
      model: 'qwen3.6-27b',
      expectedCurrent: 'qwen3.6-27b(openai)',
      expectedModels: ['qwen3.6-27b(openai)'],
    },
    {
      description: 'keep qwen-oauth for existing qwen-oauth sessions',
      authType: 'qwen-oauth',
      model: 'coder-model',
      expectedCurrent: 'coder-model(qwen-oauth)',
      expectedModels: ['coder-model(qwen-oauth)', 'qwen3.6-27b(openai)'],
    },
  ])(
    'session model selectors $description',
    async ({ authType, model, expectedCurrent, expectedModels }) => {
      const sessionId = '11111111-1111-1111-1111-111111111111';
      const innerConfig = await setupSessionMocks(sessionId);
      Object.assign(innerConfig, {
        getModel: vi.fn().mockReturnValue(model),
        getAuthType: vi.fn().mockReturnValue(authType),
        getAllConfiguredModels: vi.fn().mockReturnValue([
          {
            id: 'coder-model',
            label: 'coder-model',
            authType: 'qwen-oauth',
          },
          {
            id: 'qwen3.6-27b',
            label: 'Qwen3.6-27B Local',
            authType: 'openai',
          },
        ]),
      });

      const agentPromise = runAcpAgent(
        mockConfig,
        makeSessionSettings(),
        mockArgv,
      );
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;

      const session = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as {
        models: {
          currentModelId: string;
          availableModels: Array<{ modelId: string }>;
        };
        configOptions: Array<{
          id: string;
          currentValue: string;
          options: Array<{ value: string }>;
        }>;
      };
      const context = (await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionContext,
        { sessionId },
      )) as {
        state: {
          models: {
            currentModelId: string;
            availableModels: Array<{ modelId: string }>;
          };
        };
      };
      const modelOption = session.configOptions.find(
        (option) => option.id === 'model',
      );

      expect(session.models.currentModelId).toBe(expectedCurrent);
      expect(
        session.models.availableModels.map((option) => option.modelId),
      ).toEqual(expectedModels);
      expect(modelOption?.currentValue).toBe(expectedCurrent);
      expect(modelOption?.options.map((option) => option.value)).toEqual(
        expectedModels,
      );
      expect(context.state.models).toMatchObject(session.models);
      expect(context.state).toMatchObject({ _meta: { authType } });

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('uses the model-preference key for serve-mode command effort', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const sessionId = 'serve-command-effort';
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const callback = vi.mocked(Session).mock.calls.at(-1)?.[10] as (
        effort: string,
      ) => Promise<void>;
      Object.assign(lastSessionMock!, {
        sendUpdate: vi.fn().mockResolvedValue(undefined),
      });
      const setOption = vi
        .spyOn(agent, 'setSessionConfigOption')
        .mockResolvedValue({ configOptions: [], _meta: {} } as never);

      await callback('high');

      expect(setOption).toHaveBeenCalledWith({
        sessionId,
        configId: 'reasoning_effort',
        value: 'high',
        _meta: { 'qwenCode/persistModelReasoningPreference': true },
      });
    } finally {
      vi.unstubAllEnvs();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
