/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Content } from '@google/genai';
import { describe, expect, it } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { estimateContextTextTokens } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';
import { collectContextData } from './contextCommand.js';
import { contextTokenCounter } from './context-token-counter.js';

const rules = '请始终使用中文回答并提供可复现的示例。\n'.repeat(32);
const userMemory = `--- Context from: QWEN.md ---\n${rules}--- End of Context from: QWEN.md ---`;

function fixture(...history: Content[]) {
  const snapshot = {
    promptTokenCount: 1234,
    startupPartCount: 1,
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
      ...history,
    ],
  };
  const chat = {
    getLastPromptSnapshot: () => snapshot,
    getLastPromptTokenCount: () => 1381,
    isLastPromptTokenCountEstimated: () => false,
    getLastCachedContentTokenCount: () => 500,
    getHistoryShallow: (): Content[] => [
      { role: 'model', parts: [{ text: 'later' }] },
    ],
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
    getAutoMemoryContext: () => 'pending catalog',
    getWorkingDir: () => path.join(process.cwd(), 'child'),
    storage: { getProjectRoot: () => process.cwd() },
    getSkillManager: () => undefined,
    getAutoCompactThreshold: () => undefined,
  } as unknown as Config;
  return { config, snapshot, chat };
}

describe('request-scoped context breakdown', () => {
  it('uses the dispatched Qwen model and prompt even after live inputs change', async () => {
    const { config } = fixture();
    const data = await collectContextData(config, true);
    expect(data.totalTokens).toBe(1234);
    expect(data.isEstimated).toBe(false);
    const count = await contextTokenCounter('qwen4-max');
    expect(data.breakdown.systemPrompt).toBe(
      count('base\n\n---\n\n\n\n---\n\n'),
    );
    expect(data.breakdown.cachedTokens).toBe(500);
    expect(data.breakdown.messages).toBe(7);
    expect(data.breakdown.startupContext).toBeGreaterThan(0);
    expect(data.breakdown.memoryFiles).toBe(1);
    expect(data.builtinTools.map((tool) => tool.name)).toEqual(['sent']);
    expect(data.mcpTools.map((tool) => tool.name)).toEqual(['server__lookup']);
    expect(data.breakdown.skills).toBe(0);
    // 由独立的 Qwen3 tokenizer.json 编码，包含最后一个换行。
    expect(data.instructionFiles).toMatchObject([
      { absolutePath: path.resolve('QWEN.md'), tokens: 448 },
    ]);
    expect(data.breakdown.instructionFiles).toBe(448);
    const summary = await collectContextData(config, false);
    expect(summary.breakdown).toEqual(data.breakdown);
    expect(summary.instructionFiles).toEqual([]);
  });

  it.each([0, 1])(
    'bills first-turn reminders to messages with %i startup parts',
    async (startupPartCount) => {
      const { config, snapshot } = fixture();
      const startup = '<system-reminder>environment</system-reminder>';
      const plan = '<system-reminder>Plan mode is active</system-reminder>';
      const question = 'How does this work?';
      snapshot.startupPartCount = startupPartCount;
      snapshot.contents[0].parts = [
        ...(startupPartCount ? [{ text: startup }] : []),
        { text: plan },
        { text: question },
      ];

      const { breakdown } = await collectContextData(config, true);
      const count = await contextTokenCounter(snapshot.model);
      expect(breakdown.startupContext).toBe(
        startupPartCount ? count(startup) : 0,
      );
      expect(breakdown.messages).toBe(count(plan) + count(question));
    },
  );

  it('confirms current bodies independently of old billing, compression and restore', async () => {
    const response = (output: string) => ({
      functionResponse: { name: 'skill', response: { output } },
    });
    const { config, chat } = fixture({
      role: 'user',
      parts: [response('evicted body')],
    });
    const body = 'Base directory: /private\nsecret instructions';
    const names = new Set(['ext:review', '/private/path', 'changed']);
    const tracked = new Map([
      [body, 'ext:review'],
      ['private', '/private/path'],
      ['old', 'changed'],
      ['new', 'changed'],
      ['evicted body', 'old-skill'],
    ]);
    const tool = {
      getLoadedSkillNames: () => names,
      getLoadedSkillContentNames: () => tracked,
    };
    const registry = config.getToolRegistry();
    Object.assign(registry, { getTool: () => tool });
    config.getToolRegistry = () => registry;
    const history: Content[] = [
      {
        role: 'user',
        parts: [
          response('query results'),
          response('already loaded'),
          response('private'),
          response('old'),
          response('evicted body'),
        ],
      },
    ];
    chat.getHistoryShallow = () => history;
    const read = async () =>
      (await collectContextData(config, true)).residentSkills;
    expect(await read()).toBeUndefined();
    const loaded = {
      role: 'user',
      parts: [response(`${body}\nwarning`), response(body)],
    };
    history.push(loaded);
    const count = await contextTokenCounter('qwen4-max');
    const expected = [{ name: 'ext:review', bodyTokens: count(body) }];
    expect(await read()).toEqual(expected);
    expect(
      (await collectContextData(config, false)).residentSkills,
    ).toBeUndefined();
    history.pop();
    expect(await read()).toBeUndefined();
    names.clear();
    history.push(loaded);
    expect(await read()).toBeUndefined();
    names.add('ext:review');
    expect(await read()).toEqual(expected);
    for (const name of ['-debug', '.hidden', ':ext', '.', '..']) {
      names.add(name);
      tracked.set(body, name);
      expect(await read()).toEqual(
        name === '.' || name === '..'
          ? undefined
          : [{ name, bodyTokens: count(body) }],
      );
    }
  });

  it('bills a sent skill body once under skills', async () => {
    const { config } = fixture({
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'skill',
            response: { output: 'evicted body' },
          },
        },
      ],
    });
    const data = await collectContextData(config, true);
    const count = await contextTokenCounter('qwen4-max');
    expect(data.breakdown.skills).toBe(count('evicted body'));
    expect(data.skills).toMatchObject([{ name: 'old-skill', loaded: true }]);
    expect(data.breakdown.messages).toBe(7);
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
