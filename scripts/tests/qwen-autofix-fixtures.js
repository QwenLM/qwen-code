/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect } from 'vitest';
import { parse } from 'yaml';

// A hung-runner bound, not a performance budget, so it rides the suite's own
// knob (scripts/tests/vitest.config.ts) instead of a figure measured on a
// quiet machine. Release run 33957952281: this harness's heaviest case costs
// 0.9s idle, the pool ran it past a hardcoded 30s, and the kill truncated the
// stub's recording — so a timeout surfaced as a content mismatch.
const subprocessTimeoutMs = Number(
  process.env.QWEN_SCRIPTS_TEST_TIMEOUT_MS ?? 90_000,
);

const workflow = readFileSync('.github/workflows/qwen-autofix.yml', 'utf8');
const issueWorkflow = readFileSync(
  '.github/workflows/qwen-autofix-issue.yml',
  'utf8',
);
const allAutofixWorkflows = `${issueWorkflow}\n${workflow}`;
// The review bot's fixed-ruling NOTE shape, defined ONCE at the workflow
// level and handed to every jq site as `--arg frf` (#9940 review, rounds
// 28-29); the runners below pass it exactly as the workflow does.
const fixedRulingShape =
  workflow.match(/^ {2}FIXED_RULING_FILTER: '([^\n]*)'$/m)?.[1] ?? '';
// Long-form rationale moved out of the YAML when the file approached
// GitHub's 500 KB start-runs limit; assertions that pin a REASON (rather
// than a code line) read it here.
const designDoc = readFileSync('.github/workflows/qwen-autofix.md', 'utf8');
const ciWorkflow = readFileSync('.github/workflows/ci.yml', 'utf8');
// The built-tree handoff steps by name from ci.yml: the signature admits exactly
// one of them, so a rename there has to move the cases below with it rather
// than leave a hand-typed copy asserting a name no run reports.
const handoffStepNames = [
  ...new Set(
    Object.values(parse(ciWorkflow).jobs)
      .flatMap((job) => job.steps ?? [])
      .filter(
        (step) =>
          /download-artifact/i.test(String(step.uses ?? '')) &&
          /built tree/i.test(String(step.name ?? '')),
      )
      .map((step) => step.name),
  ),
];
const firstDownloadStep = handoffStepNames.find(
  (name) => !/^Retry\b/i.test(name),
);
const releaseStepScript = readFileSync(
  '.github/scripts/run-release-step.sh',
  'utf8',
);
const sandboxImageResolverScript = readFileSync(
  '.github/scripts/resolve-sandbox-image.mjs',
  'utf8',
);
const reviewVerificationRunnerPath =
  '.github/scripts/run-autofix-review-verification.sh';
const reviewVerificationRunner = readFileSync(
  reviewVerificationRunnerPath,
  'utf8',
);
const pushAndReportScriptPath = '.github/scripts/autofix-push-and-report.sh';
const pushAndReportScript = readFileSync(pushAndReportScriptPath, 'utf8');
const heartbeatScriptPath = '.github/scripts/autofix-status-heartbeat.sh';
const heartbeatScript = readFileSync(heartbeatScriptPath, 'utf8');
const upsertDeferredScript = readFileSync(
  '.github/scripts/upsert-deferred-issue.sh',
  'utf8',
);
const autofixContractsScriptPath = '.github/scripts/check-autofix-contracts.sh';
const autofixContractsScript = readFileSync(autofixContractsScriptPath, 'utf8');
// The loop-owned lane exclusion list lives in ONE workflow env entry
// (R27-23); harnesses executing the real classifier blocks inject the
// REAL value read from the workflow, so a drift between the two fails
// here, not in production.
const loopOwnedLanesJson =
  workflow.match(/^ {2}LOOP_OWNED_LANES: '(.+)'$/m)?.[1] ?? '[]';
