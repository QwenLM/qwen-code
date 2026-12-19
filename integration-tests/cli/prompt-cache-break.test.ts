/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The prompt cache break check (#19129) writes one debug-log line when a
 * chat's cached input falls, naming the likely cause. The fake server plays a
 * provider's prefix cache: a request's cached count is the prefix, in
 * characters / 4, it shares with the previous request of the same chat.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import {
  fakeModelOptions,
  fakeServerHostOptions,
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
  /** Files the model reads, one per round, before it answers. */
  reads: number;
  fileBytes: number;
  debugLog: boolean;
  /** The main request whose cached count the server halves. */
  partialDropAt?: number;
  /** The main response that also carries a long answer. */
  longAnswerAt?: number;
  contextWindowSize?: number;
  sessionId?: string;
}

interface ScenarioRun {
  rig: TestRig;
  bodies: JsonObject[];
  lines: string[];
}

const PROMPT = 'read the files';
const rigs: TestRig[] = [];
const servers: FakeOpenAIServer[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await server.close();
  for (const rig of rigs.splice(0)) await rig.cleanup();
});

function isCompactionRequest(body: JsonObject): boolean {
  const messages = Array.isArray(body['messages']) ? body['messages'] : [];
  return JSON.stringify(messages.at(-1) ?? '').includes('state_snapshot');
}

/** Returns each request's cached count: the prefix it shares with its chat's previous request. */
function prefixCache(): (chat: string, body: JsonObject) => number {
  const previous = new Map<string, string>();
  return (chat, body) => {
    const text = JSON.stringify({
      tools: body['tools'],
      messages: body['messages'],
    });
    const before = previous.get(chat) ?? '';
    let shared = 0;
    while (
      shared < before.length &&
      shared < text.length &&
      before[shared] === text[shared]
    ) {
      shared++;
    }
    previous.set(chat, text);
    return Math.floor(shared / 4);
  };
}

function usage(body: JsonObject, cached: number): FakeOpenAIResponse['usage'] {
  const promptTokens = Math.ceil(JSON.stringify(body).length / 4);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: 5,
    total_tokens: promptTokens + 5,
    prompt_tokens_details: { cached_tokens: Math.min(cached, promptTokens) },
  };
}

function fileText(index: number, bytes: number): string {
  const line = `file ${index}: ${'abcdefghij'.repeat(4)}\n`;
  return line.repeat(Math.ceil(bytes / line.length));
}

// About 40,000 characters, which the tool-result budget does not cap, so the
// next send crosses a 60,000-token window's compaction threshold.
function longAnswer(): string {
  return Array.from(
    { length: 600 },
    (_, n) =>
      `Observation ${n}: section ${(n * 7) % 113} checked at offset ${n * 131}.`,
  ).join('\n');
}

// The CLI's home sits outside the workspace, as ~/.qwen does: the first
// request lists the workspace, which would otherwise show the debug log.
function homeOutsideWorkspace(rig: TestRig): string {
  const home = `${rig.testDir!}-home`;
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  cpSync(
    join(rig.testDir!, '.qwen-home', 'settings.json'),
    join(home, 'settings.json'),
  );
  vi.stubEnv('QWEN_HOME', home);
  vi.stubEnv('QWEN_RUNTIME_DIR', home);
  return home;
}

function promptCacheLines(home: string): string[] {
  const debugDir = join(home, 'debug');
  if (!existsSync(debugDir)) return [];
  return readdirSync(debugDir)
    .filter((file) => file.endsWith('.txt'))
    .flatMap((file) => readFileSync(join(debugDir, file), 'utf8').split('\n'))
    .filter((line) => line.includes('[prompt-cache]'));
}

