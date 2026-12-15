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
    const seed = verify.steps.find(
      (candidate) =>
        candidate.name === 'Prepare the trusted flakiness gate corepack seed',
    );
    const install = verify.steps.findIndex(
      (candidate) => candidate.name === 'Install and build PR app',
    );
    expect(seed).toBeDefined();
    expect(seed['continue-on-error']).toBe(true);
    expect(verify.steps.indexOf(seed)).toBeLessThan(install);
    expect(seed.run).toContain("git archive 'HEAD^1' -- package.json");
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
