/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Type } from '@google/genai';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedContextCompression } from './hosted-context-compression.js';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import type { HostedModelRequest } from './hosted-model-recovery.js';
import {
  hostedTurnStoreFetch,
  runHostedTurnTiming,
} from './hosted-turn-timing.js';

let root: string;
let server: Server;
let reply: string;
let plannedReplies: Array<number | string>;
let promptTokens: number;
let requests: Array<{
  model?: string;
  messages: Array<{
    role: string;
    content: unknown;
    reasoning_content?: string;
  }>;
  tools?: unknown[];
}>;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'pr12713-model-repro-'));
  requests = [];
  reply = 'HOSTED_TEXT_OK';
  plannedReplies = [];
  promptTokens = 37;
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    if (body.stream !== true) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'fixture',
          object: 'chat.completion',
          model: 'pr12713-fixture',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: reply },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 11,
            total_tokens: promptTokens + 11,
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const planned = plannedReplies.shift() ?? reply;
    for (const [delta, finishReason] of [
      [{ role: 'assistant', reasoning_content: 'HOSTED_REASONING_OK' }, null],
      [
        typeof planned === 'number'
          ? {
              tool_calls: Array.from({ length: planned }, (_, index) => ({
                index,
                id: `call_${requests.length}_${index}`,
                type: 'function',
                function: {
                  name: 'read_file',
                  arguments: JSON.stringify({
                    file_path: `fixture-${requests.length}-${index}`,
                  }),
                },
              })),
            }
          : { content: planned },
        null,
      ],
      [{}, typeof planned === 'number' ? 'tool_calls' : 'stop'],
    ]) {
      res.write(
        `data: ${JSON.stringify({
          id: 'fixture',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'pr12713-fixture',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`,
      );
    }
    res.write(
      `data: ${JSON.stringify({
        id: 'fixture',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'pr12713-fixture',
        choices: [],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 11,
          total_tokens: promptTokens + 11,
        },
      })}\n\n`,
    );
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  vi.stubEnv('QWEN_HOME', path.join(root, 'config'));
  vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'runtime'));
  vi.stubEnv('OPENAI_API_KEY', 'pr12713-fixture-key');
  vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${address.port}/v1`);
  vi.stubEnv('OPENAI_MODEL', 'pr12713-fixture');
  vi.stubEnv('QWEN_MODEL', 'pr12713-fixture');
  await mkdir(path.join(root, 'config'));
  await writeFile(
    path.join(root, 'config', 'settings.json'),
    JSON.stringify({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'pr12713-fixture' },
      telemetry: { enabled: false },
      modelProviders: {
        openai: [
          {
            id: 'definition-model',
            envKey: 'OPENAI_API_KEY',
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            generationConfig: { contextWindowSize: 32_768 },
          },
          {
            id: 'pr12713-fixture',
            envKey: 'OPENAI_API_KEY',
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            generationConfig: { contextWindowSize: 65_536 },
          },
        ],
      },
    }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  });
});

function record(type: 'user' | 'assistant', text: string): ChatRecord {
  return {
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: randomUUID(),
    timestamp: new Date().toISOString(),
    type,
    cwd: process.cwd(),
    version: 'hosted-harness/1',
    message: {
      role: type === 'user' ? 'user' : 'model',
      parts: [{ text }],
    },
  };
}

function turn(history: ChatRecord[] = []) {
  return runHostedHarnessTextTurn({
    sessionId: randomUUID(),
    cwd: root,
    history,
    prompt: 'CURRENT_PROMPT',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
  });
}

async function setHostedToolCallLimit(limit: number) {
  const file = path.join(root, 'config', 'settings.json');
  const settings = JSON.parse(await readFile(file, 'utf8')) as {
    model: { maxToolCallsPerTurn?: number };
  };
  settings.model.maxToolCallsPerTurn = limit;
  await writeFile(file, JSON.stringify(settings));
}

function toolCapTurnInput() {
  return {
    sessionId: randomUUID(),
    cwd: root,
    history: [],
    prompt: 'CURRENT_PROMPT',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
    toolTurn: {
      declarations: async () => [
        { name: 'read_file', parameters: { type: Type.OBJECT } },
      ],
      execute: vi.fn(async (calls: ToolCallRequestInfo[]) =>
        calls.map((call) => ({
          functionResponse: {
            id: call.callId,
            name: call.name,
            response: { output: 'fixture' },
          },
        })),
      ),
      consumeResults: vi.fn(async () => undefined),
    },
  };
}

function toolCapHooks() {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  const hooks = {
    fire,
    ensureReady: vi.fn(async () => undefined),
    hasHooks: (event: HookEventName) =>
      event === HookEventName.Stop || event === HookEventName.StopFailure,
    hasCompletedOccurrence: vi.fn().mockReturnValue(false),
    getStopContinuationOccurrences: vi.fn(async () => new Set<string>()),
    setMessagesProvider: vi.fn(),
  } as unknown as HostedHookSession;
  return { hooks, fire };
}

it.each([
  {
    setting: 2,
    limit: 2,
    expectedReason: 'explicit_cap',
    expectedMessage: '`model.maxToolCallsPerTurn` (2)',
    batches: [2],
  },
  {
    setting: undefined,
    limit: 1000,
    expectedReason: 'default_cap',
    expectedMessage: 'default per-turn safety limit (1000 tool calls)',
    batches: Array<number>(20).fill(50),
  },
])(
  'reports a hosted cap stop and runs StopFailure with setting $setting',
  async ({ setting, limit, expectedReason, expectedMessage, batches }) => {
    if (setting !== undefined) await setHostedToolCallLimit(setting);
    plannedReplies = [...batches, 1, ''];
    const input = toolCapTurnInput();
    const { hooks, fire } = toolCapHooks();

    await expect(
      runHostedHarnessTextTurn({ ...input, hooks }),
    ).rejects.toMatchObject({
      code: 'loop_detected',
      detail: {
        loopType: 'turn_tool_call_cap',
        loopReason: expectedReason,
        toolCallCount: limit + 1,
        toolCallLimit: limit,
        toolCallSummary: `read_file ×${limit + 1}, 0 writes`,
      },
    });
    expect(
      input.toolTurn.execute.mock.calls.flatMap(([calls]) => calls),
    ).toHaveLength(limit);
    expect(input.toolTurn.consumeResults).toHaveBeenCalledTimes(batches.length);
    expect(
      fire.mock.calls.filter(([event]) => event === HookEventName.Stop),
    ).toHaveLength(0);
    expect(fire).toHaveBeenCalledWith(
      HookEventName.StopFailure,
      expect.any(String),
      expect.objectContaining({
        error: 'loop_detected',
        error_details: expect.stringContaining(expectedMessage),
      }),
      expect.any(AbortSignal),
      undefined,
      undefined,
      undefined,
      undefined,
    );
    const stopFailureCall = fire.mock.calls.find(
      ([event]) => event === HookEventName.StopFailure,
    );
    expect(stopFailureCall?.[2]).toMatchObject({
      error_details: expect.stringContaining(
        `Tool calls: read_file ×${limit + 1}, 0 writes.`,
      ),
    });
  },
);

it('accepts a tool-free wind-down summary when the hosted cap is crossed', async () => {
  await setHostedToolCallLimit(2);
  plannedReplies = [3, 'HANDOFF_SUMMARY'];
  const input = toolCapTurnInput();
  const { hooks, fire } = toolCapHooks();

  await expect(
    runHostedHarnessTextTurn({ ...input, hooks }),
  ).resolves.toMatchObject({
    text: 'HANDOFF_SUMMARY',
  });
  expect(input.toolTurn.execute).not.toHaveBeenCalled();
  expect(input.toolTurn.consumeResults).not.toHaveBeenCalled();
  expect(requests).toHaveLength(2);
  expect(requests[1]?.tools ?? []).toEqual([]);
  expect(JSON.stringify(requests[1]?.messages)).toContain(
    'Do not call any tools.',
  );
  expect(fire.mock.calls.some(([event]) => event === HookEventName.Stop)).toBe(
    true,
  );
});

it('resets the hosted tool call count before sending a blocking Stop hook continuation', async () => {
  await setHostedToolCallLimit(2);
  plannedReplies = [2, 'first segment', 2, 'second segment'];
  const input = toolCapTurnInput();
  const { hooks, fire } = toolCapHooks();
  let continued = false;
  fire.mockImplementation(async (event) => {
    if (event !== HookEventName.Stop || continued) return undefined;
    continued = true;
    return { decision: 'block', reason: 'Keep going.' };
  });

  await expect(
    runHostedHarnessTextTurn({ ...input, hooks }),
  ).resolves.toMatchObject({
    text: 'second segment',
  });
  expect(
    input.toolTurn.execute.mock.calls.map(([calls]) => calls.length),
  ).toEqual([2, 2]);
  expect(
    fire.mock.calls.filter(([event]) => event === HookEventName.StopFailure),
  ).toHaveLength(0);
});

it('counts a prepared replay against only the remaining allowance', async () => {
  await setHostedToolCallLimit(2);
  const input = toolCapTurnInput();
  const prepareModel = vi.fn<
    NonNullable<Parameters<typeof runHostedHarnessTextTurn>[0]['prepareModel']>
  >(async () => undefined);
  await runHostedHarnessTextTurn({ ...input, prepareModel });
  const prepared = prepareModel.mock.calls[0]?.[0];
  expect(prepared).toBeDefined();

  const resumed = toolCapTurnInput();
  const previousToolRequest = {
    ...record('assistant', ''),
    uuid: '2',
    daemonPromptId: resumed.promptId,
    message: {
      role: 'model',
      parts: [{ functionCall: { id: 'saved', name: 'read_file', args: {} } }],
    },
  };
  const previousToolResult = {
    ...record('user', ''),
    uuid: '3',
    daemonPromptId: resumed.promptId,
    type: 'tool_result' as const,
    message: {
      role: 'user',
      parts: [
        { functionResponse: { id: 'saved', name: 'read_file', response: {} } },
      ],
    },
  };
  plannedReplies = [2];
  await expect(
    runHostedHarnessTextTurn({
      ...resumed,
      history: [previousToolRequest, previousToolResult],
      committedMessageSequence: (uuid) => Number(uuid),
      resumeModel: {
        prepared,
        round: 1,
        pendingToolResults: true,
        throughSequence: 3,
      } as HostedModelRequest,
    }),
  ).rejects.toMatchObject({
    code: 'loop_detected',
    detail: { toolCallCount: 3, toolCallLimit: 2 },
  });
  expect(resumed.toolTurn.execute).not.toHaveBeenCalled();
  expect(resumed.toolTurn.consumeResults).toHaveBeenCalledOnce();
});

it('completes a real hosted no-tool text turn', async () => {
  await expect(turn()).resolves.toMatchObject({ text: 'HOSTED_TEXT_OK' });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.tools ?? []).toEqual([]);
});

it.each(['1', '0'])(
  'times a real hosted text turn up to its first model event with QWEN_SERVE_DEBUG=%s',
  async (debug) => {
    vi.stubEnv('QWEN_SERVE_DEBUG', debug);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const storeUrl = `${process.env['OPENAI_BASE_URL']}/sessions/s/transactions`;
    const receivedAt = Date.now() - 500;
    await runHostedTurnTiming('s', 'p', String(receivedAt), () =>
      runHostedHarnessTextTurn({
        sessionId: randomUUID(),
        cwd: root,
        history: [],
        prompt: 'CURRENT_PROMPT',
        promptId: randomUUID(),
        signal: AbortSignal.timeout(15_000),
        prepareModel: async () => {
          const response = await hostedTurnStoreFetch(storeUrl, {
            method: 'POST',
            body: '{}',
          });
          await response.arrayBuffer();
          return undefined;
        },
      }),
    );
    const prefix = 'qwen serve debug: Hosted Turn timing ';
    const lines = stderr.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith(prefix));
    expect(lines).toHaveLength(debug === '1' ? 1 : 0);
    if (debug === '0') return;
    const timing = JSON.parse(lines[0]!.slice(prefix.length));
    expect(timing).toMatchObject({
      sessionId: 's',
      promptId: 'p',
      receivedAt,
      store: [{ call: 'POST /transactions', ms: expect.any(Number) }],
    });
    expect(Object.keys(timing.marks)).toEqual([
      'route',
      'modelSetup',
      'configLoaded',
      'configInitialized',
      'authReady',
      'requestPrepared',
      'modelStarted',
      'firstEvent',
    ]);
    const times = Object.values<number>(timing.marks);
    expect(times[0]).toBeGreaterThanOrEqual(500);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  },
);

it('times a queued message joining a hosted turn up to the first text of the next reply', async () => {
  vi.stubEnv('QWEN_SERVE_DEBUG', '1');
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const store = async (call: string) => {
    const response = await hostedTurnStoreFetch(
      `${process.env['OPENAI_BASE_URL']}/sessions/s${call}`,
      { method: 'POST', body: '{}' },
    );
    await response.arrayBuffer();
  };
  let claims = 0;
  let claimedAt = 0;
  await runHostedTurnTiming('s', 'p', undefined, () =>
    runHostedHarnessTextTurn({
      sessionId: randomUUID(),
      cwd: root,
      history: [],
      prompt: 'CURRENT_PROMPT',
      promptId: randomUUID(),
      signal: AbortSignal.timeout(15_000),
      prepareModel: async () => {
        await store('/transactions');
        return undefined;
      },
      userMessages: {
        claim: async () => {
          // The second claim ends the first reply.
          if (++claims === 2) claimedAt = Date.now();
          await store('/user-messages:claim');
          return claims === 2
            ? [{ id: 'umsg_1:1', parts: [{ text: 'QUEUED' }], text: 'QUEUED' }]
            : [];
        },
        commit: () => store('/guidance'),
        commitAssistant: () => store('/assistant'),
      },
    }),
  );
  expect(claims).toBe(3);
  // The fixture server also answers the store calls.
  const models = requests.filter((request) => request.messages);
  expect(models).toHaveLength(2);
  expect(JSON.stringify(models[1]!.messages)).toContain('QUEUED');
  const prefix = 'qwen serve debug: Hosted guidance timing ';
  const lines = stderr.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.startsWith(prefix));
  expect(lines).toHaveLength(1);
  const timing = JSON.parse(lines[0]!.slice(prefix.length));
  expect(timing.receivedAt).toBeLessThanOrEqual(claimedAt);
  expect(Object.keys(timing.marks)).toEqual([
    'claimed',
    'assistantCommitted',
    'guidanceCommitted',
    'requestPrepared',
    'modelStarted',
    'firstEvent',
    'firstText',
  ]);
  const times = Object.values<number>(timing.marks);
  expect(times).toEqual([...times].sort((a, b) => a - b));
  expect(timing.store).toEqual(
    ['/user-messages:claim', '/assistant', '/guidance', '/transactions'].map(
      (call) => ({
        call: `POST ${call}`,
        at: expect.any(Number),
        ms: expect.any(Number),
      }),
    ),
  );
});

it('uses the real compression engine and restores its journal snapshot in the next provider request after reopening', async () => {
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const definitionRef = await resources.publish(
    'definition',
    Buffer.from('{}'),
  );
  const options = {
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'manual-transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
  };
  let managed = await openManagedSession({
    ...options,
    create: {
      definitionRef,
      rootSnapshotRef: definitionRef,
      createdBy: 'test',
    },
  });
  try {
    const promptId = randomUUID();
    for (const type of ['user', 'assistant'] as const)
      await managed.sink.write({
        ...record(type, 'RAW_BEFORE_COMPRESSION '.repeat(1_000)),
        sessionId: sessionKey.sessionId,
        daemonPromptId: promptId,
      });
    await managed.sink.write({
      ...record('user', ''),
      sessionId: sessionKey.sessionId,
      type: 'system',
      subtype: 'turn_result',
      message: undefined,
      systemPayload: {
        promptId,
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: Date.now(),
      },
    });
    const compression = new HostedContextCompression({
      session: managed,
      cwd: root,
      instructions: async () => 'Remember the requested color.',
      busy: () => false,
      hasPendingHooks: () => false,
    });
    const operationId = randomUUID();
    reply =
      '<state_snapshot><overall_goal>MANUAL_MEMORY_BLUE</overall_goal></state_snapshot>';
    promptTokens = 12_000;
    await compression.admit({ operationId, expectedCompactionRevision: 0 });
    await compression.wait();
    expect(compression.status(operationId)).toMatchObject({
      outcome: 'compressed',
    });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0])).toContain('RAW_BEFORE_COMPRESSION');
    await managed.close();
    managed = await openManagedSession({ ...options, workerId: 'replacement' });
    reply = 'HOSTED_TEXT_OK';
    promptTokens = 37;
    const result = await runHostedHarnessTextTurn({
      sessionId: sessionKey.sessionId,
      cwd: root,
      history: await managed.sink.projectModelRecords(),
      prompt: 'Use the remembered color.',
      promptId: randomUUID(),
      signal: AbortSignal.timeout(15_000),
    });
    expect(result.text).toBe('HOSTED_TEXT_OK');
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1])).toContain('MANUAL_MEMORY_BLUE');
    expect(JSON.stringify(requests[1])).not.toContain('RAW_BEFORE_COMPRESSION');
    expect(
      (await managed.sink.project()).filter(
        (entry) => entry.type === 'user' || entry.type === 'assistant',
      ),
    ).toHaveLength(2);
  } finally {
    await managed.close();
  }
}, 30_000);

it('never sends the Harness directory, even after compacting within a Turn', async () => {
  await writeFile(path.join(root, 'HARNESS_HOST_FILE'), '');
  reply =
    '<state_snapshot><overall_goal>COMPACTED</overall_goal></state_snapshot>';
  const guidance = [
    { id: randomUUID(), text: 'GUIDANCE', parts: [{ text: 'GUIDANCE' }] },
  ];
  let answered = false;
  await runHostedHarnessTextTurn({
    sessionId: randomUUID(),
    cwd: root,
    history: [
      record('user', 'RAW_BEFORE_COMPRESSION '.repeat(12_000)),
      record('assistant', 'OLD_RESPONSE'),
    ],
    prompt: 'CURRENT_PROMPT',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
    userMessages: {
      claim: async () => (answered ? guidance.splice(0) : []),
      commit: async () => {},
      commitAssistant: async () => {},
    },
    prepareModel: async () => {
      answered = true;
      return undefined;
    },
  });
  const last = JSON.stringify(requests.at(-1));
  expect(last).toContain('COMPACTED');
  expect(last).toContain('GUIDANCE');
  expect(last).not.toContain('RAW_BEFORE_COMPRESSION');
  expect(JSON.stringify(requests)).not.toContain('HARNESS_HOST_FILE');
}, 30_000);

it('persists normalized provider prompt usage with the resolved configured capacity', async () => {
  const complete = vi.fn().mockResolvedValue(undefined);
  await runHostedHarnessTextTurn({
    sessionId: randomUUID(),
    cwd: root,
    history: [],
    prompt: 'CURRENT_PROMPT',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
    modelScope: {
      bindBudget: vi.fn(),
      evaluate: vi.fn(),
      diagnosticsEnabled: false,
      beginMainAttempt: vi.fn().mockResolvedValue(complete),
    },
  });
  expect(complete).toHaveBeenCalledWith(true, [
    expect.objectContaining({
      promptTokenCount: 37,
      candidatesTokenCount: 11,
      totalTokenCount: 48,
      contextWindowSize: 65_536,
    }),
  ]);
});

it('changes the next request model and capacity while retaining Session history', async () => {
  const sessionId = randomUUID();
  const first = await runHostedHarnessTextTurn({
    sessionId,
    cwd: root,
    history: [],
    prompt: 'FIRST_MODEL_MESSAGE',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
  });
  const complete = vi.fn().mockResolvedValue(undefined);
  const result = await runHostedHarnessTextTurn({
    sessionId,
    cwd: root,
    history: [
      record('user', 'FIRST_MODEL_MESSAGE'),
      record('assistant', first.text),
    ],
    prompt: 'SECOND_MODEL_MESSAGE',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
    modelSelection: { modelId: 'definition-model', revision: 1 },
    modelScope: {
      bindBudget: vi.fn(),
      evaluate: vi.fn(),
      diagnosticsEnabled: false,
      beginMainAttempt: vi.fn().mockResolvedValue(complete),
    },
  });
  expect(result.model).toBe('definition-model');
  expect(requests.map((request) => request.model)).toEqual([
    'pr12713-fixture',
    'definition-model',
  ]);
  expect(requests[1]?.messages).toContainEqual({
    role: 'user',
    content: [{ type: 'text', text: 'FIRST_MODEL_MESSAGE' }],
  });
  expect(requests[1]?.messages).toContainEqual({
    role: 'assistant',
    content: 'HOSTED_TEXT_OK',
  });
  expect(complete).toHaveBeenCalledWith(true, [
    expect.objectContaining({
      promptTokenCount: 37,
      contextWindowSize: 32_768,
    }),
  ]);
});

it('retains real provider reasoning Parts for the next no-tool request', async () => {
  const result = await turn();
  expect(result.parts).toEqual([
    { text: 'HOSTED_REASONING_OK', thought: true },
    { text: 'HOSTED_TEXT_OK' },
  ]);
  const assistant = record('assistant', '');
  assistant.message!.parts = result.parts;
  await turn([record('user', 'OLD_PROMPT'), assistant]);
  expect(requests).toHaveLength(2);
  expect(requests[1]?.messages).toContainEqual({
    role: 'assistant',
    content: 'HOSTED_TEXT_OK',
    reasoning_content: 'HOSTED_REASONING_OK',
  });
});

it('streams real provider reasoning chunks before answer text via textDeltas', async () => {
  const events: Array<{ kind: 'thought' | 'text'; value: string }> = [];
  const textDeltas = {
    thought: vi.fn(async (value: string) => {
      events.push({ kind: 'thought', value });
    }),
    delta: vi.fn(async (value: string) => {
      events.push({ kind: 'text', value });
    }),
    flush: vi.fn(async () => undefined),
    retract: vi.fn(async () => undefined),
  };
  await expect(
    runHostedHarnessTextTurn({
      sessionId: randomUUID(),
      cwd: root,
      history: [],
      prompt: 'CURRENT_PROMPT',
      promptId: randomUUID(),
      signal: AbortSignal.timeout(15_000),
      textDeltas,
    }),
  ).resolves.toMatchObject({ text: 'HOSTED_TEXT_OK' });
  expect(events).toEqual([
    { kind: 'thought', value: 'HOSTED_REASONING_OK' },
    { kind: 'text', value: 'HOSTED_TEXT_OK' },
  ]);
});

it.each([
  [
    'unanswered turn',
    [record('user', 'OLD_UNANSWERED_PROMPT')],
    ['OLD_UNANSWERED_PROMPT'],
    [],
  ],
  [
    'two unanswered turns',
    [record('user', 'FIRST_UNANSWERED'), record('user', 'SECOND_UNANSWERED')],
    ['FIRST_UNANSWERED', 'SECOND_UNANSWERED'],
    [],
  ],
  [
    'completed turn with an empty answer',
    [record('user', 'EMPTY_ANSWER_PROMPT'), record('assistant', '')],
    ['EMPTY_ANSWER_PROMPT'],
    [],
  ],
  [
    'completed turn before an empty answer',
    [
      record('user', 'OLD_PROMPT'),
      record('assistant', 'OLD_RESPONSE'),
      record('user', 'EMPTY_ANSWER_PROMPT'),
      record('assistant', ''),
    ],
    ['EMPTY_ANSWER_PROMPT'],
    ['OLD_PROMPT', 'OLD_RESPONSE'],
  ],
  [
    'completed turn',
    [record('user', 'OLD_PROMPT'), record('assistant', 'OLD_RESPONSE')],
    [],
    ['OLD_PROMPT', 'OLD_RESPONSE'],
  ],
  [
    'completed turn following an unanswered turn',
    [
      record('user', 'OLD_UNANSWERED_PROMPT'),
      record('user', 'OLD_PROMPT'),
      record('assistant', 'OLD_RESPONSE'),
    ],
    ['OLD_UNANSWERED_PROMPT'],
    ['OLD_PROMPT', 'OLD_RESPONSE'],
  ],
  [
    'completed turn with queued guidance following an unanswered turn',
    [
      record('user', 'OLD_UNANSWERED_PROMPT'),
      record('user', 'OLD_PROMPT'),
      {
        ...record('user', 'FIRST_GUIDANCE'),
        subtype: 'mid_turn_user_message' as const,
      },
      {
        ...record('user', 'SECOND_GUIDANCE'),
        subtype: 'mid_turn_user_message' as const,
      },
      record('assistant', 'OLD_RESPONSE'),
    ],
    ['OLD_UNANSWERED_PROMPT'],
    ['OLD_PROMPT', 'FIRST_GUIDANCE', 'SECOND_GUIDANCE', 'OLD_RESPONSE'],
  ],
  [
    'completed turn with guidance after an initial answer',
    [
      record('user', 'OLD_PROMPT'),
      record('assistant', 'INITIAL_RESPONSE'),
      {
        ...record('user', 'LATE_GUIDANCE'),
        subtype: 'mid_turn_user_message' as const,
      },
      record('assistant', 'FINAL_RESPONSE'),
    ],
    [],
    ['OLD_PROMPT', 'INITIAL_RESPONSE', 'LATE_GUIDANCE', 'FINAL_RESPONSE'],
  ],
])(
  'sends the current prompt after a %s',
  async (_label, history, omitted, retained) => {
    await expect(turn(history)).resolves.toMatchObject({
      text: 'HOSTED_TEXT_OK',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools ?? []).toEqual([]);
    const lastUser = requests[0]?.messages
      .filter((m) => m.role === 'user')
      .at(-1);
    expect(JSON.stringify(lastUser?.content)).toContain('CURRENT_PROMPT');
    for (const text of omitted) {
      expect(JSON.stringify(requests[0]?.messages)).not.toContain(text);
    }
    for (const text of retained) {
      expect(JSON.stringify(requests[0]?.messages)).toContain(text);
    }
  },
);

it('sends the selected model and preserves core, agent and project instruction order on the wire', async () => {
  await runHostedHarnessTextTurn({
    sessionId: randomUUID(),
    cwd: root,
    history: [],
    prompt: 'hello',
    promptId: randomUUID(),
    signal: new AbortController().signal,
    agentDefinition: {
      agentId: `agent_${'a'.repeat(32)}`,
      revision: '1',
      digest: 'b'.repeat(64),
      model: { id: 'definition-model' },
    },
    agentInstructions: 'D8_AGENT_INSTRUCTION',
    workspaceContext: { read: () => 'D8_PROJECT_CONTEXT' },
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.model).toBe('definition-model');
  const system = JSON.stringify(
    requests[0]?.messages.find((m) => m.role === 'system')?.content,
  );
  const agent = system.indexOf('D8_AGENT_INSTRUCTION');
  expect(agent).toBeGreaterThan(100);
  expect(system.indexOf('D8_PROJECT_CONTEXT')).toBeGreaterThan(agent);
});
