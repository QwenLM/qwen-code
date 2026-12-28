/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import {
  CHILD_NOTIFICATIONS,
  START_TURN_METHOD,
} from '../src/child/methods.js';

interface Case {
  title: string;
  status: string;
  failureMessages?: string[];
}

// The start of a scenario's title in `conformance.ts`.
const SCENARIO = 'scenario: ';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

/** Runs conformance cases against a fixture child. */
async function runCases(
  env: Record<string, string>,
  testNamePattern?: string,
): Promise<{
  exitCode: number;
  output: string;
  scenarios: Case[];
  methods: Case[];
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'acp-conformance-report-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const report = path.join(dir, 'report.json');
  const inherited = Object.entries(process.env).filter(
    ([name]) => !name.startsWith('VITEST'),
  );
  const { exitCode, output } = await new Promise<{
    exitCode: number;
    output: string;
  }>((resolve) =>
    // Vitest exits with 1 when a case fails, which is the point here.
    execFile(
      process.execPath,
      [
        path.join(
          path.dirname(require.resolve('vitest/package.json')),
          'vitest.mjs',
        ),
        'run',
        '--config',
        path.join(here, 'vitest.config.ts'),
        '--reporter=json',
        `--outputFile=${report}`,
        ...(testNamePattern ? ['--testNamePattern', testNamePattern] : []),
      ],
      {
        env: {
          ...Object.fromEntries(inherited),
          QWEN_ACP_CONFORMANCE_CHILD: path.join(here, 'children/bad-child.ts'),
          ...env,
        },
      },
      (error, stdout, stderr) =>
        resolve({
          exitCode:
            error === null
              ? 0
              : typeof error.code === 'number'
                ? error.code
                : 1,
          output: stdout + stderr,
        }),
    ),
  );
  const { testResults } = JSON.parse(
    await readFile(report, 'utf8').catch(() => {
      throw new Error(`no report from the conformance run:\n${output}`);
    }),
  ) as { testResults: Array<{ name: string; assertionResults: Case[] }> };
  // A file that fails to load reports no case at all.
  expect(
    testResults.filter(({ assertionResults }) => assertionResults.length === 0),
  ).toEqual([]);
  const cases = testResults.flatMap(({ assertionResults }) => assertionResults);
  return {
    exitCode,
    output,
    scenarios: cases.filter(({ title }) => title.startsWith(SCENARIO)),
    methods: cases.filter(({ title }) => !title.startsWith(SCENARIO)),
  };
}

const titles = (cases: Case[], status: string) =>
  cases.filter((c) => c.status === status).map(({ title }) => title);

const TIMEOUT_MS = 120_000;

const turnOrderCases = [
  `child -> daemon request ${START_TURN_METHOD}`,
  `child -> daemon request ${START_TURN_METHOD} (goal)`,
  `child -> daemon notification ${CHILD_NOTIFICATIONS.endTurn}`,
];

it.each([
  ['ordered', 'passed'],
  ['reversed', 'failed'],
] as const)(
  'checks turn order for %s Goal and background messages',
  async (order, status) => {
    const { methods } = await runCases(
      {
        QWEN_ACP_CONFORMANCE_CHILD: path.join(
          here,
          'children/turn-order-child.ts',
        ),
        TURN_ORDER_FIXTURE: order,
      },
      `^(?:${turnOrderCases.map((title) => title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`,
    );

    for (const title of turnOrderCases) {
      const result = methods.find((testCase) => testCase.title === title);
      expect(result?.status, title).toBe(status);
      if (order === 'reversed') {
        expect(result?.failureMessages?.join('\n')).toContain(
          'turn start must arrive before turn end',
        );
      }
    }
  },
  TIMEOUT_MS,
);

// A case that passes here would pass on any child. The scenarios have to pass:
// they show that the others fail for the method and not for the fixture.
it.each(['not-found', 'empty'])(
  'fails every method case on a child that answers private requests with "%s"',
  async (answer) => {
    const { scenarios, methods } = await runCases({ BAD_CHILD_ANSWER: answer });
    expect(methods.length).toBeGreaterThan(0);
    expect(titles(methods, 'passed')).toEqual([]);
    expect(titles(scenarios, 'failed')).toEqual([]);
  },
  TIMEOUT_MS,
);

const HANDSHAKE = 'scenario: answers the handshake';
const LAST_PROMPT =
  'child -> daemon notification qwen/notify/session/last-user-prompt';

/** The titles without the note that the child lists the method. */
const plain = (names: string[]) =>
  names.map((title) => title.replace(/ \(unsupported: .*\)$/, ''));

it(
  'passes what the child lists as unsupported and does not have',
  async () => {
    const { exitCode, output, scenarios, methods } = await runCases({
      BAD_CHILD_ANSWER: 'not-found',
      BAD_CHILD_ADMITS: 'everything',
      BAD_CHILD_DECLINES: '1',
      // The name in the other kind of message is not what the case is about.
      BAD_CHILD_LAST_PROMPT: 'request',
    });
    expect(titles([...scenarios, ...methods], 'failed')).toEqual([]);
    expect(exitCode, output).toBe(0);
  },
  TIMEOUT_MS,
);

it(
  'fails what the child lists as unsupported and has',
  async () => {
    const { scenarios, methods } = await runCases({
      BAD_CHILD_ANSWER: 'empty',
      BAD_CHILD_ADMITS: 'everything',
      BAD_CHILD_LAST_PROMPT: 'valid',
    });
    const requests = plain(methods.map(({ title }) => title)).filter((title) =>
      title.startsWith('daemon -> child'),
    );
    expect(requests.length).toBeGreaterThan(0);
    expect(plain(titles([...scenarios, ...methods], 'failed'))).toEqual([
      HANDSHAKE,
      ...requests,
      LAST_PROMPT,
    ]);
  },
  TIMEOUT_MS,
);

it(
  'fails a capability the child lacks and does not list, and a listed notification it sends wrongly',
  async () => {
    const { scenarios, methods } = await runCases({
      BAD_CHILD_ANSWER: 'not-found',
      BAD_CHILD_ADMITS: 'methods',
      BAD_CHILD_DECLINES: '1',
      BAD_CHILD_LAST_PROMPT: 'other-session',
    });
    expect(plain(titles([...scenarios, ...methods], 'failed'))).toEqual([
      HANDSHAKE,
      LAST_PROMPT,
    ]);
  },
  TIMEOUT_MS,
);
