/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  query,
  isSDKAssistantMessage,
  isSDKSystemMessage,
  type SDKMessage,
  type SubagentConfig,
} from '@qwen-code/sdk';
import {
  SDKTestHelper,
  createSharedTestOptions,
  findToolUseBlocks,
  findToolResults,
  assertSuccessfulCompletion,
} from './test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIHandler,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  IS_CONTAINER_SANDBOX,
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
} from '../test-helper.js';

const SHARED_TEST_OPTIONS = createSharedTestOptions();
const LOCAL_OPENAI_NO_PROXY = IS_CONTAINER_SANDBOX
  ? CONTAINER_SANDBOX_NO_PROXY
  : '127.0.0.1,localhost';
const FAKE_SERVER_OPTIONS = fakeServerHostOptions();

function fakeModelOptions(baseUrl: string) {
  return {
    model: 'fake-model',
    authType: 'openai' as const,
    env: {
      NO_PROXY: LOCAL_OPENAI_NO_PROXY,
      no_proxy: LOCAL_OPENAI_NO_PROXY,
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: baseUrl,
      OPENAI_MODEL: 'fake-model',
      QWEN_MODEL: 'fake-model',
    },
  };
}

describe('Subagents (E2E)', () => {
  let helper: SDKTestHelper;
  let testWorkDir: string;
  let fakeResponse: FakeOpenAIHandler;
  let fakeServer: FakeOpenAIServer;

  beforeEach(async () => {
    helper = new SDKTestHelper();
    testWorkDir = await helper.setup('subagent-tests');
    await helper.createFile('test.txt', 'Hello from test file\n');
    fakeResponse = () => ({ content: 'Done.' });
    fakeServer = await startFakeOpenAIServer(
      (context) => fakeResponse(context),
      FAKE_SERVER_OPTIONS,
    );
  });

  afterEach(async () => {
    await fakeServer.close();
    await helper.cleanup();
  });

  it('registers multiple session-level subagents', async () => {
    const agents: SubagentConfig[] = [
      {
        name: 'greeter',
        description: 'Responds to greetings',
        systemPrompt: 'You are a friendly greeter.',
        level: 'session',
      },
      {
        name: 'math-helper',
        description: 'Helps with math problems',
        systemPrompt: 'You are a math expert.',
        level: 'session',
      },
    ];
    const q = query({
      prompt: 'Hello',
      options: {
        ...SHARED_TEST_OPTIONS,
        ...fakeModelOptions(fakeServer.baseUrl),
        cwd: testWorkDir,
        agents,
      },
    });

    try {
      for await (const message of q) {
        if (isSDKSystemMessage(message) && message.subtype === 'init') {
          expect(message.agents).toEqual(
            expect.arrayContaining(['greeter', 'math-helper']),
          );
          return;
        }
      }
      throw new Error('Missing init message');
    } finally {
      await q.close();
    }
  });

  it('delegates a file read to a tool-restricted subagent', async () => {
    // `agent` is natively deferred, and a deferred tool stays out of the
    // advertised declaration list even after `tool_search` selects it, so this
    // case pins the `tools.visible` contract instead. The subagent catalogue
    // rides in the startup context rather than the tool description, so assert
    // both the stable declaration and the roster message before delegation.
    testWorkDir = await helper.setup('subagent-tests', {
      settings: { tools: { visible: ['agent'] } },
    });
    await helper.createFile('test.txt', 'Hello from test file\n');
    const fileReaderAgent: SubagentConfig = {
      name: 'file-reader',
      description: 'Reads a requested file and reports its exact contents.',
      systemPrompt: 'Read the requested file and report its exact contents.',
      level: 'session',
      tools: ['read_file'],
    };
    const testFile = helper.getPath('test.txt');
    let sentReadFile = false;
    let subagentToolNames: string[] = [];
    let streamingRequestIndex = 0;
    fakeResponse = ({ body }) => {
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      const requestIndex = streamingRequestIndex++;
      if (requestIndex === 0) {
        return {
          toolCalls: [
            fakeToolCall('agent', {
              description: 'Read test file',
              prompt: `Read ${testFile} and return its exact contents.`,
              subagent_type: 'file-reader',
              run_in_background: false,
            }),
          ],
        };
      }
      const toolNames = Array.isArray(body['tools'])
        ? body['tools']
            .map(
              (tool) =>
                (tool as { function?: { name?: unknown } }).function?.name,
            )
            .filter((name): name is string => typeof name === 'string')
        : [];
      if (!sentReadFile && toolNames.includes('read_file')) {
        sentReadFile = true;
        subagentToolNames = toolNames;
        return {
          toolCalls: [fakeToolCall('read_file', { file_path: testFile })],
        };
      }
      return { content: 'Done.' };
    };
    const q = query({
      prompt: `Ask the file-reader subagent to read ${testFile}.`,
      options: {
        ...SHARED_TEST_OPTIONS,
        ...fakeModelOptions(fakeServer.baseUrl),
        cwd: testWorkDir,
        agents: [fileReaderAgent],
        permissionMode: 'yolo',
      },
    });

    const messages: SDKMessage[] = [];
    let agentToolUseId: string | undefined;
    let readFileParentToolUseId: string | null | undefined;

    try {
      for await (const message of q) {
        messages.push(message);
        if (!isSDKAssistantMessage(message)) continue;

        const agentToolUse = findToolUseBlocks(message, 'agent')[0];
        if (agentToolUse) agentToolUseId = agentToolUse.id;

        if (findToolUseBlocks(message, 'read_file').length > 0) {
          readFileParentToolUseId = message.parent_tool_use_id;
        }
      }

      const firstStreamingRequest = fakeServer.requests.find(
        ({ body }) => body['stream'] === true,
      );
      const firstMessages = JSON.stringify(
        firstStreamingRequest?.body['messages'] ?? [],
      );
      expect(firstMessages).toContain(
        'Agent roster: available subagent_type values.',
      );
      expect(firstMessages).toContain(
        'Reads a requested file and reports its exact contents.',
      );
      expect(firstStreamingRequest?.body['tools']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            function: expect.objectContaining({
              name: 'agent',
              description: expect.stringContaining(
                'current Agent roster in system reminders',
              ),
            }),
          }),
        ]),
      );
      expect(agentToolUseId).toBeDefined();
      expect(readFileParentToolUseId).toBe(agentToolUseId);
      const readResults = findToolResults(messages, 'read_file');
      expect(readResults).toHaveLength(1);
      expect(readResults[0]?.isError).toBe(false);
      expect(readResults[0]?.content).toContain('Hello from test file');

      expect(subagentToolNames).toContain('read_file');
      expect(subagentToolNames).not.toContain('write_file');
      assertSuccessfulCompletion(messages);
    } finally {
      await q.close();
    }
  });

  it('asks the host about the calls of foreground subagents', async () => {
    const shell = (command: string) =>
      fakeToolCall('run_shell_command', { command, is_background: false });
    const agent = (prompt: string) =>
      fakeToolCall('agent', {
        description: 'delegate',
        prompt,
        subagent_type: 'general-purpose',
        run_in_background: false,
      });
    const turns: Record<
      string,
      Array<Array<ReturnType<typeof fakeToolCall>>>
    > = {
      'NESTED-TASK': [[shell('touch nested')]],
      'OUTER-TASK': [
        [
          shell('touch allowed'),
          shell('touch declined'),
          shell('touch original'),
        ],
        [agent('NESTED-TASK')],
      ],
      'MAIN-TASK': [[agent('OUTER-TASK')]],
    };
    fakeResponse = ({ body }) => {
      const messages = body['messages'] as Array<{
        role: string;
        content?: unknown;
        tool_calls?: unknown;
      }>;
      const prompts = JSON.stringify(
        messages.filter(({ role }) => role === 'user'),
      );
      const task = Object.keys(turns).find((name) => prompts.includes(name));
      const turn = messages.filter((message) => message.tool_calls).length;
      const toolCalls = task ? turns[task][turn] : undefined;
      return toolCalls ? { toolCalls } : { content: 'Done.' };
    };
    const asked: unknown[] = [];
    const q = query({
      prompt: 'MAIN-TASK',
      options: {
        ...SHARED_TEST_OPTIONS,
        ...fakeModelOptions(fakeServer.baseUrl),
        cwd: testWorkDir,
        permissionMode: 'default',
        canUseTool: async (_toolName, input) => {
          asked.push(input['command'] ?? input['prompt']);
          if (input['command'] === 'touch original') {
            return {
              behavior: 'allow',
              updatedInput: { ...input, command: 'touch replacement' },
            };
          }
          return input['command'] === 'touch declined'
            ? { behavior: 'deny', message: 'Not this one.' }
            : { behavior: 'allow', updatedInput: input };
        },
      },
    });

    try {
      const messages: SDKMessage[] = [];
      for await (const message of q) messages.push(message);

      assertSuccessfulCompletion(messages);
      expect([...asked].sort()).toEqual([
        'OUTER-TASK',
        'touch allowed',
        'touch declined',
        'touch nested',
        'touch original',
      ]);
      expect(helper.fileExists('allowed')).toBe(true);
      expect(helper.fileExists('nested')).toBe(true);
      expect(helper.fileExists('declined')).toBe(false);
      expect(helper.fileExists('original')).toBe(false);
      expect(helper.fileExists('replacement')).toBe(false);
    } finally {
      await q.close();
    }
  }, 60_000);

  it('accepts an empty subagent array', async () => {
    const q = query({
      prompt: 'Hello',
      options: {
        ...SHARED_TEST_OPTIONS,
        ...fakeModelOptions(fakeServer.baseUrl),
        cwd: testWorkDir,
        agents: [],
      },
    });

    try {
      for await (const message of q) {
        if (isSDKSystemMessage(message) && message.subtype === 'init') {
          expect(message.agents).toEqual([]);
          return;
        }
      }
      throw new Error('Missing init message');
    } finally {
      await q.close();
    }
  });
});
