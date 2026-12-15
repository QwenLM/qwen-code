/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  formatCompositionTokens,
  searchContextComposition,
  splitHighlightSegments,
  type ContextCompositionDataView,
} from './context-composition-view';

function sampleComposition(): ContextCompositionDataView {
  return {
    modelName: 'qwen-test',
    contextWindowSize: 200_000,
    contextWindowKnown: true,
    lastReportedContextTokens: 24_500,
    activeHistoryAvailable: true,
    overallAccuracy: 'actual',
    isCompressed: true,
    redactionStats: {
      internalLayersWithheld: 3,
      hiddenThoughtsOmitted: 1,
      secretsRedactedCount: 2,
    },
    systemPrompt: {
      estimatedTokens: 3_200,
      accuracy: 'estimated',
      layers: [
        {
          id: 'base',
          sourceKind: 'builtin_system',
          cacheTier: 'stable',
          estimatedTokens: 2_800,
          accuracy: 'estimated',
          visibility: 'metadata_only',
        },
        {
          id: 'instruction_files',
          sourceKind: 'instruction_files',
          cacheTier: 'context',
          estimatedTokens: 400,
          accuracy: 'estimated',
          visibility: 'metadata_only',
          meta: {
            fileCount: 2,
            filePaths: ['AGENTS.md', 'QWEN.md'],
          },
        },
      ],
    },
    startupContext: {
      estimatedTokens: 800,
      accuracy: 'estimated',
      skipped: false,
      items: [
        {
          id: 'startup-0',
          sourceKind: 'environment',
          label: 'Environment context',
          estimatedTokens: 500,
          accuracy: 'estimated',
          visibility: 'user_visible',
          content: 'Working directory: /workspace/payments-service',
        },
        {
          id: 'startup-1',
          sourceKind: 'mcp_instructions',
          label: 'MCP server instructions',
          estimatedTokens: 300,
          accuracy: 'estimated',
          visibility: 'metadata_only',
          meta: { serverNames: ['jira-mcp'] },
        },
      ],
    },
    compression: {
      isCompressed: true,
      accuracy: 'compressed',
      summaryEstimatedTokens: 1_100,
      attachmentsEstimatedTokens: 200,
      restoredAttachmentCount: 1,
      hasRetainedTail: true,
      visibility: 'user_visible',
      summaryContent: 'Summary: migrated checkout ledger to atomic writes.',
    },
    turns: {
      estimatedTokens: 1_900,
      accuracy: 'estimated',
      totalTurns: 2,
      truncated: false,
      omittedEarlierTurns: 0,
      items: [
        {
          turnNumber: 1,
          estimatedTokens: 1_100,
          breakdown: {
            userTokens: 100,
            assistantTokens: 400,
            toolCallTokens: 200,
            toolResultTokens: 400,
            mediaTokens: 0,
          },
          accuracy: 'compressed',
          hiddenThoughtPartCount: 1,
          toolCallCount: 1,
          toolNames: ['grep_search'],
          mediaCount: 0,
          hasCompactedContent: true,
          visibility: 'user_visible',
          userPreview: 'Inspect retry backoff in ledger.ts',
          assistantPreview: 'Found exponential backoff cap at 30s.',
        },
        {
          turnNumber: 2,
          estimatedTokens: 800,
          breakdown: {
            userTokens: 150,
            assistantTokens: 650,
            toolCallTokens: 0,
            toolResultTokens: 0,
            mediaTokens: 0,
          },
          accuracy: 'estimated',
          hiddenThoughtPartCount: 0,
          toolCallCount: 0,
          toolNames: [],
          mediaCount: 0,
          hasCompactedContent: false,
          visibility: 'user_visible',
          userPreview: 'Add unit tests for backoff',
          assistantPreview: 'Added unit test coverage.',
        },
      ],
    },
  };
}

describe('context-composition-view helpers', () => {
  it('formats token counts concisely across units', () => {
    expect(formatCompositionTokens(0)).toBe('0');
    expect(formatCompositionTokens(420)).toBe('420');
    expect(formatCompositionTokens(1_250)).toBe('1.3k');
    expect(formatCompositionTokens(999_950)).toBe('1.0m');
    expect(formatCompositionTokens(Number.NaN)).toBe('0');
  });

  it('searches across prompt layers, startup context, compression summary, and turns case-insensitively', () => {
    const data = sampleComposition();

    const empty = searchContextComposition(data, '   ');
    expect(empty.active).toBe(false);
    expect(empty.totalMatches).toBe(0);

    const ledger = searchContextComposition(data, 'LEDGER');
    expect(ledger.active).toBe(true);
    expect(ledger.compressionMatched).toBe(true);
    expect(ledger.matchedTurnNumbers.has(1)).toBe(true);
    expect(ledger.matchedTurnNumbers.has(2)).toBe(false);
    expect(ledger.totalMatches).toBe(2);

    const agents = searchContextComposition(data, 'agents.md');
    expect(agents.matchedPromptLayerIds.has('instruction_files')).toBe(true);

    const startup = searchContextComposition(data, 'payments-service');
    expect(startup.matchedStartupIds.has('startup-0')).toBe(true);

    const mcp = searchContextComposition(data, 'jira-mcp');
    expect(mcp.matchedStartupIds.has('startup-1')).toBe(true);

    const tool = searchContextComposition(data, 'grep_search');
    expect(tool.matchedTurnNumbers.has(1)).toBe(true);

    const missing = searchContextComposition(data, 'Core Mandates');
    expect(missing.active).toBe(true);
    expect(missing.totalMatches).toBe(0);

    const localized = searchContextComposition(data, '内置系统提示词', {
      formatLayerTitle: (layer) =>
        layer.sourceKind === 'builtin_system' ? '内置系统提示词' : layer.id,
      formatStartupTitle: (item) =>
        item.sourceKind === 'environment' ? '环境上下文' : item.label,
    });
    expect(localized.matchedPromptLayerIds.has('base')).toBe(true);
    expect(localized.totalMatches).toBe(1);
  });

  it('splits highlight segments literally without regex interpretation', () => {
    const segs = splitHighlightSegments('Price is $5.00 + $5.00', '$5.00');
    expect(segs).toEqual([
      { text: 'Price is ', match: false },
      { text: '$5.00', match: true },
      { text: ' + ', match: false },
      { text: '$5.00', match: true },
    ]);
  });
});
