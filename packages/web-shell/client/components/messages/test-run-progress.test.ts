/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { testRunProgress } from './test-run-progress';

const header = 'Running 3 tests using 2 workers\n';
const first = header + '  ✓  2 file.ts:1:2 › one (4ms)';
const vitestParser = (command = 'CI=1 timeout 900 npx vitest run src') =>
  testRunProgress(command)!;
const playwrightParser = (
  command = 'pnpm exec playwright test --reporter=list',
) => testRunProgress(command)!;

it('reads only the latest Vitest summary, including terminal colors and skipped tests', () => {
  const outputTail =
    ' Tests 0 passed (0)\r  [2mTests[22m  [31m1 failed[39m | 1 passed | 1 skipped | 1 todo (5)';
  expect(vitestParser()({ outputTail })).toEqual({
    done: 4,
    total: 5,
    failed: 1,
  });
  expect(
    vitestParser()({ outputTail: outputTail + '\n Tests 2 passed (' }),
  ).toBeUndefined();
});

it.each([
  'Tests 1 passed (0)',
  'Tests 2 failed (1)',
  'Tests 1 passed | 1 passed (2)',
  'Test Files 2 passed (3)',
])('rejects %s', (outputTail) =>
  expect(vitestParser()({ outputTail })).toBeUndefined(),
);

it('rejects a long malformed Vitest summary without backtracking', () => {
  const parse = vitestParser();
  const outputTail = 'Tests' + ' '.repeat(30000) + '1' + 'x'.repeat(30000);
  const startedAt = performance.now();
  expect(parse({ outputTail })).toBeUndefined();
  expect(performance.now() - startedAt).toBeLessThan(200);
});

it('counts distinct completed list rows regardless of order', () => {
  const playwright = playwrightParser();
  expect(playwright({ outputTail: first })).toEqual({
    done: 1,
    total: 3,
    failed: 0,
  });
  const outputTail = first + '\n  ✘  1 file › two (3s)\n  -  3 file › three';
  expect(
    playwright({ outputTail: outputTail + '\n  1 skipped\n  2 passed (1s)' }),
  ).toEqual({ done: 3, total: 3, failed: 0 });
  for (let i = 0; i < 2; i++)
    expect(playwright({ outputTail: outputTail + '\n  1 failed' })).toEqual({
      done: 3,
      total: 3,
      failed: 1,
    });
  expect(
    playwrightParser()({
      outputTail: outputTail.split('\n').slice(1).join('\n'),
      outputTailTruncated: true,
    }),
  ).toBeUndefined();
});

it('keeps Playwright progress when the header scrolls out of a truncated tail', () => {
  const playwright = playwrightParser();
  expect(
    playwright({
      outputTail: header + '  ✓  1 f › one (2ms)\n  ✓  2 f › two (2ms)',
    }),
  ).toEqual({ done: 2, total: 3, failed: 0 });
  expect(
    playwright({
      outputTail: '  ✓  2 f › two (2ms)\n  ✓  3 f › three (2ms)',
      outputTailTruncated: true,
    }),
  ).toEqual({ done: 3, total: 3, failed: 0 });
  expect(
    playwright({
      outputTail: '  ✓  3 f › three (2ms)',
      outputTailTruncated: true,
    }),
  ).toEqual({ done: 3, total: 3, failed: 0 });
});

it('keeps a complete first row in a truncated tail and does not lose it', () => {
  const playwright = playwrightParser();
  expect(playwright({ outputTail: header })).toBeUndefined();
  expect(
    playwright({
      outputTail: '  ✓  1 f › one (2ms)\n  ✓  2 f › two (2ms)',
      outputTailTruncated: true,
    }),
  ).toEqual({ done: 2, total: 3, failed: 0 });
  expect(
    playwright({
      outputTail: '  ✓  2 f › two (2ms)\n  ✓  3 f › three (2ms)',
      outputTailTruncated: true,
    }),
  ).toEqual({ done: 3, total: 3, failed: 0 });
});

it('does not mistake retry-like text inside a test title for a retry', () => {
  const playwright = playwrightParser();
  expect(
    playwright({
      outputTail: header + '  ✓  1 suite › handles (retry #1) state (2ms)',
    }),
  ).toEqual({ done: 1, total: 3, failed: 0 });
  expect(
    playwright({
      outputTail:
        header +
        '  ✓  2 suite › normal test (2ms)\n  ✓  1 suite › handles (retry #1) state (2ms)',
    }),
  ).toEqual({ done: 2, total: 3, failed: 0 });
  expect(
    playwrightParser()({
      outputTail: header + '  ✓  1 suite › handles (retry #1) (2ms)',
    }),
  ).toEqual({ done: 1, total: 3, failed: 0 });
  expect(
    playwrightParser()({
      outputTail: header + '  -  1 suite › handles (retry #1)',
    }),
  ).toEqual({ done: 1, total: 3, failed: 0 });
});

it('withdraws when a retry repeats an already seen result title', () => {
  const playwright = playwrightParser();
  const failed = header + '  ✘  2 file.ts:1:2 › two (3s)';
  expect(playwright({ outputTail: failed })).toEqual({
    done: 1,
    total: 3,
    failed: 0,
  });
  expect(
    playwright({
      outputTail: failed + '\n  ✘  3 file.ts:1:2 › two (retry #1) (1s)',
    }),
  ).toBeUndefined();
});

