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
import { buildAutoMemoryIndexContext } from '@qwen-code/qwen-code-core/memory/prompt.js';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  appendAutoMemorySnapshot,
  getAutoMemorySnapshot,
  isMemoryCatalogUpdate,
} from '@qwen-code/qwen-code-core/memory/request-context.js';
import { buildOmniMediaGuidanceSection } from '@qwen-code/qwen-code-core/omni/media-guidance.js';
import { estimateContextTextTokens } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';
import { DiscoveredMCPTool } from '@qwen-code/qwen-code-core/tools/mcp-tool.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { setLanguageAsync } from '../../i18n/index.js';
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
  const contentBytes = new TextEncoder().encode(item?.content ?? '').length;
  expect(item).toMatchObject({
    category: 'systemPrompt',
    itemKey: 'base',
    format: 'markdown',
    byteLength: contentBytes,
    totalBytes: contentBytes,
    truncated: false,
  });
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

it('localizes startup labels and preview headings for non-English UI', async () => {
  await setLanguageAsync('zh');
  try {
    const config = fixture([
      {
        role: 'user',
        parts: [
          {
            text: wrapSystemReminder(
              'The text below was supplied by the MCP server.',
            ),
          },
          {
            text: 'active-private',
            partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true },
          },
        ],
      },
    ]);
    const data = await collectContextData(config, true);
    expect(data.startupContextItems?.[0]?.label).toBe('MCP 服务器指令');
    const systemPrompt = await readContextUsageItem(config, {
      category: 'systemPrompt',
    });
    expect(systemPrompt?.title).toBe('系统提示');
    expect(systemPrompt?.content).toContain('## 基础系统提示词');
    expect(systemPrompt?.note).toBe('指令文件与自动记忆已分别展示和计费。');
    const memory = await readContextUsageItem(config, {
      category: 'memoryFiles',
      itemKey: 'auto-memory',
    });
    expect(memory?.title).toBe('自动记忆');
    expect(memory?.content).toContain('## 自动记忆指令');
    expect(memory?.content).toContain('## 记忆目录快照');
  } finally {
    await setLanguageAsync('en');
  }
});

it('previews and bills the media guidance when media delivery is active', async () => {
  const config = fixture();
  config.isOmniEnabled = () => true;
  config.getOmniUploadConfig = () => ({
    baseUrl: 'https://example.invalid',
    apiKey: 'test',
    model: 'test',
  });
  const mediaGuidance = buildOmniMediaGuidanceSection(config)?.trim();
  expect(mediaGuidance).toBeTruthy();
  const item = await readContextUsageItem(config, { category: 'systemPrompt' });
  expect(item?.content).toContain(mediaGuidance);
  expect(item?.estimatedTokens).toBe(
    estimateContextTextTokens(
      assembleSystemPrompt({
        base: 'base-private',
        mediaGuidance,
        appendPrompt: 'appended-private',
      }) + buildSessionStartContextBlock('hook-private'),
    ),
  );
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
      truncation: 'bytes',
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
    /instructions\n\npolicy-private.*Memory catalog snapshot\n\nearlier-private.*Memory catalog snapshot\n\nactive-private.*Pending catalog snapshot \(next turn\).*pending-private/s,
  );
});

it('classifies a restored environment reminder and keeps duplicate keys distinct', async () => {
  const parts = [
    "This is the Qwen Code. We are setting up the context for our chat.\nToday's date is Monday.",
    'The text below was supplied by the MCP server. First',
    'The text below was supplied by the MCP server. Second',
  ].map((text) => ({ text: wrapSystemReminder(text) }));
  const config = fixture([{ role: 'user', parts }]);
  const data = await collectContextData(config, true);
  expect(data.startupContextItems?.map(({ key }) => key)).toEqual([
    'environment',
    'mcp_instructions:0',
    'mcp_instructions:1',
  ]);
  expect(
    await readContextUsageItem(config, {
      category: 'startupContext',
      itemKey: 'mcp_instructions:1',
    }),
  ).toMatchObject({ content: parts[2].text });
});

