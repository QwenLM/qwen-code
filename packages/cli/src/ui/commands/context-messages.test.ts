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
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  autoMemoryRecallPart,
} from '@qwen-code/qwen-code-core/memory/request-context.js';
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

  const userModel = await readContextUsageMessages(config, {
    filter: 'user_model',
  });
  expect(userModel.entries.map((entry) => entry.index)).toEqual([3, 6, 11]);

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

it('detects same-shape message substitution via content-digest snapshotRevision', async () => {
  const before = fixture([{ role: 'user', parts: [{ text: 'hello' }] }]);
  const after = fixture([{ role: 'user', parts: [{ text: 'world' }] }]);
  const revBefore = (await readContextUsageMessages(before, {}))
    .snapshotRevision;
  const revAfter = (await readContextUsageMessages(after, {})).snapshotRevision;
  expect(revBefore).not.toBe(revAfter);
  expect(
    await readContextUsageItem(after, {
      category: 'messages',
      itemKey: '0',
      snapshotRevision: revBefore,
    }),
  ).toBeUndefined();
  expect(
    await readContextUsageItem(after, {
      category: 'messages',
      itemKey: '0',
      snapshotRevision: revAfter,
    }),
  ).toMatchObject({ content: expect.stringContaining('world') });
});

it('keeps compressed prefix classification aligned when auto-memory snapshots sit before the summary', async () => {
  const config = fixture([
    {
      role: 'user',
      parts: [{ text: wrapSystemReminder("Today's date is 2027-01-01.") }],
    },
    {
      role: 'user',
      parts: [
        {
          text: '<system-reminder>catalog</system-reminder>',
          partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true },
        },
      ],
    },
    {
      role: 'user',
      parts: [{ text: 'Resume the prior task: summary' }],
    },
    {
      role: 'model',
      parts: [{ text: 'Got it. Thanks for the additional context!' }],
    },
    {
      role: 'user',
      parts: [{ text: '<plan-mode-active>\nplan\n</plan-mode-active>' }],
    },
    { role: 'user', parts: [{ text: 'real turn' }] },
  ]);
  const status = await readContextUsageMessages(config, {});
  expect(status.compressedPrefixCount).toBe(3);
  expect(status.entries.map((entry) => entry.kind)).toEqual([
    'compressed_summary',
    'compressed_summary',
    'post_compact_attachment',
    'user',
  ]);
  expect(status.entries[3]?.isCompressedPrefix).toBeUndefined();
});

it('recursively redacts nested media and thought signatures inside functionResponse.response and tolerates null parts', async () => {
  const config = fixture([
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'c-nested',
            name: 'mcp_tool',
            response: {
              result: {
                inlineData: {
                  mimeType: 'image/png',
                  data: 'RESPONSE_BASE64_SECRET',
                },
                fileData: {
                  mimeType: 'application/pdf',
                  fileUri: 'file:///secret.pdf',
                },
                thoughtSignature: 'RESPONSE_SIG_SECRET',
                note: 'visible',
              },
            },
            parts: [null as unknown as never],
          },
        },
      ],
    },
  ]);
  const index = await readContextUsageMessages(config, {});
  expect(index.entries[0]?.hasMedia).toBe(true);
  expect(JSON.stringify(index)).not.toContain('RESPONSE_BASE64_SECRET');
  expect(JSON.stringify(index)).not.toContain('RESPONSE_SIG_SECRET');
  expect(JSON.stringify(index)).not.toContain('file:///secret.pdf');

  const detail = await readContextUsageItem(config, {
    category: 'messages',
    itemKey: '0',
    part: '0',
  });
  expect(detail?.content).toContain('[media: image/png');
  expect(detail?.content).toContain('[media: application/pdf');
  expect(detail?.content).toContain('(signature omitted)');
  expect(detail?.content).toContain('visible');
  expect(detail?.content).toContain('(omitted part)');
  expect(detail?.content).not.toContain('RESPONSE_BASE64_SECRET');
  expect(detail?.content).not.toContain('RESPONSE_SIG_SECRET');
  expect(detail?.content).not.toContain('file:///secret.pdf');
});

