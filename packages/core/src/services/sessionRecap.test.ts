/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import type { GenerateTextOptions } from '../core/baseLlmClient.js';
import { LlmChat } from '../core/llm-chat.js';
import { wrapAsyncHookContext } from '../hooks/async-hook-context.js';
import { getAutoMemorySnapshot } from '../memory/request-context.js';
import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
} from '../core/environmentContext.js';
import { generateSessionRecap } from './sessionRecap.js';
import { content } from '../test-utils/model-fixtures.js';

const reminder = (body: string) =>
  `${SYSTEM_REMINDER_OPEN}\n${body}\n${SYSTEM_REMINDER_CLOSE}`;

describe('generateSessionRecap', () => {
  it.each([
    {
      mode: 'automatic',
      input: '修复登录问题',
      preference: "Respond in the same language as the user's input.",
    },
    {
      mode: 'fixed Chinese',
      input: 'Fix the login issue',
      preference: 'You MUST always respond in **Chinese**.',
    },
  ])(
    'applies $mode output language to the visible recap',
    async ({ input, preference }) => {
      const directory = await mkdtemp(path.join(tmpdir(), 'qwen-recap-'));
      onTestFinished(() => rm(directory, { recursive: true, force: true }));
      const outputLanguagePath = path.join(directory, 'output-language.md');
      await writeFile(outputLanguagePath, preference);
      const history = [
        content('user', { text: input }),
        content('model', { text: '正在检查登录逻辑。' }),
      ];
      const generateText = vi.fn(async (_options: GenerateTextOptions) => ({
        text: '<recap>正在修复登录问题。</recap>',
        usage: undefined,
      }));
      const config = {
        getFastModel: () => 'qwen-turbo',
        getLlmClient: () => ({ getHistoryShallow: () => history }),
        getBaseLlmClient: () => ({ generateText }),
        getOutputLanguageFilePath: () => outputLanguagePath,
      } as unknown as Config;

      await generateSessionRecap(config, new AbortController().signal);

      const { contents, systemInstruction } = generateText.mock.calls[0][0];
      expect(contents.slice(0, -1)).toEqual(history);
      expect(systemInstruction).toContain(
        "the user's input means the human messages in the conversation",
      );
      expect(systemInstruction).toContain(
        'Apply the output language preference to the text inside the tags.',
      );
      expect(systemInstruction).toContain(preference);
      expect(systemInstruction).toContain(
        'Wrap your recap in <recap>...</recap> tags.',
      );
    },
  );

  it.each(['CATALOG_SENTINEL', ''])(
    'omits catalog metadata while preserving raw dialog boundaries, catalog=%j',
    async (catalog) => {
      const first = content('user', { text: 'First parser request' });
      const second = content('user', { text: 'Second parser request' });
      const answer = content('model', { text: 'Fixed parser' });
      const history = [
        content(
          'user',
          ...first.parts!,
          getAutoMemorySnapshot([], 'CATALOG_SENTINEL')!,
        ),
        content('model', { text: '' }),
        second,
        answer,
      ];
      const original = structuredClone(history);
      const chat = new LlmChat(
        { getAutoMemoryContext: () => catalog } as Config,
        {},
        history,
      );
      const generateText = vi.fn(async (_opts: { contents: Content[] }) => ({
        text: '<recap>Fixing parser.</recap>',
        usage: undefined,
      }));
      const config = {
        getFastModel: () => 'qwen-turbo',
        getModel: () => 'qwen-plus',
        getLlmClient: () => chat,
        getBaseLlmClient: () => ({ generateText }),
        getOutputLanguageFilePath: () => undefined,
      } as unknown as Config;
      expect(
        await generateSessionRecap(config, new AbortController().signal),
      ).toBe('Fixing parser.');
      expect(generateText).toHaveBeenCalledTimes(1);
      expect(generateText.mock.calls[0][0].contents.slice(0, -1)).toEqual([
        first,
        second,
        answer,
      ]);
      expect(chat.getHistoryShallow()).toEqual(original);
    },
  );

  it('strips system reminders and async hook output from recap input', async () => {
    const history: Content[] = [
      content(
        'user',
        { text: reminder('STARTUP_SKILL_LIST') },
        { text: 'fix session title pollution' },
      ),
      { role: 'model', parts: [{ text: 'I found the title service.' }] },
      { role: 'user', parts: [{ text: reminder('ADDED_MCP_TOOLS') }] },
      content(
        'user',
        { text: reminder('PLAN_MODE_REMINDER') },
        { text: wrapAsyncHookContext('BACKGROUND_OUTPUT') },
        { text: 'Explain <qwen:async-hook-context>.' },
        {
          text: `continue with recap coverage\n${reminder('IDE_CONTEXT')}`,
        },
      ),
    ];

    let captured: Content[] | null = null;
    const generateText = vi.fn(async (opts: { contents: Content[] }) => {
      captured = opts.contents;
      return {
        text: '<recap>Fixing session title pollution. Next: verify tests.</recap>',
        usage: undefined,
      };
    });
    const config = {
      getFastModel: vi.fn(() => 'qwen-turbo'),
      getModel: vi.fn(() => 'qwen-plus'),
      getLlmClient: vi.fn(() => ({
        getHistoryShallow: () => history,
      })),
      getBaseLlmClient: vi.fn(() => ({ generateText })),
      getOutputLanguageFilePath: vi.fn(() => undefined),
    } as unknown as Config;

    const result = await generateSessionRecap(
      config,
      new AbortController().signal,
    );

    expect(result).toBe('Fixing session title pollution. Next: verify tests.');
    expect(captured).not.toBeNull();
    const serialized = JSON.stringify(captured);
    expect(serialized).not.toContain('STARTUP_SKILL_LIST');
    expect(serialized).not.toContain('ADDED_MCP_TOOLS');
    expect(serialized).not.toContain('PLAN_MODE_REMINDER');
    expect(serialized).not.toContain('IDE_CONTEXT');
    expect(serialized).not.toContain('BACKGROUND_OUTPUT');
    expect(serialized).toContain('Explain <qwen:async-hook-context>.');
    expect(serialized).toContain('fix session title pollution');
    expect(serialized).toContain('continue with recap coverage');
  });

  it('asks the recap to match the conversation language by default', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'Исправь гонку в retry-логике' }] },
      { role: 'model', parts: [{ text: 'Смотрю на обработчик ретраев.' }] },
    ];

    let systemInstruction: unknown = null;
    const generateText = vi.fn(
      async (opts: { contents: Content[]; systemInstruction: unknown }) => {
        systemInstruction = opts.systemInstruction;
        return {
          text: '<recap>Чиним гонку в retry. Далее: добавить тест.</recap>',
          usage: undefined,
        };
      },
    );
    const config = {
      getFastModel: vi.fn(() => 'qwen-turbo'),
      getModel: vi.fn(() => 'qwen-plus'),
      getLlmClient: vi.fn(() => ({
        getHistoryShallow: () => history,
      })),
      getBaseLlmClient: vi.fn(() => ({ generateText })),
      getOutputLanguageFilePath: vi.fn(() => undefined),
    } as unknown as Config;

    const result = await generateSessionRecap(
      config,
      new AbortController().signal,
    );

    expect(result).toBe('Чиним гонку в retry. Далее: добавить тест.');
    expect(String(systemInstruction)).toContain(
      'same language as the conversation',
    );
  });
});
