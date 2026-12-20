/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * An ACP session runs each scripted scenario on the event-bus kernel: each of
 * the session's rounds runs in its own `runAgentLoop` call, and the prompts
 * end as the scenario expects.
 */

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, expect, it } from 'vitest';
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
import { ACP_HOME_PREFIX, removeScratchDir } from '../scratch-dir.js';
import { approveProjectHooks } from '../project-hook-approval.js';
import { isStandaloneDateReminder } from '../helpers/date-reminder.js';

// The agent trusts a client that presents the capability it was started with.
const PRIVATE_ACP_CAPABILITY_ENV = 'QWEN_CODE_PRIVATE_ACP_CAPABILITY';
const PARENT_CAPABILITY = 'acp-agent-loop-parity-parent';

type JsonObject = Record<string, unknown>;

interface Scenario {
  name: string;
  prompts: string[];
  /** The model requests the run sends, retries included. */
  requests: number;
  /**
   * The session's rounds. A dropped stream's retry, an output-limit
   * continuation and a Stop hook's continuation stay in their round.
   */
  rounds: number;
  /**
   * Each prompt's stop reason, or the error it failed with; `end_turn` by
   * default.
   */
  stopReasons?: unknown[];
  prepare?: (rig: TestRig) => void;
  settings?: JsonObject;
  /** Answers each `session/request_permission`; allows once by default. */
  permission?: (request: JsonObject) => JsonObject;
  /**
   * How many `session/request_permission` calls the run receives; none by
   * default.
   */
  permissionRequests?: number;
  /** The `_meta` each prompt is sent with, by index. */
  promptMeta?: Array<JsonObject | undefined>;
  /**
   * The client holds the private parent capability, as the channel bridges
   * do, so the agent keeps trusted prompt metadata such as a channel mark.
   */
  trustedParent?: boolean;
  /**
   * Records the session, which a Goal needs, and waits after the prompts for
   * this many Goal turns to end.
   */
  goalTurns?: number;
  /** Waits after the prompts for this many background-notification turns to end. */
  backgroundTurns?: number;
  /** The model's reply to a request that does not stream, such as a verifier's. */
  sideReply?: (body: JsonObject) => FakeOpenAIResponse;
  /** Sends `session/cancel` once this file exists in the test directory. */
  cancelOnFile?: string;
  /**
   * The client's loop guard stops the last response as it streams, so that
   * request ends interrupted and reports no usage.
   */
  cutByLoopGuard?: boolean;
  /**
   * The model's reply to a streaming request, from its message history;
   * `index` counts this run's streaming requests, retries included.
   */
  reply: (
    messages: JsonObject[],
    dir: string,
    index: number,
  ) => FakeOpenAIResponse;
}

interface Run {
  requests: unknown[];
  /** Streaming requests that carry the client's date reminder. */
  dateReminders: number;
  updates: unknown[];
  /** Each prompt's stop reason, or the error it failed with. */
  stopReasons: unknown[];
  permissions: unknown[];
  /** How many updates had arrived when each permission request did. */
  permissionsAt: number[];
  /** The stop reason of each Goal turn, in order. */
  goalTurnEnds: unknown[];
  /** The stop reason of each background-notification turn, in order. */
  backgroundTurnEnds: unknown[];
  /** The session's rounds that ran in a `runAgentLoop` call of their own. */
  rounds: number;
  /** Those of them the event-bus kernel ran. */
  kernelRounds: number;
}

const PROMPT_TIMEOUT_MS = 60_000;

/** What the session logs for each round it runs in a `runAgentLoop` call. */
const ROUND_LOG = /round in its own runAgentLoop call \(prompt ([^)]+)\)/g;

/**
 * The session's rounds the event-bus adapter ran, matched to the session's
 * own by prompt ID. A subagent's rounds, which run on the kernel too, have
 * prompt IDs of their own.
 */
function countKernelRounds(debugLog: string): number {
  const promptIds = new Set(
    Array.from(debugLog.matchAll(ROUND_LOG), ([, promptId]) => promptId),
  );
  return Array.from(
    debugLog.matchAll(
      /\[EVENT_BUS\][^\n]* runAgentLoopOnBus started \S+ \(prompt ([^)]+)\)/g,
    ),
  ).filter(([, promptId]) => promptIds.has(promptId)).length;
}

/** The debug logs a run wrote under its runtime directory. */
function readDebugLog(runtimeDir: string): string {
  return readDebugLogs(runtimeDir);
}

/** How long the debug log must stop growing before its writes have landed. */
const DEBUG_LOG_QUIET_MS = 250;

/**
 * The CLI runs ACP behind a relaunch supervisor, so the process this test
 * signals is not the agent: the supervised child sees its input close and
 * spends its shutdown writing the debug log. Its lines are appended
 * fire-and-forget, and a round's marker can still be in flight when the
 * supervisor exits. Read the log once it has stopped growing.
 */
