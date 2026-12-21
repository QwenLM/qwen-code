/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { NATIVE_PLATFORM_SPECS } from '../release-packages.mjs';

const WORKFLOW = '.github/workflows/verify-session-scan-helper.yml';
const BATTERY = '.github/scripts/verify-session-scan-helper-parity.cjs';

const workflow = readFileSync(WORKFLOW, 'utf8');
const parsed = parse(workflow);
const on = parsed.on ?? parsed[true];

// A commented-out invocation still matches a raw-text search, so read the
// parsed run bodies and drop comment lines before looking for the command.
const commandLines = Object.values(parsed.jobs)
  .flatMap((job) => job.steps ?? [])
  .map((step) => step.run)
  .filter((run) => typeof run === 'string')
  .flatMap((run) => run.split('\n'))
  .map((line) => line.trim())
  .filter((line) => line !== '' && !line.startsWith('#'));

describe('verify-session-scan-helper triggers on its own parity battery', () => {
  // The assertion battery lives in a script, not inline in the workflow. If the
  // script is absent from a trigger path list, a PR that weakens an assertion
  // runs no lane at all and merges with every required check green.
  it('lists the battery script in the pull_request paths', () => {
    expect(on.pull_request.paths).toContain(BATTERY);
  });

  it('lists the battery script in the push paths', () => {
    expect(on.push.paths).toContain(BATTERY);
  });

  it('still lists the workflow file itself in both path lists', () => {
    expect(on.pull_request.paths).toContain(WORKFLOW);
    expect(on.push.paths).toContain(WORKFLOW);
  });

  // The two path lists are duplicated by hand; pinning the battery in each
  // still lets every other entry drift apart unseen.
  it('keeps the pull_request and push path lists identical', () => {
    expect([...on.push.paths].sort()).toEqual(
      [...on.pull_request.paths].sort(),
    );
  });

  it('invokes the battery script from a live run step', () => {
    expect(
      commandLines.filter((line) => line.startsWith(`node ${BATTERY} `)),
    ).toHaveLength(1);
  });

  // Reading run text alone cannot see a step made advisory: continue-on-error
  // or a disabling `if` leaves every text assertion green while the battery
  // stops gating anything.
  it('runs the battery step as a blocking, unconditional step', () => {
    const jobs = Object.values(parsed.jobs);
    const batterySteps = jobs
      .flatMap((job) => job.steps ?? [])
      .filter(
        (step) =>
          typeof step.run === 'string' && step.run.includes(`node ${BATTERY} `),
      );
    expect(batterySteps).toHaveLength(1);
    const [step] = batterySteps;
    // Require the keys to be absent rather than testing for a falsy value:
    // Actions evaluates `${{ true }}` and any real condition, and a job-level
    // key makes the whole lane advisory just as a step-level one does.
    expect(step['continue-on-error']).toBeUndefined();
    expect(step.if).toBeUndefined();
    const job = jobs.find((j) => (j.steps ?? []).includes(step));
    expect(job['continue-on-error']).toBeUndefined();
    expect(job.if).toBeUndefined();
  });

  it('carries no inline node -e payload in any run step', () => {
    expect(commandLines.length).toBeGreaterThan(0);
    expect(
      commandLines.filter((line) => /\bnode (-e|--eval)\b/.test(line)),
    ).toEqual([]);
  });

  it('has the battery script present in the tree', () => {
    expect(existsSync(BATTERY)).toBe(true);
  });
});

describe('verify-session-scan-helper matrix covers every shipped prebuilt target', () => {
  const include = parsed.jobs.verify.strategy.matrix.include;

  it('runs one matrix job per release target that ships session-scan', () => {
    const shipped = NATIVE_PLATFORM_SPECS.filter((spec) =>
      spec.requiredTools.includes('session-scan'),
    )
      .map((spec) => spec.vendorDir)
      .sort();
    expect(shipped.length).toBeGreaterThan(0);
    expect(include.map((entry) => entry.target).sort()).toEqual(shipped);
  });

  it('builds the Windows helper natively with the .exe committed binary suffix', () => {
    const win = include.find((entry) => entry.target === 'x64-win32');
    expect(win).toBeDefined();
    expect(win.runner).toMatch(/windows/);
    expect(win.rust_target).toBe('');
    expect(win.binary_suffix).toBe('.exe');
  });

  it('runs native cargo test on every natively built target, x64-win32 included', () => {
    const testStep = parsed.jobs.verify.steps.find(
      (step) => step.name === 'Run Rust unit tests',
    );
    expect(testStep).toBeDefined();
    // Only cross-compiled legs (riscv64) skip; the Windows leg builds natively
    // and must exercise the NTFS junction containment case.
    expect(testStep.if).toBe("${{ matrix.rust_target == '' }}");
    const nativeTargets = include
      .filter((entry) => (entry.rust_target ?? '') === '')
      .map((entry) => entry.target);
    expect(nativeTargets).toContain('x64-win32');
  });

  it('asserts presence rather than a POSIX exec bit for the Windows committed binary', () => {
    const verifyStep = parsed.jobs.verify.steps.find((step) =>
      String(step.name ?? '').startsWith('Verify committed binary'),
    );
    expect(verifyStep).toBeDefined();
    const run = String(verifyStep.run);
    // The committed .exe is 0644 like ripgrep's, so a blanket `test -x` would
    // red the Windows leg on a file that is correct by convention.
    expect(run).toContain('if [ "${TARGET}" = \'x64-win32\' ]; then');
    expect(run).toContain('test -f "${committed}"');
    expect(run).toContain('test -x "${committed}"');
    expect(run.indexOf('test -f')).toBeLessThan(run.indexOf('test -x'));
  });
});
