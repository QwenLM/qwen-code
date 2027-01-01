/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContextUsageReport } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import {
  handleSessionContextUsage,
  type SessionContextUsageHost,
} from './session-context-usage.js';

const ID = '11111111-1111-4111-8111-11111111111a';

function sampleReport(): ContextUsageReport {
  return {
    model: 'qwen-test',
    window: {
      sizeTokens: 100_000,
      usedTokens: 25_000,
      usedPercentage: 25,
      remainingTokens: 75_000,
      remainingPercentage: 75,
      freeTokens: 65_000,
      freePercentage: 65,
    },
    autoCompact: {
      thresholdTokens: 90_000,
      thresholdPercentage: 90,
      bufferTokens: 10_000,
      bufferPercentage: 10,
    },
    categories: [
      {
        id: 'system_prompt',
        kind: 'used',
        displayName: 'System prompt',
        tokens: 2_000,
        percentage: 2,
      },
      {
        id: 'system_tools',
        kind: 'used',
        displayName: 'System tools',
        tokens: 3_000,
        percentage: 3,
        items: [
          {
            label: 'Read',
            name: 'Read',
            tokens: 3_000,
            percentage: 3,
          } as never,
        ],
      },
      {
        id: 'mcp_tools',
        kind: 'used',
        displayName: 'MCP tools',
        tokens: 1_500,
        percentage: 1.5,
        items: [
          {
            label: 'mcp__gh__list',
            name: 'mcp__gh__list',
            serverKey: 'gh',
            serverName: 'gh',
            tokens: 1_500,
            percentage: 1.5,
          } as never,
        ],
      },
      {
        id: 'memory_files',
        kind: 'used',
        displayName: 'Memory files',
        tokens: 1_500,
        percentage: 1.5,
        items: [
          {
            label: 'AGENTS.md',
            path: '/work/AGENTS.md',
            fileType: 'instruction',
            scope: 'project',
            tokens: 1_000,
            percentage: 1,
          } as never,
          {
            label: 'MEMORY.md',
            path: '/home/MEMORY.md',
            fileType: 'auto_memory',
            scope: 'user',
            tokens: 500,
            percentage: 0.5,
          } as never,
        ],
      },
      {
        id: 'skills',
        kind: 'used',
        displayName: 'Skills',
        tokens: 2_000,
        percentage: 2,
        items: [
          {
            label: 'review',
            name: 'review',
            role: 'loaded',
            tokens: 2_000,
            percentage: 2,
          } as never,
        ],
      },
      {
        id: 'messages',
        kind: 'used',
        displayName: 'Messages',
        tokens: 15_000,
        percentage: 15,
      },
      {
        id: 'free_space',
        kind: 'free',
        displayName: 'Free space',
        tokens: 65_000,
        percentage: 65,
      },
      {
        id: 'auto_compact',
        kind: 'buffer',
        displayName: 'Autocompact',
        tokens: 10_000,
        percentage: 10,
      },
    ],
  };
}

function setup(overrides: Partial<SessionContextUsageHost> = {}) {
  const host: SessionContextUsageHost = {
    isLive: (id) => id === ID,
    getWorkspaceCwd: () => '/work/sub',
    getWorkspaceRoot: () => '/work',
    getModel: () => 'qwen-test',
    getContextWindowSize: () => 100_000,
    collectReport: vi.fn(async () => sampleReport()),
    getSdkContextUsage: vi.fn(async () => ({})),
    ...overrides,
  };
  return { host };
}

describe('handleSessionContextUsage', () => {
  it('projects ContextUsageReport into ServeSessionContextUsageStatus', async () => {
    const { host } = setup();
    const res = await handleSessionContextUsage(
      { sessionId: ID.toUpperCase(), detail: true },
      host,
    );
    expect(res).toMatchObject({
      v: 1,
      sessionId: ID,
      workspaceCwd: '/work/sub',
      workspaceRoot: '/work',
      usage: {
        modelName: 'qwen-test',
        totalTokens: 25_000,
        contextWindowSize: 100_000,
        breakdown: {
          systemPrompt: 2_000,
          builtinTools: 3_000,
          mcpTools: 1_500,
          instructionFiles: 1_000,
          memoryFiles: 500,
          skills: 2_000,
          messages: 15_000,
          freeSpace: 65_000,
          autocompactBuffer: 10_000,
        },
        builtinTools: [{ name: 'Read', tokens: 3_000 }],
        mcpTools: [{ name: 'mcp__gh__list', tokens: 1_500 }],
        instructionFiles: [
          {
            path: '/work/AGENTS.md',
            absolutePath: '/work/AGENTS.md',
            tokens: 1_000,
          },
        ],
        memoryFiles: [
          {
            path: '/home/MEMORY.md',
            absolutePath: '/home/MEMORY.md',
            tokens: 500,
          },
        ],
        skills: [
          { name: 'review', tokens: 2_000, loaded: true, bodyTokens: 2_000 },
        ],
        isEstimated: false,
        showDetails: true,
      },
    });
    expect(res['formattedText']).toContain('## Context Usage');
    expect(res['formattedText']).toContain('25.0k');
  });

  it('falls back to ThreadManager.getContextUsage when collectReport fails', async () => {
    const { host } = setup({
      collectReport: vi.fn(async () => {
        throw new Error('unavailable');
      }),
      getSdkContextUsage: vi.fn(async () => ({
        model: 'qwen-fallback',
        contextWindow: { usedPercentage: 20 },
        categories: [
          { type: 'system_prompt', percentage: 5 },
          { type: 'mcp_tools', percentage: 2 },
          { type: 'mcp_instructions', percentage: 1 },
          { type: 'memory_files', percentage: 3 },
          { type: 'messages', percentage: 9 },
          { type: 'free_space', percentage: 80 },
        ],
        skills: {
          items: [{ name: 'lint', percentageOfContext: 1 }],
        },
      })),
    });

    const res = await handleSessionContextUsage({ sessionId: ID }, host);
    expect(res['usage']).toMatchObject({
      modelName: 'qwen-fallback',
      totalTokens: 20_000,
      contextWindowSize: 100_000,
      breakdown: {
        systemPrompt: 5_000,
        mcpTools: 3_000,
        memoryFiles: 3_000,
        messages: 9_000,
        freeSpace: 80_000,
      },
      skills: [{ name: 'lint', tokens: 1_000 }],
      isEstimated: true,
    });
  });

  it('rejects missing or unknown sessionId', async () => {
    const { host } = setup();
    await expect(handleSessionContextUsage({}, host)).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      handleSessionContextUsage(
        { sessionId: '22222222-2222-4222-8222-222222222222' },
        host,
      ),
    ).rejects.toMatchObject({ code: -32602 });
  });
});
