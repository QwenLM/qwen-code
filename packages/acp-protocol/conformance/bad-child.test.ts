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

interface Case {
  title: string;
  status: string;
}

// The start of a scenario's title in `conformance.ts`.
const SCENARIO = 'scenario: ';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

/** Runs every case against the bad child, as `npm run test:acp-conformance` does. */
async function runCases(env: Record<string, string>): Promise<{
  scenarios: Case[];
  methods: Case[];
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'acp-conformance-report-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const report = path.join(dir, 'report.json');
  const inherited = Object.entries(process.env).filter(
    ([name]) => !name.startsWith('VITEST'),
  );
  const output = await new Promise<string>((resolve) =>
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
      ],
      {
        env: {
          ...Object.fromEntries(inherited),
          QWEN_ACP_CONFORMANCE_CHILD: path.join(here, 'children/bad-child.ts'),
          ...env,
        },
      },
      (_error, stdout, stderr) => resolve(stdout + stderr),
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
    scenarios: cases.filter(({ title }) => title.startsWith(SCENARIO)),
    methods: cases.filter(({ title }) => !title.startsWith(SCENARIO)),
  };
}

const titles = (cases: Case[], status: string) =>
  cases.filter((c) => c.status === status).map(({ title }) => title);

const TIMEOUT_MS = 120_000;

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

it(
  'passes a case the child lists as unsupported when it answers -32601 or sends nothing',
  async () => {
    const { methods } = await runCases({
      BAD_CHILD_ANSWER: 'not-found',
      BAD_CHILD_ADMITS: '1',
    });
    expect(titles(methods, 'failed')).toEqual([]);
  },
  TIMEOUT_MS,
);

it(
  'fails a request listed as unsupported when the child answers it',
  async () => {
    const { methods } = await runCases({
      BAD_CHILD_ANSWER: 'empty',
      BAD_CHILD_ADMITS: '1',
    });
    const requests = methods.filter(({ title }) =>
      title.startsWith('daemon -> child'),
    );
    expect(requests.length).toBeGreaterThan(0);
    expect(titles(methods, 'failed')).toEqual(
      requests.map(({ title }) => title),
    );
  },
  TIMEOUT_MS,
);
