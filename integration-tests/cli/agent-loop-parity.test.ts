/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Headless runs each scripted scenario on the event-bus kernel: each model
 * round runs in its own `runAgentLoop` call, and the run ends as the
 * scenario expects.
 */

import { spawn } from 'node:child_process';
import { cpSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  readDebugLogs,
  TestRig,
} from '../test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIResponse,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

type JsonObject = Record<string, unknown>;

interface Scenario {
  name: string;
  prompt?: string;
  /** stream-json user messages, each sent after the previous result. */
  messages?: string[];
  args?: string[];
  prepare?: (rig: TestRig) => void;
  settings?: JsonObject;
  /**
   * Run in the default approval mode, which asks for every edit, and allow
   * every stream-json `can_use_tool` request; `false` runs in that mode
   * without a host that answers.
   */
  approve?: boolean;
  /** The exit code the run must end with; defaults to 0. */
  exitCode?: number;
  /** The model requests the run sends, its subagents' included. */
  requests: number;
  /**
   * The text of the run's last result frame; unset for a run that stops at
   * a limit without one.
   */
  answer?: string;
  /**
   * The main session's model rounds; defaults to one per main-session
   * request. A round that resends its request counts once.
   */
  mainRounds?: number;
  /**
   * The model's reply to a streaming request, from its message history.
   * `subagentRequest` is the one-based request number for the subagent,
   * including continuations.
   */
  reply: (
    messages: JsonObject[],
    dir: string,
    subagentRequest: number | undefined,
  ) => FakeOpenAIResponse;
  /**
   * The model rounds the scenario's subagents send; each goes out on the
   * shared loop's round, which the debug log records.
   */
  subagentRounds?: number;
  /** The tool batches the subagents run on the shared loop. */
  subagentBatches?: number;
  subagentRecovery?: { requests: number; answer: string };
}

interface Run {
  exitCode: number | null;
  requests: unknown[];
  frames: unknown[];
  stderr: string;
  /** The `tool_use_id` of each `can_use_tool` request, in order. */
  approvals: string[];
  /** Subagent model rounds sent on the shared agent loop. */
  subagentRounds: number;
  /** Subagent tool batches run on the shared agent loop. */
  subagentBatches: number;
  /** Main-session rounds, each its own `runAgentLoop` call. */
  mainRounds: number;
  subagentRequests: number;
}

/** The debug-log line of a subagent round on the shared agent loop. */
const SUBAGENT_ROUND = /subagent \S+ round \d+ on the shared agent loop/g;

/** The debug-log line of each `runAgentLoop` call on the event-bus kernel. */
const KERNEL_RUN = /runAgentLoopOnBus started/g;

/** The debug-log line of a subagent tool batch on the shared agent loop. */
const SUBAGENT_BATCH = /subagent \S+ round \d+ tool batch on the shared loop/g;

/** The system prompt of the scenarios' subagent. */
const SUBAGENT_MARKER = 'PARITY_SUBAGENT_PROMPT';

/** Whether a request comes from the scenarios' subagent. */
const fromSubagent = (messages: JsonObject[]) =>
  messages.some(
    (message) =>
      message['role'] === 'system' &&
      JSON.stringify(message['content']).includes(SUBAGENT_MARKER),
  );

/** A project subagent that may read files, with an optional turn limit. */
function createSubagent(rig: TestRig, maxTurns?: number) {
  rig.mkdir('.qwen/agents');
  rig.createFile(
    '.qwen/agents/parity-reader.md',
    `---
name: parity-reader
description: Reads files for the agent loop parity suite
${maxTurns !== undefined ? `maxTurns: ${maxTurns}\n` : ''}tools:
  - read_file
---
${SUBAGENT_MARKER}
`,
  );
}

/** The main session's call of the parity subagent. */
const runSubagent = (id: string) =>
  fakeToolCall(
    'agent',
    {
      description: 'Read the notes',
      prompt: 'Read notes.txt and report what it says.',
      subagent_type: 'parity-reader',
      run_in_background: false,
    },
    id,
  );

function debugLog(runtimeDir: string): string {
  return readDebugLogs(runtimeDir);
}

