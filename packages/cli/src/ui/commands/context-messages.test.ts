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
  wrapSystemReminder,
} from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { autoMemoryRecallPart } from '@qwen-code/qwen-code-core/memory/request-context.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { collectContextData } from './contextCommand.js';
import { readContextUsageMessages } from './context-messages.js';
import { readContextUsageItem } from './context-inspector.js';

function fixture(history: Content[]) {
  const chat = {
    getLastPromptTokenCount: () => 0,
    getLastCachedContentTokenCount: () => 0,
    getHistoryShallow: () => history,
  };
  const tools = [
    {
      name: ToolNames.SKILL,
      getLoadedSkillContentNames: () =>
        new Map([['skill-body-private', 'demo']]),
    },
  ];
  return {
    getModel: () => 'model',
    getContentGeneratorConfig: () => ({}),
    getSystemPrompt: () => 'base',
    getUserMemory: () => '',
    getWorkingDir: () => '/work',
    storage: { getProjectRoot: () => '/work' },
    getLlmClient: () => ({ isInitialized: () => true, getChat: () => chat }),
    getToolRegistry: () => ({
      getAllTools: () => tools,
      getFunctionDeclarations: () => [{ name: ToolNames.SKILL }],
    }),
    getSkillManager: () => undefined,
    getAutoCompactThreshold: () => undefined,
    getAutoMemoryPrompt: () => '',
  } as unknown as Config;
}

function historyFixture(): Content[] {
  return [
    {
      role: 'user',
      parts: [{ text: wrapSystemReminder("Today's date is 2027-01-01.") }],
    },
    {
      role: 'user',
      parts: [{ text: 'Resume the prior task: summary-private' }],
    },
    {
      role: 'model',
      parts: [{ text: 'Got it. Thanks for the additional context!' }],
    },
    {
      role: 'user',
      parts: [
        { text: '<plan-mode-active>\nplan-private\n</plan-mode-active>' },
      ],
    },
    {
      role: 'user',
      parts: [
        { text: wrapSystemReminder('reminder-private') },
        autoMemoryRecallPart('recall-private'),
        { text: 'actual prompt' },
      ],
    },
    {
      role: 'model',
      parts: [
        {
          functionCall: { id: 'c1', name: 'read_file', args: { path: 'a.ts' } },
          thoughtSignature: 'sig-private',
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'c1',
            name: 'read_file',
            response: { output: 'file output' },
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        { inlineData: { mimeType: 'image/png', data: 'BASE64SECRET' } },
        {
          fileData: { mimeType: 'application/pdf', fileUri: 'file:///doc.pdf' },
        },
        { text: 'look' },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          text: '<task-notification>\n<task-id>t1</task-id>\n</task-notification>',
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'capture',
            response: { output: 'caption' },
            parts: [
              { inlineData: { mimeType: 'image/jpeg', data: 'NESTEDSECRET' } },
            ],
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          text: buildAddedSkillsReminder([
            { name: 'cmd', description: 'a & b' },
          ])!,
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: ToolNames.SKILL,
            response: { output: 'skill-body-private' },
          },
        },
      ],
    },
    {
      role: 'model',
      parts: [
        { text: 'model-private' },
        {
          thought: true,
          text: 'thinking-private',
          thoughtSignature: 'sig-private',
        },
      ],
    },
  ];
}

it('classifies the effective window and aligns billed tokens with collective usage', async () => {
  const config = fixture(historyFixture());
  const status = await readContextUsageMessages(config, {});
  expect(status.totalEntries).toBe(12);
  expect(status.compressedPrefixCount).toBe(3);
  expect(status.entries.slice(0, 3).map((entry) => entry.kind)).toEqual([
    'compressed_summary',
    'compressed_summary',
    'post_compact_attachment',
  ]);
  expect(
    status.entries.slice(0, 3).every((entry) => entry.isCompressedPrefix),
  ).toBe(true);
  expect(status.entries[3]).toMatchObject({
    kind: 'user',
    previewText: 'actual prompt',
  });
  expect(status.entries[3].parts.map((part) => part.kind)).toEqual([
    'system_reminder',
    'memory_recall',
    'text',
  ]);
  expect(status.entries[4].kind).toBe('tool_call');
  expect(status.entries[5].kind).toBe('tool_response');
  expect(status.entries[7]).toMatchObject({ kind: 'task_notification' });
  expect(status.entries[8]).toMatchObject({
    kind: 'tool_response',
    hasMedia: true,
  });
  expect(status.entries[9]).toMatchObject({ kind: 'system_reminder' });
  expect(status.entries[10]).toMatchObject({ kind: 'tool_response' });
  expect(status.entries[11].kind).toBe('model');
  expect(status.entries[11].parts.map((part) => part.kind)).toEqual([
    'text',
    'thought',
  ]);

  const billedSum = status.entries.reduce(
    (sum, entry) => sum + entry.messagesBilledTokens,
    0,
  );
  const data = await collectContextData(config, true);
  expect(billedSum).toBe(data.breakdown.messages);
  expect(status.entries[9].parts[0].billedCategory).toBe('skills');
  expect(status.entries[9].messagesBilledTokens).toBe(0);
  expect(status.entries[10].parts[0].billedCategory).toBe('skills');
  expect(status.entries[10].messagesBilledTokens).toBe(0);
  expect(JSON.stringify(status)).not.toContain('BASE64SECRET');
  expect(JSON.stringify(status)).not.toContain('NESTEDSECRET');
  expect(JSON.stringify(status)).not.toContain('sig-private');
});

