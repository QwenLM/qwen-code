/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Shared publish-verify harness and the single branch->verdict table.
// qwen-triage-workflow.test.js and qwen-triage-verify-verdict-workflow.test.js
// both drive the real step script through here, so a new publisher input or a
// new terminal branch cannot drift between two private copies.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';

export const rawWorkflow = readFileSync(
  '.github/workflows/qwen-triage.yml',
  'utf8',
);
export const rawPreflightWorkflow = readFileSync(
  '.github/workflows/qwen-verify-preflight.yml',
  'utf8',
);

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function job(name) {
  const source =
    name === 'verify-preflight' ? rawPreflightWorkflow : rawWorkflow;
  const target = name === 'verify-preflight' ? 'preflight' : name;
  const start = source.indexOf(`\n  ${target}:`);
  if (start === -1) {
    return '';
  }
  const nextJob = source.slice(start + 1).search(/\n {2}\S/);
  return nextJob === -1
    ? source.slice(start)
    : source.slice(start, start + 1 + nextJob);
}

export function stepIn(jobName, stepName) {
  const scope = job(jobName);
  const escaped = escapeRegExp(stepName);
  const match = scope.match(
    new RegExp(
      `\\n\\s+- name:\\s*(['"])${escaped}\\1[\\s\\S]*?(?=\\n\\s+- name:\\s*['"]|$)`,
    ),
  );
  return match?.[0] ?? '';
}

// Byte-identical to the extraction the fidelity suite used before this module
// existed: the raw block scalar dedented by its ten-space indent.
export const publishScript = () =>
  stepIn('publish-verify', 'Post verification report comment')
    .match(/run: \|-\n([\s\S]*)$/)?.[1]
    .replace(/^ {10}/gm, '');

// The closed enum is a three-party wire contract shared by both producers
// (`publish-verify` in `.github/workflows/qwen-triage.yml` and the close-time
// finalizer in `.github/workflows/qwen-verify-cancel-on-close.yml`) plus the
// two consumer PRs, pinned once here. Four reason collapses are deliberate
// contract decisions, not oversights:
//   1. `incomplete:unavailable` covers both an agent-run failure and an
//      artifact-download failure;
//   2. `incomplete:skipped` covers both `VERDICT=skipped` and docs-only
//      `VERDICT=n/a`;
//   3. `incomplete:cancelled` covers both a cancelled verification job and the
//      close-time finalizer replacing a lingering running receipt after
//      confirming the run is `completed` (including rounds that finished
//      without publishing);
//   4. `failed:build_failed` covers build failures, non-`infra-error`
//      `pnpm install` failures, and any unrecognized `PREPARE_FAILURE_PHASE`.
// Splitting any collapsed pair once consumers exist is a wire-format break, so
// all four are recorded here rather than hidden.
export const ALLOWED_STATUSES = new Set([
  'passed',
  'passed_with_findings',
  'failed',
  'inconclusive',
  'incomplete',
]);

export const ALLOWED_REASONS = new Set([
  'merge_ready',
  'findings',
  'blocked',
  'flaky',
  'build_failed',
  'cancelled',
  'timeout',
  'infra_error',
  'skipped',
  'unavailable',
  'inconclusive',
]);

export const verdictMarker = (v) => `<!-- qwen-triage:verify-verdict=${v} -->`;

export const ALL_GREEN = '{"pass":10,"fail":0,"total":10,"transform":"none"}';
export const PR_RED =
  '{"pass":9,"fail":1,"total":10,"transform":"none","failures":[{"id":"head-regression","attribution":"pr"}]}';

export const HEADER_COMMENT_RE =
  /^<!-- qwen-triage:verify(?:-[a-z0-9-]+(?:=[^<>]+)?)? -->$/;
export const VERDICT_LINE_RE =
  /^<!-- qwen-triage:verify-verdict=([a-z_]+):([a-z_]+) -->$/;

