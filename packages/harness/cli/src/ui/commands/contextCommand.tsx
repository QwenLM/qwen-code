/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview /context slash command — visualizes the current context
 * window usage as a coloured progress bar with per-category token breakdown.
 * `/context all` expands every category's items into a flat tree.
 */

import {
  countHumanPromptMessages,
  resolveContextUsageV2Enabled,
  systemPromptToText,
  type Config,
  type Message,
} from '@qwen-code/core';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
} from './types.js';
import { ContextWindowPanel } from '../components/ContextWindowPanel.js';
import {
  ContextWindowPanelV2,
  type ContextWindowSessionStats,
} from '../components/ContextWindowPanelV2.js';
import type { SkillDetail } from '../components/ContextWindowPanel.js';
import type { PromptBuildResult } from '@qwen-code/core';
import { collectContextUsage } from '../../services/contextUsage/contextUsageCollector.js';

async function v2Dialog(
  context: CommandContext,
  config: Config,
  expandTree: boolean,
): Promise<SlashCommandActionReturn> {
  const readMessages = context.getMessages ?? (() => context.messages ?? []);
  let capturedMessages: readonly Message[] | undefined;
  const report = await config.getContextUsageService().collect({
    config,
    getMessages: () => {
      capturedMessages = readMessages();
      return capturedMessages;
    },
    ensureSystemPrompt: async () => {
      const built = await context.ensurePromptBuildResult?.({ fresh: true });
      return built?.blocks ?? context.services.agentContext?.getPromptBuildResult?.()?.blocks;
    },
  });
  const messages = capturedMessages ?? readMessages();
  const toolsMetrics = context.session?.stats?.metrics?.tools;
  const filesMetrics = context.session?.stats?.metrics?.files;
  const sessionStats: ContextWindowSessionStats = {
    messageCount: messages.length,
    promptCount: countHumanPromptMessages(messages),
    ...(toolsMetrics
      ? {
          toolCalls: {
            total: toolsMetrics.totalCalls,
            succeeded: toolsMetrics.totalSuccess,
            failed: toolsMetrics.totalFail,
          },
        }
      : {}),
    ...(filesMetrics
      ? {
          linesChanged: {
            added: filesMetrics.totalLinesAdded,
            removed: filesMetrics.totalLinesRemoved,
          },
        }
      : {}),
  };
  return {
    type: 'custom_dialog',
    component: (
      <ContextWindowPanelV2
        report={report}
        expandTree={expandTree}
        sessionStats={sessionStats}
        onClose={() => context.ui.removeComponent()}
      />
    ),
  };
}

async function v1Dialog(
  context: CommandContext,
  config: Config,
): Promise<SlashCommandActionReturn> {
  const messages = context.messages ?? [];
  let promptBuildResult: PromptBuildResult | undefined =
    context.services.agentContext?.getPromptBuildResult?.();
  if (!promptBuildResult) {
    promptBuildResult = await context.ensurePromptBuildResult?.();
  }
  const snapshot = await collectContextUsage({
    config,
    messages,
    requestSnapshot: config.getCacheSafeQuerySnapshot?.(),
    cachedSystemPrompt: promptBuildResult?.blocks,
    // 渲染文本就是 build result 的 text，别再走第二个 accessor。
    cachedRenderedSystemPrompt: promptBuildResult
      ? systemPromptToText(promptBuildResult.blocks)
      : undefined,
    cachedParentToolSchemas:
      context.services.agentContext?.getParentToolSchemas?.(),
    session: {
      metrics: context.session.stats.metrics,
    },
  });

  return {
    type: 'custom_dialog',
    component: (
      <ContextWindowPanel
        model={snapshot.model}
        contextWindowSize={snapshot.rawContextWindowTokens}
        tokenUsage={snapshot.tokenUsage}
        messageCount={messages.length}
        tokenStats={snapshot.tokenStats}
        systemPromptTokens={snapshot.systemPromptTokens}
        toolSchemaTokens={snapshot.toolSchemaTokens}
        skillDetails={snapshot.skillDetails as SkillDetail[]}
        skillFrontmatterTokens={snapshot.skillFrontmatterTokens}
        promptBuild={promptBuildResult}
        sessionStats={{
          ...context.session.stats,
          promptCount: snapshot.session.promptCount,
        }}
        onClose={() => context.ui.removeComponent()}
      />
    ),
  };
}

function missingConfig(): SlashCommandActionReturn {
  return { type: 'message', messageType: 'error', content: 'Config not loaded.' };
}

export const contextCommand: SlashCommand = {
  name: 'context',
  description: 'Visualize current context window usage',
  argumentHint: '[all]',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  isSafeConcurrent: true,
  action: async (context: CommandContext, args: string) => {
    const config = context.services.agentContext?.config;
    if (!config) return missingConfig();
    const expandTree = args.trim().toLowerCase() === 'all';
    return (await resolveContextUsageV2Enabled())
      ? v2Dialog(context, config, expandTree)
      : v1Dialog(context, config);
  },
};