async function readSettledDebugLog(runtimeDir: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  let quietSince = Date.now();
  let log = readDebugLog(runtimeDir);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const next = readDebugLog(runtimeDir);
    if (next !== log) {
      log = next;
      quietSince = Date.now();
    } else if (Date.now() - quietSince >= DEBUG_LOG_QUIET_MS) {
      break;
    }
  }
  return log;
}

// A Goal's id and the record ids it cites are random in each run.
const RANDOM_ID =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

// A background task's id, its process and the run's own home directory.
const BACKGROUND_TASK_ID = /bg_[0-9a-f]{8}/g;
const PROCESS_ID = /(pid>|pid: |pid )\d+/g;
const RUN_HOME = new RegExp(`${ACP_HOME_PREFIX}[A-Za-z0-9]+`, 'g');

// Fields that differ between two runs of the same scenario.
const VOLATILE_KEYS = new Set([
  'sessionId',
  'timestamp',
  'durationMs',
  'duration_ms',
  'startedAt',
  'endedAt',
  'executionId',
  'executionDurationMs',
  'apiTimeMs',
  'createdAt',
  'updatedAt',
  'activeTimeMs',
  'setAt',
  // Holds only the plan's random id.
  'qwenTodoPlan',
]);

const toolResults = (messages: JsonObject[]) =>
  messages.filter((message) => message['role'] === 'tool').length;

const userTurns = (messages: JsonObject[]) =>
  messages.filter(
    (message) =>
      message['role'] === 'user' &&
      !JSON.stringify(message['content']).includes('<system-reminder>'),
  ).length;

/** Removes the date reminder the client adds when the date changed. */
function withoutDateReminder(content: unknown): unknown {
  return Array.isArray(content)
    ? content.filter((part) => !isStandaloneDateReminder(part))
    : content;
}

function normalize(value: unknown, dir: string, sessionId = ''): unknown {
  let text = JSON.stringify(value ?? null)
    .split(dir)
    .join('<DIR>');
  if (sessionId) text = text.split(sessionId).join('<SESSION>');
  const replaced = JSON.parse(
    text
      .replace(RANDOM_ID, '<ID>')
      .replace(BACKGROUND_TASK_ID, 'bg_<ID>')
      .replace(PROCESS_ID, '$1<PID>')
      .replace(RUN_HOME, '<HOME>')
      // Each run has its own project temp dir, so the background-shell
      // notification carries a per-run /tmp/<hash>/ path.
      .replace(/\/tmp\/[0-9a-f]{64}\//g, '/tmp/<HASH>/'),
  );
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (node && typeof node === 'object') {
      return Object.fromEntries(
        Object.entries(node as JsonObject)
          .filter(([key]) => !VOLATILE_KEYS.has(key))
          .map(([key, child]) => [key, strip(child)]),
      );
    }
    return node;
  };
  return strip(replaced);
}

const streamingMessages = (server: FakeOpenAIServer) =>
  server.requests
    .filter((request) => request.body['stream'] === true)
    .map((request) => (request.body['messages'] ?? []) as JsonObject[]);

