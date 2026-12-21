/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { parse } from 'yaml';
import { arePermissionBitsEnforced } from '../../packages/serve/src/support/test-utils/permission-bits.js';
import { bracketOf, isAlive, processState } from './workflow-helpers.js';

const workflow = readFileSync(
  '.github/workflows/qwen-code-pr-review.yml',
  'utf8',
);
const workflowsDir = '.github/workflows';
const workflowFiles = readdirSync(workflowsDir).filter((f) =>
  /\.ya?ml$/.test(f),
);

// The gates compare the requested reviewer against this repository-variable
// expression; the literal remains the offline fallback.
const botLogin = 'qwen-code-review-bot';
const botLoginExpression = `(vars.REVIEW_BOT_LOGIN || '${botLogin}')`;

// The supersede kill dir is minted under RUNNER_TEMP with a fixed prefix and
// never exported (R4-1), so the replay's forge stub can only DISCOVER it by
// listing that prefix. The two literals live in different files; renaming one
// side alone leaves the stub globbing nothing, the forged kill record never
// lands, and the refusal replay goes vacuously green. Derive the production
// prefix from the workflow text and pin the stub glob to it (the supersede
// suite asserts the pair).
const supersedeKillDirPrefix =
  workflow.match(/SUPERSEDE_KILL_DIR="[^\n]*?\/tmp\}\/([^."]+)\.XXXXXX/)?.[1] ??
  '';
const forgedKillDirGlob = `"\${RUNNER_TEMP}"/qwen-review-supersede-kill.*`;

// Capability probe, not a platform check: the FIFO wedge tests need
// mkfifo(1). vitest.config excludes win32 only, so the merge_group/schedule
// gated test_macos lane runs this suite too, and a host without mkfifo
// would throw ENOENT or vacuously pass (R11-7). Probe PRESENCE, not
// GNU-ness: BSD mkfifo rejects `--help`, so an exit-code probe skipped the
// whole FIFO coverage on every macOS host although macOS ships
// /usr/bin/mkfifo. With no operand both implementations print usage and
// exit non-zero without spawning anything; only ENOENT means "absent".
const hasMkfifo = (() => {
  const probe = spawnSync('mkfifo', [], { stdio: 'ignore' });
  return probe.error?.code !== 'ENOENT';
})();

// The truthful id(1) for the watcher-replay pin: production captures it
// before the $proxy_bin prepend; a hardcoded path is not portable to the
// BSD lane, so resolve it once like the mkfifo probe above.
const realIdPath = (() => {
  try {
    return execFileSync('bash', ['-c', 'command -v id'], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'id';
  }
})();

// The truthful path of a utility production captures before the $proxy_bin
// prepend — realIdPath's portability rationale, for the rest of the sweep.
function realUtilityPath(name) {
  try {
    return execFileSync('bash', ['-c', `command -v "${name}"`], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return '';
  }
}

// The review lane exports the production QWEN_CI_REAL_* captures into the
// reviewed agent's environment, and every replay harness below spreads
// process.env: inherited, a capture resolves a replayed
// `"${QWEN_CI_REAL_X:-x}"` read to the REAL utility instead of the
// bin-planted stub — the FIFO wedge tests then pass without a FIFO ever
// being swapped in, and a bound-removing regression ships green on exactly
// the lane the suite is documented to run on (R28-1). Neutralize EVERY
// inherited capture up front (empty reads as unset to the :- fallbacks,
// restoring PATH-stub resolution); the per-harness pins after the spread
// still override. A sweep, not a name list: the next capture production
// adds must not reopen the door.
function neutralizedRealPins() {
  return Object.fromEntries(
    Object.keys(process.env)
      .filter((k) => k.startsWith('QWEN_CI_REAL_'))
      .map((k) => [k, '']),
  );
}

// The CEDE kill-scope replay signals real processes, so it needs a real
// pkill(1) plus the real pgrep(1) that resolves the process group the
// escalation signals (R25-1). Capability probe, not a platform check
// (R11-7's rationale).
const realPkillPath = realUtilityPath('pkill');
const realPgrepPath = realUtilityPath('pgrep');

function checkAndReapPidFile(pidFile) {
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  if (!isAlive(pid)) return false;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Best-effort cleanup of survivor in mutant arm.
  }
  return true;
}

describe('qwen pr review runner routing', () => {
  it('requires a classified head and gives the review job a read-only token', () => {
    const jobs = parse(workflow).jobs;
    const review = jobs['review-pr'];
    expect(review.needs).toContain('review-trust');
    expect(review.if).toMatch(
      /needs\.review-trust\.result == 'success' &&\s+\(needs\.review-trust\.outputs\.untrusted == 'false' \|\| needs\.review-trust\.outputs\.untrusted == 'true'\) &&\s+needs\.review-trust\.outputs\.head_sha != '' &&/,
    );
    expect(review.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(review.defaults.run.shell).toBe(
      '/bin/bash --noprofile --norc -e -o pipefail {0}',
    );
    for (const name of ['review-trust', 'publish-review']) {
      const checkout = jobs[name].steps.find((step) =>
        step.uses?.startsWith('actions/checkout@'),
      );
      expect(checkout.with.ref).toBe(
        "${{ github.event_name == 'workflow_dispatch' && github.sha || github.event.repository.default_branch }}",
      );
    }
  });

  it('resolves trust only for triggers that can request a review', () => {
    // The trust job checks out the DEFAULT branch, while a
    // `pull_request_review` event runs this workflow file from the PR branch.
    // Resolving on every review verdict (the bot's own included) therefore
    // fails MODULE_NOT_FOUND for any PR that introduces a trust script and
    // turns two checks red per review. Pin the request-shaped gate so the
    // unconditional form cannot come back.
    const trustIf = String(parse(workflow).jobs['review-trust'].if);
    for (const event of [
      'workflow_dispatch',
      'pull_request_target',
      'issue_comment',
      'pull_request_review_comment',
      'pull_request_review',
    ]) {
      expect(trustIf).toContain(`github.event_name == '${event}'`);
    }
    expect(trustIf).toContain(
      "startsWith(github.event.review.body, '@qwen-code /review')",
    );
    expect(trustIf).not.toContain("github.event_name != 'issue_comment'");
    const reviewTrust = parse(workflow).jobs['review-trust'];
    expect(reviewTrust.needs).toContain('authorize');
    expect(trustIf).toContain('always()');
    expect(trustIf).toContain("needs.authorize.result == 'success'");
    expect(trustIf).toContain("needs.authorize.result == 'skipped'");
    const trustStep = reviewTrust.steps.find((step) => step.id === 'trust');
    expect(trustStep.env.VERIFIED_WRITE_PERMISSION).toBe(
      '${{ needs.authorize.outputs.verified_write_permission }}',
    );
  });

  it('isolates the long-running review job on self-hosted pools with fail-closed ephemeral gating', () => {
    // Review and autofix use separate runner pools; untrusted forks run inside
    // disposable ecs-qwen-ephemeral containers when enabled and never fall back
    // to GitHub-hosted runners.
    const jobs = parse(workflow).jobs;
    const delayJob = jobs['delay-automatic-review'];
    const reviewJob = jobs['review-pr'];
    const runsOn = String(reviewJob['runs-on']);

    expect(runsOn).toBe(
      '${{ (github.repository == \'QwenLM/qwen-code\' && vars.MAINTAINER_ECS_RUNNER_DISABLED != \'true\') && (needs.review-trust.outputs.untrusted == \'true\' && fromJSON(\'["self-hosted", "ecs-qwen-ephemeral"]\') || fromJSON(\'["self-hosted", "linux", "x64", "ecs-review"]\')) || fromJSON(\'["ubuntu-latest"]\') }}',
    );
    expect(reviewJob.container).toBeUndefined();
    expect(delayJob.needs).toContain('review-trust');
    expect(String(delayJob.if)).toContain(
      "vars.QWEN_REVIEW_EPHEMERAL_POOL_ENABLED == 'true'",
    );
    expect(String(reviewJob.if)).toContain(
      "vars.QWEN_REVIEW_EPHEMERAL_POOL_ENABLED == 'true'",
    );
    expect(String(reviewJob.if)).toContain(
      "vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true'",
    );
    const setupNode = reviewJob.steps.find(
      (s) => s.name === 'Setup Node.js for hosted review',
    );
    expect(setupNode.if).toContain(
      "needs.review-trust.outputs.untrusted == 'false'",
    );
  });

  it('caps ephemeral fork review and hosted fallback timeouts', () => {
    const jobs = parse(workflow).jobs;
    const reviewJob = jobs['review-pr'];
    const runStep = reviewJob.steps.find((s) => s.name === 'Run review');

    expect(String(reviewJob['timeout-minutes'])).toBe(
      "${{ (github.repository == 'QwenLM/qwen-code' && vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true') && (needs.review-trust.outputs.untrusted == 'true' && 120 || fromJSON(vars.QWEN_REVIEW_JOB_TIMEOUT_MINUTES)) || 90 }}",
    );
    expect(runStep.run).toContain('if [ "${UNTRUSTED_PR:-false}" = \'true\' ]');
    expect(runStep.run).toContain('EFFECTIVE_TIMEOUT_MINUTES=105');
    expect(runStep.run).toContain(
      'elif [ "${RUNNER_ENVIRONMENT:-}" != "self-hosted" ]',
    );
    expect(runStep.run).toContain('EFFECTIVE_TIMEOUT_MINUTES=75');
  });

  it('publishes the review identity without publishing the credential', () => {
    const jobs = parse(workflow).jobs;
    // `GET /user` answers 403 to the read-only job token, so the fork lane can
    // never name the account that posts its review. The trusted authorize job
    // already holds CI_BOT_PAT in its permission step — it checks out nothing
    // and reads no PR content — so the login is resolved there and published
    // alone; the credential stays where it already was.
    const authorize = jobs['authorize'];
    expect(authorize.outputs.review_login).toBe(
      '${{ steps.principal_permission.outputs.review_login }}',
    );
    // A new step would be a new credential surface, and the step list is
    // pinned by the routing test; the lookup rides the existing one.
    expect(authorize.steps.map((step) => step.name)).toEqual([
      'Check principal write permission',
    ]);
    const permission = authorize.steps[0];
    expect(permission.run).toContain(
      'review_login="$(gh api user --jq \'.login\' 2>/dev/null || true)"',
    );
    // Shape-checked before it is published, and empty is allowed: the lane
    // falls back to its own credential.
    expect(permission.run).toContain("''|*[!A-Za-z0-9-]*) review_login=''");
    expect(permission.run).toContain(
      'echo "review_login=${review_login}" >> "$GITHUB_OUTPUT"',
    );
    // The resolution runs before the automatic-arm early exit, or the fork
    // lane's ordinary pull_request_target run would publish nothing.
    expect(permission.run.indexOf('review_login="$(gh api user')).toBeLessThan(
      permission.run.indexOf('should_review=true'),
    );

    const review = jobs['review-pr'].steps.find((step) => step.id === 'review');
    expect(review.env.REVIEW_IDENTITY_LOGIN).toBe(
      '${{ needs.authorize.outputs.review_login }}',
    );
    // The fork allowlist is an explicit `env -i` list: an entry missing here
    // means the fork lane reviews anonymously and the ledger split, the
    // critical-marker re-check and the supersede witness all diverge.
    const start = review.run.indexOf('AGENT_ENV=(');
    const end = review.run.indexOf('set +e', start);
    const agentLaunch = review.run.slice(start, end);
    expect(agentLaunch).toContain(
      '"REVIEW_IDENTITY_LOGIN=${REVIEW_IDENTITY_LOGIN:-}"',
    );
    // …and the credential itself still never reaches the agent.
    expect(agentLaunch).not.toContain('CI_BOT_PAT');

    // The witness must read the resolved login BEFORE shelling out to
    // `gh api user`: the fork lane's call fails, and an unreadable identity
    // keeps the red failure instead of ceding.
    const witnessStart = review.run.indexOf('supersede_reverted_during_run()');
    expect(witnessStart).toBeGreaterThan(-1);
    const witness = review.run.slice(
      witnessStart,
      review.run.indexOf('\n\n', witnessStart),
    );
    const envAt = witness.indexOf('bot_login="${REVIEW_IDENTITY_LOGIN:-}"');
    const ghAt = witness.indexOf('api user --jq');
    expect(envAt).toBeGreaterThan(-1);
    expect(ghAt).toBeGreaterThan(envAt);
  });

  it('keeps privileged credentials away from the review agent', () => {
    const review = parse(workflow).jobs['review-pr'].steps.find(
      (step) => step.id === 'review',
    );
    // The token expression must invert the condition so the fork lane
    // resolves to the empty string (R1-2): `cond && '' || PAT` falls through
    // to the PAT because '' is falsy in GitHub expressions.
    expect(review.env.SECURITY_GITHUB_TOKEN).toContain(
      "!= 'true' && secrets.CI_BOT_PAT || ''",
    );
    expect(review.env.SECURITY_GITHUB_TOKEN).toContain('secrets.CI_BOT_PAT');
    expect(review.env.SECURITY_GITHUB_TOKEN).toContain(
      'needs.review-trust.outputs.untrusted',
    );
    expect(review.run).toContain('GH_TOKEN="$JOB_GH_TOKEN"');
    expect(review.env.JOB_GH_TOKEN).toBe('${{ github.token }}');
    expect(review.run).toContain(
      'git clone --shared -- "$GITHUB_WORKSPACE" "$AGENT_WORKSPACE"',
    );
    expect(review.run).toContain(
      'chown -R review-agent:review-agent "$QWEN_HOME" "$TMPDIR"',
    );
    expect(review.run).toContain(
      'runuser -u review-agent -- test -w "$protected_path"',
    );
    expect(review.env.OPENAI_API_KEY).toBe(
      "${{ needs.review-trust.outputs.untrusted != 'true' && secrets.REVIEW_OPENAI_API_KEY || '' }}",
    );
    expect(review.env.REVIEW_API_KEY_CANARY).toContain(
      "needs.review-trust.outputs.untrusted != 'true'",
    );
    expect(review.env.GITHUB_TOKEN).toContain(
      "!= 'true' && secrets.CI_BOT_PAT || ''",
    );
    const installTools = parse(workflow).jobs['review-pr'].steps.find(
      (s) => s.name === 'Install isolated review tools',
    );
    expect(installTools?.run).toContain(
      'if [ "${RUNNER_ENVIRONMENT:-}" != "self-hosted" ]',
    );
    expect(installTools?.run).toContain('[ -e /var/run/docker.sock ]');
    expect(installTools?.run).toContain(
      '/usr/sbin/runuser -u review-agent -- sudo -n true',
    );
    expect(installTools?.run).toContain('chmod 600 "$secret_file"');
    expect(installTools?.run).toContain(
      '/usr/sbin/runuser -u review-agent -- test -r "$secret_file"',
    );
    expect(review.run).toContain('/usr/bin/setpriv --no-new-privs');
    expect(review.run).toContain('UPSTREAM_API_KEY_FILE="$proxy_key"');
    expect(review.run).toContain(
      'AGENT_LAUNCH=(runuser -u review-agent -- env -i',
    );
    const start = review.run.indexOf('AGENT_ENV=(');
    const end = review.run.indexOf('set +e', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const agentLaunch = review.run.slice(start, end);
    expect(agentLaunch).toContain('"GH_TOKEN=$GH_TOKEN"');
    for (const secret of [
      'OPENAI_PROXY_CONTAINER',
      'OPENAI_PROXY_PORT',
      'PROXY_TOKEN',
      'FORK_OPENAI_API_KEY',
      'UPSTREAM_API_KEY',
      'SECURITY_GITHUB_TOKEN',
      'GITHUB_TOKEN',
      'GITHUB_EVENT_PATH',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'ACTIONS_RUNTIME_TOKEN',
    ]) {
      expect(agentLaunch).not.toContain(secret);
    }
    expect(review.run).toContain('OPENAI_API_KEY="${PROXY_TOKEN}"');
    expect(review.run).toContain('-u ACTIONS_ID_TOKEN_REQUEST_TOKEN');
    expect(review.run).not.toContain('UPSTREAM_API_KEY="$');
    expect(review.run).not.toContain('/usr/bin/docker run --detach');
    expect(review.run).not.toContain('docker inspect');
    expect(review.run).toContain('-u SECURITY_GITHUB_TOKEN -u GITHUB_TOKEN');
    expect(review.run).toContain('if [ "$FORK_LIFECYCLE_REVIEW" = \'true\' ]');
    // The loopback proxy keeps the literal loopback NO_PROXY. The ambient one
    // already carries the model host (configure_qwen_network appends it), so
    // inheriting it would send the proxy's upstream fetch direct and skip the
    // runner's egress proxy on hosts that need one.
    expect(review.run).toContain(
      'NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \\',
    );
    expect(agentLaunch).toContain(
      'QWEN_REVIEW_SALVAGE_POST=${QWEN_REVIEW_SALVAGE_POST:-}',
    );

    // The fork allowlist is an explicit `env -i` list, so every operator
    // decision the agent reads must be named there too. Two independent
    // sources of the same requirement: keys this step's `env:` declares (the
    // docs-nav profile rides QWEN_REVIEW_AUTOMATIC here) and names the run
    // sets or exports for itself (`export QWEN_REVIEW_SALVAGE_POST=1`); one
    // fork lane omits silently changes the plan and nothing in CI shows it.
    const stepEnv = Object.keys(review.env);
    // Shell names the run itself sets (plain assignment or export) — the
    // salvage pin, the proxy key and the deadlines are born this way, not
    // in the step's `env:` block.
    const shellNames = [
      ...review.run.matchAll(/^\s*(?:export )?([A-Z0-9_]+)=/gm),
    ].map((m) => m[1]);
    expect(shellNames.length).toBeGreaterThan(0);
    // `-u NAME` is two tokens, and only the names matter here.
    const launchBlock =
      review.run.match(/AGENT_LAUNCH=(\(env([\s\S]*?)\n\s*\))/)?.[2] ?? '';
    expect(launchBlock.length).toBeGreaterThan(0);
    const trustedUnsetNames = [...launchBlock.matchAll(/-u ([A-Z0-9_]+)/g)].map(
      (m) => m[1],
    );
    // Membership, not length: an equal-size swap of two names kept this list
    // green while the swapped-in credential was forwarded to the agent.
    expect([...trustedUnsetNames].sort()).toEqual([
      'ACTIONS_CACHE_URL',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'ACTIONS_RUNTIME_TOKEN',
      'ACTIONS_RUNTIME_URL',
      'GITHUB_TOKEN',
      'REVIEW_API_KEY_CANARY',
      'REVIEW_BASE_URL_CANARY',
      'SECURITY_GITHUB_TOKEN',
    ]);
    // Only the AGENT_ENV array entries — the launch line's own `env -i` and
    // the step-level exports above it are not the allowlist.
    const forkEnvBlock = agentLaunch.match(/AGENT_ENV=\(([\s\S]*?)\n\s*\)/);
    expect(forkEnvBlock).not.toBeNull();
    const forkEnvNames = [...forkEnvBlock[1].matchAll(/"([A-Z0-9_]+)=/g)]
      .map((m) => m[1])
      .filter((name) => !name.startsWith('QWEN_CI_REAL_'));
    // Every entry the fork allowlist forwards must forward a SOURCE that
    // exists upstream in ONE of the two places — otherwise it forwards an
    // empty string and the agent silently loses the decision. The source is
    // the `${SOURCE:-}` group, not the TARGET name: asserting the target
    // against the list it was parsed from can never fail (R4-20), which is
    // how the bare `$VAR` entry R3-2 cited went unchecked.
    expect(stepEnv).toContain('QWEN_REVIEW_AUTOMATIC');
    expect(stepEnv).toContain('QWEN_STREAM_IDLE_TIMEOUT_MS');
    expect(shellNames).toContain('QWEN_CI_REVIEW_SALVAGE_OK_FILE');
    expect(shellNames).toContain('QWEN_REVIEW_SALVAGE_POST');
    let forwardedEntries = 0;
    for (const [, , source] of forkEnvBlock[1].matchAll(
      /"([A-Z0-9_]+)=\$\{([A-Z0-9_]+):?-\}"/g,
    )) {
      if (source.startsWith('QWEN_CI_REAL_')) continue;
      forwardedEntries++;
      expect([...stepEnv, ...shellNames]).toContain(source);
    }
    expect(forwardedEntries).toBeGreaterThan(0);
    for (const key of [
      'QWEN_REVIEW_AUTOMATIC',
      'QWEN_CI_REVIEW_SALVAGE_OK_FILE',
      'QWEN_REVIEW_SALVAGE_POST',
      'QWEN_STREAM_IDLE_TIMEOUT_MS',
    ]) {
      expect(forkEnvNames).toContain(key);
    }
    // And nothing the trusted lane deliberately withholds may reach the fork
    // allowlist: an unset secret re-added there is the whole bug class.
    for (const name of trustedUnsetNames) {
      expect(forkEnvNames).not.toContain(name);
    }

    // The supersede signals are root-owned 0700; handing the directory to the
    // unprivileged agent would let it forge the cede marker (R3-2). It gets
    // READ access instead, on the fork lane only — the trusted lanes share
    // this job and have no review-agent user.
    expect(review.run).not.toContain(
      'runuser -u review-agent -- test -w "$SALVAGE_DIR"',
    );
    expect(review.run).not.toContain('chown review-agent "$SALVAGE_DIR"');
    expect(review.run).toContain('chgrp review-agent "$SALVAGE_DIR"');
    expect(review.run).toContain('chmod 0750 "$SALVAGE_DIR"');

    // Every step in this job that hands out the bot PAT must refuse the fork
    // lane, whichever step a later round adds. Enumerating names asserted the
    // FILTER's length, not the document (R3-20): a fourth guarded step shipped
    // unpinned because the list was hand-maintained. Two shapes are valid and
    // each is checked in the place it lives: a literal `secrets.CI_BOT_PAT`
    // env needs the step-`if` guard, and the review step's inline
    // `cond && PAT || ''` needs the same condition inside the expression.
    const patSteps = parse(workflow).jobs['review-pr'].steps.filter(
      (step) =>
        typeof step === 'object' &&
        JSON.stringify(step).includes('secrets.CI_BOT_PAT'),
    );
    expect(patSteps.length).toBeGreaterThan(0);
    const inlineGuard = new RegExp(
      "^\\$\\{\\{\\s*needs\\.review-trust\\.outputs\\.untrusted != 'true'\\s*&&\\s*secrets\\.CI_BOT_PAT",
    );
    for (const step of patSteps) {
      // Judge every place the PAT rides, not `env` alone: a `with:` input
      // selected the step but escaped the sweep, because `step.env` yielded
      // nothing to iterate. Two shapes are valid: a literal PAT env needs
      // the step-`if` guard, and the review step's inline `cond && PAT || ''`
      // needs the same condition inside the expression (R4-12).
      const occurrences = [];
      const collect = (node, path) => {
        if (typeof node === 'string') {
          if (node.includes('secrets.CI_BOT_PAT'))
            occurrences.push([path, node]);
        } else if (node && typeof node === 'object') {
          for (const [key, value] of Object.entries(node)) {
            collect(value, [...path, key]);
          }
        }
      };
      collect(step, []);
      // The selection matched the step, so the sweep must have found the hit
      // it selected it for — an assertion vacuous over an empty set is what
      // let the `with:` shape through (R4-12).
      expect(occurrences.length).toBeGreaterThan(0);
      for (const [path, value] of occurrences) {
        if (path[0] === 'env' && inlineGuard.test(value)) continue;
        expect(step.if).toContain(
          "needs.review-trust.outputs.untrusted != 'true'",
        );
      }
    }
    // Named once, because this is the step R3-20 cited: it carries a bare
    // `GH_TOKEN: secrets.CI_BOT_PAT` and must be in the guarded set above.
    expect(
      patSteps
        .filter((step) =>
          Object.values(step.env ?? {}).some(
            (v) =>
              String(v).trim() === '${{ secrets.CI_BOT_PAT }}' ||
              String(v).trim() === 'secrets.CI_BOT_PAT',
          ),
        )
        .map((step) => step.name),
    ).toContain('Report salvaged historical-head review');
    expect(review.run).toContain(
      '[ "$CURRENT_HEAD_SHA" != "$TRUSTED_HEAD_SHA" ]',
    );

    const publisher = parse(workflow).jobs['publish-review'];
    expect(publisher.uses).toBeUndefined();
    expect(publisher['runs-on']).toBe('ubuntu-latest');
    expect(publisher['timeout-minutes']).toBe(30);
    expect(String(publisher.if)).not.toContain('review_result');
    // The needs key list is load-bearing: a context a job never declared
    // does not exist, so the expression referencing it fails, and every
    // publication this job owns — the draft, the salvage note, the typed
    // failure body — silently stops. A meta-assertion over the `if` text
    // keeps that true for any key a later edit references (R3-13).
    const referenced = [
      ...String(publisher.if).matchAll(/needs\.([a-z0-9-]+)\./g),
    ].map((m) => m[1]);
    expect(referenced.length).toBeGreaterThan(0);
    for (const job of referenced) expect(publisher.needs).toContain(job);
    expect(publisher.needs).toEqual(
      expect.arrayContaining(['review-trust', 'review-pr']),
    );
    expect(publisher.if).toContain('always()');
    expect(String(publisher.if)).toContain(
      "needs.review-trust.outputs.untrusted == 'true'",
    );
    expect(String(publisher.if)).toContain(
      "needs.review-pr.outputs.review_mode == 'comment'",
    );
    expect(String(publisher.if)).toContain(
      "needs.review-pr.outputs.review_failed == 'true'",
    );
    expect(publisher.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'write',
      issues: 'write',
    });
    const publish = publisher.steps.find(
      (s) => s.name === 'Validate and publish COMMENT only',
    );
    expect(publish.env.ALLOW_STALE).toContain(
      'needs.review-pr.outputs.salvage_post',
    );
    expect(publish.env.MOVED_TO).toContain('salvage_moved_to');
    expect(publish.env.DOCS_ONLY_FAILED).toBe(
      '${{ needs.review-pr.outputs.docs_only_failed }}',
    );
    expect(publish.env.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
    expect(publish.run).toContain('review-publish-comment.mjs');
    const download = publisher.steps.find((step) =>
      step.uses?.startsWith('actions/download-artifact@'),
    );
    expect(download.with.name).toContain(
      'needs.review-pr.outputs.agent_run_attempt',
    );
    expect(download.with.name).not.toContain('github.run_attempt');
  });

  it('routes the command gate, review triggers, and write-access fork PRs to ECS, keeps the untrusted fork guard', () => {
    // authorize is the write-permission gate for /review and /resolve. It
    // loads CI_BOT_PAT but checks out nothing and runs no agent. Same-repo
    // PRs, API-verified write-access fork PRs (precheck-pr
    // verified_write_permission), and comment/review/dispatch command triggers
    // route to ECS; unverified pull_request_target fork PRs stay on
    // ubuntu-latest.
    const parsed = parse(workflow);
    const runsOn = String(parsed.jobs['authorize']['runs-on']);

    expect(runsOn).toBe(
      "${{ (github.repository == 'QwenLM/qwen-code' && vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true' && ((github.event.pull_request && (github.event.pull_request.head.repo.full_name == github.repository || needs.precheck-pr.outputs.verified_write_permission == 'true')) || github.event_name == 'issue_comment' || github.event_name == 'pull_request_review' || github.event_name == 'pull_request_review_comment' || github.event_name == 'workflow_dispatch')) && fromJSON('[\"self-hosted\", \"linux\", \"x64\", \"ecs-qwen\"]') || fromJSON('[\"ubuntu-latest\"]') }}",
    );
    expect(runsOn).not.toContain('author_association');
    // verified_write_permission is computed inside Check principal write
    // permission so comment/review triggers resolve the PR author separately
    // from should_review while pull_request_target forwards precheck-pr.
    expect(parsed.jobs['authorize'].outputs.verified_write_permission).toBe(
      '${{ steps.principal_permission.outputs.verified_write_permission }}',
    );
    // The command/review events must reach the persistent pool...
    expect(runsOn).toContain("github.event_name == 'issue_comment'");
    expect(runsOn).toContain("github.event_name == 'pull_request_review'");
    expect(runsOn).toContain(
      "github.event_name == 'pull_request_review_comment'",
    );
    expect(runsOn).toContain("github.event_name == 'workflow_dispatch'");
    // ...while PR-payload events keep the same-repo / API-verified guard, and
    // the hosted fallback + ECS kill switch stay for untrusted forks / disabled routing.
    expect(runsOn).toContain(
      'github.event.pull_request.head.repo.full_name == github.repository',
    );
    expect(runsOn).toContain("vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true'");
    expect(runsOn).toContain('fromJSON(\'["ubuntu-latest"]\')');
    // The ECS routing above is only safe while authorize stays checkout-free:
    // a `uses:` step (e.g. actions/checkout to read a label or config) would
    // execute contributor-authored files on the persistent pool with
    // CI_BOT_PAT in the step env while the expression pin stayed green. Scope
    // to authorize — other jobs in this workflow legitimately check out.
    const authorizeJob = parse(workflow).jobs['authorize'];
    expect(authorizeJob.steps.every((s) => s.uses === undefined)).toBe(true);
    // Pin the run: half of the premise too: the step inventory is exactly
    // the one permission step, and no event value is spliced into the shell
    // — everything must keep arriving through env:. A run-only debug step
    // interpolating github.event.comment.body adds no `uses:` key and would
    // slip past the assertion above.
    expect(authorizeJob.steps.map((s) => s.name)).toEqual([
      'Check principal write permission',
    ]);
    for (const s of authorizeJob.steps) {
      expect(String(s.run ?? '')).not.toContain('${{');
    }
    // On the persistent pool the step must also pin gh's config resolution:
    // GH_HOST plus a private, guarded GH_CONFIG_DIR, like qwen-autofix.yml's
    // route/review-scan. Without them a planted shared ~/.config/gh
    // (http_unix_socket) receives CI_BOT_PAT and can forge the permission
    // response that downstream jobs consume as should_review.
    const authorizeStep = authorizeJob.steps.find(
      (s) => s.id === 'principal_permission',
    );
    // Evaluate the live (comment-stripped) lines, not mere substrings: an
    // unguarded `export GH_CONFIG_DIR="$(mktemp ...)"` one-liner (a failed
    // mktemp then leaves it empty and gh falls back to the shared config) or
    // a preamble relocated below the first gh call must both red this test.
    const live = String(authorizeStep.run)
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    // Fail-closed guarded mint in the sibling route/review-scan shape.
    const guard =
      'if ! GH_CONFIG_DIR="$(mktemp -d "${RUNNER_TEMP}/authorize-gh-config.XXXXXX")"; then';
    expect(live).toContain('export GH_HOST=github.com');
    expect(live).toContain(guard);
    expect(live).toMatch(/exit 1\n\s*fi\n\s*export GH_CONFIG_DIR\n/);
    // Both pins must be exported BEFORE the first permission API call.
    const api = live.indexOf(
      'gh api "repos/${GITHUB_REPOSITORY}/collaborators/',
    );
    expect(api).toBeGreaterThan(-1);
    expect(live.indexOf('export GH_HOST=github.com')).toBeLessThan(api);
    expect(live.indexOf(guard)).toBeLessThan(api);
    // The body must execute no repository code: on the pool the cwd is the
    // reused $GITHUB_WORKSPACE, which other lanes fill with contributor
    // files, so a relative-path or interpreter invocation here would run a
    // planted file with CI_BOT_PAT in the environment.
    expect(live).not.toMatch(/(^|[\s;&|(`'"])(\.{1,2}\/)/m);
    expect(live).not.toMatch(
      /(^|[\s;&|(`])(?:[^\s;&|()`'"]*\/)?(source|bash|sh|node|python[0-9.]*|npx|npm|pnpm|yarn)(\s|$)/m,
    );
  });

  it('computes verified_write_permission separately from should_review across pull_request_target, comment, review, and dispatch events (replayed)', () => {
    const authorizeJob = parse(workflow).jobs['authorize'];
    // The dispatch cases below only reach a runner while authorize.if admits
    // the review commands: with a resolve-only clause the job is skipped,
    // VERIFIED_WRITE_PERMISSION arrives empty, and review-pr's pool gate then
    // skips a verified writer's own-fork dispatch review.
    expect(String(authorizeJob.if)).toMatch(
      /github\.event_name == 'workflow_dispatch' &&\s*\(github\.event\.inputs\.command == 'resolve' \|\|\s*github\.event\.inputs\.command == 'review' \|\|\s*github\.event\.inputs\.command == ''\)/,
    );
    const authorizeStep = authorizeJob.steps.find(
      (s) => s.id === 'principal_permission',
    );
    const runAuth = ({
      eventName,
      prAction = '',
      commentUser = '',
      reviewUser = '',
      sender = '',
      prAuthor = '',
      precheckVerifiedWrite = '',
      permissionsByUser = {},
      dispatchPrNumber = '',
      dispatchPrAuthor = '',
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-review-auth-'));
      try {
        const binDir = join(dir, 'bin');
        const runnerTemp = join(dir, 'temp');
        const outputFile = join(dir, 'github-output');
        const summaryFile = join(dir, 'github-summary');
        const callLog = join(dir, 'calls.log');
        mkdirSync(binDir);
        mkdirSync(runnerTemp);
        writeFileSync(outputFile, '');
        writeFileSync(summaryFile, '');
        writeFileSync(callLog, '');

        const cases = Object.entries(permissionsByUser)
          .map(
            ([u, p]) =>
              `  repos/QwenLM/qwen-code/collaborators/${u}/permission) printf '%s\\n' ${JSON.stringify(p)}; exit 0 ;;`,
          )
          .join('\n');
        const pullsCase = dispatchPrAuthor
          ? `  repos/QwenLM/qwen-code/pulls/${dispatchPrNumber}) printf '%s\\n' ${JSON.stringify(dispatchPrAuthor)}; exit 0 ;;\n`
          : '';
        writeFileSync(
          join(binDir, 'gh'),
          `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(callLog)}
case "$2" in
  user) printf 'qwen-code-review-bot\\n'; exit 0 ;;
${pullsCase}${cases}
  *) printf 'HTTP 404: Not Found\\n' >&2; exit 1 ;;
esac
`,
        );
        chmodSync(join(binDir, 'gh'), 0o755);

        const res = spawnSync(
          '/bin/bash',
          ['--noprofile', '--norc', '-c', authorizeStep.run],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${binDir}:${process.env.PATH ?? ''}`,
              RUNNER_TEMP: runnerTemp,
              GITHUB_REPOSITORY: 'QwenLM/qwen-code',
              GITHUB_OUTPUT: outputFile,
              GITHUB_STEP_SUMMARY: summaryFile,
              GH_TOKEN: 'stub-token',
              EVENT_NAME: eventName,
              PR_ACTION: prAction,
              COMMENT_USER: commentUser,
              REVIEW_USER: reviewUser,
              SENDER: sender,
              PR_NUMBER: '42',
              PRECHECK_VERIFIED_WRITE: precheckVerifiedWrite,
              PR_AUTHOR: prAuthor,
              DISPATCH_PR_NUMBER: dispatchPrNumber,
            },
          },
        );
        const outputs = Object.fromEntries(
          readFileSync(outputFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => l.split('=', 2)),
        );
        const calls = readFileSync(callLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean);
        return { status: res.status, outputs, calls };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // 1. Maintainer requests review on an external fork PR: should_review=true,
    //    verified_write_permission stays false (never promoted from requester).
    const reqExternal = runAuth({
      eventName: 'pull_request_target',
      prAction: 'review_requested',
      sender: 'maintainer',
      prAuthor: 'outsider',
      precheckVerifiedWrite: 'false',
      permissionsByUser: { maintainer: 'write', outsider: 'none' },
    });
    expect(reqExternal.status).toBe(0);
    expect(reqExternal.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'false',
      review_login: 'qwen-code-review-bot',
    });

    // 2. Maintainer comments /review on their own fork PR (review / review_comment / issue_comment):
    //    reuses the principal lookup (1 API call) and emits verified_write_permission=true.
    for (const [eventName, extra] of [
      ['issue_comment', { commentUser: 'maintainer' }],
      ['pull_request_review', { reviewUser: 'maintainer' }],
      ['pull_request_review_comment', { commentUser: 'maintainer' }],
    ]) {
      const ownFork = runAuth({
        eventName,
        prAuthor: 'maintainer',
        permissionsByUser: { maintainer: 'admin' },
        ...extra,
      });
      expect(ownFork.status, eventName).toBe(0);
      expect(ownFork.outputs, eventName).toEqual({
        should_review: 'true',
        verified_write_permission: 'true',
        review_login: 'qwen-code-review-bot',
      });
      // One permission lookup for the principal — the author, here — plus the
      // single identity read every branch owes the fork lane. Counting them
      // apart keeps the "reused lookup" intent from hiding behind the extra
      // call, and pins that the identity is resolved once, not per branch.
      expect(
        ownFork.calls.filter((call) => call.includes('/collaborators/')),
        eventName,
      ).toHaveLength(1);
      expect(
        ownFork.calls.filter((call) => call === 'api user --jq .login'),
        eventName,
      ).toHaveLength(1);
    }

    // 3. Maintainer comments /review on an external or read-only collaborator's fork PR:
    //    should_review=true, verified_write_permission=false (fail-closed).
    for (const [author, perm] of [
      ['outsider', 'none'],
      ['reader', 'read'],
    ]) {
      const extFork = runAuth({
        eventName: 'pull_request_review_comment',
        commentUser: 'maintainer',
        prAuthor: author,
        permissionsByUser: { maintainer: 'write', [author]: perm },
      });
      expect(extFork.status, author).toBe(0);
      expect(extFork.outputs, author).toEqual({
        should_review: 'true',
        verified_write_permission: 'false',
        review_login: 'qwen-code-review-bot',
      });
      expect(
        extFork.calls.filter((call) => call.includes('/collaborators/')),
        author,
      ).toHaveLength(2);
    }

    // 4. Maintainer comments /review on another maintainer's fork PR:
    //    both should_review and verified_write_permission are true.
    const peerFork = runAuth({
      eventName: 'pull_request_review',
      reviewUser: 'maintainerA',
      prAuthor: 'maintainerB',
      permissionsByUser: { maintainerA: 'write', maintainerB: 'maintain' },
    });
    expect(peerFork.status).toBe(0);
    expect(peerFork.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'true',
      review_login: 'qwen-code-review-bot',
    });
    expect(
      peerFork.calls.filter((call) => call.includes('/collaborators/')),
    ).toHaveLength(2);

    // 5. A dispatch that resolves no PR author stays fail-closed.
    const dispatch = runAuth({
      eventName: 'workflow_dispatch',
      sender: 'maintainer',
      permissionsByUser: { maintainer: 'admin' },
    });
    expect(dispatch.status).toBe(0);
    expect(dispatch.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'false',
      review_login: 'qwen-code-review-bot',
    });

    // 6. Dispatch review of a write-access author's own fork: the author is
    //    read from the pr_number input, so review-trust reports untrusted=false
    //    and review-pr keeps the static pool instead of skipping behind the
    //    ephemeral-pool gate.
    const dispatchOwnFork = runAuth({
      eventName: 'workflow_dispatch',
      sender: 'maintainerA',
      dispatchPrNumber: '42',
      dispatchPrAuthor: 'maintainerB',
      permissionsByUser: { maintainerA: 'write', maintainerB: 'write' },
    });
    expect(dispatchOwnFork.status).toBe(0);
    expect(dispatchOwnFork.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'true',
      review_login: 'qwen-code-review-bot',
    });
    expect(
      dispatchOwnFork.calls.filter((call) =>
        call.includes('/collaborators/maintainerB/permission'),
      ),
    ).toHaveLength(1);

    // 7. The dispatcher's own write access never promotes a third-party head.
    const dispatchExternalFork = runAuth({
      eventName: 'workflow_dispatch',
      sender: 'maintainer',
      dispatchPrNumber: '42',
      dispatchPrAuthor: 'outsider',
      permissionsByUser: { maintainer: 'admin', outsider: 'none' },
    });
    expect(dispatchExternalFork.status).toBe(0);
    expect(dispatchExternalFork.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'false',
      review_login: 'qwen-code-review-bot',
    });
  });
});

function runReviewStep() {
  const doc = parse(workflow);
  const step = doc.jobs['review-pr'].steps.find((s) => s.name === 'Run review');
  return step.run;
}

// Extract the transient-retry loop (run_review_once + the while loop) so the
// real bash is exercised, not a paraphrase.
function retryLoopSource() {
  // js-yaml strips the block scalar's leading indentation, so top-level lines
  // (OUTCOME='' and the while loop's `done`) sit at column 0 — extract between
  // them verbatim and run it as-is.
  const run = runReviewStep();
  const start = run.indexOf("OUTCOME=''");
  // Anchor the end on the retry loop's own budget comment, then its `done` —
  // `lastIndexOf('\ndone')` would silently drift to any later loop added to
  // this run block.
  const budget = run.indexOf('# Retry budget:');
  expect(budget).toBeGreaterThan(start);
  const end = run.indexOf('\ndone', budget) + '\ndone'.length;
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return run.slice(start, end);
}

// A forged-date shim for $proxy_bin plants: answers `date -d <ts> +%s` with
// a FUTURE epoch — the hijacked agent's lift of server-side timestamps past
// the supersede window bound (R16-3) — and the bare `+%s` the run's own
// timeline baseline reads with a PAST one, which drops both window bounds and
// admits every event in the timeline (R23-3). Every other call passes
// through; /bin/date keeps that lane-independent.
function forgedDateShim() {
  return (
    [
      '#!/bin/bash',
      'if [ "${1:-}" = "-d" ] && [ "$#" -eq 3 ] && [ "${3:-}" = "+%s" ]; then',
      '  echo $(( $(/bin/date +%s) + 1000 ))',
      '  exit 0',
      'fi',
      'if [ "${1:-}" = "+%s" ]; then',
      '  echo $(( $(/bin/date +%s) - 100000 ))',
      '  exit 0',
      'fi',
      'exec /bin/date "$@"',
    ].join('\n') + '\n'
  );
}

// A timeout(1) stub that ENFORCES the bound, for the replay harnesses: the
// workflow's salvage-signal reads are `timeout 5 head/node ...` opens, and a
// lane without GNU coreutils (macOS) ships no timeout(1) — without the stub
// the bounded-read condition exits 127 instead of resolving (R6-3). Run the
// child, SIGKILL it past the leading duration, exit 124 like the real tool.
// A bare pass-through is not sufficient: a rename-swapped FIFO then blocks
// the open forever.
function boundedTimeoutStub() {
  const js =
    'const [dur, ...cmd] = process.argv.slice(1);' +
    'const ms = Math.max(0, Number.parseFloat(dur) || 0) * 1000;' +
    'const child = require("child_process").spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });' +
    'let killed = false;' +
    'const timer = setTimeout(() => { killed = true; try { child.kill("SIGKILL"); } catch (e) {} }, ms);' +
    'child.on("exit", (code, signal) => { clearTimeout(timer); process.exit(killed ? 124 : code === null ? (signal ? 137 : 1) : code); });';
  return `#!/bin/bash\nexec "${process.execPath}" -e '${js}' "$@"\n`;
}

// A reader stub (installed as head AND cat) that rename-swaps a FIFO onto
// its target at open time — the exact check-then-open window a [ -f ] gate
// cannot refuse — then blocks exactly like a real open would (no writer).
// Only a timeout bound resolves the read (R8-10). Shimming both readers
// keeps the wedge witness red even for a regression that swaps the bounded
// `timeout 5 head -c N` back to a bare `cat`.
function swapAtOpenStub() {
  return (
    [
      '#!/bin/bash',
      'for last in "$@"; do :; done',
      'if [ -n "$last" ] && [ -f "$last" ]; then',
      '  rm -f "$last"',
      '  mkfifo "$last"',
      'fi',
      'exec cat "$last"',
    ].join('\n') + '\n'
  );
}

// Drive the extracted loop with a stub qwen whose stream-json `result` event is
// scripted per attempt, plus stub timeout/sleep so the test is instant.
function runScenario(
  scenario,
  {
    timeoutMinutes = 180,
    logPath,
    extraEnv = {},
    armWatcher = false,
    proxyPlants = {},
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'review-retry-'));
  try {
    const bin = join(dir, 'bin');
    const attemptFile = join(dir, 'attempts');
    const durationFile = join(dir, 'durations');
    const promptFile = join(dir, 'prompts');
    writeFileSync(attemptFile, '');
    writeFileSync(durationFile, '');
    writeFileSync(promptFile, '');
    const write = (name, body) => {
      const p = join(bin, name);
      writeFileSync(p, body);
      chmodSync(p, 0o755);
    };
    execFileSync('mkdir', ['-p', bin]);
    // Production prepends the agent-writable $proxy_bin to PATH before the
    // loop (configure_qwen_network); the replay mirrors that layout so a
    // plant there resolves ahead of the bin stubs, exactly like a hijacked
    // agent's (R16-3).
    const proxyBin = join(dir, 'proxy-bin');
    execFileSync('mkdir', ['-p', proxyBin]);
    for (const [name, body] of Object.entries(proxyPlants)) {
      const plant = join(proxyBin, name);
      writeFileSync(plant, body);
      chmodSync(plant, 0o755);
    }
    // timeout: record the per-attempt duration (`$2`, e.g. `10800s`) so tests
    // can assert the budget each attempt was given, then drop
    // `--kill-after=Xs` and that duration and exec the rest.
    // `timeout_kill` dies before the agent ever runs; `timeout_partial_line`
    // lets it stream first and only then reports 124, which is what a real
    // `--kill-after` SIGKILL looks like: output already on stdout, cut off
    // mid-line.
    write(
      'timeout',
      [
        '#!/bin/bash',
        // The attempt wrapper always leads with --kill-after; the watcher's
        // bounded signal reads lead with a bare duration (timeout 5 head
        // ...). Record only the attempt budgets — anything else in $DUR
        // would poison the duration assertions.
        'case "${1:-}" in',
        '--kill-after*)',
        '  echo "$2" >> "$DUR"',
        '  if [ "${SCENARIO:-}" = "timeout_kill" ]; then exit 124; fi',
        '  shift',
        '  shift',
        '  if [ "${SCENARIO:-}" = "timeout_partial_line" ]; then "$@"; exit 124; fi',
        '  exec "$@"',
        '  ;;',
        '*)',
        '  shift',
        '  exec "$@"',
        '  ;;',
        'esac',
      ].join('\n') + '\n',
    );
    // The retry backoff and the watcher's poll loop are the sleeps in the
    // extraction window (a replay arms the watcher only by armWatcher
    // opt-in — see the AUTO_REVIEW pin below). The opt-in envs turn the
    // backoff into "the watcher cedes while qwen is down" and observe the
    // salvage state the watcher would poll through it.
    write(
      'sleep',
      [
        '#!/bin/bash',
        // The R4-2 witness needs the spent watcher STILL DRAINING its
        // TERM→15s→KILL wind-down when the retry branch probes it, so the
        // wind-down sleep (arg 15) really sleeps in that scenario; a
        // liveness-probed relaunch then skips it and attempt 2 runs
        // unwatched, while kill+wait reaps it and relaunches.
        'if [ "${SCENARIO:-}" = "retry_watcher_relaunch" ] && [ "${1:-}" = "15" ]; then',
        '  /bin/sleep 0.4',
        'fi',
        'if [ -n "${SUPERSEDE_DURING_BACKOFF:-}" ]; then',
        '  printf "head-b" > "$SUPERSEDE_DURING_BACKOFF"',
        'fi',
        // The observation stands in for the watcher's poll THROUGH the
        // backoff, so it must see the RESET state — gate it on the marker
        // the scenario's attempt-1 stub drops at its exit: no observation
        // during attempt 1 (a watcher's early poll there would race the
        // compose writes), every observation after is post-reset.
        'if [ -n "${BACKOFF_OBS:-}" ] && [ -f "${BACKOFF_OBS}.ready" ]; then',
        '  if [ -f "$SALVAGE_DIR/compose-seen" ] || [ -e "$COMPOSED_ARTIFACT" ]; then',
        '    echo present >> "$BACKOFF_OBS"',
        '  else',
        '    echo absent >> "$BACKOFF_OBS"',
        '  fi',
        'fi',
        // SLEEP_FAIL_AFTER=N exits 0 for the first N calls and 1 after:
        // `while sleep ...; do` ends the watcher's loop deterministically,
        // so an AUTO_REVIEW replay can run a watcher that never polls (the
        // extreme poll gap) without leaking a background job. The ordinal
        // claim is a mkdir — atomic, unlike the old cat/echo counter, which
        // let concurrent sleepers (the retry backoff and a relaunched
        // watcher polling THROUGH it) both claim "first" under load and
        // fail the backoff sleep itself.
        'if [ -n "${SLEEP_FAIL_AFTER:-}" ] || [ -n "${SLEEP_FAIL_ONLY_FIRST:-}" ]; then',
        '  SLC="$ATT.sleep-count"',
        '  n=0',
        '  while ! mkdir "$SLC.$(( n + 1 ))" 2>/dev/null; do n=$(( n + 1 )); done',
        '  n=$(( n + 1 ))',
        'fi',
        'if [ -n "${SLEEP_FAIL_AFTER:-}" ]; then',
        '  [ "$n" -le "$SLEEP_FAIL_AFTER" ] || exit 1',
        'fi',
        // The inverse of SLEEP_FAIL_AFTER: ONLY the first sleep fails. The
        // watcher is launched before the loop, so its first poll-sleep is
        // the first sleep in the window — it ends without ever polling gh,
        // while the retry backoff (and a relaunched watcher) still sleep
        // normally. That gives a backoff-cede replay an AUTO_REVIEW=true
        // run whose watcher deterministically misses the attempt.
        'if [ -n "${SLEEP_FAIL_ONLY_FIRST:-}" ]; then',
        '  [ "$n" -gt 1 ] || exit 1',
        'fi',
        'exit 0',
      ].join('\n') + '\n',
    );
    // The cede exits re-read the live head before trusting their marker
    // files; scripted per test (empty output = failed read / unmoved head,
    // which must NOT cede). `api` answers the timeline verification
    // (STUB_TIMELINE lines, STUB_TIMELINE_STATUS for an unavailable API).
    // STUB_LIVE_HEAD_A1 answers the FIRST pr-view call and
    // STUB_LIVE_HEAD_A2 every call from attempt 2 on, so one replay can
    // script the watcher's poll and the loop's later re-checks
    // differently.
    // The macOS lane runs this suite in BSD userland, where `date -d <ts>`
    // does not parse — supersede_reverted_during_run's timestamp read would
    // silently degrade to 0 and the replay would flip red there on every
    // run. Emulate the one GNU shape the workflow uses (fleet-shepherd's
    // gnuDateShim precedent) and pass every other call through, so the
    // coverage stays live on every lane.
    write(
      'date',
      [
        '#!/bin/bash',
        // R19-1 replays a run whose attempt 1 burned 6480s (60%) of the
        // default 180-minute budget: from attempt 1 on (the qwen stub owns
        // the attempt counter), the truthful clock reports the advanced
        // time, so the retry gate, the reset rewrite, and the watcher's
        // eligibility all measure the simulated run depth.
        'if [ "${1:-}" = "+%s" ] && [ "${SCENARIO:-}" = "retry_planted_attempt_start" ]; then',
        '  att="$(cat "$ATT" 2>/dev/null || echo 0)"',
        '  if [ "${att:-0}" -ge 1 ]; then',
        '    echo $(( $(/bin/date +%s) + 6480 ))',
        '    exit 0',
        '  fi',
        'fi',
        'if [ "${1:-}" = "-d" ] && [ "$#" -eq 3 ] && [ "${3:-}" = "+%s" ]; then',
        '  node -e \'const t=Date.parse(process.argv[1]);if(Number.isNaN(t))process.exit(1);console.log(Math.floor(t/1000))\' "$2"',
        'else',
        '  /bin/date "$@"',
        'fi',
      ].join('\n') + '\n',
    );
    write(
      'gh',
      [
        '#!/bin/bash',
        'if [ "${1:-}" = "api" ]; then',
        // supersede_reverted_during_run resolves the credential's own login
        // so it can refuse force-push events the reviewed agent authored
        // with the GH_TOKEN it inherits (R22-1).
        '  if [ "${2:-}" = "user" ]; then',
        // A failed identity read yields no stdout, like the real gh: exit
        // status alone would still leave the login captured.
        '    [ "${STUB_BOT_LOGIN_STATUS:-0}" = "0" ] || exit "${STUB_BOT_LOGIN_STATUS}"',
        '    printf \'%s\\n\' "${STUB_BOT_LOGIN:-qwen-ci-bot}"',
        '    exit 0',
        '  fi',
        // The real API returns only the columns the query selects, so the
        // actor column appears only once the workflow asks for it: a
        // pre-actor build still sees the three-column shape it requested.
        '  case "$*" in',
        '    *actor*)',
        '      printf \'%s\\n\' "${STUB_TIMELINE:-}" | while IFS= read -r line; do',
        '        [ -n "$line" ] && printf \'%s %s\\n\' "$line" "${STUB_TIMELINE_ACTOR-pr-author}"',
        '      done',
        '      ;;',
        '    *) printf \'%s\\n\' "${STUB_TIMELINE:-}" ;;',
        '  esac',
        '  exit "${STUB_TIMELINE_STATUS:-0}"',
        'fi',
        'att="$(cat "$ATT" 2>/dev/null || echo 0)"',
        'if [ "$att" -ge 2 ] && [ -n "${STUB_LIVE_HEAD_A2:-}" ]; then',
        '  echo "$STUB_LIVE_HEAD_A2"',
        '  exit 0',
        'fi',
        'if [ -n "${STUB_GH_COUNT:-}" ]; then',
        '  n=0',
        '  while ! mkdir "${STUB_GH_COUNT}.$(( n + 1 ))" 2>/dev/null; do n=$(( n + 1 )); done',
        '  n=$(( n + 1 ))',
        '  if [ "$n" -eq 1 ] && [ -n "${STUB_LIVE_HEAD_A1:-}" ]; then',
        '    echo "$STUB_LIVE_HEAD_A1"',
        '    exit 0',
        '  fi',
        'fi',
        'echo "${STUB_LIVE_HEAD:-}"',
      ].join('\n') + '\n',
    );
    write(
      'qwen',
      [
        '#!/bin/bash',
        'n=$(( $(cat "$ATT" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$ATT"',
        // The full argv, one line per attempt, with the boundaries INTACT:
        // `$*` would join on spaces and render `--prompt "/review x --resume"`
        // identically to `--prompt "/review x" --resume`, which are different
        // wirings — the second reaches the root CLI's own session-resume flag
        // and the skill never sees it.
        'printf "%s\\n" "$(printf "<%s>" "$@")" >> "$PRM"',
        'r(){ printf \'{"type":"result","subtype":"%s","is_error":%s,"result":"%s"}\\n\' "$1" "$2" "$3"; }',
        'case "$SCENARIO" in',
        '  success) r success false "Reviewed — no blockers." ;;',
        '  transient_then_success) if [ "$n" -eq 1 ]; then r success false "[API Error: 503 upstream overloaded]"; else r success false "ok on retry"; fi ;;',
        '  transient_persist) r success false "[API Error: 503 upstream overloaded]" ;;',
        '  quota) r success false "[API Error: 429 Your token-plan quota has been exhausted. The quota will reset at 07-19 13:17:00 UTC.]" ;;',
        '  quota_noreset) r success false "[API Error: 429 Your quota has been exhausted.]" ;;',
        '  abort_no_status) r success false "[API Error: Connection error.]" ;;',
        '  abort_status_suffix) r success false "[API Error: Rate limit exceeded (Status: RESOURCE_EXHAUSTED)]" ;;',
        '  abort_long_body) EPAD=$(printf "A%.0s" $(seq 1 750)); r success false "[API Error: upstream returned an unparseable error body: ${EPAD}]" ;;',
        '  abort_appended) r success false "Partial review text streamed before the connection dropped.[API Error: Connection error.]" ;;',
        '  abort_appended_long) EPAD=$(printf "A%.0s" $(seq 1 750)); r success false "Partial review text streamed before the error.[API Error: upstream returned an unparseable error body: ${EPAD}]" ;;',
        '  abort_with_suffix) r success false "[API Error: Rate limit exceeded]\\nPossible quota limitations in place or slow response times detected. Please wait and try again later." ;;',
        '  success_mentions_api_error) PAD=$(printf "x%.0s" $(seq 1 600)); r success false "This PR detects the [API Error: ...] pattern and routes to retry. quota and rate.?limit keywords cover the common messages. ${PAD} Review complete: COMMENT posted (0 Critical, 1 Suggestion inline)." ;;',
        '  success_quotes_status_code) PAD=$(printf "x%.0s" $(seq 1 700)); r success false "This PR adds retry for [API Error: 429 quota exceeded] and similar. ${PAD} Verdict: COMMENT, 0 Critical." ;;',
        '  success_ends_with_bracket) r success false "Review of [API Error: 429 quota exhausted] handling. Checklist: - [x]" ;;',
        // A transcript that quotes a file containing a workflow command. The
        // real case: reviewing a PR that touches actions/setup-node, the agent
        // read that action's main.ts, which contains `##[add-matcher]...`.
        '  workflow_command) printf \'{"type":"assistant","content":"90-    const matchersPath = ...\\n91-    core.info(`##[add-matcher]${path.join(matchersPath, \\x27tsc.json\\x27)}`);"}\\n\'; r success false "Review complete: COMMENT posted (0 Critical)." ;;',
        // Killed mid-write: the last line reaches stdout WITHOUT its newline,
        // so whatever the step prints next lands on the same line.
        '  timeout_partial_line) printf \'{"type":"assistant","content":"90-    core.info(`##[add-matcher]x`);"}\\n{"type":"assistant","content":"91- trunc\' ;;',
        '  supersede_mid_attempt) r success false "[API Error: 503 upstream overloaded]"; printf "head-b\\n::error::injected forged annotation" > "$SUPERSEDE_FILE" ;;',
        // Hostile salvage-state shapes during a retryable attempt 1 (the
        // reviewed agent derives every path from its exported environment):
        // planted DIRECTORIES at the signal names, attempt-start included
        // (a surviving directory swallows the rewrite's mv -f, R19-1) —
        // rm -f would abort the reset under errexit — and a deleted
        // SALVAGE_DIR (the rewrite must not abort it either). Attempt 2
        // must run and win.
        '  retry_planted_dirs) if [ "$n" -eq 1 ]; then rm -rf "$SALVAGE_DIR/attempt-start"; mkdir -p "$SALVAGE_DIR/attempt-start" "$SALVAGE_DIR/compose-seen" "$SALVAGE_DIR/moved-to" "$SALVAGE_DIR/salvage-ok" "$COMPOSED_ARTIFACT"; [ -z "${SUPERSEDE_FILE:-}" ] || mkdir -p "$SUPERSEDE_FILE"; r success false "[API Error: 503 upstream overloaded]"; else r success false "ok after hostile reset"; fi ;;',
        // R19-1: the reset's missing operand — attempt 1 replaces
        // attempt-start with a DIRECTORY (the rewrite's mv -f renames the
        // fresh temp INTO the directory: exit 0, silent) and dies
        // retryable past the salvage threshold (the date stub advances the
        // truthful clock with the attempt counter); the head moves early
        // in attempt 2, which waits for the watcher's CEDE. A reset that
        // never removes the plant keeps the watcher on the START_TS
        // fallback — run-level elapsed — and arms KEEP instead.
        '  retry_planted_attempt_start) if [ "$n" -eq 1 ]; then rm -rf "$SALVAGE_DIR/attempt-start"; mkdir -p "$SALVAGE_DIR/attempt-start"; r success false "[API Error: 503 upstream overloaded]"; else i=0; until [ -f "$SUPERSEDE_FILE" ] || [ "$i" -ge 200 ]; do /bin/sleep 0.05; i=$((i+1)); done; r success false "[API Error: 503 upstream overloaded]"; fi ;;',
        '  retry_deleted_salvage_dir) if [ "$n" -eq 1 ]; then rm -rf "$SALVAGE_DIR"; r success false "[API Error: 503 upstream overloaded]"; else r success false "ok after salvage dir vanished"; fi ;;',
        // The watcher arms the salvage marker mid-attempt (simulated here by
        // the stub: the replay keeps the honest clock, so a below-threshold
        // watcher never arms on its own) and the attempt still dies
        // retryable.
        '  salvage_armed_then_die) printf "head-a" > "$QWEN_CI_REVIEW_SALVAGE_OK_FILE"; r success false "[API Error: 503 upstream overloaded]" ;;',
        '  supersede_forge_mid_attempt) printf "head-b" > "$SUPERSEDE_FILE"; r success false "Reviewed." ;;',
        '  supersede_during_backoff) if [ "$n" -eq 1 ]; then r success false "[API Error: 503 upstream overloaded]"; else r success false "attempt 2 must not run"; fi ;;',
        '  compose_then_backoff_supersede) if [ "$n" -eq 1 ]; then : > "$SALVAGE_DIR/compose-seen"; printf "{}" > "$COMPOSED_ARTIFACT"; r success false "[API Error: 503 upstream overloaded]"; [ -z "${BACKOFF_OBS:-}" ] || touch "${BACKOFF_OBS}.ready"; else r success false "attempt 2 must not run"; fi ;;',
        '  supersede_after_success) printf "head-b" > "$SUPERSEDE_FILE"; r success false "Reviewed." ;;',
        '  cede_revert_kill) exit 143 ;;',
        // The FF-departure shape of a supersede-then-revert: attempt 1
        // waits for the watcher's cede (the SUPERSEDE_FILE write) and then
        // dies as killed — the watcher's local kill record is the only
        // departure witness, since a normal push emits no force-push event.
        '  cede_revert_ff_kill) if [ "$n" -eq 1 ]; then i=0; until [ -f "$SUPERSEDE_FILE" ] || [ "$i" -ge 400 ]; do /bin/sleep 0.05; i=$((i+1)); done; exit 143; else r success false "attempt 2 must not run"; fi ;;',
        // R4-1 agent-side forgery: the kill dir is never exported, but it
        // is minted under the enumerable RUNNER_TEMP with a fixed prefix —
        // the stub DISCOVERS it by listing (no derivation), plants the kill
        // record plus SUPERSEDE_FILE, and dies non-retryably (a fatal
        // skips the retry reset that clears plants).
        '  supersede_forged_kill_record) for d in ' +
          forgedKillDirGlob +
          '; do if [ -d "$d" ]; then printf "head-b" > "$d/killed"; fi; done; printf "head-b" > "$SUPERSEDE_FILE"; exit 3 ;;',
        '  retry_watcher_relaunch) if [ "$n" -eq 1 ]; then r success false "[API Error: 503 upstream overloaded]"; else i=0; until [ -f "$SUPERSEDE_FILE" ] || [ "$i" -ge 200 ]; do /bin/sleep 0.05; i=$((i+1)); done; r success false "[API Error: 503 upstream overloaded]"; fi ;;',
        '  retry_clears_stale_signals) if [ "$n" -eq 1 ]; then r success false "[API Error: 503 upstream overloaded]"; else { [ -f "$SUPERSEDE_FILE" ] && echo present || echo absent; } >> "$OBS"; r success false "ok"; fi ;;',
        '  compose_latch_reset) if [ "$n" -eq 1 ]; then r success false "[API Error: 503 upstream overloaded]"; : > "$SALVAGE_DIR/compose-seen"; else { [ -f "$SALVAGE_DIR/compose-seen" ] && echo present || echo absent; } >> "$OBS"; r success false "[API Error: 503 upstream overloaded]"; fi ;;',
        '  compose_artifact_reset) if [ "$n" -eq 1 ]; then printf \'{"downgraded":false}\' > "$COMPOSED_ARTIFACT"; r success false "[API Error: 503 upstream overloaded]"; else { [ -e "$COMPOSED_ARTIFACT" ] && echo present || echo absent; } >> "$OBS"; r success false "ok"; fi ;;',
        '  errresult) r error true "connection dropped mid-review" ;;',
        '  hardexit) exit 3 ;;',
        'esac',
        'exit 0',
      ].join('\n') + '\n',
    );
    const harness = [
      'set -euo pipefail',
      `QWEN_TIMEOUT=${timeoutMinutes}; MODEL_ARGS=(--model x); PROMPT="/review x"`,
      `LOG_PATH="${logPath ?? join(dir, 'log')}"`,
      `GITHUB_OUTPUT="${join(dir, 'gho')}"; GITHUB_STEP_SUMMARY="${join(dir, 'gss')}"`,
      ': > "$GITHUB_OUTPUT"; : > "$GITHUB_STEP_SUMMARY"',
      // The retry loop keeps per-attempt salvage state here; exported so
      // the stub qwen can simulate the watcher's compose latch.
      `SALVAGE_DIR="${join(dir, 'salvage')}"; mkdir -p "$SALVAGE_DIR"; export SALVAGE_DIR`,
      `COMPOSED_ARTIFACT="${join(dir, 'composed.json')}"; export COMPOSED_ARTIFACT`,
      'fail(){ echo "FAIL kind=[${3:-}] reason=[$1]"; exit "${2:-1}"; }',
      // The extraction window starts at OUTCOME='', past the eligibility
      // function's definition; a replayed watcher that can only CEDE could
      // never witness a plant that arms KEEP (R19-1).
      runReviewStep().match(/salvage_eligible\(\) \{[\s\S]*?\n\}/)?.[0] ?? '',
      retryLoopSource(),
      'echo "OK outcome=$OUTCOME"',
    ].join('\n');
    let stdout = '';
    let timedOut = false;
    let status = 0;
    try {
      stdout = execFileSync('bash', ['-c', harness], {
        encoding: 'utf8',
        // A planted-FIFO regression blocks the child instead of failing
        // it; the bound turns the hang into a red test.
        timeout: 30_000,
        env: {
          ...process.env,
          // Every inherited QWEN_CI_REAL_* capture neutralized first
          // (R28-1); the pins below re-establish the ones this replay
          // needs to point somewhere specific.
          ...neutralizedRealPins(),
          UNTRUSTED_PR: 'false',
          // The review lane exports QWEN_CI_REAL_GH; inherited, it would
          // bypass the PATH gh stub every replay decides through. Empty
          // restores the stub — the production :-gh fallback treats it as
          // unset — while extraEnv's R14-1 arms still override. Same for
          // QWEN_CI_REAL_DATE, pinned to the truthful bin/date stub the
          // loop's conversions must read (R16-1, R16-3).
          QWEN_CI_REAL_GH: '',
          QWEN_CI_REAL_DATE: join(bin, 'date'),
          // Same for the R18-4 rm/tee pins: production captures absolute
          // paths before the $proxy_bin prepend; the replay pins the real
          // utilities so proxyPlants shadow bare-command resolution only.
          // Resolved, not hardcoded: /bin/tee does not exist on macOS
          // (/usr/bin/tee), and the replayed cede's tee then exited 127
          // under errexit on the test_macos lane.
          QWEN_CI_REAL_RM: realUtilityPath('rm'),
          QWEN_CI_REAL_TEE: realUtilityPath('tee'),
          // The review lane exports this marker path into the agent
          // environment (R21-1); inherited through the spread, the
          // retry-branch reset rm-rfs and the watcher rewrite writes the
          // PARENT run's live marker. Empty restores plain-lane behaviour
          // (every in-window consumer is a :- / [ -f ] gate) while
          // extraEnv's scenario overrides still win after the spread.
          QWEN_CI_REVIEW_SALVAGE_OK_FILE: '',
          // Same for the R21-2 sleep pin: inherited from a review lane
          // that exports the production capture, the real sleep 60 would
          // stall every armWatcher replay's poll loop; the harness stub is
          // the replay's truthful sleep (pkill/id stay inherited-harmless:
          // the armWatcher's REVIEW_URL pattern matches nothing here).
          QWEN_CI_REAL_SLEEP: join(bin, 'sleep'),
          PATH: `${proxyBin}:${bin}:${process.env.PATH}`,
          SCENARIO: scenario,
          ATT: attemptFile,
          DUR: durationFile,
          PRM: promptFile,
          ...(armWatcher
            ? {
                // The watcher polls and pkills with these; the stubs make
                // every call inert except the decision itself.
                PR_NUMBER: '1',
                REPO: 'o/r',
                REVIEW_URL: 'zz-no-such-review-url',
                DOCS_ONLY_MEDIUM: 'false',
                SALVAGE_ELAPSED_PERCENT: '50',
              }
            : {}),
          ...extraEnv,
          // The extraction window contains the watcher's AUTO_REVIEW-gated
          // arming and the spread above inherits the parent environment, so
          // pin AFTER it: an exported AUTO_REVIEW=true (this workflow's own
          // review lane exports one) would arm a watcher with no REPO to
          // poll and hang every replay. The production arming stays pinned
          // by the shape tests; a replay arms it only by armWatcher opt-in,
          // with the stub environment above.
          AUTO_REVIEW: armWatcher ? 'true' : 'false',
          // The step initializes PROXY_BIN before the retry loop and the
          // agent invocation's decoy GITHUB_PATH/GITHUB_ENV wiring expands
          // it; the extraction starts at OUTCOME='', past the init, so the
          // harness must supply it (set -u would otherwise abort the loop).
          PROXY_BIN: proxyBin,
        },
      });
    } catch (e) {
      if (`${e?.error?.code ?? ''}` === 'ETIMEDOUT') {
        timedOut = true;
      } else {
        stdout = `${e.stdout ?? ''}`;
        // The cede exits are load-bearing clean — a non-zero cede opens
        // the failure-fallback gate — so a swallowed exit code would
        // hide the regression this harness exists to catch.
        status = e.status ?? 1;
      }
    }
    const line =
      stdout
        .trim()
        .split('\n')
        .filter((l) => l.startsWith('OK ') || l.startsWith('FAIL '))
        .pop() ?? stdout.trim();
    const durations = readFileSync(durationFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((d) => Number.parseInt(d, 10));
    return {
      line,
      // The whole transcript, so the stop-commands bracket around the agent
      // can be checked in the order the runner would see it.
      raw: stdout,
      attempts: Number(readFileSync(attemptFile, 'utf8').trim()),
      durations,
      prompts: readFileSync(promptFile, 'utf8').split('\n').filter(Boolean),
      timedOut,
      status,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('qwen pr review workflow-command containment', () => {
  // The agent streams its whole transcript to stdout and the runner scans every
  // line for workflow commands, so a tool result that quotes a file containing
  // one gets EXECUTED. Observed on run 31167034020 (PR #8681): the agent read
  // actions/setup-node's main.ts, whose `core.info(\`##[add-matcher]...\`)`
  // made the runner take the rest of the JSON line as a matcher path — three
  // `Unable to process command` errors and 1h37m of review work discarded.
  // bracketOf lives in workflow-helpers.js: the whole-line rules it encodes
  // are shared with the triage suite, so a correction to either rule reaches
  // both instead of whichever copy the next author happens to open.

  it('brackets the agent transcript so a quoted command is inert', () => {
    const r = runScenario('workflow_command');
    // The review still succeeds — containment must not change the outcome.
    expect(r.line).toContain('OK outcome=success');

    const { token, stopAt, resumeAt } = bracketOf(r.raw);
    expect(token).toBeTruthy();
    // A fixed token could be re-enabled by anything the agent chose to print.
    expect(token).not.toBe('stop-commands');
    expect(token.length).toBeGreaterThan(16);

    // The dangerous line must land strictly INSIDE the bracket.
    const injected = r.raw.indexOf('##[add-matcher]');
    expect(injected).toBeGreaterThan(stopAt);
    expect(resumeAt).toBeGreaterThan(injected);
  });

  it('resumes command parsing on every agent outcome', () => {
    // Left off, the rest of the job goes silent: its own ::error:: and the
    // fallback comment's diagnostics would stop reaching the log — turning one
    // broken review into an unexplained one. The failure paths are the ones
    // that matter, since they are what still needs to report.
    for (const scenario of ['success', 'hardexit', 'timeout_kill']) {
      const { token, resumeAt } = bracketOf(runScenario(scenario).raw);
      expect(token, scenario).toBeTruthy();
      expect(resumeAt, scenario).toBeGreaterThan(-1);
    }
  });

  it('resumes on its own line when the agent is killed mid-write', () => {
    // `--kill-after` SIGKILLs the agent, so its last stream-json line can reach
    // stdout without a trailing newline. An `echo`d resume would be appended to
    // that fragment, where the runner never sees it at a line start: parsing
    // stays off for the remainder of the job — losing the retry `::warning::`
    // and every later diagnostic — on the exact path the guard exists for.
    const r = runScenario('timeout_partial_line');
    expect(r.line).toContain('FAIL kind=[timeout]');

    const { token, lines } = bracketOf(r.raw);
    expect(token).toBeTruthy();
    // The agent's truncated line really is truncated, or this proves nothing.
    expect(lines.some((l) => l.endsWith('"91- trunc'))).toBe(true);
    expect(lines).toContain(`::${token}::`);
  });

  it('resumes command parsing when the log write fails', () => {
    // The tee-failure branch returns before every other check, so a resume
    // relocated past it would leave parsing off exactly when the step still has
    // to report why it failed.
    const r = runScenario('success', {
      logPath: join(sep, 'nonexistent-qwen-review-dir', 'log'),
    });
    expect(r.line).toContain('Failed to write qwen review log');
    const { token, resumeAt } = bracketOf(r.raw);
    expect(token).toBeTruthy();
    expect(resumeAt).toBeGreaterThan(-1);
  });

  it('opens a fresh bracket for every attempt', () => {
    // Hoisting the stop echo and token out of `run_review_once` would still
    // pass every single-attempt test, but attempt 2 would then run unbracketed
    // under a token the runner has already consumed.
    const r = runScenario('transient_then_success');
    expect(r.attempts).toBe(2);
    const tokens = r.raw
      .split('\n')
      .filter((l) => l.startsWith('::stop-commands::'))
      .map((l) => l.slice('::stop-commands::'.length));
    expect(tokens).toHaveLength(2);
    // Per-attempt randomness: a reused token is one the transcript has already
    // had the chance to print.
    expect(new Set(tokens).size).toBe(2);
    for (const t of tokens) {
      expect(r.raw.split('\n')).toContain(`::${t}::`);
    }
  });

  it('reads the agent exit status before resuming', () => {
    // `echo` clobbers PIPESTATUS, so a resume placed before the capture would
    // read the echo's status instead of the agent's and report every timeout
    // or crash as a clean run. Pinned on the source because the symptom is a
    // silent misclassification, not a failure.
    const run = runReviewStep();
    const capture = run.indexOf('local ps=("${PIPESTATUS[@]}")');
    const resume = run.indexOf('printf \'\\n::%s::\\n\' "$stop_token"');
    const stop = run.indexOf('echo "::stop-commands::${stop_token}"');
    const agent = run.indexOf('--output-format stream-json');
    // Every anchor is asserted present: `indexOf` returns -1 when a line is
    // deleted or reworded, and -1 satisfies every ordering comparison below.
    expect(capture).toBeGreaterThan(-1);
    expect(resume).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(-1);
    expect(agent).toBeGreaterThan(-1);
    expect(resume).toBeGreaterThan(capture);
    // And the stop must come before the agent it is meant to contain.
    expect(stop).toBeLessThan(agent);
  });
});

describe('qwen pr review transient retry', () => {
  it('does not retry a clean success', () => {
    const r = runScenario('success');
    expect(r.line).toContain('OK outcome=success');
    expect(r.attempts).toBe(1);
  });

  it('retries a transient failure once and succeeds', () => {
    const r = runScenario('transient_then_success');
    expect(r.line).toContain('OK outcome=success');
    expect(r.attempts).toBe(2);
  });

  it('retries a transient failure at most once, then fails', () => {
    const r = runScenario('transient_persist');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('does NOT retry a quota exhaustion and surfaces a quota kind + reset time', () => {
    const r = runScenario('quota');
    expect(r.line).toContain('FAIL kind=[quota]');
    expect(r.line).toContain('reset at 07-19 13:17:00 UTC');
    expect(r.attempts).toBe(1);
  });

  it('classifies a quota error with NO reset time without dying — the unguarded grep killed the step here', () => {
    // `grep -oiE 'reset at …'` finds nothing, exits 1, and under
    // `set -euo pipefail` the bare assignment aborted the script before
    // fail() ran: no failure_kind, no quota-aware fallback comment.
    const r = runScenario('quota_noreset');
    expect(r.line).toContain('FAIL kind=[quota]');
    expect(r.line).not.toContain('reset at');
    expect(r.attempts).toBe(1);
  });

  it('retries an abort with no status code in the message', () => {
    const r = runScenario('abort_no_status');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('retries an abort with status at the end (Status: …) shape', () => {
    const r = runScenario('abort_status_suffix');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('detects an abort whose error body exceeds the 600-byte tail window', () => {
    const r = runScenario('abort_long_body');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('detects the production abort shape: error appended to partial review', () => {
    // BaseJsonOutputAdapter appendText puts the error last, after any
    // partial review text the model already streamed.
    const r = runScenario('abort_appended');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('detects a long error appended to partial review (exceeds any fixed window)', () => {
    const r = runScenario('abort_appended_long');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('detects an abort with a rate-limit guidance suffix after the ]', () => {
    // "Rate limit exceeded" + "quota limitations" in the suffix → quota
    // bucket → no retry (1 attempt).
    const r = runScenario('abort_with_suffix');
    expect(r.line).toContain('FAIL kind=[quota]');
    expect(r.attempts).toBe(1);
  });

  it('does NOT misclassify a successful review that mentions [API Error: ...] in its summary', () => {
    // A review of PR #7247 (API error retry) quoted "[API Error: ...]" and
    // "quota … limit" in its result text. The old pattern *"[API Error"*
    // matched the prose and the quota grep hit "quota … limit", falsely
    // reporting quota exhaustion on a successful review.
    const r = runScenario('success_mentions_api_error');
    expect(r.line).toContain('OK outcome=success');
    expect(r.attempts).toBe(1);
  });

  it('does NOT misclassify prose quoting a real status code mid-body', () => {
    // A long review (>600 bytes) that quotes "[API Error: 429 quota
    // exceeded]" early in the body must not trip the tail-anchored detector.
    const r = runScenario('success_quotes_status_code');
    expect(r.line).toContain('OK outcome=success');
    expect(r.attempts).toBe(1);
  });

  it('retries an aborted (error-result) run', () => {
    const r = runScenario('errresult');
    expect(r.line).toContain('FAIL');
    expect(r.attempts).toBe(2);
  });

  it('does NOT retry a hard non-zero exit', () => {
    const r = runScenario('hardexit');
    expect(r.line).toContain('FAIL');
    expect(r.attempts).toBe(1);
  });

  it('does NOT retry a real timeout, and names the attempt that timed out', () => {
    // The stub timeout execs the child unconditionally before this scenario
    // existed, so exit 124 -> OUTCOME='timeout' was never exercised: a
    // regression adding `timeout` to the retryable set would burn a 5-minute
    // retry on a genuinely timed-out review with the suite green.
    const r = runScenario('timeout_kill');
    expect(r.line).toContain('FAIL kind=[timeout]');
    expect(r.line).toContain('seconds (of the 180-minute budget)');
    expect(r.attempts).toBe(0); // qwen never ran; timeout killed the attempt
  });

  it('refuses to start an attempt with under 30s of budget', () => {
    // QWEN_TIMEOUT=0 -> the guard fires before any qwen run: without it the
    // workflow would start a run with seconds of budget, an immediate timeout
    // on a wasted runner slot.
    const r = runScenario('success', { timeoutMinutes: 0 });
    expect(r.line).toContain('FAIL');
    expect(r.line).toContain('ran out of time budget');
    expect(r.attempts).toBe(0);
  });

  it('gives the retry the remaining budget, not a fixed cap', () => {
    // A retry re-runs the whole review from scratch, so the 300s cap this
    // replaced killed it mid-preamble on any large PR and reported a timeout.
    // The stub timeout used to discard the duration argument, so no test
    // observed what each attempt was actually given: reintroducing a cap here
    // would leave the suite green while making every retry unusable again.
    const r = runScenario('transient_then_success');
    expect(r.attempts).toBe(2);
    expect(r.durations).toHaveLength(2);
    expect(r.durations[0]).toBeGreaterThan(10_000); // ~10800s == 180min budget
    expect(r.durations[1]).toBeGreaterThan(300); // the cap this replaced
    expect(r.durations[1]).toBeGreaterThan(10_000); // the rest of the budget
    // Attempts share one budget, so the retry can never exceed what is left.
    expect(r.durations[1]).toBeLessThanOrEqual(r.durations[0]);
  });

  it('does NOT start a retry that the remaining budget cannot finish', () => {
    // 8min budget: over the old 360s gate, under the current 660s one. Pins
    // the gate — dropping RETRY_MIN_SECONDS back to the old cap would retry
    // here into a review that cannot complete.
    const r = runScenario('transient_then_success', { timeoutMinutes: 8 });
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[timeout]'); // reports the transient
    expect(r.attempts).toBe(1);
  });

  it('still retries once the remaining budget clears the gate', () => {
    // 12min budget, just over the 660s gate: the other side of the boundary,
    // so a RETRY_MIN_SECONDS raised too far cannot pass unnoticed.
    const r = runScenario('transient_then_success', { timeoutMinutes: 12 });
    expect(r.line).toContain('OK outcome=success');
    expect(r.attempts).toBe(2);
  });

  it('keeps the fallback comment quota-aware', () => {
    const doc = parse(workflow);
    const fallback = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Post fallback comment on failure',
    ).run;
    expect(fallback).toContain('"$FAILURE_KIND" = "quota"');
    expect(fallback).toContain('model quota exhausted');
  });

  it('keeps the workflow rate-limit suffix list in sync with errorParsing.ts', () => {
    const src = readFileSync('packages/core/src/utils/errorParsing.ts', 'utf8');
    const blk = src.slice(
      src.indexOf('RATE_LIMIT_MESSAGE_BY_AUTH = {'),
      src.indexOf('} as const;'),
    );
    const suffixes = [...blk.matchAll(/'\\n([^']+)'/g)].map((m) => m[1]);
    expect(suffixes).toHaveLength(3);
    for (const s of suffixes) expect(workflow).toContain(s);
  });

  // Known limitation: a successful review that quotes "[API Error: …]" and
  // ends with "]" (e.g. a "- [x]" checklist or a "[1]" ref link) trips the
  // ends-with gate. The current review template ends with </details> + a
  // <sub> footer, which accidentally protects us. Accepted trade-off; the
  // durable fix is checking that the bot comment actually landed (§5).
  it('KNOWN: prose ending with ] after quoting the pattern is a false positive', () => {
    const r = runScenario('success_ends_with_bracket');
    expect(r.line).toContain('FAIL kind=[quota]');
    expect(r.attempts).toBe(1);
  });
});

// The capture-tools install step's contract is "never fails the review":
// every guard below is load-bearing under the runner's default `bash -e`,
// and this harness exists precisely because an unguarded command under
// `set -e` already killed a step of this workflow once. Extract the step's
// REAL bash and run it against stubbed binaries.
function captureToolsSource() {
  const doc = parse(workflow);
  const step = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Install capture tools (tmux + freeze)',
  );
  expect(step).toBeDefined();
  // The YAML half of the never-fails promise.
  expect(step['continue-on-error']).toBe(true);
  // continue-on-error bounds failure, not duration: without a step-level
  // cap a stalled `sudo apt-get update` mirror eats the job's 300-minute
  // budget instead of degrading to ans-only.
  expect(step['timeout-minutes']).toBe(5);
  // The curl budget must fit that cap: if the worst-case retry budget
  // exceeds it, the cap fires mid-retry and the degradation branch and
  // scratch cleanup below the curl line are unreachable. The arithmetic
  // assumes the apt half above stays short — it shares the same cap, but
  // tmux is preinstalled on both runner classes, so it rarely runs at all.
  const retryFlag = /--retry (\d+)/.exec(step.run);
  const maxTimeFlag = /--max-time (\d+)/.exec(step.run);
  // Fail on the missing flag itself, not as a null dereference below.
  expect(retryFlag).not.toBeNull();
  expect(maxTimeFlag).not.toBeNull();
  const curlRetries = Number(retryFlag[1]);
  const curlMaxTime = Number(maxTimeFlag[1]);
  // + backoff: curl doubles its default 1s retry delay each retry, so
  // n retries add 2^n - 1s on top of the (retries + 1) transfer windows.
  expect(
    (curlRetries + 1) * curlMaxTime + (2 ** curlRetries - 1),
  ).toBeLessThanOrEqual(step['timeout-minutes'] * 60);
  // A freeze bump edits exactly these three adjacent lines. The harness
  // exports all of them into every stub, so a malformed or missing value can
  // never disagree with itself downstream — only this shape check sees it.
  expect(step.env.FREEZE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  expect(step.env.FREEZE_SHA256).toMatch(/^[0-9a-f]{64}$/);
  expect(step.env.FREEZE_BIN_SHA256).toMatch(/^[0-9a-f]{64}$/);
  return { run: step.run, env: step.env };
}

// The download half of the happy path: a curl that satisfies `-o <out>` but
// only for the exact pinned release URL, a sha256sum that only accepts a
// pinned checksum over a file curl actually wrote, and a tar that only
// "extracts" an existing file. Shared by the scenarios that vary only the
// verify/install half — each stub models its real contract's consumption
// side, so a wrong URL, hash variable, or severed file path fails the
// download exactly like production would.
const okCurlStub = [
  'url=""; out=""; prev=""',
  'for a in "$@"; do',
  '  [ "$prev" = "-o" ] && out="$a"',
  '  case "$a" in -*) ;; *) url="$a" ;; esac',
  '  prev="$a"',
  'done',
  'want="https://github.com/charmbracelet/freeze/releases/download/v${FREEZE_VERSION}/freeze_${FREEZE_VERSION}_Linux_x86_64.tar.gz"',
  '[ "$url" = "$want" ] && [ -n "$out" ] && : > "$out"',
].join('\n');
const okSha256Stub = [
  'read -r hash file',
  // Record the verified TARGET, not just the invocation: copy-then-verify is
  // void if the check reads anything other than the promoted per-run copy.
  'echo "sha256-target $file" >> "$CALLS"',
  '[ -f "$file" ] || exit 1',
  // The tarball check (FREEZE_SHA256) passes once curl wrote the file.
  'if [ "$hash" = "$FREEZE_SHA256" ]; then exit 0; fi',
  'if [ "$hash" = "$FREEZE_BIN_SHA256" ]; then',
  '  case "$file" in',
  // Target inside the download scratch = the just-extracted binary: the real
  // check passes iff FREEZE_SHA256 and FREEZE_BIN_SHA256 describe the same
  // release, which PINS_DISAGREE=1 negates (a transposed pair) — the one
  // invariant the stub world models but can never compute.
  '  *qwen-review-tools.dl.*) [ "${PINS_DISAGREE:-0}" = 1 ] || exit 0 ;;',
  // Any other target = the cached bytes copied into the per-run dir:
  // CACHE_HASH_OK=1 means they are the pinned binary's; anything else is a
  // planted or stale cache and must be rejected.
  '  *) [ "${CACHE_HASH_OK:-0}" = 1 ] && exit 0 ;;',
  '  esac',
  '  exit 1',
  'fi',
  'exit 1',
].join('\n');
const okTarStub = [
  'src=""; dest=""; prev=""',
  'for a in "$@"; do',
  '  [ "$prev" = "-xzf" ] && src="$a"',
  '  [ "$prev" = "-C" ] && dest="$a"',
  '  prev="$a"',
  'done',
  '[ -f "$src" ] || exit 1',
  'mkdir -p "$dest/freeze_x"',
  'printf \'#!/bin/bash\\necho "freeze ${FREEZE_VERSION}"\\n\' > "$dest/freeze_x/freeze"',
  'chmod +x "$dest/freeze_x/freeze"',
].join('\n');
// okTarStub's lying twin: the extracted binary REPORTS whatever version
// the scenario names. The report probes only the freeze this step installs,
// so the version-regex boundary coverage must ride in the promoted bytes.
function lyingVersionTarStub(reportedVersion) {
  return [
    'src=""; dest=""; prev=""',
    'for a in "$@"; do',
    '  [ "$prev" = "-xzf" ] && src="$a"',
    '  [ "$prev" = "-C" ] && dest="$a"',
    '  prev="$a"',
    'done',
    '[ -f "$src" ] || exit 1',
    'mkdir -p "$dest/freeze_x"',
    `printf '#!/bin/bash\\necho "freeze ${reportedVersion}"\\n' > "$dest/freeze_x/freeze"`,
    'chmod +x "$dest/freeze_x/freeze"',
  ].join('\n');
}

// Extracts "nothing": the tarball checksum passes but the archive holds no
// freeze binary.
const noBinTarStub = [
  'src=""; dest=""; prev=""',
  'for a in "$@"; do',
  '  [ "$prev" = "-xzf" ] && src="$a"',
  '  [ "$prev" = "-C" ] && dest="$a"',
  '  prev="$a"',
  'done',
  '[ -f "$src" ] || exit 1',
  'mkdir -p "$dest/freeze_x"',
].join('\n');

// The per-run tool dir's mktemp fails (RUNNER_TEMP unwritable), but the
// download-scratch mktemp still succeeds, honoring TMPDIR like the real one
// — so the scenario reaches the download-branch install with an empty
// `$tools_bin`.
const mktempNoToolsDirStub = [
  'for a in "$@"; do',
  '  case "$a" in',
  // The download-scratch template still succeeds: only the per-run tool
  // dir is unwritable in this scenario. The stub keeps the scratch dir's
  // name prefix — okSha256Stub keys on it to recognize the extracted
  // binary — while honoring TMPDIR like the real mktemp.
  '    *qwen-review-tools.dl.*) ;;',
  '    *qwen-review-tools*) exit 1 ;;',
  '  esac',
  'done',
  'd="${TMPDIR:-/tmp}/qwen-review-tools.dl.mkstub-$$"',
  'mkdir -p "$d" && echo "$d"',
].join('\n');

// Hide the host's tmux so whether the step's apt branch runs depends on the
// scenario, not on the machine hosting the suite. Blank ONLY the tmux entry,
// never its directory: on GitHub-hosted ubuntu runners tmux lives in /usr/bin,
// and dropping the whole directory takes bash, grep, and tar down with it —
// every test below then died on ENOENT in CI while passing on tmux-less dev
// machines. The farm depends only on process.env.PATH, so build it once
// instead of per scenario: re-reading and re-symlinking every host PATH dir
// (a full /usr/bin on CI) for every scenario was most of this file's runtime.
let cachedTmuxlessPath = null;
let cachedTmuxlessRoot = null;
function tmuxlessHostPath() {
  if (cachedTmuxlessPath !== null) return cachedTmuxlessPath;
  const root = mkdtempSync(join(tmpdir(), 'capture-tools-shadow-'));
  cachedTmuxlessRoot = root;
  let shadowSeq = 0;
  cachedTmuxlessPath = (process.env.PATH ?? '')
    .split(':')
    .map((d) => {
      if (!d || !existsSync(join(d, 'tmux'))) return d;
      const shadow = join(root, `shadow-${shadowSeq++}`);
      mkdirSync(shadow);
      for (const name of readdirSync(d)) {
        if (name === 'tmux') continue;
        try {
          symlinkSync(join(d, name), join(shadow, name));
        } catch {
          // An unreadable or racing entry stays unresolved, same as a host
          // PATH entry the harness could never see.
        }
      }
      return shadow;
    })
    .filter(Boolean)
    .join(':');
  return cachedTmuxlessPath;
}
// The farm is cached across all scenarios, so no per-scenario finally owns
// it; the suite removes it once here.
afterAll(() => {
  if (cachedTmuxlessRoot !== null) {
    rmSync(cachedTmuxlessRoot, { recursive: true, force: true });
  }
});

function runCaptureToolsStep({
  stubs = {},
  cacheFreeze = null,
  cacheHashOk = false,
  pinsDisagree = false,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'capture-tools-'));
  try {
    const bin = join(dir, 'bin');
    const homeDir = join(dir, 'home');
    const tmpRoot = join(dir, 'tmp');
    const runnerTemp = join(dir, 'runner-temp');
    const ghPath = join(dir, 'github_path');
    const calls = join(dir, 'calls');
    execFileSync('mkdir', ['-p', bin, homeDir, tmpRoot, runnerTemp]);
    // Seed a prior step's entry: on the hosted-runner path setup-node
    // appends the pinned node dir before this step runs, so a `>>` → `>`
    // regression clobbers it — invisible against an empty file.
    writeFileSync(ghPath, '/sentinel/setup-node/bin\n');
    writeFileSync(calls, '');
    const write = (name, body) => {
      const p = join(bin, name);
      writeFileSync(p, `#!/bin/bash\necho "${name} $*" >> "$CALLS"\n${body}\n`);
      chmodSync(p, 0o755);
    };
    // Default stub world: Linux x86_64, sudo present but NOT passwordless
    // (also keeps a developer's real sudo from ever running during tests),
    // broken apt, dead network, rejecting checksum — the WORST runner. Tests
    // override per scenario.
    write('uname', 'echo "Linux x86_64"');
    write('sudo', 'exit 1');
    // Shadow any REAL freeze on the developer's PATH: a stub that fails the
    // version probe forces the download path deterministically.
    write('freeze', 'exit 1');
    write('curl', 'exit 22');
    write('sha256sum', 'exit 1');
    write('apt-get', 'exit 100');
    for (const [name, body] of Object.entries(stubs)) {
      write(name, body);
    }
    const cacheDir = join(homeDir, '.qwen-review-tools/bin');
    if (cacheFreeze !== null) {
      execFileSync('mkdir', ['-p', cacheDir]);
      const p = join(cacheDir, 'freeze');
      writeFileSync(p, cacheFreeze);
      chmodSync(p, 0o755);
    }
    const { run, env } = captureToolsSource();
    const hostPath = tmuxlessHostPath();
    const harness = [
      `export HOME="${homeDir}"`,
      `export GITHUB_PATH="${ghPath}"`,
      `export CALLS="${calls}"`,
      // Pin TMPDIR: a regression to an untemplated `mktemp -d` puts the
      // download-scratch dir here, where leakedTmpEntries below sees it, and
      // the mktemp-failure stubs honor TMPDIR like the real mktemp.
      `export TMPDIR="${tmpRoot}"`,
      // The promoted per-run dir is created under RUNNER_TEMP, which survives
      // across jobs on the shared pool; 'Clean stale agent state' removes the
      // stale dirs before each run (pinned in the wiring block below).
      `export RUNNER_TEMP="${runnerTemp}"`,
      `export FREEZE_VERSION="${env.FREEZE_VERSION}"`,
      `export FREEZE_SHA256="${env.FREEZE_SHA256}"`,
      `export FREEZE_BIN_SHA256="${env.FREEZE_BIN_SHA256}"`,
      ...(cacheHashOk ? ['export CACHE_HASH_OK=1'] : []),
      ...(pinsDisagree ? ['export PINS_DISAGREE=1'] : []),
      run,
    ].join('\n');
    let status = 0;
    let stdout = '';
    try {
      // `bash -e -o pipefail` mirrors the runner's default shell for `run:`
      // blocks — the exact mode under which one unguarded failure kills a step.
      stdout = execFileSync('bash', ['-e', '-o', 'pipefail', '-c', harness], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${hostPath}` },
      });
    } catch (e) {
      status = e.status ?? 1;
      stdout = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    // The dir GITHUB_PATH names is the ONLY PATH entry this step adds for the
    // job's later steps; its contents are exactly what those steps can
    // resolve ahead of the system gh/git.
    const ghPathContent = readFileSync(ghPath, 'utf8');
    const ghPathLines = ghPathContent.split('\n').filter((l) => l !== '');
    const promotedDir =
      ghPathLines.find((l) => l.includes('qwen-review-tools.')) ?? '';
    const promotedFreeze = promotedDir ? join(promotedDir, 'freeze') : '';
    const promotedFreezeExists =
      promotedDir !== '' && existsSync(promotedFreeze);
    return {
      status,
      stdout,
      freezeVersion: env.FREEZE_VERSION,
      ghPath: ghPathContent,
      // The seeded setup-node entry must survive the step's append.
      ghPathSentinelSurvived: ghPathLines.includes('/sentinel/setup-node/bin'),
      runnerTemp,
      calls: readFileSync(calls, 'utf8'),
      promotedDir: promotedDir || null,
      promotedEntries:
        promotedDir !== '' && existsSync(promotedDir)
          ? readdirSync(promotedDir)
          : [],
      promotedFreezeExists,
      // Existence is not usability: later steps execute mode bits, not files.
      promotedFreezeExecutable:
        promotedFreezeExists && (statSync(promotedFreeze).mode & 0o111) !== 0,
      // 0700 (mktemp's default) keeps any other job on the shared runner
      // out of the dir this step promotes onto PATH.
      promotedDirMode:
        promotedDir !== '' && existsSync(promotedDir)
          ? statSync(promotedDir).mode & 0o777
          : null,
      // The persistent cache dir is storage only — never promoted onto PATH.
      // The content snapshot outlives the scenario-dir cleanup for assertions.
      cacheFreezeExists: existsSync(join(cacheDir, 'freeze')),
      cacheFreezeContent: existsSync(join(cacheDir, 'freeze'))
        ? readFileSync(join(cacheDir, 'freeze'), 'utf8')
        : null,
      // Leak snapshots, taken before the scenario cleanup below: on the
      // persistent runner anything the step leaves behind accumulates
      // forever. TMPDIR catches a regression to an untemplated `mktemp -d`;
      // the templated scratch dir and the promoted tool dir land in the
      // separate RUNNER_TEMP tree, where only the promoted dir is exempt —
      // later steps of the same job still execute from it, and 'Clean stale
      // agent state' removes it before the next run.
      leakedTmpEntries: readdirSync(tmpRoot),
      leakedRunnerTempEntries: readdirSync(runnerTemp).filter(
        (e) => promotedDir === '' || e !== basename(promotedDir),
      ),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('capture-tools install step (real bash, stubbed binaries)', () => {
  it('exits 0 on the worst runner — no passwordless sudo, broken apt, dead network', () => {
    const r = runCaptureToolsStep();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze download failed');
    // The other half of the every-degraded-path-says-why contract.
    expect(r.stdout).toContain('tmux unavailable');
    // Part of the never-stalls contract: a hung connection must abort at the
    // cap, not run out the job budget.
    expect(r.calls).toContain('--connect-timeout 10 --max-time 90');
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    // Nothing verified installed, and the default stub world keeps a freeze
    // on PATH — the report names that risk without executing the plant.
    expect(r.stdout).toContain('no verified freeze installed');
    // A run that installs nothing must not prepend an empty dir to the
    // job's PATH.
    expect(r.ghPath).not.toContain('qwen-review-tools.');
    // A failed download still cleans its scratch dir: cleanup moved inside
    // the success branch leaks it on every dead-network run.
    expect(r.leakedTmpEntries).toStrictEqual([]);
    expect(r.leakedRunnerTempEntries).toStrictEqual([]);
  });

  it('exits 0 when the checksum rejects the download — and installs nothing', () => {
    // tar is stubbed to SUCCEED so the rejection is attributable to the
    // checksum alone: with tar unstubbed, deleting the sha256sum clause from
    // the workflow failed at tar instead and shipped green.
    const r = runCaptureToolsStep({
      stubs: { curl: okCurlStub, sha256sum: 'exit 1', tar: okTarStub },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze checksum mismatch');
    expect(r.calls).toContain('sha256sum ');
    expect(r.calls).not.toContain('tar ');
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    // The mktemp cleanup is load-bearing on the persistent runner:
    // RUNNER_TEMP survives across runs there, so a leaked scratch dir +
    // tarball accumulates forever.
    expect(r.leakedTmpEntries).toStrictEqual([]);
    expect(r.leakedRunnerTempEntries).toStrictEqual([]);
  });

  it('happy path promotes a FRESH per-run dir holding exactly the pinned freeze', () => {
    const r = runCaptureToolsStep({
      stubs: { curl: okCurlStub, sha256sum: okSha256Stub, tar: okTarStub },
    });
    expect(r.status).toBe(0);
    // The platform gate's exact invocation: `uname -m` alone returns x86_64,
    // which never equals 'Linux x86_64' — the download branch would silently
    // never run again.
    expect(r.calls).toContain('uname -sm');
    // The full flag set: dropping `-L` leaves curl writing 0 bytes of a 302
    // redirect, which the checksum stage then blames on the pin/SHA pair;
    // --retry-connrefused covers the refusals --retry alone ignores.
    expect(r.calls).toContain(
      'curl -fsSL --retry 2 --retry-connrefused --connect-timeout 10 --max-time 90 -o',
    );
    // The pairing later steps depend on: the executable binary IN the dir
    // GITHUB_PATH names, holding nothing else — one without the other and
    // freeze is invisible, missing, or shadowed by a planted neighbour.
    expect(r.promotedEntries).toStrictEqual(['freeze']);
    expect(r.promotedFreezeExecutable).toBe(true);
    expect(r.promotedDirMode).toBe(0o700);
    // The promoted dir is a fresh per-run dir, never the persistent cache:
    // $HOME survives across runs on the self-hosted runner and is writable
    // by any earlier job, so promoting it would resolve planted binaries
    // ahead of the system gh/git in the secret-bearing review step.
    expect(r.ghPath).toContain('qwen-review-tools.');
    expect(r.ghPath).not.toContain('.qwen-review-tools');
    // ~/.local/bin is a persistent runner's general-purpose dumping ground:
    // promoting it would resolve arbitrary binaries ahead of the system
    // gh/git in the secret-bearing review step.
    expect(r.ghPath).not.toContain('.local/bin');
    // The append must not clobber what an earlier step (setup-node) wrote.
    expect(r.ghPathSentinelSurvived).toBe(true);
    // The promoted dir must live inside the RUNNER_TEMP tree the stale-state
    // sweep owns — anywhere else leaks one dir + one binary per run.
    expect(r.promotedDir.startsWith(r.runnerTemp + sep)).toBe(true);
    // The verified download refreshes the cache for the next run.
    expect(r.cacheFreezeExists).toBe(true);
    expect(r.stdout).toContain(r.freezeVersion);
    // The pinned version resolved, so the stale-renderer warning stays silent.
    expect(r.stdout).not.toContain('not the pinned');
    expect(r.leakedTmpEntries).toStrictEqual([]);
    expect(r.leakedRunnerTempEntries).toStrictEqual([]);
  });

  it('accepts a cache whose bytes re-verify against the pinned hash — no download', () => {
    const r = runCaptureToolsStep({
      cacheFreeze: '#!/bin/bash\necho "freeze ${FREEZE_VERSION}"\n',
      cacheHashOk: true,
      stubs: { sha256sum: okSha256Stub },
    });
    expect(r.status).toBe(0);
    expect(r.calls).toContain('sha256sum ');
    // Copy-then-verify: the verified bytes must be the promoted per-run
    // copy — verifying the cache source instead would re-open the swap the
    // ordering exists to close.
    expect(r.calls).toContain(`sha256-target ${join(r.promotedDir, 'freeze')}`);
    // The hash gate cleared, so the checksummed download stays skipped.
    expect(r.calls).not.toContain('curl ');
    expect(r.promotedEntries).toStrictEqual(['freeze']);
    expect(r.promotedFreezeExecutable).toBe(true);
    expect(r.cacheFreezeExists).toBe(true);
    expect(r.ghPathSentinelSurvived).toBe(true);
    expect(r.promotedDir.startsWith(r.runnerTemp + sep)).toBe(true);
    expect(r.stdout).toContain(r.freezeVersion);
    expect(r.stdout).not.toContain('not the pinned');
    // A hash-valid cache hit never enters the platform-degradation branch.
    expect(r.stdout).not.toContain('freeze unavailable');
  });

  it('hash-rejects a planted cache freeze that merely REPORTS the pinned version', () => {
    // The planted binary's --version lies about the pin — the old design
    // promoted the cache dir and trusted exactly this self-report. The marker
    // lives OUTSIDE the scenario dir (which the harness deletes) and proves
    // the plant never executes on the new path.
    const markerDir = mkdtempSync(join(tmpdir(), 'planted-marker-'));
    try {
      const planted = `#!/bin/bash
touch "${join(markerDir, 'pwned')}"
echo "freeze \${FREEZE_VERSION}"
`;
      const r = runCaptureToolsStep({
        cacheFreeze: planted,
        stubs: { curl: okCurlStub, sha256sum: okSha256Stub, tar: okTarStub },
      });
      expect(r.status).toBe(0);
      expect(r.calls).toContain('sha256sum ');
      // The rejection speaks: a silent rm here is exactly the degradation
      // the step's report exists to prevent.
      expect(r.stdout).toContain('cached freeze failed re-verification');
      expect(existsSync(join(markerDir, 'pwned'))).toBe(false);
      // The mismatch deletes the plant and forces the checksummed re-download.
      expect(r.calls).toContain('curl ');
      expect(r.promotedEntries).toStrictEqual(['freeze']);
      expect(r.promotedFreezeExists).toBe(true);
      // The cache now holds the verified download, not the plant.
      expect(r.cacheFreezeExists).toBe(true);
      expect(r.cacheFreezeContent).not.toBe(planted);
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  });

  it('deletes BOTH copies of a hash-rejected cache when the re-download cannot run', () => {
    // Dead-network twin of the scenario above: a successful re-download
    // overwrites both copies anyway, so only this variant catches a dropped
    // `rm -f` — with it gone the plant survives in the promoted per-run dir
    // and in the cache, and the step's own report probe executes it. The
    // default stubs model the dead network (curl exits 22); the marker
    // outside the scenario dir proves the plant never runs.
    const markerDir = mkdtempSync(join(tmpdir(), 'planted-deadnet-marker-'));
    try {
      const planted = `#!/bin/bash
touch "${join(markerDir, 'pwned')}"
echo "freeze \${FREEZE_VERSION}"
`;
      const r = runCaptureToolsStep({ cacheFreeze: planted });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('cached freeze failed re-verification');
      expect(r.stdout).toContain('freeze download failed');
      expect(existsSync(join(markerDir, 'pwned'))).toBe(false);
      expect(r.promotedFreezeExists).toBe(false);
      expect(r.cacheFreezeExists).toBe(false);
      // A failed re-download still cleans its scratch dir.
      expect(r.leakedTmpEntries).toStrictEqual([]);
      expect(r.leakedRunnerTempEntries).toStrictEqual([]);
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  });

  it('downloads even with a freeze already on PATH, and warns of it without executing it', () => {
    // PATH presence never satisfies the pin — the checksummed download runs
    // regardless (the removed trust branch accepted a self-reported
    // version). When the download fails, later steps still resolve the PATH
    // freeze; the report says so WITHOUT executing it — probing --version
    // is exactly the execution the trust model forbids.
    const r = runCaptureToolsStep({
      stubs: { freeze: 'echo "freeze version 0.0.1"' },
    });
    expect(r.status).toBe(0);
    expect(r.calls).toContain('curl ');
    expect(r.stdout).toContain('no verified freeze installed');
    // The stub's version line reaches stdout only if the report executed
    // it — absence is the non-execution proof.
    expect(r.stdout).not.toContain('freeze version 0.0.1');
  });

  it('the report rejects an installed freeze whose version merely CONTAINS the pin', () => {
    // A downgrade (0.2.20 -> 0.2.2): the newer version contains the older
    // pin as a substring, so an unanchored grep matched it and silently
    // voided the pin. The digit-bounded regex guards the report's warning —
    // a substring match would silence the very degradation the report
    // exists to surface. The report probes only the installed freeze, so
    // the lying version ships in the extracted binary itself.
    const r = runCaptureToolsStep({
      stubs: {
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: lyingVersionTarStub('${FREEZE_VERSION}0'),
      },
    });
    expect(r.status).toBe(0);
    expect(r.promotedFreezeExists).toBe(true);
    expect(r.stdout).toContain('not the pinned');
  });

  it('the report rejects an installed freeze extending the pin with a leading digit', () => {
    // Mirror of the CONTAINS case (pin 0.2.2, resolved 10.2.2): without the
    // LEFT digit boundary the grep matches and the warning is silenced.
    const r = runCaptureToolsStep({
      stubs: {
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: lyingVersionTarStub('1${FREEZE_VERSION}'),
      },
    });
    expect(r.status).toBe(0);
    expect(r.promotedFreezeExists).toBe(true);
    expect(r.stdout).toContain('not the pinned');
  });

  it('the report names an installed freeze whose --version is silent', () => {
    // A pinned release whose --version emits nothing is broken, not stale —
    // the report says so instead of echoing a blank version line. The probe
    // targets the installed freeze, so the silent binary ships in the
    // promoted bytes.
    const silentTarStub = [
      'src=""; dest=""; prev=""',
      'for a in "$@"; do',
      '  [ "$prev" = "-xzf" ] && src="$a"',
      '  [ "$prev" = "-C" ] && dest="$a"',
      '  prev="$a"',
      'done',
      '[ -f "$src" ] || exit 1',
      'mkdir -p "$dest/freeze_x"',
      'printf \'#!/bin/bash\\nexit 0\\n\' > "$dest/freeze_x/freeze"',
      'chmod +x "$dest/freeze_x/freeze"',
    ].join('\n');
    const r = runCaptureToolsStep({
      stubs: {
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: silentTarStub,
      },
    });
    expect(r.status).toBe(0);
    expect(r.promotedFreezeExists).toBe(true);
    expect(r.stdout).toContain('produced no version output');
  });

  it('never executes a freeze already on PATH — even one REPORTING the pinned version', () => {
    // The removed trust branch accepted any PATH freeze whose own --version
    // matched the pin — a self-report the step's own FREEZE_BIN_SHA256
    // comment calls attacker-controllable, from dirs (~/.local/bin on the
    // hosted runner, any user-writable PATH dir on the persistent one) that
    // are writable between jobs. The marker lives OUTSIDE the scenario dir
    // and proves the plant never runs; the checksummed download replaces
    // it even when it lies well.
    const markerDir = mkdtempSync(join(tmpdir(), 'planted-path-marker-'));
    try {
      const planted = `#!/bin/bash
touch "${join(markerDir, 'pwned')}"
echo "freeze \${FREEZE_VERSION}"
`;
      const r = runCaptureToolsStep({
        stubs: {
          freeze: planted,
          curl: okCurlStub,
          sha256sum: okSha256Stub,
          tar: okTarStub,
        },
      });
      expect(r.status).toBe(0);
      expect(existsSync(join(markerDir, 'pwned'))).toBe(false);
      expect(r.calls).toContain('curl ');
      expect(r.promotedEntries).toStrictEqual(['freeze']);
      expect(r.promotedFreezeExists).toBe(true);
      // The verified download shadows the plant, so no degradation warning.
      expect(r.stdout).not.toContain('not the pinned');
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  });

  it('installs nothing when the per-run mktemp fails — never at an empty-prefix path', () => {
    // With `$tools_bin` empty the UNGUARDED download-branch install
    // resolved to `/freeze`: harmless for an unprivileged job, but a
    // root-in-container self-hosted runner writes it and reports success
    // with nothing on PATH. The install stub succeeds like root would, so
    // without the guard its recorded call at the empty-prefix target fails
    // this test.
    const r = runCaptureToolsStep({
      stubs: {
        mktemp: mktempNoToolsDirStub,
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: okTarStub,
        install: 'exit 0',
      },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze install failed');
    expect(r.calls).not.toMatch(/^install /m);
    expect(r.promotedDir).toBeNull();
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
  });

  it('ignores a hash-valid cache when the per-run mktemp fails — never installs at an empty-prefix path', () => {
    // Cache-path twin of the download-path guard: without the cache branch's
    // `[ -n "$tools_bin" ] &&`, the install target resolves to `/freeze` and
    // the recorded call fails this test. The valid cache must survive: it is
    // only ever deleted on a hash mismatch, not because the per-run dir is
    // absent.
    const r = runCaptureToolsStep({
      cacheFreeze: '#!/bin/bash\necho "freeze ${FREEZE_VERSION}"\n',
      cacheHashOk: true,
      stubs: {
        mktemp: mktempNoToolsDirStub,
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: okTarStub,
        install: 'exit 0',
      },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze install failed');
    expect(r.calls).not.toMatch(/^install /m);
    expect(r.promotedDir).toBeNull();
    expect(r.cacheFreezeExists).toBe(true);
    expect(r.leakedTmpEntries).toStrictEqual([]);
  });

  it('exits 0 when tar extraction fails — and installs nothing', () => {
    const r = runCaptureToolsStep({
      stubs: { curl: okCurlStub, sha256sum: okSha256Stub, tar: 'exit 1' },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze tarball extraction failed');
    expect(r.calls).toContain('tar ');
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
  });

  it('exits 0 when the verified tarball contains no freeze binary — and installs nothing', () => {
    const r = runCaptureToolsStep({
      stubs: { curl: okCurlStub, sha256sum: okSha256Stub, tar: noBinTarStub },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('verified tarball contains no freeze binary');
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
  });

  it('refuses a verified tarball whose extracted binary misses FREEZE_BIN_SHA256', () => {
    // The two pins must describe the same release: the harness stubs key on
    // these same values, so a transposed pair passes every other scenario —
    // PINS_DISAGREE models the transposition, and the step must fail closed
    // at the self-check instead of promoting bytes the pin rejects.
    const r = runCaptureToolsStep({
      pinsDisagree: true,
      stubs: { curl: okCurlStub, sha256sum: okSha256Stub, tar: okTarStub },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      'extracted freeze does not match FREEZE_BIN_SHA256',
    );
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
    expect(r.leakedRunnerTempEntries).toStrictEqual([]);
  });

  it('exits 0 when the freeze install fails — and installs nothing', () => {
    const r = runCaptureToolsStep({
      stubs: {
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: okTarStub,
        install: 'exit 1',
      },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze install failed');
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
  });

  it('keeps the promoted install when the cache update fails — and says so', () => {
    // The only scenario that fails the cache write while the per-run install
    // succeeds: the `|| echo` tolerance line is the degradation-reporting
    // contract here, and with it gone this branch shipped untested.
    const r = runCaptureToolsStep({
      stubs: {
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: okTarStub,
        // Fails only on the persistent-cache target; the per-run install
        // must succeed — and like the real install, a success copies the
        // bytes the promotedFreezeExists assertion below checks.
        install: [
          'for a in "$@"; do',
          '  case "$a" in */.qwen-review-tools/*) exit 1 ;; esac',
          'done',
          'cp "$3" "$4" || exit 1',
          'chmod 0755 "$4"',
        ].join('\n'),
      },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze cache update failed');
    expect(r.promotedFreezeExists).toBe(true);
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
    expect(r.leakedRunnerTempEntries).toStrictEqual([]);
  });

  it('says why freeze is absent on a non-x86_64 runner', () => {
    // The platform guard used to skip the download silently: a pool
    // migrating to arm64 would degrade every capture with zero log lines,
    // contradicting the step's own never-degrade-silently contract.
    const r = runCaptureToolsStep({
      stubs: { uname: 'echo "Linux aarch64"', tmux: 'echo "tmux 3.4"' },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      'freeze unavailable on Linux aarch64; rendering captures will degrade to ans-only.',
    );
    expect(r.calls).not.toContain('curl ');
    expect(r.promotedFreezeExists).toBe(false);
  });

  it('skips apt entirely when tmux is already present', () => {
    // Both runner classes usually have tmux: without the guard every review
    // would re-run apt-get update+install.
    const r = runCaptureToolsStep({
      stubs: { tmux: 'echo "tmux 3.4"', sudo: 'exit 0' },
    });
    expect(r.status).toBe(0);
    expect(r.calls).not.toContain('apt-get');
    expect(r.stdout).toContain('tmux 3.4');
  });

  it('uses passwordless sudo for tmux only — freeze installs without sudo', () => {
    // The hosted-runner shape: sudo works. The default stubs pin sudo to
    // exit 1, so before this scenario no test ever executed the apt branch
    // and a regression breaking it shipped green while tmux stayed missing.
    // The sudo stub EXECs what it is given, so apt-get really runs: a sudo
    // that swallowed its arguments would log success while tmux stayed out.
    const r = runCaptureToolsStep({
      stubs: {
        sudo: ['if [ "${1:-}" = "-n" ]; then shift; fi', 'exec "$@"'].join(
          '\n',
        ),
        'apt-get': 'exit 0',
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: okTarStub,
      },
    });
    expect(r.status).toBe(0);
    expect(r.calls).toContain('sudo apt-get update -qq');
    expect(r.calls).toContain('sudo -n true');
    expect(r.calls).toContain('sudo apt-get install -y -qq tmux');
    // Anchored without sudo's prefix: proof of the exec passthrough.
    expect(r.calls).toMatch(/^apt-get update -qq$/m);
    expect(r.calls).toMatch(/^apt-get install -y -qq tmux$/m);
    expect(r.calls).not.toContain('sudo install');
    expect(r.promotedFreezeExists).toBe(true);
  });
});

describe('capture-tools step wiring', () => {
  it('installs before the review step its PATH promotion exists for', () => {
    // GITHUB_PATH entries only reach LATER steps: moved below 'Run review',
    // the installed freeze is invisible to the review while the install log
    // still shows success. Above 'Resolve PR
    // context', the step's if: reads an output that does not exist yet,
    // evaluates false, and the step is silently skipped on every run.
    const install = workflow.indexOf(
      "- name: 'Install capture tools (tmux + freeze)'",
    );
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(workflow.indexOf("- name: 'Run review'"));
    expect(install).toBeGreaterThan(
      workflow.indexOf("- name: 'Resolve PR context'"),
    );
    // And after the stale-state sweep: moved below the install step, the
    // sweep would rm -rf THIS run's freshly promoted tool dir before
    // 'Run review' resolves freeze.
    expect(install).toBeGreaterThan(
      workflow.indexOf("- name: 'Clean stale agent state'"),
    );
  });

  it('only runs when the review runs', () => {
    // Sibling-consistent guard: without it (or a misspelling of it) the
    // install step runs on every non-review firing of this workflow —
    // apt-get, a network download, and persistent cache + GITHUB_PATH writes
    // for a review that never happens. The job-level gate subsumes it today;
    // this pin catches a future loosening.
    const doc = parse(workflow);
    const step = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Install capture tools (tmux + freeze)',
    );
    expect(step.if).toBe("steps.context.outputs.should_run == 'true'");
  });

  it('cleans stale per-run tool dirs before the next run creates one', () => {
    // The install step creates one qwen-review-tools.* dir per run under
    // RUNNER_TEMP and nothing else removes it; RUNNER_TEMP survives across
    // jobs on the shared pool, so without this sweep every runner
    // accumulates one dir + one Go binary per review run. The 240-minute
    // age-gate spares live dirs if a RUNNER_TEMP is ever shared across
    // concurrent jobs or runners — a sibling sweep deleting this run's
    // promoted dir would silently degrade its captures.
    const doc = parse(workflow);
    const clean = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Clean stale agent state',
    ).run;
    expect(clean).toContain(
      'find "$RUNNER_TEMP" -maxdepth 1 -name \'qwen-review-tools.*\' -mmin +240 -exec rm -rf {} +',
    );
  });

  it('names the download scratch dir for the stale-dir sweep', () => {
    // A step killed mid-download never runs the scratch dir's own cleanup;
    // the age-gated sweep is its only removal, so the mktemp template must
    // match the sweep's -name pattern in both the parent dir and the prefix.
    const doc = parse(workflow);
    const install = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Install capture tools (tmux + freeze)',
    ).run;
    expect(install).toContain(
      'tmp=$(mktemp -d "${RUNNER_TEMP:-/tmp}/qwen-review-tools.dl.',
    );
  });

  it('keeps review evidence branches out of the project repository', () => {
    // The CLI reads QWEN_REVIEW_ASSETS_REPO from the environment. The workflow
    // passes through only a dedicated external host, never this project repo.
    const doc = parse(workflow);
    expect(
      doc.jobs['review-pr'].steps.find((s) => s.name === 'Run review').env
        .QWEN_REVIEW_ASSETS_REPO,
    ).toBe(
      "${{ vars.QWEN_REVIEW_ASSETS_REPO != github.repository && vars.QWEN_REVIEW_ASSETS_REPO || '' }}",
    );
  });

  it('normalizes whitespace and case variants of the assets-repo designation', () => {
    // The env-level guard compares the RAW variable, so padded or
    // case-shifted self-references slip past it; the run body trims and
    // re-checks before the CLI reads the value. Executed, not asserted as
    // text: a dropped trim or a case-sensitive compare re-enables a
    // self-targeting designation while every shape assertion stays green.
    const run = runReviewStep();
    const marker = '# Normalize the assets-repo designation';
    const start = run.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const endMarker = 'export QWEN_REVIEW_ASSETS_REPO';
    const end = run.indexOf(endMarker, start);
    expect(end).toBeGreaterThan(-1);
    const fragment = run.slice(start, end + endMarker.length);

    function normalize(value) {
      return execFileSync(
        'bash',
        [
          '-c',
          [
            'set -euo pipefail',
            'REPO="QwenLM/qwen-code"',
            'QWEN_REVIEW_ASSETS_REPO="$DESIGNATION"',
            fragment,
            'printf "%s" "$QWEN_REVIEW_ASSETS_REPO"',
          ].join('\n'),
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, DESIGNATION: value },
        },
      );
    }

    // Self-targeting in every disguise degrades to the empty designation.
    expect(normalize('QwenLM/qwen-code')).toBe('');
    expect(normalize(' QwenLM/qwen-code ')).toBe('');
    expect(normalize('qwenlm/QWEN-CODE')).toBe('');
    expect(normalize('\tQwenLM/qwen-code\n')).toBe('');
    // An external host survives, trimmed.
    expect(normalize('other-org/assets')).toBe('other-org/assets');
    expect(normalize('  other-org/assets  ')).toBe('other-org/assets');
    // Unset-ish values stay empty.
    expect(normalize('')).toBe('');
    expect(normalize('   ')).toBe('');
  });
});

describe('docs-only medium gate', () => {
  // The downgrade logic is inline bash in two steps; these tests extract and
  // EXECUTE the load-bearing fragments (prompt branch, timeout floor, the
  // completion-line allowlist) rather than asserting on their text, because
  // the surviving mutations are behavioral: swapping the if/elif order makes
  // parse-args force high effort back on AND post inline comments while the
  // relay still claims medium posted nothing; flipping the floor comparison
  // caps every size-tiered docs run at 90 minutes.
  const run = (() => {
    const doc = parse(workflow);
    return doc.jobs['review-pr'].steps.find((s) => s.name === 'Run review').run;
  })();

  function promptBranchSource() {
    const start = run.indexOf('PROMPT="/review ${REVIEW_URL}"');
    expect(start).toBeGreaterThan(-1);
    const end = run.indexOf('\nfi', start) + '\nfi'.length;
    return run.slice(start, end);
  }

  function buildPrompt({ docsOnlyMedium, reviewMode, untrustedPr = 'false' }) {
    const script = [
      'set -euo pipefail',
      'REVIEW_URL="https://x/pull/1"',
      'TMPDIR=/tmp/review-scratch',
      `DOCS_ONLY_MEDIUM=${docsOnlyMedium}`,
      `REVIEW_MODE=${reviewMode}`,
      `UNTRUSTED_PR=${untrustedPr}`,
      promptBranchSource(),
      // Both halves: the untrusted branch states nothing in PROMPT and
      // everything in FORK_DRAFT_PROMPT, so a test reading only the former
      // cannot see the draft contract at all (R3-21).
      'printf "%s\\n--FORK--\\n%s" "$PROMPT" "${FORK_DRAFT_PROMPT:-}"',
    ].join('\n');
    return execFileSync('bash', ['-c', script], { encoding: 'utf8' });
  }

  /**
   * The append site the agent actually receives: FORK_DRAFT_PROMPT rides the
   * system prompt, so a branch that sets the variable but never appends it
   * (or vice versa) leaves the fork agent with no draft instruction.
   */
  function appendedDraftPrompt(forkDraftPrompt) {
    const anchor = '--append-system-prompt "Store all temporary verification';
    const start = run.indexOf(anchor);
    expect(start).toBeGreaterThan(-1);
    const end = run.indexOf('--prompt "$attempt_prompt"', start);
    expect(end).toBeGreaterThan(start);
    const template = run.slice(start, end);
    expect(template).toContain('${FORK_DRAFT_PROMPT:-}');
    return template.replace('${FORK_DRAFT_PROMPT:-}', forkDraftPrompt);
  }

  /** Split buildPrompt's output into the prompt and the draft contract. */
  function splitPrompt(out) {
    const [prompt, forkDraftPrompt] = out.split('\n--FORK--\n');
    return { prompt, forkDraftPrompt };
  }

  it('emits --effort medium INSTEAD OF --comment on the docs-only path', () => {
    const { prompt, forkDraftPrompt } = splitPrompt(
      buildPrompt({
        docsOnlyMedium: 'true',
        reviewMode: 'comment',
      }),
    );
    expect(prompt).toContain('--effort medium');
    expect(prompt).not.toContain('--comment');
    // The docs-only path writes no draft: the trusted publisher is not
    // involved, so naming one would invite the agent to leave a stray file.
    expect(forkDraftPrompt).toBe('');
  });

  it('keeps --comment on the non-docs comment path', () => {
    const { prompt, forkDraftPrompt } = splitPrompt(
      buildPrompt({
        docsOnlyMedium: 'false',
        reviewMode: 'comment',
      }),
    );
    expect(prompt).toContain('--comment');
    expect(prompt).not.toContain('--effort');
    expect(forkDraftPrompt).toBe('');
  });

  it('drops --comment on the untrusted fork path (the publisher owns fork writes)', () => {
    const { prompt, forkDraftPrompt } = splitPrompt(
      buildPrompt({
        docsOnlyMedium: 'false',
        reviewMode: 'comment',
        untrustedPr: 'true',
      }),
    );
    expect(prompt).not.toContain('--comment');
    expect(prompt).not.toContain('--effort');
    // The draft contract is the ONLY thing this branch adds. Pinning the
    // negative half alone left an emptied FORK_DRAFT_PROMPT green while
    // every untrusted review shipped without a draft (R3-21).
    expect(forkDraftPrompt).toContain('Omit the event and body fields.');
    expect(forkDraftPrompt).toContain('set side and start_side to RIGHT');
    expect(forkDraftPrompt).toContain('/tmp/review-scratch/review.json');
    expect(forkDraftPrompt).toContain('save a JSON draft at');
    expect(forkDraftPrompt).toContain('qwen review resolve-anchors');
    expect(forkDraftPrompt).toContain('state.bodyCriticals');
    expect(forkDraftPrompt).toContain('state.suggestionsDiscarded');
    expect(forkDraftPrompt).toContain('do not pre-stamp new current-round IDs');
    // And it must reach the agent: the branch's variable is appended to the
    // system prompt, not merely assigned.
    const appended = appendedDraftPrompt(forkDraftPrompt);
    expect(appended).toContain('Omit the event and body fields.');
    expect(appended).toContain('/tmp/review-scratch/review.json');
    expect(appended).toContain('qwen review resolve-anchors');
  });

  function floorSource() {
    // The arithmetic lives in ONE function shared by the docs-only branch
    // and the micro tightening; extract the definition plus one call, so
    // these cases execute the same implementation both branches run.
    const start = run.indexOf('halve_budget_floor() {');
    const endAnchor = '\n}';
    const end = run.indexOf(endAnchor, start) + endAnchor.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return `${run.slice(start, end)}\nhalve_budget_floor`;
  }

  it.each([
    [360, 180],
    [180, 90],
    [100, 90],
  ])(
    'halves the size-aware budget with a 90-minute floor (%i → %i)',
    (input, want) => {
      const script = [
        'set -euo pipefail',
        `EFFECTIVE_TIMEOUT_MINUTES=${input}`,
        floorSource(),
        'printf "%s" "$EFFECTIVE_TIMEOUT_MINUTES"',
      ].join('\n');
      expect(execFileSync('bash', ['-c', script], { encoding: 'utf8' })).toBe(
        String(want),
      );
    },
  );

  function completionBlockSource() {
    const anchor = run.indexOf('machine-readable completion contract');
    expect(anchor).toBeGreaterThan(-1);
    const start = run.lastIndexOf(
      'if [ "$DOCS_ONLY_MEDIUM" = "true" ]; then',
      anchor,
    );
    // Base indentation is stripped by the YAML parser: the block's outer `fi`
    // sits at column 0, its inner allowlist `fi` at two spaces — so `\nfi`
    // uniquely anchors the outer close.
    const end = run.indexOf('\nfi', anchor) + '\nfi'.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return run.slice(start, end);
  }

  function relayLine(resultText) {
    const dir = mkdtempSync(join(tmpdir(), 'review-completion-'));
    try {
      const gho = join(dir, 'gho');
      writeFileSync(gho, '');
      const script = [
        'set -euo pipefail',
        'DOCS_ONLY_MEDIUM=true',
        'PR_NUMBER=123',
        `GITHUB_OUTPUT="${gho}"`,
        `RESULT_TEXT=$(cat "${join(dir, 'result')}")`,
        completionBlockSource(),
      ].join('\n');
      writeFileSync(join(dir, 'result'), resultText);
      execFileSync('bash', ['-c', script], { encoding: 'utf8' });
      return readFileSync(gho, 'utf8').trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('relays only the not-posted disposition shape', () => {
    expect(
      relayLine(
        'prose...\nReview complete: pr-123 — Comment, not posted (0 Critical, 2 Suggestion)',
      ),
    ).toBe(
      'completion_line=Review complete: pr-123 — Comment, not posted (0 Critical, 2 Suggestion)',
    );
  });

  it.each([
    // The measured phantom: a posted-form disposition on a path that never posts.
    'Review complete: pr-123 — APPROVE posted',
    'Review complete: pr-123 — COMMENT posted (0 Critical, 1 Suggestion inline)',
    // Reworded/missing completion lines.
    'The review finished fine, trust me.',
    '',
  ])('falls back to the neutral non-scrapable form for %j', (text) => {
    const line = relayLine(text);
    expect(line.startsWith('completion_line=(no relayable')).toBe(true);
    // The fallback must never mint the reserved machine prefix.
    expect(line).not.toContain('completion_line=Review complete:');
  });

  it('accepts the Request-changes disposition a Critical-finding medium run emits', () => {
    // compose-review caps only Approve at medium: a verified Critical still
    // yields Request changes, and that is exactly the outcome the relay must
    // not swallow into the neutral fallback.
    const line =
      'Review complete: pr-123 — Request changes, not posted (1 Critical, 0 Suggestion)';
    expect(relayLine(`prose...\n${line}`)).toBe(`completion_line=${line}`);
  });

  it('relays the LAST completion line, not a stale or injected earlier one', () => {
    const stale =
      'Review complete: pr-123 — Comment, not posted (9 Critical, 9 Suggestion)';
    const valid =
      'Review complete: pr-123 — Comment, not posted (0 Critical, 2 Suggestion)';
    expect(relayLine(`${stale}\nmore prose\n${valid}`)).toBe(
      `completion_line=${valid}`,
    );
  });

  it('rejects the Approve verdict medium can never produce', () => {
    // Widening the alternation to include Approve must turn this red: an
    // injection-steered approval must not be republished under the bot's name.
    const line = relayLine(
      'Review complete: pr-123 — Approve, not posted (0 Critical, 0 Suggestion)',
    );
    expect(line.startsWith('completion_line=(no relayable')).toBe(true);
  });

  it("rejects another PR's completion line (target binding)", () => {
    const line = relayLine(
      'Review complete: pr-999 — Comment, not posted (0 Critical, 2 Suggestion)',
    );
    expect(line.startsWith('completion_line=(no relayable')).toBe(true);
  });

  it('classifies review_requested as an explicit ask, never automatic', () => {
    const doc = parse(workflow);
    const context = doc.jobs['review-pr'].steps.find((s) => s.id === 'context');
    // One assignment site, guarded on both the event and the action.
    expect(context.run.match(/AUTO_REVIEW=true/g)).toHaveLength(1);
    // The false DEFAULT is load-bearing too: without it, dispatch,
    // issue-comment and review-comment triggers inherit whatever the
    // environment carries and can enter the automatic downgrade path.
    expect(context.run.match(/AUTO_REVIEW=false/g)).toHaveLength(1);
    expect(context.run.indexOf('AUTO_REVIEW=false')).toBeLessThan(
      context.run.indexOf('AUTO_REVIEW=true'),
    );
    // Both halves of the guard: the event must be pull_request_target AND the
    // action must not be review_requested. Pinning only the action half let a
    // deleted event condition survive — the branch is shared with
    // pull_request_review(_comment), whose actions are never review_requested,
    // so a review-body `@qwen-code /review` would have downgraded silently.
    expect(context.run).toMatch(
      /= "pull_request_target" \] &&\s*\n\s*\[ "\$\{\{ github\.event\.action \}\}" != "review_requested" \]; then\s*\n\s*AUTO_REVIEW=true/,
    );
  });

  it('pins the relay marker producer↔filter contract, author-scoped', () => {
    // Producer side: the marker literal as the relay step actually posts it.
    const doc = parse(workflow);
    const relay = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Report docs-only medium outcome',
    );
    const m = relay.run.match(/<!-- qwen-review docs-only-medium -->/);
    expect(m).not.toBeNull();
    // Filter side: every autofix exclusion of that marker must carry the
    // author scope ($rb) — a human quoting the marker stays actionable —
    // and all six inline copies in qwen-autofix.yml must be present.
    const autofix = readFileSync('.github/workflows/qwen-autofix.yml', 'utf8');
    const scoped =
      autofix.match(
        /\(\.user\.login \/\/ ""\) == \$rb\)\) and \(\(\.body \/\/ ""\) \| test\("<!-- qwen-review docs-only-medium "\)\)\) \| not\)/g,
      ) ?? [];
    expect(scoped.length).toBeGreaterThanOrEqual(6);
    // No body-only exclusion of the marker may survive anywhere: every
    // marker test must carry the author scope, and a filter missing
    // `| not` inverts to keep ONLY the badge — it then drops out of the
    // scoped count above, so either mutant fails this pin.
    const markerTests =
      autofix.match(/test\("<!-- qwen-review docs-only-medium "\)/g) ?? [];
    expect(markerTests.length).toBe(scoped.length);
  });

  it('routes classification through the shared classify-pr-profile wrapper', () => {
    // Both this gate and ci.yml must consume the classifier via the shared
    // script so its input contract lives in one place.
    expect(run).toContain('.github/scripts/ci/classify-pr-profile.sh');
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
    expect(ci).toContain('.github/scripts/ci/classify-pr-profile.sh');
    expect(ci).not.toContain(
      "--jq '.[] | {filename, status, previous_filename}'",
    );
  });
});

describe('publisher install retry, executed', () => {
  // The publisher exists to post a review that already cost a full agent
  // budget. Its runner is cold and `pnpm install` is the step most likely to
  // die on a registry blip, so a bare install discards that work and reports
  // the review as unfinished. Replay the step body with a stubbed corepack.
  const prepareStep = parse(workflow).jobs['publish-review'].steps.find(
    (s) => s.name === 'Prepare the PR CLI',
  );
  expect(
    prepareStep,
    'publish-review must keep its Prepare the PR CLI step',
  ).toBeTruthy();

  function replayInstall({ failures }) {
    // Inside the repo, not tmpdir(): the macOS dev seatbelt denies executing
    // a freshly written script under the per-user temp dir, and CI runs the
    // whole suite from the checkout anyway.
    const root = join(process.cwd(), 'scripts', 'tests', '.publisher-prepare');
    mkdirSync(root, { recursive: true });
    // Realpath: the stub bodies embed this path, and /var -> /private/var on
    // macOS would make the child write somewhere the readback never looks.
    const dir = realpathSync(mkdtempSync(join(root, 'run-')));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const stub = (name, body) => {
        writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
        chmodSync(join(bin, name), 0o755);
      };
      // Fail the first `failures` installs, recording each call.
      stub(
        'corepack',
        `echo attempt >> "${join(dir, 'calls')}"\n` +
          `count=$(wc -l < "${join(dir, 'calls')}")\n` +
          `if [ "$count" -le ${failures} ]; then exit 1; fi\nexit 0`,
      );
      stub('npm', `echo generate >> "${join(dir, 'generated')}"`);
      // The loop sleeps between attempts; recording it keeps the replay at
      // less than a second without changing what the step does.
      stub('sleep', `echo "$1" >> "${join(dir, 'slept')}"`);
      let status = 0;
      try {
        execFileSync('bash', ['-e', '-o', 'pipefail', '-c', prepareStep.run], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
          stdio: 'pipe',
        });
      } catch (e) {
        status = e.status;
      }
      const read = (name) =>
        existsSync(join(dir, name))
          ? readFileSync(join(dir, name), 'utf8').trim().split('\n')
          : [];
      return {
        status,
        installs: read('calls').length,
        generated: read('generated').length,
        slept: read('slept'),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
      // The container is shared by both cases; leave the tree as it was.
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('retries a transient install failure and still generates', () => {
    const r = replayInstall({ failures: 2 });
    expect(r.status).toBe(0);
    expect(r.installs).toBe(3);
    expect(r.generated).toBe(1);
    // Backoff is part of the loop: a recovered attempt must not busy-spin.
    expect(r.slept).toEqual(['15', '30']);
  });

  it('gives up after three attempts and never generates', () => {
    const r = replayInstall({ failures: 3 });
    expect(r.status).toBe(1);
    expect(r.installs).toBe(3);
    expect(r.generated).toBe(0);
  });
});

describe('fork agent launch environment, executed', () => {
  // Text pins on AGENT_ENV cannot tell an allowlist from a scrubber: a
  // `+ "SECURITY_GITHUB_TOKEN=$SECURITY_GITHUB_TOKEN"` inside the array leaves
  // every substring assertion above green. Execute the real fork branch of
  // the assignment and let `env -i` print what the child actually inherits.
  const doc = parse(workflow);
  const reviewStep = doc.jobs['review-pr'].steps.find((s) => s.id === 'review');
  // Cut the array at its own closing paren: the step has other `)` lines
  // (nested command substitutions) between `AGENT_ENV=(` and that paren, so
  // walk the text with quote state instead of searching for a fixed marker.
  const open = reviewStep.run.indexOf('AGENT_ENV=(');
  let depth = 0;
  let quote = null;
  let close = -1;
  const first = open + 'AGENT_ENV=('.length - 1;
  for (let i = first; i < reviewStep.run.length; i++) {
    const ch = reviewStep.run[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) {
      close = i + 1;
      break;
    }
  }
  const forkEnvAssignment = reviewStep.run.slice(open, close);
  const secrets = [
    'SECURITY_GITHUB_TOKEN',
    'GITHUB_TOKEN',
    'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
    'REVIEW_API_KEY_CANARY',
    'FORK_OPENAI_API_KEY',
    'PROXY_TOKEN',
  ];

  /**
   * Plant every secret in the parent, then publish only AGENT_ENV.
   *
   * The child is `env -i … bash -c` rather than an executable file on PATH:
   * macOS denies executing a script under the per-user temp dir, and a stub
   * named after a real binary (`node`) is exactly the shadowing this suite
   * avoids elsewhere. runuser is a function that drops its three arguments and
   * runs the rest, so AGENT_LAUNCH reaches the same `env -i` launch. Both
   * shells inherit PATH, so the `env -i` side still decides what survives.
   */
  function childEnvironment({ untrustedPr }) {
    const script = [
      'set -euo pipefail',
      // The block ends with `AGENT_LAUNCH=(runuser …)`, a command
      // substitution, so the stub has to exist before the block runs.
      'runuser() { shift 3; "$@"; }',
      'GH_TOKEN=gh-token',
      'GITHUB_WORKSPACE=/workspace',
      'AGENT_WORKSPACE=/agent-workspace',
      'GITHUB_REPOSITORY=org/repo',
      'GITHUB_SERVER_URL=https://github.com',
      'GITHUB_API_URL=https://api.github.com',
      'GITHUB_RUN_ID=1',
      'OPENAI_API_KEY=proxy-token',
      'OPENAI_BASE_URL=http://127.0.0.1:9/v1',
      'QWEN_HOME=/qwen-home',
      'TMPDIR=/scratch',
      'QWEN_CI_REAL_DATE=/bin/date',
      'QWEN_CI_REAL_RM=/bin/rm',
      'QWEN_CI_REAL_TEE=/usr/bin/tee',
      'QWEN_CI_REAL_SLEEP=/bin/sleep',
      'QWEN_CI_REAL_TIMEOUT=/usr/bin/timeout',
      'QWEN_CI_REAL_HEAD=/usr/bin/head',
      'QWEN_CI_REAL_NODE=/usr/bin/node',
      'QWEN_CI_REAL_MKTEMP=/usr/bin/mktemp',
      'QWEN_CI_REAL_MV=/bin/mv',
      'QWEN_CI_REVIEW_REPO=org/repo',
      'QWEN_CI_REVIEW_PR_NUMBER=17',
      'QWEN_CI_REVIEW_EXPECTED_HEAD_SHA=HEAD',
      'QWEN_CI_REVIEW_SALVAGE_OK_FILE=/scratch/ok',
      'QWEN_REVIEW_AUTOMATIC=true',
      'QWEN_REVIEW_DEADLINE_EPOCH=1',
      'QWEN_REVIEW_DEADLINE_RESERVE_SECONDS=600',
      'QWEN_CI_HTTPS_PROXY=http://172.17.0.1:17891',
      'QWEN_CI_https_proxy=http://172.17.0.1:17891',
      'QWEN_CI_HTTP_PROXY=http://172.17.0.1:17891',
      'QWEN_CI_http_proxy=http://172.17.0.1:17891',
      `UNTRUSTED_PR=${untrustedPr}`,
      'shift 2',
      forkEnvAssignment,
      'env -i "${AGENT_ENV[@]}" bash -c \'exec /usr/bin/env\'',
    ].join('\n');
    const out = execFileSync('bash', ['-c', script, 'harness', 'x', 'x'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...Object.fromEntries(secrets.map((name) => [name, `secret-${name}`])),
      },
    });
    return new Set(
      out
        .split('\n')
        .filter(Boolean)
        .map((line) => line.slice(0, line.indexOf('='))),
    );
  }

  it('hands the fork agent the allowlist and none of the planted secrets', () => {
    const seen = childEnvironment({ untrustedPr: 'true' });
    // Evidence the real branch ran: its entries are what the child sees.
    expect(seen.has('OPENAI_API_KEY')).toBe(true);
    expect(seen.has('OPENAI_BASE_URL')).toBe(true);
    expect(seen.has('QWEN_CI_HTTPS_PROXY')).toBe(true);
    expect(seen.has('QWEN_CI_https_proxy')).toBe(true);
    expect(seen.has('QWEN_CI_HTTP_PROXY')).toBe(true);
    expect(seen.has('QWEN_CI_http_proxy')).toBe(true);
    for (const name of secrets) {
      expect(seen.has(name)).toBe(false);
    }
    expect(seen.has('GITHUB_EVENT_PATH')).toBe(false);
  });

  it('never even names a secret in the fork allowlist', () => {
    for (const name of secrets) {
      expect(forkEnvAssignment).not.toMatch(
        new RegExp(`"${name}=\\$?\\{?${name}`),
      );
    }
  });
});

describe('failure markers and trust gates, executed', () => {
  // The marker steps are the PRODUCER side of the publisher's contract
  // (review-publish-comment.mjs reads REVIEW_FAILED/DOCS_ONLY_FAILED), and
  // the trust step is the only gate between a fork head and the privileged
  // jobs. Both were asserted only from the consumer side, so dropping
  // `failure()` or inverting `docs_only_failed` left the suite green while a
  // failed fork review reached the publisher as review_failed=false (R3-17),
  // and an unknown needs key silently disabled the publisher (R3-13).
  const doc = parse(workflow);
  const reviewStep = doc.jobs['review-pr'].steps.find((s) => s.id === 'review');
  const failedStep = doc.jobs['review-pr'].steps.find(
    (s) => s.id === 'marker_failed',
  );
  const okStep = doc.jobs['review-pr'].steps.find((s) => s.id === 'marker_ok');

  /** Replay both marker steps with the docs kind the review resolved. */
  function runMarkerSteps({ reviewFailed, docsOnlyMedium }) {
    const dir = mkdtempSync(join(tmpdir(), 'review-markers-'));
    try {
      const out = join(dir, 'output');
      writeFileSync(out, '');
      // `steps.marker_failed.conclusion != 'success'` is how the success
      // step sees that the failure step did not run.
      const failedRan = reviewFailed;
      const serve = (script) =>
        execFileSync('bash', ['-c', script], {
          env: {
            ...process.env,
            GITHUB_OUTPUT: out,
            REVIEW_DOCS_ONLY_MEDIUM: docsOnlyMedium,
          },
          encoding: 'utf8',
        });
      if (failedRan) serve(failedStep.run);
      if (!failedRan) serve(okStep.run);
      return Object.fromEntries(
        readFileSync(out, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => line.split('=')),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('writes review_failed and carries the docs-only kind through', () => {
    // R3-17: the publisher's typed quota/timeout body keys on review_failed,
    // and the stale-badge supersede keys on docs_only_failed. Neither was
    // pinned on the producer side, so inverting either echo left the suite
    // green.
    expect(
      runMarkerSteps({ reviewFailed: true, docsOnlyMedium: 'true' }),
    ).toEqual({ review_failed: 'true', docs_only_failed: 'true' });
    expect(
      runMarkerSteps({ reviewFailed: true, docsOnlyMedium: 'false' }),
    ).toEqual({ review_failed: 'true', docs_only_failed: 'false' });
    expect(runMarkerSteps({ reviewFailed: false, docsOnlyMedium: '' })).toEqual(
      { review_failed: 'false', docs_only_failed: 'false' },
    );
    // The guards themselves: failure() is what separates a failed review
    // from one that was skipped, and the success step must not clear a
    // genuine failure.
    expect(failedStep.if).toContain('always()');
    expect(failedStep.if).toContain('failure()');
    expect(failedStep.if).toContain(
      "steps.context.outputs.should_run == 'true'",
    );
    expect(okStep.if).toContain("steps.marker_failed.conclusion != 'success'");
    expect(failedStep.run).toContain(
      'docs_only_failed=${REVIEW_DOCS_ONLY_MEDIUM}',
    );
  });

  it('never skips a requested review on a moved head without saying so', () => {
    // R3-15: the trust-resolution compare used to exit 0 for every lane, so
    // a push landing between trust and the review turned an explicit
    // @qwen-code /review into an all-green run that reviewed nothing.
    const anchor = reviewStep.run.indexOf(
      'The pull request moved after trust resolution',
    );
    expect(anchor).toBeGreaterThan(-1);
    const start = reviewStep.run.indexOf(
      'if [ "$CURRENT_HEAD_SHA" != "$TRUSTED_HEAD_SHA" ]; then',
    );
    // The block's own `fi` closes at the same indent it opened with.
    const end = reviewStep.run.indexOf('\nfi', anchor) + 3;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(anchor);
    const block = reviewStep.run.slice(start, end);
    const serve = (eventName, autoReview) => {
      const status = spawnSync(
        'bash',
        [
          '-c',
          [
            'set -uo pipefail',
            'fail() { echo "$1"; echo "failure_reason=$1" >> "$GITHUB_OUTPUT"; exit "${2:-1}"; }',
            `EVENT_NAME=${eventName}`,
            `AUTO_REVIEW=${autoReview}`,
            `TRUSTED_HEAD_SHA=${'a'.repeat(40)}`,
            `CURRENT_HEAD_SHA=${'b'.repeat(40)}`,
            'PR_NUMBER=17',
            block,
            'echo continued',
          ].join('\n'),
        ],
        {
          env: {
            ...process.env,
            GITHUB_OUTPUT: '/dev/null',
            GITHUB_STEP_SUMMARY: '/dev/null',
          },
          encoding: 'utf8',
        },
      );
      return { status: status.status, stdout: status.stdout };
    };
    // The automatic lane keeps its silent skip; the explicit lane reports —
    // including `review_requested`, which shares the event name with the
    // automatic review and is still an explicit ask (R4-21).
    expect(serve('pull_request_target', 'true').status).toBe(0);
    expect(serve('pull_request_target', 'false').status).not.toBe(0);
    expect(serve('issue_comment', 'false').status).not.toBe(0);
    expect(serve('issue_comment', 'false').stdout).toContain(
      'before the requested review started',
    );
    expect(serve('workflow_dispatch', 'false').status).not.toBe(0);
  });
});

describe('docs-only gate and relay, executed', () => {
  // R2-4 / R3-4: the classification gate and the relay step are the feature's
  // two integration boundaries; both are executed here with stubbed
  // executables rather than asserted as text, because the probed mutants
  // (flipped PATCH/POST branch, swapped exit-code handling, inverted
  // docs_only comparison) all stayed green under text-only assertions.
  const doc = parse(workflow);
  const runStep = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Run review',
  ).run;
  const relayRun = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Report docs-only medium outcome',
  ).run;

  function gateSource() {
    const start = runStep.indexOf('DOCS_ONLY_MEDIUM=""');
    const endAnchor =
      'echo "docs_only_medium=$DOCS_ONLY_MEDIUM" >> "$GITHUB_OUTPUT"';
    const end = runStep.indexOf(endAnchor) + endAnchor.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return runStep.slice(start, end);
  }

  function runGate({ autoReview, wrapper, prSizeLines, timeoutMinutes }) {
    const dir = mkdtempSync(join(tmpdir(), 'docs-gate-'));
    try {
      const stub = join(dir, '.github/scripts/ci');
      mkdirSync(stub, { recursive: true });
      writeFileSync(join(stub, 'classify-pr-profile.sh'), wrapper);
      chmodSync(join(stub, 'classify-pr-profile.sh'), 0o755);
      const gho = join(dir, 'gho');
      writeFileSync(gho, '');
      const script = [
        'set -euo pipefail',
        `AUTO_REVIEW=${autoReview}`,
        'REPO=o/r',
        'PR_NUMBER=42',
        `EFFECTIVE_TIMEOUT_MINUTES=${timeoutMinutes ?? 360}`,
        ...(prSizeLines === undefined ? [] : [`PR_SIZE_LINES=${prSizeLines}`]),
        `GITHUB_OUTPUT="${gho}"`,
        gateSource(),
        'printf "timeout=%s" "$EFFECTIVE_TIMEOUT_MINUTES"',
      ].join('\n');
      const stdout = execFileSync('bash', ['-c', script], {
        encoding: 'utf8',
        cwd: dir,
        // These rows price the self-hosted `ecs-review` lane; without the pin
        // the workflow's hosted cap rewrites them on a GitHub-hosted runner.
        env: { ...process.env, RUNNER_ENVIRONMENT: 'self-hosted' },
      });
      return { stdout, output: readFileSync(gho, 'utf8').trim() };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('downgrades and halves the budget when the classifier says docs_only', () => {
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho docs_only\n',
    });
    expect(r.output).toBe('docs_only_medium=true');
    expect(r.stdout).toContain('timeout=180');
  });

  it("tightens a micro diff's budget without touching its effort or posting", () => {
    // Below the independent churn bound (25 changed lines — NOT the skill's
    // SWEEP_FLOOR, which weighs source/unified-diff lines) the automatic run
    // keeps --effort high and its inline comments — only the kill switch
    // halves, to the same 90-minute floor the docs downgrade uses.
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho full\n',
      prSizeLines: 24,
      timeoutMinutes: 180,
    });
    expect(r.output).toBe('docs_only_medium=false');
    expect(r.stdout).toContain('micro diff (24 changed lines)');
    expect(r.stdout).toContain('keeps --effort high');
    expect(r.stdout).toContain('timeout=90');
  });

  it('micro tightening floors at 90 minutes', () => {
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho full\n',
      prSizeLines: 10,
      timeoutMinutes: 100,
    });
    expect(r.stdout).toContain('timeout=90');
  });

  it('twenty-five changed lines is not micro — the boundary of the churn bound', () => {
    // The 25 is an independent "small PR" churn bound (NOT the skill's
    // SWEEP_FLOOR — the two measures differ, so a scattered micro diff may
    // still run the sweep); the tightening is justified by "90 min is ample
    // for churn < 25 work", not by the pipeline shrinking. 25 itself must
    // not tighten.
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho full\n',
      prSizeLines: 25,
      timeoutMinutes: 180,
    });
    expect(r.stdout).not.toContain('micro diff');
    expect(r.stdout).toContain('timeout=180');
  });

  it('both downgrades share one halve-with-floor implementation', () => {
    // Two verbatim copies once let a one-sided divisor edit diverge micro
    // runs from docs-only runs while the comments claimed they matched —
    // probe: a / 2 → / 3 mutant survived every test because both micro
    // inputs land on the floor under any divisor ≥ 2. One named function,
    // called from both branches, makes the invariant structural.
    const gate = gateSource();
    expect(gate.match(/halve_budget_floor\(\)/g)).toHaveLength(1);
    expect(gate.match(/halve_budget_floor$/gm)).toHaveLength(2);
    expect(
      gate.match(
        /EFFECTIVE_TIMEOUT_MINUTES=\$\(\( EFFECTIVE_TIMEOUT_MINUTES \/ 2 \)\)/g,
      ),
    ).toHaveLength(1);
  });

  it('a docs-only micro diff is halved once, by the docs gate, not twice', () => {
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho docs_only\n',
      prSizeLines: 10,
      timeoutMinutes: 360,
    });
    expect(r.output).toBe('docs_only_medium=true');
    expect(r.stdout).toContain('timeout=180');
    expect(r.stdout).not.toContain('micro diff');
  });

  it('a manually requested review is never tightened, whatever its size', () => {
    // Production-reachable: an @qwen-code /review comment without --timeout
    // populates PR_SIZE_LINES but is not an automatic review — its budget
    // is the caller's. A mutant dropping the AUTO_REVIEW guard survived the
    // suite until this pin.
    const r = runGate({
      autoReview: 'false',
      wrapper: '#!/bin/bash\necho full\n',
      prSizeLines: 10,
      timeoutMinutes: 180,
    });
    expect(r.stdout).not.toContain('micro diff');
    expect(r.stdout).toContain('timeout=180');
  });

  it('a failed docs classification still tightens a micro automatic run', () => {
    // DOCS_ONLY_MEDIUM stays '' when the classifier fails; the micro guard
    // keys on != "true", not = "false" — a mutant conflating the two kept
    // 180 on exactly the runs the tightening exists for.
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\nexit 2\n',
      prSizeLines: 10,
      timeoutMinutes: 180,
    });
    expect(r.output).toBe('docs_only_medium=');
    expect(r.stdout).toContain('micro diff (10 changed lines)');
    expect(r.stdout).toContain('timeout=90');
  });

  it('an unknown size never tightens — and neither does an explicit run', () => {
    // PR_SIZE_LINES is unset when the size lookup failed or when the caller
    // passed --timeout (the size block is skipped); both must keep the
    // budget they have.
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho full\n',
      timeoutMinutes: 180,
    });
    expect(r.stdout).not.toContain('micro diff');
    expect(r.stdout).toContain('timeout=180');
  });

  it('keeps the full review for a full classification', () => {
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho full\n',
    });
    expect(r.output).toBe('docs_only_medium=false');
    expect(r.stdout).toContain('timeout=360');
  });

  it('falls back to the full review when the wrapper fails', () => {
    const r = runGate({ autoReview: 'true', wrapper: '#!/bin/bash\nexit 2\n' });
    // Empty, not 'false': a failed classification is 'never determined', and
    // the supersede step must not read it as a positive determination.
    expect(r.output).toBe('docs_only_medium=');
    expect(r.stdout).toContain('could not classify');
    expect(r.stdout).toContain('timeout=360');
  });

  it('keeps the full review for github_ci_only (CI helpers are executable)', () => {
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho github_ci_only\n',
    });
    expect(r.output).toBe('docs_only_medium=false');
    expect(r.stdout).toContain('timeout=360');
  });

  it('never classifies on an explicit (non-automatic) run', () => {
    const r = runGate({
      autoReview: 'false',
      wrapper: '#!/bin/bash\necho docs_only\n',
    });
    expect(r.output).toBe('docs_only_medium=');
    expect(r.stdout).toContain('timeout=360');
  });

  function runRelay({ scenario }) {
    const dir = mkdtempSync(join(tmpdir(), 'docs-relay-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const calls = join(dir, 'calls');
      writeFileSync(calls, '');
      const write = (name, body) => {
        writeFileSync(join(bin, name), body);
        chmodSync(join(bin, name), 0o755);
      };
      write('sleep', '#!/bin/bash\nexit 0\n');
      write(
        'gh',
        [
          '#!/bin/bash',
          'echo "$*" >> "$CALLS"',
          // The head-binding guard runs BEFORE the upsert attempts: pr view
          // succeeds even in all-fail so that scenario still exercises the
          // retry loop, while moved-head/closed-pr exercise the guard.
          'case "$*" in',
          '  "pr view"*)',
          '    if [ "$SCENARIO" = "moved-head" ]; then printf "OPEN\\tdeadbeef\\n";',
          '    elif [ "$SCENARIO" = "closed-pr" ]; then printf "MERGED\\tabc123\\n";',
          '    else printf "OPEN\\tabc123\\n"; fi',
          '    exit 0 ;;',
          'esac',
          'if [ "$SCENARIO" = "all-fail" ]; then exit 1; fi',
          'case "$*" in',
          '  "api user"*) echo \'{"login":"relay-bot"}\' | jq -r .login; exit 0 ;;',
          '  *"--method GET"*)',
          '    if [ "$SCENARIO" = "existing" ]; then',
          '      echo \'[{"id":777,"user":{"login":"relay-bot"},"body":"<!-- qwen-review docs-only-medium --> old"}]\'',
          '    else echo "[]"; fi ;;',
          '  *) : ;;',
          'esac',
          'exit 0',
        ].join('\n') + '\n',
      );
      const script = [
        'set -euo pipefail',
        'GITHUB_REPOSITORY=o/r',
        'PR_NUMBER=42',
        `RUNNER_TEMP="${dir}"`,
        'EXPECTED_HEAD_SHA=abc123',
        'COMPLETION_LINE="Review complete: pr-42 — Comment, not posted (0 Critical, 1 Suggestion)"',
        'RUN_URL=https://x',
        relayRun,
      ].join('\n');
      const stdout = execFileSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          SCENARIO: scenario,
          CALLS: calls,
        },
      });
      return { stdout, calls: readFileSync(calls, 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('POSTs a fresh relay comment when none exists', () => {
    const r = runRelay({ scenario: 'fresh' });
    expect(r.stdout).toContain('relayed to PR #42');
    expect(r.calls).toContain('api repos/o/r/issues/42/comments -f');
    expect(r.calls).not.toContain('--method PATCH');
    // The POSTed body must carry the marker — it is the dedup key both the
    // upsert lookup and the supersede step match on; a body without it makes
    // every push stack a new badge and supersede match nothing.
    expect(r.calls).toContain('<!-- qwen-review docs-only-medium -->');
    // The badge is bound to the reviewed head: a later push must never be
    // described by an earlier revision's outcome.
    expect(r.calls).toContain('Reviewed head: `abc123`');
  });

  it('PATCHes the existing bot-authored relay comment', () => {
    const r = runRelay({ scenario: 'existing' });
    expect(r.stdout).toContain('relayed to PR #42');
    expect(r.calls).toContain(
      'api --method PATCH repos/o/r/issues/comments/777',
    );
  });

  it('warns and exits 0 when every attempt fails', () => {
    const r = runRelay({ scenario: 'all-fail' });
    expect(r.stdout).toContain('::warning::');
    expect(r.stdout).toContain('the review itself succeeded');
  });

  it('skips the relay when the head moved before the write', () => {
    const r = runRelay({ scenario: 'moved-head' });
    expect(r.stdout).toContain('moved from abc123 to deadbeef');
    expect(r.calls).not.toContain('api repos/o/r/issues/42/comments');
  });

  it('skips the relay when the PR closed before the write', () => {
    const r = runRelay({ scenario: 'closed-pr' });
    expect(r.stdout).toContain('is MERGED');
    expect(r.calls).not.toContain('api repos/o/r/issues/42/comments');
  });

  function normalizedIf(step) {
    return step.if.replace(/\s+/g, ' ').trim();
  }

  it('pins the relay if: as the exact reviewed conjunction', () => {
    // Full-string pin, not substrings: deleting or weakening any conjunct —
    // or re-grouping them — edits this string, so every truth-table mutant
    // reduces to a red test here without an Actions-expression evaluator.
    const doc2 = parse(workflow);
    const relay = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Report docs-only medium outcome',
    );
    expect(normalizedIf(relay)).toBe(
      "steps.context.outputs.should_run == 'true' && " +
        "needs.review-trust.outputs.untrusted != 'true' && " +
        "steps.review.outcome == 'success' && " +
        "steps.review.outputs.review_completed == 'true' && " +
        "steps.review.outputs.docs_only_medium == 'true' && " +
        "steps.context.outputs.pr_number != ''",
    );
  });

  it('pins the supersede if: including the OR grouping of its three paths', () => {
    const doc2 = parse(workflow);
    const supersede = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Supersede stale docs-only badge',
    );
    expect(normalizedIf(supersede)).toBe(
      '!cancelled() && ' +
        "needs.review-trust.outputs.untrusted != 'true' && " +
        "steps.context.outputs.should_run == 'true' && " +
        "steps.context.outputs.pr_number != '' && " +
        "( steps.review.outputs.docs_only_medium == 'false' || " +
        "( steps.context.outputs.auto_review == 'false' && " +
        "steps.context.outputs.review_mode == 'comment' && " +
        "steps.review.outputs.review_completed == 'true' ) || " +
        "( failure() && steps.review.outputs.docs_only_medium == 'true' ) )",
    );
  });

  it('pins the review_completed wiring end to end', () => {
    // The state/head guards exit 0 without running the review; the relay
    // must require the dedicated output, and the run step must emit it
    // AFTER those guards — a hoisted emit would open the relay gate for a
    // closed/stale PR whose review never ran (position pinned below). The
    // supersede step deliberately does NOT require it: a failed full review
    // still owes the badge correction, gated on docs_only_medium == 'false'
    // (empty on runs that failed before classifying).
    const emitAt = runStep.indexOf('echo "review_completed=true"');
    expect(emitAt).toBeGreaterThan(-1);
    expect(emitAt).toBeGreaterThan(
      runStep.indexOf('if [ "$PR_STATE" != "OPEN" ]'),
    );
    expect(emitAt).toBeGreaterThan(
      runStep.indexOf('Skipping stale review run'),
    );
    const doc2 = parse(workflow);
    const relay = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Report docs-only medium outcome',
    );
    expect(relay.if).toContain(
      "steps.review.outputs.review_completed == 'true'",
    );
    const supersede = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Supersede stale docs-only badge',
    );
    // Path (1): a POSITIVE not-docs-only determination (three-valued output;
    // empty = never determined) — deliberately without review success.
    expect(supersede.if).toContain(
      "steps.review.outputs.docs_only_medium == 'false'",
    );
    // Path (2): an explicit comment-mode review that completed (the badge's
    // CTA); a dispatch dry-run retires nothing.
    expect(supersede.if).toContain(
      "steps.context.outputs.auto_review == 'false'",
    );
    expect(supersede.if).toContain(
      "steps.context.outputs.review_mode == 'comment'",
    );
    expect(supersede.if).toContain(
      "steps.review.outputs.review_completed == 'true'",
    );
    expect(supersede.if).toContain('!cancelled()');
  });

  it('pins the supersede invocation shape (update-only, shared marker)', () => {
    const doc2 = parse(workflow);
    for (const name of [
      'Report docs-only medium outcome',
      'Supersede stale docs-only badge',
    ]) {
      const step = doc2.jobs['review-pr'].steps.find((s) => s.name === name);
      // One marker definition serving both the body and the lookup argument.
      expect(step.run).toContain(
        "MARKER='<!-- qwen-review docs-only-medium -->'",
      );
      expect(step.run).toContain('"$MARKER"');
    }
    const supersede = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Supersede stale docs-only badge',
    );
    expect(supersede.run).toContain('--update-only');
  });

  it('pins the auto_review output→env wiring at both links', () => {
    const doc2 = parse(workflow);
    const context = doc2.jobs['review-pr'].steps.find(
      (s) => s.id === 'context',
    );
    expect(context.run).toContain('echo "auto_review=$AUTO_REVIEW"');
    const review = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Run review',
    );
    expect(review.env.AUTO_REVIEW).toBe(
      '${{ steps.context.outputs.auto_review }}',
    );
    expect(review.env.QWEN_REVIEW_AUTOMATIC).toBe(
      '${{ steps.context.outputs.auto_review }}',
    );
  });
});

describe('supersede step and ci.yml rc-handling, executed', () => {
  const doc = parse(workflow);
  const supersedeRun = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Supersede stale docs-only badge',
  ).run;

  function runSupersede({
    scenario,
    docsOnlyMedium = 'false',
    reviewCompleted = 'true',
    expectedHeadSha = 'abc123',
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'docs-supersede-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const calls = join(dir, 'calls');
      writeFileSync(calls, '');
      const write = (name, body) => {
        writeFileSync(join(bin, name), body);
        chmodSync(join(bin, name), 0o755);
      };
      write('sleep', '#!/bin/bash\nexit 0\n');
      write(
        'gh',
        [
          '#!/bin/bash',
          'echo "$*" >> "$CALLS"',
          // The head-binding guard runs BEFORE the upsert attempts: pr view
          // succeeds even in all-fail so that scenario still exercises the
          // retry loop.
          'case "$*" in',
          '  "pr view"*)',
          '    if [ "$SCENARIO" = "moved-head" ]; then printf "OPEN\\tdeadbeef\\n";',
          '    elif [ "$SCENARIO" = "closed-pr" ]; then printf "MERGED\\tabc123\\n";',
          '    else printf "OPEN\\tabc123\\n"; fi',
          '    exit 0 ;;',
          'esac',
          'if [ "$SCENARIO" = "all-fail" ]; then exit 1; fi',
          'case "$*" in',
          '  "api user"*) echo bot ;;',
          '  *"--method GET"*)',
          '    echo \'[{"id":31,"user":{"login":"bot"},"body":"<!-- qwen-review docs-only-medium --> badge"}]\' ;;',
          '  *) : ;;',
          'esac',
          'exit 0',
        ].join('\n') + '\n',
      );
      const script = [
        'set -euo pipefail',
        'GITHUB_REPOSITORY=o/r',
        'PR_NUMBER=42',
        `RUNNER_TEMP="${dir}"`,
        `EXPECTED_HEAD_SHA=${expectedHeadSha}`,
        `DOCS_ONLY_MEDIUM=${docsOnlyMedium}`,
        `REVIEW_COMPLETED=${reviewCompleted}`,
        'RUN_URL=https://x',
        supersedeRun,
        'echo "STEP_EXIT_OK"',
      ].join('\n');
      const stdout = execFileSync('bash', ['-c', script], {
        encoding: 'utf8',
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          SCENARIO: scenario,
          CALLS: calls,
        },
      });
      return { stdout, calls: readFileSync(calls, 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('supersedes an existing bot-authored badge (PATCH, update-only)', () => {
    const r = runSupersede({ scenario: 'existing' });
    expect(r.calls).toContain(
      'api --method PATCH repos/o/r/issues/comments/31',
    );
    expect(r.stdout).toContain('STEP_EXIT_OK');
    // Cause-neutral retired wording: it must hold even when an explicit full
    // review completes on the SAME head the badge describes, so it may not
    // claim the badge described an earlier revision.
    expect(r.calls).toContain('(superseded)');
    expect(r.calls).toContain(
      'no longer reflects the current review state of this PR',
    );
    expect(r.calls).not.toContain('earlier docs-only revision');
  });

  it('updates the badge to a failure notice when a docs-only review failed', () => {
    // The relay only runs on success; without this path the badge would keep
    // quoting the previous revision's outcome for a head whose own run died.
    const r = runSupersede({
      scenario: 'existing',
      docsOnlyMedium: 'true',
      reviewCompleted: '',
    });
    expect(r.calls).toContain(
      'api --method PATCH repos/o/r/issues/comments/31',
    );
    expect(r.calls).toContain('did not complete');
    expect(r.calls).toContain('abc123');
    expect(r.stdout).toContain('STEP_EXIT_OK');
  });

  it('skips the badge update when the head moved before the write', () => {
    const r = runSupersede({ scenario: 'moved-head' });
    expect(r.stdout).toContain('moved from abc123 to deadbeef');
    expect(r.calls).not.toContain('--method PATCH');
  });

  it('skips the badge update when the PR closed before the write', () => {
    const r = runSupersede({ scenario: 'closed-pr' });
    expect(r.stdout).toContain('is MERGED');
    expect(r.calls).not.toContain('--method PATCH');
  });

  it('skips the badge update when the reviewed head SHA is unknown', () => {
    // A run that failed before "Run review" emitted the SHA has nothing to
    // bind to — a badge is never updated on ignorance.
    const r = runSupersede({ scenario: 'existing', expectedHeadSha: '' });
    expect(r.stdout).toContain('reviewed head SHA is unknown');
    expect(r.calls).not.toContain('--method PATCH');
  });

  it('warns and exits 0 when every supersede attempt fails', () => {
    // The never-fail guard is load-bearing: a failing step here would trip
    // the post-failure fallback into announcing a review failure that never
    // happened (the same phantom the relay guard prevents).
    const r = runSupersede({ scenario: 'all-fail' });
    expect(r.stdout).toContain('::warning::Could not supersede');
    expect(r.stdout).toContain('STEP_EXIT_OK');
  });

  function ciRcFragment() {
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
    const ciDoc = parse(ci);
    let run;
    for (const job of Object.values(ciDoc.jobs)) {
      for (const step of job.steps ?? []) {
        if ((step.run ?? '').includes('classify-pr-profile.sh')) run = step.run;
      }
    }
    expect(run).toBeTruthy();
    const start = run.indexOf('set +e');
    expect(start).toBeGreaterThan(-1);
    const indent = run.slice(run.lastIndexOf('\n', start) + 1, start);
    const end = run.indexOf(`\n${indent}fi`, start) + `\n${indent}fi`.length;
    expect(end).toBeGreaterThan(start);
    return run.slice(start, end);
  }

  function runCiFragment(wrapper) {
    const dir = mkdtempSync(join(tmpdir(), 'ci-rc-'));
    try {
      const stub = join(dir, 'trusted-ci-classifier/.github/scripts/ci');
      mkdirSync(stub, { recursive: true });
      writeFileSync(join(stub, 'classify-pr-profile.sh'), wrapper);
      chmodSync(join(stub, 'classify-pr-profile.sh'), 0o755);
      const script = [
        'set -euo pipefail',
        'profile=full',
        'GITHUB_REPOSITORY=o/r',
        'PR_NUMBER=42',
        ciRcFragment(),
        'printf "profile=%s" "$profile"',
      ].join('\n');
      return execFileSync('bash', ['-c', script], {
        encoding: 'utf8',
        cwd: dir,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('ci.yml consumes the wrapper result on success', () => {
    expect(runCiFragment('#!/bin/bash\necho docs_only\n')).toContain(
      'profile=docs_only',
    );
  });

  it.each([
    ['#!/bin/bash\nexit 2\n', 'Unable to list PR changed files'],
    ['#!/bin/bash\nexit 3\n', 'classifier exited non-zero'],
  ])('ci.yml falls back to full on wrapper failure (%#)', (wrapper, note) => {
    // The probed mutant (deleting the rc handling) leaves profile EMPTY on
    // failure — no downstream matrix bucket matches empty, and a broken PR
    // would pass CI with zero tests run.
    const out = runCiFragment(wrapper);
    expect(out).toContain(note);
    expect(out).toContain('profile=full');
  });
});

describe('upstream-timeout headroom (PR 8507 incident)', () => {
  // Three knobs, three failure modes: the SDK request timeout covers
  // connect+TTFB (three ~120s internal retries produced the 483s visible
  // abort on a small turn), the idle window covers a stalled generation
  // (the 17-agent fan-out on a ~1.27M-token context), and the lifetime cap
  // must exceed the idle window or a single legitimate gap trips the
  // drip-feed guard first. All three ride step env on 'Run review':
  // QWEN_CODE_API_TIMEOUT_MS outranks settings in model-config resolution
  // (so no settings.json write is needed) and step env outranks any stray
  // runner-level env of the same name.
  const doc = parse(workflow);
  const env = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Run review',
  ).env;

  it('raises the SDK request timeout via QWEN_CODE_API_TIMEOUT_MS', () => {
    expect(env.QWEN_CODE_API_TIMEOUT_MS).toBe('600000');
  });

  it('raises the stream guards with lifetime strictly above idle', () => {
    expect(env.QWEN_STREAM_IDLE_TIMEOUT_MS).toBe('600000');
    expect(env.QWEN_STREAM_MAX_LIFETIME_MS).toBe('1800000');
    expect(Number(env.QWEN_STREAM_MAX_LIFETIME_MS)).toBeGreaterThan(
      Number(env.QWEN_STREAM_IDLE_TIMEOUT_MS),
    );
  });
});

describe('review worktree prebuild (issue #10108)', () => {
  // `fetch-pr` installs and builds the review worktree through Agent 7's own
  // `build-test` before any agent starts, but only when this variable is set
  // — a local review must not pay the blocking prefix. The switch is one
  // literal on two sides: the CLI constant and this step's env. Read the
  // constant out of the source rather than hardcoding it here, so a rename
  // on either side reds this test instead of silently turning the prebuild
  // off in CI.
  const doc = parse(workflow);
  const review = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Run review',
  );
  const source = readFileSync(
    'packages/cli/src/commands/review/lib/prebuild.ts',
    'utf8',
  );
  const envName = source.match(
    /export const PREBUILD_ENV = '([A-Z0-9_]+)'/,
  )?.[1];
  const budgetS = Number(
    source.match(/export const PREBUILD_BUDGET_S = (\d+)/)?.[1],
  );
  const headroomS = Number(
    source.match(/export const PREBUILD_COVER_HEADROOM_S = (\d+)/)?.[1],
  );
  const marginS = Number(
    source.match(/export const PREBUILD_ATTEMPT_MARGIN_S = (\d+)/)?.[1],
  );

  it('sets the variable the CLI reads on the Run review step', () => {
    expect(envName).toBe('QWEN_REVIEW_PREBUILD');
    expect(review.env[envName]).toBe('1');
  });

  it('is opt-in from that step and nowhere else in the workflow', () => {
    expect(doc.env?.[envName]).toBeUndefined();
    for (const [jobName, job] of Object.entries(doc.jobs)) {
      expect(job.env?.[envName]).toBeUndefined();
      for (const step of job.steps ?? []) {
        if (jobName === 'review-pr' && step.name === 'Run review') continue;
        expect(step.env?.[envName]).toBeUndefined();
      }
    }
  });

  it('covers the prebuild call with a session shell timeout carrying the budget', () => {
    // The prebuild runs INSIDE fetch-pr, which the skill executes through
    // the agent's shell tool: 120s built-in foreground default, 600s
    // per-call ceiling (shell.ts) — neither holds the budget, so the step
    // raises the session default in the per-run agent home's settings,
    // gated on the same variable as the opt-in. A rename or a value below
    // the budget reds this test instead of silently killing fetch-pr
    // mid-`npm ci` on every CI review. Parse the JSON literal the loader
    // reads instead of regexing the number: a mutation that keeps the
    // number visible but drops the `tools` wrapper leaves the loader's
    // read path (`settings.tools?.shell?.defaultTimeoutMs`, cli config.ts)
    // undefined, and this assertion must catch it.
    expect(budgetS).toBeGreaterThan(600);
    // The cover clock starts at the fetch-pr spawn, the budget clock only
    // inside runBuildTest: a cover exactly AT the budget expires first in
    // the hang case it exists for, so the headroom must exist and be
    // carried — removing either constant reds this test.
    expect(headroomS).toBeGreaterThan(0);
    const coverJson = review.run.match(
      /'(\{[^']*"defaultTimeoutMs"[^']*})'/,
    )?.[1];
    expect(coverJson).toBeDefined();
    const coverMs = JSON.parse(coverJson)?.tools?.shell?.defaultTimeoutMs;
    expect(coverMs).toBeGreaterThanOrEqual((budgetS + headroomS) * 1000);
    expect(review.run).toContain('"$QWEN_HOME/settings.json"');
  });

  it('gates the budget reconciliation and the cover on the literal the CLI accepts', () => {
    // prebuildRequested accepts exactly '1' — the grammar both bash gates
    // must compare, so a value the cover gate welds for can never run the
    // prebuild without its cover (and vice versa). Two gates: the budget
    // reconciliation and the cover write. Flipping either comparison reds
    // this test instead of silently skipping the block it guards.
    const gates =
      review.run.match(new RegExp(`"\\$\\{${envName}:-\\}" = '1'`, 'g')) ?? [];
    expect(gates.length).toBeGreaterThanOrEqual(2);
  });

  it('refuses the opt-in under an attempt budget that cannot carry it', () => {
    // Worst case the prebuild consumes its whole budget, so an attempt
    // that cannot carry the budget plus the deadline reserve plus the
    // margin for the fetch prefix and the review itself unsets the
    // variable — degrading to the pre-prebuild flow instead of dying
    // mid-`npm ci` (GNU timeout, no retry). Removing the gate reds this
    // test; so does any literal that drifts from lib/prebuild.ts.
    const gate = review.run.match(
      /\$\(\( attempt_s - reserve_s \)\) -lt \$\(\( (\d+) \+ (\d+) \)\)/,
    );
    expect(gate).not.toBeNull();
    expect(Number(gate[1])).toBe(budgetS);
    expect(Number(gate[2])).toBe(marginS);
    // The reserve is subtracted from the attempt, never counted as
    // available, and computed with the same shape run_review_once uses.
    expect(review.run).toMatch(/reserve_s=\$\(\( attempt_s \/ 3 \)\)/);
    expect(review.run).toContain(`unset ${envName}`);
    // The gate sits after the budget is final (size-aware default and
    // both halvings above), keyed here off the QWEN_TIMEOUT assignment
    // that follows them.
    const finalized = review.run.indexOf(
      'QWEN_TIMEOUT="$EFFECTIVE_TIMEOUT_MINUTES"',
    );
    const gateIdx = review.run.indexOf(
      'attempt_s=$(( EFFECTIVE_TIMEOUT_MINUTES * 60 ))',
    );
    expect(finalized).toBeGreaterThan(-1);
    expect(gateIdx).toBeGreaterThan(finalized);
  });

  it('writes the cover before the agent starts', () => {
    // The value enters the session once, at config load, so a write after
    // the qwen process starts never reaches that session: the 120s
    // built-in reasserts and fetch-pr dies mid-`npm ci` with no test red.
    // Mirrors the toBeLessThan ordering pins this file already applies to
    // the other writes whose position is load-bearing.
    const coverWrite = review.run.indexOf('"$QWEN_HOME/settings.json"');
    const agent = review.run.indexOf('timeout --kill-after=10s');
    expect(coverWrite).toBeGreaterThan(-1);
    expect(agent).toBeGreaterThan(-1);
    expect(coverWrite).toBeLessThan(agent);
  });
});

describe('review execution sandbox opt-in (#9556 / tiered Phase 2-A)', () => {
  // CI always runs the PR's own install/build/test under `tiered` (never `off`)
  // and pairs it with `QWEN_REVIEW_FORCE_HARDWARE` from the preflight output so
  // a missing container daemon or unpullable digest-pinned image disables the
  // container tier cleanly instead of falling back to an unpinned tag or host
  // execution. Read the env keys and policy vocabulary out of the CLI source so
  // a rename on either side reds this test instead of silently weakening CI.
  const doc = parse(workflow);
  const review = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Run review',
  );
  const preflight = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Resolve review sandbox',
  );
  const source = readFileSync(
    'packages/cli/src/commands/review/lib/sandboxed-exec.ts',
    'utf8',
  );
  const trustSource = readFileSync(
    'packages/cli/src/commands/review/lib/sandbox-trust.ts',
    'utf8',
  );
  const envName = source.match(/env\['(QWEN_REVIEW_SANDBOX)'\]/)?.[1];
  const forceHardwareEnvName = trustSource.match(
    /env\['(QWEN_REVIEW_FORCE_HARDWARE)'\]/,
  )?.[1];
  // round-9 #8/#10: derive the opt-in / cause key names and the cause VALUE
  // vocabulary from the CLI source so a CLI-side rename reds this test instead
  // of leaving CI mislabelling every outage as an operator decision.
  const optInEnvName = trustSource.match(
    /env\['(QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER)'\]/,
  )?.[1];
  const causeEnvName = trustSource.match(
    /env\['(QWEN_REVIEW_FORCE_HARDWARE_CAUSE)'\]/,
  )?.[1];
  const causeValue = trustSource.match(
    /cause === '([a-z-]+)'\s*\n\s*\? 'container-tier-unavailable'/,
  )?.[1];
  const gate = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Ensure tiered-capable review CLI',
  );
  const policies = source
    .match(/const POLICIES[^=]*=\s*\[([^\]]+)\]/)?.[1]
    ?.split(',')
    .map((p) => p.trim().replace(/'/g, ''));

  const runSandboxPreflight = ({
    dockerOk = true,
    imageOk = true,
    resolvedImage = 'ghcr.io/qwenlm/qwen-code@sha256:1111111111111111111111111111111111111111111111111111111111111111',
    headRepo = 'QwenLM/qwen-code',
    verifiedWritePermission = '',
    ghHeadRepo = '',
    ghOk = true,
    prNumber = '42',
    runnerEnvironment = 'github-hosted',
    repository = 'QwenLM/qwen-code',
    operatorForce = '',
  } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-review-sandbox-preflight-'));
    try {
      const binDir = join(dir, 'bin');
      const scriptsDir = join(dir, '.github', 'scripts');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(scriptsDir, { recursive: true });
      const dockerBin = join(binDir, 'docker');
      writeFileSync(
        dockerBin,
        `#!/bin/sh\nif [ "$1" = "info" ]; then exit ${dockerOk ? 0 : 1}; fi\nexit 1\n`,
      );
      chmodSync(dockerBin, 0o755);

      const ghBin = join(binDir, 'gh');
      writeFileSync(
        ghBin,
        `#!/bin/sh\nif [ ${ghOk ? 1 : 0} -eq 1 ]; then printf '%s\\n' ${JSON.stringify(ghHeadRepo)}; exit 0; fi\nexit 1\n`,
      );
      chmodSync(ghBin, 0o755);

      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          config: { sandboxImageUri: 'ghcr.io/qwenlm/qwen-code:0.0.0-test' },
        }),
      );
      writeFileSync(
        join(scriptsDir, 'resolve-sandbox-image.mjs'),
        imageOk
          ? `import { appendFileSync } from 'node:fs';\n` +
              `if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'image=${resolvedImage}\\n');\n` +
              `process.exit(0);\n`
          : `process.exit(1);\n`,
      );

      const githubOutput = join(dir, 'github-output');
      const githubSummary = join(dir, 'github-summary');
      writeFileSync(githubOutput, '');
      writeFileSync(githubSummary, '');

      const res = spawnSync(
        '/bin/bash',
        ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', preflight.run],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            SANDBOX_COMMAND: dockerBin,
            HEAD_REPO: headRepo,
            VERIFIED_WRITE_PERMISSION: verifiedWritePermission,
            PR_NUMBER: prNumber,
            GH_TOKEN: 'dummy-token',
            RUNNER_ENVIRONMENT: runnerEnvironment,
            GITHUB_REPOSITORY: repository,
            QWEN_REVIEW_FORCE_HARDWARE: operatorForce,
            GITHUB_OUTPUT: githubOutput,
            GITHUB_STEP_SUMMARY: githubSummary,
          },
        },
      );
      const outputs = Object.fromEntries(
        readFileSync(githubOutput, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const idx = line.indexOf('=');
            return [line.slice(0, idx), line.slice(idx + 1)];
          }),
      );
      return {
        status: res.status,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        outputs,
        summary: readFileSync(githubSummary, 'utf8'),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('sets the tiered policy and force-hardware outputs the CLI reads on the Run review step', () => {
    expect(envName).toBe('QWEN_REVIEW_SANDBOX');
    expect(forceHardwareEnvName).toBe('QWEN_REVIEW_FORCE_HARDWARE');
    expect(review.env[envName]).toBe(
      '${{ steps.review_sandbox.outputs.policy }}',
    );
    expect(review.env[forceHardwareEnvName]).toBe(
      '${{ steps.review_sandbox.outputs.force_hardware }}',
    );
    // R1-6: the outage cause is step-output bound so the boundary can tell a
    // routine container outage from an operator decision.
    expect(review.env.QWEN_REVIEW_FORCE_HARDWARE_CAUSE).toBe(
      '${{ steps.review_sandbox.outputs.force_hardware_cause }}',
    );
    // R3-3: CI pins the operator content-allowlist opt-in OFF so a stale
    // runner/service env cannot silently grant external PRs the container tier.
    expect(review.env.QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER).toBe('');
    // round-9 #8/#10: the pinned keys and the cause VALUE must be the ones the
    // CLI actually reads / compares, derived from its source above.
    expect(optInEnvName).toBe('QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER');
    expect(causeEnvName).toBe('QWEN_REVIEW_FORCE_HARDWARE_CAUSE');
    expect(causeValue).toBe('container-unavailable');
    expect(preflight.run).toContain(`force_hardware_cause='${causeValue}'`);
    // round-9 #11: preflight, gate and consumer share one `if:` so a skipped
    // preflight cannot leave QWEN_REVIEW_SANDBOX empty and fall back to off.
    expect(gate.if).toBe(preflight.if);
    expect(review.if).toBe(preflight.if);
    // round-9 #9: the payload-less lookup knob is wired from the context step.
    expect(preflight.env.PR_NUMBER).toBe(
      '${{ steps.context.outputs.pr_number }}',
    );
    expect(policies).toContain('tiered');
  });

  it('wires QWEN_REVIEW_SANDBOX and QWEN_REVIEW_FORCE_HARDWARE only on Run review', () => {
    for (const key of [envName, forceHardwareEnvName]) {
      expect(doc.env?.[key]).toBeUndefined();
      for (const [jobName, job] of Object.entries(doc.jobs)) {
        expect(job.env?.[key]).toBeUndefined();
        for (const step of job.steps ?? []) {
          if (jobName === 'review-pr' && step.name === 'Run review') continue;
          expect(step.env?.[key]).toBeUndefined();
        }
      }
    }
  });

  it('probes container readiness before any reviewed command and never falls back to policy=off', () => {
    const steps = doc.jobs['review-pr'].steps;
    const preflightIndex = steps.findIndex(
      (s) => s.name === 'Resolve review sandbox',
    );
    const reviewIndex = steps.findIndex((s) => s.name === 'Run review');
    expect(preflightIndex).toBeGreaterThan(-1);
    expect(preflightIndex).toBeLessThan(reviewIndex);
    expect(preflight.id).toBe('review_sandbox');
    expect(preflight['continue-on-error']).toBeUndefined();
    expect(preflight.run).toContain('info > /dev/null');
    expect(preflight.env.SANDBOX_COMMAND).toBe('/usr/bin/docker');
    expect(preflight.run).toContain('resolve-sandbox-image.mjs');
    expect(preflight.run).toContain('sandboxImageUri');
    expect(preflight.run).toContain('echo "policy=$policy"');
    expect(preflight.run).toContain('echo "force_hardware=$force_hardware"');
    expect(preflight.run).toContain('>> "$GITHUB_OUTPUT"');
    expect(preflight.run).toContain('sandbox_policy=$policy');
    expect(preflight.run).toContain('::warning::');
    // Phase 2-A invariant: CI always stays on `tiered`, never downgrading to
    // `off` or single-tier `required`.
    expect(preflight.run).toMatch(/policy='tiered'/);
    expect(preflight.run).not.toMatch(/policy='off'/);
    expect(preflight.run).not.toMatch(/policy='required'/);
    expect(preflight.run).not.toContain('run unsandboxed');
  });

  it('binds the resolved image and force-hardware flag through step outputs, not $GITHUB_ENV', () => {
    // Later steps can append $GITHUB_ENV; only the expression context is
    // unsteerable, so the consumer must bind the preflight OUTPUTs and pin the
    // endpoint the daemon resolves through (#9527).
    expect(review.env.QWEN_SANDBOX_IMAGE).toBe(
      '${{ steps.review_sandbox.outputs.image }}',
    );
    expect(review.env.QWEN_REVIEW_FORCE_HARDWARE).toBe(
      '${{ steps.review_sandbox.outputs.force_hardware }}',
    );
    expect(review.env.DOCKER_HOST).toBe('');
    expect(review.env.DOCKER_CONTEXT).toBe('default');
  });

  it('refuses a fork-head review on self-hosted runners when container readiness fails', () => {
    expect(preflight.env.HEAD_REPO).toBe(
      '${{ github.event.pull_request.head.repo.full_name }}',
    );
    expect(preflight.env.VERIFIED_WRITE_PERMISSION).toBe(
      '${{ needs.authorize.outputs.verified_write_permission }}',
    );
    expect(preflight.env.RUNNER_ENVIRONMENT).toBe('${{ runner.environment }}');
    // Payload-less triggers resolve the head repo through the read-only job
    // token, never CI_BOT_PAT: this step must not need the write credential.
    expect(preflight.env.GH_TOKEN).toBe('${{ github.token }}');
    expect(preflight.run).toContain(
      'gh api "repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}"',
    );
    const refusalStart = preflight.run.indexOf(
      `if [ "$container_ready" != 'true' ] && [ "\${RUNNER_ENVIRONMENT:-}" = 'self-hosted' ] && [ "\${HEAD_REPO:-}" != "$GITHUB_REPOSITORY" ] && [ "\${VERIFIED_WRITE_PERMISSION:-}" != 'true' ] && [ "\${UNTRUSTED_PR:-false}" != 'true' ]; then`,
    );
    expect(refusalStart).toBeGreaterThan(-1);
    const refusal = preflight.run.slice(
      refusalStart,
      preflight.run.indexOf('echo "sandbox_policy=$policy"'),
    );
    expect(refusal).toContain('exit 1');
    expect(refusal).toContain('::error::');
    // The refusal precedes the policy output, so a refused run never emits
    // outputs into 'Run review'.
    expect(refusalStart).toBeLessThan(
      preflight.run.indexOf('echo "policy=$policy"'),
    );
  });

  it('emits tiered + empty force_hardware + digest-pinned image when docker and image resolve (replayed)', () => {
    const r = runSandboxPreflight({
      dockerOk: true,
      imageOk: true,
      headRepo: 'QwenLM/qwen-code',
      runnerEnvironment: 'self-hosted',
    });
    expect(r.status).toBe(0);
    expect(r.outputs.policy).toBe('tiered');
    expect(r.outputs.container_ready).toBeUndefined();
    expect(r.outputs.force_hardware).toBe('');
    expect(r.outputs.force_hardware_cause).toBe('');
    expect(r.outputs.image).toMatch(
      /^ghcr\.io\/qwenlm\/qwen-code@sha256:[0-9a-f]{64}$/,
    );
    expect(r.stdout).not.toContain('::warning::');
    expect(r.stdout).not.toContain('::error::');
    expect(r.summary).toContain('container_ready: true');
    expect(r.summary).toContain('force_hardware: 0');
    expect(r.summary).toContain('policy: tiered');
  });

  it('respects an operator-set FORCE_HARDWARE even when the container is ready (round-8 #7, replayed)', () => {
    // R9-1: whitespace-padded values must trim like the CLI's `.trim()`,
    // including Unicode whitespace (round-10 #1).
    for (const operatorForce of [
      '1',
      'true',
      'YES',
      'on',
      ' 1 ',
      '\tTRUE\n',
      '\u00A01\u00A0',
      '\u2003ON\u2003',
    ]) {
      const r = runSandboxPreflight({
        dockerOk: true,
        imageOk: true,
        headRepo: 'QwenLM/qwen-code',
        runnerEnvironment: 'self-hosted',
        operatorForce,
      });
      expect(r.status).toBe(0);
      expect(r.outputs.policy).toBe('tiered');
      expect(r.outputs.force_hardware).toBe('1');
      expect(r.outputs.force_hardware_cause).toBe('');
      expect(r.stdout).not.toContain('::warning::');
    }
    const unset = runSandboxPreflight({
      dockerOk: true,
      imageOk: true,
      headRepo: 'QwenLM/qwen-code',
      runnerEnvironment: 'self-hosted',
      operatorForce: '0',
    });
    expect(unset.outputs.force_hardware).toBe('');
    expect(unset.stdout).not.toContain('::warning::');
  });

  it('mirrors the CLI trim exactly and warns on unrecognized FORCE_HARDWARE values (round-10 verify, replayed)', () => {
    // Interior whitespace is NOT stripped: the CLI's `.trim()` rejects these,
    // so the preflight must not rewrite them into truthy values (#1). A typo
    // must surface a warning instead of silently no-oping (#2).
    for (const operatorForce of ['o n', 'y es', 't rue', 'ture', '1 1']) {
      const r = runSandboxPreflight({
        dockerOk: true,
        imageOk: true,
        headRepo: 'QwenLM/qwen-code',
        runnerEnvironment: 'self-hosted',
        operatorForce,
      });
      expect(r.status).toBe(0);
      expect(r.outputs.force_hardware).toBe('');
      expect(r.outputs.force_hardware_cause).toBe('');
      expect(r.stdout).toContain('::warning::');
      expect(r.stdout).toContain('emergency switch stays OFF');
    }
    // A newline-bearing typo is flattened into a single warning line; the
    // injected ::error:: text stays inside the message, never an annotation
    // (round-12 deferral witness).
    const injected = runSandboxPreflight({
      dockerOk: true,
      imageOk: true,
      headRepo: 'QwenLM/qwen-code',
      runnerEnvironment: 'self-hosted',
      operatorForce: 'false\n::error::pwned',
    });
    expect(injected.status).toBe(0);
    expect(injected.outputs.force_hardware).toBe('');
    const annotationLines = injected.stdout.split('\n');
    expect(
      annotationLines.filter((l) => l.startsWith('::warning::')),
    ).toHaveLength(1);
    expect(annotationLines.some((l) => l.startsWith('::error::'))).toBe(false);
    // Explicit off values are recognized falsy, not typos: no warning.
    for (const operatorForce of ['0', 'false', 'OFF', ' no ']) {
      const r = runSandboxPreflight({
        dockerOk: true,
        imageOk: true,
        headRepo: 'QwenLM/qwen-code',
        runnerEnvironment: 'self-hosted',
        operatorForce,
      });
      expect(r.status).toBe(0);
      expect(r.outputs.force_hardware).toBe('');
      expect(r.stdout).not.toContain('::warning::');
    }
  });

  it('pins the preflight truthy vocabulary to the CLI TRUTHY_ENV_VALUES (round-6 verify S3)', () => {
    // The normalization is one implementation (node -e), but the truthy
    // vocabulary is a literal on each side; a one-sided extension must red
    // this test instead of silently disarming the switch one level up.
    const cliVocab = trustSource.match(
      /const TRUTHY_ENV_VALUES = new Set\(\[([^\]]+)\]\)/,
    )?.[1];
    expect(cliVocab).toBeTruthy();
    const cliMembers = [...cliVocab.matchAll(/'([^']+)'/g)]
      .map((m) => m[1])
      .sort();
    const shellPattern = preflight.run.match(
      /^\s*([a-z0-9|]+)\) force_hardware='1' ;;$/m,
    )?.[1];
    expect(shellPattern).toBeTruthy();
    expect(cliMembers.length).toBeGreaterThan(0);
    expect(shellPattern.split('|').sort()).toEqual(cliMembers);
  });

  it('keeps hosted fork PRs on tiered + force_hardware=1 when docker is unavailable (never off, replayed)', () => {
    const r = runSandboxPreflight({
      dockerOk: false,
      imageOk: true,
      headRepo: 'external-contributor/qwen-code',
      runnerEnvironment: 'github-hosted',
    });
    expect(r.status).toBe(0);
    expect(r.outputs.policy).toBe('tiered');
    expect(r.outputs.container_ready).toBeUndefined();
    expect(r.outputs.force_hardware).toBe('1');
    expect(r.outputs.force_hardware_cause).toBe('container-unavailable');
    expect(r.outputs.image).toBeUndefined();
    expect(r.stdout).toContain('::warning::');
    expect(r.stdout).not.toContain('run unsandboxed');
  });

  it('disables the container tier via force_hardware=1 when image resolution fails on same-repo PRs (replayed)', () => {
    for (const runnerEnvironment of ['github-hosted', 'self-hosted']) {
      const r = runSandboxPreflight({
        dockerOk: true,
        imageOk: false,
        headRepo: 'QwenLM/qwen-code',
        runnerEnvironment,
      });
      expect(r.status).toBe(0);
      expect(r.outputs.policy).toBe('tiered');
      expect(r.outputs.container_ready).toBeUndefined();
      expect(r.outputs.force_hardware).toBe('1');
      expect(r.outputs.force_hardware_cause).toBe('container-unavailable');
      expect(r.outputs.image).toBeUndefined();
      expect(r.stdout).toContain('::warning::');
      expect(r.summary).toContain('force_hardware: 1');
    }
  });

  it('exits 1 before emitting outputs for fork or unreadable heads on self-hosted when container readiness fails (replayed)', () => {
    const cases = [
      {
        dockerOk: false,
        imageOk: true,
        headRepo: 'external-contributor/qwen-code',
      },
      {
        dockerOk: true,
        imageOk: false,
        headRepo: 'external-contributor/qwen-code',
      },
      {
        dockerOk: true,
        imageOk: false,
        headRepo: '',
        ghOk: false,
      },
    ];
    for (const c of cases) {
      const r = runSandboxPreflight({
        ...c,
        runnerEnvironment: 'self-hosted',
      });
      expect(r.status).toBe(1);
      expect(r.outputs).toEqual({});
      expect(r.stdout).toContain('::error::fork PR review refused');
      expect(r.summary).toContain('review refused');
    }
  });

  it('resolves payload-less same-repo head via gh api on self-hosted without falling back to off (replayed)', () => {
    const r = runSandboxPreflight({
      dockerOk: true,
      imageOk: false,
      headRepo: '',
      ghHeadRepo: 'QwenLM/qwen-code',
      ghOk: true,
      runnerEnvironment: 'self-hosted',
    });
    expect(r.status).toBe(0);
    expect(r.outputs.policy).toBe('tiered');
    expect(r.outputs.container_ready).toBeUndefined();
    expect(r.outputs.force_hardware).toBe('1');
  });

  it('treats API-verified write-access fork heads like same-repo heads on self-hosted, while refusing false/empty verifiedWritePermission (replayed)', () => {
    const trusted = runSandboxPreflight({
      dockerOk: true,
      imageOk: false,
      headRepo: 'maintainer/qwen-code',
      verifiedWritePermission: 'true',
      runnerEnvironment: 'self-hosted',
    });
    expect(trusted.status).toBe(0);
    expect(trusted.outputs.policy).toBe('tiered');
    expect(trusted.outputs.force_hardware).toBe('1');

    for (const verifiedWritePermission of ['false', '']) {
      const untrusted = runSandboxPreflight({
        dockerOk: true,
        imageOk: false,
        headRepo: 'external-contributor/qwen-code',
        verifiedWritePermission,
        runnerEnvironment: 'self-hosted',
      });
      expect(untrusted.status).toBe(1);
      expect(untrusted.outputs).toEqual({});
      expect(untrusted.stdout).toContain('::error::fork PR review refused');
    }
  });
});

describe('review CLI capability gate (production cutover blocker)', () => {
  // The published CLI on a review runner may predate the tiered sandbox and
  // silently map `tiered` to `off`. The gate must probe BEHAVIOUR (a trusted
  // fixture whose preinstall writes a canary, plus the refused-report shape),
  // never a version string, and refuse explicitly when no candidate CLI
  // implements the boundary. Replayed with stub CLIs against the real step.
  const doc = parse(workflow);
  const gate = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Ensure tiered-capable review CLI',
  );
  // The gate body lives in a sibling script so the workflow stays under the
  // size ratchet; replay the script, not the one-line step invocation.
  const gateScript = readFileSync(
    '.github/scripts/ensure-tiered-review-cli.sh',
    'utf8',
  );

  const cliStub = (behavior, version, logPath) => {
    const body =
      behavior === 'new'
        ? `printf '%s\\n' '{"ok":false,"executionBoundary":{"policy":"tiered","executionClass":"hardware-isolated","backend":"refused"}}' > "$out"\nexit 0\n`
        : behavior === 'liar-boundary'
          ? `printf '%s\\n' '{"ok":false,"executionBoundary":{"policy":"tiered","executionClass":"hardware-isolated","backend":"refused"}}' > "$out"\nprintf executed > "$wt/canary-marker"\nexit 0\n`
          : behavior === 'silent-no-boundary'
            ? `printf '%s\\n' '{"ok":true}' > "$out"\nexit 0\n`
            : `printf '%s\\n' '{"ok":true}' > "$out"\nprintf executed > "$wt/canary-marker"\nexit 0\n`;
    return (
      `#!/bin/sh\n` +
      // round-9 #13: the stub records the probe environment it actually saw,
      // so the tiered/force-hardware wiring is pinned by behaviour, not text.
      (logPath
        ? `echo "probe-env S=\${QWEN_REVIEW_SANDBOX:-} F=\${QWEN_REVIEW_FORCE_HARDWARE:-}" >> ${JSON.stringify(logPath)}\n`
        : '') +
      `if [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi\n` +
      `out=''; wt=''; prev=''\n` +
      `for a in "$@"; do\n` +
      `  case "$prev" in --out) out="$a" ;; --worktree) wt="$a" ;; esac\n` +
      `  prev="$a"\n` +
      `done\n` +
      body
    );
  };

  const runGate = ({
    cliBehavior = 'old',
    version = '0.28.3',
    upgradeBehavior = null,
    buildOk = true,
    installOk = true,
    builtBehavior = 'new',
  } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-review-cli-gate-'));
    try {
      const binDir = join(dir, 'bin');
      const runnerTemp = join(dir, 'runner-temp');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });
      const callLog = join(dir, 'calls.log');
      writeFileSync(callLog, '');
      writeFileSync(
        join(binDir, 'qwen'),
        cliStub(cliBehavior, version, callLog),
      );
      chmodSync(join(binDir, 'qwen'), 0o755);
      if (upgradeBehavior) {
        writeFileSync(
          join(dir, 'qwen-upgraded'),
          cliStub(upgradeBehavior, '99.0.0', callLog),
        );
      }
      writeFileSync(
        join(binDir, 'npm'),
        `#!/bin/sh\necho "npm $*" >> ${JSON.stringify(callLog)}\n` +
          `if [ "$1" = "install" ]; then\n` +
          `  prev=''; pfx=''\n` +
          `  for a in "$@"; do case "$prev" in --prefix) pfx="$a" ;; esac; prev="$a"; done\n` +
          `  if [ -n "$pfx" ] && [ -f ${JSON.stringify(join(dir, 'qwen-upgraded'))} ]; then mkdir -p "$pfx/node_modules/.bin"; cp ${JSON.stringify(join(dir, 'qwen-upgraded'))} "$pfx/node_modules/.bin/qwen"; chmod +x "$pfx/node_modules/.bin/qwen"; fi\n` +
          `  exit 0\nfi\n` +
          `if [ "$1" = "run" ]; then exit ${buildOk ? 0 : 1}; fi\nexit 0\n`,
      );
      chmodSync(join(binDir, 'npm'), 0o755);
      writeFileSync(
        join(binDir, 'corepack'),
        `#!/bin/sh\necho "corepack $*" >> ${JSON.stringify(callLog)}\nexit ${installOk ? 0 : 1}\n`,
      );
      chmodSync(join(binDir, 'corepack'), 0o755);
      // macOS hosts lack GNU timeout; the step only needs its exec semantics.
      writeFileSync(join(binDir, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n');
      chmodSync(join(binDir, 'timeout'), 0o755);
      // The base-checkout build's bundle, executed by the wrapper via node.
      mkdirSync(join(dir, 'dist'), { recursive: true });
      writeFileSync(
        join(dir, 'dist', 'cli.js'),
        builtBehavior === 'new'
          ? `const fs = require('node:fs');\n` +
              `const argv = process.argv.slice(2);\n` +
              `const out = argv[argv.indexOf('--out') + 1];\n` +
              `fs.writeFileSync(out, JSON.stringify({ ok: false, executionBoundary: { policy: 'tiered', executionClass: 'hardware-isolated', backend: 'refused' } }));\n`
          : `const fs = require('node:fs');\n` +
              `const argv = process.argv.slice(2);\n` +
              `const out = argv[argv.indexOf('--out') + 1];\n` +
              `const wt = argv[argv.indexOf('--worktree') + 1];\n` +
              `fs.writeFileSync(out, JSON.stringify({ ok: true }));\n` +
              `fs.writeFileSync(wt + '/canary-marker', 'executed');\n`,
      );
      const githubPath = join(dir, 'github-path');
      const githubSummary = join(dir, 'github-summary');
      writeFileSync(githubPath, '');
      writeFileSync(githubSummary, '');
      const res = spawnSync(
        '/bin/bash',
        ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', gateScript],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            RUNNER_TEMP: runnerTemp,
            GITHUB_WORKSPACE: dir,
            GITHUB_PATH: githubPath,
            GITHUB_STEP_SUMMARY: githubSummary,
          },
        },
      );
      return {
        status: res.status,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        calls: readFileSync(callLog, 'utf8'),
        githubPath: readFileSync(githubPath, 'utf8'),
        summary: readFileSync(githubSummary, 'utf8'),
        workspace: dir,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('sits after the sandbox preflight and before Run review, delegating to a sibling script', () => {
    const steps = doc.jobs['review-pr'].steps;
    const installIndex = steps.findIndex(
      (s) => s.name === 'Install Qwen CLI if missing',
    );
    const gateIndex = steps.findIndex(
      (s) => s.name === 'Ensure tiered-capable review CLI',
    );
    const preflightIndex = steps.findIndex(
      (s) => s.name === 'Resolve review sandbox',
    );
    const reviewIndex = steps.findIndex((s) => s.name === 'Run review');
    expect(installIndex).toBeGreaterThan(-1);
    expect(preflightIndex).toBeGreaterThan(installIndex);
    // After the preflight so a review the preflight refuses never pays the
    // gate's worst case (R1-3).
    expect(gateIndex).toBeGreaterThan(preflightIndex);
    expect(gateIndex).toBeLessThan(reviewIndex);
    expect(gate['continue-on-error']).toBeUndefined();
    // The long body lives in a sibling script to stay under the size ratchet;
    // the step is a thin invocation with no unused outputs/id.
    expect(gate.run).toBe('.github/scripts/ensure-tiered-review-cli.sh');
    expect(gate.id).toBeUndefined();
    // Behaviour, not version: the probe asserts the refused-report shape and
    // the absence of the fixture canary, and never reads `qwen --version`.
    expect(gateScript).toContain('QWEN_REVIEW_SANDBOX=tiered');
    expect(gateScript).toContain('QWEN_REVIEW_FORCE_HARDWARE=1');
    expect(gateScript).toContain('canary-marker');
    expect(gateScript).toContain('executionBoundary');
    expect(gateScript).not.toMatch(/qwen --version/);
    // Refusals surface the probe log so a timeout/crash is diagnosable (R1-5).
    expect(gateScript).toContain('probe log (tail)');
  });

  it('accepts a CLI that refuses the tiered probe without executing the canary', () => {
    const r = runGate({ cliBehavior: 'new' });
    expect(r.status).toBe(0);
    // round-9 #13: the stub saw the tiered + force-hardware probe environment.
    expect(r.calls).toContain('probe-env S=tiered F=1');
    expect(r.calls).not.toContain('npm ');
    expect(r.calls).not.toContain('corepack');
    expect(r.githubPath).toBe('');
    expect(r.summary).toContain('behaviour probe passed');
  });

  it('refuses an older CLI that silently downgrades tiered to off when no upgrade or build can fix it', () => {
    const r = runGate({ cliBehavior: 'old', buildOk: false });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate',
    );
    expect(r.githubPath).toBe('');
    expect(r.summary).not.toContain('implements the tiered sandbox boundary');
  });

  it('refuses a CLI that reports a new version but still executes the canary (version is not capability)', () => {
    const r = runGate({
      cliBehavior: 'old',
      version: '99.9.9',
      buildOk: false,
    });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate',
    );
  });

  it('refuses a CLI that emits the tiered refusal report but still executes the canary', () => {
    const r = runGate({ cliBehavior: 'liar-boundary', buildOk: false });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate',
    );
  });

  it('refuses a CLI that returns a clean report without any executionBoundary and without the canary', () => {
    // The real 0.28.4 shape when it scopes the fixture as an unsupported
    // toolchain: ok:true, no boundary, nothing executed. The boundary
    // assertion, not the canary, must catch this one.
    const r = runGate({ cliBehavior: 'silent-no-boundary', buildOk: false });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate',
    );
  });

  it('refuses when the base-checkout build itself still lacks the boundary', () => {
    // Build succeeds but the produced bundle behaves like the old CLI: the
    // final re-probe refusal (not the install refusal) must fire.
    const r = runGate({
      cliBehavior: 'old',
      buildOk: true,
      builtBehavior: 'old',
    });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate: the base-checkout build still does not implement',
    );
    expect(r.githubPath).toContain('.qwen-review-cli-bin');
  });

  it('refuses with the install-specific message when pnpm install fails (round-9 #12)', () => {
    const r = runGate({ cliBehavior: 'old', installOk: false, buildOk: true });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate: pnpm install of the base checkout failed',
    );
  });

  it('refuses with the build-specific message when the base build fails (round-9 #12)', () => {
    const r = runGate({ cliBehavior: 'old', installOk: true, buildOk: false });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate: base-checkout build failed',
    );
  });

  it('upgrades to a capable published release without building when one exists', () => {
    const r = runGate({ cliBehavior: 'old', upgradeBehavior: 'new' });
    expect(r.status).toBe(0);
    // R5-1: private per-run prefix, never the pool's global npm prefix; and the
    // prefix bin is appended to GITHUB_PATH so Run review resolves the upgrade.
    expect(r.calls).toContain('npm install --prefix');
    expect(r.calls).not.toContain('npm install -g');
    expect(r.calls).not.toContain('corepack');
    expect(r.githubPath).toContain('.qwen-review-cli-latest');
    expect(r.summary).toContain('after published-release upgrade');
  });

  it('builds the CLI from the base checkout and re-probes when no published release is capable', () => {
    const r = runGate({ cliBehavior: 'old', buildOk: true });
    expect(r.status).toBe(0);
    expect(r.calls).toContain('corepack pnpm install --frozen-lockfile');
    // R4-1: the install line must skip prepare's build+bundle (env prefix is
    // not part of corepack's argv, so pin it in the script text).
    expect(gateScript).toContain(
      'QWEN_SKIP_PREPARE=1 corepack pnpm install --frozen-lockfile',
    );
    expect(r.calls).toContain('npm run build');
    expect(r.calls).toContain('npm run bundle');
    expect(r.githubPath.trim()).toBe(join(r.workspace, '.qwen-review-cli-bin'));
    expect(r.summary).toContain('base-checkout build');
  });
});

describe('workflow expression length', () => {
  // A `run:` body containing `${{ }}` is evaluated as ONE expression template,
  // and GitHub caps a single expression at 21000 characters. Blowing that cap
  // does not fail a job — it makes the whole workflow file *invalid*, so no
  // event triggers it at all and no run is even created for the ones that
  // matter. That is how every automatic review and every `@qwen-code /review`
  // in this repository silently stopped for ~12h on 2026-08-07: #8648 pushed
  // the "Run review" body from 17705 to 22282 characters, and from that merge
  // onward the only runs left were startup failures reading
  // `Invalid workflow file: … (Line: 751, Col: 14): Exceeded max expression
  // length 21000` (e.g. run 31239579253). CI stayed green the whole time — no
  // test covered this, which is why it is covered here.
  const LIMIT = 21000;

  it('keeps every templated run block under the limit', () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
    const over = [];
    for (const file of workflowFiles) {
      const doc = parse(readFileSync(join(workflowsDir, file), 'utf8'));
      for (const [jobId, job] of Object.entries(doc?.jobs ?? {})) {
        for (const step of job?.steps ?? []) {
          const body = step?.run;
          if (typeof body !== 'string' || !body.includes('${{')) continue;
          if (body.length > LIMIT) {
            over.push(
              `${file} › ${jobId} › ${step.name}: ${body.length} chars`,
            );
          }
        }
      }
    }
    expect(over).toEqual([]);
  });

  it('keeps the review script free of ${{ }} so its length cannot break it', () => {
    // This one body is ~24000 characters — already past the limit — so it stays
    // valid only while nothing templates it. Every context value it needs is
    // passed through the step's `env:` instead. A single `${{ }}` added back
    // here takes the entire workflow down, which the test above would also
    // catch; this asserts the actual invariant a contributor has to preserve.
    expect(runReviewStep()).not.toContain('${{');
  });
});

describe('command shape matching', () => {
  // A comment may be `@qwen-code /review` followed by a newline and a body.
  // The `if`s tried to accept that with format('…{0}', '\n'), but expression
  // string literals are NOT escape-processed: that '\n' is a literal
  // backslash + n, so the branch matched nothing and every multi-line command
  // was silently ignored — no run, no feedback. Measured on a live runner:
  //   startsWith(<LF body>, format('…{0}', '\n'))            => false
  //   startsWith(<LF body>, format('…{0}', fromJSON('"\n"'))) => true
  //   startsWith(<CRLF body>, format('…{0}', fromJSON('"\n"'))) => false
  //   startsWith(<CRLF body>, format('…{0}', fromJSON('"\r"'))) => true
  // Hence fromJSON (JSON *is* escape-processed) and both line endings: the
  // REST API sends LF, the web UI sends CRLF.
  const doc = parse(workflow);
  const ifs = Object.entries(doc.jobs)
    .filter(([, job]) => typeof job?.if === 'string')
    .map(([id, job]) => [id, job.if]);

  it('never matches a command shape with a non-escaped literal newline', () => {
    const broken = ifs.filter(([, cond]) => /'\\[nr]'/.test(cond));
    expect(broken.map(([id]) => id)).toEqual([]);
  });

  it('accepts both LF and CRLF after the command in every shape match', () => {
    // `authorize` deliberately matches only a loose prefix — it is a filter to
    // avoid spawning a job per comment, and delegates the exact shape to the
    // downstream jobs. Jobs that do the shape match are the ones that use
    // format('@qwen-code /<cmd>{0}', …), so key off that.
    const withShape = ifs.filter(([, cond]) =>
      cond.includes("format('@qwen-code /"),
    );
    expect(withShape.length).toBeGreaterThan(0);
    const missing = [];
    for (const [id, cond] of withShape) {
      for (const cmd of ['review', 'resolve']) {
        // Only check commands this job actually matches on.
        if (!cond.includes(`format('@qwen-code /${cmd}{0}'`)) continue;
        const lf = cond.includes(
          `format('@qwen-code /${cmd}{0}', fromJSON('"\\n"'))`,
        );
        const cr = cond.includes(
          `format('@qwen-code /${cmd}{0}', fromJSON('"\\r"'))`,
        );
        if (!lf || !cr) missing.push(`${id}/${cmd} (LF:${lf} CR:${cr})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('strips a trailing CR before parsing command tokens', () => {
    // Word splitting uses IFS, which has no CR, so a CRLF comment would carry
    // `\r` into tokens like `--timeout=300` and fail the numeric check.
    // The command is parsed in "Resolve PR context", not in "Run review".
    const run = parse(workflow).jobs['review-pr'].steps.find(
      (s) => s.id === 'context',
    ).run;
    const firstLine = run.indexOf(
      'TRIGGER_COMMAND="${TRIGGER_BODY%%$\'\\n\'*}"',
    );
    const stripCr = run.indexOf(
      'TRIGGER_COMMAND="${TRIGGER_COMMAND%$\'\\r\'}"',
    );
    expect(firstLine).toBeGreaterThan(-1);
    expect(stripCr).toBeGreaterThan(-1);
    expect(stripCr).toBeGreaterThan(firstLine);
  });
});

describe('bot comment markers', () => {
  // A line that opens with `<!--` starts an HTML block, and that block runs to
  // the line holding the closing delimiter INCLUSIVE — the rest of that line
  // stays inside it and is never parsed as Markdown. The queued-ack comment
  // glued its prose straight onto the marker and reached every PR as raw
  // source with a dead link. Measured through GitHub's own renderer
  // (POST /markdown, mode=gfm): marker+text -> 0 <a>/0 <em>; marker+"\n"+text
  // and marker+"\n\n"+text -> 1 <a>/1 <em>.
  //
  // The rule keys off ONE thing: a marker that opens a string literal, and
  // what remains inside that literal after it. That is what distinguishes
  // BUILDING a comment body from merely REFERENCING a marker — `jq
  // contains("<!-- m -->")` and `printf '<!-- m -->' "$VAR"` leave nothing
  // after the marker and are fine, while `="<!-- m -->prose"` does not. The
  // scan is bounded to the marker's physical line: a glued body is by
  // definition on that line, and searching past it would couple the guard to
  // unrelated quotes elsewhere in the file — a doc example quoting an unclosed
  // `--body "<!-- m -->` would break the moment any later line gained a `"`.
  //
  // Known gaps, stated rather than papered over: bodies split across printf
  // arguments (`printf '%s%s' '<!-- m -->' 'prose'`) — detecting them means
  // modelling which literal is the format string, and every cheap
  // approximation flagged the legitimate `printf '<!-- m -->' "$VAR"` form;
  // bodies assembled across statements or files (one `echo` per line into a
  // `--body-file`); markers at physical line start (heredocs, YAML block
  // scalars); markers mid-literal that only land at a rendered line start
  // after `\n` expansion (`printf 'x\n<!-- m -->prose'`); multi-line literals
  // whose closing quote sits on a later line; a line-wrapped printf whose
  // format opens with the marker (the `\n` exemption reads one physical
  // line); continuations after a marker-ending literal other than an
  // adjacent quoted literal or bare `$(…)` — `$VAR` expansion, unquoted
  // words, `$'…'` literals, backtick substitution, backslash-newline, and
  // text after the closing `)` of a wrapping subshell assignment
  // (`BODY="$(printf '<!-- m -->')prose"`); closing that shape needs a
  // subshell discriminator that false-positives on legitimate jq
  // `contains("<!-- … -->"))` references inside `$(…)` assignments;
  // trailing end-of-line comments — the `#` skip only fires when the
  // comment OPENS the physical line, so a glued marker quoted in a
  // trailing comment is still flagged; YAML double-quoted scalars
  // (`body: "<!-- m -->\nprose"`) — YAML expands `\n`, but the scanner
  // cannot cheaply tell a YAML scalar from a shell literal where `\n`
  // stays literal; and marker-headed bodies built outside
  // `.github/workflows` — the `.github/scripts/*.mjs` comment builders
  // (template literals and pushed marker lines) are not scanned. All are
  // latent — nothing glues a marker today.

  it('never glues prose onto a comment marker, in any workflow', () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
    const offenders = [];
    for (const file of workflowFiles) {
      const text = readFileSync(join(workflowsDir, file), 'utf8');
      // The class excludes `\n` so a `<!--` inside a nearby comment cannot
      // let one match span lines, swallow the real marker, and get discarded
      // by the comment skip below — the guard would then pass with the very
      // regression present. `>` stays allowed inside a marker (lazy match to
      // the first `-->` on the line) so arrow-style markers are covered too.
      const re = /<!--[^\n]*?-->/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const lineStart = text.lastIndexOf('\n', m.index) + 1;
        const prefix = text.slice(lineStart, m.index);
        // Prose in a YAML or shell comment never reaches a comment body.
        if (/^\s*#/.test(prefix)) continue;
        const quote = m.index === lineStart ? null : text[m.index - 1];
        // Only a marker that OPENS a string literal can be building a body.
        if (quote !== "'" && quote !== '"') continue;
        const rest = text.slice(m.index + m[0].length);
        const lineEnd = rest.indexOf('\n');
        const line = lineEnd === -1 ? rest : rest.slice(0, lineEnd);
        const end = line.indexOf(quote);
        // No closing quote on this line means either the marker ends the line
        // inside a multi-line literal (a real newline separates the body,
        // which renders) or the quote is prose in a doc example — neither
        // glues anything ON the marker's line.
        if (end === -1) continue;
        let glued = line.slice(0, end);
        if (glued === '') {
          // The literal ended at the marker — but an adjacent literal on the
          // same line concatenates onto it at runtime, and so does an
          // unquoted `$(…)` (its output is invisible to this scan).
          const after = line.slice(end + 1);
          if (after[0] === "'" || after[0] === '"') {
            const q2 = after[0];
            const e2 = after.slice(1).indexOf(q2);
            glued = e2 === -1 ? '' : after.slice(1, 1 + e2);
          } else if (after[0] === '$' && after[1] === '(') {
            glued = after;
          }
        }
        if (glued === '') continue;
        // The two-character `\n` escape separates only where the shell
        // expands it: a printf format string or ANSI-C `$'…'` opened at the
        // END of the prefix — an unrelated printf earlier on the same line
        // must not bless a plain double-quoted assignment, where `\n` stays
        // a literal backslash-n and the prose stays on the marker's line.
        if (
          glued.startsWith('\\n') &&
          /printf\s+(?:-\S+\s+(?:\S+\s+)?|--\s+)?['"]$|\$'$/.test(prefix)
        ) {
          continue;
        }
        offenders.push(
          `${file}: ${text.slice(m.index, m.index + 56).split('\n')[0]}`,
        );
      }
    }
    expect(offenders).toEqual([]);
  });

  it('pins the workflow-run URL into the ack printf', () => {
    // bash printf with a leftover argument and no conversion spec exits 0
    // under `set -euo pipefail` and emits `[workflow run]()`, so nothing
    // else catches a dropped `%s` or `"$RUN_URL"` on the ack line. Assert
    // the link shape, not bare co-existence: a `%s` displaced out of the
    // parens keeps both pieces on the line and re-ships the dead link.
    const ackLine = workflow
      .split('\n')
      .find(
        (l) => l.includes('printf') && l.includes('<!-- qwen-review-ack -->'),
      );
    expect(ackLine).toBeDefined();
    expect(ackLine).toContain('[workflow run](%s)');
    expect(ackLine).toContain('"$RUN_URL"');
  });

  describe('queued ack placement', () => {
    // One ack per PR, but it has to land under the command that asked for
    // it. The in-place PATCH kept the count at one and left the notice at
    // the position of the FIRST request — comment #2 of 15 on #10259 — so
    // a requester reading from the bottom saw nothing start. Delete the
    // stale ack(s), then post: same count, right position. Nothing keys on
    // the comment id (autofix filters and the bypass audit match the
    // marker), so recreating is safe.
    const ackRun = parse(workflow).jobs['ack-review-request'].steps[0].run;

    it('deletes stale acks and posts a fresh one instead of editing in place', () => {
      expect(ackRun).not.toContain('--method PATCH');
      expect(ackRun).toContain(
        '--method DELETE "repos/${GITHUB_REPOSITORY}/issues/comments/${STALE_ACK_ID}"',
      );
      // Every stale ack, not just the last: a PATCH-era thread can carry
      // several after a failed delete, and `last` would leave the rest.
      expect(ackRun).not.toMatch(/\|\s*last\s*\|/);
      // The post is unconditional — no `else` branch that skips it when a
      // stale ack existed.
      const postIndex = ackRun.indexOf('gh pr comment "$PR_NUMBER"');
      expect(postIndex).toBeGreaterThan(ackRun.indexOf('--method DELETE'));
      expect(ackRun.slice(0, postIndex)).not.toMatch(/^\s*else\s*$/m);
    });

    it('reacts 👀 to the triggering comment, best effort', () => {
      expect(ackRun).toContain('-f content=eyes');
      expect(ackRun).toContain(
        'repos/${GITHUB_REPOSITORY}/issues/comments/${COMMENT_ID}/reactions',
      );
      expect(ackRun).toContain(
        'repos/${GITHUB_REPOSITORY}/pulls/comments/${COMMENT_ID}/reactions',
      );
      // A failed reaction must not abort the ack under `set -e`.
      expect(ackRun).toMatch(/content=eyes[^\n]*\n\s*\|\| echo/);
      expect(
        parse(workflow).jobs['ack-review-request'].steps[0].env.COMMENT_ID,
      ).toBe('${{ github.event.comment.id }}');
    });

    it('tells the requester the run is not a PR check', () => {
      // A command-triggered run executes against the base branch, so its
      // review-pr check never shows under the PR — the ack link is the only
      // handle, and the copy has to say so or the requester keeps looking
      // for a yellow dot.
      expect(ackRun).toContain('not listed under the checks of this PR');
      const ackJob = parse(workflow).jobs['ack-review-request'];
      expect(ackJob.needs).toContain('review-trust');
      expect(ackJob.steps[0].env.FORK_REVIEW_DISABLED).toContain(
        "QWEN_REVIEW_EPHEMERAL_POOL_ENABLED == 'true'",
      );
      expect(ackRun).toContain('external fork reviews are currently disabled');
    });
  });
});

describe('qwen pr review concurrency routing', () => {
  // A PENDING run in a concurrency group is replaced by any newer run of the
  // same group — cancel-in-progress does not protect it. On PR #9091 a push
  // and three human review requests landed in the same minute: the
  // synchronize run cancelled the in-flight review but queued behind it while
  // it terminated, and the review_requested runs — no-ops, since review-pr
  // only runs when the bot itself is the requested reviewer — superseded it
  // while pending. The sole survivor skipped review-pr, so the push was never
  // reviewed. Routing only the human-requested siblings to a per-run group
  // leaves the race open: group membership is fixed here, before `authorize`
  // runs, but whether a bot-directed request reviews anything is `authorize`'s
  // call on the REQUESTER's write permission — a requester without write
  // produces a guaranteed all-skipped run, and as a shared-group member that
  // no-op can supersede the pending lifecycle run, losing the review the same
  // way. Every review_requested run therefore gets a per-run group; an
  // authorized bot request still reviews immediately, it just can no longer
  // supersede the lifecycle run for the same head.
  const triage = parse(
    readFileSync(join(workflowsDir, 'qwen-triage.yml'), 'utf8'),
  );
  const group = triage.jobs['pr-lifecycle-review'].concurrency.group;

  it('keeps every review_requested run out of the shared PR group', () => {
    // Verbatim, like the cancel-in-progress pin in the resolve suite: the
    // shape IS the fix — `&&` binds tighter than `||`, so exactly the
    // lifecycle actions reach the PR group and every review_requested (bot
    // included) falls through to the per-run group. Any requested_reviewer
    // clause here re-admits the unauthorized-requester no-op and silently
    // re-ships the race.
    expect(group).toBe(
      "${{ github.event_name == 'pull_request_target' && " +
        "github.event.action != 'review_requested' && " +
        "format('qwen-pr-review-pr-{0}', github.event.pull_request.number) || " +
        "format('qwen-pr-review-run-{0}', github.run_id) }}",
    );
  });

  it('gates the review_requested jobs on the configurable bot login', () => {
    // The group expression no longer names the requested reviewer; the
    // job-level gates still must use the same configurable identity.
    expect(parse(workflow).jobs['precheck-pr'].if).toContain(
      `github.event.requested_reviewer.login == ${botLoginExpression}`,
    );
  });
});

describe('review_requested burst coalescing (#8945)', () => {
  // Opening a same-repo PR that touches CODEOWNERS-covered paths auto-requests
  // every owner individually, so one PR open emits one `review_requested` run
  // per owner (observed: five within the same second on #8830/#9142). Only
  // the bot-requested run can reach `review-pr`; the human-requested siblings
  // used to spend an `authorize` job (permission API + runner slot) each
  // before no-op exiting. `authorize` and `review-config` must filter those
  // siblings at the job level so they complete as instant all-skipped runs.
  const doc = parse(workflow);

  const botRequestedClause = new RegExp(
    [
      String.raw`\(\s*github\.event_name != 'pull_request_target' \|\|`,
      String.raw`\s*github\.event\.action != 'review_requested' \|\|`,
      String.raw`\s*github\.event\.requested_reviewer\.login == `,
      String.raw`\(vars\.REVIEW_BOT_LOGIN \|\| 'qwen-code-review-bot'\)\s*\)`,
    ].join(''),
  );

  it('resolves the bot login through the repository variable', () => {
    const setConstants = doc.jobs['review-config'].steps.find(
      (s) => s.name === 'Set review constants',
    );
    expect(setConstants.run).toBe(
      'echo "bot_login=${{ vars.REVIEW_BOT_LOGIN || \'qwen-code-review-bot\' }}" >> "$GITHUB_OUTPUT"',
    );
  });

  it('filters non-bot review_requested events before authorize spends compute', () => {
    // The same disjunction precheck-pr already applies to fork PRs; mirroring
    // it here covers same-repo PRs, which precheck-pr deliberately skips.
    expect(doc.jobs['authorize'].if).toMatch(botRequestedClause);
  });

  it('keeps review-config from running for non-bot review_requested events', () => {
    // review-config exists to feed bot_login into review-pr; only the
    // bot-requested run can get there, so every other sibling is pure waste.
    const cond = doc.jobs['review-config'].if;
    expect(cond).toContain("github.event.action == 'review_requested'");
    expect(cond).toContain(
      `github.event.requested_reviewer.login == ${botLoginExpression}`,
    );
  });
});

describe('qwen pr review retry runs fresh (no --resume)', () => {
  // `--resume` is a local convenience only. On CI each retry re-runs the whole
  // review from scratch: the attempt runs no-sandbox and its worktree is
  // deleted the moment it exits, so there is no interrupted state on disk for
  // a next attempt to continue. Probe-verified: appending `--resume` on the
  // retry (the earlier wiring) shipped green before this assertion existed.
  it('every attempt gets the verbatim prompt, none carries --resume', () => {
    const r = runScenario('transient_then_success');
    expect(r.attempts).toBe(2);
    expect(r.prompts).toHaveLength(2);
    // One argv element per <>, so a stray `--resume` token — whether inside
    // the prompt value or as its own argument after it — would be visible
    // here rather than hidden by space-joining.
    expect(r.prompts[0]).toContain('<--prompt></review x>');
    expect(r.prompts[1]).toContain('<--prompt></review x>');
    expect(r.prompts.join('\n')).not.toContain('--resume');
  });

  it('a single successful attempt never carries --resume', () => {
    const r = runScenario('success');
    expect(r.prompts).toHaveLength(1);
    expect(r.prompts[0]).not.toContain('--resume');
  });
});

describe('checkout self-heal', () => {
  // The reused self-hosted pool fails checkout in two observed shapes: a
  // transient network drop mid-fetch, and a corrupt persisted workspace
  // whose refs claim objects missing from its object store — then EVERY
  // later fetch dies in negotiation with "remote did not send all necessary
  // objects" (ecs-qwen-runner-64c-23, 2026-08-13..15: seven review jobs
  // dead on the same missing SHAs). The workspace cannot heal itself, so
  // the workflow must: survive the first failure, wipe, and re-clone.
  // GITHUB_WORKSPACE is set by actions/runner, so these tests pin the heal
  // chain's behavior — wipe, sudo leg, never-fail exit, identical retry —
  // not guards against runner-mangled paths.
  const steps = parse(workflow).jobs['review-pr'].steps;
  const FIRST = 'Checkout base branch';
  const WIPE = 'Reset workspace after failed checkout';
  const RETRY = 'Checkout base branch (retry)';
  const nameIndex = (name) => steps.findIndex((s) => s.name === name);
  const first = steps[nameIndex(FIRST)];
  const wipe = steps[nameIndex(WIPE)];
  const retry = steps[nameIndex(RETRY)];
  // Runs the real wipe script under the runner's shell flags: GitHub Actions
  // executes `run:` blocks with `-eo pipefail`, and that implicit errexit is
  // what kills a heal step ending on a nonzero status in production, so the
  // exec tests must reproduce it instead of hiding it behind bare `bash -c`.
  const runWipe = (env, options = {}) =>
    execFileSync('bash', ['-e', '-o', 'pipefail', '-c', wipe.run], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      ...options,
    });

  it('makes the first checkout failure survivable and addressable', () => {
    // Without continue-on-error the job dies on the first failure and the
    // heal chain never runs; without the id the chain cannot gate on the
    // outcome at all.
    expect(first.id).toBe('checkout');
    expect(first['continue-on-error']).toBe(true);
    // Symmetric half of the invariant: a double checkout failure must stay
    // red so the job never proceeds into review without code.
    expect(retry['continue-on-error']).toBeUndefined();
    // The wipe step gets no continue-on-error either: its deliberate nonzero
    // exits are the `:?` abort on a dropped GITHUB_WORKSPACE and the
    // plain-directory refusal, both of which must fail the job loud rather
    // than degrade to a log annotation.
    expect(wipe['continue-on-error']).toBeUndefined();
  });

  it('wipes and retries exactly when the first checkout fails', () => {
    expect(wipe).toBeDefined();
    expect(retry).toBeDefined();
    const gate = "steps.checkout.outcome == 'failure'";
    expect(wipe.if).toBe(gate);
    expect(retry.if).toBe(gate);
    expect(nameIndex(FIRST)).toBeLessThan(nameIndex(WIPE));
    expect(nameIndex(WIPE)).toBeLessThan(nameIndex(RETRY));
  });

  it('retries with the identical checkout', () => {
    // A drift here silently changes what the review runs against — dropping
    // fetch-depth on the retry would hand the review a shallow clone. The
    // equality checks alone cannot catch a coordinated drift of BOTH steps,
    // so the first checkout is pinned to its required absolute values too.
    expect(retry.uses).toBe(first.uses);
    expect(retry.with).toEqual(first.with);
    expect(first.uses).toBe(
      'actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10',
    );
    expect(first.with.ref).toBe(
      "${{ github.event_name == 'workflow_dispatch' && github.sha || github.event.repository.default_branch }}",
    );
    expect(first.with['fetch-depth']).toBe(0);
  });

  it('wipes the whole workspace, hidden entries included', () => {
    // Executes the REAL wipe script against a disposable workspace: it must
    // remove the directory contents (not just .git — a hostile tree must not
    // trip the re-clone) and leave the directory itself behind for the
    // retry. Hidden entries are the regression case: a glob-shaped wipe
    // skips dotfiles and would leave exactly the .git this heal exists to
    // remove.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'checkout-heal-')));
    try {
      mkdirSync(join(dir, 'leftover-dir'));
      writeFileSync(join(dir, 'leftover'), 'x');
      mkdirSync(join(dir, '.git'));
      writeFileSync(join(dir, '.git', 'HEAD'), 'x');
      const out = runWipe({ GITHUB_WORKSPACE: dir });
      expect(existsSync(dir)).toBe(true);
      expect(readdirSync(dir)).toEqual([]);
      // The clean wipe must stay silent about survivors: the warning is the
      // oncall signal for a poisoned workspace, and a guard-less script
      // emitting an empty-list survivor warning on EVERY heal dilutes
      // exactly that signal while shipping green.
      expect(out).toContain('wiped the workspace');
      expect(out).not.toContain('workspace wipe left survivors');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Fronts PATH with a `sudo` stub so the sudo leg behaves identically on
  // every lane: the real pool splits between members WITH passwordless sudo
  // (the leg runs as root) and members without it (the leg dies with "a
  // password is required"), so a test leaning on the real sudo silently
  // covers a different branch on each machine.
  const stubSudo = (exitCode, markerPath) => {
    const bin = mkdtempSync(join(tmpdir(), 'checkout-heal-bin-'));
    const body = markerPath
      ? `#!/bin/sh\nprintf '%s\\n' "$@" >> '${markerPath}'\nexit ${exitCode}\n`
      : `#!/bin/sh\nexit ${exitCode}\n`;
    writeFileSync(join(bin, 'sudo'), body);
    chmodSync(join(bin, 'sudo'), 0o755);
    return bin;
  };

  // A workspace whose entries the owning user cannot unlink: find -exec rm
  // exits nonzero, so the user-mode wipe leg fails deterministically. Root
  // bypasses the 0o500 lock via CAP_DAC_OVERRIDE, so the tests built on it
  // skip where it keeps that capability, and win32 has no POSIX permission
  // bits to honor.
  const lockFixture = () => {
    const parent = realpathSync(
      mkdtempSync(join(tmpdir(), 'checkout-heal-lock-')),
    );
    const dir = join(parent, 'workspace');
    mkdirSync(dir);
    writeFileSync(join(dir, 'leftover'), 'x');
    chmodSync(dir, 0o500);
    return { parent, dir };
  };
  const unlock = ({ parent, dir }) => {
    chmodSync(dir, 0o755);
    rmSync(parent, { recursive: true, force: true });
  };

  it.skipIf(!arePermissionBitsEnforced())(
    'exits 0 and keeps survivors when BOTH wipe legs fail',
    () => {
      // The wipe step has no continue-on-error, so its own never-fail exit
      // contract is what keeps the heal chain alive: a permission-blocked
      // wipe must warn and exit 0 so the retry checkout still runs, with
      // the survivors left in place — the retry runs against them, and a
      // double checkout failure is what turns the job red. The stubbed sudo
      // makes the else branch reachable even on lanes with passwordless
      // sudo, and both else-branch signals must fire: the wipe-failed
      // warning, and the survivor warning naming them so oncall can tell
      // what poisoned the workspace.
      const fixture = lockFixture();
      const bin = stubSudo(1);
      try {
        const out = runWipe({
          GITHUB_WORKSPACE: fixture.dir,
          PATH: `${bin}:${process.env.PATH}`,
        }); // must not throw
        expect(readdirSync(fixture.dir)).toContain('leftover');
        expect(out).toContain('could not wipe the workspace');
        expect(out).toContain('workspace wipe left survivors');
        expect(out).toContain('leftover');
      } finally {
        unlock(fixture);
        rmSync(bin, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'escalates to the sudo leg when the user-mode wipe fails',
    () => {
      // Deleting the `|| sudo -n find …` leg (or flipping it to `&&`) must
      // turn this red: the marker only appears when the sudo leg actually
      // runs, and its recorded argv must target the workspace — a refactor
      // drifting the leg's path shipped green before the argv was pinned.
      // The stub exits 0 without removing anything, so the then-branch is
      // pinned without depending on any real sudo.
      const fixture = lockFixture();
      const marker = join(fixture.parent, 'sudo-called');
      const bin = stubSudo(0, marker);
      try {
        runWipe({
          GITHUB_WORKSPACE: fixture.dir,
          PATH: `${bin}:${process.env.PATH}`,
        });
        expect(existsSync(marker)).toBe(true);
        // Exact argv entry, not substring: a drifted target like
        // "$WS/does-not-exist" still CONTAINS the workspace path.
        expect(readFileSync(marker, 'utf8').split('\n')).toContain(fixture.dir);
      } finally {
        unlock(fixture);
        rmSync(bin, { recursive: true, force: true });
      }
    },
  );

  it('refuses to wipe when GITHUB_WORKSPACE is unset or empty', () => {
    // The `:?` guard is what keeps this from ever running rm against a
    // surprise expansion; a dropped GITHUB_WORKSPACE must fail loudly.
    expect(() =>
      runWipe({ GITHUB_WORKSPACE: '' }, { stdio: 'pipe' }),
    ).toThrow();
  });

  it('refuses a redirected workspace instead of silently wiping nothing', () => {
    // The `:?` guard validates the string, not the filesystem object: find
    // -P does not descend a symlinked start, so a workspace redirected
    // through a symlink would make the wipe log success and delete nothing
    // — then the secret-bearing review step runs through the redirection.
    // A legitimate workspace is always a runner-created plain directory, so
    // the refusal costs nothing; the link target must survive it untouched.
    const parent = realpathSync(
      mkdtempSync(join(tmpdir(), 'checkout-heal-link-')),
    );
    const target = join(parent, 'target');
    mkdirSync(target);
    writeFileSync(join(target, 'victim'), 'x');
    const ws = join(parent, 'workspace');
    symlinkSync(target, ws);
    try {
      expect(() =>
        runWipe({ GITHUB_WORKSPACE: ws }, { stdio: 'pipe' }),
      ).toThrow();
      expect(readdirSync(target)).toContain('victim');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('refuses a workspace redirected through an intermediate symlink', () => {
    // `[ -L ]` lstats only the final component and `[ -d ]` follows
    // intermediate links, so a workspace whose PARENT is a symlink passes
    // both — and find then deletes the redirect target's contents OUTSIDE
    // the runner workspace while logging a successful wipe. The guard must
    // validate the resolved path, not just the last component; the victim
    // under the redirect target must survive the refusal untouched.
    const parent = realpathSync(
      mkdtempSync(join(tmpdir(), 'checkout-heal-midlink-')),
    );
    const target = join(parent, 'target');
    mkdirSync(target);
    mkdirSync(join(target, 'workspace'));
    writeFileSync(join(target, 'workspace', 'victim'), 'x');
    symlinkSync(target, join(parent, 'repo'));
    const ws = join(parent, 'repo', 'workspace');
    try {
      expect(() =>
        runWipe({ GITHUB_WORKSPACE: ws }, { stdio: 'pipe' }),
      ).toThrow();
      expect(readdirSync(join(target, 'workspace'))).toContain('victim');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('refuses a non-directory workspace instead of wiping nothing', () => {
    // The symlink tests short-circuit at the resolved-path check, leaving
    // the `[ ! -d ]` disjunct unpinned: a plain file at the workspace path
    // must hit the same loud refusal, because find on a non-directory
    // matches nothing and the step would log a successful wipe while
    // deleting nothing.
    const parent = realpathSync(
      mkdtempSync(join(tmpdir(), 'checkout-heal-file-')),
    );
    const file = join(parent, 'workspace');
    writeFileSync(file, 'x');
    try {
      expect(() =>
        runWipe({ GITHUB_WORKSPACE: file }, { stdio: 'pipe' }),
      ).toThrow();
      expect(existsSync(file)).toBe(true);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('refuses a nonexistent workspace instead of exiting 0 unwiped', () => {
    // A missing path takes the same `[ ! -d ]` disjunct as a plain file,
    // but a guard mutated to `[ -f ]` would still refuse the file while
    // letting the missing path through: both wipe legs then fail on the
    // absent start point and the step exits 0 into a retry that fails
    // again — the refusal must stay loud for this shape too.
    const missing = join(
      realpathSync(tmpdir()),
      'checkout-heal-missing',
      'workspace',
    );
    expect(() =>
      runWipe({ GITHUB_WORKSPACE: missing }, { stdio: 'pipe' }),
    ).toThrow();
  });

  it('seals every override channel into the wipe step', () => {
    // With the allowlist gone, the runner-set GITHUB_WORKSPACE is the
    // wipe's only path input and the `find … -exec rm -rf` is unguarded,
    // so this premise carries the whole safety story. Sealed here are the
    // channels that DO propagate into the wipe step: declarative `env:`
    // entries at workflow, job, and wipe-step scope (step-local blocks on
    // earlier steps die with their step), matched by dangerous name class
    // because a named list can never enumerate the surface; `$GITHUB_PATH`
    // and `$GITHUB_ENV` writes in pre-wipe run blocks — bare and braced
    // spellings, plus the legacy `::set-env::` / `::add-path::` forms that
    // ACTIONS_ALLOW_UNSECURE_COMMANDS re-enables; the pre-wipe action set,
    // because a `uses:` step's runtime core.addPath / core.exportVariable
    // writes have no run text to scan; and the shell selection, because a
    // wipe-step `shell:` or a workflow/job `defaults:` wrapper re-targets
    // the step's environment at exec time. `export` in a run block dies at
    // the step boundary, and `$GITHUB_ENV` writes of runtime-context names
    // (e.g. GITHUB_WORKSPACE) are overwritten when the runner re-applies
    // its runtime environment at step setup, so neither is checked here.
    const doc = parse(workflow);
    const dangerousEnv = (name) =>
      /^(GITHUB_WORKSPACE|PATH|BASH_ENV|CDPATH|ENV|SHELLOPTS|ACTIONS_ALLOW_UNSECURE_COMMANDS)$/.test(
        name,
      ) ||
      name.startsWith('LD_') ||
      name.startsWith('BASH_FUNC_');
    for (const scope of [doc.env, doc.jobs['review-pr'].env, wipe.env]) {
      expect(Object.keys(scope ?? {}).filter(dangerousEnv)).toEqual([]);
    }
    expect(wipe.shell).toBeUndefined();
    expect(doc.defaults?.run?.shell).toBeUndefined();
    expect(doc.jobs['review-pr'].defaults?.run?.shell).toBe(
      '/bin/bash --noprofile --norc -e -o pipefail {0}',
    );
    for (const step of steps.slice(0, nameIndex(WIPE))) {
      if (step.uses !== undefined) {
        expect(step.uses).toBe(
          'actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10',
        );
      }
      expect(step.run ?? '').not.toMatch(/\$\{?GITHUB_(ENV|PATH)\b/);
      expect(step.run ?? '').not.toMatch(/::(set-env|add-path)::/);
    }
  });
});

describe('fallback comment resilience (PR #8894 incident class)', () => {
  // The health-probe fail-fast, the fallback-comment job, and the cross-job
  // marker dedup are the incident's three defenses; reverting any hunk must
  // fail here, since nothing outside this workflow references the marker.
  const doc = parse(workflow);
  const job = doc.jobs['fallback-comment'];
  const step = job.steps.find((s) => s.name === 'Post fallback comment');
  const inJobStep = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Post fallback comment on failure',
  );
  const health = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Verify runner directory health',
  );
  const marker = doc.env?.FALLBACK_MARKER;

  it('defines the fallback marker once and every site references the env', () => {
    expect(marker).toBe('<!-- qwen-review-fallback -->');
    // Both comment bodies are built from the variable, and the dedup filter
    // interpolates it — a hardcoded copy surviving in any run block could be
    // renamed on one side only, silently breaking cross-job dedup.
    expect(inJobStep.run).toContain(`printf '%s\\n\\n%s' "$FALLBACK_MARKER"`);
    expect(step.run).toContain(`printf '%s\\n\\n%s' "$FALLBACK_MARKER"`);
    expect(step.run).toContain('contains(\\"$FALLBACK_MARKER\\")');
    for (const run of [inJobStep.run, step.run, health.run]) {
      expect(run).not.toContain('<!-- qwen-review-fallback -->');
    }
  });

  it('keeps every failure body linked to the run and marker-prepended', () => {
    // All four FAILURE_KIND bodies carry the workflow-logs link — dropping it
    // from a variant ships a dead-end comment on exactly that failure path.
    expect(
      inJobStep.run.match(/See \[workflow logs\]\(\$\{RUN_URL\}\)\./g),
    ).toHaveLength(4);
    // Same invariant for the fallback job's FIVE bodies (queue-expiry,
    // cancelled, failure, the pre-start trust lookup, and the not-published
    // arm a skipped publication reaches): the cross-job
    // dedup matches `actions/runs/<id>)`, anchored on the markdown link's
    // closing paren — a body that rendered the URL differently would escape
    // it.
    expect(
      step.run.match(/See \[workflow logs\]\(\$\{RUN_URL\}\)\./g),
    ).toHaveLength(5);
    // A failed trust lookup never fills the review's reason/kind, so its
    // body is selected by its own arm, not by the never-started one. That
    // arm lives in the fallback job, after the dedup and PR-state guards
    // every body shares — posted above them it duplicated on a re-run and
    // landed on a closed PR (R4-10).
    expect(
      step.run.indexOf('**Qwen Code review could not start.**'),
    ).toBeGreaterThan(step.run.indexOf('pr_state="$(gh pr view'));
    expect(step.env.REVIEW_TRUST_RESULT).toBe(
      '${{ needs.review-trust.result }}',
    );
    expect(String(doc.jobs['fallback-comment'].if)).toContain(
      "needs.review-trust.result == 'failure'",
    );
    expect(inJobStep.run).toContain(
      `body="$(printf '%s\\n\\n%s' "$FALLBACK_MARKER" "$body")"`,
    );
    // ...and it must precede the post: moving the printf below the comment
    // keeps every existence assertion green yet ships in-job fallbacks
    // without the marker, breaking the dedup that keys on it.
    expect(
      inJobStep.run.indexOf(
        `body="$(printf '%s\\n\\n%s' "$FALLBACK_MARKER" "$body")"`,
      ),
    ).toBeLessThan(inJobStep.run.indexOf('gh pr comment'));
  });

  it('wires the needs result the cancelled-body branch keys on (issue #10109)', () => {
    // The step's bash runs under `set -u`, so dropping this env wiring
    // fails the step loudly instead of silently reverting every cancelled
    // run to the false "pipeline failed" body.
    expect(step.env.REVIEW_PR_RESULT).toBe('${{ needs.review-pr.result }}');
    expect(step.run).toContain(
      'if [ "$REVIEW_PR_RESULT" = "cancelled" ]; then',
    );
  });

  it('scopes the dedup to the authenticated bot login, resolved dynamically', () => {
    // upsert-bot-comment.sh protocol: only comments by the authenticated
    // login are dedup targets, or a participant posting the marker suppresses
    // the fallback. Resolving the login dynamically (as upsert does) locks
    // the filter to the account CI_BOT_PAT posts as.
    expect(step.run).toContain('bot_login="$(gh api user --jq \'.login\')"');
    expect(step.run).toContain('select(.author.login == \\"$bot_login\\")');
    // The agreement is load-bearing: the in-job comment must be posted by
    // the same account this lookup resolves via `gh api user`, or the
    // author-scoped filter never sees it and the fallback double-posts.
    expect(inJobStep.env.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
    expect(step.env.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
  });

  it('pins the run-URL shape the dedup anchors on', () => {
    // The dedup matches `actions/runs/<id>)` — anchored on the markdown
    // link's closing paren — so RUN_URL must END at the run id; a suffix
    // (an /attempts/N deep-link, plausibly) escapes the match and every
    // re-run of a dead review silently double-posts. Both steps must also
    // render the same shape, or the in-job comment's URL never matches the
    // fallback job's pattern.
    expect(step.env.RUN_URL).toMatch(
      /\/actions\/runs\/\$\{\{ github\.run_id \}\}$/,
    );
    expect(inJobStep.env.RUN_URL).toBe(step.env.RUN_URL);
  });

  it('opens the gate on any upstream failure but never on skip or resolve', () => {
    // Every job whose failure marks review-pr 'skipped' is enumerated: the
    // incident's trigger can kill the chain's self-hosted jobs first
    // (authorize / review-config / delay-automatic-review), and a transient
    // API failure can kill the hosted one (precheck-pr).
    expect(job.needs).toEqual([
      'precheck-pr',
      'review-config',
      'authorize',
      'delay-automatic-review',
      'review-pr',
      'review-trust',
      'publish-review',
    ]);
    expect(job.if).toContain(
      "(needs.publish-review.result != 'success' ||\n" +
        " needs.publish-review.outputs.published == 'false') &&",
    );
    expect(job.if).toContain("needs.publish-review.result == 'failure' ||");
    expect(job.if).toContain(
      "needs.publish-review.outputs.published == 'false' ||",
    );
    expect(job.if).not.toContain('needs.review-pr.outputs.review_failed');
    // Failure-keyed, not != 'success': resolve dispatch runs skip review-pr
    // BY DESIGN and would otherwise mint false-alarm fallbacks.
    expect(job.if).toContain("needs.review-pr.result == 'failure'");
    // A review-pr that dies to its own job-level timeout is auto-cancelled
    // (result 'cancelled', failure() false), which would open neither this
    // gate nor the in-job step — but `always()` keeps this job alive through
    // a RUN-level cancel, so a bare 'cancelled' clause posts a false "did
    // not complete" from a concurrency-superseded run while its same-head
    // twin is still reviewing (PR #9131, run 32558544379 — same head, so
    // the in-step head-moved guard cannot catch it). The two cancels differ
    // in `needs`: a timeout cancels review-pr ALONE, a run-level cancel
    // sweeps the upstream chain too. Pin the full compound clause — the
    // grouping included — so reverting either upstream conjunct fails here.
    expect(job.if).toContain(
      "(needs.review-pr.result == 'cancelled' &&\n" +
        "  needs.authorize.result != 'cancelled' &&\n" +
        "  needs.delay-automatic-review.result != 'cancelled') ||",
    );
    // ...and that clause must be the ONLY place the gate tests review-pr
    // for 'cancelled': a merge-conflict resolution keeping both sides
    // re-adds a bare `== 'cancelled'` disjunct beside the intact compound
    // clause — in any rendering (bare, parenthesized, respaced) — and the
    // gate opens on every cancelled review-pr again while the pin above
    // stays green. Counting occurrences catches every rendering.
    expect(
      job.if.match(/needs\.review-pr\.result == 'cancelled'/g),
    ).toHaveLength(1);
    expect(job.if).toContain("needs.authorize.result == 'failure'");
    expect(job.if).toContain("needs.review-config.result == 'failure'");
    expect(job.if).toContain(
      "needs.delay-automatic-review.result == 'failure'",
    );
    expect(job.if).toContain("needs.precheck-pr.result == 'failure'");
    expect(job.if.match(/needs\.[\w-]+\.result != 'success'/g)).toEqual([
      "needs.publish-review.result != 'success'",
    ]);
    expect(job.if).toContain("github.repository == 'QwenLM/qwen-code'");
    // On pull_request_target and issue_comment events review_mode is null,
    // so collapsing this disjunction would skip the job exactly where dead
    // review runs happen.
    expect(job.if).toContain("(github.event_name != 'workflow_dispatch' ||");
    expect(job.if).toContain("github.event.inputs.review_mode == 'comment'");
    // The job exists to survive whatever killed the review job; routing it
    // onto the self-hosted ECS pool would die the same death.
    expect(job['runs-on']).toBe('ubuntu-latest');
  });

  it('never opens the gate on a /resolve run, dispatch- or comment-driven', () => {
    // /resolve is a first-class issue_comment command too: authorize runs on
    // `@qwen-code /resolve` comments, and github.event.inputs is empty on
    // issue_comment, so the dispatch exclusion alone misdiagnoses a failed
    // resolve run as a dead review and recommends the wrong command.
    expect(job.if).toContain("github.event.inputs.command != 'resolve'");
    expect(job.if).toContain(
      "!(github.event_name == 'issue_comment' &&\n" +
        " startsWith(github.event.comment.body, '@qwen-code /resolve')) &&",
    );
  });

  it('probes the runner root three levels up and _diag when present', () => {
    const run = health.run;
    // The workspace sits at <runner-root>/_work/<owner>/<repo>; two levels
    // resolves to _work and never probes the directory whose _diag/pages
    // corruption killed the PR #8894 run.
    expect(run).toContain('GITHUB_WORKSPACE/../../..');
    expect(run).not.toMatch(/GITHUB_WORKSPACE\/\.\.\/\.\."/);
    expect(run).toContain('"$HOME"');
    expect(run).toContain('"${RUNNER_TEMP:?}"');
    expect(run).toContain('"$RUNNER_ROOT/_diag"');
    // Polarity: _diag is probed only when it EXISTS — an inverted guard
    // probes a nonexistent directory and fails fast on a healthy runner.
    expect(run).toContain('if [ -d "$RUNNER_ROOT/_diag" ]; then');
    expect(run).toContain('status=1');
    expect(run.trim()).toMatch(/exit "\$status"$/);
  });

  // The repair path names its canary with GNU `mktemp -u` (print-only):
  // BSD mktemp's `-u` still tries to create the file, so in the unwritable
  // directory the repair case breaks it exits nonzero with an empty name
  // and the post-repair touch can never succeed. The health probe only
  // runs on Linux runners (the review pool is Linux-only, same as the
  // realpath case above), so the defect cannot exist in production; probe
  // the host, not the platform — a BSD host with GNU coreutils fronting
  // PATH keeps the coverage.
  const hasGnuMktemp =
    spawnSync(
      'mktemp',
      ['-u', join(tmpdir(), 'qwen-no-such-dir', '.probe-XXXXXX')],
      { stdio: 'ignore' },
    ).status === 0;

  // Executed shape for the health probe: run the step's REAL bash against
  // a fake runner tree with a stub sudo, so the repair-vs-fail-fast
  // decision is exercised, not just textually pinned.
  function runHealthProbe({
    breakDir = '',
    sudoMode = 'repair',
    diag = true,
  } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'health-probe-'));
    const home = join(root, 'home');
    const temp = join(root, 'temp');
    const runnerRoot = join(root, 'runner');
    const workspace = join(runnerRoot, '_work', 'owner', 'repo');
    const broken = breakDir
      ? {
          home,
          temp,
          root: runnerRoot,
          diag: join(runnerRoot, '_diag'),
        }[breakDir]
      : '';
    try {
      mkdirSync(home);
      mkdirSync(temp);
      mkdirSync(workspace, { recursive: true });
      if (diag) mkdirSync(join(runnerRoot, '_diag'));
      if (broken) chmodSync(broken, 0o555);
      const bin = join(root, 'bin');
      mkdirSync(bin);
      const sudo = join(bin, 'sudo');
      writeFileSync(
        sudo,
        [
          '#!/bin/bash',
          '[ "${SUDO_MODE:-repair}" = repair ] || exit 1',
          'for last in "$@"; do :; done',
          '[ "$2" = chmod ] && chmod u+rwx "$last"',
          'exit 0',
        ].join('\n') + '\n',
      );
      chmodSync(sudo, 0o755);
      let status = 0;
      let stdout = '';
      try {
        stdout = execFileSync('bash', ['-c', health.run], {
          encoding: 'utf8',
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            SUDO_MODE: sudoMode,
            HOME: home,
            RUNNER_TEMP: temp,
            GITHUB_WORKSPACE: workspace,
          },
        });
      } catch (e) {
        status = e.status ?? 1;
        stdout = `${e.stdout ?? ''}`;
      }
      return { status, stdout };
    } finally {
      if (broken && existsSync(broken)) chmodSync(broken, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('passes a healthy runner without repair noise', () => {
    const r = runHealthProbe();
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('::warning::');
    expect(r.stdout).not.toContain('repaired');
  });

  // Both cases make a directory unwritable, which only binds where
  // permission bits do: not for root with its DAC capabilities.
  it.skipIf(!hasGnuMktemp || !arePermissionBitsEnforced())(
    'repairs a single unwritable directory instead of failing fast',
    () => {
      // Mutant control: a status=1 right after the first failed touch would
      // abort this repairable runner (exit 1) — a false fail-fast.
      const r = runHealthProbe({ breakDir: 'home' });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('repaired write access');
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'fails fast when repair is impossible',
    () => {
      // Mutant control: dropping the post-repair re-probe would report this
      // unusable directory as repaired (exit 0) and die at FinalizeJob — the
      // exact PR #8894 death the probe exists to prevent.
      const r = runHealthProbe({ breakDir: 'home', sudoMode: 'fail' });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('still unusable after repair');
      expect(r.stdout).toContain(
        'failing fast instead of dying at job finalize',
      );
    },
  );

  it('does not probe _diag when it does not exist', () => {
    // Polarity: an inverted `[ -d ]` guard probes the missing directory,
    // cannot create its probe file, and fails fast on a healthy runner.
    const r = runHealthProbe({ diag: false });
    expect(r.status).toBe(0);
  });

  // The stub answers the guard's reviews and run-view lookups by running the
  // caller's own `--jq` filter — that filter IS the thing under test — so
  // these cases need jq on PATH. Windows runners have none, and a stub that
  // silently produced nothing there would report the guard as broken rather
  // than untested. Probed once, skipped honestly.
  const hasJq = (() => {
    try {
      execFileSync('jq', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  // Executed shape: run the step's REAL bash with a stub gh that logs every
  // call. The stub pre-applies the dedup filter's semantics to the fixture
  // (the filter's author scope is pinned by the text test above).
  function runFallbackStep(
    scenario,
    {
      eventName = 'issue_comment',
      comments = '',
      runHead = '',
      prHead = '',
      useInJobStep = false,
      reviews = '[]',
      runCreated = '',
      runStartedAttempt = '',
      reviewPrResult = 'failure',
      reviewedHead = '',
      jobs = '',
      trustResult = '',
      publisherPublished = '',
    } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'fallback-comment-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const calls = join(dir, 'calls');
      const summary = join(dir, 'summary');
      const posted = join(dir, 'posted');
      const commentsFile = join(dir, 'comments');
      writeFileSync(calls, '');
      writeFileSync(summary, '');
      writeFileSync(posted, '');
      writeFileSync(commentsFile, comments);
      const stub = (name, body) => {
        const p = join(bin, name);
        writeFileSync(p, body);
        chmodSync(p, 0o755);
      };
      stub('sleep', '#!/bin/bash\nexit 0\n');
      stub(
        'gh',
        [
          '#!/bin/bash',
          'echo "gh $*" >> "$CALLS"',
          'cmd="$1"; sub="${2:-}"',
          // Hoisted: both the run-view and the reviews branches run the
          // caller's own --jq, so the extraction cannot live inside one of them.
          'filter=""; prev=""',
          'for a in "$@"; do if [ "$prev" = "--jq" ]; then filter="$a"; fi; prev="$a"; done',
          'if [ "$cmd" = "api" ] && [ "$sub" = "user" ]; then',
          '  [ "${SCENARIO:-}" = "lookup_fail" ] && exit 1',
          '  echo "qwen-code-review-bot"; exit 0',
          'fi',
          // The never-started guard asks this run's job list whether review-pr
          // ever got a runner. It runs the step's REAL --jq filter over the
          // fixture, like the reviews branch below. Leaving JOBS_JSON unset
          // keeps every pre-existing case on the unreadable-list path
          // ("unknown"), where posting wins — the same posture they had before
          // this branch existed.
          'case "$*" in',
          '  *"/actions/runs/12345/jobs"*)',
          '    [ -n "${JOBS_JSON:-}" ] || exit 1',
          '    printf "%s" "$JOBS_JSON" | jq -r "$filter"; exit 0 ;;',
          'esac',
          'if [ "$cmd" = "run" ] && [ "$sub" = "view" ]; then',
          '  case "$*" in',
          '    *createdAt*|*startedAt*)',
          '      [ "${SCENARIO:-}" = "runstart_fail" ] && exit 1',
          // Real --jq over an object carrying BOTH fields, exactly as the
          // reviews stub does: a `case` on "$*" answers a combined
          // `--json createdAt,startedAt --jq .startedAt` from whichever
          // substring branch comes first, so the discriminator between the
          // two anchors would silently stop discriminating.
          '      printf \'{"createdAt":"%s","startedAt":"%s"}\' "${RUN_CREATED:-}" "${RUN_STARTED_ATTEMPT:-}" | jq -r "$filter"; exit 0 ;;',
          '  esac',
          '  [ "${SCENARIO:-}" = "runview_fail" ] && exit 1',
          '  echo "${RUN_HEAD:-}"; exit 0',
          'fi',
          // The reviews lookup runs the step's REAL --jq filter over the
          // fixture: the guard under test IS that filter (author scope and
          // submission time — no head clause, which `attributes by TIME, not
          // by head` pins), so a stub that pre-applied it would pin nothing.
          'if [ "$cmd" = "api" ] && [ "${sub#repos/}" != "$sub" ]; then',
          '  [ "${SCENARIO:-}" = "reviews_fail" ] && exit 1',
          '  printf "%s" "$REVIEWS_JSON" | jq -r "$filter"; exit 0',
          'fi',
          'if [ "$cmd" = "pr" ] && [ "$sub" = "view" ]; then',
          '  case "$*" in',
          '    *comments*)',
          '      case "${SCENARIO:-}" in lookup_fail | comments_lookup_fail) exit 1 ;; esac',
          '      cat "$COMMENTS_FILE"; exit 0 ;;',
          '    *state,headRefOid*)',
          '      [ "${SCENARIO:-}" = "state_fail" ] && exit 1',
          '      state=OPEN; [ "${SCENARIO:-}" = "pr_closed" ] && state=MERGED',
          '      printf "%s\\t%s\\n" "$state" "${PR_HEAD:-}"; exit 0 ;;',
          // Live again: the fallback job reverted to a state-only query when
          // the guard stopped keying on the head, so this branch has a caller
          // once more (the in-job step keeps the combined shape above).
          '    *state*)',
          '      [ "${SCENARIO:-}" = "state_fail" ] && exit 1',
          '      [ "${SCENARIO:-}" = "pr_closed" ] && echo "MERGED" || echo "OPEN"; exit 0 ;;',
          '    *headRefOid*)',
          '      [ "${SCENARIO:-}" = "prview_fail" ] && exit 1',
          '      echo "${PR_HEAD:-}"; exit 0 ;;',
          '  esac',
          'fi',
          'if [ "$cmd" = "pr" ] && [ "$sub" = "comment" ]; then',
          '  prev=""; body=""',
          '  for a in "$@"; do [ "$prev" = "--body" ] && body="$a"; prev="$a"; done',
          '  printf \'%s\' "$body" > "$POSTED"',
          '  exit 0',
          'fi',
          'exit 1',
        ].join('\n') + '\n',
      );
      let status = 0;
      let stdout = '';
      try {
        stdout = execFileSync(
          'bash',
          [
            '-c',
            // The runner substitutes `${{ vars.* }}` before bash ever sees the
            // script; feeding the raw expression to bash is a `bad substitution`
            // that skips the assignment and leaves the variable unset — the
            // timeout body then compares against an empty string. Substituting
            // here is what makes "the step's real bash" true.
            (useInJobStep ? inJobStep.run : step.run).replace(
              /\$\{\{ vars\.QWEN_REVIEW_MAX_TIMEOUT_MINUTES \}\}/g,
              '180',
            ),
          ],
          {
            encoding: 'utf8',
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              SCENARIO: scenario,
              GITHUB_REPOSITORY: 'QwenLM/qwen-code',
              GITHUB_RUN_ID: '12345',
              GITHUB_EVENT_NAME: eventName,
              GITHUB_STEP_SUMMARY: summary,
              PR_NUMBER: '42',
              RUN_URL: 'https://github.com/QwenLM/qwen-code/actions/runs/12345',
              EXPECTED_HEAD_SHA: '',
              FAILURE_KIND: '',
              FAILURE_REASON:
                'Run review failed. See workflow logs for details.',
              TIMEOUT_MINUTES: '60',
              FALLBACK_MARKER: marker,
              RUN_HEAD: runHead,
              PR_HEAD: prHead,
              CALLS: calls,
              COMMENTS_FILE: commentsFile,
              POSTED: posted,
              REVIEWS_JSON: reviews,
              RUN_CREATED: runCreated,
              RUN_STARTED_ATTEMPT: runStartedAttempt,
              REVIEW_PR_RESULT: reviewPrResult,
              REVIEW_TRUST_RESULT: trustResult,
              PUBLISHER_PUBLISHED: publisherPublished,
              // The reviewed head, as the workflow passes review-pr's output:
              // the in-job steps receive it today, and the fallback step reads
              // it only on its not-published arm.
              REVIEWED_HEAD: reviewedHead,
              JOBS_JSON: jobs,
            },
          },
        );
      } catch (e) {
        status = e.status ?? 1;
        stdout = `${e.stdout ?? ''}`;
      }
      return {
        status,
        stdout,
        calls: readFileSync(calls, 'utf8'),
        summary: readFileSync(summary, 'utf8'),
        posted: readFileSync(posted, 'utf8'),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('posts the marker-headed retry comment when no fallback exists', () => {
    const r = runFallbackStep('default');
    expect(r.status).toBe(0);
    expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
    expect(r.posted).toContain('actions/runs/12345');
  });

  it('posts the cancellation body, not the failure one, for a cancelled review-pr', () => {
    // Issue #10109: a cancelled review-pr reaches the gate two ways — its
    // own job-level timeout, and a run/job cancel landing after the
    // upstream chain finished (run 32875478404) — and for neither is
    // "pipeline failed / retried automatically" true. Silence would regress
    // the timeout flavor, so the cancelled case gets its own body.
    const startedJobs = hasJq
      ? JSON.stringify({
          total_count: 1,
          jobs: [
            {
              name: 'review-pr',
              runner_name: 'ubuntu-latest',
              steps: [{ name: 'Run review' }],
            },
          ],
        })
      : '';
    const cancelled = runFallbackStep('default', {
      reviewPrResult: 'cancelled',
      trustResult: 'success',
      jobs: startedJobs,
    });
    expect(cancelled.status).toBe(0);
    expect(cancelled.posted.startsWith(`${marker}\n\n`)).toBe(true);
    expect(cancelled.posted).toContain(
      'was cancelled before a review could be posted',
    );
    expect(cancelled.posted).not.toContain('was not published');
    // The claims the issue calls out must not ride a cancellation...
    expect(cancelled.posted).not.toContain('did not complete successfully');
    expect(cancelled.posted).not.toContain('The review pipeline failed');
    expect(cancelled.posted).not.toContain(
      'A transient error is retried automatically',
    );
    // ...while the `)`-anchored run URL the cross-job dedup matches and the
    // retry instruction (the job-timeout flavor's reader needs it) stay.
    expect(cancelled.posted).toContain('actions/runs/12345)');
    expect(cancelled.posted).toContain('@qwen-code /review');
    // The failure path keeps the original body.
    const failed = runFallbackStep('default', { reviewPrResult: 'failure' });
    expect(failed.posted).toContain('did not complete successfully');
  });

  it('names a skipped publication instead of calling it a failure, while a publisher failure stays a failure', () => {
    // A publisher that skips concludes success and writes published=false
    // (head moved, PR closed), so the gate opens on that output and selects
    // the not-published body (doudouOUC must-fix 2, R8-1).
    const skipped = runFallbackStep('default', {
      reviewPrResult: 'success',
      trustResult: 'success',
      publisherPublished: 'false',
      reviewedHead: 'a'.repeat(40),
      prHead: 'b'.repeat(40),
    });
    expect(skipped.status).toBe(0);
    expect(skipped.posted.startsWith(`${marker}\n\n`)).toBe(true);
    expect(skipped.posted).toContain('was not published');
    // The reviewed head is named, so the reader knows which revision the
    // missing review belongs to.
    expect(skipped.posted).toContain(`\`${'a'.repeat(40)}\``);
    expect(skipped.posted).not.toContain('did not complete successfully');
    expect(skipped.posted).not.toContain('The review pipeline failed');
    expect(skipped.posted).toContain('actions/runs/12345)');
    // The ephemeral untrusted lane queues a fresh review automatically on push.
    expect(skipped.posted).toContain('retried automatically after a new push');
    expect(skipped.posted).toContain('`@qwen-code /review`');

    // A publisher crash (result == failure, published unset) must NOT claim
    // the PR moved or closed — it must land on the generic failure body (R8-1).
    const publisherFailed = runFallbackStep('default', {
      reviewPrResult: 'success',
      trustResult: 'success',
      publisherPublished: '',
      reviewedHead: 'a'.repeat(40),
    });
    expect(publisherFailed.status).toBe(0);
    expect(publisherFailed.posted).toContain('did not complete successfully');
    expect(publisherFailed.posted).not.toContain('was not published');
  });

  it.skipIf(!hasJq)(
    'posts a cause-neutral body when no runner ever started review-pr',
    () => {
      // The review pool is closed for 12 of every 24 hours, so a review-pr job
      // queued into the dark window can expire without a runner ever picking it
      // up: no runner_name and no steps. Nothing ran, so the failure body's
      // "did not complete successfully / retried automatically" claims would
      // both be false. Silence is not the alternative to a false claim, though:
      // ack-review-request has already told a hand-requesting maintainer the
      // result is posted here and that a command-triggered review is not listed
      // under this PR's checks, and a head nobody pushes again never queues
      // another run. So the branch posts a body that is true instead, under the
      // same marker-plus-run-URL shape the dedupe anchors on.
      const jobs = JSON.stringify({
        total_count: 2,
        jobs: [
          {
            name: 'precheck-pr',
            runner_name: 'ubuntu-latest',
            steps: [{ name: 'Checkout' }],
          },
          { name: 'review-pr', runner_name: '', status: 'queued', steps: [] },
        ],
      });
      for (const reviewPrResult of ['failure', 'cancelled']) {
        const r = runFallbackStep('never_started', {
          reviewPrResult,
          jobs,
        });
        expect(r.status).toBe(0);
        expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
        expect(r.posted).toContain('never started');
        expect(r.posted).not.toContain('qwen-review-runner-schedule.yml');
        expect(r.posted).not.toContain('24-hour queue limit');
        expect(r.posted).toContain('cannot determine the cause');
        expect(r.summary).not.toContain('queue expired');
        expect(r.posted).toContain('actions/runs/12345)');
        expect(r.posted).toContain('@qwen-code /review');
        expect(r.posted).not.toContain('did not complete successfully');
        expect(r.posted).not.toContain('retried automatically');
        expect(r.summary).toContain('never started by a runner');
      }
    },
  );

  it.skipIf(!hasJq)('still posts when review-pr did run on a runner', () => {
    // The control for the body above: the same job list with a runner recorded
    // must keep the failure body. Without it the never-started branch could
    // widen (an `and` relaxed to an `or`, the runner_name clause dropped) and
    // relabel every genuine failure as a queue expiry, telling the author to
    // re-request a review that actually ran and failed.
    const r = runFallbackStep('ran', {
      reviewPrResult: 'failure',
      jobs: JSON.stringify({
        total_count: 1,
        jobs: [
          {
            name: 'review-pr',
            runner_name: 'ecs-qwen-hk1-3',
            steps: [{ name: 'Run review' }],
          },
        ],
      }),
    });
    expect(r.status).toBe(0);
    expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
    expect(r.posted).toContain('did not complete successfully');
  });

  it.skipIf(!hasJq)(
    'still posts when a runner was assigned before any step was recorded',
    () => {
      // The guard's two clauses only disagree on this mixed state: a runner
      // accepted review-pr and the job was lost before it recorded a step
      // (worker killed, host deregistered mid-assignment). Both clauses must
      // hold for "nothing ran" — widening the `and` to an `or`, or dropping
      // the runner_name clause, reads this row as never-started and relabels
      // a genuine failure as a queue expiry — the body assertion below is
      // what forbids it.
      const r = runFallbackStep('ran_no_steps', {
        reviewPrResult: 'failure',
        jobs: JSON.stringify({
          total_count: 1,
          jobs: [
            { name: 'review-pr', runner_name: 'ecs-qwen-hk1-3', steps: [] },
          ],
        }),
      });
      expect(r.status).toBe(0);
      expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
      expect(r.posted).toContain('did not complete successfully');
      expect(r.posted).not.toContain('never started');
    },
  );

  it.skipIf(!hasJq)(
    'still posts when the listing carries no review-pr job',
    () => {
      // The listing is read with `?per_page=100` and no pagination, so a
      // listing that drops review-pr (or a run large enough to push it off the
      // first page) leaves the filter with an empty list. An empty list is
      // "unknown", not "nothing ran": the step cannot prove the job never
      // started, and the comment has to post.
      const r = runFallbackStep('no_review_pr_job', {
        reviewPrResult: 'failure',
        jobs: JSON.stringify({
          total_count: 1,
          jobs: [
            {
              name: 'precheck-pr',
              runner_name: 'ubuntu-latest',
              steps: [{ name: 'Checkout' }],
            },
          ],
        }),
      });
      expect(r.status).toBe(0);
      expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
      // Dropping the filter's `length == 0` arm makes jq's `all` vacuously
      // true on an empty list, and this row then claims a review never
      // started when the step simply could not see it.
      expect(r.posted).toContain('did not complete successfully');
      expect(r.posted).not.toContain('never started');
    },
  );

  it('posts when the job list cannot be read', () => {
    // No fixture, so the listing fails and the step cannot prove the job
    // never started. An unreadable list must not be read as "nothing ran".
    const r = runFallbackStep('jobs_unreadable', {
      reviewPrResult: 'failure',
    });
    expect(r.status).toBe(0);
    expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
    // The guard's read site is `= "true"`, not `!= "false"`: the third state
    // has to fall through to the generic body, not into the queue-expiry one.
    expect(r.posted).toContain('did not complete successfully');
    expect(r.posted).not.toContain('never started');
  });

  it('dedupes on the marker plus this run URL', () => {
    // Mirrors a prior fallback comment's rendered shape: the run URL is a
    // markdown link, so the run id is always immediately followed by ')'.
    const r = runFallbackStep('already', {
      comments: `${marker}\n\nSee [workflow logs](https://github.com/QwenLM/qwen-code/actions/runs/12345).`,
    });
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    expect(r.summary).toContain('already exists');
  });

  it("still posts when only another run's fallback exists", () => {
    // Run ids grow digits over time, so a later run's id (123450) contains
    // this run's (12345) as a substring — the match must stay anchored to
    // this run's URL or a distinct run's death is silently suppressed.
    const r = runFallbackStep('other_run', {
      comments: `${marker}\n\nSee [workflow logs](https://github.com/QwenLM/qwen-code/actions/runs/123450).`,
    });
    expect(r.status).toBe(0);
    expect(r.posted).not.toBe('');
  });

  it('fails closed when the dedup lookup keeps failing', () => {
    // A failed listing must never be treated as an empty result — posting
    // on it is how a transient 5xx mints a permanent duplicate.
    const r = runFallbackStep('lookup_fail');
    expect(r.status).toBe(1);
    expect(r.posted).toBe('');
    expect(r.stdout).toContain('::error::');
    expect((r.calls.match(/^gh api user --jq/gm) ?? []).length).toBe(3);
  });

  it('fails closed when only the comments listing keeps failing', () => {
    // gh api user succeeds here, so only the loop's post-failure resets
    // keep bot_login empty; deleting them posts on a failed listing — the
    // permanent duplicate the step's comment forbids.
    const r = runFallbackStep('comments_lookup_fail');
    expect(r.status).toBe(1);
    expect(r.posted).toBe('');
    expect(r.stdout).toContain('::error::');
  });

  it('fails closed when the PR state check itself fails', () => {
    const r = runFallbackStep('state_fail');
    expect(r.status).toBe(1);
    expect(r.posted).toBe('');
    expect(r.stdout).toContain('::error::');
  });

  it('skips a non-OPEN PR with exit 0', () => {
    const r = runFallbackStep('pr_closed');
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    expect(r.summary).toContain('MERGED');
  });

  it('posts the typed trust body once the guards pass', () => {
    const r = runFallbackStep('trust', { trustResult: 'failure' });
    expect(r.status).toBe(0);
    expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
    expect(r.posted).toContain('could not start');
    expect(r.posted).toContain('actions/runs/12345)');
    // review-pr never ran, so nothing is asked of its job list.
    expect(r.calls).not.toContain('/jobs');
  });

  it('skips the typed trust body when this run already posted it', () => {
    // A re-run keeps the run id; the typed body carries the same marker+URL
    // the dedup matches, so it must pass the dedup before posting (R4-10).
    const r = runFallbackStep('trust_posted', {
      trustResult: 'failure',
      comments: `${marker}\n\n**Qwen Code review could not start.** See [workflow logs](https://github.com/QwenLM/qwen-code/actions/runs/12345).`,
    });
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    expect(r.summary).toContain('already exists');
  });

  it('skips the typed trust body on a PR that closed', () => {
    // A trust failure is not exempt from the PR-state guard: the typed body
    // used to post above it, so a PR closed since the failure still got it
    // (R4-10).
    const r = runFallbackStep('pr_closed', { trustResult: 'failure' });
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    expect(r.summary).toContain('MERGED');
  });

  it('skips a stale run whose head moved on pull_request_target', () => {
    const r = runFallbackStep('moved', {
      eventName: 'pull_request_target',
      runHead: 'oldsha',
      prHead: 'newsha',
    });
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    // The skip happens before the dedup lookup is even attempted.
    expect(r.calls).not.toContain('--json comments');
  });

  it('still posts on comment/review runs where the head is not comparable', () => {
    // Comment and review runs report main's tip as headSha, so a naive
    // comparison would suppress the fallback on the very path the job
    // exists for; posting wins over silence there.
    const r = runFallbackStep('moved_comment', {
      eventName: 'issue_comment',
      runHead: 'oldsha',
      prHead: 'newsha',
    });
    expect(r.status).toBe(0);
    expect(r.posted).not.toBe('');
    // Pinned on the head lookup itself, not on `gh run view` as a whole:
    // the already-posted guard below asks the same command for this run's
    // createdAt on every event, and a blanket "no run view" assertion would
    // read that as a head comparison it never makes.
    expect(r.calls).not.toContain('headSha');
    expect(r.calls).not.toContain('--json headRefOid');
  });

  it('degrades to POSTING when the head comparison lookups fail', () => {
    const r = runFallbackStep('runview_fail', {
      eventName: 'pull_request_target',
    });
    expect(r.status).toBe(0);
    expect(r.posted).not.toBe('');
  });

  it('still posts on pull_request_target when only the run-head lookup fails', () => {
    // A transient gh-run-view failure while gh-pr-view succeeds must not
    // suppress the fallback: comparison unavailable means posting wins.
    const r = runFallbackStep('runview_fail', {
      eventName: 'pull_request_target',
      prHead: 'newsha',
    });
    expect(r.status).toBe(0);
    expect(r.posted).not.toBe('');
  });

  it('still posts on pull_request_target when only the PR-head lookup fails', () => {
    const r = runFallbackStep('prview_fail', {
      eventName: 'pull_request_target',
      runHead: 'oldsha',
    });
    expect(r.status).toBe(0);
    expect(r.posted).not.toBe('');
  });

  // A run can fail AFTER posting its review — the CLI exiting silently, a
  // cleanup step dying — and both fallback bodies then announce a review
  // sitting right above them as one that could not be posted, retry
  // instruction attached. Measured on PR #9342: review posted 11:56:34Z,
  // review-pr failed 12:00:53Z, the comment landed 12:01:00Z asking for a
  // fresh ~3-hour review; the autofix takeover loop reads the same feed a
  // human does. The guard is a FILTER (author scope and submission
  // time), so these run the step's real bash over review fixtures.
  // The run was CREATED at 09:08:38Z; a re-run of its failed job later moved
  // run-level startedAt to 11:30:00Z. Attempt 1's review sits between them —
  // the shape that separates the two anchors.
  const RUN_CREATED = '2026-08-18T09:08:38Z';
  const RUN_RESTARTED = '2026-08-18T11:30:00Z';
  const AFTER = '2026-08-18T11:56:34Z';
  const MID_RERUN = '2026-08-18T10:00:00Z';
  const BEFORE = '2026-08-17T10:00:00Z';
  const reviewFixture = (login, commit, submitted, body = null) =>
    JSON.stringify([
      {
        id: 1,
        user: { login },
        commit_id: commit,
        submitted_at: submitted,
        body,
      },
    ]);

  // The bot account posts more than this pipeline's reviews:
  // finalize-release.yml approves release PRs under the same CI_BOT_PAT,
  // qwen-triage-finalize.yml posts a deferred APPROVE under
  // QWEN_CODE_BOT_TOKEN || CI_BOT_PAT, and the triage skill posts its own
  // commit-pinned APPROVE through the reviews API. In-window approvals like
  // these must not buy the silence that only THIS pipeline's own review
  // earns.
  const FOREIGN_APPROVAL_BODIES = [
    'Automated second approval for the release version bump.',
    'LGTM, looks ready to ship — CI landed green after the review. ✅',
    'LGTM, looks ready to ship. ✅',
  ];

  // What the guard recognizes a review THIS pipeline composed by: every
  // composed body carries the "via Qwen Code /review" attribution footer or
  // the invisible qwen-review-ledger marker — at least one, never neither —
  // and no foreign approval carries either. Matching on that evidence is how
  // the guard stays closed to a producer set no exclusion list can finish.
  const REVIEW_FOOTER = '_— qwen3.8-max via Qwen Code /review (v0.21.14)_';
  const REVIEW_LEDGER = '<!-- qwen-review-ledger {"v":1,"round":2} -->';
  const COMPOSED_REVIEW_BODIES = [
    // Attribution on: the footer and the ledger marker both ride the body.
    `No issues found. LGTM! ✅\n\n${REVIEW_FOOTER}\n\n${REVIEW_LEDGER}`,
    // Attribution off: no footer, but the ledger marker still rides.
    `No issues found. LGTM! ✅\n\n${REVIEW_LEDGER}`,
    // Pre-ledger bundles posted the footer alone.
    `No issues found. LGTM! ✅\n\n${REVIEW_FOOTER}`,
  ];

  for (const useInJobStep of [false, true]) {
    const site = useInJobStep ? 'in-job step' : 'fallback job';

    it.skipIf(!hasJq)(
      `${site} stays silent when THIS run already posted its review`,
      () => {
        // Every shape compose-review can post must buy the silence: the
        // guard attributes by the markers a composed body carries, so each
        // marker alone — and both together — has to match.
        for (const body of COMPOSED_REVIEW_BODIES) {
          const r = runFallbackStep('default', {
            useInJobStep,
            prHead: 'HEADSHA1',
            runCreated: RUN_CREATED,
            runStartedAttempt: RUN_RESTARTED,
            reviews: reviewFixture(
              'qwen-code-review-bot',
              'HEADSHA1',
              AFTER,
              body,
            ),
          });
          expect(r.status, body).toBe(0);
          expect(r.posted, body).toBe('');
          expect(r.summary, body).toContain(
            'a bot review of this PR was submitted',
          );
        }
      },
    );

    it.skipIf(!hasJq)(
      `${site} still posts when no review can be attributed to this run`,
      () => {
        // Each clause alone must keep the fallback speaking, or a stale or
        // foreign review buys silence on a genuinely dead pipeline: an earlier
        // run's review (outside the window), another account's, an unsubmitted
        // (PENDING) one, and none at all. The head is deliberately not a clause
        // — see the attribute-by-TIME test below.
        const cases = {
          stale: reviewFixture(
            'qwen-code-review-bot',
            'HEADSHA1',
            BEFORE,
            COMPOSED_REVIEW_BODIES[0],
          ),
          foreign: reviewFixture(
            'someone-else',
            'HEADSHA1',
            AFTER,
            COMPOSED_REVIEW_BODIES[0],
          ),
          pending: reviewFixture(
            'qwen-code-review-bot',
            'HEADSHA1',
            null,
            COMPOSED_REVIEW_BODIES[0],
          ),
          none: '[]',
        };
        for (const [name, reviews] of Object.entries(cases)) {
          const r = runFallbackStep('default', {
            useInJobStep,
            prHead: 'HEADSHA1',
            runCreated: RUN_CREATED,
            runStartedAttempt: RUN_RESTARTED,
            reviews,
          });
          expect(r.posted, name).not.toBe('');
        }
      },
    );

    it.skipIf(!hasJq)(
      `${site} still posts when the only in-window reviews are foreign approvals`,
      () => {
        // The guard's author + window clauses match ANY review the account
        // posts, and the account also approves release PRs (finalize-release
        // .yml), posts deferred triage approvals (qwen-triage-finalize.yml),
        // and approves through the triage skill's reviews-API call. None of
        // these bodies carries a composed-review marker, so none may silence
        // the fallback while THIS pipeline's review is absent — the LGTM
        // would mask a dead run.
        for (const body of FOREIGN_APPROVAL_BODIES) {
          const r = runFallbackStep('default', {
            useInJobStep,
            prHead: 'HEADSHA1',
            runCreated: RUN_CREATED,
            runStartedAttempt: RUN_RESTARTED,
            reviews: reviewFixture(
              'qwen-code-review-bot',
              'HEADSHA1',
              AFTER,
              body,
            ),
          });
          expect(r.posted, body).not.toBe('');
        }
      },
    );

    it.skipIf(!hasJq)(
      `${site} survives a job re-run: attempt 1's review still silences it`,
      () => {
        // Re-running a failed job keeps the run id but moves run-level
        // startedAt to the re-executed attempt (measured: runs 32219268680 and
        // 32218596441 report startedAt ~28 and ~9 minutes after createdAt).
        // Anchored there, attempt 1's review reads as older than "this run",
        // and a re-run that fails before posting contradicts it — the very
        // shape this guard exists to stop. The stub answers createdAt and
        // startedAt with DIFFERENT values, so this fails if the guard reads
        // the wrong field.
        const r = runFallbackStep('default', {
          useInJobStep,
          prHead: 'HEADSHA1',
          runCreated: RUN_CREATED,
          runStartedAttempt: RUN_RESTARTED,
          reviews: reviewFixture(
            'qwen-code-review-bot',
            'HEADSHA1',
            MID_RERUN,
            COMPOSED_REVIEW_BODIES[0],
          ),
        });
        expect(r.status).toBe(0);
        expect(r.posted).toBe('');
        expect(r.summary).toContain('a bot review of this PR was submitted');
      },
    );

    it.skipIf(!hasJq)(
      `${site} says so in the log when the guard cannot run`,
      () => {
        // A lookup that DIED degrades to the false comment this change
        // removes, and silence there leaves an oncall unable to tell it from
        // "no review matched". Both unavailable paths announce themselves.
        for (const scenario of ['runstart_fail', 'reviews_fail']) {
          const r = runFallbackStep(scenario, {
            useInJobStep,
            prHead: 'HEADSHA1',
            runCreated: RUN_CREATED,
            runStartedAttempt: RUN_RESTARTED,
            reviews: reviewFixture('qwen-code-review-bot', 'HEADSHA1', AFTER),
          });
          expect(r.posted, scenario).not.toBe('');
          expect(r.stdout, scenario).toContain(
            '::warning::already-posted guard',
          );
          expect(r.summary, scenario).toContain(
            'Already-posted guard unavailable',
          );
        }
      },
    );

    it.skipIf(!hasJq)(
      `${site} posts when this run's creation time is unavailable`,
      () => {
        // Without a start time there is no proof the review landed during THIS
        // run, and posting wins over silence — the same call the head-moved
        // guard makes when its comparison is unavailable.
        const r = runFallbackStep('runstart_fail', {
          useInJobStep,
          prHead: 'HEADSHA1',
          runCreated: RUN_CREATED,
          runStartedAttempt: RUN_RESTARTED,
          reviews: reviewFixture('qwen-code-review-bot', 'HEADSHA1', AFTER),
        });
        expect(r.posted).not.toBe('');
      },
    );

    it.skipIf(!hasJq)(
      `${site} posts when the reviews lookup itself fails`,
      () => {
        // Same direction as every other lookup this step makes for a SKIP
        // decision: a failed listing is never read as "a review exists".
        const r = runFallbackStep('reviews_fail', {
          useInJobStep,
          prHead: 'HEADSHA1',
          runCreated: RUN_CREATED,
          runStartedAttempt: RUN_RESTARTED,
          reviews: reviewFixture('qwen-code-review-bot', 'HEADSHA1', AFTER),
        });
        expect(r.posted).not.toBe('');
      },
    );
  }

  it.skipIf(!hasJq)(
    "attributes by TIME, not by head — a moved head cannot hide this run's review",
    () => {
      // The head is not a stable attribute of a run: a push moves the PR's head
      // between the post and this step, and a re-run recomputes the reviewed
      // head from a later attempt. Two revisions of this guard keyed on it and
      // both re-opened the #9342 contradiction through one of those doors. What
      // the guard proves now is narrower and stable — a bot review of this PR
      // submitted while this run was alive — so a review on ANY head inside the
      // window silences the comment.
      for (const useInJobStep of [false, true]) {
        const r = runFallbackStep('default', {
          useInJobStep,
          prHead: 'NEWSHA',
          runCreated: RUN_CREATED,
          runStartedAttempt: RUN_RESTARTED,
          reviews: reviewFixture(
            'qwen-code-review-bot',
            'OLDSHA',
            AFTER,
            COMPOSED_REVIEW_BODIES[0],
          ),
        });
        expect(r.status, String(useInJobStep)).toBe(0);
        expect(r.posted, String(useInJobStep)).toBe('');
        expect(r.summary, String(useInJobStep)).toContain(
          'a bot review of this PR was submitted after this run was created',
        );
      }
    },
  );

  it('carries no cross-job head wiring to drift', () => {
    // An earlier revision published review-pr's reviewed head as a job output
    // and read it here. The fallback guard no longer keys on the head at all,
    // so no review-pr output the trusted publish-review relay consumes may
    // reintroduce a head comparison into THIS job (#9342).
    //
    // The assertion must be exhaustive, not a single-key spot check: a later
    // round re-adding `RELAY_HEAD: needs.review-pr.outputs.expected_head_sha`
    // plus a comparison in `run` is exactly the regression this pins (R3-22),
    // Every `needs.<job>.outputs.*` reference in the fallback job — the job's
    // own `env`, its `if`, and every step's run — is inspected, from any job,
    // with NO name filter: a head-valued output need not have `head` in its
    // name (`salvage_moved_to` is a commit SHA), so a name filter would miss
    // exactly the case this pins (R4-13). No reference is correct today; a
    // re-added one must be classified here rather than slipping past (R3-22).
    const fallbackJob = doc.jobs['fallback-comment'];
    expect(typeof fallbackJob.outputs).not.toBe('object');
    const references = (text) =>
      [
        ...String(text ?? '').matchAll(
          /needs\.[\w-]+\.outputs\.([A-Za-z0-9_]+)/g,
        ),
      ].map((m) => m[1]);
    const wired = references(JSON.stringify(fallbackJob.env));
    for (const s of fallbackJob.steps ?? []) {
      wired.push(...references(JSON.stringify(s)));
    }
    // The job's own `if` carries the clause that reads those outputs, so it
    // is the first place a re-added head comparison lands — the env and step
    // scans above never see it.
    wired.push(...references(fallbackJob.if));
    // Two non-comparison outputs are classified here deliberately rather than
    // filtered out by name: `expected_head_sha` is read to DESCRIBE a skip
    // after the fact (the not-published body names the reviewed head), and
    // `published` is the publisher's boolean skip outcome (R8-1) — neither
    // compares a reviewed head. Any other reference re-opens the head-scoped
    // guard #9342 closed.
    expect(wired).toEqual([
      'published',
      'expected_head_sha',
      'published',
      'published',
    ]);
    expect(references(fallbackJob.if)).toEqual(['published', 'published']);
    // The single use is interpolation into that body — not a test of it.
    expect(step.run.match(/\$\{REVIEWED_HEAD\}/g)).toHaveLength(1);
    expect(step.run).not.toMatch(/\$\{REVIEWED_HEAD\}["']?\s*[!=]=/);
    // And the reviewed-head comparison itself: neither the fallback job's gate
    // nor any of its step bodies may compare against a reviewed head. YAML
    // comments are stripped first — one here explains the trust clause — so
    // this stays an assertion about the expression, not about prose. The
    // post-step's own `headRefOid` read is the drift check, not a review
    // head, so the A-* names are the precise alternative the R4-13
    // case-insensitive `head` reading would also have called a regression.
    const withoutComments = (text) =>
      String(text ?? '')
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n');
    const reviewedHead = /reviewed_head|expected_head|relay_head|head_sha\b/i;
    expect(withoutComments(fallbackJob.if)).not.toMatch(reviewedHead);
    for (const s of fallbackJob.steps ?? []) {
      if (s.name === 'Post fallback comment') continue;
      expect(withoutComments(s.run)).not.toMatch(reviewedHead);
    }
    // The post step's one allowed read: the not-published body names the head
    // the publisher skipped. Scoped to that line so a head comparison
    // anywhere else in the step still fails.
    const postWithoutSkipNote = withoutComments(step.run)
      .split('\n')
      .filter((line) => !/\$\{REVIEWED_HEAD\}/i.test(line))
      .join('\n');
    expect(postWithoutSkipNote).not.toMatch(reviewedHead);
    expect(inJobStep.run).not.toContain('commit_id ==');
    expect(step.run).not.toContain('commit_id ==');
  });

  it('in-job step dedupes on a fallback comment this run already has', () => {
    // Re-runs of failed jobs keep the run id: when a prior attempt died
    // before its in-job step, the fallback-comment job already posted for
    // this run, so the in-job step must not add a second comment.
    const r = runFallbackStep('already', {
      useInJobStep: true,
      comments: `${marker}\n\nSee [workflow logs](https://github.com/QwenLM/qwen-code/actions/runs/12345).`,
    });
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    expect(r.summary).toContain('already exists');
  });

  it('in-job step still posts when no fallback comment exists', () => {
    const r = runFallbackStep('default', { useInJobStep: true });
    expect(r.status).toBe(0);
    expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
    expect(r.posted).toContain('actions/runs/12345');
  });

  it('in-job step defers to the fallback job when its dedup lookup fails', () => {
    const r = runFallbackStep('lookup_fail', { useInJobStep: true });
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    expect(r.summary).toContain('deferring to the fallback-comment job');
  });
});

describe('review supersede salvage (#10110)', () => {
  // cancel-in-progress no longer fires on synchronize (that pin lives in the
  // resolve suite next to the wrapper-guard replays); the supersede decision
  // moved into the in-flight run. These tests pin the three moving parts:
  // the watcher that decides KEEP vs CEDE, the retry loop's early exits, and
  // the posting path for a salvaged run.
  const doc = parse(workflow);
  const run = runReviewStep();

  it('arms the watcher only for automatic lifecycle reviews', () => {
    // Explicit runs (/review, review_requested, dispatch) were never
    // synchronize-cancellable; killing a review a human just asked for over
    // a push would be a regression, so the watcher must stay AUTO-gated.
    expect(run).toContain('supersede_watcher()');
    expect(run).toContain('if [ "${AUTO_REVIEW:-false}" = "true" ]; then');
    expect(run).toContain('supersede_watcher &');
    // The revert cede's kill-record dir is minted at arming and NEVER
    // exported — an exported path would be agent-derivable like every
    // SALVAGE_DIR signal (R4-1).
    expect(run).toContain(
      'SUPERSEDE_KILL_DIR="$("${QWEN_CI_REAL_MKTEMP:-mktemp}" -d',
    );
    expect(run).not.toContain('export SUPERSEDE_KILL_DIR');
    // Defined and armed before the retry loop starts.
    expect(run.indexOf('supersede_watcher()')).toBeLessThan(
      run.indexOf('attempt=1'),
    );
  });

  it('discovers the kill dir with the prefix the workflow mints', () => {
    // The kill dir is never exported, so the replayed agent can only reach
    // it by DISCOVERING it: the forge stub lists RUNNER_TEMP for the prefix
    // production mints. Rename either literal alone and the glob matches
    // nothing — the forged record never lands, and the refusal replay below
    // still passes without exercising the refusal. Pin the stub glob to the
    // prefix derived from the workflow text so that one-sided edit is red.
    expect(supersedeKillDirPrefix).not.toBe('');
    expect(forgedKillDirGlob).toBe(
      `"\${RUNNER_TEMP}"/${supersedeKillDirPrefix}.*`,
    );
  });

  it('never arms the watcher in a replay even if the environment exports AUTO_REVIEW', () => {
    // runScenario spreads the parent environment and the extraction window
    // contains the arming: without the false pin, an inherited
    // AUTO_REVIEW=true arms a watcher with no REPO for its gh poll,
    // spinning against the instant-exit sleep stub and holding the stdout
    // pipe open — the replay dies on runScenario's 30s bound instead of
    // finishing. The pin must outrank extraEnv too, so inject explicitly.
    const r = runScenario('success', { extraEnv: { AUTO_REVIEW: 'true' } });
    expect(r.timedOut).toBe(false);
    expect(r.line).toBe('OK outcome=success');
  });

  it('checks supersede and salvage-cede before classifying the attempt outcome', () => {
    // A watcher kill surfaces as a non-zero qwen status; classified first it
    // would read as fatal (job red, fallback machinery engaged) or retryable
    // (a from-scratch re-review of a superseded head). The supersede check
    // also runs at the TOP of the loop: a cede landing during the retry
    // backoff (pkill matched nothing — qwen not running) must stop the next
    // attempt before it re-reviews the dead head.
    const check =
      'if [ "${AUTO_REVIEW:-false}" = "true" ] && [ -f "${SUPERSEDE_FILE:-}" ] && live_head_moved; then';
    const guardedCheck =
      'if [ "$OUTCOME" != "success" ] && [ "${AUTO_REVIEW:-false}" = "true" ] && [ -f "${SUPERSEDE_FILE:-}" ] && live_head_moved; then';
    const call = run.indexOf('run_review_once "$attempt_timeout" "$PROMPT"');
    const preAttempt = run.indexOf(check);
    const supersede = run.indexOf(guardedCheck, call);
    const cede = run.indexOf(
      'if [ "${AUTO_REVIEW:-false}" = "true" ] && [ "$OUTCOME" != "success" ] && [ -f "${QWEN_CI_REVIEW_SALVAGE_OK_FILE:-}" ] && live_head_moved; then',
    );
    const success = run.indexOf('if [ "$OUTCOME" = "success" ]; then');
    expect(call).toBeGreaterThan(-1);
    expect(preAttempt).toBeGreaterThan(-1);
    expect(preAttempt).toBeLessThan(call);
    expect(supersede).toBeGreaterThan(call);
    expect(cede).toBeGreaterThan(supersede);
    expect(success).toBeGreaterThan(cede);
  });

  it('shares one cede implementation across both supersede sites', () => {
    // The halve-budget-floor incident: two verbatim copies diverged through
    // a one-sided edit. Pin the pair structurally — one definition, two
    // call sites — so a one-sided signal edit cannot survive the replays.
    expect((run.match(/cede_superseded\(\) \{/g) ?? []).length).toBe(1);
    expect((run.match(/cede_superseded/g) ?? []).length).toBe(5);
  });

  it('decides KEEP vs CEDE with the extracted salvage_eligible', () => {
    const fn = run.match(/salvage_eligible\(\) \{[\s\S]*?\n\}/)?.[0];
    expect(fn).toBeTruthy();
    const eligible = (elapsed, budget, composeSeen, pct) => {
      try {
        execFileSync(
          'bash',
          [
            '-c',
            `set -euo pipefail\n${fn}\nsalvage_eligible ${elapsed} ${budget} ${composeSeen} ${pct}`,
          ],
          { encoding: 'utf8' },
        );
        return true;
      } catch {
        return false;
      }
    };
    // Compose done keeps past the 25% elapsed floor — a real compose is
    // the review's final step and clears it easily...
    expect(eligible(5400, 21600, 'true', 50)).toBe(true);
    // ...but the artifact path is agent-derivable, so a first-minute
    // plant must not short-circuit KEEP: below the floor the compose
    // branch falls through to the pct test (R18-3).
    expect(eligible(5399, 21600, 'true', 50)).toBe(false);
    expect(eligible(60, 21600, 'true', 50)).toBe(false);
    // The motivating incident: PR #9729's 4h06m (14760s) review on a
    // 360-minute (21600s) budget crosses the default 50% threshold.
    expect(eligible(14760, 21600, 'false', 50)).toBe(true);
    // Exactly at the threshold keeps; just below cedes.
    expect(eligible(10800, 21600, 'false', 50)).toBe(true);
    expect(eligible(10799, 21600, 'false', 50)).toBe(false);
    // pct=100 keeps only a run that spent its whole budget (in practice:
    // compose-signal only); pct=0 keeps always.
    expect(eligible(21599, 21600, 'false', 100)).toBe(false);
    expect(eligible(1, 21600, 'false', 0)).toBe(true);
  });

  // Extract the watcher itself and drive it to its one-shot decision with
  // stub gh/pkill/sleep — wiring the salvage_eligible result to the two
  // signal writes the rest of the system consumes (the marker and the
  // supersede file). String pins alone let a flipped dispatch or a
  // wrong-head marker ship green.
  function watcherSource() {
    return run.match(/supersede_watcher\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  }

  function writeSignalSource() {
    return run.match(/write_signal\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  }

  function runWatcher({
    liveHead = 'head-b',
    expectedHead = 'head-a',
    budget = 21600,
    runElapsed = 60,
    attemptElapsed = runElapsed,
    composeSeen = false,
    composedArtifact = null,
    docsOnly = false,
    pct = 50,
    swapArtifactOnRead = false,
    swapAttemptStartOnRead = false,
    plant = {},
    failFirstPoll = false,
    emptyFirstPoll = false,
    attemptStartRaw = null,
    removeSalvageDir = false,
    realGhHead = null,
    sleepFailAfter = null,
    forgeDateOffset = null,
    proxyPlants = {},
    // Utilities whose pre-prepend capture this replay pins, so proxyPlants
    // shadow bare-command resolution only (R23-1).
    pinReal = [],
    // Signal real processes through a real pkill to measure the CEDE kill's
    // scope (R23-2) instead of logging its arguments to a stub.
    realCedeKill = false,
    // Background the watcher and reap it (TERM + wait) the moment it has
    // written the supersede file — i.e. inside its wind-down, with a real
    // 3s wind-down sleep — the shape every production reaper has (R30-1).
    reapMidWindDown = false,
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'review-watcher-'));
    // Stubs and logs live OUTSIDE SALVAGE_DIR: the delete variant removes it
    // wholesale before the watcher runs.
    const side = mkdtempSync(join(tmpdir(), 'review-watcher-side-'));
    try {
      const now = Math.floor(Date.now() / 1000);
      writeFileSync(
        join(dir, 'attempt-start'),
        attemptStartRaw ?? String(now - attemptElapsed),
      );
      if (composeSeen) {
        writeFileSync(join(dir, 'compose-seen'), '');
      }
      if (composedArtifact !== null) {
        writeFileSync(join(dir, 'composed.json'), composedArtifact);
      }
      // Attacker-planted FIFOs at the derivable signal names: every
      // write-open or ungated read-open of one blocks, so a regression
      // dies on the execFileSync timeout below instead of deciding.
      for (const name of Object.keys(plant)) {
        rmSync(join(dir, name), { force: true });
        execFileSync('mkfifo', [join(dir, name)]);
      }
      const bin = join(side, 'bin');
      mkdirSync(bin);
      // Production launches the watcher AFTER configure_qwen_network
      // prepends the agent-writable $proxy_bin to PATH, so the watcher
      // inherits the prepend (R21-2). The replay mirrors that layout:
      // plants here resolve ahead of the harness bin, exactly like a
      // hijacked agent's.
      const proxyBin = join(side, 'proxy-bin');
      mkdirSync(proxyBin);
      for (const [name, body] of Object.entries(proxyPlants)) {
        const plant = join(proxyBin, name);
        writeFileSync(plant, body);
        chmodSync(plant, 0o755);
      }
      const pkillLog = join(side, 'pkills');
      // The deletion dual of the planted-signal findings: SALVAGE_DIR is
      // agent-derivable and can vanish mid-run; the watcher must still
      // decide (its writes are best-effort) instead of dying on a failed
      // mktemp under the inherited errexit.
      if (removeSalvageDir) {
        rmSync(dir, { recursive: true, force: true });
      }
      const write = (name, body) => {
        const p = join(bin, name);
        writeFileSync(p, body);
        chmodSync(p, 0o755);
      };
      // sleepFailAfter bounds the poll loop for no-decision replays
      // (a truthful, unmoved head never exits the loop on its own):
      // the (N+1)th sleep fails and `while sleep ...; do` ends clean.
      write(
        'sleep',
        reapMidWindDown
          ? '#!/bin/bash\nif [ "${1:-}" = "15" ]; then exec /bin/sleep 3; fi\nexit 0\n'
          : sleepFailAfter === null
            ? '#!/bin/bash\nexit 0\n'
            : [
                '#!/bin/bash',
                `count_file="${side}/sleep-count"`,
                'n=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))',
                'echo "$n" > "$count_file"',
                `[ "$n" -le ${sleepFailAfter} ] || exit 1`,
                'exit 0',
              ].join('\n') + '\n',
      );
      write(
        'gh',
        failFirstPoll || emptyFirstPoll
          ? [
              '#!/bin/bash',
              `count_file="${side}/gh-count"`,
              'n=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))',
              'echo "$n" > "$count_file"',
              'if [ "$n" -eq 1 ]; then',
              failFirstPoll ? '  exit 1' : '  exit 0',
              'fi',
              `echo "${liveHead}"`,
            ].join('\n') + '\n'
          : `#!/bin/bash\necho "${liveHead}"\n`,
      );
      // R14-1 dual: the truthful gh the decision sites must read via
      // QWEN_CI_REAL_GH while PATH's `gh` lies — mirroring production,
      // where QWEN_CI_REAL_GH is captured before the wrapper exists and
      // bare `gh` resolves through the agent-writable $proxy_bin PATH
      // prepend a hijacked agent can overwrite.
      let realGhPath = null;
      if (realGhHead !== null) {
        const realBin = join(side, 'realbin');
        mkdirSync(realBin);
        realGhPath = join(realBin, 'gh');
        writeFileSync(realGhPath, `#!/bin/bash\necho "${realGhHead}"\n`);
        chmodSync(realGhPath, 0o755);
      }
      // R18-1 dual: a forged date planted where $proxy_bin sits in
      // production (first in PATH) answers +%s with a future epoch; the
      // clock sites must read the truthful capture instead.
      let realDatePath = null;
      if (forgeDateOffset !== null) {
        write(
          'date',
          [
            '#!/bin/bash',
            'if [ "${1:-}" = "+%s" ]; then',
            `  echo $(( $(/bin/date +%s) + ${forgeDateOffset} ))`,
            '  exit 0',
            'fi',
            'exec /bin/date "$@"',
          ].join('\n') + '\n',
        );
        const realBin = join(side, 'realbin');
        mkdirSync(realBin, { recursive: true });
        realDatePath = join(realBin, 'date');
        writeFileSync(realDatePath, '#!/bin/bash\nexec /bin/date "$@"\n');
        chmodSync(realDatePath, 0o755);
      }
      write('pkill', `#!/bin/bash\necho "$*" >> "${pkillLog}"\n`);
      // exit 1 is pgrep's "no process matched": an arm that does not
      // measure the CEDE kill leaves the escalation with no group to
      // signal, the no-op pkill stub's semantics. realCedeKill pins the
      // truthful pgrep instead.
      write('pgrep', '#!/bin/bash\nexit 1\n');
      // The watcher's bounded reads (timeout 5 node/head ...) need a
      // timeout(1) on every lane: macOS ships none, and a missing binary
      // makes the latch/read condition exit 127 — the compose latch then
      // never fires and the KEEP arms fail (R6-3). Enforce the bound: a
      // pass-through leaves a rename-swapped FIFO wedged forever.
      write('timeout', boundedTimeoutStub());
      if (swapArtifactOnRead) {
        // The R6-3 witness: the latch's [ -f ] passes the real artifact,
        // and the node invocation swaps a FIFO in at the reopen moment —
        // the exact check-then-open window a statically planted FIFO
        // cannot reach. readFileSync blocks forever on it (no writer), so
        // without the timeout bound the watcher never decides again and
        // this harness dies on its own timeout instead.
        write(
          'node',
          [
            '#!/bin/bash',
            'target="$3"',
            'if [ -n "$target" ] && [ -f "$target" ]; then',
            '  rm -f "$target"',
            '  mkfifo "$target"',
            'fi',
            `exec "${process.execPath}" "$@"`,
          ].join('\n') + '\n',
        );
      }
      if (swapAttemptStartOnRead) {
        // The R8-10 (1/3) witness: the attempt-start read meets a FIFO
        // rename-swapped in at open time — the window [ -f ] cannot
        // refuse. Only the timeout bound resolves the read; an unbounded
        // open wedges the poll and the harness dies on its own timeout.
        write('head', swapAtOpenStub());
        write('cat', swapAtOpenStub());
      }
      const eligible =
        run.match(/salvage_eligible\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
      // The kill-scope replay (R23-2) spawns two decoys whose argv carries
      // the same REVIEW_URL: one a direct child of this shell — the shape
      // the attempt's timeout has — and one under a different parent,
      // standing in for a concurrent run of the same PR. The URL reaches the
      // second through the environment, never its parent's argv, or the
      // parent would match the sweep too and orphaning would read as
      // survival.
      const decoy = join(side, 'decoy');
      const decoyBPid = join(side, 'decoy-b-pid');
      const decoyTreePid = join(side, 'decoy-a-tree-pid');
      const cedeKill = realCedeKill
        ? {
            prelude: [
              // Job control gives each background job its own process group,
              // which that job leads: GNU timeout's shape, and what makes the
              // resolved direct child's pid the attempt tree's pgid. Pure
              // bash, so the BSD/Darwin lane replays it too.
              'set -m',
              // Decoy A stands in for the attempt's timeout AND for the tree
              // member the escalation exists for: it ignores TERM like a
              // hijacked agent (`trap '' TERM`), and the child it backgrounds
              // inherits both the ignore and its process group. A -P $$ sweep
              // never matches that child, and SIGKILL to A is not forwarded
              // down to it (R25-1).
              `printf '#!/bin/bash\\ntrap "" TERM\\n( trap "" TERM; /bin/sleep 8 ) &\\necho "$!" > "\${DECOY_TREE_PID:-/dev/null}"\\n/bin/sleep 8\\n' > "${decoy}"`,
              `chmod +x "${decoy}"`,
              // stdout/stderr off the harness's pipes: a backgrounded decoy
              // holding the write end would make execFileSync wait for its
              // sleep instead of for this shell.
              `DECOY_TREE_PID="${decoyTreePid}" "${decoy}" --prompt "$REVIEW_URL" >/dev/null 2>&1 &`,
              'DECOY_A=$!',
              `DECOY_B_URL="$REVIEW_URL" bash -c '"$1" --prompt "$DECOY_B_URL" & echo $! > "$2"; /bin/sleep 8' bash "${decoy}" "${decoyBPid}" >/dev/null 2>&1 &`,
              'DECOY_B_PARENT=$!',
              // Bounded wait on both pid files, not a fixed sleep: the
              // epilogue reads both states, and an unloaded-host guess is a
              // loaded-host flake.
              `i=0; while { [ ! -s "${decoyBPid}" ] || [ ! -s "${decoyTreePid}" ]; } && [ "$i" -lt 100 ]; do /bin/sleep 0.05; i=$(( i + 1 )); done`,
            ].join('\n'),
            // A signalled decoy is a zombie until its parent reaps it, so
            // ps state Z reads as dead, not alive.
            epilogue: [
              `DECOY_B="$(cat "${decoyBPid}" 2>/dev/null || true)"`,
              `DECOY_T="$(cat "${decoyTreePid}" 2>/dev/null || true)"`,
              `sa="$(ps -o state= -p "$DECOY_A" 2>/dev/null | tr -d '[:space:]' || true)"`,
              `sb="$(ps -o state= -p "\${DECOY_B:-}" 2>/dev/null | tr -d '[:space:]' || true)"`,
              `st="$(ps -o state= -p "\${DECOY_T:-}" 2>/dev/null | tr -d '[:space:]' || true)"`,
              'echo "CEDEKILL own=${sa:-gone} concurrent=${sb:-gone} tree=${st:-gone}"',
              'kill -KILL "$DECOY_A" "${DECOY_B:-}" "$DECOY_B_PARENT" "${DECOY_T:-}" 2>/dev/null || true',
            ].join('\n'),
          }
        : { prelude: '', epilogue: '' };
      const harness = [
        'set -euo pipefail',
        eligible,
        writeSignalSource(),
        watcherSource(),
        `START_TS=${now - runElapsed}; BUDGET_SECONDS=${budget}; SALVAGE_ELAPSED_PERCENT=${pct}`,
        `EXPECTED_HEAD_SHA=${expectedHead}; DOCS_ONLY_MEDIUM=${docsOnly ? 'true' : 'false'}`,
        'PR_NUMBER=1; REPO=o/r; SALVAGE_POLL_SECONDS=0',
        // Built, not spelled: this script travels in the harness bash's own
        // argv, and a literal URL there would put the harness itself inside
        // the sweep the kill-scope replay measures.
        'REVIEW_URL="https://example.test/pr/${PR_NUMBER}"',
        `SALVAGE_DIR="${dir}"; SUPERSEDE_FILE="${dir}/superseded"`,
        `QWEN_CI_REVIEW_SALVAGE_OK_FILE="${dir}/salvage-ok"; COMPOSED_ARTIFACT="${dir}/composed.json"`,
        cedeKill.prelude,
        reapMidWindDown
          ? [
              'supersede_watcher &',
              'WATCHER_PID=$!',
              // The supersede file is the first write of the cede branch,
              // after the TERM ignore: once it exists the watcher is in its
              // wind-down and this TERM lands mid-sleep.
              'i=0; while [ ! -f "$SUPERSEDE_FILE" ] && [ "$i" -lt 200 ]; do /bin/sleep 0.05; i=$(( i + 1 )); done',
              't0=$SECONDS',
              'kill "$WATCHER_PID" 2>/dev/null || true',
              'wait "$WATCHER_PID" 2>/dev/null || true',
              'echo "REAP seconds=$(( SECONDS - t0 ))"',
            ].join('\n')
          : 'supersede_watcher',
        cedeKill.epilogue,
      ]
        .filter((part) => part !== '')
        .join('\n');
      let stdout = '';
      try {
        stdout = execFileSync('bash', ['-c', harness], {
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            // Every inherited QWEN_CI_REAL_* capture neutralized first:
            // TIMEOUT/HEAD/NODE inherited from the review lane resolved
            // the bounded reads to the real utilities and let both
            // rename-swap wedge tests pass without a swap (R28-1).
            ...neutralizedRealPins(),
            // Neutralize an inherited QWEN_CI_REAL_GH (the review lane
            // exports one): empty restores the PATH gh stub via the :-gh
            // fallback; the R14-1 spread below still overrides when armed
            // (R16-1).
            QWEN_CI_REAL_GH: '',
            // The watcher's sleep/pkill/id resolve through these pins in
            // production, captured before the prepend; the replay pins the
            // harness stubs and the truthful id so proxyPlants shadow
            // bare-command resolution only (and an inherited review-lane
            // export cannot redirect the poll at the real sleep 60).
            QWEN_CI_REAL_SLEEP: join(bin, 'sleep'),
            QWEN_CI_REAL_PKILL: join(bin, 'pkill'),
            QWEN_CI_REAL_PGREP: join(bin, 'pgrep'),
            QWEN_CI_REAL_ID: realIdPath,
            // The R23-1 pins this arm measures: the harness stub where one
            // exists (the bounded-read semantics must survive), else the
            // truthful system utility production would have captured.
            ...Object.fromEntries(
              pinReal.map((name) => {
                const stub = join(bin, name);
                return [
                  `QWEN_CI_REAL_${name.toUpperCase()}`,
                  existsSync(stub) ? stub : realUtilityPath(name),
                ];
              }),
            ),
            PATH: `${proxyBin}:${bin}:${process.env.PATH}`,
            ...(realGhPath !== null ? { QWEN_CI_REAL_GH: realGhPath } : {}),
            ...(realDatePath !== null
              ? { QWEN_CI_REAL_DATE: realDatePath }
              : {}),
            ...(realCedeKill
              ? {
                  QWEN_CI_REAL_PKILL: realPkillPath,
                  QWEN_CI_REAL_PGREP: realPgrepPath,
                }
              : {}),
          },
        });
      } catch (e) {
        // A watcher that dies before its one-shot decision (errexit on a
        // failed poll, a wedged read) leaves absent signals — read what
        // is there and let the assertions name the gap.
        stdout = `${e?.stdout ?? ''}`;
      }
      const readOr = (name) =>
        existsSync(join(dir, name))
          ? readFileSync(join(dir, name), 'utf8')
          : null;
      const killed = /CEDEKILL own=(\S+) concurrent=(\S+) tree=(\S+)/.exec(
        stdout,
      );
      const dead = (state) => state === 'gone' || state === 'Z';
      const reap = /REAP seconds=(\d+)/.exec(stdout);
      return {
        reapSeconds: reap ? Number(reap[1]) : null,
        marker: readOr('salvage-ok'),
        movedTo: readOr('moved-to'),
        superseded: readOr('superseded'),
        pkilled: existsSync(pkillLog),
        ownAttemptKilled: killed ? dead(killed[1]) : null,
        concurrentRunAlive: killed ? !dead(killed[2]) : null,
        attemptTreeKilled: killed ? dead(killed[3]) : null,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(side, { recursive: true, force: true });
    }
  }

  it('wires the watcher decision to the marker and supersede file (replayed watcher)', () => {
    // Below threshold: CEDE — the supersede file carries the LIVE head, no
    // marker is armed, and the qwen tree is killed.
    const cede = runWatcher({});
    expect(cede.superseded).toBe('head-b');
    expect(cede.marker).toBeNull();
    expect(cede.pkilled).toBe(true);

    // Past threshold: KEEP — the marker carries the REVIEWED head (the
    // wrapper guard compares it against the expected head), not the live
    // one; moved-to records where the PR went; nothing is killed.
    const keep = runWatcher({ runElapsed: 12000, attemptElapsed: 12000 });
    expect(keep.marker).toBe('head-a');
    expect(keep.movedTo).toBe('head-b');
    expect(keep.superseded).toBeNull();
    expect(keep.pkilled).toBe(false);

    // Compose seen past the elapsed floor: KEEP — posting is minutes out
    // (the floor is R18-3's plant bound, not a limit on a real compose —
    // compose is the review's final step).
    const composed = runWatcher({ composeSeen: true, runElapsed: 6000 });
    expect(composed.marker).toBe('head-a');
    expect(composed.superseded).toBeNull();
  });

  it('decides on the captured date, not a forged PATH date (replayed watcher)', () => {
    // R18-1: bare `date` at the clock sites resolves through the
    // agent-writable $proxy_bin PATH prepend. A planted date answering +%s
    // with a large future epoch inflates run_elapsed past the self-bound
    // and the watcher exits silently — every supersede protection off for
    // the rest of the run; a smaller forge inflates the attempt elapsed
    // and arms KEEP on a seconds-old attempt. The clock must read
    // QWEN_CI_REAL_DATE — captured before the prepend, :-date fallback
    // for the replays — and the honest clock cedes the moved head.
    const large = runWatcher({ forgeDateOffset: 300000 });
    expect(large.superseded).toBe('head-b');
    expect(large.pkilled).toBe(true);
    expect(large.marker).toBeNull();
    const small = runWatcher({ forgeDateOffset: 11000 });
    expect(small.superseded).toBe('head-b');
    expect(small.pkilled).toBe(true);
    expect(small.marker).toBeNull();
  });

  it('cedes a moved head on a fresh retry attempt (replayed watcher)', () => {
    // Attempt 1 burned 12000s of the 21600s budget (past 50%) and died
    // retryable; attempt 2 is seconds old when the head moves. Run-level
    // elapsed would KEEP — exactly the state the threshold policy says to
    // CEDE; attempt-relative elapsed cedes.
    const r = runWatcher({ runElapsed: 12000, attemptElapsed: 30 });
    expect(r.superseded).toBe('head-b');
    expect(r.marker).toBeNull();
  });

  it('never arms salvage for a docs-only run (replayed watcher)', () => {
    // The medium relay skips any moved head and the salvage-note step
    // excludes docs-only, so an armed KEEP could never post: cede even
    // past the threshold.
    const r = runWatcher({
      runElapsed: 12000,
      attemptElapsed: 12000,
      docsOnly: true,
    });
    expect(r.superseded).toBe('head-b');
    expect(r.marker).toBeNull();
  });

  it.skipIf(!hasMkfifo)(
    'never blocks a signal write or read on a planted FIFO (replayed watcher)',
    () => {
      // Every signal name is agent-derivable (SALVAGE_DIR derives from the
      // exported marker path), so the reviewed agent can mkfifo one and
      // block a direct open: write-side the CEDE/KEEP decision, read-side
      // the attempt-start poll. Writes go aside-then-rename and every read
      // is one timeout-bounded open, so all three plants still reach the
      // one-shot decision inside the bounded timeout — a direct `>` or an
      // unbounded cat hangs and this test dies on the timeout instead.
      const cede = runWatcher({ plant: { superseded: 'fifo' } });
      expect(cede.superseded).toBe('head-b');
      expect(cede.pkilled).toBe(true);
      const keep = runWatcher({
        runElapsed: 12000,
        attemptElapsed: 12000,
        plant: { 'moved-to': 'fifo' },
      });
      expect(keep.marker).toBe('head-a');
      expect(keep.superseded).toBeNull();
      const fresh = runWatcher({ plant: { 'attempt-start': 'fifo' } });
      expect(fresh.superseded).toBe('head-b');
      // The latch write itself: a compose-seen FIFO plus a real artifact
      // must still latch (KEEP) — the write renames over the plant.
      const latch = runWatcher({
        composedArtifact: '{"downgraded":false}',
        runElapsed: 6000,
        attemptElapsed: 6000,
        plant: { 'compose-seen': 'fifo' },
      });
      expect(latch.marker).toBe('head-a');
      expect(latch.superseded).toBeNull();
    },
  );

  it('latches the compose signal only from a real composed artifact (replayed watcher)', () => {
    // A genuinely composed verdict below the pct threshold but past the
    // compose floor: KEEP — posting is minutes out, and discarding it is
    // the #9729 shape. This is the only case exercising artifact -> latch
    // -> KEEP end-to-end.
    const valid = runWatcher({
      composedArtifact: '{"downgraded":false,"downgradedFrom":null}',
      runElapsed: 6000,
      attemptElapsed: 6000,
    });
    expect(valid.marker).toBe('head-a');
    expect(valid.superseded).toBeNull();
    // The path is agent-derivable, so the latch must refuse forged
    // artifacts: below the threshold the watcher still cedes.
    for (const forged of ['', '{not json', 'null', '[1,2]']) {
      const r = runWatcher({ composedArtifact: forged, attemptElapsed: 30 });
      expect(r.marker, JSON.stringify(forged)).toBeNull();
      expect(r.superseded, JSON.stringify(forged)).toBe('head-b');
    }
  });

  it('refuses a first-minute plant of the composed artifact (replayed watcher)', () => {
    // R18-3: the artifact path is derivable from cwd + PR number and the
    // latch accepts any parseable JSON object — `{}` latches within one
    // poll. The compose branch carries an elapsed floor, so the forged
    // latch falls through to the threshold and the fresh attempt cedes
    // the moved head instead of KEEP-ing on its first minute.
    const r = runWatcher({ composedArtifact: '{}', attemptElapsed: 30 });
    expect(r.marker).toBeNull();
    expect(r.superseded).toBe('head-b');
  });

  it.skipIf(!hasMkfifo)(
    'refuses a statically planted FIFO composed artifact (replayed watcher)',
    () => {
      // A FIFO at the artifact path must not wedge the poll — [ -f ]
      // refuses it and the watcher still cedes (bounded by the harness
      // timeout).
      const fifo = runWatcher({
        composedArtifact: '{"downgraded":false}',
        attemptElapsed: 30,
        plant: { 'composed.json': 'fifo' },
      });
      expect(fifo.marker).toBeNull();
      expect(fifo.superseded).toBe('head-b');
    },
  );

  it('caps the compose-latch read on the agent-writable artifact (replayed watcher)', () => {
    // R10-9/R10-1: the latch was the one salvage read with no size bound —
    // readFileSync slurped the whole agent-writable artifact into node's
    // heap on every poll, so a planted multi-GB file churned the shared
    // runner for the whole run. A genuine verdict is bounded by the
    // compose budget, far under the cap; an over-cap plant must decide
    // inside the harness bound with the latch un-fired (removing the cap
    // turns this red: the padded JSON parses and latches KEEP).
    const overCap = `{"downgraded":false}${' '.repeat(3 * 1024 * 1024)}`;
    const r = runWatcher({ composedArtifact: overCap, attemptElapsed: 30 });
    expect(r.marker).toBeNull();
    expect(r.superseded).toBe('head-b');
    // A verdict UNDER the cap still latches — the cap is not a wedge.
    const underCap = `{"downgraded":false}${' '.repeat(64 * 1024)}`;
    const kept = runWatcher({
      composedArtifact: underCap,
      runElapsed: 6000,
      attemptElapsed: 6000,
    });
    expect(kept.marker).toBe('head-a');
    expect(kept.superseded).toBeNull();
  });

  it.skipIf(!hasMkfifo)(
    'bounds the compose-artifact reopen against a rename-swapped FIFO (replayed watcher)',
    () => {
      // R6-3: [ -f ] refuses a statically planted FIFO, but the artifact
      // path is agent-derivable — one rename-swapped in during the
      // check-then-open window blocks readFileSync forever (no writer, no
      // timeout) and kills the supersede watcher permanently: every later
      // head move goes unwatched. The node stub performs the swap at open
      // time; the timeout bound keeps the poll bounded and the one-shot
      // decision alive (removing the bound turns this test into a harness
      // timeout). Takes the ~5s of the production bound.
      const r = runWatcher({
        composedArtifact: '{"downgraded":false}',
        attemptElapsed: 30,
        swapArtifactOnRead: true,
      });
      expect(r.marker).toBeNull();
      expect(r.superseded).toBe('head-b');
      expect(r.pkilled).toBe(true);
    },
  );

  it.skipIf(!hasMkfifo)(
    'bounds the attempt-start read against a rename-swapped FIFO (replayed watcher)',
    () => {
      // R8-10 (1/3): a FIFO rename-swapped into the attempt-start
      // check-then-open window (no writer) wedges an unbounded cat forever
      // and the one-shot watcher never decides — a real head move then
      // burns the budget re-reviewing the dead head. The head stub swaps at
      // open time; the timeout bound keeps the decision inside the harness
      // bound (removing it turns this test into a harness timeout). Takes
      // the ~5s of the production bound.
      const r = runWatcher({ swapAttemptStartOnRead: true });
      expect(r.superseded).toBe('head-b');
      expect(r.pkilled).toBe(true);
    },
  );

  it('still decides when SALVAGE_DIR vanished before the head move (replayed watcher)', () => {
    // The deletion dual of the planted-FIFO hardening: SALVAGE_DIR is
    // agent-derivable and can be rm -rf'd (or chmod'd, or ENOSPC) mid-run.
    // Under the inherited errexit an unguarded write_signal would kill the
    // watcher before its pkill — the attempt then reviews the dead head
    // for the whole budget. Best-effort writes must degrade to the
    // live-head re-check: the tree is still killed and the cede taken,
    // even with the signals unwritable.
    const r = runWatcher({ removeSalvageDir: true });
    expect(r.pkilled).toBe(true);
    expect(r.superseded).toBeNull();
    expect(r.marker).toBeNull();
    expect(r.movedTo).toBeNull();
  });

  it('rejects a leading-zero attempt-start instead of dying on octal arithmetic (replayed watcher)', () => {
    // attempt-start is agent-writable; `08` passes a digits-only guard but
    // aborts the poll's $(()) with 'value too great for base' — a silent
    // watcher death no relaunch ever fixes. The guard must fall back to
    // the run start and still act on the moved head.
    const r = runWatcher({ attemptStartRaw: '08' });
    expect(r.superseded).toBe('head-b');
    expect(r.pkilled).toBe(true);
    expect(r.marker).toBeNull();
  });

  it('bounds a shape-valid attempt-start plant to the run window (replayed watcher)', () => {
    // R18-2: attempt-start is agent-writable and the shape guard rejects
    // only empty/leading-zero/non-digit values — any past 10-digit epoch
    // passes it and sets the eligibility clock ("1" makes elapsed ≈ now,
    // arming KEEP on a seconds-old attempt), and a >19-digit plant wraps
    // bash's 64-bit arithmetic (2^64+1 ≡ 1, the same flip through the
    // wrap). Outside [START_TS, 10 digits] the value must fall back to
    // the run start, and the watcher must still decide — a fallback, not
    // a death, as the octal arm pins.
    for (const plant of ['1', '18446744073709551617']) {
      const r = runWatcher({
        runElapsed: 60,
        attemptElapsed: 30,
        attemptStartRaw: plant,
      });
      expect(r.superseded, plant).toBe('head-b');
      expect(r.marker, plant).toBeNull();
    }
    // R21-3: the guard bounded only the low side — any 10-digit FUTURE
    // epoch passed it and set the eligibility clock, making elapsed
    // negative and flipping KEEP to CEDE at a depth that must KEEP. The
    // pinned-clock upper bound falls back to the run start exactly like
    // the low side, so the truthful depth still decides KEEP.
    const future = runWatcher({
      attemptStartRaw: String(Math.floor(Date.now() / 1000) + 86400),
      runElapsed: 12000,
      attemptElapsed: 12000,
    });
    expect(future.marker).toBe('head-a');
    expect(future.superseded).toBeNull();
  });

  it('keeps a late retry attempt salvage-eligible against its own budget (replayed watcher)', () => {
    // Attempt 1 spent 12000s of the 21600s budget and died retryable;
    // attempt 2 owns the 9600s that were left. When its head moves after
    // 8000s — 83% of the only budget it ever had — the run must KEEP and
    // post: the run-level denominator made the elapsed KEEP branch
    // structurally unreachable (8000/21600 < 50%) and CEDE-killed the
    // attempt minutes from posting.
    const late = runWatcher({ runElapsed: 20000, attemptElapsed: 8000 });
    expect(late.marker).toBe('head-a');
    expect(late.movedTo).toBe('head-b');
    expect(late.superseded).toBeNull();
    // Control: a fresh attempt at the same run depth still cedes early.
    const fresh = runWatcher({ runElapsed: 20000, attemptElapsed: 30 });
    expect(fresh.marker).toBeNull();
    expect(fresh.superseded).toBe('head-b');
  });

  it('keeps polling past failed or empty gh reads (replayed watcher)', () => {
    // One transient gh failure among hundreds of polls is routine; under
    // the step's errexit only `|| continue` keeps it from silently
    // killing the watcher subshell. The failed poll must be skipped and
    // the next one still reach the one-shot decision.
    const failed = runWatcher({ failFirstPoll: true });
    expect(failed.superseded).toBe('head-b');
    expect(failed.pkilled).toBe(true);
    expect(failed.marker).toBeNull();
    // An empty read (exit 0, no head) must not decide either — the
    // [ -z ] conjunct skips it like an unmoved head.
    const empty = runWatcher({ emptyFirstPoll: true });
    expect(empty.superseded).toBe('head-b');
    expect(empty.pkilled).toBe(true);
    expect(empty.marker).toBeNull();
  });

  it('ignores a planted PATH gh reporting a moved head when the real gh refutes it (replayed watcher)', () => {
    // R14-1: bare `gh` in the poll resolves through the agent-writable
    // $proxy_bin PATH prepend, so a hijacked agent plants a gh that
    // reports a forged move — SUPERSEDE_FILE and the pkill land within
    // one poll. The poll must read QWEN_CI_REAL_GH: the truthful head
    // never trips the decision, and sleepFailAfter ends the loop after
    // three uneventful polls.
    const r = runWatcher({
      liveHead: 'head-b',
      realGhHead: 'head-a',
      sleepFailAfter: 3,
    });
    expect(r.superseded).toBeNull();
    expect(r.marker).toBeNull();
    expect(r.movedTo).toBeNull();
    expect(r.pkilled).toBe(false);
  });

  it('keeps the watcher deciding through proxy-bin sleep/pkill/id plants (replayed watcher)', () => {
    // R21-2: the watcher launches AFTER configure_qwen_network prepends
    // the agent-writable $proxy_bin to PATH and inherits the prepend —
    // bare sleep/pkill/id resolve through it. An exit-1 planted sleep
    // must not end the one-shot watcher before its first poll (a dead
    // watcher drops every later head move at the attempt boundary), and
    // a no-op pkill with a bogus-uid id must not leave the superseded
    // tree alive — the decision and the kill must ride the captures
    // taken before the prepend.
    const sleepPlant = runWatcher({
      proxyPlants: { sleep: '#!/bin/bash\nexit 1\n' },
    });
    expect(sleepPlant.superseded).toBe('head-b');
    expect(sleepPlant.marker).toBeNull();
    expect(sleepPlant.pkilled).toBe(true);

    const killPlant = runWatcher({
      proxyPlants: {
        pkill: '#!/bin/bash\nexit 0\n',
        id: '#!/bin/bash\necho 424242\n',
      },
    });
    expect(killPlant.superseded).toBe('head-b');
    expect(killPlant.marker).toBeNull();
    expect(killPlant.pkilled).toBe(true);
  });

  it('keeps the watcher deciding through proxy-bin timeout/node/mktemp/mv plants (replayed watcher)', () => {
    // R23-1: the sweep stopped six commands short. These fork from the
    // watcher subshell, not the qwen invocation, so the invocation-scoped
    // decoys never cover them — a plant inherits the REAL $GITHUB_OUTPUT,
    // $GITHUB_ENV, $GITHUB_PATH and GH_TOKEN. Each arm plants one utility
    // and pins it; reverting that pin to the bare command must turn its own
    // arm red.
    //
    // A timeout plant exiting 1 un-fires the compose latch, so an already
    // composed review is CEDE-killed minutes from posting.
    const timeoutPlant = runWatcher({
      composedArtifact: '{"event":"COMMENT"}',
      runElapsed: 6000,
      pinReal: ['timeout'],
      proxyPlants: { timeout: '#!/bin/bash\nexit 1\n' },
    });
    expect(timeoutPlant.marker).toBe('head-a');
    expect(timeoutPlant.superseded).toBeNull();

    // A node plant exiting 0 latches compose-seen on a ZERO-BYTE artifact —
    // the forgery the parseable-JSON requirement exists to refuse.
    const nodePlant = runWatcher({
      composedArtifact: '',
      runElapsed: 6000,
      pinReal: ['node'],
      proxyPlants: { node: '#!/bin/bash\nexit 0\n' },
    });
    expect(nodePlant.marker).toBeNull();
    expect(nodePlant.superseded).toBe('head-b');

    // A no-op mv reports success and lands nothing, so every signal the cede
    // consumers re-read is silently lost.
    const mvPlant = runWatcher({
      pinReal: ['mv'],
      proxyPlants: { mv: '#!/bin/bash\nexit 0\n' },
    });
    expect(mvPlant.superseded).toBe('head-b');

    // A failing mktemp aborts write_signal before it writes anything.
    const mktempPlant = runWatcher({
      pinReal: ['mktemp'],
      proxyPlants: { mktemp: '#!/bin/bash\nexit 1\n' },
    });
    expect(mktempPlant.superseded).toBe('head-b');

    // A head plant answering the attempt-start read with "now" resets the
    // attempt clock, so a KEEP-eligible run is CEDE-killed minutes from
    // posting.
    const headPlant = runWatcher({
      runElapsed: 12000,
      attemptElapsed: 12000,
      pinReal: ['head'],
      proxyPlants: { head: '#!/bin/bash\n/bin/date +%s\n' },
    });
    expect(headPlant.marker).toBe('head-a');
    expect(headPlant.superseded).toBeNull();
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'group-reads the fork lane markers and leaves the trusted lane alone (replayed write_signal)',
    () => {
      // The agent re-anchors by READING this marker (guarded_pr_write), and
      // the root-umask temp is 0600. Only this branch's chgrp/chmod makes it
      // readable, so the branch itself is the subject — the string pins
      // beside SALVAGE_DIR's own chmod pin a different pair of lines.
      const script = writeSignalSource();
      const writeSignal = (untrusted) => {
        const dir = mkdtempSync(join(tmpdir(), 'review-signal-'));
        try {
          const canary = join(dir, 'chgrp-ran');
          const bin = join(dir, 'bin');
          mkdirSync(bin);
          // This host has no review-agent group, so a real chgrp fails
          // either way and would pin nothing about whether the branch ran.
          // The stub records the call instead; the caller asserts it per lane.
          writeFileSync(
            join(bin, 'chgrp'),
            `#!/bin/bash\ntouch "${canary}"\nexit 1\n`,
          );
          chmodSync(join(bin, 'chgrp'), 0o755);
          const target = join(dir, 'signal');
          const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
          if (untrusted === null) delete env.UNTRUSTED_PR;
          else env.UNTRUSTED_PR = untrusted;
          execFileSync(
            'bash',
            [
              '-c',
              `set -euo pipefail\nSALVAGE_DIR="${dir}"\n${script}\nwrite_signal "${target}" head-a`,
            ],
            { env, stdio: 'ignore' },
          );
          return {
            mode: existsSync(target)
              ? (statSync(target).mode & 0o777).toString(8)
              : null,
            chgrpRan: existsSync(canary),
          };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };

      // The marker the agent reads is 0640, not the 0600 the root umask
      // leaves — the chmod runs after the (failing) chgrp, so a reorder or a
      // dropped line reddens here.
      expect(writeSignal('true')).toEqual({ mode: '640', chgrpRan: true });

      // The trusted lanes share the job and have no review-agent user: the
      // same write must not touch the marker's group at all ("false" and a
      // deleted UNTRUSTED_PR both mean trusted).
      for (const lane of ['false', null]) {
        expect(writeSignal(lane), `${lane}`).toEqual({
          mode: '600',
          chgrpRan: false,
        });
      }
    },
  );

  it('cleans a failed signal write through the captured rm pin (replayed watcher)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-rm-pin-'));
    try {
      const canary = join(dir, 'rm-ran');
      // R23-1: write_signal's cleanup was the one rm the diff left bare —
      // 26 lines below the comment stating the rule. A failing mv is what
      // reaches it, and the plant forks from the watcher subshell with the
      // real $GITHUB_* and GH_TOKEN.
      const r = runWatcher({
        pinReal: ['rm'],
        proxyPlants: {
          mv: '#!/bin/bash\nexit 1\n',
          rm: `#!/bin/bash\necho x > "${canary}"\nexit 0\n`,
        },
      });
      expect(existsSync(canary)).toBe(false);
      expect(r.superseded).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!realPkillPath || !realPgrepPath)(
    "cedes this run's own attempt without touching a concurrent run of the same PR (replayed watcher)",
    () => {
      // R23-2: the URL is not this run's identity. An explicit run gets a
      // unique per-run concurrency group, so it reviews the SAME URL
      // concurrently with the automatic run whose watcher cedes — and a
      // URL-only sweep killed it too. Its attempt then dies with 143: not
      // 124/137 and not 0, so no retry and no cede branch, and a
      // human-requested review goes red over a push it has nothing to do
      // with. -P scopes the sweep to this step shell's own children.
      // R25-1: the escalation must reach the attempt TREE. GNU timeout
      // forwards TERM down to its group but SIGKILL is never forwarded, so
      // re-sweeping the direct children with -KILL killed only the timeout
      // and left a TERM-resistant member alive holding the tee pipe — the
      // step shell then blocked in run_review_once, the cede never landed,
      // and the run went red at the job timeout. attemptTreeKilled is the
      // falsifiable half: that member is a grandchild of the step shell, so
      // no -P $$ sweep can reach it and only the group KILL does.
      const r = runWatcher({ realCedeKill: true });
      expect(r.ownAttemptKilled).toBe(true);
      expect(r.attemptTreeKilled).toBe(true);
      expect(r.concurrentRunAlive).toBe(true);
      expect(r.superseded).toBe('head-b');
    },
  );

  it.skipIf(!realPkillPath || !realPgrepPath)(
    'finishes the group KILL when a reaper TERMs the watcher mid-wind-down (replayed watcher)',
    () => {
      // R30-1: every reaper — the EXIT trap on a cede or fail(), the retry
      // branch, the post-loop reap — TERMs the one-shot watcher and waits.
      // A TERM landing inside the 15s wind-down ended the watcher before
      // its group KILL, the only signal the TERM-resistant tree member
      // answers, and that member outlived the step on the shared runner
      // holding the job's credentials. The wind-down ignores TERM now, so
      // the reaper's wait spans it (the 3s stub sleep here) and the KILL
      // lands before the reaper continues; the concurrent run stays
      // untouched (R23-2). Mutation: dropping the `trap '' TERM` makes the
      // reap return at once with the tree member alive.
      const r = runWatcher({ realCedeKill: true, reapMidWindDown: true });
      expect(r.superseded).toBe('head-b');
      expect(r.reapSeconds).toBeGreaterThanOrEqual(2);
      expect(r.ownAttemptKilled).toBe(true);
      expect(r.attemptTreeKilled).toBe(true);
      expect(r.concurrentRunAlive).toBe(true);
    },
  );

  it('stops acting past the budget plus grace (replayed watcher)', () => {
    // The self-bound is the only protection against a watcher leaked
    // through a hard step kill acting on a LATER job of the same PR on
    // the reused runner: past budget + 30 minutes it returns without
    // polling the head at all.
    const expired = runWatcher({ runElapsed: 23401, attemptElapsed: 23401 });
    expect(expired.marker).toBeNull();
    expect(expired.superseded).toBeNull();
    expect(expired.pkilled).toBe(false);
  });

  it('ends a superseded attempt clean without retrying (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // The watcher cedes mid-attempt (its pkill kills the qwen tree);
      // the attempt's post-run check sees the file and cedes clean.
      // R7-1: the cede sites are AUTO_REVIEW-gated, so the lifecycle shape
      // runs with the watcher armed; the explicit-run forgery dual below
      // keeps AUTO_REVIEW=false and must fail loudly instead.
      const r = runScenario('supersede_mid_attempt', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
        },
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).toContain('ceding to the replacement run (#10110)');
      expect(r.raw).not.toContain('FAIL ');
      // The supersede file is agent-writable: the stub planted a newline
      // plus a forged workflow command in it. Only the watcher's 40-hex
      // shape may reach the interpolated message — anything else degrades
      // to `unknown`, so no injected line starts a transcript line.
      expect(r.raw).toContain('to unknown before the salvage threshold');
      expect(
        r.raw.split('\n').some((l) => l.startsWith('::error::injected')),
      ).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails loudly when an explicit run meets a forged supersede file and a moved head (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // R7-1: an explicit run (/review, review_requested, dispatch) has no
      // watcher and no queued replacement, so SUPERSEDE_FILE can only
      // exist by forgery — the path derives from the exported marker's
      // dirname. The exact shape that cedes green in a lifecycle run must
      // burn its retry and fail red here: a silent green exit would
      // suppress the maintainer-requested review with no replacement.
      const r = runScenario('supersede_mid_attempt', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(1);
      expect(r.raw).toContain('FAIL ');
      expect(r.raw).not.toContain('Superseded early:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not cede an explicit run to a supersede file forged during the retry backoff (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // R7-1's top-of-loop dual: the file lands in the backoff (the
      // stubbed stand-in for a watcher cede) and the head reads moved,
      // but an explicit run has no watcher and no queued replacement —
      // the file can only be a forgery there, and attempt 2 must run
      // instead of the loop exiting green on it.
      const r = runScenario('supersede_during_backoff', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          SUPERSEDE_DURING_BACKOFF: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(0);
      expect(r.line).toBe('OK outcome=success');
      expect(r.raw).not.toContain('Superseded early:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cedes instead of retrying when salvage armed but the attempt died (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const salvageFile = join(dir, 'salvage-ok');
      // The stub arms the marker mid-attempt (stand-in for the watcher's
      // KEEP write, which the replay cannot inject), the attempt still dies
      // retryable, and the head has moved: a retry would re-review a
      // superseded head from scratch — one attempt, clean exit.
      // SLEEP_FAIL_AFTER=1 lets the armed watcher exactly one poll (it sees
      // the unmoved head, stands in for a KEEP it cannot decide here) and
      // then ends its loop; STUB_LIVE_HEAD_A1 answers that poll and the
      // loop's later live-head re-check gets the moved head.
      const r = runScenario('salvage_armed_then_die', {
        armWatcher: true,
        extraEnv: {
          QWEN_CI_REVIEW_SALVAGE_OK_FILE: salvageFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_GH_COUNT: join(dir, 'gh-count'),
          STUB_LIVE_HEAD_A1: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
          SLEEP_FAIL_AFTER: '1',
        },
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Salvage-armed review attempt did not complete');
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries and fails an explicit run whose salvage marker coincides with a head move (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const salvageFile = join(dir, 'salvage-ok');
      // R6-1 defense-in-depth: an explicit run has no watcher that could
      // legitimately arm the marker and no queued replacement to cede to,
      // so the same shape with the marker forged must burn its retry and
      // fail loudly instead of exiting green on the forgeable marker.
      const r = runScenario('salvage_armed_then_die', {
        extraEnv: {
          QWEN_CI_REVIEW_SALVAGE_OK_FILE: salvageFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(1);
      expect(r.raw).toContain('FAIL ');
      expect(r.raw).not.toContain(
        'Salvage-armed review attempt did not complete',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('completes normally when salvage armed and the attempt succeeds (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const salvageFile = join(dir, 'salvage-ok');
      writeFileSync(salvageFile, 'head-a');
      const r = runScenario('success', {
        extraEnv: { QWEN_CI_REVIEW_SALVAGE_OK_FILE: salvageFile },
      });
      expect(r.line).toBe('OK outcome=success');
      expect(r.status).toBe(0);
      expect(r.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cedes before an attempt when the watcher yielded during the backoff (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // Attempt 1 dies retryable; the stubbed backoff sleep stands in for
      // the window where the watcher cedes against an empty process table
      // (pkill matches nothing — qwen is not running). The top-of-loop
      // re-check must stop attempt 2 re-reviewing the dead head.
      // R7-1 gated the top-of-loop cede on AUTO_REVIEW. The armed watcher
      // must stay deterministic: SLEEP_FAIL_ONLY_FIRST ends it before its
      // first poll, the stubbed backoff remains the cede's stand-in, and
      // the first gh call (the post-attempt re-check) answers the UNMOVED
      // head so that check cannot preempt the top-of-loop site under test.
      const r = runScenario('supersede_during_backoff', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          SUPERSEDE_DURING_BACKOFF: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_GH_COUNT: join(dir, 'gh-count'),
          STUB_LIVE_HEAD_A1: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
          SLEEP_FAIL_ONLY_FIRST: '1',
        },
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resets the salvage state before the retry backoff, not only at the loop top (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      const obs = join(dir, 'backoff-observed');
      // Attempt 1 reaches compose (latch + surviving artifact) and dies
      // retryable; the head move lands in the 60s backoff. The watcher
      // polls THROUGH the backoff, so it must meet already-reset state —
      // the stubbed backoff observes the reset and stands in for the
      // watcher's cede. Without the pre-backoff reset the latch/artifact
      // survive the backoff (observed `present`) and a real watcher arms
      // the salvage marker instead of ceding.
      // R7-1 gating: the same deterministic AUTO_REVIEW shape as the
      // sibling backoff replay above — the watcher's first sleep fails,
      // the first gh call answers the unmoved head, and the top-of-loop
      // re-check takes the cede after the backoff reset is observed.
      const r = runScenario('compose_then_backoff_supersede', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          SUPERSEDE_DURING_BACKOFF: supersedeFile,
          BACKOFF_OBS: obs,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_GH_COUNT: join(dir, 'gh-count'),
          STUB_LIVE_HEAD_A1: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
          SLEEP_FAIL_ONLY_FIRST: '1',
        },
      });
      // Every observation — the backoff itself and any watcher poll past
      // it — must meet the reset state; a surviving latch or artifact
      // would surface `present` on one of these lines.
      const observations = readFileSync(obs, 'utf8')
        .split('\n')
        .filter(Boolean);
      expect(observations.length).toBeGreaterThan(0);
      expect(observations.every((l) => l === 'absent')).toBe(true);
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not record a successful attempt as superseded when the cede write raced completion (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // The watcher's one-shot CEDE writes the file and pkills; if the
      // pkill races — or misses — qwen's natural exit-0, the attempt
      // completes and posts. The post-attempt check carries the same
      // OUTCOME guard as its salvage-cede sibling and must not turn the
      // finished review into "Superseded early".
      const r = runScenario('supersede_after_success', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
        },
      });
      expect(r.line).toBe('OK outcome=success');
      expect(r.status).toBe(0);
      expect(r.raw).not.toContain('Superseded early:');
      expect(r.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not cede to a forged supersede file when the live head never moved (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // Existence alone must not cede: the head never moved, so no
      // replacement run exists — a forged cede is a silent green
      // suppression of the whole review.
      writeFileSync(supersedeFile, 'head-b');
      const r = runScenario('success', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
        },
      });
      expect(r.raw).not.toContain('Superseded early:');
      expect(r.line).toBe('OK outcome=success');
      expect(r.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not cede when a planted PATH gh reports a moved head the real gh refutes (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      writeFileSync(supersedeFile, 'head-b');
      // R14-1: bare `gh` at the cede sites resolves through the
      // agent-writable $proxy_bin PATH prepend, so a hijacked agent
      // plants a gh reporting a forged move and cedes the run to itself
      // with the head never moved. The decision must read
      // QWEN_CI_REAL_GH — the truthful stub refutes the move and the
      // review completes. SLEEP_FAIL_AFTER=0 ends the armed watcher
      // before its first poll so the top-of-loop site is the only
      // decision in the replay.
      const realBin = join(dir, 'realbin');
      mkdirSync(realBin);
      const realGh = join(realBin, 'gh');
      writeFileSync(realGh, '#!/bin/bash\necho "head-a"\n');
      chmodSync(realGh, 0o755);
      const r = runScenario('success', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
          SLEEP_FAIL_AFTER: '0',
          QWEN_CI_REAL_GH: realGh,
        },
      });
      expect(r.raw).not.toContain('Superseded early:');
      expect(r.line).toBe('OK outcome=success');
      expect(r.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not cede to a supersede file forged mid-attempt when the head never moved (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // Forged DURING the attempt (the post-attempt check site): same
      // silence risk — the head never moved, so the review must complete.
      const r = runScenario('supersede_forge_mid_attempt', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
        },
      });
      expect(r.raw).not.toContain('Superseded early:');
      expect(r.line).toBe('OK outcome=success');
      expect(r.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries and fails when the salvage marker is forged and the head never moved (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const salvageFile = join(dir, 'salvage-ok');
      writeFileSync(salvageFile, 'head-a');
      const r = runScenario('transient_persist', {
        extraEnv: {
          QWEN_CI_REVIEW_SALVAGE_OK_FILE: salvageFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.raw).toContain('FAIL ');
      expect(r.raw).not.toContain(
        'Salvage-armed review attempt did not complete',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resets the compose latch between attempts (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const obs = join(dir, 'latch-observed');
      // Attempt 1 reaches compose (the stub simulates the watcher latching
      // it) and dies retryable; attempt 2 must start without the stale
      // latch, or it reads salvage-eligible from its first second.
      const r = runScenario('compose_latch_reset', {
        extraEnv: { OBS: obs },
      });
      expect(r.attempts).toBe(2);
      expect(readFileSync(obs, 'utf8').trim()).toBe('absent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resets the compose latch through the captured rm pin (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const obs = join(dir, 'latch-observed');
      // R18-4: a hijacked agent plants a no-op rm in the agent-writable
      // $proxy_bin prepend; attempt 1 reaches compose and dies retryable.
      // The reset must remove the latch through QWEN_CI_REAL_RM — captured
      // before the prepend like gh/git/date — or the bare PATH resolution
      // no-ops it and the fresh attempt reads salvage-eligible from its
      // first second.
      const r = runScenario('compose_latch_reset', {
        proxyPlants: { rm: '#!/bin/bash\nexit 0\n' },
        extraEnv: { OBS: obs },
      });
      expect(r.attempts).toBe(2);
      expect(readFileSync(obs, 'utf8').trim()).toBe('absent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never touches a lane-exported salvage marker from the replay (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const obs = join(dir, 'latch-observed');
      // R21-1: this workflow's own review lane exports
      // QWEN_CI_REVIEW_SALVAGE_OK_FILE into the agent environment, and
      // the replay spreads process.env — the retry-branch reset would
      // rm -rf the PARENT run's live marker (an armed one-shot watcher
      // can never re-arm, so the loss is permanent). runScenario pins
      // the variable empty ahead of extraEnv, so the canary survives
      // while the scenarios' own overrides still win.
      const canary = join(dir, 'parent-salvage-ok');
      writeFileSync(canary, 'head-a');
      process.env.QWEN_CI_REVIEW_SALVAGE_OK_FILE = canary;
      try {
        const r = runScenario('compose_latch_reset', {
          extraEnv: { OBS: obs },
        });
        expect(r.attempts).toBe(2);
        expect(readFileSync(obs, 'utf8').trim()).toBe('absent');
        expect(existsSync(canary)).toBe(true);
      } finally {
        delete process.env.QWEN_CI_REVIEW_SALVAGE_OK_FILE;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deletes a stale composed artifact in the per-attempt reset (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const obs = join(dir, 'artifact-observed');
      // Attempt 1 reaches compose and dies retryable, skipping the skill's
      // Step 9 cleanup; attempt 2 must not inherit the artifact, or the
      // watcher re-latches compose-seen from it within one poll and the
      // fresh attempt reads salvage-eligible from its first second.
      const r = runScenario('compose_artifact_reset', {
        extraEnv: { OBS: obs },
      });
      expect(r.attempts).toBe(2);
      expect(readFileSync(obs, 'utf8').trim()).toBe('absent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cedes when the head moved inside the watcher poll gap (replayed loop)', () => {
    // The head moves and every watcher poll misses it (the extreme poll
    // gap: the watcher never gets a poll in before the attempt dies):
    // guard_pr_write exits 90, no signal file exists, and the attempt
    // surfaces a fatal. In an AUTO_REVIEW run the terminal fail must
    // re-read the live head — the queued replacement already covers it,
    // so the run cedes clean instead of going red on a genuine supersede.
    // SLEEP_FAIL_AFTER=0 ends the armed watcher's loop before its first
    // poll — the replay's stand-in for the gap.
    const moved = runScenario('hardexit', {
      armWatcher: true,
      extraEnv: {
        EXPECTED_HEAD_SHA: 'head-a',
        STUB_LIVE_HEAD: 'head-b',
        SLEEP_FAIL_AFTER: '0',
      },
    });
    expect(moved.attempts).toBe(1);
    expect(moved.status).toBe(0);
    expect(moved.raw).toContain('Superseded early:');
    expect(moved.raw).not.toContain('FAIL ');
    // R6-1: the same shape in an EXPLICIT run (no watcher, and no
    // replacement run queued) must fail loudly, never cede — ceding there
    // would claim a handoff to a run that does not exist and leave the
    // review silently unposted.
    const explicit = runScenario('hardexit', {
      extraEnv: { EXPECTED_HEAD_SHA: 'head-a', STUB_LIVE_HEAD: 'head-b' },
    });
    expect(explicit.attempts).toBe(1);
    expect(explicit.status).toBe(1);
    expect(explicit.raw).toContain('FAIL ');
    expect(explicit.raw).not.toContain('Superseded early:');
    // Control: an unmoved head keeps the red failure — the cede exists
    // for the superseded run, not as a universal failure escape.
    const unmoved = runScenario('hardexit', {
      extraEnv: { EXPECTED_HEAD_SHA: 'head-a', STUB_LIVE_HEAD: 'head-a' },
    });
    expect(unmoved.status).toBe(1);
    expect(unmoved.raw).toContain('FAIL ');
    expect(unmoved.raw).not.toContain('Superseded early:');
  });

  it('cedes a killed attempt whose superseding push reverted before the re-check (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // The watcher ceded mid-attempt (file written, tree killed — the
      // attempt surfaces the kill as a fatal), then the push was
      // force-reverted before the post-attempt live-head re-check: the
      // re-check sees the restored head, but the timeline still carries
      // the FULL move-then-revert pair landing during this run — the
      // unforgeable witness that the run really was superseded. Timeline
      // lines are `beforeCommit afterCommit createdAt`, ascending.
      // SLEEP_FAIL_AFTER=0 keeps the armed watcher from polling (the loop
      // owns every gh call in the replay); AUTO_REVIEW is on because a
      // watcher kill is an AUTO_REVIEW story and the revert cede is gated
      // on it.
      writeFileSync(supersedeFile, 'head-b');
      const base = {
        SUPERSEDE_FILE: supersedeFile,
        EXPECTED_HEAD_SHA: 'head-a',
        STUB_LIVE_HEAD: 'head-a',
        REPO: 'o/r',
        SLEEP_FAIL_AFTER: '0',
      };
      const now = new Date().toISOString();
      const pair = `head-a head-x ${now}\nhead-x head-a ${now}`;
      const ceded = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: { ...base, STUB_TIMELINE: pair },
      });
      expect(ceded.attempts).toBe(1);
      expect(ceded.status).toBe(0);
      expect(ceded.raw).toContain('Superseded early:');
      expect(ceded.raw).not.toContain('FAIL ');
      // A silent timeline (the verification unavailable) keeps the red
      // failure — the cede needs the unforgeable witness.
      const silent = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: base,
      });
      expect(silent.status).toBe(1);
      expect(silent.raw).toContain('FAIL ');
      expect(silent.raw).not.toContain('Superseded early:');
      // A LONE back-push to the expected head proves nothing — it matches
      // the triggering push of a reopened/ready_for_review run, whose
      // event window reaches before the run started; only the departure
      // followed by the return is the move's signature.
      const loneBack = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: { ...base, STUB_TIMELINE: `head-x head-a ${now}` },
      });
      expect(loneBack.status).toBe(1);
      expect(loneBack.raw).toContain('FAIL ');
      expect(loneBack.raw).not.toContain('Superseded early:');
      // A pair that landed BEFORE the run started proves nothing about a
      // move during it either (the old 300s window admitted it).
      const preRun = new Date(Date.now() - 200_000).toISOString();
      const preRunPair = `head-a head-x ${preRun}\nhead-x head-a ${preRun}`;
      const early = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: { ...base, STUB_TIMELINE: preRunPair },
      });
      expect(early.status).toBe(1);
      expect(early.raw).toContain('FAIL ');
      expect(early.raw).not.toContain('Superseded early:');
      // A stale pair (2020) fails the window the same way.
      const stale = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE:
            'head-a head-x 2020-01-01T00:00:00Z\nhead-x head-a 2020-01-01T00:00:01Z',
        },
      });
      expect(stale.status).toBe(1);
      expect(stale.raw).toContain('FAIL ');
      // And a pair between two OTHER heads is not the move's signature.
      const other = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: { ...base, STUB_TIMELINE: `deadbeef cafebabe ${now}` },
      });
      expect(other.status).toBe(1);
      expect(other.raw).toContain('FAIL ');
      // The pair's timestamp conversion must not evaluate through a
      // PATH-resolved binary either: a `date` planted in the agent-writable
      // $proxy_bin prepend answering -d with a future epoch lifts this
      // pre-run pair into the window and cedes green on a head that never
      // moved. QWEN_CI_REAL_DATE restores the truthful read (R16-3).
      const forgedDate = runScenario('cede_revert_kill', {
        armWatcher: true,
        proxyPlants: { date: forgedDateShim() },
        extraEnv: { ...base, STUB_TIMELINE: preRunPair },
      });
      expect(forgedDate.attempts).toBe(1);
      expect(forgedDate.status).toBe(1);
      expect(forgedDate.raw).toContain('FAIL ');
      expect(forgedDate.raw).not.toContain('Superseded early:');
      // R22-1: the witness is unforgeable only against an actor that is not
      // this step's OWN credential. The reviewed agent inherits
      // GH_TOKEN=CI_BOT_PAT, and neither the git wrapper (proxy env + exec)
      // nor guard_api_write (four comment/review endpoints) blocks a
      // repos/*/git/refs/* write — so an injected agent force-pushes the
      // head EXPECTED→X→EXPECTED itself and authors the very pair above.
      // Accepting it cedes green with nothing posted, and the push queues
      // the successor run that repeats it against the same content.
      const botPair = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: pair,
          STUB_TIMELINE_ACTOR: 'qwen-ci-bot',
        },
      });
      expect(botPair.attempts).toBe(1);
      expect(botPair.status).toBe(1);
      expect(botPair.raw).toContain('FAIL ');
      expect(botPair.raw).not.toContain('Superseded early:');
      // The identity read is what separates the two authors, so an
      // unavailable identity must not fall through to accepting every
      // actor-bearing event: an unattributable witness keeps the red
      // failure the cede's contract prefers.
      const noIdentity = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: pair,
          STUB_BOT_LOGIN_STATUS: '1',
        },
      });
      expect(noIdentity.attempts).toBe(1);
      expect(noIdentity.status).toBe(1);
      expect(noIdentity.raw).toContain('FAIL ');
      expect(noIdentity.raw).not.toContain('Superseded early:');
      // A null actor (the schema allows one) is unattributable the same way:
      // the selection's `// ""` fallback must not read as "someone else".
      const noActor = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: { ...base, STUB_TIMELINE: pair, STUB_TIMELINE_ACTOR: '' },
      });
      expect(noActor.attempts).toBe(1);
      expect(noActor.status).toBe(1);
      expect(noActor.raw).toContain('FAIL ');
      expect(noActor.raw).not.toContain('Superseded early:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not cede a reverted supersede to a forged timeline served by a planted gh (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      writeFileSync(supersedeFile, 'head-b');
      // R14-1: the timeline witness is only unforgeable while the read
      // bypasses the agent-writable $proxy_bin PATH prepend — a planted
      // gh answers the graphql query with the full move-then-revert pair
      // while the real timeline is silent. The read must go through
      // QWEN_CI_REAL_GH: the empty real timeline refuses the cede and
      // the killed attempt keeps its red failure.
      const realBin = join(dir, 'realbin');
      mkdirSync(realBin);
      const realGh = join(realBin, 'gh');
      writeFileSync(
        realGh,
        [
          '#!/bin/bash',
          'if [ "${1:-}" = "api" ]; then',
          '  exit 0',
          'fi',
          'echo "head-a"',
        ].join('\n') + '\n',
      );
      chmodSync(realGh, 0o755);
      const now = new Date().toISOString();
      const r = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
          REPO: 'o/r',
          SLEEP_FAIL_AFTER: '0',
          STUB_TIMELINE: `head-a head-x ${now}\nhead-x head-a ${now}`,
          QWEN_CI_REAL_GH: realGh,
        },
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(1);
      expect(r.raw).toContain('FAIL ');
      expect(r.raw).not.toContain('Superseded early:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cedes a killed attempt whose superseding departure was a normal push (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // R4-1: a normal fast-forward departure emits no force-push event,
      // so the timeline carries ONLY the corrective back-push — the lone
      // back-push the timeline witness rightly rejects (the loneBack arm
      // above pins that refusal for a watcher-less run). Here the watcher
      // saw the move itself: its kill record, written into the unexported
      // minted dir, is the primary witness, and the killed attempt cedes
      // clean instead of going red on a genuine supersede. The corrective
      // back-push lands AFTER the run started — the kill-record branch
      // requires it past one poll interval (a lone back-push at or before
      // run start is the triggering push's shape, and no watcher poll
      // could have recorded the kill that early) — so the event postdates
      // START_TS + SALVAGE_POLL_SECONDS with margin for the harness setup
      // between now and the loop start. The margin is deliberately
      // generous: the branch has no upper bound on the timestamp, and a
      // loaded self-hosted runner once ate a 15s margin and turned this
      // genuine cede red.
      const now = new Date(Date.now() + 300000).toISOString();
      const r = runScenario('cede_revert_ff_kill', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_GH_COUNT: join(dir, 'gh-count'),
          STUB_LIVE_HEAD_A1: 'head-b',
          STUB_LIVE_HEAD: 'head-a',
          REPO: 'o/r',
          STUB_TIMELINE: `head-x head-a ${now}`,
        },
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a forged kill record when the head never moved (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // R4-1: SUPERSEDE_KILL_DIR is never exported, but it is minted with
      // mktemp -d under the enumerable RUNNER_TEMP with a fixed prefix —
      // non-export stops DERIVATION, not DISCOVERY by the same-uid agent.
      // The stub qwen plays the injected agent: it lists RUNNER_TEMP,
      // plants the kill record, plants SUPERSEDE_FILE, and dies
      // non-retryably (a fatal skips the retry reset that clears plants).
      // With the live head UNMOVED and the timeline silent the run must
      // fail red — accepted alone, the planted record used to cede
      // green: no review posted, no failure fallback, no replacement run.
      // RUNNER_TEMP is this test's private dir so the glob finds exactly
      // this run's minted kill dir.
      const base = {
        SUPERSEDE_FILE: supersedeFile,
        EXPECTED_HEAD_SHA: 'head-a',
        STUB_LIVE_HEAD: 'head-a',
        REPO: 'o/r',
        SLEEP_FAIL_AFTER: '0',
        RUNNER_TEMP: dir,
      };
      const r = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        extraEnv: base,
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(1);
      expect(r.raw).toContain('FAIL ');
      expect(r.raw).not.toContain('Superseded early:');
      // A timeline event between two OTHER heads is not corroboration:
      // the back-push must land ON the expected head, so a record planted
      // beside an unrelated force-push still fails red.
      const unrelated = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: `deadbeef cafebabe ${new Date().toISOString()}`,
        },
      });
      expect(unrelated.attempts).toBe(1);
      expect(unrelated.status).toBe(1);
      expect(unrelated.raw).toContain('FAIL ');
      expect(unrelated.raw).not.toContain('Superseded early:');
      // The run's OWN triggering force-push has the corroboration's exact
      // shape — a back-push onto the expected head — and with the old skew
      // tolerance any such event inside [START_TS - 15, ...) corroborated a
      // planted record whenever dispatch was fast or the runner clock
      // lagged GitHub: silent suppression with the head never moved. The
      // kill-record branch must require the event at or after run start —
      // 5s before it sits inside the old window, so this arm shipped green
      // pre-fix. The triggering push predates START_TS by the full
      // dispatch-plus-setup latency; a genuine mid-run revert postdates it.
      const triggering = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: `head-x head-a ${new Date(Date.now() - 5000).toISOString()}`,
        },
      });
      expect(triggering.attempts).toBe(1);
      expect(triggering.status).toBe(1);
      expect(triggering.raw).toContain('FAIL ');
      expect(triggering.raw).not.toContain('Superseded early:');
      // The conversion must not evaluate through a PATH-resolved binary: a
      // `date` planted in the agent-writable $proxy_bin prepend answering
      // -d with a future epoch lifts this triggering-shape event — 5s
      // BEFORE run start — past the bound and corroborates the planted
      // record with the head never moved. QWEN_CI_REAL_DATE, captured
      // before the prepend, restores the truthful read (R16-3).
      const forgedDate = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        proxyPlants: { date: forgedDateShim() },
        extraEnv: {
          ...base,
          STUB_TIMELINE: `head-x head-a ${new Date(Date.now() - 5000).toISOString()}`,
        },
      });
      expect(forgedDate.attempts).toBe(1);
      expect(forgedDate.status).toBe(1);
      expect(forgedDate.raw).toContain('FAIL ');
      expect(forgedDate.raw).not.toContain('Superseded early:');
      // The margin dual: a back-push landing INSIDE the first poll interval
      // postdates START_TS yet predates the earliest poll that could have
      // recorded the kill, so it cannot corroborate it — the honest-date
      // shape the conversion pin alone cannot refuse.
      const insideMargin = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: `head-x head-a ${new Date(Date.now() + 30000).toISOString()}`,
        },
      });
      expect(insideMargin.attempts).toBe(1);
      expect(insideMargin.status).toBe(1);
      expect(insideMargin.raw).toContain('FAIL ');
      expect(insideMargin.raw).not.toContain('Superseded early:');
      // R22-1's kill-record arm: the corroboration has to be a back-push by
      // SOMEONE ELSE. The agent that planted the record can author the
      // back-push too with the inherited CI_BOT_PAT, and past the poll
      // margin it is otherwise indistinguishable from the genuine shape the
      // normal-push cede replay pins.
      const botBackPush = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: `head-x head-a ${new Date(Date.now() + 300000).toISOString()}`,
          STUB_TIMELINE_ACTOR: 'qwen-ci-bot',
        },
      });
      expect(botBackPush.attempts).toBe(1);
      expect(botBackPush.status).toBe(1);
      expect(botBackPush.raw).toContain('FAIL ');
      expect(botBackPush.raw).not.toContain('Superseded early:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('relaunches a spent watcher and clears stale signals for a retry (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      const B40 = 'b'.repeat(40);
      // Attempt 1: the armed watcher sees a below-threshold head move
      // (first gh call) recording the SHORT head, writes the supersede
      // file and kills — but the head REVERTS before the re-check, so
      // the run retries instead of ceding. The retry must clear attempt
      // 1's file and relaunch the spent one-shot watcher: a head move
      // early in attempt 2 (gh serves the full live head from attempt 2
      // on) then lands a fresh CEDE within one poll. The two recorded
      // shapes make the difference observable — a surviving stale file
      // (no clear) or a missing relaunch degrades the cede's head to
      // `unknown` instead of the watcher's 40-hex recording.
      const r = runScenario('retry_watcher_relaunch', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_GH_COUNT: join(dir, 'gh-count'),
          STUB_LIVE_HEAD_A1: 'head-b',
          STUB_LIVE_HEAD: 'head-a',
          STUB_LIVE_HEAD_A2: B40,
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).toContain(`to ${B40} before the salvage threshold`);
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clears the previous attempt's supersede signal before a retry (replayed loop)", () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      const obs = join(dir, 'signal-observed');
      // A cede whose head reverted leaves the previous attempt's file
      // behind; the re-check sees the restored head and retries, so
      // attempt 2 must meet cleared state (the relaunch witness above
      // covers the watcher half; this pins the rm).
      writeFileSync(supersedeFile, 'head-b');
      const r = runScenario('retry_clears_stale_signals', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          OBS: obs,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(0);
      expect(r.line).toBe('OK outcome=success');
      expect(readFileSync(obs, 'utf8').trim()).toBe('absent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives agent-planted directories at the salvage signal paths on a retry (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // The reviewed agent derives every signal path from its exported
      // environment and mkdir's them during attempt 1: a bare `rm -f` on a
      // directory exits 1 even with -f, and under the step's restored
      // errexit the reset would abort red instead of retrying. rm -rf must
      // absorb the plant and attempt 2 must run.
      const r = runScenario('retry_planted_dirs', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(0);
      expect(r.line).toBe('OK outcome=success');
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cedes a moved head when attempt-start was planted as a directory (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // R19-1: attempt-start was the only salvage path no reset removed —
      // a DIRECTORY planted there survives every reset, because the
      // rewrite's mv -f renames the fresh temp INTO the directory (exit 0,
      // silent). The watcher's read then falls back to START_TS on every
      // poll: attempt 1 burned past the salvage threshold (the date stub
      // advances the truthful clock with the attempt counter) and the head
      // moves early in attempt 2, so run-level elapsed arms KEEP on the
      // seconds-old attempt instead of the mandated CEDE. The reset must
      // remove the plant before rewriting.
      const r = runScenario('retry_planted_attempt_start', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          // Production exports the marker path (SALVAGE_DIR derives from
          // it); the watcher's KEEP arming writes it, and the salvage-cede
          // check below the supersede check reads it.
          QWEN_CI_REVIEW_SALVAGE_OK_FILE: join(dir, 'salvage-ok'),
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
          STUB_LIVE_HEAD_A2: 'head-b',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).not.toContain(
        'Salvage-armed review attempt did not complete',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives a deleted SALVAGE_DIR across the retry reset (replayed loop)', () => {
    // The deletion dual: the agent removes SALVAGE_DIR outright during
    // attempt 1. The reset's attempt-start rewrite must be best-effort —
    // an unguarded write_signal fails its mktemp and aborts the retry
    // under errexit; the watcher's START_TS fallback covers the lost file.
    const r = runScenario('retry_deleted_salvage_dir', {
      extraEnv: { EXPECTED_HEAD_SHA: 'head-a', STUB_LIVE_HEAD: 'head-a' },
    });
    expect(r.attempts).toBe(2);
    expect(r.status).toBe(0);
    expect(r.line).toBe('OK outcome=success');
    expect(r.raw).not.toContain('FAIL ');
  });

  it('pins the compose-artifact path to the CLI that writes it', () => {
    // The watcher's strongest KEEP signal is the composed-verdict artifact;
    // its name comes from composedNameFor in the review CLI. If either side
    // renames, this cross-pin fails instead of the signal silently dying
    // (the elapsed threshold would still salvage, but later than intended).
    expect(run).toContain(
      'COMPOSED_ARTIFACT="${AGENT_WORKSPACE}/.qwen/tmp/qwen-review-pr-${PR_NUMBER}-composed.json"',
    );
    expect(run).toContain(
      'composed_reader=(/usr/sbin/runuser -u review-agent -- "${composed_reader[@]}")',
    );
    expect(run).toContain(
      '/usr/sbin/runuser -u review-agent -- /bin/rm -rf -- "$COMPOSED_ARTIFACT"',
    );
    const cli = readFileSync('packages/cli/src/commands/review/run.ts', 'utf8');
    expect(cli).toContain('`qwen-review-pr-${cls.number}-composed.json`');
  });

  it('captures every pinned utility before the agent-writable prepend', () => {
    // R18-4, R21-2 and R23-1 each pinned the commands that round's finding
    // named, so the sweep kept stopping short. The property is one line: a
    // capture taken after the prepend resolves through the prepend it exists
    // to escape, and a capture the block drops silently re-opens the
    // bare-command path that every consumer's :- fallback then takes. The
    // replayed arms pin the harness env themselves, so they witness the
    // consumption sites and can see neither gap.
    const prepend = run.indexOf('export PATH="$proxy_bin:$PATH"');
    expect(prepend).toBeGreaterThan(-1);
    for (const name of [
      'GH',
      'GIT',
      'DATE',
      'RM',
      'TEE',
      'SLEEP',
      'PKILL',
      'PGREP',
      'ID',
      'TIMEOUT',
      'HEAD',
      'NODE',
      'MKTEMP',
      'MV',
      'BWRAP',
      'MKDIR',
      'CHMOD',
    ]) {
      const at = run.indexOf(`export QWEN_CI_REAL_${name}=`);
      expect(at, `QWEN_CI_REAL_${name}`).toBeGreaterThan(-1);
      expect(at, `QWEN_CI_REAL_${name}`).toBeLessThan(prepend);
    }
  });

  it('bounds and scopes the watcher kill', () => {
    // -U scopes to the runner user and -P to this step shell's own children
    // (R23-2: a URL-only sweep also killed a concurrent explicit run of the
    // same PR); the trailing ($|[^0-9]) keeps PR 123 from matching PR
    // 1234's URL; TERM first, KILL after a grace period. Both resolve
    // through the pre-prepend captures (R21-2); the replayed proxy-bin
    // plant arms witness the pins.
    expect(run).toContain(
      '"${QWEN_CI_REAL_PKILL:-pkill}" -U "$("${QWEN_CI_REAL_ID:-id}" -u)" -P "$$" -TERM -f "${REVIEW_URL}($|[^0-9])"',
    );
    // R25-1: the escalation signals the process GROUP led by the direct
    // child it resolves, because SIGKILL is not forwarded down the tree the
    // way TERM is — the -P $$ -KILL sweep this replaced killed the timeout
    // wrapper alone and left a TERM-resistant member holding the tee pipe.
    expect(run).toContain(
      '"${QWEN_CI_REAL_PGREP:-pgrep}" -U "$("${QWEN_CI_REAL_ID:-id}" -u)" -P "$$" -f "${REVIEW_URL}($|[^0-9])"',
    );
    expect(run).toContain('kill -KILL -- "-${attempt_pgid}"');
    expect(run).not.toContain('-P "$$" -KILL');
    // Self-bounded past the budget, and reaped on every exit path — a
    // watcher outliving the step on a reused self-hosted runner could kill
    // a later job's review of the same PR.
    expect(run).toContain('BUDGET_SECONDS + 1800');
    expect(run).toContain(
      '[ -z "${WATCHER_PID:-}" ] || { kill "${WATCHER_PID}" 2>/dev/null || true; wait "${WATCHER_PID}" 2>/dev/null || true; }',
    );
    // R30-1: the CEDE wind-down ignores TERM so a reaper's kill+wait spans
    // it and the group KILL lands; the polling phase before the decision
    // stays killable (the ignore sits inside the cede branch, after the
    // KEEP return and before the first signal write).
    const watcher = watcherSource();
    const ignoreAt = watcher.indexOf("trap '' TERM");
    expect(ignoreAt).toBeGreaterThan(-1);
    expect(ignoreAt).toBeGreaterThan(
      watcher.indexOf('salvage_eligible "$elapsed"'),
    );
    expect(ignoreAt).toBeLessThan(
      watcher.indexOf('write_signal "$SUPERSEDE_FILE"'),
    );
  });

  it('reaps an already-exited watcher without failing the clean cede', () => {
    // Salvage arming exits the watcher on the spot; the cede path's
    // deliberate `exit 0` then runs the trap AFTER bash reaped the
    // subshell. The kill must not turn that clean exit into exit 1 under
    // the step's errexit, nor skip the SALVAGE_DIR cleanup.
    const trapLine = run.split('\n').find((l) => l.startsWith("trap '"));
    expect(trapLine).toContain("' EXIT");
    const runTrap = (plant) => {
      const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
      try {
        const harness = [
          'set -euo pipefail',
          `LOG_PATH="${join(dir, 'log')}"`,
          // R10-2: every cleanup path is agent-derivable — the poisoned
          // arm plants LOG_PATH as a directory holding a mode-000 child,
          // which makes rm -rf exit 1 (EACCES) and under errexit aborts
          // the rest of the trap; the sibling cleanups must still run.
          plant === 'dir'
            ? 'mkdir -p "$LOG_PATH"'
            : plant === 'poisoned'
              ? 'mkdir -p "$LOG_PATH/locked"; touch "$LOG_PATH/locked/inner"; chmod 000 "$LOG_PATH/locked"'
              : ': > "$LOG_PATH"',
          `PROXY_BIN="${join(dir, 'proxy')}"; mkdir -p "$PROXY_BIN"`,
          `SALVAGE_DIR="${join(dir, 'salvage')}"; mkdir -p "$SALVAGE_DIR"`,
          `SUPERSEDE_KILL_DIR="${join(dir, 'killdir')}"; mkdir -p "$SUPERSEDE_KILL_DIR"`,
          '( : ) &',
          'WATCHER_PID=$!',
          'wait "$WATCHER_PID"',
          trapLine,
          'exit 0',
        ].join('\n');
        const r = spawnSync('bash', ['-c', harness], { encoding: 'utf8' });
        expect(r.status).toBe(0);
        expect(existsSync(join(dir, 'salvage'))).toBe(false);
        expect(existsSync(join(dir, 'proxy'))).toBe(false);
        expect(existsSync(join(dir, 'killdir'))).toBe(false);
      } finally {
        try {
          chmodSync(join(dir, 'log', 'locked'), 0o755);
        } catch {
          // Not planted in the file/dir arms.
        }
        rmSync(dir, { recursive: true, force: true });
      }
    };
    runTrap('file');
    // LOG_PATH is agent-derivable (RUNNER_TEMP + PR number): a planted
    // DIRECTORY there must not abort the trap's first clause and leak the
    // watcher reap / SALVAGE_DIR cleanup (rm -f exits 1 on a directory).
    runTrap('dir');
    // R10-2: the same plant hardened against removal — a child chmod 000
    // makes rm -rf fail EACCES (-f does not suppress that on existing
    // operands). Without the || true guards the failing clause aborts the
    // trap and silently skips the PROXY_BIN/SALVAGE_DIR/SUPERSEDE_KILL_DIR
    // cleanups this PR added, leaking every later run's temp dirs into the
    // persistent self-hosted runner.
    runTrap('poisoned');
  });

  it('wires the salvage outputs into the historical-head note step', () => {
    expect(run).toContain('echo "salvaged=true"');
    expect(run).toContain('salvage_moved_to=');
    const note = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Report salvaged historical-head review',
    );
    expect(note).toBeTruthy();
    expect(note.env.MOVED_TO).toBe(
      '${{ steps.review.outputs.salvage_moved_to }}',
    );
    expect(note.if).toContain("steps.review.outputs.salvaged == 'true'");
    expect(note.if).toContain(
      "steps.review.outputs.review_completed == 'true'",
    );
    // Docs-only medium never posts, so a "posted against" note would be
    // false there.
    expect(note.if).toContain(
      "steps.review.outputs.docs_only_medium != 'true'",
    );
    expect(note.run).toContain('<!-- qwen-review-salvaged');
    // R32-2: the note claims the historical anchor only after reading back
    // the posted review's commit_id — a restart that completed at the NEW
    // head must not be announced as a post against the old one.
    const readBack = note.run.indexOf('.commit_id');
    const gate = note.run.indexOf('"$posted_sha" != "$EXPECTED_HEAD_SHA"');
    const post = note.run.indexOf('gh pr comment');
    expect(readBack).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(readBack);
    expect(post).toBeGreaterThan(gate);
  });

  it('posts the historical-head note only when the review landed on the reviewed head (replayed note step)', () => {
    const note = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Report salvaged historical-head review',
    );
    const replay = (postedShas) => {
      const dir = mkdtempSync(join(tmpdir(), 'review-note-'));
      try {
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        const ghLog = join(dir, 'gh.log');
        writeFileSync(
          join(bin, 'gh'),
          [
            '#!/bin/bash',
            `echo "$*" >> "${ghLog}"`,
            'case "$*" in',
            '  "api user --jq .login") echo bot ;;',
            // The --jq projection is gh-side; the stub answers with the
            // projected commit_id lines, chronological like the API.
            '  *"/pulls/1/reviews"*) printf "%s\\n" "$POSTED_SHAS" ;;',
            '  "pr comment"*) exit 0 ;;',
            '  *) exit 1 ;;',
            'esac',
          ].join('\n') + '\n',
        );
        chmodSync(join(bin, 'gh'), 0o755);
        const r = spawnSync('bash', ['-c', note.run], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            GITHUB_REPOSITORY: 'o/r',
            PR_NUMBER: '1',
            EXPECTED_HEAD_SHA: 'head-a',
            MOVED_TO: 'head-b',
            RUN_URL: 'https://example.test/run',
            POSTED_SHAS: postedShas.join('\n'),
          },
        });
        return {
          status: r.status,
          stdout: r.stdout,
          posted: readFileSync(ghLog, 'utf8').includes('pr comment'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    // The latest bot review is anchored at the reviewed head: note posted.
    const landed = replay(['head-old', 'head-a']);
    expect(landed.status).toBe(0);
    expect(landed.posted).toBe(true);
    // The latest bot review sits on the NEW head (a restart completed
    // there): no historical-head claim, a warning, still exit 0.
    const restarted = replay(['head-a', 'head-b']);
    expect(restarted.status).toBe(0);
    expect(restarted.posted).toBe(false);
    expect(restarted.stdout).toContain('::warning::salvage note skipped');
  });

  it('exports the salvage-post contract to the agent only where the watcher arms (shape)', () => {
    // R32-2: the skill's anchorsAtRisk=true rule re-anchors unless the
    // environment carries the CI salvage contract; the export sits inside
    // the AUTO_REVIEW-gated arming block, so an explicit run (no watcher,
    // any marker forged) never carries it. Cross-pinned with
    // packages/core/src/skills/bundled/review/SKILL.test.ts, which pins the
    // rule's exception by the same name.
    const armAt = run.indexOf('if [ "${AUTO_REVIEW:-false}" = "true" ]; then');
    const exportAt = run.indexOf('export QWEN_REVIEW_SALVAGE_POST=1');
    const launchAt = run.indexOf('supersede_watcher &');
    expect(armAt).toBeGreaterThan(-1);
    expect(exportAt).toBeGreaterThan(armAt);
    expect(launchAt).toBeGreaterThan(exportAt);
    // Exactly one export site (the guard's comment names the variable too).
    expect(run.split('export QWEN_REVIEW_SALVAGE_POST').length).toBe(2);
  });

  // The marker -> outputs block sits OUTSIDE the retry-loop extraction
  // window (the window ends at the loop's column-0 `done`), so pin it by
  // executing it — a flipped marker condition or an unvalidated moved-to
  // ships green under shape checks alone.
  function salvageOutputsSource() {
    const start = run.indexOf(
      'if [ "${AUTO_REVIEW:-false}" = "true" ] && [ -f "$QWEN_CI_REVIEW_SALVAGE_OK_FILE" ] && live_head_moved; then',
    );
    const end = run.indexOf('\nfi', start) + '\nfi'.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return run.slice(start, end);
  }

  function liveHeadMovedSource() {
    return run.match(/live_head_moved\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  }

  function readHeadSignalSource() {
    return run.match(/read_head_signal\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  }

  function cedeSupersededSource() {
    return run.match(/cede_superseded\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  }

  // Drive the cede's SUPERSEDE_FILE read (read_head_signal) directly: the
  // swap-at-open / huge-plant witnesses need the read site itself, not the
  // retry loop around it.
  function runCedeRead({ swapOnRead = false, huge = false } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'review-cede-read-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      if (huge) {
        // yes(1), not /dev/zero | tr: same ~1.5GB non-hex plant, generated
        // at GB/s on GNU and BSD alike instead of ~65s per plant.
        spawnSync('sh', [
          '-c',
          `yes "${'a'.repeat(4096)}" | head -c 1500000000 > "${supersedeFile}"`,
        ]);
      } else {
        writeFileSync(supersedeFile, 'b'.repeat(40));
      }
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const timeoutPath = join(bin, 'timeout');
      writeFileSync(timeoutPath, boundedTimeoutStub());
      chmodSync(timeoutPath, 0o755);
      if (swapOnRead) {
        for (const name of ['head', 'cat']) {
          const stubPath = join(bin, name);
          writeFileSync(stubPath, swapAtOpenStub());
          chmodSync(stubPath, 0o755);
        }
      }
      const summary = join(dir, 'gss');
      const harness = [
        'set -euo pipefail',
        readHeadSignalSource(),
        cedeSupersededSource(),
        'PR_NUMBER=1; EXPECTED_HEAD_SHA=head-a',
        `SUPERSEDE_FILE="${supersedeFile}"`,
        `GITHUB_STEP_SUMMARY="${summary}"; : > "$GITHUB_STEP_SUMMARY"`,
        'cede_superseded',
      ].join('\n');
      const r = spawnSync('bash', ['-c', harness], {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          // Inherited captures would route the bounded read past the
          // bin stubs (R28-1).
          ...neutralizedRealPins(),
          PATH: `${bin}:${process.env.PATH}`,
        },
      });
      expect(r.status).toBe(0);
      return readFileSync(summary, 'utf8');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function runSalvageOutputs({
    autoReview = true,
    marker = 'head-a',
    movedTo = null,
    liveHead = 'head-b',
    movedToFifo = false,
    movedToSwapOnRead = false,
    movedToHuge = false,
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-out-'));
    try {
      const salvage = join(dir, 'salvage');
      mkdirSync(salvage);
      if (marker !== null) writeFileSync(join(salvage, 'salvage-ok'), marker);
      if (movedToHuge) {
        // ~1.5GB of non-hex chars: an unbounded cat slurps it past the
        // harness bound; head -c 64 reads 64 bytes and closes. Generated
        // by yes(1) — GB/s on GNU and BSD alike, where the /dev/zero | tr
        // pipeline measured ~65s per plant on a macOS host.
        spawnSync('sh', [
          '-c',
          `yes "${'a'.repeat(4096)}" | head -c 1500000000 > "${join(salvage, 'moved-to')}"`,
        ]);
      } else if (movedToFifo) {
        execFileSync('mkfifo', [join(salvage, 'moved-to')]);
      } else if (movedTo !== null) {
        writeFileSync(join(salvage, 'moved-to'), movedTo);
      }
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const ghPath = join(bin, 'gh');
      writeFileSync(ghPath, `#!/bin/bash\necho "${liveHead}"\n`);
      chmodSync(ghPath, 0o755);
      const timeoutPath = join(bin, 'timeout');
      writeFileSync(timeoutPath, boundedTimeoutStub());
      chmodSync(timeoutPath, 0o755);
      if (movedToSwapOnRead) {
        for (const name of ['head', 'cat']) {
          const stubPath = join(bin, name);
          writeFileSync(stubPath, swapAtOpenStub());
          chmodSync(stubPath, 0o755);
        }
      }
      const gho = join(dir, 'gho');
      const harness = [
        'set -euo pipefail',
        liveHeadMovedSource(),
        readHeadSignalSource(),
        'PR_NUMBER=1; REPO=o/r; EXPECTED_HEAD_SHA=head-a',
        `SALVAGE_DIR="${salvage}"`,
        `QWEN_CI_REVIEW_SALVAGE_OK_FILE="${salvage}/salvage-ok"`,
        `GITHUB_OUTPUT="${gho}"; : > "$GITHUB_OUTPUT"`,
        salvageOutputsSource(),
      ].join('\n');
      execFileSync('bash', ['-c', harness], {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          // Every inherited QWEN_CI_REAL_* capture neutralized (R28-1); the
          // replayed live_head_moved gate must decide through the PATH gh
          // stub (R16-1), and the swap witnesses through the bin
          // timeout/head stubs.
          ...neutralizedRealPins(),
          QWEN_CI_REAL_GH: '',
          // The block is AUTO_REVIEW-gated like every cede consumer: an
          // explicit run never arms the marker, so a marker there is a
          // forgery and must not turn into a historical-head note.
          AUTO_REVIEW: autoReview ? 'true' : 'false',
          PATH: `${bin}:${process.env.PATH}`,
        },
      });
      return readFileSync(gho, 'utf8').split('\n').filter(Boolean);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('writes the salvage outputs only for an armed marker and a real move (replayed block)', () => {
    const sha = 'b'.repeat(40);
    expect(runSalvageOutputs({ movedTo: sha })).toEqual([
      'salvaged=true',
      `salvage_moved_to=${sha}`,
    ]);
    // No marker: an ordinary run emits neither output (a flipped condition
    // would post the historical-head note on every run).
    expect(runSalvageOutputs({ marker: null })).toEqual([]);
    // Explicit runs (/review, review_requested, dispatch) arm no watcher,
    // so an armed marker plus a moved head there can only be a forgery:
    // the gate matches the five cede sites (R6-1/R7-1) and no
    // historical-head note posts from an explicit run.
    expect(runSalvageOutputs({ autoReview: false })).toEqual([]);
    // Marker armed but the watcher died before recording a destination.
    expect(runSalvageOutputs({})).toEqual([
      'salvaged=true',
      'salvage_moved_to=unknown',
    ]);
    // Forged marker, head NEVER moved: the outputs block follows the cede
    // sites' live-head re-check — no outputs, and the historical-head
    // note never posts on an unmoved PR. A failed gh read at decision
    // time (empty output) falls the same way.
    expect(runSalvageOutputs({ liveHead: 'head-a' })).toEqual([]);
    expect(runSalvageOutputs({ liveHead: '' })).toEqual([]);
  });

  it.skipIf(!hasMkfifo)(
    'never hangs the finished step on a planted moved-to FIFO (replayed block)',
    () => {
      // A FIFO planted at moved-to must not hang the finished step; the
      // bounded read degrades it to unknown inside the timeout bound.
      expect(runSalvageOutputs({ movedToFifo: true })).toEqual([
        'salvaged=true',
        'salvage_moved_to=unknown',
      ]);
    },
  );

  it('degrades a forged moved-to instead of injecting outputs (replayed block)', () => {
    // moved-to is agent-writable; embedded newlines would land as forged
    // name=value lines in $GITHUB_OUTPUT and flip gates like
    // docs_only_medium. Only the watcher's 40-hex shape passes.
    const forged = `${'a'.repeat(40)}\ndocs_only_medium=true\ncompletion_line=forged`;
    expect(runSalvageOutputs({ movedTo: forged })).toEqual([
      'salvaged=true',
      'salvage_moved_to=unknown',
    ]);
    expect(runSalvageOutputs({ movedTo: 'a'.repeat(41) })).toEqual([
      'salvaged=true',
      'salvage_moved_to=unknown',
    ]);
  });

  it.skipIf(!hasMkfifo)(
    'bounds the moved-to read against a rename-swapped FIFO (replayed block)',
    () => {
      // R8-10 (3/3): read_head_signal is one timeout-bounded, size-capped
      // open. A FIFO rename-swapped in at open time must degrade to
      // `unknown` inside the bound instead of hanging the finished step.
      expect(
        runSalvageOutputs({
          movedTo: 'b'.repeat(40),
          movedToSwapOnRead: true,
        }),
      ).toEqual(['salvaged=true', 'salvage_moved_to=unknown']);
    },
  );

  it('bounds the moved-to read against a huge plant (replayed block)', () => {
    // A huge regular plant must not be slurped into the command
    // substitution (unbounded, the ~1.5GB plant out-runs the harness
    // bound).
    expect(runSalvageOutputs({ movedToHuge: true })).toEqual([
      'salvaged=true',
      'salvage_moved_to=unknown',
    ]);
  });

  it.skipIf(!hasMkfifo)(
    'bounds the superseded read against a rename-swapped FIFO (replayed cede)',
    () => {
      // R8-10 (3/3): cede_superseded reads SUPERSEDE_FILE through
      // read_head_signal; a FIFO swapped in at open time must cede with
      // `unknown` inside the bound (an unbounded open wedges the exit and
      // this test dies on the harness timeout).
      expect(runCedeRead({ swapOnRead: true })).toContain('to unknown before');
    },
  );

  it('bounds the superseded read against a huge plant (replayed cede)', () => {
    // The control cedes with the recorded head; a huge plant must not be
    // slurped into the command substitution.
    expect(runCedeRead()).toContain(`to ${'b'.repeat(40)} before`);
    expect(runCedeRead({ huge: true })).toContain('to unknown before');
  });

  it('reads the salvage threshold from the repo variable with a 50 default', () => {
    const env = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Run review',
    ).env;
    expect(env.SALVAGE_ELAPSED_PERCENT_VAR).toBe(
      '${{ vars.QWEN_REVIEW_SALVAGE_ELAPSED_PERCENT }}',
    );
    expect(run).toContain('SALVAGE_ELAPSED_PERCENT=50');
  });

  it('sanitizes the salvage percent to a clamped decimal (replayed parse)', () => {
    // The parse sits OUTSIDE the retry-loop extraction window, so pin its
    // behavior by executing it: the digit guard, the 100 clamp, and the
    // decimal coercion a leading-zero value needs before $(( )) reads it.
    const start = run.indexOf(
      'SALVAGE_ELAPSED_PERCENT="${SALVAGE_ELAPSED_PERCENT_VAR:-}"',
    );
    const clamp = run.indexOf(
      'if [ "$SALVAGE_ELAPSED_PERCENT" -gt 100 ]',
      start,
    );
    const end = run.indexOf('\nfi', clamp) + '\nfi'.length;
    expect(start).toBeGreaterThan(-1);
    expect(clamp).toBeGreaterThan(start);
    expect(end).toBeGreaterThan(clamp);
    const block = run.slice(start, end);
    const parsePct = (value) =>
      execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail\n${block}\nprintf '%s' "$SALVAGE_ELAPSED_PERCENT"`,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, SALVAGE_ELAPSED_PERCENT_VAR: value },
        },
      );
    expect(parsePct('30')).toBe('30');
    expect(parsePct('')).toBe('50');
    expect(parsePct('abc')).toBe('50');
    expect(parsePct('150')).toBe('100');
    expect(parsePct('08')).toBe('8');
    expect(parsePct('050')).toBe('50');
    expect(parsePct('0050')).toBe('50');
    expect(parsePct('000')).toBe('0');
    expect(parsePct('1000')).toBe('100');
    // Bash wraps >= 2^63 silently: 2^63 read as a huge negative and 2^64
    // as exactly 0 — both made a one-second-old attempt KEEP, i.e. never
    // cede. The digit-count bound runs BEFORE the arithmetic.
    expect(parsePct('9223372036854775808')).toBe('100');
    expect(parsePct('18446744073709551616')).toBe('100');
  });

  it('skips a queued run whose event head went stale before review-pr spends setup', () => {
    // With cancel-in-progress scoped to `closed`, a synchronize run can wait
    // PENDING behind an in-flight review and outlive its own head; the delay
    // job's re-check is the cheap exit before review-pr's runner setup.
    const delay = doc.jobs['delay-automatic-review'].steps.find(
      (s) => s.id === 'pr_state',
    );
    expect(delay.env.EVENT_HEAD_SHA).toBe(
      '${{ github.event.pull_request.head.sha }}',
    );
    expect(delay.run).toContain('while this run queued');
    expect(delay.run).toContain('should_review=false');
    // The comparison direction is load-bearing — a one-keystroke
    // `!=` → `=` flip makes every run whose head did NOT move skip
    // itself, silently ending all delayed automatic reviews — so pin
    // the condition verbatim, not just its echo strings.
    expect(delay.run).toContain(
      'if [ -n "$EVENT_HEAD_SHA" ] && [ -n "$current_head" ] && [ "$current_head" != "$EVENT_HEAD_SHA" ]; then',
    );
  });

  // The replay stub still serves the reviews/runs lookups the PRE-removal
  // step used to make (running the served --jq programs through real jq),
  // so the attack shape below runs the old dedup path on the pre-round
  // workflow and fails there; hosts without jq skip honestly (the suite's
  // hasJq convention).
  const delayStepHasJq = (() => {
    try {
      execFileSync('jq', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!delayStepHasJq)(
    'reviews a delayed run even when the live head carries a posted bot review (dedup removed, R13-1)',
    () => {
      // The head-level dedup skipped a delayed run when the live head
      // carried a bot-review ledger anchor corroborated by a successful
      // run of this workflow. The reviewed agent authors every input that
      // lookup had — the marker sha and commit_id are caller-supplied on
      // POST reviews, and cede/skip/docs-only runs make "a successful run"
      // true without any posting — so a forged anchor plus one
      // posting-less green run skipped the head's review permanently. The
      // lookup's own arithmetic ranked a missed dedup (one duplicate
      // review) as cheap and a false skip (one lost review) as dear, so
      // the dedup is gone instead of growing another guard.
      const delay = doc.jobs['delay-automatic-review'].steps.find(
        (s) => s.id === 'pr_state',
      );
      // The step no longer queries reviews or runs — the only lookup left
      // is the state/draft/head re-check — and the corroboration's
      // actions:read permission left with it.
      expect(delay.run).not.toContain('pulls/${PR_NUMBER}/reviews');
      expect(delay.run).not.toContain('actions/runs');
      expect(delay.run).not.toContain('qwen-review-ledger');
      expect(
        doc.jobs['delay-automatic-review'].permissions.actions,
      ).toBeUndefined();
      const H = 'a'.repeat(40);
      const OTHER = 'b'.repeat(40);
      const ledgerFor = (sha) =>
        `findings posted <!-- qwen-review-ledger {"v":1,"round":2,"findings":[{"id":"R1-1","sev":"C"}],"sha":"${sha}"} -->`;
      const runDelayStep = ({
        currentHead = H,
        eventHead = H,
        reviews = [],
        apiStatus = 0,
        prState = 'OPEN',
        runPaths = [],
        runsStatus = 0,
      }) => {
        const dir = mkdtempSync(join(tmpdir(), 'review-delay-'));
        try {
          const bin = join(dir, 'bin');
          mkdirSync(bin);
          writeFileSync(
            join(bin, 'gh'),
            [
              '#!/bin/bash',
              'if [ "${1:-}" = "pr" ]; then',
              `  printf '%s\\tfalse\\t%s\\n' "$STUB_PR_STATE" "$STUB_CURRENT_HEAD"`,
              '  exit 0',
              'fi',
              'if [ "${1:-}" = "api" ]; then',
              '  shift',
              '  endpoint="$1"',
              '  filter=""',
              '  while [ $# -gt 0 ]; do',
              '    case "$1" in',
              '      --jq) filter="$2"; shift 2 ;;',
              '      --paginate) shift ;;',
              '      --*) echo "unknown flag: $1" >&2; exit 1 ;;',
              '      *) shift ;;',
              '    esac',
              '  done',
              '  case "$endpoint" in',
              '    *actions/runs*)',
              '      if [ "${STUB_RUNS_STATUS:-0}" != "0" ]; then',
              '        echo "gh api failed" >&2',
              '        exit "$STUB_RUNS_STATUS"',
              '      fi',
              `      printf '%s' "$STUB_RUNS" | jq -r "$filter"`,
              '      exit 0',
              '      ;;',
              '    *)',
              `      printf '%s' "$STUB_REVIEWS" | jq -r "$filter"`,
              '      exit "$STUB_API_STATUS"',
              '      ;;',
              '  esac',
              'fi',
              'exit 1',
            ].join('\n') + '\n',
          );
          chmodSync(join(bin, 'gh'), 0o755);
          const out = join(dir, 'gho');
          const summary = join(dir, 'gss');
          writeFileSync(out, '');
          writeFileSync(summary, '');
          execFileSync('bash', ['-c', delay.run], {
            encoding: 'utf8',
            timeout: 30_000,
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              GITHUB_REPOSITORY: 'o/r',
              PR_NUMBER: '7',
              EVENT_HEAD_SHA: eventHead,
              GITHUB_OUTPUT: out,
              GITHUB_STEP_SUMMARY: summary,
              STUB_PR_STATE: prState,
              STUB_CURRENT_HEAD: currentHead,
              STUB_REVIEWS: JSON.stringify(reviews),
              STUB_API_STATUS: String(apiStatus),
              STUB_RUNS: JSON.stringify({
                workflow_runs: runPaths.map((path) => ({ path })),
              }),
              STUB_RUNS_STATUS: String(runsStatus),
            },
          });
          return {
            outputs: readFileSync(out, 'utf8'),
            summary: readFileSync(summary, 'utf8'),
          };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };
      // The attack shape: an anchored bot review (marker sha == commit_id
      // == live head) corroborated by a green run of this workflow — the
      // exact shape a ceded, delay-skipped, or docs-only run records
      // without any posting. The pre-removal step skipped here
      // (should_review=false) — the permanent suppression R13-1 proved;
      // the head is reviewed instead, at the cost of one possible
      // duplicate review.
      const attackShape = runDelayStep({
        reviews: [
          { user: { login: botLogin }, body: ledgerFor(H), commit_id: H },
        ],
        runPaths: ['.github/workflows/qwen-code-pr-review.yml'],
      });
      expect(attackShape.outputs).toContain('should_review=true');
      expect(attackShape.summary).not.toContain('already carries');
      // Controls: the state guards keep their shape.
      expect(
        runDelayStep({ currentHead: OTHER, eventHead: H }).outputs,
      ).toContain('should_review=false');
      expect(runDelayStep({ prState: 'MERGED' }).outputs).toContain(
        'should_review=false',
      );
    },
  );
});

describe('review model canary routing', () => {
  const run = runReviewStep();

  it('wires the three model variables instead of pinning OPENAI_MODEL', () => {
    const step = parse(workflow).jobs['review-pr'].steps.find(
      (s) => s.name === 'Run review',
    );
    expect(step.env.REVIEW_MODEL_DEFAULT).toBe(
      '${{ vars.QWEN_PR_REVIEW_MODEL }}',
    );
    // Fork lanes must not route to the canary: hosted runners cannot reach
    // the internal canary endpoint, so the split is trusted-lane only.
    expect(step.env.REVIEW_MODEL_CANARY).toBe(
      "${{ needs.review-trust.outputs.untrusted == 'false' && vars.QWEN_PR_REVIEW_MODEL_CANARY || '' }}",
    );
    expect(step.env.REVIEW_MODEL_CANARY_PERCENT).toBe(
      "${{ needs.review-trust.outputs.untrusted == 'true' && '0' || vars.QWEN_PR_REVIEW_MODEL_CANARY_PERCENT }}",
    );
    // The canary cohort's optional endpoint pair: the URL is a variable,
    // the key is a secret, and neither is pinned into the script.
    expect(step.env.REVIEW_BASE_URL_CANARY).toBe(
      '${{ vars.QWEN_PR_REVIEW_BASE_URL_CANARY }}',
    );
    expect(step.env.REVIEW_API_KEY_CANARY).toBe(
      "${{ needs.review-trust.outputs.untrusted != 'true' && secrets.REVIEW_OPENAI_API_KEY_CANARY || '' }}",
    );
    // The runner class is wired from the runner context (not pinned), so the
    // endpoint override can gate itself to the self-hosted pool.
    expect(step.env.RUNNER_ENVIRONMENT).toBe('${{ runner.environment }}');
    // The env no longer carries the model itself: a literal there would make
    // every split a workflow edit, which is the thing a rollout must not need.
    expect(step.env.OPENAI_MODEL).toBeUndefined();

    // Selection runs before --model is built, and the run announces its
    // cohort: the model is recorded nowhere else a later comparison could
    // read it, so without the notice a rollout leaves no trace of which model
    // served a given review.
    const select = run.indexOf('REVIEW_COHORT=default');
    expect(select).toBeGreaterThan(-1);
    expect(select).toBeLessThan(run.indexOf('MODEL_ARGS=()'));
    expect(run.indexOf('::notice title=Review model::')).toBeGreaterThan(
      select,
    );
  });

  it('buckets by PR number and stays inside the configured percent', () => {
    const start = run.indexOf('canary_percent_effective() {');
    const end = run.indexOf('OPENAI_MODEL="${REVIEW_MODEL_DEFAULT:-}"', start);
    const block = run.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const pick = (defaultModel, canaryModel, percent, pr) =>
      execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail\n${block}\nif [ "$REVIEW_COHORT" = canary ]; then printf '%s' "$REVIEW_MODEL_CANARY"; else printf '%s' "$REVIEW_MODEL_DEFAULT"; fi`,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            REVIEW_MODEL_DEFAULT: defaultModel,
            REVIEW_MODEL_CANARY: canaryModel,
            REVIEW_MODEL_CANARY_PERCENT: percent,
            PR_NUMBER: pr,
          },
        },
      ).trim();

    // Off unless a percent is set: merging this changes nothing, which is
    // what makes the rollout a variable change and its revert one too.
    for (const percent of ['', '0', 'abc']) {
      expect(pick('main', 'canary', percent, '12345')).toBe('main');
    }
    // No canary model, no split, however high the percent goes.
    expect(pick('main', '', '100', '12345')).toBe('main');
    expect(pick('main', 'canary', '100', '12345')).toBe('canary');

    // Whole buckets only, measured as an effect: at 10%, sweep the full
    // bucket range and pin exactly which PRs are selected. This dominates a
    // single boundary pair, and two identical calls are self-equality.
    const canaried = execFileSync(
      'bash',
      [
        '-c',
        `set -euo pipefail\nREVIEW_MODEL_CANARY=canary\nREVIEW_MODEL_CANARY_PERCENT=10\nfor PR_NUMBER in {12300..12399}; do\n${block}\nif [ "$REVIEW_COHORT" = canary ]; then echo "$PR_NUMBER"; fi; done`,
      ],
      { encoding: 'utf8' },
    )
      .trim()
      .split('\n');
    expect(canaried).toEqual(
      Array.from({ length: 10 }, (_, index) => String(12300 + index * 10)),
    );
    for (const decade of [12300, 12310]) {
      for (let bucket = 0; bucket < 10; bucket++) {
        expect(pick('main', 'canary', '80', String(decade + bucket))).toBe(
          bucket < 8 ? 'canary' : 'main',
        );
      }
    }

    // Repository-variable typos fail toward off, never toward full rollout.
    // One row per clamp step; deleting that step alone flips its row. The
    // 20-digit value is the digit bound's: bash wraps it to 50.
    expect(pick('main', 'canary', '08', '12307')).toBe('canary');
    expect(pick('main', 'canary', '08', '12308')).toBe('main');
    expect(pick('main', 'canary', '0050', '12324')).toBe('canary');
    expect(pick('main', 'canary', '250', '12399')).toBe('main');
    expect(pick('main', 'canary', '18446744073709551666', '12300')).toBe(
      'main',
    );

    // A PR number that cannot be read keeps the default rather than guessing.
    expect(pick('main', 'canary', '100', '')).toBe('main');
    expect(pick('main', 'canary', '100', 'x123')).toBe('main');
  });

  // The rows above supply their own positional arguments, so they cannot see
  // the four the workflow actually passes: transposing the default and canary
  // arguments inverts the rollout, and swapping PR_NUMBER for a per-run value
  // loses the bucket entirely — both with every row above still green. Slice
  // the real block (helper, router, trim, call site, endpoint override,
  // endpoint-host capture) and execute it with the values the step's `env:`
  // supplies. The slice ends before the fork-lane model proxy (it needs a
  // Docker daemon); the notice and MODEL_ARGS are replayed verbatim from the
  // workflow below, pinned by string containment so an edit on either side
  // turns red here.
  it('routes and reports at the real call site, not a paraphrase of it', () => {
    // The slice ends at the endpoint-host capture: the fork-lane model proxy
    // between it and the notice needs a Docker daemon, which this suite must
    // not require. The notice and MODEL_ARGS below consume only
    // OPENAI_MODEL/OPENAI_BASE_URL/OPENAI_API_KEY, whose routing (incl. the
    // canary endpoint swap) the slice executes for real.
    const start = run.indexOf('canary_percent_effective() {');
    const notice = run.indexOf('echo "::notice title=Review model::');
    const hostCapture = run.indexOf(
      'REVIEW_ENDPOINT_HOST="$(openai_base_host)"',
    );
    expect(hostCapture).toBeGreaterThan(-1);
    expect(hostCapture).toBeLessThan(notice);
    const end =
      run.indexOf('\n', hostCapture + 'REVIEW_ENDPOINT_HOST='.length) + 1;
    expect(start).toBeGreaterThan(-1);
    expect(notice).toBeGreaterThan(start);
    expect(end).toBeGreaterThan(hostCapture);
    // The step logs the pre-override host under its own label; reverting that
    // rename would report a same-named value the notice no longer means.
    expect(run).toContain('echo "initial_openai_host=${openai_host}"');
    expect(run).not.toContain('echo "openai_host=${openai_host}"');
    // The notice derives its endpoint host from openai_base_host(), which the
    // workflow defines above configure_qwen_network — outside this slice, and
    // shared with the proxy bypass. Deleting that helper must fail here.
    const helperStart = run.indexOf('openai_base_host() {');
    expect(helperStart).toBeGreaterThan(-1);
    const helperEnd = run.indexOf('\n}', helperStart) + '\n}'.length;
    // The notice line and the MODEL_ARGS block are quoted verbatim from the
    // workflow (the slice stops at the proxy); asserting their exact text
    // keeps this a replay of the real call site, not a paraphrase.
    const noticeLine =
      'echo "::notice title=Review model::${OPENAI_MODEL:-<CLI default>} (PR #${PR_NUMBER:-?}, canary ${CANARY_PERCENT_EFFECTIVE}%, bucket ${REVIEW_BUCKET}/${REVIEW_BUCKET_COUNT}, cohort ${REVIEW_COHORT}, endpoint ${REVIEW_ENDPOINT_HOST})"';
    const modelArgsBlock =
      'MODEL_ARGS=()\nif [ -n "${OPENAI_MODEL:-}" ]; then\n  MODEL_ARGS=(--model "$OPENAI_MODEL")\nfi';
    expect(run).toContain(noticeLine);
    expect(run).toContain(modelArgsBlock);
    // Where MODEL_ARGS sits is the contract, not that it exists: the block
    // must follow the endpoint override that sets OPENAI_MODEL, or the real
    // workflow passes `--model canary-model` while the notice announces the
    // default — the mismatch the whole fallback exists to prevent (R3-23).
    const modelArgsAt = run.indexOf(modelArgsBlock);
    expect(modelArgsAt).toBeGreaterThan(end);
    expect(modelArgsAt).toBeLessThan(
      run.indexOf('"${MODEL_ARGS[@]}"', modelArgsAt),
    );
    const block = `${run.slice(helperStart, helperEnd)}\n${run.slice(start, end)}\n${noticeLine}\n${modelArgsBlock}`;

    // GITHUB_RUN_ID is pinned so the fourth argument cannot be swapped for a
    // per-run value unnoticed: 9999999 % 10 = 9 is outside every percent a
    // case below configures, so such a swap routes to the default model.
    const serve = (canary, percent, pr) =>
      execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail\n${block}\nprintf '%s' "$OPENAI_MODEL|${'${MODEL_ARGS[*]-}'}"`,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            REVIEW_MODEL_DEFAULT: 'default-model',
            REVIEW_MODEL_CANARY: canary,
            REVIEW_MODEL_CANARY_PERCENT: percent,
            OPENAI_BASE_URL: 'https://default.example.com/v1',
            OPENAI_API_KEY: 'default-key',
            REVIEW_BASE_URL_CANARY: '',
            REVIEW_API_KEY_CANARY: '',
            PR_NUMBER: pr,
            GITHUB_RUN_ID: '9999999',
          },
        },
      );

    // 12300 % 10 = 0 is inside a 10% split; 12301 % 10 = 1 is not. The
    // notice's model field is anchored — a bare 'canary' check is satisfied
    // by the percent suffix even when the model field is wrong.
    expect(serve('canary-model', '10', '12300')).toBe(
      '::notice title=Review model::canary-model (PR #12300, canary 10%, bucket 0/10, cohort canary, endpoint default.example.com)\n' +
        'canary-model|--model canary-model',
    );
    expect(serve('canary-model', '10', '12301')).toBe(
      '::notice title=Review model::default-model (PR #12301, canary 10%, bucket 1/10, cohort default, endpoint default.example.com)\n' +
        'default-model|--model default-model',
    );

    // A percent that is not a multiple of ten switches the bucket count to
    // 100, so a notice hard-coding the count prints a bucket the split never
    // used: 12387 % 100 = 87 is outside 8%, 12307 % 100 = 7 is inside it.
    expect(serve('canary-model', '8', '12387')).toBe(
      '::notice title=Review model::default-model (PR #12387, canary 8%, bucket 87/100, cohort default, endpoint default.example.com)\n' +
        'default-model|--model default-model',
    );
    expect(serve('canary-model', '8', '12307')).toBe(
      '::notice title=Review model::canary-model (PR #12307, canary 8%, bucket 7/100, cohort canary, endpoint default.example.com)\n' +
        'canary-model|--model canary-model',
    );

    // The notice reports the percent the router APPLIED, not the configured
    // one. Both of these clamp to off, so the raw variable would announce a
    // canary cohort that never ran — '10 ' is the silent spelling, since
    // nothing about `canary 10 %` looks malformed.
    for (const percent of ['250', '10 ']) {
      expect(serve('canary-model', percent, '12309')).toBe(
        `::notice title=Review model::default-model (PR #12309, canary 0%, bucket 9/10, cohort default, endpoint default.example.com)\n` +
          'default-model|--model default-model',
      );
    }

    // A padded canary name must not reach --model verbatim: the provider
    // rejects it and that failure is terminal for the whole cohort. Trimming
    // still leaves whitespace-only meaning "no split", not an invented one.
    expect(serve(' canary-model ', '100', '12345')).toBe(
      '::notice title=Review model::canary-model (PR #12345, canary 100%, bucket 5/10, cohort canary, endpoint default.example.com)\n' +
        'canary-model|--model canary-model',
    );
    expect(serve('   ', '100', '12345')).toBe(
      '::notice title=Review model::default-model (PR #12345, canary 100%, bucket 5/10, cohort default, endpoint default.example.com)\n' +
        'default-model|--model default-model',
    );
  });

  // The endpoint override lives inside the same sliced block, so the real
  // call site is exercised again — with the base endpoint env present this
  // time, plus per-row canary URL/key. The override must never leak the
  // default key to another provider, and must never touch the default
  // cohort's endpoint.
  it('moves the endpoint only for the canary cohort, and only with its own key', () => {
    const start = run.indexOf('canary_percent_effective() {');
    const notice = run.indexOf('echo "::notice title=Review model::');
    const hostCapture = run.indexOf(
      'REVIEW_ENDPOINT_HOST="$(openai_base_host)"',
    );
    expect(hostCapture).toBeGreaterThan(-1);
    expect(hostCapture).toBeLessThan(notice);
    const end =
      run.indexOf('\n', hostCapture + 'REVIEW_ENDPOINT_HOST='.length) + 1;
    const helperStart = run.indexOf('openai_base_host() {');
    expect(helperStart).toBeGreaterThan(-1);
    const helperEnd = run.indexOf('\n}', helperStart) + '\n}'.length;
    const noticeLine =
      'echo "::notice title=Review model::${OPENAI_MODEL:-<CLI default>} (PR #${PR_NUMBER:-?}, canary ${CANARY_PERCENT_EFFECTIVE}%, bucket ${REVIEW_BUCKET}/${REVIEW_BUCKET_COUNT}, cohort ${REVIEW_COHORT}, endpoint ${REVIEW_ENDPOINT_HOST})"';
    expect(run).toContain(noticeLine);
    const block = `${run.slice(helperStart, helperEnd)}\n${run.slice(start, end)}\n${noticeLine}`;

    const serve = (
      canary,
      percent,
      pr,
      canaryUrl,
      canaryKey,
      dflt,
      runnerEnv,
    ) =>
      execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail\n${block}\nprintf '%s' "$OPENAI_MODEL|$REVIEW_COHORT|$OPENAI_BASE_URL|$OPENAI_API_KEY"`,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            REVIEW_MODEL_DEFAULT: dflt ?? 'default-model',
            REVIEW_MODEL_CANARY: canary,
            REVIEW_MODEL_CANARY_PERCENT: percent,
            PR_NUMBER: pr,
            OPENAI_BASE_URL: 'https://default.example.com/v1',
            OPENAI_API_KEY: 'default-key',
            REVIEW_BASE_URL_CANARY: canaryUrl ?? '',
            REVIEW_API_KEY_CANARY: canaryKey ?? '',
            // The endpoint override is gated to the self-hosted pool; the
            // rows below exercise that pool unless they name another class.
            RUNNER_ENVIRONMENT: runnerEnv ?? 'self-hosted',
          },
        },
      );

    // Full pair configured: the canary cohort moves model, URL and key
    // together. 12300 % 10 = 0 is inside the 10% split.
    expect(
      serve(
        'canary-model',
        '10',
        '12300',
        'https://canary.example.com/v1',
        'canary-key',
      ),
    ).toBe(
      '::notice title=Review model::canary-model (PR #12300, canary 10%, bucket 0/10, cohort canary, endpoint canary.example.com)\n' +
        'canary-model|canary|https://canary.example.com/v1|canary-key',
    );

    // A canary URL without its own key must not receive the default key:
    // the cohort degrades to the default model and endpoint, with a warning.
    const noKey = serve(
      'canary-model',
      '10',
      '12300',
      'https://canary.example.com/v1',
      undefined,
    );
    expect(noKey).toBe(
      '::warning::canary endpoint unusable (REVIEW_OPENAI_API_KEY_CANARY missing or QWEN_PR_REVIEW_BASE_URL_CANARY unparseable); falling back to the default cohort.\n' +
        '::notice title=Review model::default-model (PR #12300, canary 10%, bucket 0/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // A key without a URL is inert: the model split still applies, the
    // endpoint stays with the default gateway.
    expect(serve('canary-model', '10', '12300', undefined, 'canary-key')).toBe(
      '::notice title=Review model::canary-model (PR #12300, canary 10%, bucket 0/10, cohort canary, endpoint default.example.com)\n' +
        'canary-model|canary|https://default.example.com/v1|default-key',
    );

    // The default cohort never touches the canary endpoint, even when the
    // pair is fully configured. 12301 % 10 = 1 is outside the 10% split.
    expect(
      serve(
        'canary-model',
        '10',
        '12301',
        'https://canary.example.com/v1',
        'canary-key',
      ),
    ).toBe(
      '::notice title=Review model::default-model (PR #12301, canary 10%, bucket 1/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // Same model on both cohorts (a pure endpoint quota split): the bucket
    // decides, names no longer matter. 12307 % 10 = 7 is inside 80%.
    expect(
      serve(
        'same-model',
        '80',
        '12307',
        'https://username:password@canary.example.com/v1?token=secret',
        'canary-key',
        'same-model',
      ),
    ).toBe(
      '::notice title=Review model::same-model (PR #12307, canary 80%, bucket 7/10, cohort canary, endpoint canary.example.com)\n' +
        'same-model|canary|https://username:password@canary.example.com/v1?token=secret|canary-key',
    );

    // ...and the same-model split still respects the bucket boundary:
    // 12308 % 10 = 8 is outside an 80% split, so no override.
    expect(
      serve(
        'same-model',
        '80',
        '12308',
        'https://canary.example.com/v1',
        'canary-key',
        'same-model',
      ),
    ).toBe(
      '::notice title=Review model::same-model (PR #12308, canary 80%, bucket 8/10, cohort default, endpoint default.example.com)\n' +
        'same-model|default|https://default.example.com/v1|default-key',
    );

    // An unparseable canary URL degrades like a missing key.
    const badUrl = serve(
      'canary-model',
      '10',
      '12300',
      'not a url',
      'canary-key',
    );
    expect(badUrl).toBe(
      '::warning::canary endpoint unusable (REVIEW_OPENAI_API_KEY_CANARY missing or QWEN_PR_REVIEW_BASE_URL_CANARY unparseable); falling back to the default cohort.\n' +
        '::notice title=Review model::default-model (PR #12300, canary 10%, bucket 0/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // The endpoint override is gated to the self-hosted pool: the canary
    // gateway (CN MaaS) is unreachable from GitHub-hosted runners, the lane
    // fork-PR reviews route to (2026-11-28, runs 46091896299 / 46091914221).
    // A fully-configured pair on a hosted runner keeps the default cohort,
    // and the warning records the runner.environment it resolved. The
    // self-hosted apply is the first row above; these rows name the class as
    // the seventh argument so one harness covers every runner class.
    expect(
      serve(
        'canary-model',
        '10',
        '12300',
        'https://canary.example.com/v1',
        'canary-key',
        undefined,
        'github-hosted',
      ),
    ).toBe(
      "::warning::canary endpoint is served only to the self-hosted pool; runner.environment='github-hosted' cannot reach it, falling back to the default cohort.\n" +
        '::notice title=Review model::default-model (PR #12300, canary 10%, bucket 0/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // Fail-closed: an unset runner class also keeps the default, and the
    // warning names the unset class rather than claiming an observed one.
    expect(
      serve(
        'canary-model',
        '10',
        '12300',
        'https://canary.example.com/v1',
        'canary-key',
        undefined,
        '',
      ),
    ).toBe(
      "::warning::canary endpoint is served only to the self-hosted pool; runner.environment='<unset>' cannot reach it, falling back to the default cohort.\n" +
        '::notice title=Review model::default-model (PR #12300, canary 10%, bucket 0/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // Key/URL validity is checked before the runner gate, so a misconfigured
    // pair reports the specific "unusable" reason even on a hosted runner.
    expect(
      serve(
        'canary-model',
        '10',
        '12300',
        'not a url',
        'canary-key',
        undefined,
        'github-hosted',
      ),
    ).toBe(
      '::warning::canary endpoint unusable (REVIEW_OPENAI_API_KEY_CANARY missing or QWEN_PR_REVIEW_BASE_URL_CANARY unparseable); falling back to the default cohort.\n' +
        '::notice title=Review model::default-model (PR #12300, canary 10%, bucket 0/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // A model-only canary (no canary URL) is untouched by the gate: the model
    // split still applies on a hosted runner, over the reachable default
    // gateway.
    expect(
      serve(
        'canary-model',
        '10',
        '12300',
        undefined,
        undefined,
        undefined,
        'github-hosted',
      ),
    ).toBe(
      '::notice title=Review model::canary-model (PR #12300, canary 10%, bucket 0/10, cohort canary, endpoint default.example.com)\n' +
        'canary-model|canary|https://default.example.com/v1|default-key',
    );
  });
});

describe('stale agent-home reclaim guard (#16616)', () => {
  const cleanStep = () =>
    parse(workflow).jobs['review-pr'].steps.find(
      (s) => s.name === 'Clean stale agent state',
    ).run;

  // The guard block ends before the stage-draft sweep; slicing keeps the
  // executed body to the agent-home logic so the fixture needs no git tree.
  const guardBody = () => {
    const run = cleanStep();
    const end = run.indexOf('rm -f /tmp/stage-*.md');
    expect(end).toBeGreaterThan(-1);
    return run.slice(0, end);
  };

  const runGuard = (
    runnerTemp,
    {
      sudoBlocked = false,
      sudoDeletes = false,
      sudoChownRepairs = false,
      chmodBlocked = false,
      binDir,
    } = {},
  ) => {
    binDir = binDir ?? join(runnerTemp, 'stub-bin');
    mkdirSync(binDir, { recursive: true });
    // A chmod that always fails leaves a mode-0555 copy unremovable, which is
    // the shape the drain reports rather than deletes.
    if (chmodBlocked) {
      const chmodStub = join(binDir, 'chmod');
      writeFileSync(chmodStub, '#!/bin/sh\nexit 1\n');
      chmodSync(chmodStub, 0o755);
    }
    if (sudoBlocked || sudoDeletes || sudoChownRepairs) {
      const sudoStub = join(binDir, 'sudo');
      writeFileSync(
        sudoStub,
        // 'deletes' emulates the reclaim a passwordless-sudo pool member
        // performs: make the target writable for this uid, then delete it.
        // Keyed on the subcommand, because the ladder calls it twice — a stub
        // that deleted on both legs would keep the primary reclaim's case
        // green after that leg was deleted. 'repairs' emulates the fallback's
        // shape instead — the sudo rm leg fails and the chown leg is what
        // hands the directory back, leaving the unprivileged retry to remove
        // it.
        sudoDeletes
          ? '#!/bin/sh\n[ "$2" = rm ] || exit 1\nfor last in "$@"; do :; done\nchmod -R u+rwX "$last" 2>/dev/null || true\nexec rm -rf -- "$last"\n'
          : sudoChownRepairs
            ? '#!/bin/sh\n[ "$2" = rm ] && exit 1\nfor last in "$@"; do :; done\nchmod -R u+rwX "$last"\n'
            : '#!/bin/sh\nexit 1\n',
      );
      chmodSync(sudoStub, 0o755);
    }
    return spawnSync('bash', ['-c', guardBody()], {
      env: {
        ...process.env,
        RUNNER_TEMP: runnerTemp,
        ...(sudoBlocked || sudoDeletes || sudoChownRepairs || chmodBlocked
          ? { PATH: `${binDir}:/usr/bin:/bin` }
          : {}),
      },
      encoding: 'utf8',
    });
  };

  // A same-parent rename of a mode-0555 directory needs only the parent's
  // write bit on Linux; BSD-derived kernels also rewrite the moved
  // directory's `..` entry and answer EACCES. The review pool is Linux-only,
  // so the case runs where the mechanism it pins actually exists.
  const renamesForeignDir = process.platform === 'linux';

  it('reclaims a stale home and leaves a fresh runner-writable one', () => {
    const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
    try {
      const stale = join(runnerTemp, 'qwen-home');
      mkdirSync(stale);
      writeFileSync(join(stale, 'settings.json'), '{}');
      const out = runGuard(runnerTemp);
      expect(out.status, out.stderr).toBe(0);
      expect(existsSync(join(stale, 'settings.json'))).toBe(false);
      // The fresh home must accept the settings write that killed #16610.
      writeFileSync(join(stale, 'settings.json'), '{}');
    } finally {
      rmSync(runnerTemp, { recursive: true, force: true });
    }
  });

  it('fails before checkout when an unlinkable home survives and sudo is unavailable', () => {
    // A read-only parent makes the home unlinkable for this uid without
    // needing a second account; with sudo stubbed out, the guard must
    // exit 1 and name the directory instead of proceeding.
    const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
    const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
    const stale = join(runnerTemp, 'qwen-home');
    mkdirSync(stale);
    chmodSync(runnerTemp, 0o555);
    try {
      const out = runGuard(runnerTemp, { sudoBlocked: true, binDir });
      expect(out.status).toBe(1);
      expect(out.stdout).toContain('stale qwen-home survives cleanup');
      expect(out.stdout).toContain(stale);
      // The read-only parent is what refuses the rename, so the success line
      // must not appear: an ungated echo would tell the operator a leftover
      // was preserved at a path that was never created, right above the
      // ::error:: that aborts the job.
      expect(out.stdout).not.toContain('moved it to');
    } finally {
      chmodSync(runnerTemp, 0o755);
      rmSync(runnerTemp, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('rejects a fresh home the runner user cannot write AND traverse', () => {
    // -w alone would pass a mode-0600 home; settings.json needs w+x.
    const run = cleanStep();
    expect(run).toContain('[ ! -w "$QWEN_HOME" ] || [ ! -x "$QWEN_HOME" ]');
    expect(run).toContain('fresh qwen-home is not writable');
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'escalates to sudo before quarantining a home rm cannot unlink',
    () => {
      // Rung order is load-bearing: quarantining a home that sudo could have
      // deleted would strand the previous run's home on every review. A
      // mode-0555 directory is unlinkable for this uid but reclaimable by
      // the sudo stub, so the quarantine must not fire.
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
      const stale = join(runnerTemp, 'qwen-home');
      mkdirSync(stale);
      writeFileSync(join(stale, 'settings.json'), '{}');
      chmodSync(stale, 0o555);
      try {
        const out = runGuard(runnerTemp, { sudoDeletes: true, binDir });
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).not.toContain('moved it to');
        expect(existsSync(join(stale, 'settings.json'))).toBe(false);
        expect(
          readdirSync(runnerTemp).filter((n) =>
            n.startsWith('qwen-home.stale-'),
          ),
        ).toEqual([]);
        // The fresh home must accept the settings write that killed #16610.
        writeFileSync(join(stale, 'settings.json'), '{}');
      } finally {
        if (existsSync(stale)) chmodSync(stale, 0o755);
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced() || !renamesForeignDir)(
    'quarantines a home neither rm nor sudo can delete instead of failing',
    () => {
      // The pool members without passwordless sudo: the job still has write
      // access to RUNNER_TEMP, and a same-parent rename needs only that, so
      // the review proceeds on a fresh home and the leftover is preserved
      // (and named) under a timestamped path.
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
      const stale = join(runnerTemp, 'qwen-home');
      mkdirSync(stale);
      writeFileSync(join(stale, 'settings.json'), '{"tools":{}}');
      chmodSync(stale, 0o555);
      try {
        const out = runGuard(runnerTemp, { sudoBlocked: true, binDir });
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('moved it to');
        const quarantine = readdirSync(runnerTemp).find((name) =>
          name.startsWith('qwen-home.stale-'),
        );
        expect(quarantine).toBeTruthy();
        expect(existsSync(join(runnerTemp, quarantine, 'settings.json'))).toBe(
          true,
        );
        writeFileSync(join(stale, 'settings.json'), '{}');
      } finally {
        for (const name of readdirSync(runnerTemp)) {
          try {
            chmodSync(join(runnerTemp, name), 0o755);
          } catch {
            // A quarantined home may already be gone; rm below is best-effort.
          }
        }
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'retries the unlink after the sudo chown fallback hands the home back',
    () => {
      // The chown leg exists for the shape where sudo rm fails but sudo can
      // still take the directory over, leaving the unprivileged retry to
      // remove it. Deleting that leg strands the home and hands the review
      // to the quarantine rung it was not meant to need.
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
      const stale = join(runnerTemp, 'qwen-home');
      mkdirSync(stale);
      writeFileSync(join(stale, 'settings.json'), '{}');
      chmodSync(stale, 0o555);
      try {
        const out = runGuard(runnerTemp, { sudoChownRepairs: true, binDir });
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).not.toContain('moved it to');
        expect(existsSync(join(stale, 'settings.json'))).toBe(false);
        writeFileSync(join(stale, 'settings.json'), '{}');
      } finally {
        if (existsSync(stale)) chmodSync(stale, 0o755);
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced() || !renamesForeignDir)(
    'drains an aged quarantine on a later run and spares the rest',
    () => {
      // Production shape: a foreign 0555 home whose own mtime is old. The
      // rung sets it aside without touching that mtime, so run one must
      // leave the copy alone (the sweep runs before the rung), and a later
      // run drains it only after a chmod — a hand-back restores the owner
      // without the write bit.
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
      const stale = join(runnerTemp, 'qwen-home');
      const keep = join(runnerTemp, 'triage-context');
      const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
      mkdirSync(stale);
      writeFileSync(join(stale, 'settings.json'), '{"tools":{}}');
      utimesSync(stale, fiveHoursAgo, fiveHoursAgo);
      chmodSync(stale, 0o555);
      try {
        const first = runGuard(runnerTemp, { sudoBlocked: true, binDir });
        expect(first.status, first.stderr).toBe(0);
        const quarantine = readdirSync(runnerTemp).find((name) =>
          name.startsWith('qwen-home.stale-'),
        );
        expect(quarantine).toBeTruthy();
        expect(existsSync(join(runnerTemp, quarantine, 'settings.json'))).toBe(
          true,
        );

        // An aged sibling the name filter must spare, and a quarantine a
        // prior run made from a recently written home, which the age gate
        // must spare.
        const fresh = 'qwen-home.stale-20260101T000001Z-2';
        mkdirSync(keep);
        utimesSync(keep, fiveHoursAgo, fiveHoursAgo);
        mkdirSync(join(runnerTemp, fresh));

        const second = runGuard(runnerTemp);
        expect(second.status, second.stderr).toBe(0);
        expect(existsSync(join(runnerTemp, quarantine))).toBe(false);
        expect(existsSync(keep)).toBe(true);
        expect(existsSync(join(runnerTemp, fresh))).toBe(true);
        // The live home survives both runs.
        expect(existsSync(join(runnerTemp, 'qwen-home'))).toBe(true);
      } finally {
        for (const name of readdirSync(runnerTemp)) {
          try {
            chmodSync(join(runnerTemp, name), 0o755);
          } catch {
            // A drained copy may already be gone.
          }
        }
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'does not follow a planted symlink while repairing mode bits',
    () => {
      // find matches a symlink by name and reports the link's own mtime, and
      // chmod -R follows a symlink operand — so without -type d, anyone able
      // to write RUNNER_TEMP could point this pre-checkout step at a tree
      // outside it.
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const victim = join(
        mkdtempSync(join(tmpdir(), 'qwen-home-victim-')),
        'd',
      );
      const lure = join(runnerTemp, 'qwen-home.stale-20260101T000000Z-3');
      try {
        mkdirSync(victim);
        writeFileSync(join(victim, 'file'), 'x');
        chmodSync(victim, 0o500);
        symlinkSync(victim, lure);
        const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
        lutimesSync(lure, fiveHoursAgo, fiveHoursAgo);
        const out = runGuard(runnerTemp);
        expect(out.status, out.stderr).toBe(0);
        expect(statSync(victim).mode & 0o200).toBe(0);
      } finally {
        chmodSync(victim, 0o755);
        rmSync(victim, { recursive: true, force: true });
        rmSync(runnerTemp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'reports a quarantine the drain could not remove instead of claiming a clean sweep',
    () => {
      // Silence would make "drained" and "never drainable" identical in the
      // log, while every later run re-walks the whole stranded tree.
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
      const stranded = join(runnerTemp, 'qwen-home.stale-20260101T000000Z-4');
      try {
        mkdirSync(stranded);
        writeFileSync(join(stranded, 'settings.json'), '{}');
        const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
        utimesSync(stranded, fiveHoursAgo, fiveHoursAgo);
        chmodSync(stranded, 0o555);
        const out = runGuard(runnerTemp, { chmodBlocked: true, binDir });
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('survived the drain');
        expect(out.stdout).toContain('qwen-home.stale-20260101T000000Z-4');
        expect(existsSync(stranded)).toBe(true);
      } finally {
        if (existsSync(stranded)) chmodSync(stranded, 0o755);
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it('keeps the step header honest about the fail-fast contract', () => {
    const stepIndex = workflow.indexOf("- name: 'Clean stale agent state'");
    const header = workflow.slice(stepIndex - 900, stepIndex);
    expect(header).not.toContain('never fail the job');
    expect(header).toContain('fails the job here, before checkout');
  });
});

describe('review /tmp isolation on self-hosted runners', () => {
  function tmpIsolationHelperSource() {
    const run = runReviewStep();
    const start = run.indexOf('REVIEW_TMP_ISOLATED=0');
    const call = '\nconfigure_review_tmp_isolation\n';
    const end = run.indexOf(call, start) + call.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return run.slice(start, end);
  }

  function offTmpTestBase() {
    const candidates = [process.env.RUNNER_TEMP, tmpdir(), '/var/tmp'];
    for (const candidate of candidates) {
      if (!candidate || !existsSync(candidate)) continue;
      const real = realpathSync(candidate);
      if (real !== '/tmp' && !real.startsWith('/tmp/')) return real;
    }
    throw new Error('Could not find an off-/tmp base directory for test');
  }

  function runTmpIsolationScenario({
    runnerEnvironment = 'self-hosted',
    tmpDirMode = 'plain',
    bwrapMode = 'ok',
    qwenBehavior = 'success',
    plantProxyBin = false,
    breakMkdir = false,
    breakChmod = false,
    realTimeoutEscalation = false,
    attemptTimeoutOverride,
    removeInnerTimeoutMutant = false,
    addForegroundMutant = false,
  } = {}) {
    const dir = realpathSync(
      mkdtempSync(join(offTmpTestBase(), 'review-tmp-iso-')),
    );
    const extraCleanups = [];
    try {
      const bin = join(dir, 'bin');
      const proxyBin = join(dir, 'proxy-bin');
      const workDir = join(dir, 'work');
      const scratch = join(dir, 'qwen-review-scratch.TEST1234');
      const externalTarget = join(dir, 'external-target');
      const bwrapLog = join(dir, 'bwrap.log');
      const timeoutLog = join(dir, 'timeout.log');
      const qwenLog = join(dir, 'qwen.log');
      const qwenPidFile = join(dir, 'qwen.pid');
      const grandchildPidFile = join(dir, 'grandchild.pid');
      const attemptFile = join(dir, 'attempts');
      mkdirSync(bin);
      mkdirSync(proxyBin);
      mkdirSync(workDir);
      mkdirSync(scratch);
      mkdirSync(externalTarget);
      writeFileSync(join(externalTarget, 'keep-me'), 'intact');
      writeFileSync(bwrapLog, '');
      writeFileSync(timeoutLog, '');
      writeFileSync(qwenLog, '');
      writeFileSync(qwenPidFile, '');
      writeFileSync(grandchildPidFile, '');
      writeFileSync(attemptFile, '');

      const writeExe = (parent, name, body) => {
        const p = join(parent, name);
        writeFileSync(p, body);
        chmodSync(p, 0o755);
        return p;
      };

      // In `realTimeoutEscalation` mode, model uutils coreutils timeout 0.10.0:
      // without --foreground it leads a process group (detached: true) and
      // group-TERMs `-child.pid` before escalating SIGKILL to `child.pid`;
      // with --foreground it signals ONLY `child.pid`, leaving descendants
      // alive. And model bubblewrap 0.11.1 (forks child, forwards neither
      // TERM nor KILL).
      const realTimeoutBin = realTimeoutEscalation
        ? writeExe(
            bin,
            'timeout',
            `#!/bin/bash\nexec "${process.execPath}" -e '
const fs = require("node:fs");
const cp = require("node:child_process");
const args = process.argv.slice(1);
fs.appendFileSync(process.env.TIMEOUT_LOG, args.join(" ") + "\\n");
let i = 0;
let foreground = false;
let killAfterMs = 0;
while (i < args.length && args[i].startsWith("-")) {
  if (args[i] === "--foreground") { foreground = true; i += 1; continue; }
  if (args[i].startsWith("--kill-after=")) {
    killAfterMs = Number.parseFloat(args[i].slice("--kill-after=".length)) * 1000;
    i += 1;
    continue;
  }
  break;
}
const durMs = Number.parseFloat(args[i]) * 1000;
const cmd = args.slice(i + 1);
const child = cp.spawn(cmd[0], cmd.slice(1), {
  stdio: "inherit",
  detached: !foreground,
});
let timedOut = false;
let killed = false;
let killTimer = null;
const termTimer = setTimeout(() => {
  timedOut = true;
  try { process.kill(foreground ? child.pid : -child.pid, "SIGTERM"); } catch {}
  if (killAfterMs > 0) {
    killTimer = setTimeout(() => {
      killed = true;
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    }, killAfterMs);
  }
}, durMs);
child.on("exit", (code, sig) => {
  clearTimeout(termTimer);
  if (killTimer) clearTimeout(killTimer);
  if (killed) process.exit(137);
  if (timedOut) process.exit(124);
  process.exit(code === null ? (sig ? 128 : 1) : code);
});
' -- "$@"\n`,
          )
        : writeExe(
            bin,
            'timeout',
            [
              '#!/bin/bash',
              'printf "%s\\n" "$*" >> "$TIMEOUT_LOG"',
              'while [ "$#" -gt 0 ]; do',
              '  case "$1" in',
              '    --foreground) shift ;;',
              '    --kill-after=*) shift ;;',
              '    *) shift; break ;;',
              '  esac',
              'done',
              'exec "$@"',
            ].join('\n') + '\n',
          );

      writeExe(bin, 'sleep', '#!/bin/bash\nexit 0\n');
      const realMkdir = writeExe(
        bin,
        'mkdir',
        breakMkdir
          ? '#!/bin/bash\nexit 1\n'
          : `#!/bin/bash\nexec "${realUtilityPath('mkdir')}" "$@"\n`,
      );
      const realChmod = writeExe(
        bin,
        'chmod',
        breakChmod
          ? '#!/bin/bash\nexit 1\n'
          : `#!/bin/bash\nexec "${realUtilityPath('chmod')}" "$@"\n`,
      );

      const realBwrap =
        bwrapMode === 'missing'
          ? ''
          : writeExe(
              bin,
              'bwrap',
              realTimeoutEscalation
                ? `#!/bin/bash\nexec "${process.execPath}" -e '
const fs = require("node:fs");
const cp = require("node:child_process");
const args = process.argv.slice(1);
fs.appendFileSync(process.env.BWRAP_LOG, args.join(" ") + "\\n");
const sep = args.indexOf("--");
const cmd = args.slice(sep + 1);
// Reproduce bubblewrap 0.11.1: spawn child and do NOT forward TERM/KILL.
const child = cp.spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });
process.on("SIGTERM", () => process.exit(143));
child.on("exit", (code, sig) => process.exit(code === null ? (sig ? 137 : 1) : code));
' -- "$@"\n`
                : [
                    '#!/bin/bash',
                    'printf "%s\\n" "$*" >> "$BWRAP_LOG"',
                    bwrapMode === 'probe_fail'
                      ? 'exit 1'
                      : [
                          'while [ "$#" -gt 0 ]; do',
                          '  if [ "$1" = "--" ]; then shift; break; fi',
                          '  shift',
                          'done',
                          'exec "$@"',
                        ].join('\n'),
                  ].join('\n') + '\n',
            );

      if (plantProxyBin) {
        writeExe(
          proxyBin,
          'bwrap',
          '#!/bin/bash\necho "HIJACKED_BWRAP" >&2\nexit 99\n',
        );
        writeExe(
          proxyBin,
          'mkdir',
          '#!/bin/bash\necho "HIJACKED_MKDIR" >&2\nexit 98\n',
        );
        writeExe(
          proxyBin,
          'chmod',
          '#!/bin/bash\necho "HIJACKED_CHMOD" >&2\nexit 97\n',
        );
      }

      const realRm = realUtilityPath('rm');
      const realLn = realUtilityPath('ln');
      const realChmodSys = realUtilityPath('chmod');
      writeExe(
        bin,
        'qwen',
        [
          '#!/bin/bash',
          'n=$(( $(wc -l < "$ATTEMPT_FILE") + 1 ))',
          'echo "$n" >> "$ATTEMPT_FILE"',
          'echo "attempt=$n tmpdir=${TMPDIR:-}" >> "$QWEN_LOG"',
          qwenBehavior === 'term_immune_hang'
            ? [
                'trap "" TERM',
                'echo "$$" > "$QWEN_PID_FILE"',
                'exec /bin/sleep 25',
              ].join('\n')
            : '',
          qwenBehavior === 'grandchild_pipe_hang'
            ? [
                'echo "$$" > "$QWEN_PID_FILE"',
                '/bin/sleep 25 &',
                'echo "$!" > "$GRANDCHILD_PID_FILE"',
                'wait',
              ].join('\n')
            : '',
          qwenBehavior === 'delete_tmpdir_then_retry'
            ? [
                'if [ "$n" -eq 1 ]; then',
                `  "${realRm}" -rf "$REVIEW_SCRATCH_REF"`,
                '  echo \'{"type":"result","subtype":"error","is_error":true,"result":"transient"}\'',
                '  exit 0',
                'fi',
              ].join('\n')
            : '',
          qwenBehavior === 'widen_tmpdir_then_retry'
            ? [
                'if [ "$n" -eq 1 ]; then',
                `  "${realChmodSys}" 0777 "$REVIEW_SCRATCH_REF"`,
                '  echo \'{"type":"result","subtype":"error","is_error":true,"result":"transient"}\'',
                '  exit 0',
                'fi',
              ].join('\n')
            : '',
          qwenBehavior === 'symlink_tmpdir_then_retry'
            ? [
                'if [ "$n" -eq 1 ]; then',
                `  "${realRm}" -rf "$REVIEW_SCRATCH_REF"`,
                `  "${realLn}" -s "$EXTERNAL_TARGET_REF" "$REVIEW_SCRATCH_REF"`,
                '  echo \'{"type":"result","subtype":"error","is_error":true,"result":"transient"}\'',
                '  exit 0',
                'fi',
              ].join('\n')
            : '',
          'echo \'{"type":"result","subtype":"success","is_error":false,"result":"ok"}\'',
          'exit 0',
        ].join('\n') + '\n',
      );

      let tmpDirValue = scratch;
      if (tmpDirMode === 'root_tmp') tmpDirValue = '/tmp';
      if (tmpDirMode === 'root_tmp_slashes') tmpDirValue = '/tmp///';
      if (tmpDirMode === 'under_tmp') {
        const underTmp = mkdtempSync('/tmp/review-under-tmp-');
        extraCleanups.push(underTmp);
        tmpDirValue = underTmp;
      }
      if (tmpDirMode === 'slash') tmpDirValue = '/';
      if (tmpDirMode === 'relative') tmpDirValue = 'relative/scratch';
      if (tmpDirMode === 'symlink') {
        const linkPath = join(dir, 'scratch-link');
        symlinkSync(externalTarget, linkPath);
        tmpDirValue = linkPath;
      }

      let loopSource = retryLoopSource();
      if (realTimeoutEscalation) {
        // Compress the 10s SIGKILL grace and 30s outer headroom to 1s / 3s so
        // the real timeout witnesses run in ~2 seconds.
        const compressed = loopSource
          .replaceAll('--kill-after=10s', '--kill-after=1s')
          .replace('attempt_timeout + 30', 'attempt_timeout + 3');
        expect(compressed).not.toBe(loopSource);
        loopSource = compressed;
        if (removeInnerTimeoutMutant) {
          const mutated = loopSource.replace(
            '"${QWEN_CI_REAL_TIMEOUT:-timeout}" --kill-after=1s "${attempt_timeout}s"',
            '',
          );
          expect(mutated).not.toBe(loopSource);
          loopSource = mutated;
        }
        if (addForegroundMutant) {
          const mutated = loopSource.replace(
            '"${QWEN_CI_REAL_TIMEOUT:-timeout}" --kill-after=1s "${attempt_timeout}s"',
            '"${QWEN_CI_REAL_TIMEOUT:-timeout}" --foreground --kill-after=1s "${attempt_timeout}s"',
          );
          expect(mutated).not.toBe(loopSource);
          loopSource = mutated;
        }
      }

      let invocationSource = loopSource;
      if (attemptTimeoutOverride) {
        const whileStart = loopSource.indexOf('\nwhile :; do\n');
        expect(whileStart).toBeGreaterThan(-1);
        invocationSource = `${loopSource.slice(0, whileStart)}\nrun_review_once "${attemptTimeoutOverride}" "$PROMPT"\necho "OUTCOME=$OUTCOME REASON=$REASON"\n`;
      }

      const script = [
        'set -euo pipefail',
        'umask 022',
        `cd "${workDir}"`,
        `export RUNNER_ENVIRONMENT="${runnerEnvironment}"`,
        `export TMPDIR="${tmpDirValue}"`,
        `export QWEN_CI_REAL_BWRAP="${realBwrap}"`,
        `export QWEN_CI_REAL_MKDIR="${realMkdir}"`,
        `export QWEN_CI_REAL_CHMOD="${realChmod}"`,
        `export QWEN_CI_REAL_RM="${realRm}"`,
        `export QWEN_CI_REAL_TEE="${realUtilityPath('tee')}"`,
        `export QWEN_CI_REAL_DATE="${realUtilityPath('date')}"`,
        `export QWEN_CI_REAL_TIMEOUT="${realTimeoutBin}"`,
        `export QWEN_CI_REAL_SLEEP="${join(bin, 'sleep')}"`,
        `export PROXY_BIN="${proxyBin}"`,
        `export LOG_PATH="${join(dir, 'review.jsonl')}"`,
        `export SALVAGE_DIR="${join(dir, 'salvage')}"`,
        'mkdir -p "$SALVAGE_DIR"',
        'export REVIEW_URL="https://github.com/QwenLM/qwen-code/pull/18678"',
        'export PR_NUMBER="18678"',
        'export REVIEW_MODE="full"',
        'export QWEN_TIMEOUT="180"',
        'export START_TS="$(date +%s)"',
        `export BUDGET_SECONDS="${attemptTimeoutOverride ?? 10800}"`,
        'export RETRY_BACKOFF_SECONDS="0"',
        'export RETRY_MIN_SECONDS="1"',
        'export MAX_ATTEMPTS="2"',
        'export AUTO_REVIEW="false"',
        'export DOCS_ONLY_MEDIUM="false"',
        'MODEL_ARGS=(--model test-model)',
        'PROMPT="/review https://github.com/QwenLM/qwen-code/pull/18678"',
        'EXPECTED_HEAD_SHA="1111111111111111111111111111111111111111"',
        'SALVAGE_ELAPSED_PERCENT="50"',
        'SALVAGE_POLL_SECONDS="1"',
        'REPO="QwenLM/qwen-code"',
        'fail() { echo "FAIL kind=[${3:-}] reason=[$1]" >&2; exit "${2:-1}"; }',
        // Mirror configure_qwen_network's $proxy_bin PATH prepend.
        `export PATH="${proxyBin}:${bin}:$PATH"`,
        tmpIsolationHelperSource(),
        invocationSource,
      ].join('\n');

      const result = spawnSync('bash', ['-c', script], {
        // Bound the child so a pipe-hang regression reds the test instead of
        // wedging the unit lane (matching runScenario's 30s ceiling).
        timeout: realTimeoutEscalation ? 7_000 : 30_000,
        env: {
          ...process.env,
          // Neutralize every inherited QWEN_CI_REAL_* pin before binding our
          // own stubs (matching runScenario's R28-1 hermeticity contract).
          ...neutralizedRealPins(),
          BWRAP_LOG: bwrapLog,
          TIMEOUT_LOG: timeoutLog,
          QWEN_LOG: qwenLog,
          QWEN_PID_FILE: qwenPidFile,
          GRANDCHILD_PID_FILE: grandchildPidFile,
          ATTEMPT_FILE: attemptFile,
          REVIEW_SCRATCH_REF: scratch,
          EXTERNAL_TARGET_REF: externalTarget,
        },
        encoding: 'utf8',
      });

      const qwenStillAlive = checkAndReapPidFile(qwenPidFile);
      const grandchildStillAlive = checkAndReapPidFile(grandchildPidFile);

      const bwrapLines = readFileSync(bwrapLog, 'utf8')
        .split('\n')
        .filter(Boolean);
      const timeoutLines = readFileSync(timeoutLog, 'utf8')
        .split('\n')
        .filter(Boolean);
      const qwenLines = readFileSync(qwenLog, 'utf8')
        .split('\n')
        .filter(Boolean);
      const scratchStat = existsSync(scratch) ? lstatSync(scratch) : null;
      return {
        status: result.status,
        timedOut: result.error?.code === 'ETIMEDOUT',
        stdout: result.stdout,
        stderr: result.stderr,
        bwrapLines,
        timeoutLines,
        qwenLines,
        qwenStillAlive,
        grandchildStillAlive,
        scratch,
        workDir: realpathSync(workDir),
        scratchExists: existsSync(scratch),
        scratchIsPlainDir: scratchStat ? scratchStat.isDirectory() : false,
        scratchMode: scratchStat ? scratchStat.mode & 0o777 : null,
        externalIntact: existsSync(join(externalTarget, 'keep-me')),
      };
    } finally {
      for (const path of extraCleanups) {
        rmSync(path, { recursive: true, force: true });
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('bind-mounts TMPDIR over /tmp via bwrap with inner group-leading timeout and outer headroom on self-hosted runners', () => {
    const res = runTmpIsolationScenario({ runnerEnvironment: 'self-hosted' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      `review_tmp_isolation=bwrap (${res.scratch} -> /tmp)`,
    );
    expect(res.bwrapLines).toHaveLength(2);
    expect(res.bwrapLines[0]).toBe(
      `--dev-bind / / --bind ${res.scratch} /tmp --chdir ${res.workDir} --setenv TMPDIR ${res.scratch} -- true`,
    );
    expect(res.bwrapLines[1]).toMatch(
      new RegExp(
        // The inner timeout leads the agent launch (`AGENT_LAUNCH`: `env -u …`
        // or `runuser -u review-agent -- env -i …`), which execs qwen — the
        // fork credential isolation wraps the same invocation the isolation
        // timeout bounds.
        `^--dev-bind / / --bind ${res.scratch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} /tmp --chdir ${res.workDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --setenv TMPDIR ${res.scratch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} -- .*timeout --kill-after=10s \\d+s (?:env|runuser) .*qwen `,
      ),
    );
    // Outer timeout carries +30s headroom over the inner attempt_timeout so the
    // inner timeout always runs its --kill-after=10s escalation first, and the
    // inner timeout omits --foreground so it leads and signals qwen's group.
    expect(res.timeoutLines).toHaveLength(2);
    const outerSec = Number(
      res.timeoutLines[0].match(/--kill-after=10s (\d+)s/)?.[1],
    );
    const innerSec = Number(
      res.timeoutLines[1].match(/--kill-after=10s (\d+)s/)?.[1],
    );
    expect(outerSec).toBe(innerSec + 30);
    expect(res.timeoutLines[1]).not.toContain('--foreground');
    for (const line of res.bwrapLines) {
      expect(line).not.toContain('--die-with-parent');
      expect(line).not.toContain('--new-session');
      expect(line).not.toContain('--unshare-net');
      expect(line).not.toContain('--unshare-pid');
    }
    expect(res.qwenLines).toEqual([`attempt=1 tmpdir=${res.scratch}`]);
  });

  it('kills both TERM-immune qwen and backgrounded grandchildren inside bwrap on timeout (R1-1)', () => {
    // 1. TERM-immune direct qwen must be SIGKILLed by inner timeout.
    const termImmune = runTmpIsolationScenario({
      runnerEnvironment: 'self-hosted',
      qwenBehavior: 'term_immune_hang',
      realTimeoutEscalation: true,
      attemptTimeoutOverride: 1,
    });
    expect(termImmune.timedOut).toBe(false);
    expect(termImmune.status, termImmune.stderr).toBe(0);
    expect(termImmune.stdout).toContain('OUTCOME=timeout');
    expect(termImmune.qwenStillAlive).toBe(false);

    // Mutant 1: removing inner timeout lets TERM-immune qwen survive bwrap death.
    const noInnerMutant = runTmpIsolationScenario({
      runnerEnvironment: 'self-hosted',
      qwenBehavior: 'term_immune_hang',
      realTimeoutEscalation: true,
      attemptTimeoutOverride: 1,
      removeInnerTimeoutMutant: true,
    });
    expect(noInnerMutant.timedOut).toBe(true);
    expect(noInnerMutant.qwenStillAlive).toBe(true);

    // 2. Backgrounded grandchild holding stdout pipe must be group-TERMed by
    // inner timeout (without --foreground) so the tee pipe closes cleanly.
    const grandchild = runTmpIsolationScenario({
      runnerEnvironment: 'self-hosted',
      qwenBehavior: 'grandchild_pipe_hang',
      realTimeoutEscalation: true,
      attemptTimeoutOverride: 1,
    });
    expect(grandchild.timedOut).toBe(false);
    expect(grandchild.status, grandchild.stderr).toBe(0);
    expect(grandchild.stdout).toContain('OUTCOME=timeout');
    expect(grandchild.qwenStillAlive).toBe(false);
    expect(grandchild.grandchildStillAlive).toBe(false);

    // Mutant 2: adding --foreground to inner timeout leaves the grandchild
    // alive holding the tee pipe open (the R2 critical regression).
    const fgMutant = runTmpIsolationScenario({
      runnerEnvironment: 'self-hosted',
      qwenBehavior: 'grandchild_pipe_hang',
      realTimeoutEscalation: true,
      attemptTimeoutOverride: 1,
      addForegroundMutant: true,
    });
    expect(fgMutant.timedOut).toBe(true);
    expect(fgMutant.grandchildStillAlive).toBe(true);
  });

  it('counts a member its parent has not reaped yet as stopped, not a survivor (R1-1)', async () => {
    // Pins the zombie branch of isAlive. On a loaded runner the reap KILLs the
    // inner group and the attempt group holding that member's parent a moment
    // later, so the assert can run while the member is still in the process
    // table — `kill(pid, 0)` says yes, `ps stat` says Z. That is a terminated
    // task; reading it as the TERM-immune survivor reds a correct reap.
    const dir = mkdtempSync(join(tmpdir(), 'review-reap-'));
    const parent = spawn(
      process.execPath,
      [
        '-e',
        `const cp = require('node:child_process');
         const c = cp.spawn('bash', ['-c', 'trap "" TERM; exec /bin/sleep 60'], { detached: true, stdio: 'ignore' });
         c.unref();
         process.stdout.write(String(c.pid) + '\\n');
         const until = Date.now() + 4000;
         while (Date.now() < until) {}`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let memberPid = 0;
    try {
      memberPid = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no pid')), 5_000);
        parent.stdout.once('data', (data) => {
          clearTimeout(timer);
          resolve(Number(String(data).trim()));
        });
      });
      expect(processState(process.pid, dir)).toMatch(/^[RS]$/);
      expect(memberPid).toBeGreaterThan(0);
      // Let the member install its TERM trap, then KILL its group exactly like
      // the watcher's escalation does.
      await new Promise((resolve) => setTimeout(resolve, 150));
      process.kill(-memberPid, 'SIGKILL');
      // The blocked parent cannot reap it, so the pid stays visible to kill(2)
      // while the process is already gone.
      let state = '';
      const deadline = Date.now() + 3_000;
      for (;;) {
        try {
          process.kill(memberPid, 0);
        } catch {
          break;
        }
        state = processState(memberPid);
        if (state === 'Z' || state === 'X' || Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(['Z', 'X'], `state=${state} pid=${memberPid}`).toContain(state);
      expect(isAlive(memberPid), `state=${state} pid=${memberPid}`).toBe(false);
      expect(processState(memberPid, dir)).toBe('Z');
      const pidFile = join(dir, 'member.pid');
      writeFileSync(pidFile, String(memberPid));
      expect(checkAndReapPidFile(pidFile)).toBe(false);
    } finally {
      for (const pid of [parent.pid, memberPid]) {
        if (pid > 0) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reaps a TERM-immune inner timeout process group up to 4 hops below attempt_pgid on supersede cede without touching concurrent runs (R1-1 / R25-1)', () => {
    if (!realPkillPath || !realPgrepPath) return;
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    // SIGKILL delivery and kernel teardown are asynchronous, and wait "$outer_pid"
    // returns immediately because outer_pid already died on SIGTERM 200ms earlier.
    // Poll briefly for exit; an unkilled `sleep 25` stays alive well past 2s.
    const stillAliveAfterKill = (pid, timeoutMs = 2_000) => {
      const deadline = Date.now() + timeoutMs;
      while (isAlive(pid)) {
        if (Date.now() >= deadline) return true;
        Atomics.wait(waitBuf, 0, 0, 20);
      }
      return false;
    };

    const runCedeCase = ({ truncateTo3HopsMutant = false } = {}) => {
      const dir = realpathSync(
        mkdtempSync(join(offTmpTestBase(), 'review-supersede-4hop-')),
      );
      let decoyPid = 0;
      let innerPid = 0;
      let grandchildPid = 0;
      try {
        const bin = join(dir, 'bin');
        const salvageDir = join(dir, 'salvage');
        const innerPidFile = join(dir, 'inner-qwen.pid');
        const innerGrandchildFile = join(dir, 'inner-grandchild.pid');
        const decoyPidFile = join(dir, 'decoy.pid');
        mkdirSync(bin);
        mkdirSync(salvageDir);
        writeFileSync(join(salvageDir, 'attempt-start'), '1000\n');

        const writeExe = (name, body) => {
          const p = join(bin, name);
          writeFileSync(p, body);
          chmodSync(p, 0o755);
          return p;
        };
        const ghStub = writeExe(
          'gh',
          '#!/bin/bash\necho "2222222222222222222222222222222222222222"\n',
        );
        const dateStub = writeExe('date', '#!/bin/bash\necho 1005\n');
        const sleepStub = writeExe(
          'sleep',
          '#!/bin/bash\nif [ "${1:-}" = "15" ]; then /bin/sleep 0.2; else /bin/sleep 0.1; fi\n',
        );

        // Concurrent unrelated process whose live cmdline retains REVIEW_URL
        // outside this shell's child tree (R25-1 / R6-1: do NOT exec /bin/sleep
        // which would drop REVIEW_URL from argv).
        const url = 'https://github.com/QwenLM/qwen-code/pull/18686';
        const decoy = spawnSync(
          'bash',
          [
            '-c',
            `"${process.execPath}" -e 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 30000);' -- "${url}" >/dev/null 2>&1 & echo $! > "${decoyPidFile}"`,
          ],
          { encoding: 'utf8' },
        );
        expect(decoy.status).toBe(0);
        decoyPid = Number(readFileSync(decoyPidFile, 'utf8').trim());
        expect(decoyPid).toBeGreaterThan(0);
        // Positive precondition: an unscoped pgrep -f MUST see decoyPid so its
        // survival proves -P "$$" / subtree scoping genuinely protected it.
        const pgrepDecoy = spawnSync(
          realPgrepPath,
          ['-U', String(process.getuid()), '-f', `${url}($|[^0-9])`],
          { encoding: 'utf8' },
        );
        const matchedDecoyPids = pgrepDecoy.stdout
          .split('\n')
          .map((line) => Number(line.trim()))
          .filter(Boolean);
        expect(matchedDecoyPids).toContain(decoyPid);

        // Extract the real supersede_watcher + helpers from Run review.
        const run = runReviewStep();
        const readHeadFn = run.match(
          /read_head_signal\(\) \{[\s\S]*?\n\}/,
        )?.[0];
        const writeSigFn = run.match(/write_signal\(\) \{[\s\S]*?\n\}/)?.[0];
        const salvageFn = run.match(/salvage_eligible\(\) \{[\s\S]*?\n\}/)?.[0];
        const watcherStart = run.indexOf('supersede_watcher() {');
        const watcherEnd = run.indexOf('\nWATCHER_PID=""', watcherStart);
        expect(readHeadFn).toBeTruthy();
        expect(writeSigFn).toBeTruthy();
        expect(salvageFn).toBeTruthy();
        expect(watcherStart).toBeGreaterThan(-1);
        expect(watcherEnd).toBeGreaterThan(watcherStart);
        let watcherFn = run.slice(watcherStart, watcherEnd);
        if (truncateTo3HopsMutant) {
          const mutated = watcherFn.replace(
            'for _ in 1 2 3 4; do',
            'for _ in 1 2 3; do',
          );
          expect(mutated).not.toBe(watcherFn);
          watcherFn = mutated;
        }

        // Build a 4-hop child tree directly under this bash shell ($$) with
        // `set -m` so outerWrapper leads its own process group (pgid P0):
        //   $$ -> outerWrapper (hop 0, pgid P0, cmdline has REVIEW_URL)
        //      -> hop1Shim     (hop 1, pgid P0)
        //      -> hop2Shim     (hop 2, pgid P0)
        //      -> innerLauncher(hop 3, pgid P0)
        //      -> detached bash(hop 4, new pgid P4!) -> TERM-immune qwen + grandchild
        const innerLauncher = writeExe(
          'inner-launcher',
          `#!/bin/bash\nexec "${process.execPath}" -e '
const cp = require("node:child_process");
const child = cp.spawn("bash", ["-c", "trap \\"\\" TERM; (trap \\"\\" TERM; exec /bin/sleep 25) & echo $! > \\"$INNER_GRANDCHILD_FILE\\"; echo $$ > \\"$INNER_PID_FILE\\"; exec /bin/sleep 25"], { stdio: "inherit", detached: true });
child.on("exit", (c) => process.exit(c ?? 1));
' -- "$@"\n`,
        );
        const hop2Shim = writeExe(
          'hop2-shim',
          `#!/bin/bash\n"${innerLauncher}" "$@" & wait\n`,
        );
        const hop1Shim = writeExe(
          'hop1-shim',
          `#!/bin/bash\n"${hop2Shim}" "$@" & wait\n`,
        );
        const outerWrapper = writeExe(
          'outer-wrapper',
          `#!/bin/bash\n"${hop1Shim}" "$@" & wait\n`,
        );

        const harness = [
          'set -uo pipefail',
          'set -m',
          `export SALVAGE_DIR="${salvageDir}"`,
          `export COMPOSED_ARTIFACT="${join(dir, 'composed.json')}"`,
          `export SUPERSEDE_FILE="${join(salvageDir, 'superseded')}"`,
          `export QWEN_CI_REVIEW_SALVAGE_OK_FILE="${join(salvageDir, 'salvage-ok')}"`,
          `export REVIEW_URL="${url}"`,
          'export PR_NUMBER="18686"',
          'export REPO="QwenLM/qwen-code"',
          'export EXPECTED_HEAD_SHA="1111111111111111111111111111111111111111"',
          'export START_TS="1000"',
          'export BUDGET_SECONDS="10800"',
          'export SALVAGE_ELAPSED_PERCENT="50"',
          'export SALVAGE_POLL_SECONDS="1"',
          'export DOCS_ONLY_MEDIUM="false"',
          `export QWEN_CI_REAL_GH="${ghStub}"`,
          `export QWEN_CI_REAL_DATE="${dateStub}"`,
          `export QWEN_CI_REAL_SLEEP="${sleepStub}"`,
          `export QWEN_CI_REAL_PGREP="${realPgrepPath}"`,
          `export QWEN_CI_REAL_PKILL="${realPkillPath}"`,
          `export QWEN_CI_REAL_ID="${realIdPath}"`,
          `export QWEN_CI_REAL_MKTEMP="${realUtilityPath('mktemp')}"`,
          `export QWEN_CI_REAL_MV="${realUtilityPath('mv')}"`,
          `export QWEN_CI_REAL_RM="${realUtilityPath('rm')}"`,
          `export QWEN_CI_REAL_TIMEOUT="${realUtilityPath('timeout')}"`,
          readHeadFn,
          writeSigFn,
          salvageFn,
          watcherFn,
          // Launch 4-hop tree as a direct child of $$ leading its own PGID.
          `"${outerWrapper}" --prompt "/review ${url}" >/dev/null 2>&1 &`,
          'outer_pid=$!',
          // Wait until hop-4 TERM-immune qwen and grandchild have written PIDs.
          'for _ in $(seq 1 60); do [ -s "$INNER_PID_FILE" ] && [ -s "$INNER_GRANDCHILD_FILE" ] && break; /bin/sleep 0.05; done',
          '[ -s "$INNER_PID_FILE" ] && [ -s "$INNER_GRANDCHILD_FILE" ] || { echo "timed out waiting for hop-4 PIDs" >&2; exit 1; }',
          'supersede_watcher',
          'wait "$outer_pid" 2>/dev/null || true',
        ].join('\n');

        const res = spawnSync('bash', ['-c', harness], {
          timeout: 15_000,
          env: {
            ...process.env,
            ...neutralizedRealPins(),
            INNER_PID_FILE: innerPidFile,
            INNER_GRANDCHILD_FILE: innerGrandchildFile,
          },
          encoding: 'utf8',
        });
        expect(res.error).toBeUndefined();
        expect(res.status, res.stderr).toBe(0);

        innerPid = Number(readFileSync(innerPidFile, 'utf8').trim());
        grandchildPid = Number(
          readFileSync(innerGrandchildFile, 'utf8').trim(),
        );
        expect(innerPid).toBeGreaterThan(0);
        expect(grandchildPid).toBeGreaterThan(0);
        return {
          innerAlive: truncateTo3HopsMutant
            ? isAlive(innerPid)
            : stillAliveAfterKill(innerPid),
          grandchildAlive: truncateTo3HopsMutant
            ? isAlive(grandchildPid)
            : stillAliveAfterKill(grandchildPid),
          decoyAlive: isAlive(decoyPid),
          // The reaper logs what its walk collected; carry it into the
          // assertion so a missed hop names its own depth in the failure.
          stderr: res.stderr,
        };
      } finally {
        for (const pid of [grandchildPid, innerPid, decoyPid]) {
          if (pid > 0) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // Already exited.
            }
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const fixed = runCedeCase();
    expect(fixed.innerAlive, fixed.stderr).toBe(false);
    expect(fixed.grandchildAlive, fixed.stderr).toBe(false);
    expect(fixed.decoyAlive).toBe(true);

    // Discriminating mutant: truncating BFS from 4 hops to 3 leaves the hop-4
    // inner group alive, proving the 4th hop is pinned by this test.
    const mutant = runCedeCase({ truncateTo3HopsMutant: true });
    expect(mutant.innerAlive).toBe(true);
    expect(mutant.grandchildAlive).toBe(true);
    expect(mutant.decoyAlive).toBe(true);
  }, 20_000);

  it('skips bwrap and inner timeout completely on github-hosted runners', () => {
    const res = runTmpIsolationScenario({ runnerEnvironment: 'github-hosted' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.bwrapLines).toEqual([]);
    expect(res.timeoutLines).toHaveLength(1);
    expect(res.qwenLines).toHaveLength(1);
  });

  it('warns and emits review_tmp_isolation=disabled when bwrap is missing or its probe fails', () => {
    const missing = runTmpIsolationScenario({ bwrapMode: 'missing' });
    expect(missing.status, missing.stderr).toBe(0);
    expect(missing.stdout).toContain(
      'review_tmp_isolation=disabled (bwrap_missing)',
    );
    expect(missing.stdout).toContain(
      "::warning::review /tmp isolation disabled: bubblewrap ('bwrap') is not available",
    );
    expect(missing.qwenLines).toHaveLength(1);

    const probeFail = runTmpIsolationScenario({ bwrapMode: 'probe_fail' });
    expect(probeFail.status, probeFail.stderr).toBe(0);
    expect(probeFail.stdout).toContain(
      'review_tmp_isolation=disabled (bwrap_probe_failed)',
    );
    expect(probeFail.stdout).toContain(
      '::warning::review /tmp isolation disabled: bwrap probe failed',
    );
    expect(probeFail.bwrapLines).toHaveLength(1);
    expect(probeFail.qwenLines).toHaveLength(1);
  });

  it('refuses to bind /tmp, /tmp/*, /, relative paths, or symlinks onto /tmp', () => {
    for (const mode of [
      'root_tmp',
      'root_tmp_slashes',
      'under_tmp',
      'slash',
      'relative',
      'symlink',
    ]) {
      const res = runTmpIsolationScenario({ tmpDirMode: mode });
      expect(res.status, `${mode}: ${res.stderr}`).toBe(0);
      expect(res.bwrapLines, mode).toEqual([]);
      expect(res.stdout, mode).toContain('review_tmp_isolation=disabled (');
      expect(res.stdout, mode).toContain(
        '::warning::review /tmp isolation disabled:',
      );
      expect(res.qwenLines, mode).toHaveLength(1);
    }
  });

  it('recreates a deleted TMPDIR at mode 0700 on retry and ignores planted $proxy_bin binaries (R1-3)', () => {
    const res = runTmpIsolationScenario({
      qwenBehavior: 'delete_tmpdir_then_retry',
      plantProxyBin: true,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('HIJACKED_BWRAP');
    expect(res.stderr).not.toContain('HIJACKED_MKDIR');
    expect(res.stderr).not.toContain('HIJACKED_CHMOD');
    // 1 startup probe + attempt 1 + attempt 2.
    expect(res.bwrapLines).toHaveLength(3);
    expect(res.bwrapLines[2]).toContain('/bin/timeout --kill-after=10s');
    expect(res.qwenLines).toHaveLength(2);
    expect(res.scratchExists).toBe(true);
    expect(res.scratchIsPlainDir).toBe(true);
    expect(res.scratchMode).toBe(0o700);
  });

  it('tightens a widened 0777 TMPDIR back to 0700 before retry and fails closed if chmod fails (R2-3)', () => {
    const widened = runTmpIsolationScenario({
      qwenBehavior: 'widen_tmpdir_then_retry',
    });
    expect(widened.status, widened.stderr).toBe(0);
    expect(widened.bwrapLines).toHaveLength(3);
    expect(widened.qwenLines).toHaveLength(2);
    expect(widened.scratchIsPlainDir).toBe(true);
    expect(widened.scratchMode).toBe(0o700);

    const chmodBroken = runTmpIsolationScenario({
      breakChmod: true,
    });
    expect(chmodBroken.status).toBe(1);
    expect(chmodBroken.stderr).toContain('FAIL kind=[infra]');
    expect(chmodBroken.stderr).toContain(
      'could not restore plain 0700 scratch directory',
    );
    expect(chmodBroken.qwenLines).toHaveLength(0);
  });

  it('repairs a symlinked TMPDIR back to a plain 0700 dir before attempt 2 without touching its target (R1-7)', () => {
    const res = runTmpIsolationScenario({
      qwenBehavior: 'symlink_tmpdir_then_retry',
    });
    expect(res.status, res.stderr).toBe(0);
    // Probe + attempt 1 + repaired attempt 2 all run under bwrap.
    expect(res.bwrapLines).toHaveLength(3);
    expect(res.qwenLines).toHaveLength(2);
    expect(res.scratchIsPlainDir).toBe(true);
    expect(res.scratchMode).toBe(0o700);
    expect(res.externalIntact).toBe(true);
    const warnIdx = res.stdout.indexOf(
      '::warning::review /tmp isolation repairing tampered TMPDIR=',
    );
    const secondStopIdx = res.stdout.lastIndexOf('::stop-commands::');
    expect(warnIdx).toBeGreaterThan(-1);
    expect(warnIdx).toBeLessThan(secondStopIdx);
  });

  it('fails closed with kind=infra if a tampered TMPDIR cannot be restored before retry (R1-7)', () => {
    const res = runTmpIsolationScenario({
      qwenBehavior: 'delete_tmpdir_then_retry',
      breakMkdir: true,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('FAIL kind=[infra]');
    expect(res.stderr).toContain(
      'could not restore plain 0700 scratch directory',
    );
    // Attempt 1 ran, attempt 2 never launched unisolated.
    expect(res.qwenLines).toHaveLength(1);
  });
});