// The verdict line is the LAST line of the contiguous comment header, right
// before the blank line that opens the visible Markdown: every existing lookup
// reads markers only from that header, so a future marker appended after the
// verdict would silently change what "last" means for consumers.
export function assertVerdictHeader(body, expectedVerdict, expectedHeadline) {
  const sepIdx = body.indexOf('\n\n');
  expect(sepIdx).toBeGreaterThan(0);
  const headerLines = body.slice(0, sepIdx).split('\n');
  const visible = body.slice(sepIdx + 2);

  for (const line of headerLines) {
    expect(line).toMatch(HEADER_COMMENT_RE);
  }
  expect(headerLines[0]).toBe('<!-- qwen-triage:verify -->');

  const verdictLines = headerLines.filter((l) =>
    l.startsWith('<!-- qwen-triage:verify-verdict='),
  );
  expect(verdictLines).toHaveLength(1);
  expect(headerLines[headerLines.length - 1]).toBe(verdictLines[0]);

  const match = VERDICT_LINE_RE.exec(verdictLines[0]);
  expect(match).not.toBeNull();
  const [, status, reason] = match;
  expect(ALLOWED_STATUSES.has(status)).toBe(true);
  expect(ALLOWED_REASONS.has(reason)).toBe(true);
  expect(`${status}:${reason}`).toBe(expectedVerdict);

  expect(
    visible.startsWith(`**Sandboxed verification: ${expectedHeadline}`),
  ).toBe(true);
  return headerLines;
}

export const fixture = () => {
  reportRemovedByHelper = false;
  assertionsOverridden = false;
  const dir = mkdtempSync(join(tmpdir(), 'verify-publish2-'));
  writeFileSync(
    join(dir, 'gh'),
    [
      '#!/usr/bin/env bash',
      'for a in "$@"; do case "$a" in body=@*) cp "${a#body=@}" "$GH_STUB_OUT";; esac; done',
      'case "$*" in *user*--jq*) echo qwen-code-ci-bot ;; *comments*GET*) echo "[]" ;; esac',
      'exit 0',
    ].join('\n'),
    { mode: 0o755 },
  );
  const art = join(dir, 'work', 'verify-results', 'prA-verify-1');
  mkdirSync(art, { recursive: true });
  writeFileSync(join(art, 'report.md'), DEFAULT_REPORT);
  writeFileSync(join(art, 'assertions.json'), ALL_GREEN);
  writeFileSync(
    join(dir, 'work', 'verify-results', 'prepare.log'),
    'npm ERR boom\n',
  );
  // The publish lane binds a live host review snapshot whenever VERIFY_HEAD_OID
  // is pinned; stand in for verify-pr-review-state.js so the shared fixture
  // yields a valid empty snapshot and a refusal classifier.
  writeReviewStateStub(dir);
  return dir;
};

const REVIEW_STATE_STUB_SOURCE = [
  "import { createHash } from 'node:crypto';",
  "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
  'if (process.argv[2] === "--classify-refusal") {',
  '  try {',
  '    for (const l of readFileSync(process.argv[4], "utf8").split("\\n").filter((x) => x.startsWith("  error ")).slice(0, 20)) {',
  '      process.stderr.write(`${l.slice(0, 300)}\\n`);',
  '    }',
  '  } catch {}',
  '  process.stdout.write("refused");',
  '  process.exit(0);',
  '}',
  'const isPrep = process.argv[2] === "--prepare-check";',
  'const [outDir, repo, pr, head] = process.argv.slice(isPrep ? 3 : 2);',
  'mkdirSync(outDir, { recursive: true });',
  "const rev = JSON.stringify({ threads: [], changeRequests: [], reviewCount: 0, reviewBodies: [], issueCommentCount: 0, issueComments: [] }, null, 2) + '\\n';",
  "const revSha = createHash('sha256').update(rev).digest('hex');",
  'writeFileSync(`${outDir}/review-threads.json`, rev);',
  "writeFileSync(`${outDir}/review-threads.sha256`, revSha + '\\n');",
  'const ctx = JSON.stringify({ repo, pr: Number(pr), headRefOid: head, reviewSha256: revSha, fidelityTriggerPaths: [] }, null, 2) + String.fromCharCode(10);',
  'const ctxSha = createHash("sha256").update(ctx).digest("hex");',
  'writeFileSync(`${outDir}/pr.json`, ctx);',
  "writeFileSync(`${outDir}/pr.sha256`, ctxSha + '\\n');",
  'if (isPrep) {',
  '  process.stdout.write(["--context", `${outDir}/pr.json`, "--context-sha256", ctxSha, "--review-threads", `${outDir}/review-threads.json`, "--review-threads-sha256", revSha].join("\\n") + "\\n");',
  '}',
].join('\n');

export function writeReviewStateStub(dir) {
  const stub = join(dir, 'review-state-stub.mjs');
  writeFileSync(stub, REVIEW_STATE_STUB_SOURCE);
  return stub;
}