const autofixRunnerScriptPath = '.qwen/skills/autofix/scripts/run-agent.mjs';
const issueScanJob =
  issueWorkflow.match(
    /\n {2}scan:[\s\S]*?(?=\n {2}# ---|\n {2}[a-z][a-z0-9-]*:\n)/,
  )?.[0] ?? '';
const issueAssessJob =
  issueWorkflow.match(
    /\n {2}assess:[\s\S]*?(?=\n {2}# ---|\n {2}[a-z][a-z0-9-]*:\n)/,
  )?.[0] ?? '';
const issueClaimJob =
  issueWorkflow.match(
    /\n {2}claim:[\s\S]*?(?=\n {2}# ---|\n {2}[a-z][a-z0-9-]*:\n)/,
  )?.[0] ?? '';
const issueDevelopJob =
  issueWorkflow.match(
    /\n {2}develop:[\s\S]*?(?=\n {2}# ---|\n {2}[a-z][a-z0-9-]*:\n)/,
  )?.[0] ?? '';
const issuePublishJob =
  issueWorkflow.match(
    /\n {2}publish:[\s\S]*?(?=\n {2}[a-z][a-z0-9-]*:\n|$)/,
  )?.[0] ?? '';
const checkBotCredentialsStep =
  issueScanJob.match(
    /- name: 'Check bot credentials'[\s\S]*?(?=\n[ ]{6}- name: 'Find candidate issues')/,
  )?.[0] ?? '';
const routeStep =
  workflow.match(
    /- name: 'Decide phases'[\s\S]*?(?=\n[ ]{2}# ==========)/,
  )?.[0] ?? '';
const routeJob =
  workflow.match(/\n {2}route:[\s\S]*?(?=\n[ ]{2}# ==========)/)?.[0] ?? '';
const reviewScanJob =
  workflow.match(/\n {2}review-scan:[\s\S]*?(?=\n[ ]{2}# ==========)/)?.[0] ??
  '';
// The command lane (af-163): each of these steps is the visible half of a
// command route already accepted, and each carries CI_DEV_BOT_PAT on the
// persistent pool. Each is its job's only step, so the slice bounds on the
// GENERIC next job-level line rather than on whichever job follows today.
const commandStepOf = (name) =>
  workflow.match(
    new RegExp(`- name: '${name}'[\\s\\S]*?(?=\\n {2}\\S|$)`),
  )?.[0] ?? '';
const commandStepNames = [
  'Toggle takeover label',
  'Post re-arm marker',
  'Acknowledge takeover state change',
];
const commandSteps = commandStepNames.map(commandStepOf);
const issueAutofixJob =
  workflow.match(/\n {2}issue-autofix:[\s\S]*?(?=\n[ ]{2}# ==========)/)?.[0] ??
  '';
// Both slices bound on the GENERIC next-job shape, not the specific job
// that happens to follow today: inserting a job after review-address must
// shrink these slices instead of silently landing the newcomer's `runs-on`
// inside them. review-address is currently last, so it also allows EOF.
const buildCliJob =
  workflow.match(/\n {2}build-cli:[\s\S]*?(?=\n {2}[a-z][a-z0-9-]*:\n)/)?.[0] ??
  '';
const reviewAddressJob =
  workflow.match(
    /\n {2}review-address:[\s\S]*?(?=\n {2}[a-z][a-z0-9-]*:\n|$)/,
  )?.[0] ?? '';
// The sanitize step is inlined into each heavy job as a `run:` step (a
// local action would need a checkout it is meant to precede). issue-autofix's
// copy is the canonical text for the ordering and hardening assertions below.
const sanitizeStepOf = (job) =>
  job.match(
    /- name: 'Sanitize workspace git config'[\s\S]*?(?=\n[ ]{6}- name: ')/,
  )?.[0] ?? '';
// All four heavy jobs inline the SAME sanitize step (it must precede the
// checkout it protects, so it cannot be a shared action). The byte-identical
// pin below makes the hardening assertions cover every copy.
const sanitizeSteps = [
  sanitizeStepOf(issueAssessJob),
  sanitizeStepOf(issueDevelopJob),
  sanitizeStepOf(buildCliJob),
  sanitizeStepOf(reviewAddressJob),
];
const sanitizeStep = sanitizeSteps[0];
const publishPrStep =
  issuePublishJob.match(
    /- name: 'Publish PR'[\s\S]*?(?=\n[ ]{6}- name: 'Withdraw claim on failure')/,
  )?.[0] ?? '';
// The step's body lives in a sibling script (the workflow file was at 90% of
// GitHub's 500 KB start-runs limit, 98% of the repo's own gate). Assertions about what the round does when
// it pushes and reports belong to the script; assertions about when it runs and
// what reaches it belong to the `if:`/`env:` still in the YAML. Concatenating
// keeps both under one name, so a line moving between the two does not silently
// drop the invariant that pinned it.
const pushAndReportStepYaml =
  workflow.match(
    /- name: 'Push and report'[\s\S]*?(?=\n[ ]{6}- name: 'Report dry-run \/ failure')/,
  )?.[0] ?? '';
const pushAndReportStep = `${pushAndReportStepYaml}\n${pushAndReportScript}`;
// Census assertions below count sites across the whole pipeline. The push
// step's body is a sibling script now, and the issue lane lives in
// qwen-autofix-issue.yml, so counting `workflow` alone would let an extraction
// silently drop a site from the count it is meant to pin.
const workflowWithScripts = `${workflow}\n${issueWorkflow}\n${pushAndReportScript}`;
const prepareStep =
  workflow.match(
    /- name: 'Prepare branch and feedback'[\s\S]*?(?=\n[ ]{6}- name: 'Post autofix status comment')/,
  )?.[0] ?? '';
const reportDryRunFailureSteps =
  allAutofixWorkflows.match(
    /- name: 'Report dry-run \/ failure'[\s\S]*?(?=\n[ ]{6}- name: '|\n {6}# |$)/g,
  ) ?? [];
const issueAutofixReportStep =
  reportDryRunFailureSteps.find((step) => step.includes('pr-title.txt')) ?? '';
const reviewAddressReportStep =
  reportDryRunFailureSteps.find((step) =>
    step.includes('address-summary.md'),
  ) ?? '';
const withdrawClaimStep =
  issuePublishJob.match(
    /- name: 'Withdraw claim on failure'[\s\S]*?(?=\n[ ]{6}- name: 'Clean up autofix workdir'|$)/,
  )?.[0] ?? '';
const showRunArtifactsStep =
  issueDevelopJob.match(
    /- name: 'Show run artifacts'[\s\S]*?(?=\n[ ]{6}- name: 'Upload run artifacts')/,
  )?.[0] ?? '';
const prepareQwenCliSteps =
  allAutofixWorkflows.match(
    /- name: 'Prepare Qwen Code CLI'[\s\S]*?(?=\n[ ]{6}- name: '|\n {6}# )/g,
  ) ?? [];
const assessCandidatesStep =
  issueAssessJob.match(
    /- name: 'Assess candidates'[\s\S]*?(?=\n[ ]{6}- name: 'Upload assessment decision')/,
  )?.[0] ?? '';
const findCandidateIssuesStep =
  issueScanJob.match(
    /- name: 'Find candidate issues'[\s\S]*?(?=\n[ ]{6}- name: 'Fast-track decision')/,
  )?.[0] ?? '';
const readDecisionStep =
  issueClaimJob.match(
    /- name: 'Read decision'[\s\S]*?(?=\n[ ]{6}- name: 'Claim issue')/,
  )?.[0] ?? '';
const claimIssueStep =
  issueClaimJob.match(/- name: 'Claim issue'[\s\S]*$/)?.[0] ?? '';
const developFixStep =
  issueDevelopJob.match(
    /- name: 'Develop fix'[\s\S]*?(?=\n[ ]{6}- name: 'Verification gate')/,
  )?.[0] ?? '';
const triageAndAddressStep =
  workflow.match(
    /- name: 'Triage and address'[\s\S]*?(?=\n[ ]{6}- name: 'Verification gate')/,
  )?.[0] ?? '';
const repairDeterministicRejectionStep =
  workflow.match(
    /- name: 'Repair deterministic rejection'[\s\S]*?(?=\n[ ]{6}- name: 'Repair verification gate')/,
  )?.[0] ?? '';
const repairVerificationGateStep =
  workflow.match(
    /- name: 'Repair verification gate'[\s\S]*?(?=\n[ ]{6}- name: 'Finalize verification')/,
  )?.[0] ?? '';
const finalizeVerificationStep =
  workflow.match(
    /- name: 'Finalize verification'[\s\S]*?(?=\n[ ]{6}- name: 'Show run artifacts')/,
  )?.[0] ?? '';
const prepareBranchAndFeedbackStep =
  workflow.match(
    /- name: 'Prepare branch and feedback'[\s\S]*?(?=\n[ ]{6}- name: 'Post autofix status comment')/,
  )?.[0] ?? '';
// Whitespace-tolerant shape of a normalized ic.json fetch: re-indenting or
// re-wrapping the block must not break the presence/order pins using it.
const normalizedIcFetch =
  /issues\/\$\{PR\}\/comments" --paginate\s*\\?\s*\|\s*jq -s 'add \/\/ \[\]' > "\$\{WORKDIR\}\/ic\.json"/;
const postStatusCommentStep =
  workflow.match(
    /- name: 'Post autofix status comment'[\s\S]*?(?=\n[ ]{6}- name: 'Triage and address')/,
  )?.[0] ?? '';
const finalizeStatusCommentStep =
  workflow.match(
    /- name: 'Finalize autofix status comment'[\s\S]*?(?=\n[ ]{6}- name: '|$)/,
  )?.[0] ?? '';
const resetAutofixWorkspaceSteps =
  allAutofixWorkflows.match(
    /- name: 'Reset autofix workspace'[\s\S]*?(?=\n[ ]{6}- name: '|\n {6}# )/g,
  ) ?? [];
const verificationGateSteps =
  allAutofixWorkflows.match(
    /- name: 'Verification gate'[\s\S]*?(?=\n[ ]{6}- name: ')/g,
  ) ?? [];
const verificationGateBodies = [
  verificationGateSteps[0] ?? '',
  reviewVerificationRunner,
];
const quotedCriticalWitness = (label = '') =>
  [
    '**[Suggestion]** Add a regression assertion for the fallback path.',
    '',
    ...(label ? [label] : []),
    '```text',
    '**[Critical]** quoted fixture output',
    '```',
  ].join('\n');
const resolveSandboxImageSteps =
  allAutofixWorkflows.match(
    /- name: 'Resolve sandbox image'[\s\S]*?(?=\n[ ]{6}- name: ')/g,
  ) ?? [];
const installAndBuildSteps =
  allAutofixWorkflows.match(
    /- name: 'Install dependencies and build'[\s\S]*?(?=\n[ ]{6}- name: ')/g,
  ) ?? [];
const nodeSetupSteps =
  allAutofixWorkflows.match(
    /- name: 'Set up Node.js'[\s\S]*?(?=\n[ ]{6}- name: ')/g,
  ) ?? [];

// The gate script's bite check reads NUL-separated diff lists through
// `mapfile -d ''`, a bash >= 4.4 builtin: on a host whose `bash` is older
// (macOS ships 3.2) every spawn of the real script or the extracted block
// dies with `mapfile: command not found` before the semantics under test
// can run. The gate only executes on Linux runners, so the defect cannot
// exist in production; probe the host, not the platform — a Mac with a
// newer bash fronting PATH keeps the coverage (same shape as
// hasGnuRealpath in qwen-pr-review-workflow.test.js).
const hasBashMapfile =
  spawnSync('bash', ['-c', 'mapfile -d "" -t x <<< y'], { stdio: 'ignore' })
    .status === 0;

// sha256sum is GNU coreutils: a macOS host without the GNU toolchain
// (Homebrew ships it as gsha256sum) cannot run the staging step's digest
// lines — the step is written for the runner, where coreutils is always
// present. Probe the host like hasBashMapfile does; the pin gates only the
// verbatim phase of the staging witness, never its text pins.
const hasSha256sum =
  spawnSync('bash', ['-c', 'command -v sha256sum > /dev/null 2>&1'], {
    stdio: 'ignore',
  }).status === 0;

// The staleness-cutoff derivation executes `date -u -d "N minutes ago"`,
// GNU date syntax: BSD date (macOS without the GNU toolchain fronting PATH)
// rejects the relative string and prints nothing, so the executed witness
// reads NaN while the workflow itself only ever runs on Linux runners.
// Probe the host like hasBashMapfile does — a Mac with GNU coreutils
// fronting PATH keeps the coverage; the pin gates only the executed
// derivation, never its text pins.
const hasGnuDate =
  spawnSync('bash', ['-c', 'date -u -d "1 minute ago" +%s > /dev/null 2>&1'], {
    stdio: 'ignore',
  }).status === 0;

function readAutofixSkill() {
  return readFileSync('.qwen/skills/autofix/SKILL.md', 'utf8');
}

// A step's timeout-minutes, per runner class (af-050/af-125): a plain
// number applies to both; the address step carries the runner-split
// expression `${{ runner.environment == 'github-hosted' && <hosted> ||
// <selfHosted> }}`. Both self-review arms share the self-hosted cap.
function stepCapsOf(step) {
  const plain = step.match(/\n {8}timeout-minutes: (\d+)\n/)?.[1];
  if (plain !== undefined) {
    return { hosted: Number(plain), selfHosted: Number(plain) };
  }
  const perRunner = step.match(
    /\n {8}timeout-minutes: "\$\{\{ runner\.environment == 'github-hosted' && (\d+) \|\| (\d+) \}\}"\n/,
  );
  return {
    hosted: perRunner ? Number(perRunner[1]) : Number.NaN,
    selfHosted: perRunner ? Number(perRunner[2]) : Number.NaN,
  };
}

// The review-address job cap is runner-split (af-050): the runs-on
// self-hosted predicate repeated VERBATIM, because `runner` is not an
// allowed context in job-level timeout-minutes. Parse both arms AND pin
// the predicate against runs-on so the two copies cannot drift.
function jobCapsOf(jobBlock) {
  const expr = jobBlock.match(
    /\n {4}timeout-minutes: '\$\{\{ (.+) && (\d+) \|\| (\d+) \}\}'\n/,
  );
  expect(expr, 'review-address job timeout expression').toBeTruthy();
  const runsOnPredicate = jobBlock.match(
    /\n {4}runs-on: '\$\{\{ (.+) && fromJSON/,
  )?.[1];
  expect(runsOnPredicate, 'review-address runs-on predicate').toBeTruthy();
  expect(expr[1]).toBe(runsOnPredicate);
  return { selfHosted: Number(expr[2]), hosted: Number(expr[3]) };
}

function withRunnerDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'autofix-runner-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeQwenStub(dir, lines = []) {
  const stub = join(dir, 'qwen-stub.mjs');
  writeFileSync(stub, ['#!/usr/bin/env node', ...lines, ''].join('\n'));
  chmodSync(stub, 0o755);
  return stub;
}

function writeWorkdirStub(dir, lines) {
  return writeQwenStub(dir, [
    "import { writeFileSync } from 'node:fs';",
    "const prompt = process.argv[process.argv.indexOf('--prompt') + 1] ?? '';",
    'const workdir = prompt.match(/--workdir (\\S+)/)?.[1];',
    ...lines,
  ]);
}

function qwenResultLine({ result, errorMessage, isError = false }) {
  return `${JSON.stringify({
    type: 'result',
    subtype: isError ? 'error_during_execution' : 'success',
    is_error: isError,
    ...(result === undefined ? {} : { result }),
    ...(errorMessage === undefined ? {} : { error: { message: errorMessage } }),
  })}\n`;
}

function qwenInitLine({ model, version }) {
  return `${JSON.stringify({
    type: 'system',
    subtype: 'init',
    ...(model === undefined ? {} : { model }),
    ...(version === undefined ? {} : { qwen_code_version: version }),
  })}\n`;
}

function runAutofixRunner(args) {
  return spawnSync(process.execPath, [autofixRunnerScriptPath, ...args], {
    encoding: 'utf8',
  });
}

function runAddressReview(dir, stub, extraArgs = []) {
  return runAutofixRunner([
    '--mode',
    'address-review',
    '--pr',
    '5678',
    '--issue',
    '1234',
    '--workdir',
    dir,
    '--qwen-bin',
    stub,
    ...extraArgs,
  ]);
}

function runDevelopIssue(dir, stub) {
  return runAutofixRunner([
    '--mode',
    'develop-issue',
    '--issue',
    '1234',
    '--workdir',
    dir,
    '--qwen-bin',
    stub,
  ]);
}

// The idle-timeout sentinel detail exactly as run-agent.mjs's template
// emits it (with the observed 20-minute window filled in), and the retry
// headline the report step builds from it via
// CAUSE="ran out of time before finishing (${AGENT_TIMEOUT})".
// Single-sourced so the composition test can tie the runner's emission to
// these fixtures and to the workflow's classification needles.
const IDLE_NOW =
  'idle-timeout (no output for 1200000ms — the sandbox likely hung at startup)';
const IDLE_HEAD = `🤖 AutoFix ran out of time before finishing (${IDLE_NOW}) (attempt 2/100) — it will retry on the next scan.`;

// Shared fixture for the content-based validity checks: a repo whose
// origin/main..origin/feat span is the PR's own diff and whose
// origin/feat..feat commit is the round under verification.
// Ambient global/system git config (fsmonitor, hooks) must not reach the
// fixtures — under load it is a spawn-level flake source (R5-1).
const isolatedGitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
const validityFixture = (build) => {
  const dir = mkdtempSync(join(tmpdir(), 'autofix-validity-'));
  const git = (...args) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: isolatedGitEnv,
    });
  const write = (rel, content) => {
    mkdirSync(join(dir, dirname(rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@test');
  git('config', 'user.name', 'test');
  build.base({ git, write, dir });
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('checkout', '-qb', 'feat');
  build.pr({ git, write, dir });
  git('add', '-A');
  git('commit', '-qm', 'pr', '--allow-empty');
  git('update-ref', 'refs/remotes/origin/feat', 'feat');
  if (build.afterPr) {
    git('checkout', '-q', 'main');
    build.afterPr({ git, write, dir });
    git('add', '-A');
    git('commit', '-qm', 'main-advances', '--allow-empty');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('checkout', '-q', 'feat');
  }
  build.round({ git, write, dir });
  git('add', '-A');
  git('commit', '-qm', 'round', '--allow-empty');
  return { dir, git };
};

const freightHelper = () => {
  const m = reviewVerificationRunner.match(
    /(not_merge_freight\(\) \{[\s\S]*?\n\})/,
  )?.[1];
  expect(m).toBeTruthy();
  return m;
};

export {
  subprocessTimeoutMs,
  workflow,
  issueWorkflow,
  allAutofixWorkflows,
  fixedRulingShape,
  designDoc,
  ciWorkflow,
  handoffStepNames,
  firstDownloadStep,
  releaseStepScript,
  sandboxImageResolverScript,
  reviewVerificationRunnerPath,
  reviewVerificationRunner,
  pushAndReportScriptPath,
  pushAndReportScript,
  heartbeatScriptPath,
  heartbeatScript,
  upsertDeferredScript,
  autofixContractsScriptPath,
  autofixContractsScript,
  loopOwnedLanesJson,
  autofixRunnerScriptPath,
  checkBotCredentialsStep,
  routeStep,
  routeJob,
  reviewScanJob,
  commandStepOf,
  commandStepNames,
  commandSteps,
  issueAutofixJob,
  issueScanJob,
  issueAssessJob,
  issueClaimJob,
  issueDevelopJob,
  issuePublishJob,
  buildCliJob,
  reviewAddressJob,
  sanitizeStepOf,
  sanitizeSteps,
  sanitizeStep,
  publishPrStep,
  pushAndReportStepYaml,
  pushAndReportStep,
  workflowWithScripts,
  prepareStep,
  reportDryRunFailureSteps,
  issueAutofixReportStep,
  reviewAddressReportStep,
  withdrawClaimStep,
  showRunArtifactsStep,
  prepareQwenCliSteps,
  assessCandidatesStep,
  findCandidateIssuesStep,
  readDecisionStep,
  claimIssueStep,
  developFixStep,
  triageAndAddressStep,
  repairDeterministicRejectionStep,
  repairVerificationGateStep,
  finalizeVerificationStep,
  prepareBranchAndFeedbackStep,
  normalizedIcFetch,
  postStatusCommentStep,
  finalizeStatusCommentStep,
  resetAutofixWorkspaceSteps,
  verificationGateSteps,
  verificationGateBodies,
  quotedCriticalWitness,
  resolveSandboxImageSteps,
  installAndBuildSteps,
  nodeSetupSteps,
  hasBashMapfile,
  hasSha256sum,
  hasGnuDate,
  readAutofixSkill,
  stepCapsOf,
  jobCapsOf,
  withRunnerDir,
  writeQwenStub,
  writeWorkdirStub,
  qwenResultLine,
  qwenInitLine,
  runAutofixRunner,
  runAddressReview,
  runDevelopIssue,
  IDLE_NOW,
  IDLE_HEAD,
  isolatedGitEnv,
  validityFixture,
  freightHelper,
};
