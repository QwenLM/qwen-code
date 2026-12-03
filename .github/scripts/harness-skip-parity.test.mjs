// tui-parity.yml carries a hand copy of the Harness file set so it can skip
// without a checkout. It may skip less than ci.yml's harness_only profile,
// never more.
import assert from 'node:assert/strict';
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

test('TUI skips a pure Harness change and its dependency sync', async () => {
  for (const files of CASES.slice(0, 2).map(toFiles)) {
    assert.equal(await tuiSkips(files), true, JSON.stringify(files));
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
