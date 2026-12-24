/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const WORKFLOWS = [
  '.github/workflows/ci.yml',
  '.github/workflows/sdk-python.yml',
];

function extractReleaseSyncStep(workflowPath) {
  const yml = readFileSync(join(repo, workflowPath), 'utf8');
  const start = yml.indexOf("      - name: 'Detect release version-sync PR'");
  assert.ok(start >= 0, `missing release_sync step in ${workflowPath}`);
  const rest = yml.slice(start);
  const nextStep = rest.indexOf('\n      - name: ', 1);
  const nextJobMatch = /\n {2}[A-Za-z0-9_-]+:/.exec(rest.slice(1));
  const nextJob = nextJobMatch ? nextJobMatch.index + 1 : -1;
  const candidates = [nextStep, nextJob].filter((i) => i > 0);
  const end = candidates.length > 0 ? Math.min(...candidates) : rest.length;
  const raw = rest.slice(0, end);

  const envMap = {};
  for (const match of raw.matchAll(/^ {10}([A-Z0-9_]+): "([^"\n]+)"$/gm)) {
    envMap[match[1]] = match[2];
  }

  const runMarker = '        run: |-\n';
  const runAt = raw.indexOf(runMarker);
  assert.ok(runAt >= 0, `missing run block in ${workflowPath}`);
  const runLines = [];
  for (const line of raw.slice(runAt + runMarker.length).split('\n')) {
    if (line === '' || line.startsWith('          ')) {
      runLines.push(line.startsWith('          ') ? line.slice(10) : '');
    } else {
      break;
    }
  }
  return { raw, envMap, runBlock: runLines.join('\n') };
}

function evalDefaultExpr(expr, vars) {
  const match = /^\$\{\{\s*vars\.([A-Z0-9_]+)\s*\|\|\s*'([^']+)'\s*\}\}$/.exec(
    expr,
  );
  assert.ok(match, `unexpected vars fallback expression: ${expr}`);
  const [, varName, fallback] = match;
  return vars[varName] || fallback;
}

function runReleaseSyncStep(
  step,
  {
    eventName = 'pull_request',
    repoName = 'QwenLM/qwen-code',
    headRepo = 'QwenLM/qwen-code',
    headRef = 'release/v0.29.9',
    prTitle = 'chore(release): v0.29.9',
    actor = 'qwen-code-review-bot',
    vars = {},
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'release-sync-'));
  const outputFile = join(dir, 'github-output');
  writeFileSync(outputFile, '');
  try {
    const res = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', step.runBlock],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: eventName,
          GITHUB_REPOSITORY: repoName,
          GITHUB_ACTOR: actor,
          GITHUB_OUTPUT: outputFile,
          HEAD_REPO: eventName === 'pull_request' ? headRepo : '',
          HEAD_REF: eventName === 'pull_request' ? headRef : '',
          PR_TITLE: eventName === 'pull_request' ? prTitle : '',
          RELEASE_SYNC_HEAD_PREFIX: evalDefaultExpr(
            step.envMap.RELEASE_SYNC_HEAD_PREFIX,
            vars,
          ),
          RELEASE_SYNC_TITLE_PREFIX: evalDefaultExpr(
            step.envMap.RELEASE_SYNC_TITLE_PREFIX,
            vars,
          ),
          RELEASE_SYNC_ACTOR: evalDefaultExpr(
            step.envMap.RELEASE_SYNC_ACTOR,
            vars,
          ),
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const outputs = Object.fromEntries(
      readFileSync(outputFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('=', 2)),
    );
    return { outputs, stdout: res.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const workflowPath of WORKFLOWS) {
  test(`${workflowPath} detects release sync PRs for qwen-code-review-bot, rejects dead/other actors, and honors vars.RELEASE_SYNC_ACTOR`, () => {
    const step = extractReleaseSyncStep(workflowPath);
    assert.equal(
      step.envMap.RELEASE_SYNC_ACTOR,
      "${{ vars.RELEASE_SYNC_ACTOR || 'qwen-code-review-bot' }}",
    );
    assert.ok(!step.raw.includes('qwen-code-ci-bot'));

    // Default actor matches live release-sync bot.
    assert.equal(
      runReleaseSyncStep(step, { actor: 'qwen-code-review-bot' }).outputs
        .skip_ci,
      'true',
    );

    // Deleted bot and arbitrary human actors stay fail-closed.
    assert.equal(
      runReleaseSyncStep(step, { actor: 'qwen-code-ci-bot' }).outputs.skip_ci,
      'false',
    );
    assert.equal(
      runReleaseSyncStep(step, { actor: 'external-user' }).outputs.skip_ci,
      'false',
    );

    // Fork PRs never skip CI even if the actor matches.
    assert.equal(
      runReleaseSyncStep(step, {
        actor: 'qwen-code-review-bot',
        headRepo: 'attacker/qwen-code',
      }).outputs.skip_ci,
      'false',
    );

    // vars.RELEASE_SYNC_ACTOR override still takes precedence over default.
    assert.equal(
      runReleaseSyncStep(step, {
        actor: 'custom-release-bot',
        vars: { RELEASE_SYNC_ACTOR: 'custom-release-bot' },
      }).outputs.skip_ci,
      'true',
    );
    assert.equal(
      runReleaseSyncStep(step, {
        actor: 'qwen-code-review-bot',
        vars: { RELEASE_SYNC_ACTOR: 'custom-release-bot' },
      }).outputs.skip_ci,
      'false',
    );
  });
}

test('ci.yml wires release-sync.workflow.test.mjs into both HELPER_TESTS_DEP_FREE and HELPER_TESTS', () => {
  const ci = readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8');
  const suite = '.github/scripts/ci/release-sync.workflow.test.mjs';
  for (const key of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
    const match = new RegExp(`^ {2}${key}: '([^']+)'$`, 'm').exec(ci);
    assert.ok(match, `missing ${key} in ci.yml`);
    assert.ok(
      match[1].split(/\s+/).includes(suite),
      `${suite} must be listed in ${key}`,
    );
  }
});
