// tui-parity.yml and qwen-triage.yml each carry a hand copy of the Harness
// file set so they can skip without a checkout. They may skip less than
// ci.yml's harness_only profile, never more.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

import { classifyChangedFiles } from './ci/classify-profile.mjs';

const CASES = [
  ['packages/qwen/src/main.ts'],
  ['packages/harness/core/package.json', 'pnpm-lock.yaml', '.pnpmfile.mjs'],
  ['packages/qwen/src/main.ts', 'docs/users/configuration/settings.md'],
  ['packages/qwen/src/main.ts', 'docs/usage.md'],
  ['packages/qwen/src/main.ts', 'README.md'],
  ['packages/qwen/src/main.ts', '.github/CODEOWNERS'],
  ['packages/qwen/src/main.ts', 'packages/cli/src/index.ts'],
  ['packages/qwen/src/main.ts', 'package.json'],
  ['pnpm-lock.yaml'],
  ['pnpm-lock.yaml', '.pnpmfile.mjs'],
  [
    'packages/qwen/src/main.ts',
    'pnpm-lock.yaml',
    'docs/users/configuration/settings.md',
  ],
  ['packages/qwen/src/main.ts', 'pnpm-lock.yaml', 'packages/cli/src/a.ts'],
  [
    {
      filename: 'packages/qwen/src/a.ts',
      previous_filename: 'packages/cli/src/a.ts',
    },
  ],
];
const toFiles = (files) =>
  files.map((file) => (typeof file === 'string' ? { filename: file } : file));

const tuiScript = parse(
  readFileSync('.github/workflows/tui-parity.yml', 'utf8'),
).jobs.changes.steps[0].with.script;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

async function tuiSkips(files) {
  const outputs = {};
  const summary = {
    addHeading: () => summary,
    addTable: () => summary,
    addRaw: () => summary,
    write: async () => {},
  };
  await new AsyncFunction('github', 'context', 'core', tuiScript)(
    { paginate: async () => files, rest: { pulls: { listFiles: () => {} } } },
    {
      eventName: 'pull_request',
      repo: { owner: 'QwenLM', repo: 'qwen-code' },
      payload: { pull_request: { number: 1, changed_files: files.length } },
    },
    {
      setOutput: (key, value) => (outputs[key] = value),
      setFailed: () => {},
      summary,
    },
  );
  return Object.entries(outputs).every(
    ([key, value]) => key === 'reason' || value === 'false',
  );
}

const triageCondition = readFileSync(
  '.github/workflows/qwen-triage.yml',
  'utf8',
).match(/if (grep -q '\^packages\/\\\(harness[\s\S]*?); then/)?.[1];

function triageSkips(files) {
  const paths = files
    .flatMap((file) => [file.filename, file.previous_filename])
    .filter(Boolean)
    .join('\n');
  return (
    execFileSync('bash', ['-c', `if ${triageCondition}; then echo skip; fi`], {
      encoding: 'utf8',
      env: { ...process.env, pr_paths: paths },
    }).trim() === 'skip'
  );
}

test('finds the Harness skip condition in qwen-triage.yml', () => {
  assert.ok(triageCondition, 'Harness pre-screen not found');
});

test('both copies skip a pure Harness change and its dependency sync', async () => {
  for (const files of CASES.slice(0, 2).map(toFiles)) {
    assert.equal(await tuiSkips(files), true, JSON.stringify(files));
    assert.equal(triageSkips(files), true, JSON.stringify(files));
  }
});

test('triage never skips verify for a change the classifier keeps off harness_only', () => {
  for (const files of CASES.map(toFiles)) {
    if (classifyChangedFiles(files) === 'harness_only') continue;
    assert.equal(triageSkips(files), false, JSON.stringify(files));
  }
});

// Harness and docs paths sit outside the TUI closure on their own; the only
// skip the Harness carve-out adds is the lockfile, so that is what it pins.
test('TUI skips a lockfile change only when the classifier says harness_only', async () => {
  for (const files of CASES.map(toFiles)) {
    if (!files.some((file) => file.filename === 'pnpm-lock.yaml')) continue;
    if (classifyChangedFiles(files) === 'harness_only') continue;
    assert.equal(await tuiSkips(files), false, JSON.stringify(files));
  }
});
