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

const tuiWorkflow = parse(
  readFileSync('.github/workflows/tui-parity.yml', 'utf8'),
);
const tuiScript = tuiWorkflow.jobs.changes.steps[0].with.script;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

async function tuiOutputs(files) {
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
  return outputs;
}

async function tuiSkips(files) {
  const outputs = await tuiOutputs(files);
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

test('TUI skips unrelated .github/scripts and .github/actions files', async () => {
  const triggerPaths = new Set(tuiWorkflow.on.pull_request.paths);
  assert.equal(triggerPaths.has('.github/scripts/**'), false);
  assert.equal(triggerPaths.has('.github/actions/**'), false);

  const unrelated = [
    '.github/scripts/ci/select-scripts-tests.mjs',
    '.github/scripts/ci/classify-profile.mjs',
    '.github/scripts/approval-gate.mjs',
    '.github/scripts/check-disk-floor.test.mjs',
    '.github/actions/verify-desktop-rpm/action.yml',
  ];
  for (const file of unrelated) {
    assert.equal(
      triggerPaths.has(file),
      false,
      `unexpected path trigger: ${file}`,
    );
    assert.equal(await tuiSkips([{ filename: file }]), true, file);
  }
});

test('every .github/scripts and .github/actions dependency of tui-parity.yml triggers full acceptance', async () => {
  const triggerPaths = new Set(tuiWorkflow.on.pull_request.paths);
  const actions = new Set();
  const scripts = new Set();
  const scriptRe = /\.github\/scripts\/[A-Za-z0-9._/-]+/g;

  for (const job of Object.values(tuiWorkflow.jobs)) {
    for (const step of job.steps ?? []) {
      if (
        typeof step.uses === 'string' &&
        step.uses.startsWith('./.github/actions/')
      ) {
        const actionDir = step.uses.slice(2).replace(/\/+$/, '');
        actions.add(actionDir);
      }
      if (typeof step.run === 'string') {
        for (const match of step.run.matchAll(scriptRe)) {
          scripts.add(match[0]);
        }
      }
    }
  }

  for (const actionDir of actions) {
    const actionYaml = readFileSync(`${actionDir}/action.yml`, 'utf8');
    for (const match of actionYaml.matchAll(scriptRe)) {
      scripts.add(match[0]);
    }
  }

  assert.ok(actions.size > 0, 'expected local actions in tui-parity.yml');
  assert.ok(
    scripts.size > 0,
    'expected .github/scripts references in tui-parity.yml',
  );

  for (const actionDir of actions) {
    assert.equal(
      triggerPaths.has(`${actionDir}/**`),
      true,
      `missing on.pull_request.paths entry for ${actionDir}/**`,
    );
    const outputs = await tuiOutputs([{ filename: `${actionDir}/action.yml` }]);
    assert.equal(
      outputs.full,
      'true',
      `expected full=true for ${actionDir}/action.yml`,
    );
  }

  for (const scriptPath of scripts) {
    assert.equal(
      triggerPaths.has(scriptPath),
      true,
      `missing on.pull_request.paths entry for ${scriptPath}`,
    );
    const outputs = await tuiOutputs([{ filename: scriptPath }]);
    assert.equal(outputs.full, 'true', `expected full=true for ${scriptPath}`);
  }
});