it('distinguishes quoted tags and mixed prompts from delivered notifications', async () => {
  const notification = { text: '<task-notification>done</task-notification>' };
  const config = fixture([
    { role: 'user', parts: [{ text: 'What is <task-notification>?' }] },
    {
      role: 'model',
      parts: [
        { text: 'Look up <task-notification>' },
        { functionCall: { name: 'read_file', args: {} } },
      ],
    },
    { role: 'user', parts: [notification, { text: 'Continue' }] },
    {
      role: 'user',
      parts: [{ text: wrapSystemReminder('Plan mode') }, notification],
    },
    { role: 'model', parts: [notification] },
  ]);
  const { entries } = await readContextUsageMessages(config);
  expect(entries.map((entry) => entry.kind)).toEqual([
    'user',
    'tool_call',
    'user',
    'task_notification',
    'model',
  ]);
  expect(entries[2].parts[0].kind).toBe('task_notification');
  expect(entries[2].previewText).toBe('Continue');
  const reminders = await readContextUsageMessages(config, {
    filter: 'reminder',
  });
  expect(reminders.entries.map((entry) => entry.index)).toEqual([2, 3]);
});

it('filters, sorts and paginates the message index', async () => {
  const config = fixture(historyFixture());
  const compressed = await readContextUsageMessages(config, {
    filter: 'compressed',
  });
  expect(compressed.filteredEntries).toBe(3);
  expect(compressed.entries.map((entry) => entry.index)).toEqual([0, 1, 2]);

  const tools = await readContextUsageMessages(config, { filter: 'tool' });
  expect(tools.entries.map((entry) => entry.index)).toEqual([4, 5, 8, 10]);

  const reminders = await readContextUsageMessages(config, {
    filter: 'reminder',
  });
  expect(reminders.entries.map((entry) => entry.index)).toEqual(
    expect.arrayContaining([3, 7, 9]),
  );

  const sorted = await readContextUsageMessages(config, {
    sort: 'tokens_desc',
    limit: 100,
  });
  for (let i = 1; i < sorted.entries.length; i++) {
    const [previous, current] = [sorted.entries[i - 1], sorted.entries[i]];
    expect(
      previous.estimatedTokens > current.estimatedTokens ||
        (previous.estimatedTokens === current.estimatedTokens &&
          previous.index < current.index),
    ).toBe(true);
  }

  const page = await readContextUsageMessages(config, { offset: 4, limit: 3 });
  expect(page).toMatchObject({
    offset: 4,
    limit: 3,
    filteredEntries: 12,
    hasMore: true,
  });
  expect(page.entries.map((entry) => entry.index)).toEqual([4, 5, 6]);
  const last = await readContextUsageMessages(config, {
    offset: 10,
    limit: 5,
  });
  expect(last.entries.map((entry) => entry.index)).toEqual([10, 11]);
  expect(last.hasMore).toBe(false);
});

it('reads message items and single parts without leaking media payloads or signatures', async () => {
  const config = fixture(historyFixture());
  const read = (itemKey: string, part?: string) =>
    readContextUsageItem(config, {
      category: 'messages',
      itemKey,
      ...(part !== undefined ? { part } : {}),
    });

  const promptEntry = await read('3');
  expect(promptEntry).toMatchObject({
    category: 'messages',
    itemKey: '3',
    format: 'markdown',
  });
  expect(promptEntry?.content).toContain('reminder-private');
  expect(promptEntry?.content).toContain('recall-private');
  expect(promptEntry?.content).toContain('actual prompt');

  const singlePart = await read('3', '2');
  expect(singlePart).toMatchObject({
    category: 'messages',
    itemKey: '3',
    part: '2',
    format: 'text',
    content: 'actual prompt',
  });

  const toolPart = await read('4', '0');
  expect(toolPart?.format).toBe('json');
  expect(toolPart?.content).toContain('read_file');
  expect(toolPart?.content).not.toContain('sig-private');

  const mediaEntry = await read('6');
  expect(mediaEntry?.content).toContain('[media: image/png');
  expect(mediaEntry?.content).toContain('[media: application/pdf');
  expect(mediaEntry?.content).not.toContain('BASE64SECRET');

  const nestedMedia = await read('8', '0');
  expect(nestedMedia?.format).toBe('json');
  expect(nestedMedia?.content).toContain('[media: image/jpeg');
  expect(nestedMedia?.content).toContain('caption');
  expect(nestedMedia?.content).not.toContain('NESTEDSECRET');

  const thoughtEntry = await read('11');
  expect(thoughtEntry?.content).toContain('(signature omitted)');
  expect(thoughtEntry?.content).not.toContain('sig-private');

  const skillEntry = await read('10');
  expect(skillEntry?.note).toContain('Skills');

  const revision = (await readContextUsageMessages(config, {}))
    .snapshotRevision;
  expect(
    await readContextUsageItem(config, {
      category: 'messages',
      itemKey: '3',
      snapshotRevision: revision,
    }),
  ).toMatchObject({ itemKey: '3' });
  expect(
    await readContextUsageItem(config, {
      category: 'messages',
      itemKey: '3',
      snapshotRevision: 'v0:stale',
    }),
  ).toBeUndefined();

  expect(await read('999')).toBeUndefined();
  expect(await read('3', '9')).toBeUndefined();
});
