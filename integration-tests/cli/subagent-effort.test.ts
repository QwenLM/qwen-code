/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A subagent definition's `effort` frontmatter reaches the model request of
 * that subagent alone: in the dialect its model reads, on none of the main
 * session's requests, and not at all when the field is absent or names no tier.
 */

import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

type JsonObject = Record<string, unknown>;

/** Text only the suite's subagent carries, which tells its requests apart. */
const SUBAGENT_MARKER = 'EFFORT_SUBAGENT_PROMPT';

const fromSubagent = (messages: JsonObject[]) =>
  messages.some(
    (message) =>
      message['role'] === 'system' &&
      JSON.stringify(message['content']).includes(SUBAGENT_MARKER),
  );

/** The reasoning settings a request carries, in every wire form. */
function reasoningOf(body: JsonObject): JsonObject {
  return Object.fromEntries(
    ['reasoning', 'reasoning_effort', 'enable_thinking', 'chat_template_kwargs']
      .filter((field) => field in body)
      .map((field) => [field, body[field]]),
  );
}

describe('subagent effort frontmatter', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;

  beforeEach(() => {
    const noProxy = IS_CONTAINER_SANDBOX
      ? CONTAINER_SANDBOX_NO_PROXY
      : '127.0.0.1,localhost';
    vi.stubEnv('NO_PROXY', noProxy);
    vi.stubEnv('no_proxy', noProxy);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    vi.unstubAllEnvs();
    await rig?.cleanup();
  });

  /** Runs one turn in which the main session calls the defined subagent. */
  async function runWithSubagent(model: string, effort: string | undefined) {
    rig = new TestRig();
    await rig.setup(`subagent effort ${model} ${effort}`);
    const dir = rig.testDir!;
    rig.mkdir('.qwen/agents');
    rig.createFile(
      '.qwen/agents/effort-reader.md',
      `---
name: effort-reader
description: Answers for the subagent effort suite
${effort !== undefined ? `effort: ${effort}\n` : ''}---
${SUBAGENT_MARKER}
`,
    );
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true)
        return { content: '{"selected_memories":[]}' };
      const messages = (body['messages'] ?? []) as JsonObject[];
      if (fromSubagent(messages)) return { content: 'The reader answers.' };
      const answered =
        messages.filter((message) => message['role'] === 'tool').length > 0;
      return answered
        ? { content: 'Done.' }
        : {
            toolCalls: [
              fakeToolCall(
                'agent',
                {
                  description: 'Ask the reader',
                  prompt: 'Answer.',
                  subagent_type: 'effort-reader',
                  run_in_background: false,
                },
                'call_agent',
              ),
            ],
          };
    }, fakeServerHostOptions());
    const child = spawn(
      'node',
      [
        rig.bundlePath,
        '--no-chat-recording',
        '--yolo',
        '--prompt',
        'Have the reader answer.',
        '--output-format',
        'stream-json',
        '--auth-type',
        'openai',
        '--model',
        model,
        '--openai-base-url',
        server.baseUrl,
        '--openai-api-key',
        'fake-key',
      ],
      {
        cwd: dir,
        stdio: 'pipe',
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => (stdout += data));
    child.stderr.on('data', (data: Buffer) => (stderr += data));
    child.stdin.end();
    const exitCode = await new Promise<number | null>((resolve) =>
      child.on('close', resolve),
    );
    return { exitCode, stdout, stderr };
  }

  const cases = [
    {
      name: 'reaches the subagent request on an OpenAI-compatible model',
      model: 'fake-model',
      effort: 'low',
      /** One entry per model request, in order. */
      perRequest: [{}, { reasoning: { effort: 'low' } }, {}],
    },
    {
      name: 'reaches the subagent request in the dialect of a GPT model',
      model: 'gpt-5.6',
      effort: 'low',
      perRequest: [{}, { reasoning_effort: 'low' }, {}],
    },
    {
      name: 'stays off every request without the field',
      model: 'fake-model',
      effort: undefined,
      perRequest: [{}, {}, {}],
    },
    {
      name: 'is dropped when it names no tier, and the agent still runs',
      model: 'fake-model',
      effort: 'bogus',
      perRequest: [{}, {}, {}],
    },
  ];

  it.each(cases)(
    '$name',
    async ({ model, effort, perRequest }) => {
      const { exitCode, stdout, stderr } = await runWithSubagent(model, effort);

      expect(exitCode, stderr).toBe(0);
      const requests = server!.requests.filter(
        (request) => request.body['stream'] === true,
      );
      // The main session calls the subagent, the subagent answers, the main
      // session wraps up.
      expect(
        requests.map((request) =>
          fromSubagent((request.body['messages'] ?? []) as JsonObject[]),
        ),
      ).toEqual([false, true, false]);
      expect(requests.map((request) => reasoningOf(request.body))).toEqual(
        perRequest,
      );
      const result = stdout
        .split('\n')
        .filter((line) => line.trim().startsWith('{'))
        .map((line) => JSON.parse(line) as JsonObject)
        .find((frame) => frame['type'] === 'result');
      expect(result?.['result']).toBe('Done.');
      expect(result?.['is_error']).toBe(false);
    },
    60_000,
  );
});
