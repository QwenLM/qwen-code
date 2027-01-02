/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { SystemPrompt } from '../prompts/types.js';
import type { Message } from '../protocol/transcript/message.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { getSkillListingConfig } from '../attachments/generators/skill-generators.js';
import {
  getAutoCompactThresholdForContextWindow,
  getRawContextWindowSize,
  getSummaryReserveTokens,
} from '../compression-v2/thresholds.js';
import {
  buildStartupMemoryPrefix,
  createStartupMemoryContext,
} from '../prompts/context-injection.js';
import { SessionStateStore } from '../services/session-state-store.js';
import { loadLatestSessionUsage } from '../services/session-state-usage.js';
import { buildModelProjectionOptions } from '../utils/modelProjectionOptions.js';
import {
  countRequestTokens,
  type RequestTokenCount,
  type RequestTokenInput,
} from '../utils/request-token-count.js';
import { runLogger } from '../utils/runLogger.js';
import { estimateContextBreakdown } from './breakdown.js';
import { heuristicTokenCounter } from './counter.js';
import {
  allocateTokensHybrid,
  buildContextUsageReport,
  buildContextUsageSummary,
  type TokenAllocationStrategy,
} from './report.js';
import { captureContextInspectionInput } from './snapshot.js';
import type {
  ContextInspectionInput,
  ContextUsageReport,
  ContextUsageSummary,
  ContextWindowBudget,
  TokenCounter,
} from './types.js';

export type RequestTokenCounter = (
  input: RequestTokenInput,
  signal?: AbortSignal,
) => RequestTokenCount | Promise<RequestTokenCount>;

export interface ContextUsageServiceDeps {
  readonly counter?: TokenCounter;
  readonly countRequestTotal?: RequestTokenCounter;
  readonly allocateTokens?: TokenAllocationStrategy;
}

export interface CollectContextUsageParams {
  readonly config: Config;
  readonly getMessages: () => readonly Message[];
  readonly getToolRegistry?: () => ToolRegistry;
  readonly ensureSystemPrompt?: () => Promise<SystemPrompt | undefined>;
  readonly signal?: AbortSignal;
}

export class ContextUsageService {
  private readonly counter: TokenCounter;
  private readonly countRequestTotal: RequestTokenCounter;
  private readonly allocateTokens: TokenAllocationStrategy;

  constructor(deps: ContextUsageServiceDeps = {}) {
    this.counter = deps.counter ?? heuristicTokenCounter;
    this.countRequestTotal = deps.countRequestTotal ?? countRequestTokens;
    this.allocateTokens = deps.allocateTokens ?? allocateTokensHybrid;
  }

  async collect(params: CollectContextUsageParams): Promise<ContextUsageReport> {
    const { budget, input } = await this.capture(params, true);
    const raw = estimateContextBreakdown(input!, this.counter);
    return buildContextUsageReport(budget, raw, this.allocateTokens);
  }

  async collectSummary(
    params: CollectContextUsageParams,
  ): Promise<ContextUsageSummary> {
    const { budget } = await this.capture(params, false);
    return buildContextUsageSummary(budget);
  }