// Render the publisher for a given outcome with a stubbed gh and the real
// artifact checker, and return the comment body it would post plus the step
// log. The publisher reads the agent's word only from verdict.txt beside the
// report, so AGENT_VERDICT names what the fixture writes there. NO_REPORT is
// set only by the rows below, so a later arm gets the fixture default back
// without clobbering arms that manage report.md themselves.
let reportRemovedByHelper = false;
let assertionsOverridden = false;
export const publish = (dir, env) => {
  const out = join(dir, `body-${env.NAME}.md`);
  const work = join(dir, 'work');
  const art = join(work, 'verify-results', 'prA-verify-1');
  const verdictFile = join(art, 'verdict.txt');
  rmSync(verdictFile, { force: true });
  if (env.AGENT_VERDICT) {
    writeFileSync(verdictFile, `${env.AGENT_VERDICT}\n`);
  }
  // Reset per call only what a previous row overrode: a red ledger from one
  // row must not leak into the next arm and silently demote its agent
  // verdict, while arms that manage assertions.json themselves keep it.
  if (env.ASSERTIONS_JSON) {
    writeFileSync(join(art, 'assertions.json'), env.ASSERTIONS_JSON);
    assertionsOverridden = true;
  } else if (assertionsOverridden) {
    writeFileSync(join(art, 'assertions.json'), ALL_GREEN);
    assertionsOverridden = false;
  }
  // The fixture ships a report, so the "no report" terminal shapes must say so
  // explicitly — otherwise they would be asserting the very claim the
  // publisher is no longer allowed to make without checking.
  const reportFile = join(art, 'report.md');
  if (env.NO_REPORT) {
    rmSync(reportFile, { force: true });
    reportRemovedByHelper = true;
  } else if (reportRemovedByHelper) {
    if (!existsSync(reportFile)) {
      writeFileSync(reportFile, DEFAULT_REPORT);
    }
    reportRemovedByHelper = false;
  }
  const res = spawnSync('bash', ['-c', publishScript()], {
    cwd: work,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      GH_STUB_OUT: out,
      GH_TOKEN: 'x',
      GITHUB_REPOSITORY: 'QwenLM/qwen-code',
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: '/dev/null',
      GITHUB_RUN_ID: '1',
      GITHUB_RUN_ATTEMPT: '1',
      PR_NUMBER: '7999',
      RUN_URL: 'u',
      VERIFY_RESULT: 'success',
      DOWNLOAD_OUTCOME: 'success',
      VERDICT: 'pass',
      AGENT_VERDICT: '',
      SKIP_REASON: '',
      PREPARE_FAILURE_PHASE: '',
      VERIFY_PR_REVIEW_STATE: join(dir, 'review-state-stub.mjs'),
      VERIFY_REVIEW_SHA256: REVIEW_STUB_SHA,
      VERIFY_HEAD_OID: 'a'.repeat(40),
      VERIFY_PR_CHECK: join(process.cwd(), 'scripts', 'verify-pr-check.mjs'),
      VERIFY_REPORT_SANITIZER: join(
        process.cwd(),
        'scripts',
        'verify-pr-sanitize-report.mjs',
      ),
      ...env,
    },
  });
  expect(res.status).toBe(0);
  // The shared checker returns its state on stdout, so its diagnostics go to
  // stderr; both streams land in the job log.
  return {
    body: readFileSync(out, 'utf8'),
    log: res.stdout,
    err: res.stderr,
  };
};
export const render = (dir, env) => publish(dir, env).body;

export const RUN_MARK = [
  '<!-- qwen-triage:verify -->',
  '<!-- qwen-triage:verify-run=41 -->',
];
const REVIEW_STUB_SNAPSHOT =
  JSON.stringify(
    {
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 0,
      issueComments: [],
    },
    null,
    2,
  ) + '\n';
export const REVIEW_STUB_SHA = createHash('sha256')
  .update(REVIEW_STUB_SNAPSHOT, 'utf8')
  .digest('hex');

export const DEFAULT_REPORT =
  '## real report\n\n## Methodology\n\n**Boundary.** CI verify lane.\n**Transform.** none.\n';

export const HEAD_MARK = `<!-- qwen-triage:verify-head=${'a'.repeat(40)} -->`;
export const WEAK = [...RUN_MARK, HEAD_MARK];
export const STRONG = [...WEAK, '<!-- qwen-triage:verify-substantive -->'];
export const FLAKY_MARK = '<!-- qwen-triage:verify-flaky -->';
export const FLAKY_WEAK = [...RUN_MARK, FLAKY_MARK, HEAD_MARK];
export const FLAKY_STRONG = [
  ...FLAKY_WEAK,
  '<!-- qwen-triage:verify-substantive -->',
];

