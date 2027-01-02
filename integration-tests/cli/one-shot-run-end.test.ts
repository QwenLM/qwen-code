/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestRig } from '../test-helper.js';
import {
  fakeToolCall,
  isIncrementalMemoryRequest,
  startFakeOpenAIServer,
  type FakeOpenAIResponse,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

const PROMPT = 'Remember that this project uses pnpm for every script.';
const DELEGATED = 'DELEGATED-TASK';
const BACKGROUND_COMMAND =
  "echo $$ > pid; trap '' TERM; while [ ! -f go ]; do sleep 0.1; done; echo late > late.txt";

type Frame = {
  type: string;
  subtype?: string;
  is_error?: boolean;
  terminal_reason?: string;
  num_turns?: number;
  result?: string;
};

type Situation =
  | 'the model answers'
  | 'a tool runs'
  | 'a subagent works'
  | 'the run waits for a task'
  | 'a hook message was answered'
  | 'a hook starts a background command'
  | 'a Stop hook asks for another round'
  | 'a notification needs a tool'
  | 'a subagent failed'
  | 'a task reports back'
  | 'a Goal is reached'
  | 'a command runs on'
  | 'a command of a subagent runs on'
  | 'a monitor runs on'
  | 'the model stops its command'
  | 'the model stops its monitor'
  | 'a command exits before the answer'
  | 'memory is saved after the answer';

function readRun(exitCode: number | null, stdout: string, stderr: string) {
  const frames: Frame[] = stdout.startsWith('[')
    ? JSON.parse(stdout)
    : stdout.startsWith('{')
      ? stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  return {
    exitCode,
    stdout,
    stderr,
    frames,
    results: frames.filter(({ type }) => type === 'result'),
  };
}

describe('The end of a one-shot run', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;
  let child: ChildProcess | undefined;

  afterEach(async () => {
    child?.kill('SIGKILL');
    child = undefined;
    await server?.close();
    server = undefined;
    await rig.cleanup();
    vi.unstubAllEnvs();
  });

  /** Resolves once the run is in the situation, which then never ends by itself. */
  const start = async (
    situation: Situation | FakeOpenAIResponse,
    args: string[],
    {
      prompt = PROMPT,
      stdin = 'ignore',
      answer = { content: 'The answer.' },
      report = {},
    }: {
      prompt?: string;
      stdin?: 'ignore' | 'pipe' | 'tty';
      answer?: FakeOpenAIResponse;
      report?: FakeOpenAIResponse;
    } = {},
  ) => {
    rig = new TestRig();
    await rig.setup('one-shot-run-end', {
      settings: {
        memory: {
          enableManagedAutoMemory:
            situation === 'memory is saved after the answer',
        },
        ...(situation === 'a hook message was answered' ||
        situation === 'a hook starts a background command'
          ? {
              hooks: {
                SessionStart: [
                  {
                    hooks: [
                      {
                        type: 'command',
                        command: `node -e 'console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"SessionStart",initialUserMessage:"HOOK-MESSAGE"}}))'`,
                      },
                    ],
                  },
                ],
              },
            }
          : {}),
        ...(situation === 'a Stop hook asks for another round'
          ? {
              hooks: {
                Stop: [
                  {
                    hooks: [
                      {
                        type: 'command',
                        command:
                          'node -e \'console.log(JSON.stringify({decision:"block",reason:"Continue"}))\'',
                      },
                    ],
                  },
                ],
              },
            }
          : {}),
      },
    });
    const dir = realpathSync(rig.testDir!);
    let reached!: () => void;
    const inSituation = new Promise<void>((resolve) => (reached = resolve));
    const forever = () => {
      reached();
      return new Promise<FakeOpenAIResponse>(() => {});
    };
    let taskIsDone!: () => void;
    const taskFinished = new Promise<void>((resolve) => (taskIsDone = resolve));
    const finishTask = () => {
      taskIsDone();
      writeFileSync(join(dir, 'go'), '');
    };
    server = await startFakeOpenAIServer(({ body }) => {
      if (typeof situation !== 'string') return situation;
      if (isIncrementalMemoryRequest(body)) return forever();
      const messages = (body['messages'] ?? []) as Array<{
        role?: string;
        content?: unknown;
      }>;
      const text = JSON.stringify(
        messages.filter(({ role }) => role === 'user'),
      );
      const toolResults = messages.filter(({ role }) => role === 'tool');
      const answered = toolResults.length > 0;
      const delegated = text.includes(DELEGATED);
      const agent = (run_in_background: boolean) => ({
        toolCalls: [
          fakeToolCall('agent', {
            description: 'delegate',
            prompt: DELEGATED,
            subagent_type: 'general-purpose',
            run_in_background,
          }),
        ],
      });
      const startCommand = {
        toolCalls: [
          fakeToolCall('run_shell_command', {
            command: BACKGROUND_COMMAND,
            is_background: true,
          }),
        ],
      };
      const startMonitor = {
        toolCalls: [fakeToolCall('monitor', { command: BACKGROUND_COMMAND })],
      };
      switch (situation) {
        case 'the model answers':
          return {
            contentChunks: ['One ', 'two ', 'three'],
            holdAfterChunks: 2,
            holdUntil: forever().then(() => {}),
          };
        case 'a tool runs':
          return {
            toolCalls: [
              fakeToolCall('run_shell_command', {
                command: 'touch started; sleep 60',
                is_background: false,
              }),
            ],
          };
        case 'a subagent works':
          return delegated ? forever() : agent(false);
        case 'the run waits for a task':
          if (delegated) return forever();
          return answered ? { content: 'Started it.' } : agent(true);
        case 'a hook message was answered':
          return text.includes(PROMPT) ? forever() : { content: 'Hello.' };
        case 'a hook starts a background command':
          if (!text.includes(PROMPT)) {
            return answered ? { content: 'Hook reply.' } : startCommand;
          }
          if (text.includes('<task-notification>')) return report;
          finishTask();
          return answer;
        case 'a Stop hook asks for another round':
          return { content: 'The first answer.' };
        case 'a notification needs a tool':
          if (delegated) return { content: 'Done.' };
          if (text.includes('<task-notification>')) {
            return {
              toolCalls: [fakeToolCall('list_directory', { path: '.' })],
            };
          }
          return answered ? { content: 'Started it.' } : agent(true);
        case 'a task reports back':
          if (delegated) return taskFinished.then(() => ({ content: 'Done.' }));
          if (text.includes('<task-notification>')) return report;
          return answered ? { content: 'The answer.' } : agent(true);
        case 'a command of a subagent runs on':
          if (delegated) return answered ? { content: 'Done.' } : startCommand;
          if (text.includes('<task-notification>')) return report;
          return answered ? answer : agent(false);
        case 'a command runs on':
        case 'a monitor runs on':
          if (text.includes('<task-notification>')) return report;
          if (!answered) {
            return situation === 'a monitor runs on'
              ? startMonitor
              : startCommand;
          }
          reached();
          return answer;
        case 'a command exits before the answer':
          if (text.includes('<task-notification>')) return answer;
          if (!answered) return startCommand;
          if (toolResults.length === 1) finishTask();
          return toolResults.length < 20
            ? {
                toolCalls: [
                  fakeToolCall('run_shell_command', {
                    command: `sleep 0.${toolResults.length + 10}`,
                    is_background: false,
                  }),
                ],
              }
            : { content: 'No notice came.' };
        case 'the model stops its command':
        case 'the model stops its monitor':
          if (text.includes('<task-notification>')) return report;
          if (!answered) {
            return situation === 'the model stops its monitor'
              ? startMonitor
              : startCommand;
          }
          return toolResults.length > 1
            ? answer
            : {
                toolCalls: [
                  fakeToolCall('task_stop', {
                    task_id: /(bg|mon)_[0-9a-f]+/.exec(
                      JSON.stringify(toolResults),
                    )![0],
                  }),
                ],
              };
        case 'a Goal is reached':
          if (body['stream'] !== true) {
            return {
              content: '{"decision":"accept","reason":"It was given."}',
            };
          }
          return JSON.stringify(messages).includes('Checking the forecast.')
            ? {
                content: 'It is sunny.',
                toolCalls: [
                  fakeToolCall('update_goal', {
                    status: 'complete',
                    reason: 'The forecast was given.',
                  }),
                ],
              }
            : { content: 'Checking the forecast.' };
        case 'memory is saved after the answer':
          return { content: 'Noted.' };
        default:
          if (delegated) return { errorContent: 'broken upstream' };
          return answered ? forever() : agent(false);
      }
    });
    vi.stubEnv('NO_PROXY', '127.0.0.1,localhost');
    vi.stubEnv('no_proxy', '127.0.0.1,localhost');
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
    if (stdin !== 'ignore') vi.stubEnv('QWEN_CODE_NO_RELAUNCH', 'true');
    const cliArgs = [
      '-p',
      prompt,
      '--auth-type',
      'openai',
      '--model',
      'fake-model',
      '--openai-base-url',
      server.baseUrl,
      '--openai-api-key',
      'fake-key',
      ...args,
    ];
    if (stdin === 'tty') {
      const { ptyProcess, promise } = rig.runInteractive(...cliArgs);
      // The PTY combines stdout and stderr. Keep the JSONL frames.
      const ended = promise.then(({ exitCode, output }) => {
        const lines = output.split(/\r?\n/);
        return readRun(
          exitCode,
          lines.filter((line) => line.startsWith('{')).join('\n'),
          lines.filter((line) => !line.startsWith('{')).join('\n'),
        );
      });
      return {
        inSituation,
        ended,
        interrupt: (signal: NodeJS.Signals) => ptyProcess.kill(signal),
        output: () => '',
        finishTask,
      };
    }
    const processChild = spawn('node', [rig.bundlePath, '--yolo', ...cliArgs], {
      cwd: dir,
      stdio: [stdin, 'pipe', 'pipe'],
    });
    child = processChild;
    let stdout = '';
    let stderr = '';
    processChild.stdout!.on('data', (chunk) => (stdout += chunk));
    processChild.stderr!.on('data', (chunk) => (stderr += chunk));
    const ended = once(processChild, 'close').then(([exitCode]) =>
      readRun(exitCode as number | null, stdout, stderr),
    );
    if (situation === 'a tool runs') {
      void (async () => {
        while (!existsSync(join(dir, 'started'))) await delay(50);
        reached();
      })();
    }
    return {
      inSituation,
      ended,
      interrupt: (signal: NodeJS.Signals) => processChild.kill(signal),
      output: () => stdout,
      finishTask,
    };
  };

  it.each([
    ['the model answers', 'json', 'SIGINT', 1],
    ['the model answers', 'stream-json', '--max-wall-time', 1],
    ['a tool runs', 'stream-json', 'SIGTERM', 1],
    ['a subagent works', 'json', '--max-wall-time', 2],
    ['the run waits for a task', 'json', 'SIGTERM', 1],
    ['the run waits for a task', 'stream-json', 'SIGINT', 1],
    ['a hook message was answered', 'stream-json', 'SIGTERM', 2],
    ['a subagent failed', 'stream-json', 'SIGINT', 2],
  ] as const)(
    'writes its result last: %s, %s output, %s',
    async (situation, format, ending, resultCount) => {
      const args = ['--output-format', format];
      if (format === 'stream-json') args.push('--include-partial-messages');
      const timed = ending === '--max-wall-time';
      const { inSituation, ended, interrupt } = await start(
        situation,
        timed ? [...args, ending, '5s'] : args,
      );
      if (!timed) {
        await Promise.race([inSituation, ended]);
        await delay(400);
        interrupt(ending);
      }

      const { exitCode, frames, results } = await ended;
      expect(exitCode).toBe(
        { SIGINT: 130, SIGTERM: 143, '--max-wall-time': 55 }[ending],
      );
      expect(frames.at(-1)).toMatchObject({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        terminal_reason: timed ? 'budget_exceeded' : 'cancelled',
      });
      expect(results).toHaveLength(resultCount);
    },
    60_000,
  );

  it.each(['json', 'stream-json'])(
    'writes a result for the turn limit, %s output',
    async (format) => {
      const { ended } = await start(
        { toolCalls: [fakeToolCall('list_directory', { path: '.' })] },
        ['--output-format', format, '--max-session-turns', '1'],
      );
      const { exitCode, frames, results } = await ended;
      expect(exitCode).toBe(53);
      expect(frames.at(-1)).toMatchObject({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        terminal_reason: 'max_turns',
        num_turns: 1,
      });
      expect(results).toHaveLength(1);
    },
    60_000,
  );

  describe.skipIf(process.platform === 'win32')(
    'stream-json input requested on a terminal or a pipe',
    () => {
      describe.each(['tty', 'pipe'] as const)('%s stdin', (stdin) => {
        it.each([
          ['turn limit', ['--max-session-turns', '0'], 53, 'max_turns'],
          ['tool budget', ['--max-tool-calls', '0'], 55, 'budget_exceeded'],
          ['wall time', ['--max-wall-time', '5s'], 55, 'budget_exceeded'],
          ['SIGINT', [], 130, 'cancelled'],
          ['SIGTERM', [], 143, 'cancelled'],
        ] as const)(
          'keeps the input mode chosen at startup for %s',
          async (ending, flags, exitCode, terminalReason) => {
            const run = await start(
              ending === 'tool budget'
                ? {
                    toolCalls: [fakeToolCall('list_directory', { path: '.' })],
                  }
                : 'the model answers',
              [
                '--input-format',
                'stream-json',
                '--output-format',
                'stream-json',
                ...flags,
              ],
              { stdin },
            );
            if (ending === 'SIGINT' || ending === 'SIGTERM') {
              const streaming = await Promise.race([
                run.inSituation.then(() => true),
                run.ended.then(() => false),
              ]);
              expect(streaming).toBe(true);
              run.interrupt(ending);
            }
            const result = await run.ended;
            expect(result.exitCode, result.stderr).toBe(
              stdin === 'pipe' && ending === 'SIGTERM' ? 130 : exitCode,
            );
            if (stdin === 'tty') {
              expect(result.frames.at(-1)).toMatchObject({
                type: 'result',
                subtype:
                  ending === 'turn limit'
                    ? 'error_max_turns'
                    : 'error_during_execution',
                is_error: true,
                terminal_reason: terminalReason,
              });
              expect(result.results).toHaveLength(1);
            } else {
              expect(result.results).toHaveLength(0);
            }
          },
          60_000,
        );
      });
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['malformed input', 1, undefined],
    ['SIGTERM', 143, 'cancelled'],
    ['turn limit', 53, 'max_turns'],
  ] as const)(
    'writes the complete result for %s when stderr closes before stdout drains',
    async (ending, expectedCode, terminalReason) => {
      rig = new TestRig();
      await rig.setup('closed-stderr');
      const answer = 'x'.repeat(1_000_000);
      const session = ending === 'malformed input';
      const args = session
        ? ['--input-format', 'stream-json']
        : ['--include-partial-messages'];
      if (ending === 'turn limit') args.push('--max-session-turns', '1');
      let finishResponse!: () => void;
      const holdResponse = new Promise<void>((resolve) => {
        finishResponse = resolve;
      });
      server = await startFakeOpenAIServer(() => ({
        content: answer,
        ...(session ? {} : { holdAfterChunks: 1, holdUntil: holdResponse }),
        ...(ending === 'turn limit'
          ? { toolCalls: [fakeToolCall('list_directory', { path: '.' })] }
          : {}),
      }));
      const run = spawn(
        process.execPath,
        [
          rig.bundlePath,
          '--yolo',
          '-p',
          PROMPT,
          '--auth-type',
          'openai',
          '--model',
          'fake-model',
          '--openai-base-url',
          server.baseUrl,
          '--openai-api-key',
          'fake-key',
          '--output-format',
          'stream-json',
          ...args,
        ],
        {
          cwd: rig.testDir!,
          env: {
            ...process.env,
            QWEN_CODE_NO_RELAUNCH: 'true',
            NO_PROXY: '127.0.0.1,localhost',
            no_proxy: '127.0.0.1,localhost',
          },
        },
      );
      child = run;
      const ended = once(run, 'close');
      let stderr = '';
      run.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      if (!session) run.stdin.end();
      let stdout = '';
      let markPaused!: () => void;
      const paused = new Promise<void>((resolve) => {
        markPaused = resolve;
      });
      const marker = session ? '"type":"result"' : answer.slice(0, 32);
      function pauseOnAnswer() {
        if (!stdout.includes(marker)) return;
        run.stdout.pause().off('data', pauseOnAnswer);
        markPaused();
      }
      run.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      run.stdout.on('data', pauseOnAnswer);
      try {
        await Promise.race([
          paused,
          ended.then(([code]) => {
            throw new Error(
              `CLI exited with ${code} before answering: ${stderr}`,
            );
          }),
        ]);
        run.stderr.destroy();
        if (session) run.stdin.end('{broken-json\n');
        else if (ending === 'SIGTERM') run.kill('SIGTERM');
        else finishResponse();
        await delay(1_000);
        expect(run.exitCode).toBeNull();
        run.stdout.resume();
        const [exitCode] = await ended;
        expect(exitCode).toBe(expectedCode);
        expect(stdout.includes(answer)).toBe(true);
        const { frames, results } = readRun(exitCode, stdout, stderr);
        expect(results).toHaveLength(1);
        expect(frames.at(-1)).toMatchObject(
          session
            ? { type: 'result', result: answer }
            : { type: 'result', terminal_reason: terminalReason },
        );
      } finally {
        finishResponse();
      }
    },
    60_000,
  );

  it.each([
    ['a hook message was answered', 1, 0, 1],
    ['a Stop hook asks for another round', 1, 1, 1],
    ['a notification needs a tool', 3, 3, 4],
  ] as const)(
    'reports admitted turns when %s',
    async (situation, limit, numTurns, requests) => {
      const { ended } = await start(situation, [
        '--output-format',
        'stream-json',
        '--max-session-turns',
        String(limit),
      ]);
      const { exitCode, frames } = await ended;
      expect(exitCode).toBe(53);
      expect(server!.requests).toHaveLength(requests);
      expect(frames.at(-1)).toMatchObject({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        terminal_reason: 'max_turns',
        num_turns: numTurns,
      });
    },
    60_000,
  );

  it('keeps the answer when a signal ends the wait for memory work', async () => {
    const { inSituation, ended } = await start(
      'memory is saved after the answer',
      ['--output-format', 'stream-json'],
    );
    await Promise.race([inSituation, ended]);
    await delay(400);
    child!.kill('SIGTERM');
    const { exitCode, results } = await ended;
    expect(exitCode).toBe(143);
    expect(results).toMatchObject([{ is_error: false, result: 'Noted.' }]);
  }, 60_000);

  it('prints each reply when its turn ends', async () => {
    const { ended, output, finishTask } = await start(
      'a task reports back',
      [],
      { report: { content: 'A remark.' } },
    );
    await vi.waitFor(() => expect(output()).toBe('The answer.\n'), 30_000);
    finishTask();
    expect(await ended).toMatchObject({
      exitCode: 0,
      stdout: 'The answer.\nA remark.\n',
    });
  }, 60_000);

  it.each([
    'a command runs on',
    'a command of a subagent runs on',
    'a monitor runs on',
  ] as const)(
    'waits until it exits: %s',
    async (situation) => {
      const { ended, output, finishTask } = await start(situation, [], {
        report: { content: 'A remark.' },
      });
      await vi.waitFor(() => expect(output()).toBe('The answer.\n'), 30_000);
      await delay(500);
      expect(child!.exitCode).toBeNull();
      finishTask();
      expect(await ended).toMatchObject({
        exitCode: 0,
        stdout: 'The answer.\nA remark.\n',
      });
      expect(existsSync(join(rig.testDir!, 'late.txt'))).toBe(true);
    },
    60_000,
  );

  it('prints only the JSON value after a monitor reported', async () => {
    const { inSituation, ended, finishTask } = await start(
      'a monitor runs on',
      ['--json-schema', '{"type":"object"}'],
      {
        answer: { content: 'Monitor launched.' },
        report: {
          toolCalls: [fakeToolCall('structured_output', { ok: true })],
        },
      },
    );
    await Promise.race([inSituation, ended]);
    finishTask();
    expect(await ended).toMatchObject({ exitCode: 0, stdout: '{"ok":true}\n' });
  }, 60_000);

  it.each(
    (['command', 'monitor'] as const).flatMap((kind) =>
      (
        [
          ['SIGTERM', 143],
          ['--max-wall-time', 55],
          ['structured_output', 0],
          ['task_stop', 0],
        ] as const
      ).map((ending) => [kind, ...ending] as const),
    ),
  )(
    'stops a background %s: %s',
    async (kind, ending, exitCode) => {
      const args = ['--output-format', 'stream-json'];
      if (ending === '--max-wall-time') args.push(ending, '5s');
      if (ending === 'structured_output') {
        args.push('--json-schema', '{"type":"object"}');
      }
      const { inSituation, ended, interrupt } = await start(
        ending === 'task_stop'
          ? `the model stops its ${kind}`
          : `a ${kind} runs on`,
        args,
        {
          report: { content: 'A remark.' },
          ...(ending === 'structured_output' && {
            answer: { toolCalls: [fakeToolCall(ending, { ok: true })] },
          }),
        },
      );
      if (ending === 'SIGTERM') {
        await Promise.race([inSituation, ended]);
        await delay(400);
        interrupt(ending);
      }

      const run = await ended;
      expect(run.exitCode).toBe(exitCode);
      expect(
        run.frames
          .filter(
            ({ type, subtype }) =>
              type === 'result' || subtype?.startsWith('task_'),
          )
          .map(({ type, subtype }) => (type === 'result' ? type : subtype)),
      ).toEqual(['task_started', 'task_notification', 'result']);
      expect(run.stdout).not.toContain('A remark.');
      if (ending === 'structured_output') {
        expect(run.results[0]).toMatchObject({
          structured_result: { ok: true },
        });
      }
      const pid = Number(readFileSync(join(rig.testDir!, 'pid'), 'utf8'));
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
      expect(existsSync(join(rig.testDir!, 'late.txt'))).toBe(false);
    },
    60_000,
  );

  it('gives the model a notice before it answers', async () => {
    const { ended } = await start('a command exits before the answer', []);
    expect(await ended).toMatchObject({
      exitCode: 0,
      stdout: 'The answer.\n',
    });
  }, 60_000);

  it('runs the user prompt before waiting for the startup hook shell', async () => {
    const { ended } = await start(
      'a hook starts a background command',
      ['--output-format', 'json', '--max-wall-time', '15s'],
      { report: { content: 'The command finished.' } },
    );
    const run = await ended;
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain('The answer.');
    expect(run.stdout).not.toContain('Hook reply.');
    expect(existsSync(join(rig.testDir!, 'late.txt'))).toBe(true);
    expect(
      run.frames
        .filter(
          ({ type, subtype }) =>
            type === 'result' || subtype?.startsWith('task_'),
        )
        .map(({ type, subtype }) => (type === 'result' ? type : subtype)),
    ).toEqual(['task_started', 'task_notification', 'result']);
  }, 60_000);

  it('reports the startup hook shell when the prompt returns locally', async () => {
    const { ended } = await start(
      'a hook starts a background command',
      ['--output-format', 'json', '--max-wall-time', '15s'],
      { prompt: '/goal' },
    );
    const run = await ended;
    expect(run.exitCode).toBe(0);
    expect(
      run.frames
        .filter(
          ({ type, subtype }) =>
            type === 'result' || subtype?.startsWith('task_'),
        )
        .map(({ type, subtype }) => (type === 'result' ? type : subtype)),
    ).toEqual(['task_started', 'task_notification', 'result']);
  }, 60_000);

  it('prints the reply of each Goal turn', async () => {
    const { ended } = await start('a Goal is reached', [], {
      prompt: '/goal Report the weather.',
    });
    expect(await ended).toMatchObject({
      exitCode: 0,
      stdout:
        'Goal active: Report the weather.\nChecking the forecast.\nIt is sunny.\n',
    });
  }, 60_000);

  it.each([
    [
      'the value',
      { toolCalls: [fakeToolCall('structured_output', { ok: true })] },
      0,
      '{"ok":true}\n',
    ],
    ['nothing without a value', { content: 'A remark.' }, 1, ''],
  ])(
    'prints only %s with --json-schema',
    async (_, report, exitCode, stdout) => {
      const { ended, finishTask } = await start(
        'a task reports back',
        ['--json-schema', '{"type":"object"}'],
        { report },
      );
      finishTask();
      expect(await ended).toMatchObject({ exitCode, stdout });
    },
    60_000,
  );

  it('says that the model returned no text', async () => {
    const { ended } = await start({ reasoning: 'Thinking.' }, []);
    const { exitCode, stderr } = await ended;
    expect(exitCode).toBe(0);
    expect(stderr).toContain('The model returned no text.\n');
  }, 60_000);

  it('exits with 42 without a prompt', async () => {
    const { ended } = await start({ content: 'Unused.' }, [], { prompt: '' });
    const { exitCode, stderr } = await ended;
    expect(exitCode).toBe(42);
    expect(stderr).toContain('Pass a prompt with qwen -p');
    expect(server!.requests).toHaveLength(0);
  }, 60_000);
});
