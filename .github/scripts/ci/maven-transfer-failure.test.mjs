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
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isMavenTransferFailure } from './maven-transfer-failure.mjs';

const HELPER_PATH = fileURLToPath(
  new URL('./maven-transfer-failure.mjs', import.meta.url),
);
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function makeJob(steps) {
  return {
    id: 158896010172,
    name: 'Managed Agent unit and H2 tests / Java 21',
    conclusion: 'failure',
    steps,
  };
}

function ts(line, { bom = false } = {}) {
  return `${bom ? '\uFEFF' : ''}2026-12-23T20:31:11.5292121Z ${line}`;
}

function mavenTransferLog({
  errorLine = '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not resolve dependencies for project com.alibaba:qwen-code-sdk:jar:1.0.0: Could not transfer artifact org.junit.jupiter:junit-jupiter:jar:5.11.4 from/to pool-central-mirror (https://maven.aliyun.com/repository/public): status code: 503, reason phrase: Service Unavailable (503) -> [Help 1]',
  helpUrl = 'http://cwiki.apache.org/confluence/display/MAVEN/DependencyResolutionException',
  bodyLines = [],
  postMavenLines = [],
  deferredSuite = null,
  exitCode = 1,
  includePriorBuildSuccess = false,
  includeTrailingAlwaysStep = false,
  includeChunkBoms = false,
} = {}) {
  const lines = [
    ts("Current runner version: '2.338.2'", { bom: true }),
    ts(
      '##[group]Run actions/setup-java@be666c2fcd27ec809703dec50e508c2fdc7f6654',
    ),
    // Multiline `with:` inputs carry no ISO timestamp in real Actions logs.
    'packages/managed-agent-server/**/pom.xml',
    ts('##[endgroup]'),
  ];

  if (includePriorBuildSuccess) {
    lines.push(
      ts('[INFO] Scanning for projects...'),
      ts('[INFO] Building qwen-code-sdk 1.0.0'),
      ts('[INFO] BUILD SUCCESS'),
    );
  }

  lines.push(
    ts('[INFO] Scanning for projects...', { bom: includeChunkBoms }),
    ...bodyLines.map((line, index) =>
      ts(line, { bom: includeChunkBoms && index === 0 }),
    ),
    ts('[INFO] BUILD FAILURE'),
    ts(
      '[INFO] ------------------------------------------------------------------------',
    ),
    ts('[INFO] Total time:  12.345 s'),
    ts('[INFO] Finished at: 2026-12-23T20:31:11+08:00'),
    ts(
      '[INFO] ------------------------------------------------------------------------',
    ),
    ts(errorLine),
    ts('[ERROR]'),
    ts(
      '[ERROR] To see the full stack trace of the errors, re-run Maven with the -e switch.',
    ),
    ts(
      '[ERROR] Re-run Maven using the -X switch to enable full debug logging.',
    ),
    ts('[ERROR]'),
    ts(
      '[ERROR] For more information about the errors and possible solutions, please read the following articles:',
    ),
    ts(`[ERROR] [Help 1] ${helpUrl}`),
    ...postMavenLines.map((line) => ts(line)),
  );

  if (deferredSuite) {
    lines.push(
      ts(
        `##[error]Maven suite '${deferredSuite}' failed with status ${exitCode}`,
      ),
    );
  }
  lines.push(ts(`##[error]Process completed with exit code ${exitCode}.`));

  if (includeTrailingAlwaysStep) {
    lines.push(
      ts(
        '##[group]Run actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a',
      ),
      ts('with:'),
      'packages/managed-agent-server/verification/target/surefire-reports/*.txt',
      ts('Cleaning up orphan processes'),
    );
  }

  return `${lines.join('\n')}\n`;
}