  private async capture(params: CollectContextUsageParams, full: boolean) {
    const { config } = params;
    const manager = config.getModelProviderManager();
    const [listedModel, latestUsage, preparedPrompt] = await Promise.all([
      manager.getMainModel(),
      loadLatestSessionUsage(
        new SessionStateStore({
          projectRoot: config.getSessionArtifactProjectRoot(),
          sessionId: config.getSessionId(),
        }),
      ),
      params.ensureSystemPrompt?.(),
    ]);
    const model = listedModel.key;
    const preSnapshot = config.getCacheSafeQuerySnapshot?.() ?? null;
    const preWindow = resolveEffectiveWindow(
      config,
      manager,
      listedModel,
      model,
      preSnapshot,
    );
    const registry = params.getToolRegistry?.() ?? config.getToolRegistry();
    const [skillConfig, resolvedToolSchemas] = await Promise.all([
      full
        ? getSkillListingConfig(config, {
            model,
            modelEntry: listedModel,
            contextWindowTokens: preWindow.effectiveWindow,
          })
        : Promise.resolve(undefined),
      registry.getSchema(model),
    ]);

    // Capture all mutable session inputs in one synchronous tick before invoking
    // countRequestTotal, so an async tokenizer API counts the exact same snapshot.
    const messages = structuredClone(params.getMessages());
    const snapshot = config.getCacheSafeQuerySnapshot?.() ?? null;
    const {
      modelResolution,
      revision,
      selectedWindow,
      useRequestWindow,
      effectiveWindow,
    } = resolveEffectiveWindow(config, manager, listedModel, model, snapshot);
    const systemPrompt = structuredClone(
      preparedPrompt ?? config.getSystemPrompt?.() ?? [],
    );
    const toolSchemas = structuredClone(resolvedToolSchemas);
    const prefix = buildStartupMemoryPrefix(createStartupMemoryContext(config));
    const workingDirectory = config.getWorkingDir?.() ?? config.getTargetDir?.();
    const projectionOptions = buildModelProjectionOptions(
      config,
      model,
      modelResolution,
    );
    const sizeTokens = getRawContextWindowSize(listedModel, effectiveWindow);

    const input: ContextInspectionInput | undefined = full
      ? captureContextInspectionInput({
          config,
          model,
          registry,
          systemPrompt,
          toolSchemas,
          projectionOptions,
          skillConfig,
          prefixMessages: prefix,
          workingDirectory,
          conversationMessages: messages,
        })
      : undefined;

    // Authoritative total T: reuses anchored server usage when unchanged, else estimates locally.
    const tokenUsage = await this.countRequestTotal(
      {
        model,
        messages: [...prefix, ...messages],
        systemPrompt,
        tools: toolSchemas,
        projectionOptions,
        workingDirectory,
        latestUsage,
        counter: this.counter,
      },
      params.signal,
    );
    const lastAssistant = messages.findLast((m) => m.type === 'assistant');
    const lastUsage =
      lastAssistant?.type === 'assistant' ? lastAssistant.message.usage : undefined;
    const budget: ContextWindowBudget = {
      model,
      sizeTokens,
      usedTokens: tokenUsage.tokens,
      autoCompactThresholdTokens: getAutoCompactThresholdForContextWindow(
        Math.max(0, sizeTokens - getSummaryReserveTokens(listedModel)),
      ),
    };

    runLogger.debug('[context-usage] capture', {
      full,
      model,
      source: tokenUsage.source,
      usedTokens: tokenUsage.tokens,
      sizeTokens,
      hasAnchor:
        lastAssistant?.type === 'assistant' && !!lastAssistant.requestTokenAnchor,
      hasLastUsage: lastUsage?.input_tokens !== undefined,
      hasLatestUsage: !!latestUsage,
      useRequestWindow,
      selectedWindow,
      snapshotWindow: snapshot?.contextWindowSelection?.contextWindow,
      revision,
      snapshotRevision: snapshot?.contextWindowSelection?.revision,
    });

    return { budget, input };
  }
}

function resolveEffectiveWindow(
  config: Config,
  manager: ReturnType<Config['getModelProviderManager']>,
  listedModel: Awaited<ReturnType<ReturnType<Config['getModelProviderManager']>['getMainModel']>>,
  model: string,
  snapshot: ReturnType<NonNullable<Config['getCacheSafeQuerySnapshot']>>,
) {
  const modelResolution =
    snapshot?.model === model ? snapshot.modelResolution : undefined;
  const revision = manager.getContextUsageSelectionRevision();
  const selectedWindow = config.getEffectiveContextWindow(listedModel, model);
  const requestWindow = snapshot?.contextWindowSelection;
  const useRequestWindow =
    modelResolution?.model.source === listedModel.source &&
    requestWindow?.revision === revision &&
    requestWindow.contextWindow === selectedWindow;
  return {
    modelResolution,
    revision,
    selectedWindow,
    useRequestWindow,
    effectiveWindow: useRequestWindow
      ? (snapshot?.contextWindow ?? selectedWindow)
      : selectedWindow,
  };
}
