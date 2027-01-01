import { expect, it } from 'vitest';
import { testRunProgress } from './test-run-progress';

const vitest = testRunProgress('CI=1 timeout 900 npx vitest run src')!;
const playwright = testRunProgress(
  'pnpm exec playwright test --reporter=list',
)!;
const header = 'Running 3 tests using 2 workers\n';
const first = header + '  ✓  2 file.ts:1:2 › one (4ms)';

it('reads only the latest Vitest summary, including terminal colors and skipped tests', () => {
  const outputTail =
    ' Tests 0 passed (0)\r  [2mTests[22m  [31m1 failed[39m | 1 passed | 1 skipped | 1 todo (5)';
  expect(vitest({ outputTail })).toEqual({ done: 4, total: 5, failed: 1 });
  expect(
    vitest({ outputTail: outputTail + '\n Tests 2 passed (' }),
  ).toBeUndefined();
});

it.each([
  'Tests 1 passed (0)',
  'Tests 2 failed (1)',
  'Tests 1 passed | 1 passed (2)',
  'Test Files 2 passed (3)',
])('rejects %s', (outputTail) =>
  expect(vitest({ outputTail })).toBeUndefined(),
);

it('counts distinct completed list rows regardless of order', () => {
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
  expect(playwright({ outputTail, outputTailTruncated: true })).toBeUndefined();
});

it.each(['', '[1A[2K'])(
  'keeps a line reporter index separate from completion (%s)',
  (prefix) => {
    expect(
      playwright({ outputTail: header + prefix + '[3/3] file › three' }),
    ).toEqual({
      done: 3,
      total: 3,
      current: true,
    });
  },
);

it.each([
  '  ✘  2 f › two (1s)',
  '  ✓  3 f › two (retry #1) (1s)',
  '  -  3 f › two (retry #',
  '  2 failed',
  'Running 4 tests using 1 worker',
  '[4/3] f › four',
])('withdraws on ambiguous output %s', (line) =>
  expect(playwright({ outputTail: first + '\n' + line })).toBeUndefined(),
);

it.each([
  'npm test',
  'vitest run && echo ok',
  'npx vitest run --watch',
  'playwright test --list',
  'echo playwright test',
  'pnpm exec playwright test | tee log',
])('ignores %s', (command) => expect(testRunProgress(command)).toBeUndefined());
