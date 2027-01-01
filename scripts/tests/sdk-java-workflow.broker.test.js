/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const sdk = parse(readFileSync('.github/workflows/sdk-java.yml', 'utf8'));
const release = parse(
  readFileSync('.github/workflows/release-sdk-java.yml', 'utf8'),
);
const steps = sdk.jobs.test.steps;
const check = steps.find(
  (s) => s.name === 'Verify Runtime Broker tenant cases',
);
const sha = 'a'.repeat(40);
const main = 'b'.repeat(40);
const historical = {
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_WORKFLOW_REF:
    'QwenLM/qwen-code/.github/workflows/release-sdk-java.yml@refs/heads/main',
  GITHUB_SHA: main,
  SOURCE_SHA: sha,
  HISTORICAL_SHA: sha,
};

it('checks both clean Broker paths once, outside fast and before uploads', () => {
  expect(check.if).toBe("${{ matrix.java == '21' }}");
  expect(check.env).toEqual({
    TIER: '${{ inputs.tier }}',
    HISTORICAL_SHA: '${{ inputs.historical_broker_sha }}',
    SOURCE_SHA: '${{ inputs.ref }}',
  });
  expect(check['continue-on-error']).toBeUndefined();
  expect(check.run).not.toContain('mvn');
  expect(steps.filter((s) => s.run?.includes('verify-broker'))).toEqual([
    check,
  ]);
  const producers = steps.filter((s) =>
    s.run?.includes('-Dtest=com/alibaba/qwen/code/runtimebroker/'),
  );
  expect(producers.map((s) => s.name)).toEqual([
    'Run Java SDK tests (self-hosted)',
    'Run Runtime Broker state tests',
  ]);
  for (const producer of producers) {
    expect(producer.run).toMatch(/runtimebroker\/[^\n]+ clean test/);
    expect(steps.indexOf(producer)).toBeLessThan(steps.indexOf(check));
  }
  expect(steps.indexOf(check)).toBeLessThan(
    steps.findIndex((s) => s.name === 'Upload Maven test reports on failure'),
  );
});

it('emits historical evidence only for the pinned annotated tag inside both histories', () => {
  const prepare = release.jobs.prepare;
  expect(prepare.outputs.historical_broker_sha).toBe(
    '${{ steps.preflight.outputs.historical_broker_sha }}',
  );
  expect(release.jobs.java_checks.with.historical_broker_sha).toBe(
    '${{ needs.prepare.outputs.historical_broker_sha }}',
  );
  expect(sdk.on.workflow_call.inputs.historical_broker_sha.default).toBe('');
  const prefix = prepare.steps
    .find((s) => s.id === 'preflight')
    .run.split('actual_version=')[0];
  const run = (env = {}) =>
    spawnSync(
      'bash',
      [
        '-ec',
        `
    git() {
      case "$1" in
        rev-parse) echo "$CURRENT_SHA" ;;
        ls-remote) if [[ "$2" == --refs ]]; then echo "$DIRECT"; else echo "$PEELED"; fi ;;
        merge-base) [[ "$3" == "$PEELED" && ( "$4" == "$CURRENT_SHA" || "$4" == df604f8edcbbf71ad1bfbf0f954ff793282433ea ) && "$4" != "$DENY" ]] ;;
        checkout) [[ "$3" == "$PEELED" ]] ;;
        *) return 1 ;;
      esac
    }
    GITHUB_OUTPUT=$(mktemp)
    trap 'rm -f "$GITHUB_OUTPUT"' EXIT
    ${prefix}
    cat "$GITHUB_OUTPUT"`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          CURRENT_SHA: main,
          RELEASE_TAG: release.env.RELEASE_TAG,
          DIRECT: main,
          PEELED: sha,
          DENY: '',
          GITHUB_OUTPUT: '',
          ...env,
        },
      },
    );
  expect(run().stdout.trim()).toBe(`historical_broker_sha=${sha}`);
  for (const env of [
    { DIRECT: '' },
    { PEELED: main },
    { RELEASE_TAG: 'sdk-java-v2' },
    { DENY: 'df604f8edcbbf71ad1bfbf0f954ff793282433ea' },
  ]) {
    const result = run(env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('');
  }
  for (const env of [{ PEELED: '' }, { DENY: main }])
    expect(run(env).status).toBe(1);
});