function modelRequests(server: FakeOpenAIServer, dir: string): unknown[] {
  return streamingMessages(server).map((messages) =>
    messages
      .filter((message) => message['role'] !== 'system')
      .map(
        (message): JsonObject => ({
          ...message,
          content: withoutDateReminder(message['content']),
        }),
      )
      .filter(
        (message) =>
          !Array.isArray(message['content']) || message['content'].length > 0,
      )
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

/** Leaves out scheduled command updates and loop-specific Hook diagnostics. */
const isPromptUpdate = (update: unknown) => {
  const frame = update as JsonObject | undefined;
  const meta = frame?.['_meta'] as JsonObject | undefined;
  return (
    frame?.['sessionUpdate'] !== 'available_commands_update' &&
    meta?.['hookLifecycle'] === undefined
  );
};

/** The usage and the request end a finished response reports. */
const isResponseEnd = (update: unknown) => {
  const meta = (update as JsonObject)?.['_meta'] as JsonObject | undefined;
  return (
    meta?.['usage'] !== undefined ||
    (meta?.['executionLifecycle'] as JsonObject | undefined)?.['phase'] ===
      'ended'
  );
};

/** How a prompt fails on the scenarios' `upstream exploded` model error. */
const MODEL_ERROR = {
  error: JSON.stringify({
    code: -32603,
    message: 'Internal error',
    data: { details: 'upstream exploded' },
  }),
};

const allowOnce = () => ({
  outcome: { outcome: 'selected', optionId: 'proceed_once' },
});

(IS_CONTAINER_SANDBOX ? describe.skip : describe)(
  'ACP agent loop on the event-bus kernel',
  () => {
    async function run(scenario: Scenario): Promise<Run> {
      const rig = new TestRig();
      let server: FakeOpenAIServer | undefined;
      try {
        await rig.setup(`acp-agent-loop-parity ${scenario.name}`, {
          // The follow-up suggestion request runs after the prompt returns and
          // may or may not land before the agent stops, so leave it out.
          settings: {
            ...scenario.settings,
            ui: { enableFollowupSuggestions: false },
          },
        });
        const dir = rig.testDir!;
        scenario.prepare?.(rig);
        // Snapshot the fixture's home writes before the child can touch it.
        const homeBefore = readdirSync(join(dir, '.qwen-home')).sort();
        let streamingIndex = 0;
        server = await startFakeOpenAIServer(
          ({ body }) =>
            body['stream'] === true
              ? scenario.reply(
                  (body['messages'] ?? []) as JsonObject[],
                  dir,
                  streamingIndex++,
                )
              : (scenario.sideReply?.(body) ?? {
                  content: '{"selected_memories":[]}',
                }),
          fakeServerHostOptions(),
        );
        const noProxy = IS_CONTAINER_SANDBOX
          ? CONTAINER_SANDBOX_NO_PROXY
          : '127.0.0.1,localhost';
        const qwenHome = mkdtempSync(join(tmpdir(), ACP_HOME_PREFIX));
        // Project hooks need both authorities available: enable the trust
        // feature (the inherited rig trust store grants the workspace; no
        // trust-store file here because the request snapshot encodes this
        // directory's tree) and record the approval an interactive user
        // would give for scenarios that declare hooks.
        writeFileSync(
          join(qwenHome, 'settings.json'),
          JSON.stringify({ security: { folderTrust: { enabled: true } } }),
        );
        if (scenario.settings?.['hooks']) approveProjectHooks(qwenHome, dir);
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: server.baseUrl,
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
          NO_PROXY: noProxy,
          no_proxy: noProxy,
          QWEN_HOME: qwenHome,
          // TestRig keeps QWEN_RUNTIME_DIR inside the workspace; leaving it
          // there lets the session runtime write `tmp/<hash>` into the directory
          // each run's request snapshot encodes, so give each run its own
          // scratch runtime outside the workspace.
          QWEN_RUNTIME_DIR: qwenHome,
          // The debug log records the model rounds the session ran.
          QWEN_DEBUG_LOG_FILE: '1',
        };
        delete env[PRIVATE_ACP_CAPABILITY_ENV];
        if (scenario.trustedParent) {
          env[PRIVATE_ACP_CAPABILITY_ENV] = PARENT_CAPABILITY;
        }
        const agent = spawn(
          'node',
          [
            rig.bundlePath,
            '--acp',
            ...(scenario.goalTurns ? [] : ['--no-chat-recording']),
          ],
          {
            cwd: dir,
            stdio: ['pipe', 'pipe', 'pipe'],
            env,
          },
        );
        let stderr = '';
        agent.stderr.on('data', (chunk: Buffer) => (stderr += chunk));

        const updates: unknown[] = [];
        const goalTurnEnds: unknown[] = [];
        const backgroundTurnEnds: unknown[] = [];
        const permissions: unknown[] = [];
        const permissionsAt: number[] = [];
        const pending = new Map<
          number,
          { resolve: (value: unknown) => void; reject: (error: Error) => void }
        >();
        let nextId = 1;
        const send = (message: JsonObject) =>
          agent.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`,
          );
        const request = (method: string, params: unknown) =>
          new Promise<unknown>((resolve, reject) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(
                new Error(
                  `${method} timed out\n${stderr.trimEnd().slice(-800)}`,
                ),
              );
            }, PROMPT_TIMEOUT_MS);
            pending.set(id, {
              resolve: (value) => {
                clearTimeout(timer);
                resolve(value);
              },
              reject: (error) => {
                clearTimeout(timer);
                reject(error);
              },
            });
            send({ id, method, params });
          });
        agent.once('close', (code) => {
          for (const waiter of pending.values()) {
            waiter.reject(
              new Error(
                `agent exited with ${code}\n${stderr.trimEnd().slice(-800)}`,
              ),
            );
          }
          pending.clear();
        });
        createInterface({ input: agent.stdout }).on('line', (line) => {
          if (!line.trim().startsWith('{')) return;
          const message = JSON.parse(line) as JsonObject;
          const id = message['id'];
          const method = message['method'];
          const params = message['params'] as JsonObject | undefined;
          if (typeof id === 'number' && method === undefined) {
            const waiter = pending.get(id);
            pending.delete(id);
            if (message['error']) {
              waiter?.reject(new Error(JSON.stringify(message['error'])));
            } else {
              waiter?.resolve(message['result']);
            }
            return;
          }
          if (method === 'session/update') {
            updates.push(params?.['update']);
            return;
          }
          if (
            method === '_qwencode/end_turn' &&
            params?.['source'] === 'goal'
          ) {
            goalTurnEnds.push(params['reason']);
            return;
          }
          if (
            method === '_qwencode/end_turn' &&
            params?.['source'] === 'background_notification'
          ) {
            backgroundTurnEnds.push(params['reason']);
            return;
          }
          if (typeof id !== 'number' || typeof method !== 'string') return;
          if (method === 'session/request_permission') {
            permissions.push(params?.['toolCall']);
            permissionsAt.push(updates.filter(isPromptUpdate).length);
            send({
              id,
              result: (scenario.permission ?? allowOnce)(params ?? {}),
            });
          } else if (method === 'fs/read_text_file') {
            try {
              send({
                id,
                result: {
                  content: readFileSync(String(params?.['path']), 'utf8'),
                },
              });
            } catch (error) {
              send({ id, error: { code: -32000, message: String(error) } });
            }
          } else if (method === 'craft/claimTodoStopGuardContinuation') {
            send({ id, result: { claimed: true, hasQueuedPrompt: false } });
          } else if (method === 'craft/drainMidTurnQueue') {
            send({ id, result: { messages: [], hasQueuedPrompt: false } });
          } else if (method === 'fs/write_text_file') {
            writeFileSync(
              String(params?.['path']),
              String(params?.['content'] ?? ''),
              'utf8',
            );
            send({ id, result: null });
          } else {
            send({ id, error: { code: -32601, message: 'Method not found' } });
          }
        });

        const stopReasons: unknown[] = [];
        let sessionId = '';
        let debugLog = '';
        try {
          await request('initialize', {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: true, writeTextFile: true },
            },
            ...(scenario.trustedParent && {
              _meta: {
                'qwen-code/private-parent-capability': PARENT_CAPABILITY,
              },
            }),
          });
          await request('authenticate', { methodId: 'openai' });
          ({ sessionId } = (await request('session/new', {
            cwd: dir,
            mcpServers: [],
          })) as { sessionId: string });
          for (const [promptIndex, text] of scenario.prompts.entries()) {
            let settled = false;
            const cancelFile = scenario.cancelOnFile;
            if (cancelFile) {
              void (async () => {
                while (!settled && !existsSync(join(dir, cancelFile))) {
                  await new Promise((resolve) => setTimeout(resolve, 50));
                }
                if (!settled)
                  send({ method: 'session/cancel', params: { sessionId } });
              })();
            }
            try {
              const result = (await request('session/prompt', {
                sessionId,
                prompt: [{ type: 'text', text }],
                ...(scenario.promptMeta?.[promptIndex] && {
                  _meta: scenario.promptMeta[promptIndex],
                }),
              })) as JsonObject;
              stopReasons.push(result['stopReason']);
            } catch (error) {
              stopReasons.push({ error: (error as Error).message });
            } finally {
              settled = true;
            }
          }
          const goalDeadline = Date.now() + PROMPT_TIMEOUT_MS;
          while (
            (goalTurnEnds.length < (scenario.goalTurns ?? 0) ||
              backgroundTurnEnds.length < (scenario.backgroundTurns ?? 0)) &&
            Date.now() < goalDeadline
          ) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          // Every round has logged its marker; let those writes land first.
          debugLog = await readSettledDebugLog(qwenHome);
        } finally {
          agent.kill();
          await new Promise((resolve) => {
            if (agent.exitCode !== null || agent.signalCode) resolve(undefined);
            else agent.once('exit', resolve);
          });
          // Keep the runtime state for post-mortem whenever TestRig.cleanup()
          // keeps the test directory, which it decides by truthiness.
          if (!process.env['KEEP_OUTPUT']) {
            await removeScratchDir(qwenHome);
          }
        }
        // The scratch runtime keeps the session runtime's `tmp/<hash>` and
        // `usage/` out of the workspace. Comparing against the pre-run listing
        // avoids copying TestRig's seeded names, and a leak fails here.
        expect(readdirSync(join(dir, '.qwen-home')).sort()).toEqual(homeBefore);
        return {
          requests: modelRequests(server, dir),
          dateReminders: streamingMessages(server).filter((messages) =>
            messages.some(
              (message) =>
                Array.isArray(message['content']) &&
                message['content'].some(isStandaloneDateReminder),
            ),
          ).length,
          updates: updates
            .filter(isPromptUpdate)
            .map((update) => normalize(update, dir, sessionId)),
          stopReasons: stopReasons.map((reason) =>
            normalize(reason, dir, sessionId),
          ),
          permissions: permissions.map((call) =>
            normalize(call, dir, sessionId),
          ),
          permissionsAt,
          goalTurnEnds,
          backgroundTurnEnds,
          rounds: (debugLog.match(ROUND_LOG) ?? []).length,
          kernelRounds: countKernelRounds(debugLog),
        };
      } finally {
        await server?.close();
        await rig.cleanup();
      }
    }

    /** Runs `scenario` and checks that the kernel ran each of its rounds. */
    async function runRounds(scenario: Scenario): Promise<Run> {
      const result = await run(scenario);
      const dump = process.env['ACP_PARITY_DUMP'];
      if (dump) {
        const slug = scenario.name.replace(/[^a-z0-9]+/gi, '-');
        writeFileSync(
          join(dump, `${slug}.json`),
          JSON.stringify(result, null, 1),
        );
      }
      expect(result.requests).toHaveLength(scenario.requests);
      expect(result.stopReasons).toEqual(
        scenario.stopReasons ?? scenario.prompts.map(() => 'end_turn'),
      );
      expect(result.permissions).toHaveLength(scenario.permissionRequests ?? 0);
      // Each of the session's rounds runs in its own `runAgentLoop` call on
      // the kernel.
      expect(result.rounds).toBe(scenario.rounds);
      expect(result.kernelRounds).toBe(result.rounds);
      return result;
    }

    const read = (file: string, id: string) =>
      fakeToolCall('read_file', { file_path: file }, id);
    const write = (file: string, content: string, id: string) =>
      fakeToolCall('write_file', { file_path: file, content }, id);
    const hooks = (event: string, script: string) => ({
      [event]: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: `node ${script}` }],
        },
      ],
    });

    const scenarios: Scenario[] = [
      {
        name: 'plain text',
        prompts: ['Say hello.'],
        requests: 1,
        rounds: 1,
        reply: () => ({ content: 'Hello there.' }),
      },
      {
        name: 'streamed text and a thought',
        prompts: ['Think, then answer.'],
        requests: 1,
        rounds: 1,
        reply: () => ({
          reasoningChunks: ['Weighing ', 'the options.'],
          contentChunks: ['Hel', 'lo ', 'there.'],
          usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 },
        }),
      },
      {
        name: 'one tool',
        prompts: ['Read the readme.'],
        requests: 2,
        rounds: 2,
        prepare: (r) => r.createFile('readme.txt', 'readme body\n'),
        reply: (messages, dir) =>
          toolResults(messages) === 0
            ? { toolCalls: [read(join(dir, 'readme.txt'), 'call_read')] }
            : { content: 'It says readme body.' },
      },
      {
        name: 'two reads in one response',
        prompts: ['Read both files.'],
        requests: 2,
        rounds: 2,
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
        name: 'reads past the per-turn tool-call cap',
        prompts: ['Read the files one by one.'],
        requests: 3,
        rounds: 3,
        stopReasons: [
          { error: expect.stringContaining('"loopType":"turn_tool_call_cap"') },
        ],
        cutByLoopGuard: true,
        settings: { model: { maxToolCallsPerTurn: 2 } },
        prepare: (r) => {
          r.createFile('a.txt', 'alpha\n');
          r.createFile('b.txt', 'beta\n');
          r.createFile('c.txt', 'gamma\n');
        },
        reply: (messages, dir) => {
          const done = toolResults(messages);
          return done < 3
            ? {
                toolCalls: [
                  read(join(dir, `${'abc'[done]}.txt`), `call_${done}`),
                ],
              }
            : { content: 'All read.' };
        },
      },
      {
        name: 'an approved write between reads',
        prompts: ['Read, write, read.'],
        requests: 2,
        rounds: 2,
        permissionRequests: 1,
        settings: { tools: { approvalMode: 'default' } },
        prepare: (r) => r.createFile('in.txt', 'input\n'),
        reply: (messages, dir) =>
          toolResults(messages) === 0
            ? {
                toolCalls: [
                  read(join(dir, 'in.txt'), 'call_in'),
                  write(join(dir, 'out.txt'), 'written\n', 'call_write'),
                  read(join(dir, 'out.txt'), 'call_out'),
                ],
              }
            : { content: 'Done.' },
      },
      {
        name: 'a denied write',
        prompts: ['Write the file.'],
        requests: 1,
        rounds: 1,
        permissionRequests: 1,
        settings: { tools: { approvalMode: 'default' } },
        permission: () => ({ outcome: { outcome: 'cancelled' } }),
        reply: (messages, dir) =>
          toolResults(messages) === 0
            ? { toolCalls: [write(join(dir, 'out.txt'), 'no\n', 'call_no')] }
            : { content: 'Understood.' },
      },
      {
        name: 'an edit cut off by the output limit',
        prompts: ['Write the notes.'],
        requests: 3,
        rounds: 2,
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
        name: 'a stream that drops and is retried',
        prompts: ['Tell me a story.'],
        requests: 2,
        rounds: 1,
        reply: (_messages, _dir, index) =>
          index === 0
            ? {
                contentChunks: ['Once ', 'upon'],
                disconnectAfterContentChunks: 1,
              }
            : { contentChunks: ['Once ', 'upon a time.'] },
      },
      {
        name: 'two prompts in one session',
        prompts: ['First question.', 'Second question.'],
        requests: 2,
        rounds: 2,
        reply: (messages) => ({ content: `Answer ${userTurns(messages)}.` }),
      },
      {
        name: 'a retry after a model error',
        prompts: ['Answer, please.', 'Answer, please.'],
        requests: 2,
        rounds: 2,
        stopReasons: [MODEL_ERROR, 'end_turn'],
        // The client retries the prompt the error ended.
        promptMeta: [undefined, { 'qwen.daemon.retry': true }],
        reply: (_messages, _dir, index) =>
          index === 0
            ? { errorContent: 'upstream exploded' }
            : { content: 'Here is the answer.' },
      },
      {
        name: 'a retry that fails again',
        prompts: ['Answer, please.', 'Answer, please.', 'Answer, please.'],
        requests: 3,
        rounds: 3,
        stopReasons: [MODEL_ERROR, MODEL_ERROR, 'end_turn'],
        // The second error comes after the retry's request reached history.
        promptMeta: [
          undefined,
          { 'qwen.daemon.retry': true },
          { 'qwen.daemon.retry': true },
        ],
        reply: (_messages, _dir, index) =>
          index < 2
            ? { errorContent: 'upstream exploded' }
            : { content: 'Here is the answer.' },
      },
      {
        name: 'a channel prompt that reads a file',
        prompts: ['Read the readme.'],
        requests: 2,
        rounds: 2,
        promptMeta: [{ 'qwen.channel.prompt': true }],
        trustedParent: true,
        prepare: (r) => r.createFile('readme.txt', 'readme body\n'),
        reply: (messages, dir) =>
          toolResults(messages) === 0
            ? { toolCalls: [read(join(dir, 'readme.txt'), 'call_read')] }
            : { content: 'It says readme body.' },
      },
      {
        name: 'a Goal its second continuation completes',
        prompts: ['/goal Report the weather.'],
        requests: 2,
        rounds: 2,
        goalTurns: 2,
        // The first continuation stops on its own; the second proposes that
        // the Goal is complete, which ends its turn for the verifier.
        reply: (_messages, _dir, index) =>
          index === 0
            ? { content: 'Checking the forecast.' }
            : {
                toolCalls: [
                  fakeToolCall(
                    'update_goal',
                    { status: 'complete', reason: 'The forecast is sunny.' },
                    'call_goal',
                  ),
                ],
              },
        sideReply: () => ({
          content: '{"decision":"accept","reason":"The forecast was given."}',
        }),
      },
      {
        name: 'a background shell whose result starts a notification turn',
        prompts: ['Run the job in the background.'],
        requests: 3,
        rounds: 3,
        permissionRequests: 1,
        backgroundTurns: 1,
        // The job outlasts the prompt, so its result starts a turn of its
        // own.
        reply: (_messages, _dir, index) =>
          index === 0
            ? {
                toolCalls: [
                  fakeToolCall(
                    'run_shell_command',
                    {
                      command: 'sleep 2; echo job done',
                      description: 'Run the job',
                      is_background: true,
                    },
                    'call_job',
                  ),
                ],
              }
            : index === 1
              ? { content: 'The job is running.' }
              : { content: 'The job is done.' },
      },
      {
        name: 'a model error',
        prompts: ['Fail please.'],
        requests: 1,
        rounds: 1,
        stopReasons: [MODEL_ERROR],
        reply: () => ({ errorContent: 'upstream exploded' }),
      },
      {
        name: 'a UserPromptSubmit hook that blocks',
        prompts: ['Do the blocked thing.'],
        requests: 0,
        rounds: 1,
        settings: { hooks: hooks('UserPromptSubmit', 'block-prompt.mjs') },
        prepare: (r) =>
          r.createFile(
            'block-prompt.mjs',
            "process.stdout.write(JSON.stringify({ decision: 'block', reason: 'not today' }));\n",
          ),
        reply: () => ({ content: 'Should not be asked.' }),
      },
      {
        name: 'a Stop hook that blocks once',
        prompts: ['Answer, then keep going once.'],
        requests: 2,
        rounds: 1,
        settings: { hooks: hooks('Stop', 'stop-once.mjs') },
        prepare: (r) =>
          r.createFile(
            'stop-once.mjs',
            [
              "import { existsSync, writeFileSync } from 'node:fs';",
              "const marker = 'stop-hook-fired';",
              'if (existsSync(marker)) process.stdout.write("{}");',
              'else {',
              "  writeFileSync(marker, '');",
              "  process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Add a closing line.' }));",
              '}',
              '',
            ].join('\n'),
          ),
        reply: (messages) => ({ content: `Reply ${userTurns(messages)}.` }),
      },
      {
        name: 'the Todo Stop Guard continuing past unfinished todos',
        prompts: ['Plan it, then stop.'],
        requests: 4,
        rounds: 2,
        settings: {
          experimental: { todoStopGuard: true },
          tools: { todoWrite: { enabled: true } },
        },
        reply: (messages) =>
          toolResults(messages) === 0
            ? {
                toolCalls: [
                  fakeToolCall(
                    'todo_write',
                    {
                      todos: [
                        {
                          id: '1',
                          content: 'finish the task',
                          status: 'pending',
                        },
                      ],
                    },
                    'call_todo',
                  ),
                ],
              }
            : { content: `Reply ${userTurns(messages)}.` },
      },
      {
        name: 'a Stop hook that blocks up to the cap',
        prompts: ['Answer, then keep going.'],
        requests: 2,
        rounds: 1,
        settings: {
          hooks: hooks('Stop', 'stop-always.mjs'),
          stopHookBlockingCap: 2,
        },
        prepare: (r) =>
          r.createFile(
            'stop-always.mjs',
            "process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Keep going.' }));\n",
          ),
        reply: (messages) => ({ content: `Reply ${userTurns(messages)}.` }),
      },
    ];

    it.each(scenarios.map((scenario) => [scenario.name, scenario] as const))(
      '%s',
      async (_name, scenario) => {
        const result = await runRounds(scenario);

        expect(result.backgroundTurnEnds).toHaveLength(
          scenario.backgroundTurns ?? 0,
        );
        if (scenario.goalTurns) {
          expect(result.goalTurnEnds).toHaveLength(scenario.goalTurns);
        }
        if (scenario.cutByLoopGuard) {
          const lastEnd = result.updates.findLast(isResponseEnd) as JsonObject;
          expect(
            (
              (lastEnd['_meta'] as JsonObject)[
                'executionLifecycle'
              ] as JsonObject
            )['outcome'],
          ).toBe('interrupted');
        }
      },
      120_000,
    );

    it("runs a background result that arrives during a Goal turn as the Goal's next turn", async () => {
      // The test directories whose result reached the model.
      const answered = new Set<string>();
      const scenario: Scenario = {
        name: 'a background result during a Goal',
        prompts: ['/goal Run the job, then report it.'],
        requests: 4,
        rounds: 4,
        permissionRequests: 1,
        // The first two continuations; the result's turn completes the Goal.
        goalTurns: 2,
        backgroundTurns: 1,
        reply: (messages, dir, index) => {
          const last = messages.at(-1);
          if (index === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'run_shell_command',
                  {
                    command:
                      'while [ ! -f go ]; do sleep 0.1; done; echo job done; touch done',
                    description: 'Run the job',
                    is_background: true,
                  },
                  'call_job',
                ),
              ],
            };
          }
          if (last?.['role'] === 'tool')
            return { content: 'The job is running.' };
          if (JSON.stringify(last).includes('<task-notification>')) {
            answered.add(dir);
            return {
              toolCalls: [
                fakeToolCall(
                  'update_goal',
                  { status: 'complete', reason: 'The job is done.' },
                  'call_goal',
                ),
              ],
            };
          }
          // The job ends while this continuation streams, so its result
          // arrives while the Goal owns the model.
          writeFileSync(join(dir, 'go'), '');
          return {
            content: 'Still waiting.',
            holdAfterChunks: 1,
            holdUntil: new Promise<void>((resolve) => {
              const poll = setInterval(() => {
                if (!existsSync(join(dir, 'done'))) return;
                clearInterval(poll);
                setTimeout(resolve, 2000);
              }, 50);
            }),
          };
        },
        sideReply: () => ({
          content: '{"decision":"accept","reason":"The job was reported."}',
        }),
      };

      const result = await runRounds(scenario);

      expect(JSON.stringify(result.updates)).not.toContain('exact turn permit');
      expect(result.backgroundTurnEnds).toEqual(['end_turn']);
      expect(result.goalTurnEnds).toHaveLength(2);
      // The result's turn holds the Goal's permit, so update_goal accepts the
      // completion there.
      const goalCall = result.updates.filter(
        (update) => (update as JsonObject)['toolCallId'] === 'call_goal',
      );
      expect(goalCall.at(-1)).toMatchObject({ status: 'completed' });
      expect(answered.size).toBe(1);
    }, 120_000);

    it('asks for every approval of a batch before running any of its calls, as other surfaces do', async () => {
      const result = await runRounds(
        scenarios.find(
          ({ name }) => name === 'an approved write between reads',
        )!,
      );
      const started = result.updates.findIndex(
        (update) =>
          (update as JsonObject)['toolCallId'] === 'call_in' &&
          (update as JsonObject)['status'] === 'in_progress',
      );

      expect(result.permissionsAt[0]).toBeLessThanOrEqual(started);
    }, 120_000);

    it('runs UserPromptSubmit once per new message across tool-result requests', async () => {
      const submitCalls: number[] = [];
      const postCalls: number[] = [];
      const results: number[] = [];
      const scenario: Scenario = {
        name: 'UserPromptSubmit on new messages',
        prompts: ['Read the two files.', 'Summarize them.'],
        requests: 4,
        rounds: 4,
        settings: {
          hooks: {
            ...hooks('UserPromptSubmit', 'count-prompts.mjs'),
            ...hooks('PostToolUse', 'count-tools.mjs'),
          },
        },
        prepare: (r) => {
          r.createFile('first.txt', 'first body\n');
          r.createFile('second.txt', 'second body\n');
          for (const name of ['prompts', 'tools']) {
            r.createFile(`${name}.log`, '');
            r.createFile(
              `count-${name}.mjs`,
              [
                "import { appendFileSync } from 'node:fs';",
                `appendFileSync('${name}.log', 'x');`,
                'process.stdout.write("{}");',
                '',
              ].join('\n'),
            );
          }
        },
        reply: (messages, dir, index) => {
          submitCalls.push(
            readFileSync(join(dir, 'prompts.log'), 'utf8').length,
          );
          postCalls.push(readFileSync(join(dir, 'tools.log'), 'utf8').length);
          results.push(toolResults(messages));
          if (index === 0)
            return { toolCalls: [read(join(dir, 'first.txt'), 'call_first')] };
          if (index === 1)
            return {
              toolCalls: [read(join(dir, 'second.txt'), 'call_second')],
            };
          return { content: 'Both files were read.' };
        },
      };

      await runRounds(scenario);

      expect(submitCalls).toEqual([1, 1, 1, 2]);
      expect(postCalls).toEqual([0, 1, 2, 2]);
      expect(results).toEqual(postCalls);
    }, 120_000);

    it('cancels a fresh request whose UserPromptSubmit hook is still running', async () => {
      const scenario: Scenario = {
        name: 'cancel during user prompt admission',
        prompts: ['Read the readme.'],
        requests: 0,
        rounds: 0,
        settings: { hooks: hooks('UserPromptSubmit', 'slow-hook.mjs') },
        cancelOnFile: 'hook-waiting',
        prepare: (r) => {
          r.createFile(
            'slow-hook.mjs',
            [
              "import { writeFileSync } from 'node:fs';",
              "writeFileSync('hook-waiting', '');",
              'await new Promise((resolve) => setTimeout(resolve, 45_000));',
              'process.stdout.write("{}");',
              '',
            ].join('\n'),
          );
        },
        reply: () => ({ content: 'Model request was not expected.' }),
      };

      const started = Date.now();
      const result = await run(scenario);
      expect(result.stopReasons).toEqual(['cancelled']);
      expect(result.requests).toHaveLength(0);
      expect(result.permissions).toHaveLength(0);
      expect(result.rounds).toBe(scenario.rounds);
      expect(Date.now() - started).toBeLessThan(30_000);
    }, 120_000);

    it("blocks a write in plan mode with the scheduler's notice, as other surfaces do", async () => {
      const written: boolean[] = [];
      const result = await runRounds({
        name: 'a write in plan mode',
        prompts: ['Write the file.'],
        requests: 2,
        rounds: 2,
        settings: { tools: { approvalMode: 'plan' } },
        reply: (messages, dir) => {
          if (toolResults(messages) === 0)
            return {
              toolCalls: [write(join(dir, 'out.txt'), 'no\n', 'call_no')],
            };
          // The batch has settled by the time its results are sent back.
          written.push(existsSync(join(dir, 'out.txt')));
          return { content: 'Understood.' };
        },
      });
      // The notice is the text of the blocked call's failed update.
      const failed = result.updates.filter(
        (update) =>
          (update as JsonObject)['toolCallId'] === 'call_no' &&
          (update as JsonObject)['status'] === 'failed',
      ) as JsonObject[];
      expect(failed).toHaveLength(1);
      const content = failed[0]['content'] as JsonObject[];
      expect(content).toHaveLength(1);
      const notice = (content[0]['content'] as JsonObject)['text'] as string;

      expect(notice).toMatch(
        /^Tool blocked by plan mode: "write_file" is not a read-only tool\. .*call exit_plan_mode/,
      );
      // The write is blocked before it runs, and nothing is asked.
      expect(result.permissions).toEqual([]);
      // The model gets the notice as the call's result.
      expect(JSON.stringify(result.requests[1])).toContain(
        JSON.stringify(notice),
      );
      // The batch settled before its results went back, without the write.
      expect(written).toEqual([false]);
    }, 120_000);

    it('adds no date reminder to a first prompt, as other surfaces do', async () => {
      // The startup context already carries today's date; the client adds a
      // reminder only once the date changes.
      const result = await runRounds({
        name: 'date reminder',
        prompts: ['Say hello.'],
        requests: 1,
        rounds: 1,
        reply: () => ({ content: 'Hello there.' }),
      });

      expect(result.dateReminders).toBe(0);
    }, 120_000);
  },
);
