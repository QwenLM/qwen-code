/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
let cachedPatch;

export function hostileLaneEnvPatch(extra = {}) {
  if (!cachedPatch) {
    const dir = mkdtempSync(path.join(tmpdir(), 'qwen-lane-env-'));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
    const cacheFile = path.join(dir, 'passed.json');
    const built = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, 'scripts/ci/workspace-test-cache.mjs'),
        'record-passed',
        cacheFile,
        'packages/acp-bridge',
        'packages/serve',
        'packages/cli',
        'packages/channels/aone',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    if (built.status !== 0) {
      throw new Error(`Failed to build test cache: ${built.stderr}`);
    }
    const affectedFile = path.join(dir, 'affected.json');
    writeFileSync(
      affectedFile,
      JSON.stringify({
        workspaces: {
          'packages/acp-bridge': { mode: 'selected', files: [] },
          'packages/serve': { mode: 'selected', files: [] },
          'packages/cli': { mode: 'selected', files: [] },
          'packages/channels/aone': { mode: 'selected', files: [] },
        },
      }),
    );
    cachedPatch = {
      GITHUB_EVENT_NAME: 'pull_request',
      QWEN_CI_TEST_CACHE_FILE: cacheFile,
      QWEN_CI_AFFECTED_TESTS_FILE: affectedFile,
      QWEN_CI_WORKSPACE: 'packages/serve',
      QWEN_CI_AFFECTED_WORKSPACES: 'packages/serve',
      QWEN_CI_SKIP_UNIT_TESTS: '1',
      QWEN_CI_EXTRA_TESTS: 'packages/acp-bridge:src/missing.test.ts',
      QWEN_CI_SKIP_WORKFLOW_TESTS: '1',
      QWEN_CI_UNIT_TEST_ONLY: '1',
      QWEN_CI_SKIP_STANDALONE_RUNTIMES: '1',
    };
  }
  return { ...cachedPatch, ...extra };
}

export function withLaneEnvPollution(patch, fn) {
  const keys = Object.keys(patch);
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) process.env[k] = patch[k];
    return fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
