import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from './codeql-timings.mjs';

test('separates unfinished queries from overlapping completed queries', () => {
  const log = `[build-stdout] Done extracting /home/runner/work/qwen-code/qwen-code/src/a.test.ts (1 ms)
[build-stdout] Done extracting /opt/externs/a.js (1 ms)
Finished writing database (relations: 1.10 GiB; string pool: 300 MiB).
[1/3] Loaded /opt/hostedtoolcache/CodeQL/2.27.7/x64/codeql/qlpacks/codeql/javascript-queries/2.5.2/A.qlx.
Starting evaluation of codeql/javascript-queries/A.ql.
Starting evaluation of codeql/javascript-queries/B.ql.
Starting evaluation of codeql/javascript-queries/C.ql.
[1/3 eval 1m2s] Evaluation done; writing results to codeql/javascript-queries/B.bqrs.
[2/3 eval 949ms] Evaluation done; writing results to codeql/javascript-queries/A.bqrs.`;
  assert.deepEqual(summarize(log), {
    files: 1,
    testFiles: 1,
    relations: '1.10 GiB',
    cli: '2.27.7',
    pack: '2.5.2',
    completed: 2,
    slowest: [
      ['B', '1m2s'],
      ['A', '949ms'],
    ],
    unfinished: ['C'],
  });
});

test('ranks completed queries by elapsed time and keeps only the slowest three', () => {
  const log = ['30.5s', '949ms', '2m3s', '106m11s']
    .map(
      (time, i) =>
        `[${i + 1}/4 eval ${time}] Evaluation done; writing results to codeql/javascript-queries/Q${i}.bqrs.`,
    )
    .join('\n');
  assert.deepEqual(summarize(log).slowest, [
    ['Q3', '106m11s'],
    ['Q2', '2m3s'],
    ['Q0', '30.5s'],
  ]);
});

test('counts extracted files under self-hosted ECS _work and _work-live paths', () => {
  const log = `[build-stdout] Done extracting /home/github-runner/actions-runner-1/_work/qwen-code/qwen-code/packages/core/src/index.ts (2 ms)
[build-stdout] Done extracting /home/github-runner/actions-runner-hz18-12/_work-live/qwen-code/qwen-code/packages/cli/src/app.ts (3 ms)
[build-stdout] Done extracting /opt/externs/a.js (1 ms)`;
  assert.equal(summarize(log).files, 2);
  assert.equal(summarize(log).testFiles, 0);
});