it('resists delimiter injection and metadata changes in snapshotRevision', async () => {
  // Equal part counts & token lengths so naive delimiter joining (`;` or `\x1e`)
  // produces identical hash input bytes and collides.
  const semiA = fixture([
    { role: 'user', parts: [{ text: 'a;text;;t;b' }, { text: 'c' }] },
  ]);
  const semiB = fixture([
    { role: 'user', parts: [{ text: 'a' }, { text: 'b;text;;t;c' }] },
  ]);
  expect((await readContextUsageMessages(semiA, {})).snapshotRevision).not.toBe(
    (await readContextUsageMessages(semiB, {})).snapshotRevision,
  );

  const rsA = fixture([
    {
      role: 'user',
      parts: [{ text: 'a\x1etext\x1e\x1et\x1eb' }, { text: 'c' }],
    },
  ]);
  const rsB = fixture([
    {
      role: 'user',
      parts: [{ text: 'a' }, { text: 'b\x1etext\x1e\x1et\x1ec' }],
    },
  ]);
  expect((await readContextUsageMessages(rsA, {})).snapshotRevision).not.toBe(
    (await readContextUsageMessages(rsB, {})).snapshotRevision,
  );

  const plain = fixture([{ role: 'user', parts: [{ text: 'same' }] }]);
  const recalled = fixture([
    { role: 'user', parts: [autoMemoryRecallPart('same')] },
  ]);
  expect((await readContextUsageMessages(plain, {})).snapshotRevision).not.toBe(
    (await readContextUsageMessages(recalled, {})).snapshotRevision,
  );

  const empty = fixture([{ role: 'model', parts: [{}] }]);
  const thought = fixture([{ role: 'model', parts: [{ thought: true }] }]);
  expect((await readContextUsageMessages(empty, {})).snapshotRevision).not.toBe(
    (await readContextUsageMessages(thought, {})).snapshotRevision,
  );
});

it('keeps model responses wrapped in system-reminder tags classified as model', async () => {
  const config = fixture([
    {
      role: 'model',
      parts: [{ text: wrapSystemReminder('quoted example') }],
    },
  ]);
  const index = await readContextUsageMessages(config, {});
  expect(index.entries[0]?.kind).toBe('model');
  expect(index.entries[0]?.parts[0]?.kind).toBe('text');
  const reminders = await readContextUsageMessages(config, {
    filter: 'reminder',
  });
  expect(reminders.filteredEntries).toBe(0);
});

it('handles malformed non-string mimeType, shared DAG sub-objects, and inherited prototype fields safely', async () => {
  const shared = { status: 'ok', count: 1 };
  const media = {
    inlineData: {
      mimeType: 123 as unknown as string,
      data: 'NONSTRING_MIME_SECRET',
    },
  };
  const protoCarrier = Object.create({
    inlineData: { mimeType: 'image/png', data: 'INHERITED_ONLY' },
  });
  const config = fixture([
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'mcp_tool',
            response: {
              first: shared,
              second: shared,
              a: media,
              b: media,
              proto: protoCarrier,
            },
          },
        },
      ],
    },
  ]);
  const index = await readContextUsageMessages(config, {});
  expect(index.entries[0]?.hasMedia).toBe(true);
  expect(JSON.stringify(index)).not.toContain('NONSTRING_MIME_SECRET');

  const detail = await readContextUsageItem(config, {
    category: 'messages',
    itemKey: '0',
    part: '0',
  });
  expect(detail?.content).not.toContain('(circular)');
  expect(detail?.content).not.toContain('NONSTRING_MIME_SECRET');
  const parsed = JSON.parse(detail!.content) as {
    response: {
      first: unknown;
      second: unknown;
      a: string;
      b: string;
      proto: Record<string, unknown>;
    };
  };
  expect(parsed.response.first).toEqual(shared);
  expect(parsed.response.second).toEqual(shared);
  expect(parsed.response.a).toMatch(/^\[media: binary,/);
  expect(parsed.response.b).toMatch(/^\[media: binary,/);
  expect(parsed.response.proto).toEqual({});
});

it('handles circular values, BigInt, toJSON traps, __proto__ keys, and malformed top-level media safely', async () => {
  const circular: Record<string, unknown> = { count: 42n };
  circular['self'] = circular;
  const protoTrap = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
  const toJsonLeak = {
    toJSON() {
      return {
        inlineData: { mimeType: 'image/png', data: 'TOJSON_LEAK_BASE64' },
        thoughtSignature: 'TOJSON_LEAK_SIG',
      };
    },
    safeField: 'kept',
  };
  const config = fixture([
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'adversarial',
            response: { circular, protoTrap, toJsonLeak },
          },
        },
      ],
    },
    {
      role: 'model',
      parts: [
        {
          inlineData: { mimeType: 'image/png', data: 'AAAA' },
          thoughtSignature: 'sig-1234567890abcdef',
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          inlineData: {
            mimeType: 123 as unknown as string,
            data: 456 as unknown as string,
          },
          thoughtSignature: 789 as unknown as string,
        },
      ],
    },
  ]);

  const index = await readContextUsageMessages(config, {});
  const usage = await collectContextData(config, true);
  const billedSum = index.entries.reduce(
    (sum, entry) => sum + entry.messagesBilledTokens,
    0,
  );
  expect(billedSum).toBe(usage.breakdown.messages);
  expect(index.entries[2]?.parts[0]?.mimeType).toBeUndefined();
  expect(JSON.stringify(index)).not.toContain('TOJSON_LEAK_BASE64');
  expect(JSON.stringify(index)).not.toContain('TOJSON_LEAK_SIG');

  const detail = await readContextUsageItem(config, {
    category: 'messages',
    itemKey: '0',
    part: '0',
  });
  expect(detail?.content).toContain('(circular)');
  expect(detail?.content).toContain('"42"');
  expect(detail?.content).toContain('kept');
  expect(detail?.content).not.toContain('TOJSON_LEAK_BASE64');
  expect(detail?.content).not.toContain('TOJSON_LEAK_SIG');
  const decoded = JSON.parse(detail!.content) as {
    response: { protoTrap: Record<string, unknown> };
  };
  expect(
    Object.prototype.hasOwnProperty.call(
      decoded.response.protoTrap,
      '__proto__',
    ),
  ).toBe(true);
  expect(decoded.response.protoTrap['__proto__']).toEqual({ polluted: true });
  expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
});

