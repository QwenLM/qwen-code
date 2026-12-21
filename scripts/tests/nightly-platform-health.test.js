/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = (file) =>
  parse(readFileSync(`.github/workflows/${file}.yml`, 'utf8'));
const health = workflow('nightly-platform-health');

// The replayed step opens with `set -euo pipefail` and derives `since` via GNU
// `date -u -d '12 hours ago'`: BSD date rejects the relative string, so the
// script dies before the mocked `gh` runs. The workflow only ever runs on
// ubuntu-latest, so probe the host rather than the platform — a Mac with GNU
// coreutils fronting PATH keeps the coverage.
const hasGnuDate =
  spawnSync('bash', ['-c', 'date -u -d "1 minute ago" +%s > /dev/null 2>&1'], {
    stdio: 'ignore',
  }).status === 0;

describe('overnight platform CI', () => {
  it('preserves native Live Host packaging without PR or merge-group allocation', () => {
    const live = workflow('live-host');
    expect(live.on).toEqual({
      schedule: [{ cron: '43 17 * * *' }],
      workflow_dispatch: null,
    });
    expect(live.jobs.test['runs-on']).toBe('macos-latest');
    expect(live.jobs.test.steps.map((step) => step.name)).toEqual([
      'Check out source',
      'Set up Node',
      'Install dependencies',
      'Typecheck Live Host',
      'Test Live Host',
      'Build Live Host',
      'Package unsigned Live Host app',
    ]);
  });

  it.skipIf(process.platform === 'win32' || !hasGnuDate).each([
    ['', '', 0],
    ['live-host.yml', '', 1],
    ['', 'e2e.yml', 1],
  ])(
    'detects a missing run (%s) or API failure (%s)',
    (missing, error, code) => {
      const result = spawnSync(
        'bash',
        [
          '-c',
          `
      gh() {
        [[ "$1 $2 $3" == 'api --method GET' && "$*" == *'branch=main -f event=schedule -f created=>='* ]] || return 2
        local path="\${4%/runs}" file
        file="\${path##*/}"
        [[ "$file" != "$FAKE_ERROR" ]] || return 1
        [[ "$file" != "$FAKE_MISSING" ]] || return 0
        printf 'test-sha\\tqueued\\tpending\\thttps://example.test/%s\\n' "$file"
      }
      GITHUB_STEP_SUMMARY=$(mktemp)
      trap 'cat "$GITHUB_STEP_SUMMARY"; rm -f "$GITHUB_STEP_SUMMARY"' EXIT
      ${health.jobs.check.steps[0].run}`,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            FAKE_MISSING: missing,
            FAKE_ERROR: error,
          },
        },
      );
      expect(result.status, result.stderr).toBe(code);
      expect(result.stdout).toContain(
        'sdk-java.yml: test-sha (queued/pending)',
      );
      if (missing)
        expect(result.stdout).toContain(`No scheduled main run for ${missing}`);
      if (error)
        expect(result.stdout).toContain(
          `Could not read the scheduled run for ${error}`,
        );
    },
  );
});
