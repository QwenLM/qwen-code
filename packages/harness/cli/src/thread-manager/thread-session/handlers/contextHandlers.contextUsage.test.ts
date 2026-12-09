/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import {
  buildModelStreamTools,
  createUserMessage,
  modelMessageToAssistantPayload,
  systemPromptFromText,
  type CacheSafeQuerySnapshot,
  type Config,
  type Message,
  type SessionRuntimeBinding,
  type ToolRegistryFactory,
} from '@qwen-code/core';
import { createRequestTokenAnchor } from '../../../../../core/src/utils/request-token-count.js';
import { testListedModel } from '../../../../../core/src/test-utils/listed-model.js';
import type { HookCoordinatorAdapter } from '../../../../../core/src/core/hook-coordinator-types.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type { ThreadSessionInternals } from '../contract/handlerContract.js';
import {
  SessionQueryRunner,
  type SessionQueryRunnerConfig,
} from '../query/sessionQueryRunner.js';
import { getContextUsage } from './contextHandlers.js';

function createFixture(options?: {
  selectedContextWindow?: number;
  requestContextWindow?: number;
  inputTokens?: number;
}) {
  const modelKey = 'dfmodel';
  let selectedContextWindow = options?.selectedContextWindow ?? 200_000;
  const requestContextWindow = options?.requestContextWindow ?? 1_000_000;
  const inputTokens = options?.inputTokens ?? 84_448;
  let selectionRevision = 0;

  const listedModel = testListedModel(modelKey, {
    max_input_tokens: 1_000_000,
    max_output_tokens: 32_000,
    default_context_window: 200_000,
    available_context_windows: [200_000, 1_000_000],
  });

  let cacheSafeAccessor: (() => CacheSafeQuerySnapshot | null) | undefined;
  let promptBuildAccessor:
    | (() => { blocks: Array<{ type: 'text'; text: string }> } | undefined)
    | undefined;
  let runtimeBinding: SessionRuntimeBinding | undefined;

  const systemPrompt = systemPromptFromText('cached system prompt');
  const toolDeclarations = [
    { name: 'Read', description: 'Read a file', parametersJsonSchema: {} },
  ];
  const toolSchemas = buildModelStreamTools(toolDeclarations);
  const userMessage = createUserMessage('更换完整 JDK 8');
  const assistantPayload = modelMessageToAssistantPayload({
    messageId: 'req-1',
    model: modelKey,
    usage: {
      inputTokens,
      outputTokens: 0,
    },
    blocks: [{ type: 'text', text: '已更新 JDK 8 配置。' }],
  });
  const anchor = createRequestTokenAnchor({
    model: modelKey,
    messages: [userMessage],
    systemPrompt,
    tools: toolSchemas,
    projectionOptions: { targetModel: modelKey },
  });
  const assistantMessage: Message = {
    type: 'assistant',
    uuid: 'req-1',
    timestamp: '2026-11-26T16:52:26.000Z',
    requestTokenAnchor: anchor(assistantPayload.content),
    message: assistantPayload,
  };
  const messages: Message[] = [userMessage, assistantMessage];

  const manager = {
    getMainModel: vi.fn(async () => listedModel),
    getContextUsageSelectionRevision: vi.fn(() => selectionRevision),
    getModel: vi.fn(async () => listedModel),
    listModels: vi.fn(async () => [listedModel]),
  };

  const config = {
    storage: {
      getProjectTempDir: () => os.tmpdir(),
      getPlansDir: () => os.tmpdir(),
    },
    getPermissionMode: () => 'acceptEdits',
    getModel: () => modelKey,
    getReasoningEffort: () => undefined,
    getCliReasoningEffort: () => undefined,
    getModelProviderManager: () => manager,
    getEffectiveContextWindow: () => selectedContextWindow,
    getSessionArtifactProjectRoot: () => os.tmpdir(),
    getSessionId: () => 'ctx-window-refresh-session',
    getTargetDir: () => os.tmpdir(),
    getWorkingDir: () => os.tmpdir(),
    getProjectRoot: () => os.tmpdir(),
    getToolRegistry: () => ({
      hasToolEnabled: () => false,
      getFunctionDeclarations: () => toolDeclarations,
    }),
    getSkillManager: () => ({
      activateSkill: vi.fn(),
      clearInvokedSkillsForAgent: vi.fn(),
      getDisplayableSkills: () => [],
    }),
    getSkillListingMaxDescChars: () => 80,
    getSkillListingBudgetFraction: () => 0.1,
    getSkillVisibilityOverrides: () => undefined,
    getMemoryContextManager: () => undefined,
    getGoalManager: () => undefined,
    getFileHistoryManager: () => undefined,
    isWorkflowsEnabled: () => false,
    getWorkflowKeywordTriggerEnabled: () => false,
    isUltracodeActive: () => false,
    isTasksEnabled: () => false,
    isContextManagementEnabled: () => true,
    getSessionPersistence: () => false,
    onSkillChange: vi.fn().mockReturnValue(() => undefined),
    planStateManager: undefined,
    registerForkContextAccessors: vi.fn((accessors) => {
      cacheSafeAccessor = accessors?.getCacheSafeQuerySnapshot;
      promptBuildAccessor = accessors?.getPromptBuildResult;
    }),
    registerSessionRuntimeBinding: vi.fn((binding) => {
      runtimeBinding = binding;
    }),
    getCacheSafeQuerySnapshot: () => cacheSafeAccessor?.() ?? null,
    getSystemPrompt: () => promptBuildAccessor?.()?.blocks ?? systemPrompt,
    getParentToolSchemas: () => cacheSafeAccessor?.()?.toolSchemas,
  } as unknown as Config;

  const hookCoordinator: HookCoordinatorAdapter = {
    fireBefore: vi.fn().mockResolvedValue(null),
    fireAfter: vi.fn().mockResolvedValue(null),
    fireStopFailure: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  };

  const toolRegistryFactory: ToolRegistryFactory = {
    create: vi.fn().mockReturnValue({
      getSchema: () => [],
      execute: vi.fn().mockResolvedValue({ toolResults: [], allMessages: [] }),
    }),
  };

  const promptAssembler = { clearCache: vi.fn() };
  const runner = new SessionQueryRunner({
    config,
    sessionId: 'ctx-window-refresh-session',
    promptSurface: 'sdk',
    defaultModel: modelKey,
    hookCoordinator,
    toolRegistryFactory,
    promptAssembler:
      promptAssembler as unknown as SessionQueryRunnerConfig['promptAssembler'],
    permissionMode: 'acceptEdits',
  });

  // 模拟一次经 modelPolicy 以 1M 窗口完成的请求写入了快照与消息。
  const requestSnapshot: CacheSafeQuerySnapshot = {
    modelResolution: {
      model: listedModel,
      config: { context: { contextWindow: requestContextWindow } },
    },
    model: modelKey,
    systemPrompt,
    requestPrefixMessages: [],
    forkContextMessages: [],
    toolSchemas,
    contextWindow: requestContextWindow,
    contextWindowSelection: {
      revision: selectionRevision,
      contextWindow: selectedContextWindow,
    },
  };
  Object.assign(runner as unknown as Record<string, unknown>, {
    messages,
    lastCacheSafeSnapshot: requestSnapshot,
    lastContextUsageRequestWindow: {
      model: requestSnapshot.model,
      contextWindow: requestSnapshot.contextWindow,
      modelResolution: requestSnapshot.modelResolution,
      contextWindowSelection: requestSnapshot.contextWindowSelection,
    },
  });

  const session = {
    requireConfig: () => config,
    peekQueryRunner: () => runner,
  } as unknown as ThreadSessionInternals;

  return {
    config,
    runner,
    session,
    promptAssembler,
    getRuntimeBinding: () => runtimeBinding,
    updateSelectedContextWindow: (nextWindow: number) => {
      selectedContextWindow = nextWindow;
      selectionRevision += 1;
    },
  };
}