const toolResults = (messages: JsonObject[]) =>
  messages.filter((message) => message['role'] === 'tool').length;

/** Whether a stream-json frame is a run's result. */
const isResult = (frame: unknown) => (frame as JsonObject)['type'] === 'result';

const userTurns = (messages: JsonObject[]) =>
  messages.filter((message) => message['role'] === 'user').length;

// The startup context's date, in `formatDateForContext`'s format. Runs that
// straddle midnight render it a day apart.
const CONTEXT_DATE =
  /\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}\b/g;

function normalize(value: unknown, dir: string): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null)
      .split(dir)
      .join('<DIR>')
      .replace(CONTEXT_DATE, '<DATE>'),
  );
}

function modelRequests(server: FakeOpenAIServer, dir: string): unknown[] {
  return server.requests
    .filter((request) => request.body['stream'] === true)
    .map((request) =>
      ((request.body['messages'] ?? []) as JsonObject[])
        .filter((message) => message['role'] !== 'system')
        .map((message) =>
          normalize(
            {
              role: message['role'],
              content: message['content'],
              tool_calls: message['tool_calls'],
              tool_call_id: message['tool_call_id'],
            },
            dir,
          ),
        ),
    );
}

function block(item: JsonObject): JsonObject {
  switch (item['type']) {
    case 'text':
      return { type: 'text', text: item['text'] };
    case 'tool_use':
      return {
        type: 'tool_use',
        id: item['id'],
        name: item['name'],
        input: item['input'],
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        tool_use_id: item['tool_use_id'],
        is_error: item['is_error'],
        content: item['content'],
      };
    default:
      return { type: item['type'] };
  }
}

function streamFrames(stdout: string, dir: string): unknown[] {
  return stdout
    .split('\n')
    .filter((line) => line.trim().startsWith('{'))
    .map((line) => JSON.parse(line) as JsonObject)
    .map((frame) => {
      const message = frame['message'] as { content?: JsonObject[] };
      switch (frame['type']) {
        case 'assistant':
        case 'user':
          return normalize(
            {
              type: frame['type'],
              content: (message?.content ?? []).map(block),
            },
            dir,
          );
        case 'result':
          return normalize(
            {
              type: 'result',
              subtype: frame['subtype'],
              is_error: frame['is_error'],
              result: frame['result'],
              error: frame['error'],
              num_turns: frame['num_turns'],
            },
            dir,
          );
        default:
          return { type: frame['type'], subtype: frame['subtype'] };
      }
    });
}