describe('isMavenTransferFailure', () => {
  const singleFailedStep = makeJob([
    { name: 'Set up Java', conclusion: 'success' },
    { name: 'Run Java SDK tests', conclusion: 'failure' },
    { name: 'Upload Maven test reports on failure', conclusion: 'success' },
  ]);

  it('matches transient Maven transfer errors across real Actions log shapes', () => {
    const transientErrors = [
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0 from/to pool-central-mirror (https://maven.aliyun.com/repository/public): status code: 503, reason phrase: Service Unavailable (503) -> [Help 1]',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0 from/to central (https://repo.maven.apache.org/maven2): status code: 429, reason phrase: Too Many Requests (429) -> [Help 1]',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0 from/to central (https://repo.maven.apache.org/maven2): status: 502 Bad Gateway',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Transfer failed for https://maven.aliyun.com/repository/public/org/foo/bar/1.0/bar-1.0.jar 504 Gateway Timeout',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Transfer failed for https://maven.aliyun.com/repository/public/org/foo/bar/1.0/bar-1.0.jar - status code: 503',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0: Return code is: 503 , ReasonPhrase:Service Unavailable.',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0 from/to central: Read timed out -> [Help 1]',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer metadata org.foo:bar/maven-metadata.xml from/to central: Connect timed out',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0 from/to central: Connection reset',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0 from/to central: Premature end of Content-Length delimited message body (expected: 12000; received: 1024)',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0 from/to central: Unexpected end of file from server',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0 from/to central: Remote host terminated the handshake',
      '[ERROR] Failed to execute goal on project qwen-code-sdk: Failure to transfer org.foo:bar:1.0 from https://maven.aliyun.com/repository/public was cached in the local repository. Original error: Could not transfer artifact org.foo:bar:1.0 from/to pool-central-mirror: status code: 503',
    ];

    for (const errorLine of transientErrors) {
      const log = mavenTransferLog({
        errorLine,
        includePriorBuildSuccess: true,
        includeTrailingAlwaysStep: true,
        includeChunkBoms: true,
      });
      assert.equal(
        isMavenTransferFailure(singleFailedStep, log),
        true,
        errorLine,
      );
    }
  });

  it('matches sdk-java.yml deferred-exit logs with cache write-back warnings and suite error', () => {
    const log = mavenTransferLog({
      deferredSuite: 'managed agent unit and H2 suite',
      postMavenLines: [
        '##[warning]head of the queue as ticket 4 (fast) but the lock is held, and any ticket already parked in flock still goes first; holder visible from this host:',
        '12345 FLOCK flock /home/runner/.cache/qwen-code-ci/sdk-java-tests.lock',
        'Waiting for the sdk-java host lock as queue ticket 4 (fast, 240s left in a 300s budget)',
        '##[warning]Maven cache write-back skipped: the sdk-java host lock stayed busy for the full wait budget; the gate result above is unaffected',
      ],
      includePriorBuildSuccess: true,
      includeTrailingAlwaysStep: true,
      includeChunkBoms: true,
    });
    assert.equal(isMavenTransferFailure(singleFailedStep, log), true);
  });

  it('matches multi-module resume footer, standalone Help pointer, and ANSI escape sequences', () => {
    const log = mavenTransferLog({
      errorLine:
        '\u001b[1;31m[ERROR]\u001b[m Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.13.0:compile on project qwen-managed-agent-contracts: Could not transfer artifact org.foo:bar:1.0 from/to central: status code: 503',
      postMavenLines: [
        '[ERROR] -> [Help 1]',
        '[ERROR]',
        '[ERROR] After correcting the problems, you can resume the build with the command',
        '[ERROR]   mvn <args> -rf :qwen-managed-agent-contracts',
      ],
      helpUrl:
        'http://cwiki.apache.org/confluence/display/MAVEN/PluginResolutionException',
    });
    assert.equal(isMavenTransferFailure(singleFailedStep, log), true);
  });

  it('fails closed on deterministic HTTP errors, compile/test failures, and mixed -T 2 errors', () => {
    const deterministicCases = [
      // Deterministic 404 / 401 / 403
      mavenTransferLog({
        errorLine:
          '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:missing:1.0 from/to central: status code: 404, reason phrase: Not Found (404)',
      }),
      mavenTransferLog({
        errorLine:
          '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:priv:1.0 from/to central: status code: 401, reason phrase: Unauthorized (401)',
      }),
      mavenTransferLog({
        errorLine:
          '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:priv:1.0 from/to central: status code: 403, reason phrase: Forbidden (403)',
      }),
      // Surefire test failure
      mavenTransferLog({
        errorLine:
          '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.5.6:test (default-test) on project qwen-managed-agent-verification: There are test failures.',
        helpUrl:
          'http://cwiki.apache.org/confluence/display/MAVEN/MojoFailureException',
      }),
      // Non-transfer status 503 (e.g., application test error)
      mavenTransferLog({
        errorLine:
          '[ERROR] Failed to execute goal on project qwen-code-sdk: test server returned status code: 503',
      }),
      // Parallel -T 2 build with a compile error before a 503
      mavenTransferLog({
        bodyLines: [
          '[ERROR] COMPILATION ERROR :',
          '[ERROR] /workspace/Foo.java:[10,5] cannot find symbol',
        ],
      }),
      // Test printed 503 transfer string in stdout, then Surefire failed
      mavenTransferLog({
        bodyLines: [
          'mock output: Could not transfer artifact org.foo:bar:1.0: status code: 503',
        ],
        errorLine:
          '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.5.6:test: There are test failures.',
      }),
      // sdk-java write-back setup error annotation
      mavenTransferLog({
        deferredSuite: 'sdk-java test',
        postMavenLines: [
          '##[error]Maven cache write-back setup failed: flock exited 2',
        ],
      }),
      // Unexpected shell output after Maven footer without deferred suite marker
      mavenTransferLog({
        postMavenLines: ['post-maven script failed'],
      }),
      // Write-back warning without sdk-java deferred suite marker must fail closed
      mavenTransferLog({
        postMavenLines: ['##[warning]Maven cache write-back skipped'],
      }),
      // Deferred suite status does not match process exit code
      mavenTransferLog({
        deferredSuite: 'sdk-java test',
        exitCode: 1,
        postMavenLines: [
          "##[error]Maven suite 'sdk-java test' failed with status 2",
        ],
      }),
    ];

    for (const [index, log] of deterministicCases.entries()) {
      assert.equal(
        isMavenTransferFailure(singleFailedStep, log),
        false,
        `deterministic case #${index} must fail closed`,
      );
    }
  });

  it('fails closed when a recovered Maven failure is followed by BUILD SUCCESS or a non-Maven failure', () => {
    const recoveredThenFailed = [
      ts('[INFO] Scanning for projects...'),
      ts('[INFO] BUILD FAILURE'),
      ts(
        '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0: status code: 503',
      ),
      ts('[INFO] Scanning for projects...'),
      ts('[INFO] BUILD SUCCESS'),
      ts('check-failsafe-reports.js: missing test class'),
      ts('##[error]Process completed with exit code 1.'),
    ].join('\n');
    assert.equal(
      isMavenTransferFailure(singleFailedStep, recoveredThenFailed),
      false,
    );

    const buildSuccessBetweenScanAndFailure = [
      ts('[INFO] Scanning for projects...'),
      ts('[INFO] BUILD SUCCESS'),
      ts('[INFO] BUILD FAILURE'),
      ts(
        '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0: status code: 503',
      ),
      ts('##[error]Process completed with exit code 1.'),
    ].join('\n');
    assert.equal(
      isMavenTransferFailure(
        singleFailedStep,
        buildSuccessBetweenScanAndFailure,
      ),
      false,
    );
  });

  it('fails closed on cancelled/timed_out steps, mismatched failed-step counts, or missing Scanning marker', () => {
    const validLog = mavenTransferLog();
    assert.equal(
      isMavenTransferFailure(
        makeJob([
          { name: 'Run tests', conclusion: 'failure' },
          { name: 'Other step', conclusion: 'timed_out' },
        ]),
        validLog,
      ),
      false,
    );
    assert.equal(
      isMavenTransferFailure(
        makeJob([
          { name: 'Step 1', conclusion: 'failure' },
          { name: 'Step 2', conclusion: 'failure' },
        ]),
        validLog,
      ),
      false,
    );
    assert.equal(
      isMavenTransferFailure(
        makeJob([{ name: 'Step 1', conclusion: 'success' }]),
        validLog,
      ),
      false,
    );
    assert.equal(
      isMavenTransferFailure(
        singleFailedStep,
        validLog.replace('[INFO] Scanning for projects...', '[INFO] Starting'),
      ),
      false,
    );
  });

  it('supports CLI contract: exit 0 on transient Maven transfer, exit 1 on fail-closed', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'maven-transfer-cli-'));
    try {
      const jobsPath = join(tmp, 'run-jobs.json');
      const goodLog = join(tmp, 'good.log');
      const badLog = join(tmp, 'bad.log');
      writeFileSync(jobsPath, JSON.stringify({ jobs: [singleFailedStep] }));
      writeFileSync(
        goodLog,
        mavenTransferLog({ deferredSuite: 'sdk-java test' }),
      );
      writeFileSync(
        badLog,
        mavenTransferLog({
          errorLine:
            '[ERROR] Failed to execute goal on project qwen-code-sdk: Could not transfer artifact org.foo:bar:1.0: status code: 404',
        }),
      );

      const pass = spawnSync(
        process.execPath,
        [HELPER_PATH, jobsPath, String(singleFailedStep.id), goodLog],
        { encoding: 'utf8' },
      );
      assert.equal(pass.status, 0, pass.stderr);

      const reject = spawnSync(
        process.execPath,
        [HELPER_PATH, jobsPath, String(singleFailedStep.id), badLog],
        { encoding: 'utf8' },
      );
      assert.equal(reject.status, 1);

      const missing = spawnSync(
        process.execPath,
        [HELPER_PATH, jobsPath, '999999', goodLog],
        { encoding: 'utf8' },
      );
      assert.equal(missing.status, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('registers maven-transfer-failure.test.mjs in both HELPER_TESTS lists in ci.yml', () => {
    const ciYml = readFileSync(
      join(REPO_ROOT, '.github/workflows/ci.yml'),
      'utf8',
    );
    const suite = '.github/scripts/ci/maven-transfer-failure.test.mjs';
    for (const key of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
      const match = new RegExp(`^ {2}${key}:\\s+'([^']+)'`, 'm').exec(ciYml);
      assert.ok(match, `${key} missing from ci.yml`);
      assert.ok(
        match[1].split(/\s+/).includes(suite),
        `${suite} missing from ${key}`,
      );
    }
  });
});
