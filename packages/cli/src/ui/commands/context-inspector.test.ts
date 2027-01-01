/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  buildAddedSkillsReminder,
  buildSessionStartContextBlock,
  wrapSystemReminder,
} from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { assembleSystemPrompt } from '@qwen-code/qwen-code-core/core/prompts.js';
import { AUTO_MEMORY_SNAPSHOT_METADATA } from '@qwen-code/qwen-code-core/memory/request-context.js';
import { estimateContextTextTokens } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';
import { DiscoveredMCPTool } from '@qwen-code/qwen-code-core/tools/mcp-tool.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { collectContextData } from './contextCommand.js';
import { readContextUsageItem } from './context-inspector.js';

function fixture(history: Content[] = [], memory = '') {
  const chat = {
    getLastPromptTokenCount: () => 0,
    getLastCachedContentTokenCount: () => 0,
    getHistoryShallow: () => history,
    getSessionStartContext: () => 'hook-private',
  };
  const mcp = {
    name: 'mcp_external',
    serverName: 'server',
    serverToolName: 'external',
  };
  Object.setPrototypeOf(mcp, DiscoveredMCPTool.prototype);
  const tools = [
    mcp,
    {
      name: ToolNames.SKILL,
      getLoadedSkillContentNames: () =>
        new Map([
          ['body-private', 'demo'],
          ['body-two-private', 'demo'],
        ]),
    },
  ];
  return {
    getModel: () => 'model',
    getContentGeneratorConfig: () => ({}),
    getSystemPrompt: () => 'base-private',
    getAppendSystemPrompt: () => 'appended-private',
    getUserMemory: () => memory,
    getWorkingDir: () => '/work',
    storage: { getProjectRoot: () => '/work' },
    getLlmClient: () => ({ isInitialized: () => true, getChat: () => chat }),
    getToolRegistry: () => ({
      getAllTools: () => tools,
      getFunctionDeclarations: () =>
        ['builtin', ToolNames.SKILL, mcp.name].map((name) => ({
          name,
          description: `${name}-private`,
        })),
    }),
    getSkillManager: () => undefined,
    getAutoCompactThreshold: () => undefined,
    getAutoMemoryPrompt: () => 'policy-private',
    getAutoMemoryContext: () => 'pending-private',
  } as unknown as Config;
}

it('shares actual non-memory system layers and never serializes bodies in usage', async () => {
  const config = fixture([], 'instruction-private');
  const item = await readContextUsageItem(config, { category: 'systemPrompt' });
  expect(item?.itemKey).toBe('base');
  expect(item?.content).toContain('base-private');
  expect(item?.content).toContain('appended-private');
  expect(item?.content).toContain(
    buildSessionStartContextBlock('hook-private'),
  );
  expect(item?.content).not.toMatch(/instruction-private|policy-private/);
  const data = await collectContextData(config, true);
  expect(data.breakdown.systemPrompt).toBe(
    estimateContextTextTokens(
      assembleSystemPrompt({
        base: 'base-private',
        appendPrompt: 'appended-private',
      }) + buildSessionStartContextBlock('hook-private'),
    ),
  );
  expect(item?.estimatedTokens).toBe(data.breakdown.systemPrompt);
  expect(JSON.stringify(data)).not.toContain('-private');
  expect(data.instructionFiles?.[0].key).toBe('0:memory');
  const summary = await collectContextData(config, false);
  expect(summary).not.toHaveProperty('startupContextItems');
  expect(summary).not.toHaveProperty('skillToolDefinitionTokens');
});

it('selects duplicate parent instructions by key from loaded slices, not a supplied path', async () => {
  const memory = ['first', 'second']
    .map(
      (text) =>
        `--- Context from: ../RULES.md ---\n${text}\n--- End of Context from: ../RULES.md ---`,
    )
    .join('\n');
  const config = fixture([], memory);
  const rows = (await collectContextData(config, true)).instructionFiles!;
  expect(rows[0].key).not.toBe(rows[1].key);
  expect(rows[1].absolutePath).toBeUndefined();
  const category = 'instructionFiles';
  expect(
    (await readContextUsageItem(config, { category, itemKey: rows[1].key }))
      ?.content,
  ).toBe('second\n');
  expect(
    await readContextUsageItem(config, { category, itemKey: '../RULES.md' }),
  ).toBeUndefined();
});

