/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isSDKPartialAssistantMessage,
  isSDKResultMessage,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from '@qwen-code/sdk';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { fakeModelOptions, fakeServerHostOptions } from '../test-helper.js';
import {
  assertSuccessfulCompletion,
  createMCPServer,
  createResultWaiter,
  createSharedTestOptions,
  findSystemMessage,
  findToolResults,
  getAssistantText,
  SDKTestHelper,
} from './test-helper.js';

const RELEASE_MODEL = 'sdk-release-model';

function sdkOptions(cwd: string, baseUrl: string) {
  const home = join(cwd, 'isolated-home');
  const fake = fakeModelOptions(baseUrl);
  return {
    ...createSharedTestOptions(),
    ...fake,
    cwd,
    model: RELEASE_MODEL,
    env: {
      ...fake.env,
      QWEN_HOME: home,
      QWEN_RUNTIME_DIR: join(home, 'runtime'),
      OPENAI_API_KEY: 'sdk-release-key',
    },
  };
}

describe('SDK release contracts', () => {
  let helper: SDKTestHelper;
  let cwd: string;
  let server: FakeOpenAIServer | undefined;

  beforeEach(async () => {
    helper = new SDKTestHelper();
    cwd = await helper.setup('sdk-release-contracts');
  });

  afterEach(async () => {
    try {
      await server?.close();
    } finally {
      server = undefined;
      await helper.cleanup();
    }
  });

  it('preserves an explicit session and its context across streamed turns', async () => {
    const firstPrompt = 'Remember the reference word apricot.';
    const firstReply = 'I will remember apricot.';
    const secondPrompt = 'What reference word did I give you?';
    let streamingRequests = 0;
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      return streamingRequests++ === 0
        ? { content: firstReply }
        : { contentChunks: ['apri', 'cot'] };
    }, fakeServerHostOptions());

    const sessionId = randomUUID();
    const results = createResultWaiter(2);
    async function* prompts(): AsyncIterable<SDKUserMessage> {
      for (const [index, content] of [firstPrompt, secondPrompt].entries()) {
        yield {
          type: 'user',
          session_id: sessionId,
          message: { role: 'user', content },
          parent_tool_use_id: null,
        };
        await results.waitForResult(index);
      }
    }

    const abortController = new AbortController();
    const log: string[] = [];
    const q = query({
      prompt: prompts(),
      options: {
        ...sdkOptions(cwd, server.baseUrl),
        abortController,
        sessionId,
        includePartialMessages: true,
        logLevel: 'debug',
        stderr: (line) => log.push(line),
      },
    });
    const deadline = setTimeout(() => abortController.abort(), 60_000);
    const messages: SDKMessage[] = [];
    try {
      for await (const message of q) {
        messages.push(message);
        if (isSDKResultMessage(message)) results.notifyResult();
      }
      expect(q.getSessionId()).toBe(sessionId);
    } finally {
      clearTimeout(deadline);
      abortController.abort();
      results.notifyResult();
      results.notifyResult();
      await q.close();
    }

    expect(findSystemMessage(messages, 'init')?.session_id).toBe(sessionId);
    expect(
      messages.filter(isSDKResultMessage).map(({ subtype, session_id }) => ({
        subtype,
        session_id,
      })),
    ).toEqual([
      { subtype: 'success', session_id: sessionId },
      { subtype: 'success', session_id: sessionId },
    ]);
    expect(getAssistantText(messages)).toBe(firstReply + 'apricot');
    expect(log.join('')).toContain(`--session-id ${sessionId}`);

    const events = messages.filter(isSDKPartialAssistantMessage).map((part) => {
      expect(part.session_id).toBe(sessionId);
      return part.event;
    });
    const firstTurnEnd = events.findIndex(
      ({ type }) => type === 'message_stop',
    );
    const turns = [
      events.slice(0, firstTurnEnd + 1),
      events.slice(firstTurnEnd + 1),
    ];
    for (const [index, reply] of [firstReply, 'apricot'].entries()) {
      const turn = turns[index];
      const [start, blockStart] = turn;
      const [blockStop, stop] = turn.slice(-2);
      expect(start?.type).toBe('message_start');
      expect(blockStart).toMatchObject({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text' },
      });
      expect(blockStop).toMatchObject({ type: 'content_block_stop', index: 0 });
      expect(stop?.type).toBe('message_stop');
      const deltas = turn.slice(2, -2).map((event) => {
        if (
          event.type !== 'content_block_delta' ||
          event.delta.type !== 'text_delta'
        ) {
          throw new Error(
            `Expected a text delta, got ${JSON.stringify(event)}`,
          );
        }
        expect(event.index).toBe(0);
        return event.delta.text;
      });
      expect(deltas.join('')).toBe(reply);
    }

    const requests = server.requests.filter(
      ({ body }) => body['stream'] === true,
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]?.headers.authorization).toBe('Bearer sdk-release-key');
    expect(requests[0]?.body['model']).toBe(RELEASE_MODEL);
    const history = requests[1]?.body['messages'] as Array<{
      role: string;
      content: unknown;
    }>;
    expect(
      history
        .slice(-3)
        .map(({ role, content }) => [role, JSON.stringify(content)]),
    ).toEqual([
      ['user', expect.stringContaining(firstPrompt)],
      ['assistant', expect.stringContaining(firstReply)],
      ['user', expect.stringContaining(secondPrompt)],
    ]);
  });

  it('round-trips stdio MCP calls and their results through the SDK', async () => {
    const serverName = 'test-math-server';
    const add = `mcp__${serverName}__add`;
    const multiply = `mcp__${serverName}__multiply`;
    const { config } = await createMCPServer(helper, 'math', serverName);
    let streamingRequests = 0;
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      switch (streamingRequests++) {
        case 0:
          return {
            toolCalls: [
              fakeToolCall('tool_search', {
                query: `select:${add},${multiply}`,
              }),
            ],
          };
        case 1:
          return {
            toolCalls: [
              fakeToolCall('tool_call', {
                name: add,
                arguments: { a: 5, b: 10 },
              }),
            ],
          };
        case 2:
          return {
            toolCalls: [
              fakeToolCall('tool_call', {
                name: multiply,
                arguments: { a: 15, b: 2 },
              }),
            ],
          };
        default:
          return { content: 'The result is 30.' };
      }
    }, fakeServerHostOptions());

    const q = query({
      prompt: 'Add 5 and 10 with the calculator, then double the result.',
      options: {
        ...sdkOptions(cwd, server.baseUrl),
        permissionMode: 'yolo',
        mcpServers: { [serverName]: config },
      },
    });
    const messages: SDKMessage[] = [];
    try {
      for await (const message of q) messages.push(message);
    } finally {
      await q.close();
    }

    assertSuccessfulCompletion(messages);
    expect(findSystemMessage(messages, 'init')?.mcp_servers).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: serverName })]),
    );
    const results = findToolResults(messages, 'tool_call');
    expect(
      results.map(({ content, isError }) => ({
        content,
        isError,
      })),
    ).toEqual([
      { content: '15', isError: false },
      { content: '30', isError: false },
    ]);
    const requests = server.requests.filter(
      ({ body }) => body['stream'] === true,
    );
    // The first two requests prompt tool_search and the first tool_call.
    for (const [index, { toolUseId, content }] of results.entries()) {
      const history = requests[index + 2]?.body['messages'] as Array<{
        role: string;
        tool_call_id?: string;
        content: unknown;
      }>;
      const reply = history.find(
        (message) =>
          message.role === 'tool' && message.tool_call_id === toolUseId,
      );
      expect([content, [{ type: 'text', text: content }]]).toContainEqual(
        reply?.content,
      );
    }
    expect(getAssistantText(messages)).toContain('The result is 30.');
  });
});
