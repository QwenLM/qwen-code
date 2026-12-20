/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Headless runs against a gateway that cuts every stream of the turn: the
 * mid-stream retry keys of `model.generationConfig` decide how many replays
 * or continuations the turn gets and how long each one waits.
 */

import { spawn } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  readDebugLogs,
  TestRig,
} from '../test-helper.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIResponse,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

type JsonObject = Record<string, unknown>;

/** A log entry's fields, as the debug log prints them. */
type Logged = Record<string, string>;

interface Run {
  /** The turn's streaming model requests: the first one and one per retry. */
  requests: number;
  /** Every retry the turn scheduled, in order. */
  scheduled: Logged[];
  /** What the turn recorded when it stopped retrying. */
  givenUp: Logged[];
  /** The end of the debug log and of the run's output, for a failure. */
  evidence: string;
}

interface Scenario {
  name: string;
  /** `model.generationConfig` in the project settings; unset for the defaults. */
  generationConfig?: JsonObject;
  reply: FakeOpenAIResponse;
  /** A replay retries a stream cut before any output; a continuation resumes
   * a stream cut after a content delta. */
  kind: 'replay' | 'continuation';
  retries: number;
  /** The range every recorded delay must fall in. */
  delays?: [min: number, max: number];
}

/** The gateway dies after the reasoning deltas, before the answer starts. */
const CUT_BEFORE_OUTPUT: FakeOpenAIResponse = {
  reasoningChunks: ['The reader considers the question.'],
  contentChunks: ['A reader ', 'answers.'],
  disconnectBeforeOutput: true,
  disconnectDelayMs: 300,
};

/** The gateway dies once the first content delta is on the wire. */
const CUT_AFTER_FIRST_DELTA: FakeOpenAIResponse = {
  contentChunks: ['A reader ', 'answers.'],
  disconnectAfterContentChunks: 1,
};

const FAST_DELAYS = {
  streamRetryInitialDelayMs: 1,
  streamRetryMaxDelayMs: 1,
};

const SCHEDULED = [
  'Transport stream retry scheduled',
  'Transport stream continuation scheduled',
];
const GIVEN_UP = 'Transport stream retry not taken';

