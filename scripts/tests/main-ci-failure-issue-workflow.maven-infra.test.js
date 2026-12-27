/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync('.github/workflows/main-ci-failure-issue.yml', 'utf8'),
);
const infraStep = workflow.jobs.analyze.steps.find(
  (step) => step.id === 'infra',
);

function classify(jobs, annotations, failedLogs = {}, overrides = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'maven-infra-'));
  try {
    writeFileSync(
      join(tmp, 'gh'),
      '#!/usr/bin/env bash\nfor arg; do\n  case "$arg" in\n    */check-runs/*/annotations) id="${arg##*check-runs/}"; key="ann${id%%/*}"; printf "%s\\n" "${!key}"; exit 0;;\n  esac\ndone\nexit 1\n',
      { mode: 0o755 },
    );
    writeFileSync(join(tmp, 'run-jobs.json'), JSON.stringify({ jobs }));
    const logDir = join(tmp, 'failed-logs');
    mkdirSync(logDir);
    for (const [jobId, contents] of Object.entries(failedLogs)) {
      writeFileSync(join(logDir, `${jobId}.log`), contents);
    }
    const output = join(tmp, 'output');
    const result = spawnSync(
      'bash',
      ['-c', infraStep.run.replace(/^\s*#.*$/gm, '')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${tmp}:${process.env.PATH}`,
          RUNNER_TEMP: tmp,
          GITHUB_OUTPUT: output,
          REPO: 'QwenLM/qwen-code',
          RUN_ATTEMPT: '1',
          WORKFLOW_NAME: 'SDK Java',
          INFRA_FAILURE_SIGNATURES: infraStep.env.INFRA_FAILURE_SIGNATURES,
          ann9001: annotations[9001] ?? '',
          ann9002: annotations[9002] ?? '',
          ...overrides,
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return readFileSync(output, 'utf8').trim();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function javaJob(
  id,
  checkId,
  steps = [
    { name: 'Set up Java', conclusion: 'success' },
    {
      name: 'Install and verify Managed Agent dependencies, tests, Checkstyle, and MySQL integration',
      conclusion: 'failure',
    },
    { name: 'Upload Maven test reports on failure', conclusion: 'success' },
  ],
) {
  return {
    id,
    name: 'Managed Agent unit and H2 tests / Java 21',
    conclusion: 'failure',
    check_run_url: `https://api.github.com/repos/QwenLM/qwen-code/check-runs/${checkId}`,
    steps,
  };
}

function mavenJobLog(
  errorLine,
  { deferredSuite = 'managed agent unit and H2 suite' } = {},
) {
  const lines = [
    "\uFEFF2026-12-23T19:48:08.6004877Z Current runner version: '2.338.2'",
    '2026-12-23T19:54:23.7190802Z [INFO] Scanning for projects...',
    '2026-12-23T19:54:35.3478893Z [INFO] BUILD SUCCESS',
    '\uFEFF2026-12-23T19:54:37.1357051Z [INFO] Scanning for projects...',
    '2026-12-23T20:31:11.5292121Z [INFO] BUILD FAILURE',
    '2026-12-23T20:31:11.5292422Z [INFO] ------------------------------------------------------------------------',
    '2026-12-23T20:31:11.5292802Z [INFO] Total time:  01:14 min',
    '2026-12-23T20:31:11.5293074Z [INFO] Finished at: 2026-12-24T04:31:11+08:00',
    '2026-12-23T20:31:11.5293451Z [INFO] ------------------------------------------------------------------------',
    ...(Array.isArray(errorLine) ? errorLine : [errorLine]).map(
      (line) => `2026-12-23T20:31:11.5303050Z ${line}`,
    ),
    '2026-12-23T20:31:11.5306897Z [ERROR] To see the full stack trace of the errors, re-run Maven with the -e switch.',
    '2026-12-23T20:31:11.5309412Z [ERROR] [Help 1] http://cwiki.apache.org/confluence/display/MAVEN/DependencyResolutionException',
  ];
  if (deferredSuite) {
    lines.push(
      `2026-12-23T20:31:11.9315218Z ##[error]Maven suite '${deferredSuite}' failed with status 1`,
    );
  }
  lines.push(
    '2026-12-23T20:31:11.9327753Z ##[error]Process completed with exit code 1.',
    '2026-12-23T20:31:11.9455702Z ##[group]Run actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a',
    'packages/managed-agent-server/verification/target/surefire-reports/*.txt',
  );
  return `${lines.join('\n')}\n`;
}

describe('main-ci-failure-issue.yml Maven transfer infra detection', () => {
  it('leaves INFRA_FAILURE_SIGNATURES equal to qwen-autofix.yml and rerun_infra code-free', () => {
    const autofix = parse(
      readFileSync('.github/workflows/qwen-autofix.yml', 'utf8'),
    );
    expect(infraStep.env.INFRA_FAILURE_SIGNATURES).toBe(
      autofix.env.INFRA_FAILURE_SIGNATURES,
    );
    expect(
      workflow.jobs.rerun_infra.steps.some((step) =>
        String(step.uses ?? '').startsWith('actions/checkout@'),
      ),
    ).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'classifies attempt-1 transient Maven transfer failures as infra_only=true and fails closed otherwise',
    () => {
      const transientLog = mavenJobLog(
        '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.junit.jupiter:junit-jupiter:jar:5.11.4 from/to pool-central-mirror (https://maven.aliyun.com/repository/public): status code: 503, reason phrase: Service Unavailable (503) -> [Help 1]',
      );
      // Maven 3.9 (pinned as 3.9.11 in sdk-java.yml) splits a resolution
      // failure across several [ERROR] lines instead of one.
      const multilineLog = mavenJobLog([
        '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not resolve dependencies for project com.alibaba:qwen-code-sdk:jar:1.0.0',
        '[ERROR] dependency: org.junit.jupiter:junit-jupiter:jar:5.11.4 (compile)',
        '[ERROR] \tCould not transfer artifact org.junit.jupiter:junit-jupiter:jar:5.11.4 from/to pool-central-mirror (https://maven.aliyun.com/repository/public): status code: 503, reason phrase: Service Unavailable (503)',
        '[ERROR] -> [Help 1]',
      ]);
      const testFailureLog = mavenJobLog(
        '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.5.6:test (default-test) on project qwen-managed-agent-verification: There are test failures.',
      );
      const genericAnnotations = {
        9001: "Maven suite 'managed agent unit and H2 suite' failed with status 1\nProcess completed with exit code 1.",
        9002: 'Process completed with exit code 1.',
      };
      const job1 = javaJob(1001, 9001);
      const job2 = javaJob(1002, 9002);

      // Single transient 503 on attempt 1 -> rerun instead of filing issue.
      expect(classify([job1], genericAnnotations, { 1001: transientLog })).toBe(
        'infra_only=true',
      );

      // Same verdict for the multi-line block the pinned Maven really emits.
      expect(classify([job1], genericAnnotations, { 1001: multilineLog })).toBe(
        'infra_only=true',
      );

      // A deterministic 404 sharing that block still files the issue.
      expect(
        classify([job1], genericAnnotations, {
          1001: mavenJobLog([
            '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not resolve dependencies for project com.alibaba:qwen-code-sdk:jar:1.0.0',
            '[ERROR] dependency: org.example:gone:jar:1.0.0 (compile)',
            '[ERROR] \tCould not find artifact org.example:gone:jar:1.0.0 in pool-central-mirror (https://maven.aliyun.com/repository/public)',
            '[ERROR] -> [Help 1]',
          ]),
        }),
      ).toBe('infra_only=false');

      // Same failure on attempt 2 -> file issue (never infinite rerun loop).
      expect(
        classify(
          [job1],
          genericAnnotations,
          { 1001: transientLog },
          { RUN_ATTEMPT: '2' },
        ),
      ).toBe('infra_only=false');

      // Mixed run: one transient 503 + one real Surefire failure -> file issue.
      expect(
        classify([job1, job2], genericAnnotations, {
          1001: transientLog,
          1002: testFailureLog,
        }),
      ).toBe('infra_only=false');

      // Missing downloaded log -> fail closed (file issue).
      expect(classify([job1], genericAnnotations, {})).toBe('infra_only=false');

      // Transient 503 alongside a gate reporter job -> rerun (reporter excluded).
      const reporter = {
        id: 1003,
        name: 'Report gate result',
        conclusion: 'failure',
        check_run_url:
          'https://api.github.com/repos/QwenLM/qwen-code/check-runs/9003',
        steps: [{ name: 'Report the tier result', conclusion: 'failure' }],
      };
      expect(
        classify(
          [job1, reporter],
          {
            ...genericAnnotations,
            9003: 'Process completed with exit code 1.',
          },
          { 1001: transientLog },
          { WORKFLOW_NAME: 'Managed Agent gate' },
        ),
      ).toBe('infra_only=true');

      // Genuine Surefire failure -> file issue.
      expect(
        classify([job1], genericAnnotations, { 1001: testFailureLog }),
      ).toBe('infra_only=false');

      // Mixed infra run: one runner-death annotation + one transient Maven 503 -> rerun.
      expect(
        classify(
          [job1, job2],
          {
            9001: 'lost communication with the server',
            9002: 'Process completed with exit code 1.',
          },
          { 1002: transientLog },
        ),
      ).toBe('infra_only=true');
    },
  );
});