it.each([1, 1024, 999999, undefined])(
  'caps UTF8 without splitting surrogate pairs: %s',
  async (maxBytes) => {
    const length = (maxBytes && maxBytes <= 1024 ? 1024 : 256 * 1024) - 1;
    const prefix = 'a'.repeat(length);
    const item = await readContextUsageItem(fixture([], prefix + '😀中'), {
      category: 'instructionFiles',
      itemKey: '0:memory',
      maxBytes,
    });
    expect(item).toMatchObject({
      content: prefix,
      byteLength: length,
      totalBytes: length + 7,
      truncated: true,
    });
  },
);

it('classifies every startup part, keeping earlier, current and pending catalogs separate', async () => {
  const parts = [
    'The text below was supplied by the MCP server.',
    'Agent roster: available subagent_type values.',
    "Today's date is today.",
    'Git snapshot at conversation start.',
    'The following tools are reachable through tool_search',
    'unknown',
    'unknown2',
  ].map((body) => ({ text: wrapSystemReminder(body + '-private') }));
  const marked = (text: string) => ({
    text,
    partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true },
  });
  const config = fixture([
    { role: 'user', parts: [...parts, marked('earlier-private')] },
    { role: 'user', parts: [marked('active-private')] },
  ]);
  const data = await collectContextData(config, true);
  const items = data.startupContextItems!;
  expect(items.map((row) => row.key)).toEqual([
    'mcp_instructions',
    'agent_roster',
    'environment',
    'git_snapshot',
    'deferred_tools',
    'other:0',
    'other:1',
  ]);
  expect(data.breakdown.startupContext).toBe(
    items.reduce((sum, item) => sum + item.tokens, 0),
  );
  expect(JSON.stringify(data)).not.toContain('-private');
  for (const [i, row] of items.entries())
    expect(
      await readContextUsageItem(config, {
        category: 'startupContext',
        itemKey: row.key,
      }),
    ).toMatchObject({ content: parts[i].text, estimatedTokens: row.tokens });
  const memory = await readContextUsageItem(config, {
    category: 'memoryFiles',
    itemKey: 'auto-memory',
  });
  expect(memory?.estimatedTokens).toBe(data.breakdown.memoryFiles);
  expect(memory?.content).toMatch(
    /instructions\n\npolicy-private.*Active memory catalog snapshot\n\nactive-private.*Earlier retained.*earlier-private.*Pending catalog snapshot \(next turn\).*pending-private/s,
  );
});

it('uses full tool names and returns only declared schemas', async () => {
  const config = fixture();
  const data = await collectContextData(config, true);
  for (const [category, itemKey, name, tokens] of [
    ['builtinTools', 'builtin', 'builtin', data.builtinTools[0].tokens],
    ['mcpTools', 'server__external', 'mcp_external', data.mcpTools[0].tokens],
    [
      'skills',
      '__skill_tool__',
      ToolNames.SKILL,
      data.skillToolDefinitionTokens,
    ],
  ] as const) {
    const item = await readContextUsageItem(config, { category, itemKey });
    expect(item).toMatchObject({
      format: 'json',
      estimatedTokens: tokens,
      content: JSON.stringify(
        { name, description: `${name}-private` },
        null,
        2,
      ),
    });
  }
  expect(
    await readContextUsageItem(config, {
      category: 'mcpTools',
      itemKey: 'external',
    }),
  ).toBeUndefined();
  expect(
    await readContextUsageItem(config, {
      category: 'builtinTools',
      itemKey: ToolNames.SKILL,
    }),
  ).toBeUndefined();
});

it('reads rendered XML, tail commands and all distinct loaded bodies without exposing conversation', async () => {
  const entry = '<skill>\n<name>\ndemo\n</name>\n</skill>';
  const config = fixture([
    {
      role: 'user',
      parts: [
        {
          text: wrapSystemReminder(
            `The following skills are available for use with the Skill tool.\n\n<available_skills>\n${entry}\n</available_skills>`,
          ),
        },
      ],
    },
    {
      role: 'user',
      parts: [
        { text: 'not a skill' },
        {
          text: buildAddedSkillsReminder([
            { name: 'cmd', description: 'a & b' },
          ])!,
        },
      ],
    },
  ]);
  const read = (itemKey: string, part?: string) =>
    readContextUsageItem(config, { category: 'skills', itemKey, part });
  expect((await read('demo', 'listing'))?.content).toBe(entry);
  expect((await read('demo', 'body'))?.content).toBe(
    'body-private\n\nbody-two-private',
  );
  expect((await read('demo'))?.content).toContain(entry);
  expect((await read('demo'))?.content).toContain('body-two-private');
  expect((await read('cmd', 'listing'))?.content).toContain('a &amp; b');
  expect(await read('cmd', 'body')).toBeUndefined();
  expect(await read('unknown')).toBeUndefined();
});