describe('headless agent loop', () => {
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

  async function run(scenario: Scenario): Promise<Run> {
    await server?.close();
    rig = new TestRig();
    await rig.setup(`agent-loop-parity ${scenario.name}`, {
      settings: scenario.settings,
    });
    const dir = rig.testDir!;
    scenario.prepare?.(rig);
    // Snapshot the fixture's home writes before the child can touch it.
    const homeBefore = readdirSync(join(dir, '.qwen-home')).sort();
    let subagentRequests = 0;
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true)
        return { content: '{"selected_memories":[]}' };
      const messages = (body['messages'] ?? []) as JsonObject[];
      const subagentRequest = fromSubagent(messages)
        ? ++subagentRequests
        : undefined;
      return scenario.reply(messages, dir, subagentRequest);
    }, fakeServerHostOptions());
    // Outside the project, so the folder structure in the requests does not
    // list the session's debug log or background housekeeping markers in
    // QWEN_HOME (#16710).
    const runtimeDir = `${dir}-runtime`;
    rmSync(runtimeDir, { recursive: true, force: true });
    cpSync(join(dir, '.qwen-home'), runtimeDir, { recursive: true });
    const args = [
      rig.bundlePath,
      '--no-chat-recording',
      ...(scenario.approve === undefined
        ? ['--yolo']
        : ['--approval-mode', 'default']),
      ...(scenario.prompt !== undefined ? ['--prompt', scenario.prompt] : []),
      '--output-format',
      'stream-json',
      '--auth-type',
      'openai',
      '--model',
      'fake-model',
      '--openai-base-url',
      server.baseUrl,
      '--openai-api-key',
      'fake-key',
      ...(scenario.args ?? []),
    ];
    const child = spawn('node', args, {
      cwd: dir,
      stdio: 'pipe',
      env: {
        ...process.env,
        QWEN_DEBUG_LOG_FILE: '1',
        QWEN_HOME: runtimeDir,
        QWEN_RUNTIME_DIR: runtimeDir,
      },
    });
    const messages = [...(scenario.messages ?? [])];
    const sendNext = () => {
      const next = messages.shift();
      if (next !== undefined) child.stdin.write(`${next}\n`);
      else if (!child.stdin.writableEnded) child.stdin.end();
    };
    let stdout = '';
    let lines = 0;
    const approvals: string[] = [];
    child.stdout.on('data', (data: Buffer) => {
      stdout += data;
      const complete = stdout.split('\n').slice(0, -1);
      for (; lines < complete.length; lines++) {
        if (!complete[lines].startsWith('{')) continue;
        const frame = JSON.parse(complete[lines]) as JsonObject;
        if (frame['type'] === 'result') sendNext();
        const request = frame['request'] as JsonObject | undefined;
        if (
          frame['type'] === 'control_request' &&
          request?.['subtype'] === 'can_use_tool'
        ) {
          approvals.push(String(request['tool_use_id']));
          child.stdin.write(
            `${JSON.stringify({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: frame['request_id'],
                response: { behavior: 'allow' },
              },
            })}\n`,
          );
        }
      }
    });
    let stderr = '';
    child.stderr.on('data', (data: Buffer) => (stderr += data));
    // A session whose first message is a user message runs without the
    // control channel, so it would never send `can_use_tool`.
    if (scenario.approve) {
      child.stdin.write(
        `${JSON.stringify({
          type: 'control_request',
          request_id: 'initialize-parity',
          request: { subtype: 'initialize' },
        })}\n`,
      );
    }
    sendNext();
    const exitCode = await new Promise<number | null>((resolve) =>
      child.on('close', resolve),
    );
    expect(readdirSync(join(dir, '.qwen-home')).sort()).toEqual(homeBefore);
    const log = debugLog(runtimeDir);
    const count = (line: RegExp) => log.match(line)?.length ?? 0;
    // AgentCore's rounds are `runAgentLoop` calls too.
    const subagentRounds = count(SUBAGENT_ROUND);
    const result = {
      exitCode,
      requests: modelRequests(server, dir),
      frames: streamFrames(stdout, dir),
      stderr,
      approvals,
      subagentRequests,
      subagentRounds,
      subagentBatches: count(SUBAGENT_BATCH),
      mainRounds: count(KERNEL_RUN) - subagentRounds,
    };
    expect(result.requests).toHaveLength(scenario.requests);
    // The main session runs each round in its own `runAgentLoop` call.
    expect(result.mainRounds).toBe(
      scenario.mainRounds ?? result.requests.length - subagentRequests,
    );
    return result;
  }

  const read = (file: string, id: string) =>
    fakeToolCall('read_file', { file_path: file }, id);

  const message = (text: string) =>
    JSON.stringify({
      type: 'user',
      session_id: 'parity-session',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    });

  const scenarios: Scenario[] = [
    {
      name: 'plain text',
      prompt: 'Say hello.',
      requests: 1,
      answer: 'Hello there.',
      reply: () => ({ content: 'Hello there.' }),
    },
    {
      name: 'one tool',
      prompt: 'Read the readme.',
      requests: 2,
      answer: 'It says readme body.',
      prepare: (r) => r.createFile('readme.txt', 'readme body\n'),
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? { toolCalls: [read(join(dir, 'readme.txt'), 'call_read')] }
          : { content: 'It says readme body.' },
    },
    {
      name: 'parallel read-only batch',
      prompt: 'Read both files.',
      requests: 2,
      answer: 'Both read.',
      prepare: (r) => {
        r.createFile('a.txt', 'alpha\n');
        r.createFile('b.txt', 'beta\n');
      },
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                read(join(dir, 'a.txt'), 'call_a'),
                read(join(dir, 'b.txt'), 'call_b'),
              ],
            }
          : { content: 'Both read.' },
    },
    {
      name: 'mixed safe and unsafe calls',
      prompt: 'Read, write, read.',
      requests: 2,
      answer: 'Done.',
      prepare: (r) => r.createFile('in.txt', 'input\n'),
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                read(join(dir, 'in.txt'), 'call_in'),
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'out.txt'), content: 'written\n' },
                  'call_write',
                ),
                read(join(dir, 'out.txt'), 'call_out'),
              ],
            }
          : { content: 'Done.' },
    },
    {
      name: 'Code Mode exec with a nested call',
      prompt: 'Read the readme through exec.',
      requests: 2,
      answer: 'It says readme body.',
      settings: { tools: { codeModeOnly: true } },
      prepare: (r) => r.createFile('readme.txt', 'readme body\n'),
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'exec',
                  {
                    source: `const r = await tools.read_file({ file_path: ${JSON.stringify(join(dir, 'readme.txt'))} }); text(r.output);`,
                  },
                  'call_exec',
                ),
              ],
            }
          : { content: 'It says readme body.' },
    },
    {
      name: 'cut-off edit',
      prompt: 'Write the notes.',
      requests: 3,
      answer: 'Understood.',
      // The cut-off reply is resent with a higher output limit.
      mainRounds: 2,
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                {
                  id: 'call_cut',
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: `{"file_path":${JSON.stringify(join(dir, 'notes.txt'))},"content":"line one\\nline thr`,
                  },
                },
              ],
              finishReason: 'length',
            }
          : { content: 'Understood.' },
    },
    {
      name: 'tool budget edge',
      prompt: 'Read both files.',
      requests: 1,
      args: ['--max-tool-calls', '1'],
      exitCode: 55,
      prepare: (r) => {
        r.createFile('a.txt', 'alpha\n');
        r.createFile('b.txt', 'beta\n');
      },
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                read(join(dir, 'a.txt'), 'call_a'),
                read(join(dir, 'b.txt'), 'call_b'),
              ],
            }
          : { content: 'Both read.' },
    },
    {
      name: 'tool budget edge in a sequential batch',
      prompt: 'Write both files.',
      requests: 1,
      args: ['--max-tool-calls', '1'],
      exitCode: 55,
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'one.txt'), content: 'one\n' },
                  'call_one',
                ),
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'two.txt'), content: 'two\n' },
                  'call_two',
                ),
              ],
            }
          : { content: 'Both written.' },
    },
    {
      name: 'tool budget counts a rejected call',
      prompt: 'Read, then write.',
      requests: 1,
      args: ['--max-tool-calls', '1'],
      exitCode: 55,
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                fakeToolCall('read_file', {}, 'call_invalid'),
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'out.txt'), content: 'out\n' },
                  'call_write',
                ),
              ],
            }
          : { content: 'Done.' },
    },
    {
      name: 'structured output with a sibling call',
      prompt: 'Answer in the schema.',
      requests: 1,
      answer: '{"answer":"42"}',
      args: [
        '--json-schema',
        JSON.stringify({
          type: 'object',
          properties: { answer: { type: 'string' } },
          required: ['answer'],
        }),
      ],
      prepare: (r) => r.createFile('a.txt', 'alpha\n'),
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                read(join(dir, 'a.txt'), 'call_a'),
                fakeToolCall(
                  'structured_output',
                  { answer: '42' },
                  'call_structured',
                ),
              ],
            }
          : { content: 'Done.' },
    },
    {
      name: 'a subagent that reads a file',
      prompt: 'Have the reader read the notes.',
      requests: 4,
      answer: 'Done.',
      prepare: (r) => {
        createSubagent(r);
        r.createFile('notes.txt', 'the notes\n');
      },
      subagentRounds: 2,
      subagentBatches: 1,
      reply: (messages, dir) =>
        fromSubagent(messages)
          ? toolResults(messages) === 0
            ? { toolCalls: [read(join(dir, 'notes.txt'), 'call_notes')] }
            : { content: 'The notes say: the notes.' }
          : toolResults(messages) === 0
            ? { toolCalls: [runSubagent('call_agent')] }
            : { content: 'Done.' },
    },
    {
      name: "a subagent's stream that drops and is retried",
      prompt: 'Have the reader answer.',
      requests: 4,
      answer: 'Done.',
      prepare: (r) => createSubagent(r),
      subagentRounds: 1,
      subagentRecovery: { requests: 2, answer: 'A reader answers.' },
      reply: (messages, _dir, subagentRequest) =>
        subagentRequest !== undefined
          ? subagentRequest === 1
            ? {
                contentChunks: ['A reader ', 'answers.'],
                disconnectAfterContentChunks: 1,
              }
            : { contentChunks: ['A reader ', 'answers.'] }
          : toolResults(messages) === 0
            ? { toolCalls: [runSubagent('call_agent')] }
            : { content: 'Done.' },
    },
    {
      name: 'a subagent stopped at its turn limit',
      prompt: 'Have the reader read the notes.',
      requests: 3,
      answer: 'Done.',
      prepare: (r) => {
        createSubagent(r, 1);
        r.createFile('notes.txt', 'the notes\n');
      },
      subagentRounds: 1,
      subagentBatches: 1,
      reply: (messages, dir) =>
        fromSubagent(messages)
          ? { toolCalls: [read(join(dir, 'notes.txt'), 'call_notes')] }
          : toolResults(messages) === 0
            ? { toolCalls: [runSubagent('call_agent')] }
            : { content: 'Done.' },
    },
    {
      name: 'a subagent call of a tool it may not use, beside one it may',
      prompt: 'Have the reader read the notes.',
      requests: 4,
      answer: 'Done.',
      prepare: (r) => {
        createSubagent(r);
        r.createFile('notes.txt', 'the notes\n');
      },
      subagentRounds: 2,
      subagentBatches: 1,
      reply: (messages, dir) =>
        fromSubagent(messages)
          ? toolResults(messages) === 0
            ? {
                toolCalls: [
                  fakeToolCall(
                    'write_file',
                    { file_path: join(dir, 'out.txt'), content: 'x' },
                    'call_write',
                  ),
                  read(join(dir, 'notes.txt'), 'call_notes'),
                ],
              }
            : { content: 'The notes say: the notes.' }
          : toolResults(messages) === 0
            ? { toolCalls: [runSubagent('call_agent')] }
            : { content: 'Done.' },
    },
    {
      name: 'a subagent whose model fails',
      prompt: 'Have the reader answer.',
      requests: 3,
      answer: 'Done.',
      prepare: (r) => createSubagent(r),
      subagentRounds: 1,
      reply: (messages) =>
        fromSubagent(messages)
          ? { errorContent: 'upstream exploded' }
          : toolResults(messages) === 0
            ? { toolCalls: [runSubagent('call_agent')] }
            : { content: 'Done.' },
    },
  ];

  it.each(scenarios.map((scenario) => [scenario.name, scenario] as const))(
    '%s',
    async (_name, scenario) => {
      const result = await run(scenario);

      expect(result.exitCode).toBe(scenario.exitCode ?? 0);
      const last = result.frames.filter(isResult).at(-1);
      expect(last).toMatchObject(
        scenario.answer === undefined
          ? { is_error: true, subtype: 'error_during_execution' }
          : { is_error: false, result: scenario.answer },
      );
      expect(result.subagentRounds).toBe(scenario.subagentRounds ?? 0);
      expect(result.subagentBatches).toBe(scenario.subagentBatches ?? 0);
      const recovery = scenario.subagentRecovery;
      if (recovery) {
        expect(result.subagentRequests).toBe(recovery.requests);
        expect(result.frames).toContainEqual({
          type: 'user',
          content: expect.arrayContaining([
            expect.objectContaining({
              type: 'tool_result',
              tool_use_id: 'call_agent',
              is_error: false,
              content: expect.stringContaining(recovery.answer),
            }),
          ]),
        });
      }
    },
    240_000,
  );

  it('uses the operator tool-call cap in bare mode', async () => {
    const result = await run({
      name: 'bare mode tool-call cap',
      prompt: 'Read both files.',
      args: ['--bare'],
      requests: 1,
      settings: { model: { maxToolCallsPerTurn: 0 } },
      prepare: (rig) => {
        rig.createFile(
          '.qwen-home/settings.json',
          JSON.stringify({ model: { maxToolCallsPerTurn: 1 } }),
        );
        rig.createFile('a.txt', 'alpha\n');
        rig.createFile('b.txt', 'beta\n');
      },
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                read(join(dir, 'a.txt'), 'call_a'),
                read(join(dir, 'b.txt'), 'call_b'),
              ],
            }
          : { content: 'Both read.' },
    });

    expect(result.exitCode).toBe(1);
    expect(result.frames.filter(isResult)).toMatchObject([
      {
        is_error: true,
        error: {
          message: expect.stringContaining('`model.maxToolCallsPerTurn` (1)'),
        },
      },
    ]);
  }, 60_000);

  it('ends a stream-json message past --max-session-turns at the limit (#15325)', async () => {
    const scenario: Scenario = {
      name: 'session turn cap',
      requests: 1,
      messages: [message('first question'), message('second question')],
      args: ['--input-format', 'stream-json', '--max-session-turns', '1'],
      reply: (messages) => ({ content: `answer ${userTurns(messages)}` }),
    };

    const result = await run(scenario);

    // The run ends at the limit the way headless reports its own limit: the
    // error on stderr and exit code 53.
    expect(result.exitCode).toBe(53);
    expect(result.frames.filter(isResult)).toMatchObject([
      { is_error: false, result: 'answer 1' },
    ]);
    expect(result.stderr).toContain('Reached max session turns');
  }, 240_000);

  it('declines calls that need approval when no host sent initialize', async () => {
    const declined: boolean[] = [];
    const scenario: Scenario = {
      name: 'stream-json without a host',
      requests: 5,
      messages: [message('Read the notes, then delegate it.')],
      args: ['--input-format', 'stream-json'],
      approve: false,
      settings: { permissions: { allow: ['Agent'], ask: ['Read'] } },
      prepare: (rig) => {
        createSubagent(rig);
        rig.createFile('notes.txt', 'secret notes\n');
      },
      reply: (messages, dir, subagentRequest) => {
        const last = messages.at(-1)!;
        if (last['role'] === 'tool' && last['tool_call_id'] !== 'call_agent') {
          declined.push(
            JSON.stringify(last['content']).includes('was not run: it needs'),
          );
        }
        const done = toolResults(messages);
        if (done === 0) {
          const id = subagentRequest ? 'call_sub' : 'call_main';
          return { toolCalls: [read(join(dir, 'notes.txt'), id)] };
        }
        return !subagentRequest && done === 1
          ? { toolCalls: [runSubagent('call_agent')] }
          : { content: 'Not read.' };
      },
    };

    const result = await run(scenario);

    expect(result.exitCode).toBe(0);
    expect(declined).toEqual([true, true]);
    expect(result.frames.filter(isResult)).toMatchObject([
      { is_error: false, result: 'Not read.' },
    ]);
  }, 60_000);

  it('asks for approval of a whole batch before the tool budget stops it', async () => {
    const scenario: Scenario = {
      name: 'approvals at the tool budget edge',
      requests: 1,
      messages: [message('Write both files.')],
      args: ['--input-format', 'stream-json', '--max-tool-calls', '1'],
      approve: true,
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'one.txt'), content: 'one\n' },
                  'call_one',
                ),
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'two.txt'), content: 'two\n' },
                  'call_two',
                ),
              ],
            }
          : { content: 'Both written.' },
    };

    const result = await run(scenario);

    expect(result.exitCode).toBe(55);
    // The whole batch is asked first, and the budget then stops the second
    // call before it runs.
    expect(result.approvals).toEqual(['call_one', 'call_two']);
    // Only a one-shot run writes a result when it is stopped.
    expect(result.frames.filter(isResult)).toEqual([]);
  }, 240_000);
});
