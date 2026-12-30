/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createAssistantMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import type { AttachmentMessage } from '../protocol/transcript/message.js';
import {
  PROJECT_INSTRUCTION_TOTAL_BYTES,
  markProjectInstructionBytes,
} from '../utils/projectInstructionBudget.js';
import { normalizeMessagesForAPI } from '../protocol/provider/request-converter.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import type { SystemPrompt } from '../prompts/types.js';
import type { ModelStreamTool } from '../provider/modelStreamRequest.js';
import {
  countRequestTokens,
  createRequestTokenAnchor,
} from '../utils/request-token-count.js';
import {
  estimateTextTokens,
  IMAGE_TOKEN_ESTIMATE,
} from '../utils/tokenCalculation.js';
import { heuristicTokenCounter, type TokenCounter } from './index.js';

const counter = heuristicTokenCounter;

describe('heuristicTokenCounter', () => {
  it('keeps fractional UTF-16 weights and counts every system block', () => {
    expect(counter.countText('')).toBe(0);
    expect(counter.countText('a')).toBe(0.25);
    expect(counter.countText('中𝄞a')).toBe(3.25);
    const prompt: SystemPrompt = [
      { type: 'text', text: 'a' },
      { type: 'text', text: '中文' },
    ];
    expect(counter.countSystemPrompt(prompt)).toBe(2.25);
    expect(counter.countSystemPrompt([])).toBe(0);
  });

  it('uses the existing schema serialization estimate', () => {
    const schema: ModelStreamTool = {
      name: 'Read',
      description: '读取文件',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    };
    expect(counter.countToolSchema(schema)).toBe(
      estimateTextTokens(JSON.stringify(schema)),
    );
  });

  it('counts multimodal projected history and tool_use exactly once', () => {
    const history = [
      createUserMessage([
        { type: 'text', text: 'a' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ]),
      createAssistantMessage({
        messageId: 'response',
        model: 'test',
        blocks: [
          { type: 'text', text: '中' },
          { type: 'thinking', thinking: 'think', signature: 'not-counted' },
          { type: 'redacted_thinking', data: 'opaque' },
          { type: 'tool_use', id: 'call', name: 'Read', input: { path: 'a' } },
        ],
      }),
      createUserMessage([{
        type: 'tool_result',
        tool_use_id: 'call',
        content: [
          { type: 'text', text: 'result' },
          { type: 'image', source: { type: 'url', url: 'https://example.test/image.png' } },
        ],
      }]),
      createAssistantMessage({ messageId: 'final', model: 'test', blocks: [{ type: 'text', text: 'done' }] }),
    ];
    const original = structuredClone(history);
    const projected = normalizeMessagesForAPI(history, { targetModel: 'test' });
    const expected = IMAGE_TOKEN_ESTIMATE * 2 +
      ['a', '中', 'think', 'opaque', 'call', 'Read', JSON.stringify({ path: 'a' }), 'result', 'done']
        .reduce((sum, text) => sum + estimateTextTokens(text), 0);
    expect(counter.countProjectedMessages(projected)).toBe(expected);
    expect(countRequestTokens({ model: 'test', messages: history })).toEqual({
      tokens: Math.floor(expected), source: 'estimate',
    });
    expect(history).toEqual(original);
  });

  it('handles empty and string-form projected messages without rounding', () => {
    expect(counter.countProjectedMessages([])).toBe(0);
    expect(counter.countProjectedMessages([
      { role: 'system', content: 'a' },
      { role: 'user', content: 'b' },
      { role: 'assistant', content: 'c' },
      { role: 'tool', toolCallId: 'ignored-id', content: 'd', isError: true },
    ])).toBe(1);
  });

  it('routes countRequestTokens fallback and anchored tail estimates through an injected TokenCounter', () => {
    const custom: TokenCounter = {
      countText: vi.fn(() => 50),
      countSystemPrompt: vi.fn(() => 100),
      countToolSchema: vi.fn(() => 25),
      countProjectedMessages: vi.fn(() => 40),
    };
    const prompt: SystemPrompt = [{ type: 'text', text: 'sys' }];
    const tools: ModelStreamTool[] = [{ name: 'Read' }, { name: 'Edit' }];
    const firstUser = createUserMessage('hello');
    expect(
      countRequestTokens({
        model: 'test',
        messages: [firstUser],
        systemPrompt: prompt,
        tools,
        counter: heuristicTokenCounter,
      }),
    ).toEqual(
      countRequestTokens({
        model: 'test',
        messages: [firstUser],
        systemPrompt: prompt,
        tools,
      }),
    );
    expect(
      countRequestTokens({
        model: 'test',
        messages: [firstUser],
        systemPrompt: prompt,
        tools,
        counter: custom,
      }),
    ).toEqual({ tokens: 190, source: 'estimate' });

    const bind = createRequestTokenAnchor({
      model: 'test',
      messages: [firstUser],
      systemPrompt: prompt,
      tools,
    });
    const assistant = createAssistantMessage(
      { messageId: 'm1', model: 'test', blocks: [{ type: 'text', text: 'hi' }] },
      'req-1',
      undefined,
      { ...cloneUsage(), input_tokens: 200, output_tokens: 50 },
    );
    assistant.requestTokenAnchor = bind(assistant.message.content, 'req-1');
    expect(
      countRequestTokens({
        model: 'test',
        messages: [firstUser, assistant, createUserMessage('tail')],
        systemPrompt: prompt,
        tools,
        counter: custom,
      }),
    ).toEqual({ tokens: 290, source: 'usage' });
  });

  it('reuses requestTokenAnchor when workingDirectory drives fallback instruction focus', () => {
    const prefix = markProjectInstructionBytes(createUserMessage('startup'), {
      agentsMd: PROJECT_INSTRUCTION_TOTAL_BYTES.agentsMd - 100,
      rules: 0,
    });
    const dynamicMemories: AttachmentMessage = {
      type: 'attachment',
      uuid: 'att-1',
      timestamp: '2026-12-01',
      attachment: {
        type: 'relevant_memories',
        files: [
          { filePath: '/repo/pkg-a/AGENTS.md', content: 'a'.repeat(400), memoryType: 'project' },
          { filePath: '/repo/pkg-b/AGENTS.md', content: 'b'.repeat(400), memoryType: 'project' },
        ],
      },
    };
    const priorMessages = [prefix, createUserMessage('hi'), dynamicMemories];
    const bind = createRequestTokenAnchor({
      model: 'test',
      messages: priorMessages,
      workingDirectory: '/repo/pkg-b',
    });
    const assistant = createAssistantMessage(
      { messageId: 'm1', model: 'test', blocks: [{ type: 'text', text: 'ok' }] },
      'req-1',
      undefined,
      { ...cloneUsage(), input_tokens: 500, output_tokens: 40 },
    );
    assistant.requestTokenAnchor = bind(assistant.message.content, 'req-1');

    expect(
      countRequestTokens({
        model: 'test',
        messages: [...priorMessages, assistant],
        workingDirectory: '/repo/pkg-b',
      }),
    ).toEqual({ tokens: 540, source: 'usage' });
  });
});
