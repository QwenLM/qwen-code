/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { estimateContextTextTokens } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';
import { collectContextData } from './contextCommand.js';
import { contextTokenCounter } from './context-token-counter.js';

const rules = '请始终使用中文回答并提供可复现的示例。\n'.repeat(32);
const userMemory = `--- Context from: QWEN.md ---\n${rules}--- End of Context from: QWEN.md ---`;

function fixture() {
  const snapshot = {
    model: 'qwen4-max',
    workingDir: process.cwd(),
    userMemory,
    systemInstruction: `base\n\n---\n\n${userMemory}\n\n---\n\npolicy`,
    autoMemory: 'policy',
    declarations: [{ name: 'sent' }, { name: 'remote' }],
    mcpNames: new Map([['remote', 'server__lookup']]),
    loadedSkills: new Map([['evicted body', 'old-skill']]),
    contents: [
      {
        role: 'user',
        parts: [
          { text: '<system-reminder>environment</system-reminder>' },
          { text: '你好，欢迎使用千问。' },
        ],
      },
    ],
  };
  const chat = {
    getLastPromptSnapshot: () => snapshot,
    getLastPromptTokenCount: () => 1234,
    isLastPromptTokenCountEstimated: () => false,
    getLastCachedContentTokenCount: () => 500,
    getHistoryShallow: () => [{ role: 'model', parts: [{ text: 'later' }] }],
  };
  const config = {
    getModel: () => 'alias',
    getContentGeneratorConfig: () => ({ contextWindowSize: 32000 }),
    getLlmClient: () => ({ isInitialized: () => true, getChat: () => chat }),
    getToolRegistry: () => ({
      getAllTools: () => [],
      getFunctionDeclarations: () => [{ name: 'not_sent' }],
    }),
    getUserMemory: () => 'updated rules',
    getAutoMemoryPrompt: () => 'updated policy',
    getWorkingDir: () => process.cwd(),
    storage: { getProjectRoot: () => process.cwd() },
    getSkillManager: () => undefined,
    getAutoCompactThreshold: () => undefined,
  } as unknown as Config;
  return { config, snapshot };
}

describe('request-scoped context breakdown', () => {
  it('uses the dispatched Qwen model and prompt even after live inputs change', async () => {
    const { config } = fixture();
    const data = await collectContextData(config, true);
    expect(data.totalTokens).toBe(1234);
    expect(data.breakdown.cachedTokens).toBe(500);
    expect(data.breakdown.messages).toBe(7);
    expect(data.breakdown.startupContext).toBeGreaterThan(0);
    expect(data.breakdown.memoryFiles).toBe(1);
    expect(data.builtinTools.map((tool) => tool.name)).toEqual(['sent']);
    expect(data.mcpTools.map((tool) => tool.name)).toEqual(['server__lookup']);
    expect(data.breakdown.skills).toBe(0);
    // 由独立的 Qwen3 tokenizer.json 编码，包含最后一个换行。
    expect(data.instructionFiles).toMatchObject([{ tokens: 448 }]);
    expect(data.breakdown.instructionFiles).toBe(448);
    const summary = await collectContextData(config, false);
    expect(summary.breakdown).toEqual(data.breakdown);
    expect(summary.instructionFiles).toEqual([]);
  });

  it('counts only complete sent files if discovery changed before dispatch', async () => {
    const { config, snapshot } = fixture();
    snapshot.userMemory +=
      '\n--- Context from: new.md ---\nunsent\n--- End of Context from: new.md ---';
    const data = await collectContextData(config, true);
    expect(data.instructionFiles).toMatchObject([{ tokens: 448 }]);
  });

  it('does not charge configured files or tools missing from the request', async () => {
    const { config, snapshot } = fixture();
    snapshot.systemInstruction = 'custom override';
    snapshot.declarations = [];
    const data = await collectContextData(config, true);
    expect(data.instructionFiles).toEqual([]);
    expect(data.breakdown.memoryFiles).toBe(0);
    expect(data.builtinTools).toEqual([]);
    expect(data.breakdown.builtinTools).toBe(0);
  });

  it('keeps supplementary characters intact in large tool outputs', async () => {
    const count = await contextTokenCounter('qwen3-coder-plus');
    const prefix = '1'.repeat(16_383);
    const output = prefix + '🚀';
    expect(count(output)).toBe(prefix.length + count('🚀'));
    expect(count(output + '9')).toBe(prefix.length + count('🚀') + 1);
  });

  it('preserves the existing counter outside the Qwen family', async () => {
    const count = await contextTokenCounter('other-model');
    expect(count(rules)).toBe(estimateContextTextTokens(rules));
  });
});
