/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ContextUsageCategory,
  ContextUsageItemBase,
  ContextUsageReport,
  ContextUsageSummary,
  ContextWindowBudget,
  RawContextBuckets,
  RawUsageItem,
} from './types.js';

export interface TokenAllocationInput {
  readonly usedTokens: number;
  readonly staticWeights: readonly number[];
  readonly rawMessagesTokens: number;
}

/** Policy for reconciling raw static/message estimates against authoritative total T. */
export type TokenAllocationStrategy = (input: TokenAllocationInput) => {
  leafTokens: number[];
  messageTokens: number;
};

/** Shared by the full report and the service's lightweight summary path. */
export function buildContextUsageSummary(
  budget: ContextWindowBudget,
): ContextUsageSummary {
  return buildSummaryWithBps(budget).summary;
}

/**
 * Reconciles raw token weights against authoritative total T and allocates
 * basis points (10,000 bps = 100.00%) so header, categories, and nested items
 * conserve cleanly across both levels.
 */
export function buildContextUsageReport(
  budget: ContextWindowBudget,
  raw: RawContextBuckets,
  allocateTokens: TokenAllocationStrategy = allocateTokensHybrid,
): ContextUsageReport {
  const { summary, usedBps } = buildSummaryWithBps(budget);
  const groups = [
    { id: 'system_tools' as const, displayName: 'System tools', items: sortItemsStably(raw.systemTools) },
    { id: 'mcp_tools' as const, displayName: 'MCP tools', items: sortItemsStably(raw.mcpTools) },
    { id: 'mcp_instructions' as const, displayName: 'MCP instructions', items: sortItemsStably(raw.mcpInstructions) },
    { id: 'skills' as const, displayName: 'Skills', items: sortItemsStably(raw.skills) },
    { id: 'memory_files' as const, displayName: 'Memory files', items: sortItemsStably(raw.memoryFiles) },
    { id: 'custom_agents' as const, displayName: 'Custom agents', items: sortItemsStably(raw.customAgents) },
  ];

  const { leafTokens, messageTokens } = allocateTokens({
    usedTokens: summary.window.usedTokens,
    staticWeights: [
      raw.systemPromptTokens,
      ...groups.flatMap((group) => group.items.map((item) => item.rawTokens)),
    ],
    rawMessagesTokens: raw.rawMessagesTokens,
  });

  let cursor = 1;
  const usedEntries = [
    { id: 'system_prompt' as const, displayName: 'System prompt', tokens: leafTokens[0] },
    ...groups.map((group) => {
      const items = group.items.map(({ rawTokens: _, ...metadata }) => ({
        ...metadata,
        tokens: leafTokens[cursor++],
      }));
      return {
        id: group.id,
        displayName: group.displayName,
        tokens: items.reduce((sum, item) => sum + item.tokens, 0),
        items,
      };
    }),
    { id: 'messages' as const, displayName: 'Messages', tokens: messageTokens },
  ];

  const categoryBps = distributeLargestRemainder(
    usedBps,
    usedEntries.map((entry) => entry.tokens),
  );
  const categories: ContextUsageCategory[] = usedEntries.map((entry, index) => {
    const percentage = categoryBps[index] / 100;
    if (!('items' in entry)) {
      return { ...entry, kind: 'used', percentage };
    }
    const itemBps = distributeLargestRemainder(
      categoryBps[index],
      entry.items.map((item) => item.tokens),
    );
    return {
      id: entry.id,
      displayName: entry.displayName,
      kind: 'used',
      tokens: entry.tokens,
      percentage,
      items: entry.items.map((item, i) => ({
        ...item,
        percentage: itemBps[i] / 100,
      })),
    };
  });

  // A zero buffer (autocompact disabled or window full) is noise; omit it like V1.
  if (summary.autoCompact.bufferTokens > 0) {
    categories.push({
      id: 'auto_compact',
      displayName: 'Auto-compact buffer',
      kind: 'buffer',
      tokens: summary.autoCompact.bufferTokens,
      percentage: summary.autoCompact.bufferPercentage,
    });
  }
  categories.push({
    id: 'free_space',
    displayName: 'Free space',
    kind: 'free',
    tokens: summary.window.freeTokens,
    percentage: summary.window.freePercentage,
  });

  for (const [id, displayName, rawItems] of [
    ['mcp_tools_deferred', 'Deferred MCP tools', raw.deferredMcpTools],
    ['system_tools_deferred', 'Deferred system tools', raw.deferredSystemTools],
  ] as const) {
    if (rawItems.length === 0) continue;
    const items = sortItemsStably(rawItems).map(({ rawTokens, ...metadata }) => {
      assertWeight(rawTokens);
      return {
        ...metadata,
        tokens: 0 as const,
        percentage: 0 as const,
        referenceTokens: Math.round(rawTokens),
      };
    });
    categories.push({
      id,
      displayName,
      kind: 'deferred',
      tokens: 0,
      percentage: 0,
      referenceTokens: items.reduce((sum, item) => sum + item.referenceTokens, 0),
      items,
    });
  }

  return { ...summary, categories };
}