async function runScenario(
  name: string,
  scenario: Scenario,
): Promise<ScenarioRun> {
  const rig = new TestRig();
  rigs.push(rig);
  await rig.setup(name, {
    settings: scenario.contextWindowSize
      ? {
          model: {
            generationConfig: {
              contextWindowSize: scenario.contextWindowSize,
            },
          },
        }
      : {},
  });
  const home = homeOutsideWorkspace(rig);
  for (let i = 0; i < scenario.reads; i++) {
    rig.createFile(`f${i}.txt`, fileText(i, scenario.fileBytes));
  }

  const cachedPrefix = prefixCache();
  let mainIndex = 0;
  const server = await startFakeOpenAIServer(({ body }) => {
    if (isCompactionRequest(body)) {
      return {
        content:
          '<state_snapshot>\n<overall_goal>Read the files.</overall_goal>\n</state_snapshot>',
        usage: usage(body, cachedPrefix('compaction', body)),
      };
    }
    const index = mainIndex++;
    const cached = cachedPrefix('main', body);
    const response: FakeOpenAIResponse =
      index < scenario.reads
        ? {
            toolCalls: [
              fakeToolCall(
                'read_file',
                { file_path: join(rig.testDir!, `f${index}.txt`) },
                `call_read_${index}`,
              ),
            ],
          }
        : { content: 'done' };
    if (index === scenario.longAnswerAt) response.content = longAnswer();
    return {
      ...response,
      usage: usage(
        body,
        index === scenario.partialDropAt ? Math.floor(cached / 2) : cached,
      ),
    };
  }, fakeServerHostOptions());
  servers.push(server);

  for (const [key, value] of Object.entries(
    fakeModelOptions(server.baseUrl).env,
  )) {
    vi.stubEnv(key, value);
  }
  vi.stubEnv('QWEN_DEBUG_LOG_FILE', scenario.debugLog ? '1' : '');
  const sessionArgs = scenario.sessionId
    ? ['--session-id', scenario.sessionId]
    : [];
  await rig.run(
    PROMPT,
    '--auth-type',
    'openai',
    '--model',
    'fake-model',
    '--openai-base-url',
    server.baseUrl,
    '--openai-api-key',
    'fake-key',
    ...sessionArgs,
  );
  return {
    rig,
    bodies: server.requests.map((request) => request.body),
    lines: promptCacheLines(home),
  };
}

/**
 * Request bodies with the run's own directory name replaced: it appears in
 * absolute and relative paths, to the workspace and to the home beside it.
 */
function normalizedBodies({ rig, bodies }: ScenarioRun): string[] {
  const name = basename(rig.testDir!);
  return bodies.map((body) =>
    JSON.stringify(body).replaceAll(name, '<test-dir>'),
  );
}

describe('prompt cache break check', () => {
  it('reports a partial drop with an unchanged prompt, not only a drop to zero', async () => {
    const { lines } = await runScenario('prompt cache partial drop', {
      reads: 2,
      fileBytes: 2_000,
      debugLog: true,
      partialDropAt: 2,
    });

    expect(lines).toHaveLength(1);
    const match =
      /cached input fell ([\d,]+) → ([\d,]+) \(main\): prompt unchanged before provider conversion, \d+ min since the last response \(cache lifetime unknown\)/.exec(
        lines[0],
      );
    expect(match, lines[0]).not.toBeNull();
    expect(Number(match![2].replaceAll(',', ''))).toBeGreaterThan(0);
  });

  it('labels the drop after a compaction as expected', async () => {
    const { bodies, lines } = await runScenario('prompt cache compaction', {
      reads: 3,
      fileBytes: 47_000,
      debugLog: true,
      longAnswerAt: 1,
      contextWindowSize: 60_000,
    });

    expect(bodies.filter(isCompactionRequest)).toHaveLength(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/\(main\): .*, expected after compaction$/);
  });

  it('sends the same requests with the check on and off', async () => {
    const scenario = {
      reads: 2,
      fileBytes: 2_000,
      partialDropAt: 2,
      sessionId: '0b8a6f2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b',
    };

    const on = await runScenario('prompt cache bodies on', {
      ...scenario,
      debugLog: true,
    });
    const off = await runScenario('prompt cache bodies off', {
      ...scenario,
      debugLog: false,
    });

    expect(on.lines).toHaveLength(1);
    expect(off.lines).toEqual([]);
    expect(normalizedBodies(off)).toEqual(normalizedBodies(on));
  });
});