const LOG_ENTRY_START = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[/;

/** The fields of each log entry whose text carries `message`. */
function logEntries(log: string, message: string): Logged[] {
  const entries: Logged[] = [];
  let current: string[] = [];
  const flush = () => {
    const text = current.join('\n');
    current = [];
    if (!text.includes(message)) return;
    const fields: Logged = {};
    for (const match of text.matchAll(/(\w+): ('[^']*'|[-\w.]+)/g)) {
      fields[match[1]] = match[2];
    }
    entries.push(fields);
  };
  for (const line of log.split('\n')) {
    if (LOG_ENTRY_START.test(line)) flush();
    current.push(line);
  }
  flush();
  return entries;
}

describe('mid-stream retry budgets from settings', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    vi.unstubAllEnvs();
    await rig?.cleanup();
  });

  async function check(scenario: Scenario): Promise<void> {
    const noProxy = IS_CONTAINER_SANDBOX
      ? CONTAINER_SANDBOX_NO_PROXY
      : '127.0.0.1,localhost';
    vi.stubEnv('NO_PROXY', noProxy);
    vi.stubEnv('no_proxy', noProxy);
    rig = new TestRig();
    await rig.setup(`stream retry budget ${scenario.name}`, {
      settings: scenario.generationConfig
        ? { model: { generationConfig: scenario.generationConfig } }
        : {},
    });
    const dir = rig.testDir!;
    server = await startFakeOpenAIServer(
      ({ body }) =>
        body['stream'] === true
          ? scenario.reply
          : { content: '{"selected_memories":[]}' },
      fakeServerHostOptions(),
    );
    const runtimeDir = `${dir}-runtime`;
    rmSync(runtimeDir, { recursive: true, force: true });
    cpSync(join(dir, '.qwen-home'), runtimeDir, { recursive: true });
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
        'fake-model',
        '--openai-base-url',
        server.baseUrl,
        '--openai-api-key',
        'fake-key',
      ],
      {
        cwd: dir,
        stdio: 'pipe',
        env: {
          ...process.env,
          QWEN_DEBUG_LOG_FILE: '1',
          QWEN_HOME: runtimeDir,
          QWEN_RUNTIME_DIR: runtimeDir,
        },
      },
    );
    child.stdin.end();
    let output = '';
    child.stdout.on('data', (data: Buffer) => (output += data));
    child.stderr.on('data', (data: Buffer) => (output += data));
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 90_000);
      child.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    const log = readDebugLogs(runtimeDir);
    const run: Run = {
      requests: server.requests.filter(
        (request) => request.body['stream'] === true,
      ).length,
      scheduled: SCHEDULED.flatMap((message) => logEntries(log, message)).sort(
        (a, b) => Number(a['attempt']) - Number(b['attempt']),
      ),
      givenUp: logEntries(log, GIVEN_UP),
      evidence: `${log.slice(-3000)}\n${output.slice(-1500)}`,
    };
    const because = `debug log and output:\n${run.evidence}`;
    const decision = scenario.kind === 'replay' ? 'retry' : 'continue';
    const attempts =
      scenario.kind === 'replay' ? 'attempts' : 'continuationAttempts';
    const budget =
      scenario.kind === 'replay' ? 'maxRetries' : 'maxContinuationRetries';

    expect(run.requests, because).toBe(scenario.retries + 1);
    expect(
      run.scheduled.map((retry) => [
        retry['retryDecision'],
        retry['attempt'],
        retry['maxRetries'],
      ]),
      because,
    ).toEqual(
      Array.from({ length: scenario.retries }, (_, index) => [
        `'${decision}'`,
        String(index + 1),
        String(scenario.retries),
      ]),
    );
    for (const retry of run.scheduled) {
      const delay = Number(retry['retryDelayMs']);
      expect(delay, because).toBeGreaterThanOrEqual(scenario.delays?.[0] ?? 0);
      expect(delay, because).toBeLessThanOrEqual(
        scenario.delays?.[1] ?? 60_000,
      );
    }
    expect(run.givenUp.length, because).toBe(1);
    // A replay budget that runs out is "exhausted"; a continuation that runs
    // out leaves the cut after delivered content, which is never replayed.
    expect(run.givenUp[0]['retryDecision'], because).toBe(
      scenario.kind === 'replay' ? "'exhausted'" : "'skipped_after_content'",
    );
    expect(run.givenUp[0][attempts], because).toBe(String(scenario.retries));
    expect(run.givenUp[0][budget], because).toBe(String(scenario.retries));
  }

  it('replays a stream cut before any output streamReplayMaxRetries times', async () => {
    await check({
      name: 'replay budget',
      generationConfig: { streamReplayMaxRetries: 1, ...FAST_DELAYS },
      reply: CUT_BEFORE_OUTPUT,
      kind: 'replay',
      retries: 1,
      // One millisecond, less the jitter's fraction of it.
      delays: [0, 1],
    });
  }, 120_000);

  it('continues a stream cut after a content delta streamContinuationMaxRetries times', async () => {
    await check({
      name: 'continuation budget',
      generationConfig: {
        streamContinuationMaxRetries: 1,
        ...FAST_DELAYS,
      },
      reply: CUT_AFTER_FIRST_DELTA,
      kind: 'continuation',
      retries: 1,
      delays: [0, 1],
    });
  }, 120_000);

  it('does not retry a stream when the budget is zero', async () => {
    await check({
      name: 'zero replay budget',
      generationConfig: { streamReplayMaxRetries: 0, ...FAST_DELAYS },
      reply: CUT_BEFORE_OUTPUT,
      kind: 'replay',
      retries: 0,
    });
  }, 120_000);

  it('waits the configured initial delay and never more than the configured maximum', async () => {
    await check({
      name: 'delay keys',
      generationConfig: {
        streamReplayMaxRetries: 3,
        streamRetryInitialDelayMs: 400,
        streamRetryMaxDelayMs: 400,
      },
      reply: CUT_BEFORE_OUTPUT,
      kind: 'replay',
      retries: 3,
      // 400 ms with the retry policy's 30% jitter on every attempt: the
      // built-in 1000 ms start and the doubling are both overridden.
      delays: [280, 520],
    });
  }, 120_000);

  it('keeps the built-in budgets when no key is set', async () => {
    await check({
      name: 'default replay budget',
      reply: CUT_BEFORE_OUTPUT,
      kind: 'replay',
      retries: 2,
    });
    await check({
      name: 'default continuation budget',
      reply: CUT_AFTER_FIRST_DELTA,
      kind: 'continuation',
      retries: 3,
    });
  }, 180_000);
});