// The single branch->verdict table: [shown headline fragment, expected header
// lines, publisher env, verdict]. NO_REPORT is declared per row, never derived
// from the expected header: deriving the input from the expectation lets a
// wrong expectation delete the report and pass instead of going red.
export const TERMINAL_BRANCH_CASES = [
  [
    'real report',
    STRONG,
    { AGENT_VERDICT: 'merge-ready' },
    'passed:merge_ready',
    '✅ passed — merge-ready (agent verdict)',
  ],
  [
    'incomplete — cancelled',
    WEAK,
    { VERIFY_RESULT: 'cancelled', NO_REPORT: '1' },
    'incomplete:cancelled',
    '⚠️ incomplete — cancelled',
  ],
  [
    'incomplete — cancelled',
    STRONG,
    { VERIFY_RESULT: 'cancelled', VERDICT: '' },
    'incomplete:cancelled',
    '⚠️ incomplete — cancelled',
  ],
  [
    'incomplete — infrastructure failure',
    WEAK,
    { VERIFY_RESULT: 'failure', VERDICT: '', NO_REPORT: '1' },
    'incomplete:infra_error',
    '⚠️ incomplete — infrastructure failure',
  ],
  [
    'incomplete — infrastructure failure',
    STRONG,
    { VERIFY_RESULT: 'failure', VERDICT: '' },
    'incomplete:infra_error',
    '⚠️ incomplete — infrastructure failure',
  ],
  [
    'not run — skipped',
    WEAK,
    { VERDICT: 'skipped', SKIP_REASON: 'closed', NO_REPORT: '1' },
    'incomplete:skipped',
    '⚠️ not run — skipped',
  ],
  [
    'not run — n/a',
    WEAK,
    { VERDICT: 'n/a', NO_REPORT: '1' },
    'incomplete:skipped',
    '⚠️ not run — n/a',
  ],
  [
    'results unavailable',
    WEAK,
    { DOWNLOAD_OUTCOME: 'failure', NO_REPORT: '1' },
    'incomplete:unavailable',
    '⚠️ incomplete — results unavailable',
  ],
  [
    'results unavailable',
    STRONG,
    { DOWNLOAD_OUTCOME: 'failure' },
    'incomplete:unavailable',
    '⚠️ incomplete — results unavailable',
  ],
  [
    'result artifact unavailable',
    FLAKY_STRONG,
    { DOWNLOAD_OUTCOME: 'failure', FLAKE_VERDICT: 'flaky' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate); result artifact unavailable',
  ],
  [
    'the PR could not be built',
    STRONG,
    { VERDICT: 'fail', PREPARE_FAILURE_PHASE: 'build' },
    'failed:build_failed',
    '❌ not passed — the PR could not be built',
  ],
  [
    'the PR could not be built',
    STRONG,
    { VERDICT: 'fail', PREPARE_FAILURE_PHASE: 'install' },
    'failed:build_failed',
    '❌ not passed — the PR could not be built',
  ],
  [
    'was unreachable from the runner',
    WEAK,
    {
      VERDICT: 'infra-error',
      PREPARE_FAILURE_PHASE: 'install',
      NO_REPORT: '1',
    },
    'incomplete:infra_error',
    '⚠️ incomplete — infrastructure failure',
  ],
  [
    'non-deterministic tests (flakiness gate)**',
    FLAKY_STRONG,
    { AGENT_VERDICT: 'merge-ready', FLAKE_VERDICT: 'flaky' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate)',
  ],
  [
    'job cancelled before the report',
    FLAKY_WEAK,
    { VERIFY_RESULT: 'cancelled', FLAKE_VERDICT: 'flaky', NO_REPORT: '1' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate); job cancelled before the report',
  ],
  [
    'job cancelled**',
    FLAKY_STRONG,
    { VERIFY_RESULT: 'cancelled', VERDICT: '', FLAKE_VERDICT: 'flaky' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate); job cancelled',
  ],
  [
    'the job then failed before the report',
    FLAKY_WEAK,
    {
      VERIFY_RESULT: 'failure',
      VERDICT: '',
      FLAKE_VERDICT: 'flaky',
      NO_REPORT: '1',
    },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate); the job then failed before the report',
  ],
  [
    'the job then failed**',
    FLAKY_STRONG,
    { VERIFY_RESULT: 'failure', VERDICT: '', FLAKE_VERDICT: 'flaky' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate); the job then failed',
  ],
  [
    'result artifact unavailable',
    FLAKY_WEAK,
    { DOWNLOAD_OUTCOME: 'failure', FLAKE_VERDICT: 'flaky', NO_REPORT: '1' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate); result artifact unavailable',
  ],
  [
    'real report',
    STRONG,
    { AGENT_VERDICT: 'merge-ready', FLAKE_VERDICT: 'pass' },
    'passed:merge_ready',
    '✅ passed — merge-ready (agent verdict)',
  ],
  [
    'passed with findings — non-blocking findings',
    STRONG,
    { AGENT_VERDICT: 'findings' },
    'passed_with_findings:findings',
    '✅ passed with findings — non-blocking findings, every scripted assertion passed (agent verdict)',
  ],
  [
    'findings reported (agent verdict)**',
    STRONG,
    { AGENT_VERDICT: 'findings', ASSERTIONS_JSON: PR_RED },
    'failed:findings',
    '❌ not passed — findings reported (agent verdict)',
  ],
  [
    'blocked (agent verdict)**',
    STRONG,
    { AGENT_VERDICT: 'blocked' },
    'failed:blocked',
    '❌ not passed — blocked (agent verdict)',
  ],
  [
    'blocked (agent verdict)**',
    STRONG,
    { AGENT_VERDICT: 'blocked', ASSERTIONS_JSON: PR_RED },
    'failed:blocked',
    '❌ not passed — blocked (agent verdict)',
  ],
  [
    'the agent could not reach a conclusion**',
    STRONG,
    { AGENT_VERDICT: 'inconclusive' },
    'inconclusive:inconclusive',
    '⚠️ inconclusive — the agent could not reach a conclusion',
  ],
  [
    'completed without a usable structured verdict**',
    STRONG,
    {},
    'inconclusive:inconclusive',
    '⚠️ inconclusive — completed without a usable structured verdict',
  ],
  [
    'completed without a usable structured verdict**',
    STRONG,
    { AGENT_VERDICT: 'merge-ready', ASSERTIONS_JSON: PR_RED },
    'inconclusive:inconclusive',
    '⚠️ inconclusive — completed without a usable structured verdict',
  ],
  [
    'the run ended in an unrecognized state**',
    STRONG,
    { VERDICT: 'bogus' },
    'inconclusive:inconclusive',
    '⚠️ inconclusive — the run ended in an unrecognized state',
  ],
  [
    'the run timed out with partial evidence**',
    STRONG,
    { VERDICT: 'timeout' },
    'incomplete:timeout',
    '⚠️ incomplete — the run timed out with partial evidence',
  ],
  [
    'infra-error (crash, OOM, or unwritable results)**',
    STRONG,
    { VERDICT: 'infra-error' },
    'incomplete:infra_error',
    '⚠️ incomplete — infra-error (crash, OOM, or unwritable results)',
  ],
  [
    'the agent run failed**',
    STRONG,
    { VERDICT: 'fail' },
    'incomplete:unavailable',
    '⚠️ incomplete — the agent run failed',
  ],
  [
    'non-deterministic tests (flakiness gate)**',
    FLAKY_STRONG,
    { AGENT_VERDICT: 'findings', FLAKE_VERDICT: 'flaky' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate)',
  ],
  [
    'non-deterministic tests (flakiness gate)**',
    FLAKY_STRONG,
    {
      AGENT_VERDICT: 'findings',
      ASSERTIONS_JSON: PR_RED,
      FLAKE_VERDICT: 'flaky',
    },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate)',
  ],
  [
    'non-deterministic tests (flakiness gate)**',
    FLAKY_STRONG,
    { AGENT_VERDICT: 'blocked', FLAKE_VERDICT: 'flaky' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate)',
  ],
  [
    'non-deterministic tests (flakiness gate)**',
    FLAKY_STRONG,
    { AGENT_VERDICT: 'inconclusive', FLAKE_VERDICT: 'flaky' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate)',
  ],
  [
    'non-deterministic tests (flakiness gate)**',
    FLAKY_STRONG,
    { VERDICT: 'timeout', FLAKE_VERDICT: 'flaky' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate)',
  ],
  [
    'non-deterministic tests (flakiness gate)**',
    FLAKY_STRONG,
    { VERDICT: 'fail', FLAKE_VERDICT: 'flaky' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate)',
  ],
  [
    'non-deterministic tests (flakiness gate)**',
    FLAKY_STRONG,
    { VERDICT: 'infra-error', FLAKE_VERDICT: 'flaky' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate)',
  ],
  [
    'non-deterministic tests (flakiness gate)**',
    FLAKY_WEAK,
    { FLAKE_VERDICT: 'flaky', NO_REPORT: '1' },
    'failed:flaky',
    '❌ not passed — non-deterministic tests (flakiness gate)',
  ],
];