describe('contextHandlers.getContextUsage 请求窗口保留边界', () => {
  it('mcp_context.refresh 清空 lastCacheSafeSnapshot 后仍按上次实际请求窗口计算用量与阈值', async () => {
    const { config, runner, session, promptAssembler, getRuntimeBinding } =
      createFixture({
        selectedContextWindow: 200_000,
        requestContextWindow: 1_000_000,
        inputTokens: 84_448,
      });

    // 模拟每 5 分钟一次的 mcp_context.refresh → refreshTools + refreshSystemPrompt。
    await getRuntimeBinding()?.refreshRuntimeContext({
      refreshTools: true,
      refreshSystemPrompt: true,
    });

    expect(promptAssembler.clearCache).toHaveBeenCalledOnce();
    expect(config.getCacheSafeQuerySnapshot?.()).toBeNull();
    expect(runner.getLastContextUsageRequestWindow()).toMatchObject({
      model: 'dfmodel',
      contextWindow: 1_000_000,
    });

    const usage = (await getContextUsage(
      session,
      {} as ThreadCallContext,
    )) as {
      contextWindow: { usedPercentage: number };
      autoCompact: { thresholdPercentage: number };
      categories: Array<{ type: string; percentage: number }>;
    };

    // 84,448 / 1,000,000 = 8.4%，不能退回 200k 算出 42.2%。
    expect(usage.contextWindow.usedPercentage).toBe(8.4);
    // (1,000,000 - 20,000) * 0.95 / 1,000,000 = 93.1%，不能退回 200k 算出 85.5%。
    expect(usage.autoCompact.thresholdPercentage).toBe(93.1);
    const usedCategorySum = usage.categories
      .filter((c) => c.type !== 'free_space' && c.type !== 'auto_compact')
      .reduce((sum, c) => sum + c.percentage, 0);
    expect(usedCategorySum).toBeLessThan(12);
  });

  it('resetModelRouting 清空保留的请求窗口，后续按当前模型配置窗口重新计算', async () => {
    const { runner, session, getRuntimeBinding } = createFixture({
      selectedContextWindow: 200_000,
      requestContextWindow: 1_000_000,
      inputTokens: 84_448,
    });

    await getRuntimeBinding()?.refreshRuntimeContext({
      resetModelRouting: true,
    });

    expect(runner.getLastContextUsageRequestWindow()).toBeNull();
    const usage = (await getContextUsage(
      session,
      {} as ThreadCallContext,
    )) as {
      contextWindow: { usedPercentage: number };
      autoCompact: { thresholdPercentage: number };
    };
    expect(usage.contextWindow.usedPercentage).toBe(42.2);
    expect(usage.autoCompact.thresholdPercentage).toBe(83.5);
  });

  it('resume 其他会话时清空保留的请求窗口，不串用旧会话窗口', async () => {
    const { runner } = createFixture();
    expect(runner.getLastContextUsageRequestWindow()).not.toBeNull();

    await runner.resume([], 'resumed-other-session');

    expect(runner.getLastContextUsageRequestWindow()).toBeNull();
  });

  it('用户调整窗口偏好（如 400k -> 600k）使 selectionRevision 变化后，按新窗口重新计算', async () => {
    const { session, getRuntimeBinding, updateSelectedContextWindow } =
      createFixture({
        selectedContextWindow: 400_000,
        requestContextWindow: 400_000,
        inputTokens: 120_000,
      });

    await getRuntimeBinding()?.refreshRuntimeContext({
      refreshTools: true,
      refreshSystemPrompt: true,
    });
    updateSelectedContextWindow(600_000);

    const usage = (await getContextUsage(
      session,
      {} as ThreadCallContext,
    )) as {
      contextWindow: { usedPercentage: number };
    };
    // 120,000 / 600,000 = 20%，而非旧的 120,000 / 400,000 = 30%。
    expect(usage.contextWindow.usedPercentage).toBe(20);
  });
});
