/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import {
  CONTEXT_USAGE_V2_ENV,
  CONTEXT_USAGE_V2_GATE,
  ContextUsageService,
  createUserMessage,
  installConfigService,
  stopConfigService,
  type ConfigService,
  type ContextUsageReport,
  type Message,
  type Config,
} from '@qwen-code/core';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { createMockConfig } from '../../test-utils/mockConfig.js';
import { contextCommand } from './contextCommand.js';

function mockConfig(service = new ContextUsageService()): Config {
  return createMockConfig({ getContextUsageService: () => service });
}

const report: ContextUsageReport = {
  model: 'current-model',
  window: { sizeTokens: 1000, usedTokens: 100, usedPercentage: 10,
    remainingTokens: 900, remainingPercentage: 90, freeTokens: 900,
    freePercentage: 90 },
  autoCompact: { thresholdTokens: 900, thresholdPercentage: 90,
    bufferTokens: 0, bufferPercentage: 0 },
  categories: [],
};

afterEach(async () => {
  await stopConfigService();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('requests a fresh prompt build result and streams live messages into ContextUsageService', async () => {
  vi.stubEnv(CONTEXT_USAGE_V2_ENV, '1');
  const context = createMockCommandContext({ services: { agentContext: { config: mockConfig() } } });
  const ensure = vi.fn(async () => ({
    blocks: [{ type: 'text' as const, text: 'current model prompt' }],
    source: 'custom' as const,
  }));
  context.ensurePromptBuildResult = ensure;
  let messages: readonly Message[] = [];
  context.getMessages = () => messages;
  const collect = vi.spyOn(ContextUsageService.prototype, 'collect').mockImplementation(async (params) => {
    expect(params.getToolRegistry).toBeUndefined();
    expect(await params.ensureSystemPrompt?.()).toEqual([{ type: 'text', text: 'current model prompt' }]);
    expect(params.getMessages()).toBe(messages);
    messages = [];
    expect(params.getMessages()).toBe(messages);
    return report;
  });
  expect(await contextCommand.action!(context, '')).toMatchObject({ type: 'custom_dialog' });
  expect(collect).toHaveBeenCalledOnce();
  expect(ensure).toHaveBeenCalledExactlyOnceWith({ fresh: true });
});

it('falls back to cached prompt blocks when fresh prompt building degrades to undefined', async () => {
  vi.stubEnv(CONTEXT_USAGE_V2_ENV, '1');
  const cachedBlocks = [{ type: 'text' as const, text: 'cached prompt' }];
  const context = createMockCommandContext({
    services: {
      agentContext: {
        config: mockConfig(),
        getPromptBuildResult: () => ({ blocks: cachedBlocks, source: 'custom' as const }),
      },
    },
  });
  context.ensurePromptBuildResult = vi.fn(async () => undefined);
  const collect = vi.spyOn(ContextUsageService.prototype, 'collect').mockImplementation(async (params) => {
    expect(await params.ensureSystemPrompt?.()).toEqual(cachedBlocks);
    return report;
  });
  expect(await contextCommand.action!(context, '')).toMatchObject({ type: 'custom_dialog' });
  expect(collect).toHaveBeenCalledOnce();
});

it('does not hide V2 failures behind the old panel', async () => {
  vi.stubEnv(CONTEXT_USAGE_V2_ENV, '1');
  vi.spyOn(ContextUsageService.prototype, 'collect').mockRejectedValue(new Error('snapshot failed'));
  await expect(contextCommand.action!(createMockCommandContext({ services: { agentContext: { config: mockConfig() } } }), '')).rejects.toThrow('snapshot failed');
});

it('expands the tree only for the all argument', async () => {
  vi.stubEnv(CONTEXT_USAGE_V2_ENV, '1');
  vi.spyOn(ContextUsageService.prototype, 'collect').mockResolvedValue(report);
  const context = createMockCommandContext({ services: { agentContext: { config: mockConfig() } } });
  const propsOf = (result: unknown) =>
    (result as { component: ReactElement<{ expandTree?: boolean }> }).component.props;
  expect(propsOf(await contextCommand.action!(context, 'all')).expandTree).toBe(true);
  expect(propsOf(await contextCommand.action!(context, '')).expandTree).toBe(false);
});

it('passes captured session message and prompt counts to ContextWindowPanelV2', async () => {
  vi.stubEnv(CONTEXT_USAGE_V2_ENV, '1');
  const context = createMockCommandContext({ services: { agentContext: { config: mockConfig() } } });
  const liveMessages: Message[] = [
    createUserMessage('first prompt', {
      humanInput: { text: 'first prompt', mode: 'prompt' },
    }),
    createUserMessage('internal meta', { isMeta: true }),
    createUserMessage('second prompt', {
      humanInput: { text: 'second prompt', mode: 'prompt' },
    }),
  ];
  context.getMessages = () => liveMessages;
  vi.spyOn(ContextUsageService.prototype, 'collect').mockImplementation(async (params) => {
    params.getMessages();
    return report;
  });
  const result = await contextCommand.action!(context, '');
  const props = (
    result as {
      component: ReactElement<{
        sessionStats?: { messageCount: number; promptCount: number };
      }>;
    }
  ).component.props;
  expect(props.sessionStats).toMatchObject({
    messageCount: 3,
    promptCount: 2,
  });
});

it('awaits QCS readiness on cold /context when env is unset', async () => {
  vi.stubEnv(CONTEXT_USAGE_V2_ENV, undefined);
  let remoteValue: unknown;
  const ensureReady = vi.fn(async () => {
    remoteValue = { enabled: true };
    return { status: 'ready' as const, source: 'remote' as const, revision: 'qcs:1' };
  });
  const source: ConfigService = {
    getValue: <T,>(key: string) =>
      (key === CONTEXT_USAGE_V2_GATE ? remoteValue : undefined) as T | undefined,
    onValueChange: () => () => {},
    onError: () => () => {},
    start: async () => {},
    stop: async () => {},
    ensureReady,
  };
  installConfigService(source);
  const collect = vi.spyOn(ContextUsageService.prototype, 'collect').mockResolvedValue(report);
  const context = createMockCommandContext({ services: { agentContext: { config: mockConfig() } } });
  expect(await contextCommand.action!(context, '')).toMatchObject({ type: 'custom_dialog' });
  expect(ensureReady).toHaveBeenCalledOnce();
  expect(collect).toHaveBeenCalledOnce();
});
