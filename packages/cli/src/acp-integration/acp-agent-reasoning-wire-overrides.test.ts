/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  bootAcpAgent,
  lastSessionMock,
  makeSessionSettings,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core';
import type { SetSessionConfigOptionResponse } from '@agentclientprotocol/sdk';
import { loadSettings } from '@qwen-code/settings/config/settings.js';

function policyEnabledSettings(route: string) {
  return Object.assign(makeSessionSettings({ mcpServers: {} }), {
    system: {
      settings: {
        model: {
          preferences: { [route]: { reasoning: { enabled: true } } },
        },
      },
    },
  });
}

describe('reasoning selection wire-aware disable detection', () => {
  it.each([
    {
      label: 'extra_body.enable_thinking',
      override: { extra_body: { enable_thinking: false } },
    },
    {
      label: 'extra_body.reasoning',
      override: { extra_body: { reasoning: { enabled: false } } },
    },
    {
      label: 'samplingParams.reasoning_effort',
      override: { samplingParams: { reasoning_effort: 'none' } },
    },
  ])(
    'accepts high on a GPT Responses route when $label is ignored by that wire',
    async ({ label, override }) => {
      const sessionId = `responses-ignored-${label.replace(/\W+/g, '-')}`;
      const innerConfig = await setupSessionMocks(sessionId);
      const route = `openai-responses/gpt-5.2#${label}`;
      const generation: {
        model: string;
        authType: AuthType;
        baseUrl: string;
        reasoning?: false | { effort?: string };
        extra_body?: Record<string, unknown>;
        samplingParams?: Record<string, unknown>;
      } = {
        model: 'gpt-5.2',
        authType: AuthType.USE_OPENAI_RESPONSES,
        baseUrl: 'https://api.openai.com/v1',
        reasoning: { effort: 'high' },
        ...structuredClone(override),
      };
      const settings = policyEnabledSettings(route);
      vi.mocked(loadSettings).mockReturnValue(settings);
      innerConfig.getModel = vi.fn(() => generation.model);
      innerConfig.getAuthType = vi.fn(() => generation.authType);
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      Object.assign(innerConfig, {
        getModelPreferenceKey: vi.fn(() => route),
        getResolvedModelConfig: vi.fn(() => undefined),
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
          value: 'high',
          _meta: { 'qwenCode/persistModelReasoningPreference': true },
        })) as SetSessionConfigOptionResponse;

        expect(
          result.configOptions.find((item) => item.id === 'reasoning_effort')
            ?.currentValue,
        ).toBe('high');
        expect(generation.reasoning).toEqual({ effort: 'high' });
        expect(
          lastSessionMock!.persistModelReasoningPreference,
        ).toHaveBeenCalledWith('high');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('rejects high on a GPT Responses route when extra_body forwards reasoning_effort none', async () => {
    const sessionId = 'responses-forwarded-flat-none';
    const innerConfig = await setupSessionMocks(sessionId);
    const route = 'openai-responses/gpt-5.2#forwarded-flat-none';
    const generation: {
      model: string;
      authType: AuthType;
      baseUrl: string;
      reasoning?: false | { effort?: string };
      extra_body?: Record<string, unknown>;
    } = {
      model: 'gpt-5.2',
      authType: AuthType.USE_OPENAI_RESPONSES,
      baseUrl: 'https://api.openai.com/v1',
      reasoning: { effort: 'medium' },
      extra_body: { reasoning_effort: 'none' },
    };
    const settings = policyEnabledSettings(route);
    vi.mocked(loadSettings).mockReturnValue(settings);
    innerConfig.getModel = vi.fn(() => generation.model);
    innerConfig.getAuthType = vi.fn(() => generation.authType);
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getModelPreferenceKey: vi.fn(() => route),
      getResolvedModelConfig: vi.fn(() => undefined),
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
          value: 'high',
        }),
      ).rejects.toThrow('Reasoning selection was not applied: high');
      expect(generation.reasoning).toEqual({ effort: 'medium' });
      expect(generation.extra_body).toEqual({ reasoning_effort: 'none' });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([
    {
      label: 'thinking.type',
      override: { thinking: { type: 'disabled' } },
    },
    {
      label: 'chat_template_kwargs.enable_thinking',
      override: { chat_template_kwargs: { enable_thinking: false } },
    },
  ])(
    'rejects high on a mandatory Responses route when extra_body forwards $label',
    async ({ label, override }) => {
      const sessionId = `mandatory-responses-${label}`;
      const innerConfig = await setupSessionMocks(sessionId);
      const route = `openai-responses/gpt-5-pro#${label}`;
      const generation: {
        model: string;
        authType: AuthType;
        baseUrl: string;
        reasoning?: false | { effort?: string };
        extra_body?: Record<string, unknown>;
      } = {
        model: 'gpt-5-pro',
        authType: AuthType.USE_OPENAI_RESPONSES,
        baseUrl: 'https://api.openai.com/v1',
        reasoning: { effort: 'high' },
        extra_body: structuredClone(override),
      };
      const settings = policyEnabledSettings(route);
      vi.mocked(loadSettings).mockReturnValue(settings);
      innerConfig.getModel = vi.fn(() => generation.model);
      innerConfig.getAuthType = vi.fn(() => generation.authType);
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      Object.assign(innerConfig, {
        getModelPreferenceKey: vi.fn(() => route),
        getResolvedModelConfig: vi.fn(() => undefined),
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
            value: 'high',
          }),
        ).rejects.toThrow('Reasoning selection was not applied: high');
        expect(generation.extra_body).toEqual(override);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    {
      label: 'GPT mandatory',
      model: 'gpt-5-mini',
      resolved: undefined,
      initialReasoning: { effort: 'high' } as false | { effort?: string },
    },
    {
      label: 'declared mandatory',
      model: 'custom-mandatory',
      resolved: {
        generationConfig: {},
        capabilities: {
          reasoning: {
            thinking: true,
            disableField: 'thinking',
            efforts: ['low', 'high'],
            defaultEffort: 'high',
            canDisable: false,
          },
        },
      },
      initialReasoning: { effort: 'high' } as false | { effort?: string },
    },
  ])(
    'accepts high when thinking is mandatory ($label) and the pipeline strips the disable shape',
    async ({ model, resolved, initialReasoning }) => {
      const sessionId = `mandatory-${model}`;
      const innerConfig = await setupSessionMocks(sessionId);
      const route = `openai/${model}#policy-on`;
      const generation: {
        model: string;
        authType: AuthType;
        baseUrl: string;
        reasoning?: false | { effort?: string };
        extra_body?: Record<string, unknown>;
      } = {
        model,
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://proxy.example/v1',
        reasoning: structuredClone(initialReasoning),
        extra_body: { thinking: { type: 'disabled' } },
      };
      const settings = policyEnabledSettings(route);
      vi.mocked(loadSettings).mockReturnValue(settings);
      innerConfig.getModel = vi.fn(() => model);
      innerConfig.getAuthType = vi.fn(() => generation.authType);
      innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
      Object.assign(innerConfig, {
        getModelPreferenceKey: vi.fn(() => route),
        getResolvedModelConfig: vi.fn(() => resolved),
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
          value: 'high',
        })) as SetSessionConfigOptionResponse;

        expect(
          result.configOptions.find((item) => item.id === 'reasoning_effort')
            ?.currentValue,
        ).toBe('high');
        expect(generation.reasoning).toEqual({ effort: 'high' });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('accepts default on a legacy DashScope Qwen when thinking_budget drops the inert reasoning_effort', async () => {
    const sessionId = 'legacy-dashscope-qwen';
    const innerConfig = await setupSessionMocks(sessionId);
    const route = 'openai/qwen3.7-plus#policy-on';
    const generation: {
      model: string;
      authType: AuthType;
      baseUrl: string;
      reasoning?: false | { effort?: string };
      extra_body?: Record<string, unknown>;
    } = {
      model: 'qwen3.7-plus',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      extra_body: { reasoning_effort: 'none', thinking_budget: 4096 },
    };
    const settings = policyEnabledSettings(route);
    vi.mocked(loadSettings).mockReturnValue(settings);
    innerConfig.getModel = vi.fn(() => generation.model);
    innerConfig.getAuthType = vi.fn(() => generation.authType);
    innerConfig.getContentGeneratorConfig = vi.fn(() => generation);
    Object.assign(innerConfig, {
      getModelPreferenceKey: vi.fn(() => route),
      getResolvedModelConfig: vi.fn(() => ({
        generationConfig: {},
        capabilities: { reasoning: { thinking: true, toggleOnly: true } },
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
        value: 'default',
      })) as SetSessionConfigOptionResponse;

      expect(
        result.configOptions.find((item) => item.id === 'reasoning_effort')
          ?.currentValue,
      ).toBe('default');
      expect(generation.extra_body).toEqual({
        reasoning_effort: 'none',
        thinking_budget: 4096,
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