it('keeps both parts of the legacy environment and acknowledgement prelude', async () => {
  const config = fixture([
    { role: 'user', parts: [{ text: 'Legacy environment' }] },
    { role: 'model', parts: [{ text: 'Got it. Thanks for the context!' }] },
    { role: 'user', parts: [{ text: 'private user turn' }] },
  ]);
  const data = await collectContextData(config, true);
  expect(data.startupContextItems?.map(({ key }) => key)).toEqual([
    'environment:0',
    'environment:1',
  ]);
});

it('shows a catalog followed by its retained and pending updates in request order', async () => {
  const history: Content[] = [];
  const entries = Array.from(
    { length: 40 },
    (_, i) => `- [Note ${i}](notes/${i}.md) — saved detail`,
  );
  const catalog = (start: number) =>
    buildAutoMemoryIndexContext('/project', entries.slice(start).join('\n'), {
      memoryDir: '/user',
      indexContent: entries[0],
    });
  const base = getAutoMemorySnapshot(history, catalog(0))!;
  appendAutoMemorySnapshot(history, base);
  const update = getAutoMemorySnapshot(history, catalog(1))!;
  expect(isMemoryCatalogUpdate(update)).toBe(true);
  appendAutoMemorySnapshot(history, update);
  const pending = getAutoMemorySnapshot(history, catalog(2))!;
  expect(isMemoryCatalogUpdate(pending)).toBe(true);
  const config = fixture(history);
  config.getAutoMemoryContext = () => catalog(2);
  const item = await readContextUsageItem(config, {
    category: 'memoryFiles',
    itemKey: 'auto-memory',
  });
  expect(item?.content).toContain(
    `Memory catalog snapshot\n\n${base.text}\n\n## Memory catalog update\n\n${update.text}\n\n## Pending catalog update (next turn)\n\n${pending.text}`,
  );
  expect(item?.estimatedTokens).toBe(
    (await collectContextData(config, true)).breakdown.memoryFiles,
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
  const combined = (await read('demo'))?.content;
  expect(combined).toContain(entry);
  expect(combined).toContain('body-two-private');
  expect(combined).not.toContain('not a skill');
  expect((await read('cmd', 'listing'))?.content).toContain('a &amp; b');
  expect(await read('cmd', 'body')).toBeUndefined();
  expect(await read('unknown')).toBeUndefined();
});

it('returns the rendered snapshot system prompt as-is when a prompt snapshot exists', async () => {
  const config = fixture();
  const snapshot = {
    model: 'model',
    systemInstruction: 'snapshot-system-private',
    autoMemory: '',
    userMemory: '',
    contents: [],
    startupPartCount: 0,
    declarations: [],
    mcpNames: new Map<string, string>(),
    workingDir: '/work',
    loadedSkills: new Map<string, string>(),
  };
  const chat = {
    getLastPromptSnapshot: () => snapshot,
    getLastPromptTokenCount: () => 0,
    getLastCachedContentTokenCount: () => 0,
    getHistoryShallow: () => [],
  };
  Object.assign(config, {
    getLlmClient: () => ({ isInitialized: () => true, getChat: () => chat }),
  });
  const item = await readContextUsageItem(config, {
    category: 'systemPrompt',
  });
  expect(item?.title).toBe('System prompt');
  expect(item?.content).toBe('snapshot-system-private');
  expect(item?.content).not.toContain('Base system prompt');
  const data = await collectContextData(config, true);
  expect(data.breakdown.systemPrompt).toBe(
    estimateContextTextTokens('snapshot-system-private'),
  );
});

it('falls back to single-layer base system prompt when optional layers are empty', async () => {
  const config = fixture();
  const chat = {
    getLastPromptTokenCount: () => 0,
    getLastCachedContentTokenCount: () => 0,
    getHistoryShallow: () => [],
    getSessionStartContext: () => '',
  };
  Object.assign(config, {
    getSystemPrompt: () => 'single-base-private',
    getAppendSystemPrompt: () => '',
    getLlmClient: () => ({ isInitialized: () => true, getChat: () => chat }),
  });
  const item = await readContextUsageItem(config, {
    category: 'systemPrompt',
  });
  expect(item?.content).toBe('single-base-private');
  expect(item?.content).not.toContain('Base system prompt');
  const data = await collectContextData(config, true);
  expect(data.breakdown.systemPrompt).toBe(
    estimateContextTextTokens('single-base-private'),
  );
});