it('survives throwing getters, deep nesting, node-budget truncation, Date/boxed primitives, and dual media fields', async () => {
  const throwing = {
    ok: 'yes',
    get boom(): string {
      throw new Error('getter-boom');
    },
  };
  let deep: unknown = 'leaf';
  for (let i = 0; i < 64; i++) deep = [deep];
  // 12,000 tiny numbers exhaust the 10,000-node budget (~80 KB) without
  // reaching the 128 KiB char budget or the 256 KiB inspector byte clamp.
  const manyNodes = Array.from({ length: 12_000 }, () => 1);
  const boxed = {
    at: new Date('2027-01-02T00:00:00.000Z'),
    invalidDate: new Date(NaN),
    num: new Number(7),
    flag: new Boolean(true),
    str: new String('hi'),
  };
  const config = fixture([
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'hostile',
            response: { throwing, deep, boxed, manyNodes },
          },
        },
      ],
    },
  ]);

  const index = await readContextUsageMessages(config, {});
  expect(index.totalEntries).toBe(1);
  const detail = await readContextUsageItem(config, {
    category: 'messages',
    itemKey: '0',
    part: '0',
  });
  expect(detail?.truncated).toBe(true);
  expect(detail?.truncation).toBe('elided');
  expect(detail?.totalBytes).toBeUndefined();
  expect(detail?.byteLength).toBeGreaterThan(0);
  expect(detail?.content).toContain('(unreadable)');
  expect(detail?.content).toContain('(max depth)');
  expect(detail?.content).toContain('2027-01-02T00:00:00.000Z');
  expect(detail?.content).toContain('"num": 7');
  expect(detail?.content).toContain('"flag": true');
  expect(detail?.content).toContain('"str": "hi"');
  const parsedHostile = JSON.parse(detail!.content) as {
    response: { manyNodes: unknown[] };
  };
  expect(parsedHostile.response.manyNodes.length).toBeLessThan(12_000);
  expect(parsedHostile.response.manyNodes.at(-1)).toBe('(truncated)');

  const dualA = fixture([
    {
      role: 'user',
      parts: [
        {
          inlineData: {} as never,
          fileData: { mimeType: 'image/png', fileUri: 'file:///a.png' },
        },
      ],
    },
  ]);
  const dualB = fixture([
    {
      role: 'user',
      parts: [
        {
          inlineData: {} as never,
          fileData: { mimeType: 'application/pdf', fileUri: 'file:///b.pdf' },
        },
      ],
    },
  ]);
  expect((await readContextUsageMessages(dualA, {})).snapshotRevision).not.toBe(
    (await readContextUsageMessages(dualB, {})).snapshotRevision,
  );
});

