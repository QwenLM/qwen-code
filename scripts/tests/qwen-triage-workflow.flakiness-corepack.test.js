/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const workflow = parse(
  readFileSync(
    new URL('../../.github/workflows/qwen-triage.yml', import.meta.url),
    'utf8',
  ),
);

function stepIn(jobName, stepName) {
  const step = workflow.jobs[jobName].steps.find(
    (candidate) => candidate.name === stepName,
  );
  expect(step).toBeDefined();
  return step.run;
}

describe('qwen-triage flakiness corepack', () => {
  it('seeds each isolated replay from the trusted pinned corepack', () => {
    const verify = workflow.jobs.verify;
    const record = verify.steps.find(
      (candidate) =>
        candidate.name === 'Record changed test files for the flakiness gate',
    );
    const seed = verify.steps.find(
      (candidate) =>
        candidate.name === 'Prepare the trusted flakiness gate corepack seed',
    );
    const install = verify.steps.findIndex(
      (candidate) => candidate.name === 'Install and build PR app',
    );
    expect(seed).toBeDefined();
    expect(seed['continue-on-error']).toBe(true);
    expect(verify.steps.indexOf(record)).toBeLessThan(
      verify.steps.indexOf(seed),
    );
    expect(verify.steps.indexOf(seed)).toBeLessThan(install);
    // The seed step runs as root on the verify pool: same startup-channel
    // scrub, credential blanks and clean re-exec as its sibling root steps.
    expect(seed.env).toEqual({
      BASH_ENV: '',
      GH_TOKEN: '',
      GITHUB_TOKEN: '',
      LD_AUDIT: '',
      LD_LIBRARY_PATH: '',
      LD_PRELOAD: '',
      POSIXLY_CORRECT: '1',
    });
    expect(seed.run).toMatch(
      /^\s*set -o posix\n\s*if \[\[ ! -o posix \]\]; then$/m,
    );
    expect(seed.run).toMatch(
      /^\s*if \[\[ \$\(\/usr\/bin\/id -u\) -eq 0 \]\] && \[\[ -n \$\{BASH_ENV:-\} \|\| -n \$\{LD_PRELOAD:-\} \|\| -n \$\{LD_AUDIT:-\} \|\| -n \$\{LD_LIBRARY_PATH:-\} \]\]; then$/m,
    );
    expect(seed.run).toContain('/usr/bin/pkill -KILL -u node');
    expect(seed.run).toMatch(
      /case "\$\{1:-\}" in[\s\S]*?--flake-seed-clean-child\) ;;[\s\S]*?_flake_body="\$\(<"\$\{BASH_SOURCE\[0\]\}"\)"[\s\S]*?LD_PRELOAD= LD_AUDIT= LD_LIBRARY_PATH= exec \/usr\/bin\/env -i[\s\S]*?\/usr\/bin\/bash --noprofile --norc -e -o pipefail -c "\$_flake_body" \S+ --flake-seed-clean-child/,
    );
    expect(seed.run).toContain(
      "export PATH='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'",
    );
    // The base manifest is read in the parent before env -i strips HOME's
    // git trust config, and copied into the seed from RUNNER_TEMP.
    const manifestCleanup = seed.run.indexOf(
      '/usr/bin/rm -f -- "${RUNNER_TEMP:?}/flake-seed-package.json"',
    );
    const manifestRead = seed.run.indexOf(
      "/usr/bin/git show 'HEAD^1:package.json'",
    );
    const reExec = seed.run.indexOf('exec /usr/bin/env -i');
    expect(manifestCleanup).toBeGreaterThan(-1);
    expect(manifestRead).toBeGreaterThan(manifestCleanup);
    expect(reExec).toBeGreaterThan(manifestRead);
    expect(seed.run).toContain(
      'cp "${RUNNER_TEMP:?}/flake-seed-package.json" "$manifest/package.json"',
    );
    expect(seed.run).toContain('COREPACK_HOME="$seed" corepack pnpm --version');
    expect(seed.run).toContain('assert.equal(ledger.hash, integrity)');
    expect(seed.run).toContain(
      'assert.equal(ledger.locator.reference, `${version}+${integrity}`)',
    );

    const gate = stepIn('verify', 'Flakiness gate: re-run changed test files');
    const copy = gate.indexOf('cp -a -- "$seed_dir"');
    const invoke = gate.indexOf('bash -c "${group_cmds[$i]}"');
    expect(gate).toContain('chown -h node:node "$inv_tmp"');
    expect(copy).toBeGreaterThan(-1);
    expect(gate).toContain(
      'seed_dir="$GATE_DIR/corepack-seed/v1/pnpm/$pinned_version"',
    );
    expect(gate).toContain(
      'pinned_version="$(cat "$GATE_DIR/corepack-seed/pinned-version" 2>/dev/null || true)"',
    );
    expect(gate).toContain("''|.|..|*[!0-9A-Za-z.+-]*) finish error");
    expect(invoke).toBeGreaterThan(copy);
    expect(gate.slice(copy, invoke)).toContain(
      'COREPACK_HOME="$inv_tmp/.cache/node/corepack" COREPACK_ENABLE_NETWORK=0',
    );
    expect(gate).toContain(
      "finish error 'the trusted pinned corepack seed is missing'",
    );
  });
});