it('requires exact successful cases unless resuming the verified historical checkout', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'broker-proof-'));
  const run = (env = {}) =>
    spawnSync(
      'bash',
      [
        '-eo',
        'pipefail',
        '-c',
        `git() { [[ $# == 2 && "$1" == rev-parse && "$2" == HEAD ]] && echo ${sha}; }\n${check.run}`,
      ],
      {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, ...historical, HISTORICAL_SHA: '', ...env },
      },
    );
  try {
    const old = run(historical);
    expect(old.status, old.stderr).toBe(0);
    expect(old.stdout).toContain(
      '::warning::Historical Java SDK release: Broker tenant cases unverified',
    );
    expect(run({ TIER: 'fast' }).status).toBe(0);
    expect(run({ TIER: 'FAST' }).status).toBe(1);
    for (const env of [
      { HISTORICAL_SHA: '' },
      { GITHUB_EVENT_NAME: 'pull_request_review' },
      { GITHUB_WORKFLOW_REF: 'other' },
      { SOURCE_SHA: main },
      { GITHUB_SHA: sha },
      { SOURCE_SHA: main, HISTORICAL_SHA: main, GITHUB_SHA: sha },
    ]) {
      expect(run({ ...historical, ...env }).status).toBe(1);
    }
    const script = '.github/scripts/managed-agent-gate-unit-shards.mjs';
    mkdirSync(join(cwd, '.github/scripts'), { recursive: true });
    for (const code of [
      '',
      'process.exit(2)',
      "console.log('Verified both Broker tenant cases'); process.exitCode = 1",
    ]) {
      writeFileSync(join(cwd, script), code);
      expect(run().status).not.toBe(0);
    }
    copyFileSync(script, join(cwd, script));
    expect(run().status).toBe(1);
    const reports = join(
      cwd,
      'packages/managed-agent-server/verification/target/surefire-reports',
    );
    mkdirSync(reports, { recursive: true });
    const cases = [
      [
        'RuntimeBrokerStorageAdmissionTest',
        'preCreateBusyPreservesTheOriginalIdentityAcrossRetriesAndBrokerRestart',
      ],
      [
        'RuntimeExternalWorkspaceDrainTest',
        'lostMandatoryAckNeverStopsAndRetryCommitsReceiptBeforeRetiredCleanup',
      ],
    ].map(([cls, name]) => {
      const fqcn = `com.alibaba.qwen.code.runtimebroker.${cls}`;
      const attrs = `classname="${fqcn}" name="${name}"`;
      const pass = `<testcase ${attrs}/>`;
      const write = (body) =>
        writeFileSync(
          join(reports, `TEST-${fqcn}.xml`),
          `<testsuite>${body}</testsuite>`,
        );
      write(pass);
      return { attrs, pass, write, fqcn, name };
    });
    expect(run().status).toBe(0);
    const uppercaseFast = run({ TIER: 'FAST' });
    expect(uppercaseFast.status).toBe(0);
    expect(uppercaseFast.stdout).toContain('Verified both Broker tenant cases');
    const forged = run({ ...historical, GITHUB_WORKFLOW_REF: 'other' });
    expect(forged.status).toBe(0);
    expect(forged.stdout).toContain('Verified both Broker tenant cases');
    expect(forged.stdout).not.toContain('Historical Java SDK release');
    for (const { attrs, pass, write, fqcn, name } of cases) {
      const canonical = join(reports, `TEST-${fqcn}.xml`);
      const copy = join(reports, `TEST-${fqcn}-copy.xml`);
      rmSync(canonical);
      writeFileSync(copy, `<testsuite>${pass}</testsuite>`);
      expect(run().status).toBe(1);
      rmSync(copy);
      write(pass);
      writeFileSync(copy, `<testsuite>${pass}</testsuite>`);
      expect(run().status).toBe(1);
      rmSync(copy);
      for (const bad of [
        pass.replace(name, 'sibling'),
        pass.replace(fqcn, 'Other'),
        pass + pass,
        ...['failure', 'error', 'skipped'].map(
          (tag) => `<testcase ${attrs}><${tag}/></testcase>`,
        ),
      ]) {
        write(bad);
        const result = run();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`${fqcn}#${name}`);
      }
      write(
        pass +
          `<testcase classname="${fqcn}" name="sibling"><failure/></testcase>`,
      );
      const failedSibling = run();
      expect(failedSibling.status).toBe(1);
      expect(failedSibling.stderr).toContain(
        `${fqcn} reported a failed or errored test`,
      );
      write(pass);
    }
    const usage = spawnSync(process.execPath, [script, 'verify-broker'], {
      cwd,
      encoding: 'utf8',
    });
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('verify-broker <maven-module-dir>');
    const badArgs = spawnSync(
      process.execPath,
      [script, 'verify-broker', '/nonexistent', '', 'extra'],
      { cwd, encoding: 'utf8' },
    );
    expect(badArgs.status).toBe(2);

    const unreadable = join(reports, 'TEST-unreadable.xml');
    mkdirSync(unreadable);
    const ioError = run();
    expect(ioError.status).toBe(1);
    expect(ioError.stderr).toContain('::error::');
    rmSync(unreadable, { recursive: true, force: true });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
