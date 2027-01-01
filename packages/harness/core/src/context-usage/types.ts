/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SkillSource } from '@qwen-code/resource';
import type { AgentSource } from '../agents/types.js';
import type { SystemPrompt } from '../prompts/types.js';
import type { Message } from '../protocol/transcript/message.js';
import type {
  ModelStreamMessage,
  ModelStreamTool,
} from '../provider/modelStreamRequest.js';
import type { NormalizeMessagesForAPIOptions } from '../protocol/provider/request-converter.js';

/** Synchronous raw weights; implementations return finite, nonnegative numbers. */
export interface TokenCounter {
  countText(text: string): number;
  countSystemPrompt(blocks: SystemPrompt): number;
  countToolSchema(schema: ModelStreamTool): number;
  countProjectedMessages(messages: readonly ModelStreamMessage[]): number;
}

export type ContextCategoryKind = 'used' | 'free' | 'buffer' | 'deferred';

export type ContextCategoryId =
  | 'system_prompt'
  | 'system_tools'
  | 'mcp_tools'
  | 'mcp_instructions'
  | 'skills'
  | 'memory_files'
  | 'custom_agents'
  | 'messages'
  | 'auto_compact'
  | 'free_space'
  | 'mcp_tools_deferred'
  | 'system_tools_deferred'
  | (string & {});

export type SkillUsageSource = SkillSource;
export type CustomAgentUsageSource = Exclude<AgentSource, 'built-in'>;

export interface ContextUsageItemBase {
  readonly label: string;
  readonly tokens: number;
  readonly percentage: number;
  readonly referenceTokens?: number;
}

export interface SystemToolUsageItem extends ContextUsageItemBase {
  readonly name: string;
}

export interface DeferredSystemToolUsageItem extends SystemToolUsageItem {
  readonly tokens: 0;
  readonly percentage: 0;
  readonly referenceTokens: number;
}

export interface McpToolUsageItem extends SystemToolUsageItem {
  readonly serverKey: string;
  readonly serverName: string;
}

export interface DeferredMcpToolUsageItem extends McpToolUsageItem {
  readonly tokens: 0;
  readonly percentage: 0;
  readonly referenceTokens: number;
  readonly isMcpGetCalled: boolean;
}

export interface McpInstructionUsageItem extends ContextUsageItemBase {
  readonly serverKey: string;
  readonly serverName: string;
}

export interface SkillUsageItem extends ContextUsageItemBase {
  readonly name: string;
  readonly role: 'catalog' | 'loaded';
  readonly source?: SkillUsageSource;
}

export type MemoryFileType = 'instruction' | 'auto_memory' | 'sdk_memory';

export type MemoryFileScope = 'user' | 'project' | 'local' | 'plugin' | 'sdk';

export interface MemoryFileUsageItem extends ContextUsageItemBase {
  readonly path?: string;
  readonly fileType: MemoryFileType;
  readonly scope: MemoryFileScope;
}

export interface CustomAgentUsageItem extends ContextUsageItemBase {
  readonly agentType: string;
  readonly source: CustomAgentUsageSource;
}

export interface ContextUsageCategory<
  TItem extends ContextUsageItemBase = ContextUsageItemBase,
> {
  readonly id: ContextCategoryId;
  readonly kind: ContextCategoryKind;
  readonly displayName: string;
  readonly tokens: number;
  readonly percentage: number;
  readonly items?: readonly TItem[];
  readonly referenceTokens?: number;
}

export interface ContextUsageWindowSummary {
  readonly sizeTokens: number;
  readonly usedTokens: number;
  readonly usedPercentage: number;
  readonly remainingTokens: number;
  readonly remainingPercentage: number;
  readonly freeTokens: number;
  readonly freePercentage: number;
}

export interface ContextAutoCompactSummary {
  readonly thresholdTokens: number;
  readonly thresholdPercentage: number;
  readonly bufferTokens: number;
  readonly bufferPercentage: number;
}

export interface ContextUsageSummary {
  readonly model: string;
  readonly window: ContextUsageWindowSummary;
  readonly autoCompact: ContextAutoCompactSummary;
}

export interface ContextUsageReport extends ContextUsageSummary {
  readonly categories: readonly ContextUsageCategory[];
}

export interface ContextMemoryEntry {
  readonly label: string;
  readonly path?: string;
  readonly fileType: MemoryFileType;
  readonly scope: MemoryFileUsageItem['scope'];
  readonly renderedText: string;
}

export interface ContextInspectionInput {
  readonly systemPrompt: SystemPrompt;
  readonly toolSchemas: readonly ModelStreamTool[];
  readonly projectionOptions: NormalizeMessagesForAPIOptions;
  readonly mcpServerNames: ReadonlyMap<string, string>;
  readonly connectedMcpInstructions: ReadonlyArray<{
    serverKey: string;
    serverName: string;
    renderedText: string;
  }>;
  readonly deferredSystemTools: ReadonlyArray<{
    name: string;
    definition: ModelStreamTool;
  }>;
  readonly deferredMcpTools: ReadonlyArray<{
    name: string;
    serverKey: string;
    serverName: string;
    definition: ModelStreamTool;
  }>;
  readonly skillCatalog: ReadonlyArray<{
    name: string;
    source?: SkillUsageSource;
    renderedLine: string;
  }>;
  readonly skillSources?: ReadonlyMap<string, SkillUsageSource>;
  readonly customAgents: ReadonlyArray<{
    agentType: string;
    source: string;
    renderedLine: string;
  }>;
  readonly prefixMemoryFiles: readonly ContextMemoryEntry[];
  readonly prefixMessages?: readonly Message[];
  readonly workingDirectory?: string;
  readonly conversationMessages: readonly Message[];
}

export interface ContextWindowBudget {
  readonly model: string;
  readonly sizeTokens: number;
  readonly usedTokens: number;
  readonly autoCompactThresholdTokens: number;
}

export type RawUsageItem<T extends ContextUsageItemBase> = Omit<
  T,
  'tokens' | 'percentage' | 'referenceTokens'
> & { readonly rawTokens: number };

export interface RawContextBuckets {
  readonly systemPromptTokens: number;
  readonly systemTools: ReadonlyArray<RawUsageItem<SystemToolUsageItem>>;
  readonly mcpTools: ReadonlyArray<RawUsageItem<McpToolUsageItem>>;
  readonly mcpInstructions: ReadonlyArray<RawUsageItem<McpInstructionUsageItem>>;
  readonly skills: ReadonlyArray<RawUsageItem<SkillUsageItem>>;
  readonly memoryFiles: ReadonlyArray<RawUsageItem<MemoryFileUsageItem>>;
  readonly customAgents: ReadonlyArray<RawUsageItem<CustomAgentUsageItem>>;
  readonly deferredSystemTools: ReadonlyArray<RawUsageItem<DeferredSystemToolUsageItem>>;
  readonly deferredMcpTools: ReadonlyArray<RawUsageItem<DeferredMcpToolUsageItem>>;
  readonly rawMessagesTokens: number;
}
