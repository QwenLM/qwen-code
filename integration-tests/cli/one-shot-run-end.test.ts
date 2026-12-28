/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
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
  | 'a subagent failed'
  | 'memory is saved after the answer';

describe('The end of a one-shot run', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;
  let child: ChildProcess | undefined;

  afterEach(async () => {
    child?.kill('SIGKILL');
    await server?.close();
    server = undefined;
    await rig.cleanup();
  });

  /** Resolves once the run is in the situation, which then never ends by itself. */
  const start = async (
    situation: Situation | FakeOpenAIResponse,
    args: string[],
    prompt = PROMPT,
  ) => {
    rig = new TestRig();
    await rig.setup('one-shot-run-end', {
      settings: {
        memory: {
          enableManagedAutoMemory:
            situation === 'memory is saved after the answer',
        },
        ...(situation === 'a hook message was answered'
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
      },
    });
    const dir = realpathSync(rig.testDir!);
    let reached!: () => void;
    const inSituation = new Promise<void>((resolve) => (reached = resolve));
    const forever = () => {
      reached();
      return new Promise<FakeOpenAIResponse>(() => {});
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
      const answered = messages.some(({ role }) => role === 'tool');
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
        case 'memory is saved after the answer':
          return { content: 'Noted.' };
        default:
          if (delegated) return { errorContent: 'broken upstream' };
          return answered ? forever() : agent(false);
      }
    });
    child = spawn(
      'node',
      [
        rig.bundlePath,
        '-p',
        prompt,
        '--approval-mode',
        'yolo',
        '--auth-type',
        'openai',
        '--model',
        'fake-model',
        '--openai-base-url',
        server.baseUrl,
        '--openai-api-key',
        'fake-key',
        ...args,
      ],
      {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          QWEN_CODE_MEMORY_LOCAL: '1',
        },
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk) => (stdout += chunk));
    child.stderr!.on('data', (chunk) => (stderr += chunk));
    const ended = once(child, 'close').then(([exitCode]) => {
      const frames: Frame[] = stdout.startsWith('[')
        ? JSON.parse(stdout)
        : stdout.startsWith('{')
          ? stdout
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line))
          : [];
      return {
        exitCode: exitCode as number,
        stderr,
        frames,
        results: frames.filter(({ type }) => type === 'result'),
      };
    });
    if (situation === 'a tool runs') {
      void (async () => {
        while (!existsSync(join(dir, 'started'))) await delay(50);
        reached();
      })();
    }
    return { inSituation, ended };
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
      const { inSituation, ended } = await start(
        situation,
        timed ? [...args, ending, '5s'] : args,
      );
      if (!timed) {
        await Promise.race([inSituation, ended]);
        await delay(400);
        child!.kill(ending);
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

  it('says that the model returned no text', async () => {
    const { ended } = await start({ reasoning: 'Thinking.' }, []);
    const { exitCode, stderr } = await ended;
    expect(exitCode).toBe(0);
    expect(stderr).toContain('The model returned no text.\n');
  }, 60_000);

  it('exits with 42 without a prompt', async () => {
    const { ended } = await start({ content: 'Unused.' }, [], '');
    const { exitCode, stderr } = await ended;
    expect(exitCode).toBe(42);
    expect(stderr).toContain('Pass a prompt with qwen -p');
    expect(server!.requests).toHaveLength(0);
  }, 60_000);
});