it.each([
  ['  1 failed', '  2 failed'],
  ['  2 failed', '  1 failed'],
])(
  'withdraws when a later Playwright failure summary conflicts with the remembered count',
  (firstSummary, laterSummary) => {
    const playwright = playwrightParser();
    const rows =
      header +
      '  ✓  1 f › one (2ms)\n  ✓  2 f › two (2ms)\n  ✓  3 f › three (2ms)\n';
    expect(playwright({ outputTail: rows + firstSummary })).toEqual({
      done: 3,
      total: 3,
      failed: Number(firstSummary.trim().split(' ')[0]),
    });
    expect(playwright({ outputTail: rows + laterSummary })).toBeUndefined();
  },
);

it('withdraws when a cursor-marked line reporter sample is followed by list rows', () => {
  const playwright = playwrightParser();
  expect(playwright({ outputTail: header + '[1A[2K[3/3] f › three' })).toEqual({
    done: 3,
    total: 3,
    current: true,
  });
  expect(playwright({ outputTail: '  ✓  1 f › one (2ms)' })).toBeUndefined();
});

it('recovers after a transient ambiguous sample leaves the tail', () => {
  const playwright = playwrightParser();
  expect(
    playwright({
      outputTail: header + '  ✓  1 f › one (2ms)\n  ✓  1 f › duplicate (2ms)',
    }),
  ).toBeUndefined();
  expect(
    playwright({
      outputTail: header + '  ✓  1 f › one (2ms)\n  ✓  2 f › two (2ms)',
    }),
  ).toEqual({ done: 2, total: 3, failed: 0 });
});

it('does not let a plain line-like log line poison later list progress', () => {
  const playwright = playwrightParser();
  expect(playwright({ outputTail: header + '[1/3] user log › text' })).toEqual({
    done: 1,
    total: 3,
    current: true,
  });
  expect(
    playwright({
      outputTail: header + '  ✓  1 f › one (2ms)\n  ✓  2 f › two (2ms)',
    }),
  ).toEqual({ done: 2, total: 3, failed: 0 });
});

it.each(['', '[1A[2K'])(
  'keeps a line reporter index separate from completion (%s)',
  (prefix) => {
    expect(
      playwrightParser()({
        outputTail: header + prefix + '[3/3] file › three',
      }),
    ).toEqual({
      done: 3,
      total: 3,
      current: true,
    });
  },
);

it.each([
  '  ✘  2 f › two (1s)',
  '  -  3 f › two (retry #',
  '  ✓  3 f › three',
  '  4 failed',
  'Running 4 tests using 1 worker',
  '[4/3] f › four',
])('withdraws on ambiguous output %s', (line) =>
  expect(
    playwrightParser()({ outputTail: first + '\n' + line }),
  ).toBeUndefined(),
);

it('withdraws an unverifiable failure summary without poisoning later samples', () => {
  const playwright = playwrightParser('npx playwright test');
  expect(
    playwright({
      outputTail:
        'Running 100 tests using 4 workers\n  ✓  1 f › a (2ms)\n  ✓  2 f › b (2ms)',
    }),
  ).toEqual({ done: 2, total: 100, failed: 0 });
  expect(
    playwright({
      outputTail:
        '  ✓  8 f › h (2ms)\n  ✓  9 f › i (2ms)\n  ✓  10 f › j (2ms)\n  10 failed',
      outputTailTruncated: true,
    }),
  ).toBeUndefined();
  expect(
    playwright({
      outputTail: '  ✓  8 f › h (2ms)\n  ✓  9 f › i (2ms)\n  ✓  10 f › j (2ms)',
      outputTailTruncated: true,
    }),
  ).toEqual({ done: 5, total: 100, failed: 0 });
});

it('rejects a failure summary without enough observed rows', () => {
  expect(
    playwrightParser()({
      outputTail: header + '  ✓  1 f › one (2ms)\n  2 failed',
    }),
  ).toBeUndefined();
});

it('does not remember a failure summary from an unaccepted sample', () => {
  const playwright = playwrightParser();
  expect(playwright({ outputTail: header + '  0 failed' })).toBeUndefined();
  expect(
    playwright({
      outputTail:
        header +
        '  ✓  1 f › one (2ms)\n  ✓  2 f › two (2ms)\n  ✓  3 f › three (2ms)\n  1 failed',
    }),
  ).toEqual({ done: 3, total: 3, failed: 1 });
});

it('accepts a package-directory prefix', () => {
  expect(
    testRunProgress('cd packages/core && npx vitest run')!({
      outputTail: ' Tests 1 failed | 3 passed (4)',
    }),
  ).toEqual({ done: 4, total: 4, failed: 1 });
});

it.each([
  ['timeout 900\tnpx vitest run src', ' Tests 1 passed (2)', 2],
  ['corepack pnpm exec playwright test', header + '  ✓  1 f › one (2ms)', 3],
])('accepts wrapped command %s', (command, outputTail, total) => {
  expect(testRunProgress(command)!({ outputTail })).toEqual({
    done: 1,
    total,
    failed: 0,
  });
});

it.each([
  ['vitest run', ' Tests 1 passed (2)'],
  ['playwright test', header + '  ✓  1 f › one (2ms)'],
])(
  'withdraws when runtime output evidence is unavailable (%s)',
  (command, outputTail) => {
    const parse = testRunProgress(command)!;
    for (const runtime of [
      { outputTail, outputError: 'boom' },
      { outputTail, outputRedirectedTarget: '/tmp/log' },
      { outputTail: outputTail + '\uFFFD' },
    ]) {
      expect(parse(runtime)).toBeUndefined();
    }
    expect(parse({ outputTail })).toEqual({
      done: 1,
      total: command === 'vitest run' ? 2 : 3,
      failed: 0,
    });
  },
);

it.each([
  'npm test',
  'vitest run && echo ok',
  'npx vitest run --watch',
  'playwright test --list',
  'echo playwright test',
  'pnpm exec playwright test | tee log',
])('ignores %s', (command) => expect(testRunProgress(command)).toBeUndefined());