it('blocks proxy traps, forged wrappers, boxed String leaks, leaf-heavy DAGs, and preserves dual nested media', async () => {
  const fakeDate = Object.create(Date.prototype);
  const fakeNum = Object.create(Number.prototype);
  const { proxy: revokedProxy, revoke } = Proxy.revocable([], {});
  revoke();
  const valueOfTrap = Object.assign(new Number(1), {
    valueOf() {
      return {
        inlineData: { mimeType: 'image/png', data: 'VALUEOF_LEAK_BASE64' },
        thoughtSignature: 'VALUEOF_LEAK_SIG',
      };
    },
  });
  const boxedMedia = {
    inlineData: {
      mimeType: new String('image/png'),
      data: new String('BOXED_LEAK_BASE64'),
    },
  };
  const chunk = 'a'.repeat(10_000);
  const leaf = Array.from({ length: 100 }, () => chunk);
  const wideDag = Array.from({ length: 100 }, () => leaf);
  const dualNested = {
    inlineData: { mimeType: 'image/png', data: 'DUAL_INLINE_SECRET' },
    fileData: { mimeType: 'application/pdf', fileUri: 'file:///dual.pdf' },
  };
  const config = fixture([
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'hostile-wrappers',
            response: {
              fakeDate,
              fakeNum,
              revokedProxy,
              valueOfTrap,
              boxedMedia,
              dualNested,
              wideDag,
            },
          },
        },
      ],
    },
  ]);

  const index = await readContextUsageMessages(config, {});
  expect(index.entries[0]?.hasMedia).toBe(true);
  const serializedIndex = JSON.stringify(index);
  expect(serializedIndex).not.toContain('VALUEOF_LEAK_BASE64');
  expect(serializedIndex).not.toContain('VALUEOF_LEAK_SIG');
  expect(serializedIndex).not.toContain('BOXED_LEAK_BASE64');
  expect(serializedIndex).not.toContain('DUAL_INLINE_SECRET');
  expect(serializedIndex).not.toContain('file:///dual.pdf');

  const detail = await readContextUsageItem(config, {
    category: 'messages',
    itemKey: '0',
    part: '0',
  });
  expect(detail?.content).toContain('"valueOfTrap": 1');
  expect(detail?.content).toContain('[media: image/png');
  expect(detail?.content).toContain('[media: application/pdf');
  expect(detail?.content).toContain('(truncated)');
  expect(detail?.content).not.toContain('VALUEOF_LEAK_BASE64');
  expect(detail?.content).not.toContain('VALUEOF_LEAK_SIG');
  expect(detail?.content).not.toContain('BOXED_LEAK_BASE64');
  expect(detail?.content).not.toContain('DUAL_INLINE_SECRET');
  expect(detail?.content).not.toContain('file:///dual.pdf');
});

it('keeps hasMedia true for large responses with image parts and caps mimeType, symbol arrays, and hostile length proxies', async () => {
  const { proxy: revokedObj, revoke: revokeObj } = Proxy.revocable({}, {});
  revokeObj();
  const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable([], {});
  revokeArr();
  const hostileLenArr = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === 'length') return Symbol('len');
      return Reflect.get(target, prop, receiver);
    },
  });
  const symbolRow = Array.from({ length: 20_000 }, () => Symbol());
  const config = fixture([
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'big-with-image',
            response: { output: 'a'.repeat(600_000) },
            parts: [
              {
                inlineData: {
                  mimeType: 'm'.repeat(500),
                  data: 'BIG_PART_IMG_SECRET',
                },
              },
            ],
          },
        },
        {
          functionResponse: {
            name: 'revoked-and-symbols',
            response: { symbolRow, bad: revokedObj, hostileLenArr },
            parts: revokedArr as unknown as never[],
          },
        },
        {
          inlineData: {
            mimeType: 'z'.repeat(500),
            data: 'TOP_LEVEL_SECRET',
          },
        },
      ],
    },
  ]);

  const index = await readContextUsageMessages(config, {});
  expect(index.entries[0]?.hasMedia).toBe(true);
  expect(index.entries[0]?.parts[2]?.mimeType).toBe('z'.repeat(128));
  expect(JSON.stringify(index)).not.toContain('BIG_PART_IMG_SECRET');
  expect(JSON.stringify(index)).not.toContain('TOP_LEVEL_SECRET');
  const detail = await readContextUsageItem(config, {
    category: 'messages',
    itemKey: '0',
    part: '0',
  });
  expect(detail?.content).toContain('m'.repeat(128));
  expect(detail?.content).not.toContain('m'.repeat(300));
  expect(detail?.content).not.toContain('BIG_PART_IMG_SECRET');
  const topMediaDetail = await readContextUsageItem(config, {
    category: 'messages',
    itemKey: '0',
    part: '2',
  });
  expect(topMediaDetail?.title.length).toBeLessThan(200);

  const { proxy: revokedFn, revoke: revokeFn } = Proxy.revocable(() => {}, {});
  revokeFn();
  const boundedConfig = fixture([
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'budget-boundary',
            response: {
              pad: 'a'.repeat(100_000),
              nums: new Array(100_000).fill(0),
            },
          },
        },
        {
          text: 'fn-sig',
          thoughtSignature: revokedFn as unknown as string,
        },
      ],
    },
  ]);
  const boundedIndex = await readContextUsageMessages(boundedConfig, {});
  expect(boundedIndex.totalEntries).toBe(1);
  const boundedDetail = await readContextUsageItem(boundedConfig, {
    category: 'messages',
    itemKey: '0',
    part: '0',
  });
  expect(boundedDetail?.truncated).toBe(true);
  expect(boundedDetail?.truncation).toBe('elided');
  expect(boundedDetail?.totalBytes).toBeUndefined();
  expect(boundedDetail?.byteLength).toBeLessThan(200_000);
});