export const allocateTokensHybrid: TokenAllocationStrategy = ({
  usedTokens,
  staticWeights,
  rawMessagesTokens,
}) => {
  staticWeights.forEach(assertWeight);
  assertWeight(rawMessagesTokens);
  const staticTotal = staticWeights.reduce((sum, weight) => sum + weight, 0);
  if (usedTokens === 0) {
    return { leafTokens: staticWeights.map(() => 0), messageTokens: 0 };
  }
  // Overflow fallback (e.g. live tool/rule growth or estimator overshoot): scale
  // every bucket proportionally to fit T so Messages never goes negative.
  if (staticTotal + rawMessagesTokens > usedTokens) {
    const all = distributeLargestRemainder(usedTokens, [
      ...staticWeights,
      rawMessagesTokens,
    ]);
    return {
      leafTokens: all.slice(0, staticWeights.length),
      messageTokens: all[staticWeights.length],
    };
  }
  // Empty conversation (Turn 0): keep Messages at 0 and spread prefix wrapper overhead
  // across static buckets instead of reporting phantom conversation tokens.
  if (rawMessagesTokens === 0 && staticTotal > 0) {
    return {
      leafTokens: distributeLargestRemainder(usedTokens, staticWeights),
      messageTokens: 0,
    };
  }
  // Default reverse-residual mode: keep forward-estimated static buckets intact and
  // attribute remaining (T - staticBudget) to Messages (wrappers, framing, tokenizer drift).
  const staticBudget = Math.min(usedTokens, Math.round(staticTotal));
  return {
    leafTokens: distributeLargestRemainder(staticBudget, staticWeights),
    messageTokens: usedTokens - staticBudget,
  };
};

function buildSummaryWithBps(budget: ContextWindowBudget): {
  summary: ContextUsageSummary;
  usedBps: number;
} {
  const { sizeTokens, usedTokens, autoCompactThresholdTokens: thresholdTokens } =
    budget;
  assertBudget(sizeTokens);
  assertBudget(usedTokens);
  assertBudget(thresholdTokens);
  if (sizeTokens === 0) throw new Error('Context window must be positive');

  const remainingTokens = Math.max(0, sizeTokens - usedTokens);
  const bufferTokens = Math.min(
    remainingTokens,
    Math.max(0, sizeTokens - thresholdTokens),
  );
  const freeTokens = remainingTokens - bufferTokens;
  const usedBps = Math.round((usedTokens / sizeTokens) * 10000);
  const remainingBps = usedTokens > sizeTokens ? 0 : 10000 - usedBps;
  const [freeBps, bufferBps] = distributeLargestRemainder(remainingBps, [
    freeTokens,
    bufferTokens,
  ]);
  return {
    usedBps,
    summary: {
      model: budget.model,
      window: {
        sizeTokens,
        usedTokens,
        usedPercentage: usedBps / 100,
        remainingTokens,
        remainingPercentage: remainingBps / 100,
        freeTokens,
        freePercentage: freeBps / 100,
      },
      autoCompact: {
        thresholdTokens,
        thresholdPercentage:
          Math.round((thresholdTokens / sizeTokens) * 10000) / 100,
        bufferTokens,
        bufferPercentage: bufferBps / 100,
      },
    },
  };
}

/** Stable ties follow the already canonical category/item order. */
function distributeLargestRemainder(
  target: number,
  weights: readonly number[],
): number[] {
  assertBudget(target);
  weights.forEach(assertWeight);
  const sum = weights.reduce((total, weight) => total + weight, 0);
  if (sum === 0) {
    if (target !== 0) {
      throw new Error('Positive budget requires a positive weight');
    }
    return weights.map(() => 0);
  }
  const quotas = weights.map((weight) => (weight / sum) * target);
  const allocated = quotas.map(Math.floor);
  const ranked = quotas
    .map((quota, index) => ({ index, remainder: quota - allocated[index] }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  const left = target - allocated.reduce((total, value) => total + value, 0);
  for (let i = 0; i < left; i++) allocated[ranked[i].index]++;
  return allocated;
}

/** Metadata, not discovery order or locale, determines remainder tie order. */
function sortItemsStably<T extends RawUsageItem<ContextUsageItemBase>>(
  items: readonly T[],
): T[] {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return items
    .map((item) => ({
      item,
      key: JSON.stringify(
        Object.entries(item)
          .filter(([name]) => name !== 'rawTokens')
          .sort(([a], [b]) => cmp(a, b)),
      ),
    }))
    .sort((a, b) => cmp(a.key, b.key) || a.item.rawTokens - b.item.rawTokens)
    .map(({ item }) => item);
}

function assertWeight(value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error('Context token weights must be finite and nonnegative');
  }
}

function assertBudget(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('Context token budgets must be nonnegative safe integers');
  }
}
