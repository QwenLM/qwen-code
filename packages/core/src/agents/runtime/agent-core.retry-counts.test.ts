/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../../config/config.js';
import type { LlmChat } from '../../core/llm-chat.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { MockTool } from '../../test-utils/mock-tool.js';
import { streamOf } from '../../test-utils/model-fixtures.js';
import { ToolRegistry } from '../../tools/tool-registry.js';
import { Kind } from '../../tools/tools.js';
import { AgentCore } from './agent-core.js';

/** An agent whose model calls `fetch_probe` without its required `url`. */
async function setupAgent(replies: Array<'bad call' | 'answer'>) {
  const config = makeFakeConfig({ approvalMode: ApprovalMode.YOLO });
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  registry.registerTool(
    new MockTool({
      name: 'fetch_probe',
      kind: Kind.Read,
      params: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
        additionalProperties: false,
      },
    }),
  );
  const core = new AgentCore(
    'test-agent',
    config,
    { systemPrompt: 'test' },
    { model: 'test-model' },
    {},
    { tools: ['fetch_probe'] },
  );
  const toolsList = await core.prepareTools();

  let round = 0;
  /** Whether each rejection told the model to stop retrying. */
  const flagged: boolean[] = [];
  const chat = {
    sendMessageStream: async (_model: string, params: { message: Part[] }) => {
      for (const { functionResponse } of params.message) {
        if (!functionResponse) continue;
        const error = String(functionResponse.response?.['error']);
        expect(error).toContain("must have required property 'url'");
        flagged.push(error.includes('RETRY LOOP DETECTED'));
      }
      const reply = replies[round++];
      return streamOf({
        type: 'chunk',
        value:
          reply === 'bad call'
            ? {
                functionCalls: [
                  { id: `call-${round}`, name: 'fetch_probe', args: {} },
                ],
              }
            : { candidates: [{ content: { parts: [{ text: 'Done.' }] } }] },
      });
    },
    getHistoryToolCallFingerprints: () => new Map(),
  } as unknown as LlmChat;

  const run = (text: string) =>
    core.runReasoningLoop(
      chat,
      [{ role: 'user', parts: [{ text }] }],
      toolsList,
      new AbortController(),
    );
  return { run, flagged };
}

describe('AgentCore repeated validation failures', () => {
  it('tells the model to stop retrying on the third identical rejection', async () => {
    const { run, flagged } = await setupAgent([
      'bad call',
      'bad call',
      'bad call',
      'answer',
    ]);

    await run('Fetch the page.');

    expect(flagged).toEqual([false, false, true]);
  });

  it('keeps counting when the agent gets a follow-up message', async () => {
    const { run, flagged } = await setupAgent([
      'bad call',
      'bad call',
      'answer',
      'bad call',
      'answer',
    ]);

    await run('Fetch the page.');
    await run('Try again.');

    expect(flagged).toEqual([false, false, true]);
  });
});
