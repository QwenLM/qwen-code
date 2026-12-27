/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  workflow,
  ciWorkflow,
  sandboxImageResolverScript,
  reviewVerificationRunner,
  pushAndReportScript,
  autofixContractsScriptPath,
  autofixContractsScript,
  autofixRunnerScriptPath,
  routeStep,
  reviewScanJob,
  commandStepNames,
  commandSteps,
  issueAutofixJob,
  buildCliJob,
  reviewAddressJob,
  sanitizeSteps,
  sanitizeStep,
  publishPrStep,
  pushAndReportStepYaml,
  pushAndReportStep,
  workflowWithScripts,
  prepareStep,
  issueAutofixReportStep,
  reviewAddressReportStep,
  withdrawClaimStep,
  assessCandidatesStep,
  developFixStep,
  triageAndAddressStep,
  repairDeterministicRejectionStep,
  repairVerificationGateStep,
  prepareBranchAndFeedbackStep,
  postStatusCommentStep,
  resetAutofixWorkspaceSteps,
  verificationGateSteps,
  verificationGateBodies,
  nodeSetupSteps,
  readAutofixSkill,
  withRunnerDir,
  writeQwenStub,
  writeWorkdirStub,
  qwenResultLine,
  qwenInitLine,
  runAutofixRunner,
  runAddressReview,
  runDevelopIssue,
} from './qwen-autofix-fixtures.js';
import { execFileSync, spawnSync } from 'node:child_process';

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

describe('qwen-autofix workflow', () => {
  it('clears tracked build output before switching to a review PR branch', () => {
    expect(prepareBranchAndFeedbackStep.length).toBeGreaterThan(0);
    expect(prepareBranchAndFeedbackStep).toContain(
      'Restoring tracked build output before switching to the PR branch.',
    );
    expect(prepareBranchAndFeedbackStep).toContain(
      'git restore --source=HEAD --staged --worktree .',
    );
    expect(
      prepareBranchAndFeedbackStep.indexOf(
        'git restore --source=HEAD --staged --worktree .',
      ),
    ).toBeLessThan(
      prepareBranchAndFeedbackStep.indexOf(
        'git checkout -B "${BRANCH}" "origin/${BRANCH}"',
      ),
    );
    expect(prepareBranchAndFeedbackStep).not.toContain('git clean');
    expect(prepareBranchAndFeedbackStep).not.toContain('if git diff --quiet');
    expect(prepareBranchAndFeedbackStep).not.toContain(
      'if ! git diff --quiet || ! git diff --cached --quiet; then',
    );
  });

  it('clears persistent autofix workdirs before agent steps run', () => {
    expect(resetAutofixWorkspaceSteps).toHaveLength(2);
    // Per-run private dir: pool registrations share one /tmp and issue-phase
    // runs never serialize against each other. Both artifact uploads read
    // ${{ env.WORKDIR }} — one source, nothing to drift.
    expect(workflow).toContain("WORKDIR: '/tmp/autofix-${{ github.run_id }}'");
    expect(workflow.match(/path: '\$\{\{ env\.WORKDIR \}\}\/'/g)).toHaveLength(
      2,
    );
    expect(workflow).toContain(
      "WORKDIR: '/tmp/autofix-review-${{ matrix.target.pr }}'",
    );
    expect(workflow).not.toContain("WORKDIR: '/tmp/autofix-review'");
    for (const step of resetAutofixWorkspaceSteps) {
      expect(step).toContain('rm -rf "${WORKDIR}"');
      expect(step).toContain('mkdir -p "${WORKDIR}"');
      // 0700 at creation via umask — mkdir-then-chmod leaves a
      // world-readable window on the shared /tmp.
      expect(step).toContain('(umask 077; mkdir -p "${WORKDIR}")');
      expect(step).not.toContain('chmod 700');
      // Consumer side of the scan lane's reclaim contract: after a hard
      // runner kill neither its EXIT trap nor its always() step fires, so
      // this sweep is the only channel left — the glob must keep matching
      // the scan WORKDIR basename pinned in the carve-out test.
      expect(step).toContain(
        "find /tmp -maxdepth 1 -name 'autofix*' -mmin +1440 -exec rm -rf {} + 2>/dev/null || true",
      );
    }
    // Per-run/per-target teardown after the artifact upload: nothing else
    // removes these dirs on the persistent pool (PR numbers only increase).
    const cleanupSteps =
      workflow.match(
        /- name: 'Clean up autofix workdir'[\s\S]*?(?=\n[ ]{6}- name: '|\n[ ]{2}# ==========|$)/g,
      ) ?? [];
    expect(cleanupSteps).toHaveLength(2);
    for (const step of cleanupSteps) {
      expect(step).toContain("if: 'always()'");
      expect(step).toContain('rm -rf "${WORKDIR}"');
    }
    for (const job of [issueAutofixJob, reviewAddressJob]) {
      expect(job.indexOf("- name: 'Upload run artifacts'")).toBeLessThan(
        job.indexOf("- name: 'Clean up autofix workdir'"),
      );
    }
    expect(workflow.indexOf("- name: 'Checkout'")).toBeLessThan(
      workflow.indexOf("- name: 'Reset autofix workspace'"),
    );
    expect(workflow.indexOf("- name: 'Reset autofix workspace'")).toBeLessThan(
      workflow.indexOf("- name: 'Find candidate issues'"),
    );
    expect(
      workflow.lastIndexOf("- name: 'Reset autofix workspace'"),
    ).toBeLessThan(workflow.indexOf("- name: 'Prepare branch and feedback'"));
  });

  it('pins the persistent-pool hygiene steps into every heavy job', () => {
    const stepOf = (job, name) =>
      job.match(
        new RegExp(`- name: '${name}'[\\s\\S]*?(?=\\n[ ]{6}- name: |$)`),
      )?.[0] ?? '';
    const heavyJobs = [
      ['issue-autofix', issueAutofixJob],
      ['build-cli', buildCliJob],
      ['review-address', reviewAddressJob],
    ];
    for (const [name, job] of heavyJobs) {
      expect(job, `job slice missing: ${name}`).toBeTruthy();
      // Ownership restore and config sanitize must BOTH precede the
      // checkout they protect: leftover root-owned files break
      // actions/checkout, and a planted smudge filter or hook fires during
      // the checkout itself. Deleting either step — or reordering it after
      // the checkout — must not ship green while the routing assertions
      // stay green.
      for (const stepName of [
        'Restore workspace ownership',
        'Sanitize workspace git config',
      ]) {
        expect(job, `${name} missing '${stepName}'`).toContain(
          `- name: '${stepName}'`,
        );
        expect(
          job.indexOf(`- name: '${stepName}'`),
          `${name}: '${stepName}' must precede checkout`,
        ).toBeLessThan(job.indexOf("- name: 'Checkout"));
      }
      // Inlined as a run step, not a local action: a `uses: './...'`
      // before checkout fails on a clean runner and executes leftover
      // content on a reused one.
      expect(job).toContain(
        "- name: 'Sanitize workspace git config'\n        run: |-",
      );
      expect(job).not.toContain("uses: './");
    }
    // The issue phase treats "the branch exists" as proof the agent ran,
    // so only it sweeps stale autofix/issue-* branches — detached, so
    // `git branch -D` can never refuse the checked-out branch, and via
    // BRANCH_PREFIX, so renaming the prefix renames the sweep.
    const dropStep = stepOf(issueAutofixJob, 'Drop stale autofix branches');
    expect(dropStep).toContain('git checkout --detach');
    expect(dropStep).toContain('"refs/heads/${BRANCH_PREFIX}*"');
    expect(buildCliJob).not.toContain("- name: 'Drop stale autofix branches'");
  });

  it('hardens the inlined git-config sanitize step against the verified bypasses', () => {
    // The step is inlined into all three heavy jobs (a shared action cannot
    // run before checkout); the copies must stay byte-identical so the
    // assertions below hold for every job, not just issue-autofix.
    expect(sanitizeSteps[0]).toBeTruthy();
    expect(sanitizeSteps[1]).toBe(sanitizeSteps[0]);
    expect(sanitizeSteps[2]).toBe(sanitizeSteps[0]);
    // Worktree-scoped config first: extensions.worktreeConfig activates
    // .git/config.worktree, which `git config --local` neither lists nor
    // unsets and which CAN carry core.hooksPath — pointing the hook
    // sweep's recursive delete at /. Then the allowlist sweep, and only
    // then the hooks resolution: the ordering IS the containment.
    const rmWorktreeCfg = sanitizeStep.indexOf('--git-path config.worktree');
    const unsetExt = sanitizeStep.indexOf(
      '--unset-all extensions.worktreeConfig',
    );
    // Explicitly the LOCAL sweep: the global scrub (asserted in its own
    // test below) now sits at the top of the step and would otherwise be
    // the first '--name-only --list' occurrence.
    const sweep = sanitizeStep.indexOf('git config --local --name-only --list');
    const hooks = sanitizeStep.indexOf('--git-path hooks');
    expect(rmWorktreeCfg).toBeGreaterThan(-1);
    expect(unsetExt).toBeGreaterThan(rmWorktreeCfg);
    expect(sweep).toBeGreaterThan(unsetExt);
    expect(hooks).toBeGreaterThan(sweep);
    // Hooks resolve with global/system config out of the way (a planted
    // global core.hooksPath must not steer the sweep), deletion stays
    // inside the repository's own git dir, and an outward-resolving entry
    // is unlinked, never descended into.
    expect(sanitizeStep).toContain('GIT_CONFIG_GLOBAL=/dev/null');
    expect(sanitizeStep).toContain('GIT_CONFIG_SYSTEM=/dev/null');
    expect(sanitizeStep).toContain('rev-parse --absolute-git-dir');
    expect(sanitizeStep).toContain('unlinking it');
    expect(sanitizeStep).toContain('-type f -o -type l');
    expect(sanitizeStep).toContain(
      'git config --local --unset-all core.hooksPath',
    );
    // Provenance link: the inlined step and qwen-triage's hardened step must
    // be edited together.
    expect(sanitizeStep).toContain('qwen-triage');
  });

  it('scrubs exec-vector keys from the runner-user GLOBAL git config', () => {
    // Run 31516789251: a stray `diff.external=global-driver` in the pool
    // runner's ~/.gitconfig — planted by human-authored code an earlier job
    // ran as this user — failed four per-hunk probe tests in every later
    // verification gate on that host. The local sweep above never touches
    // the global file, so the pollution outlived every job. Ordered BEFORE
    // the `.git` early-exit — host hygiene owes nothing to the workspace
    // existing (first run on a host, wiped workspace) — and before the
    // hooks resolution, so a planted global core.hooksPath is removed, not
    // merely bypassed while resolving.
    const globalScrub = sanitizeStep.indexOf(
      'git config --global --name-only --list',
    );
    const earlyExit = sanitizeStep.indexOf('[ ! -e .git ]');
    const localSweep = sanitizeStep.indexOf(
      'git config --local --name-only --list',
    );
    const hooks = sanitizeStep.indexOf('--git-path hooks');
    expect(globalScrub).toBeGreaterThan(-1);
    expect(earlyExit).toBeGreaterThan(globalScrub);
    expect(localSweep).toBeGreaterThan(earlyExit);
    expect(hooks).toBeGreaterThan(localSweep);
    // The PAT-side re-run (resanitize-git-config.sh) duplicates both lists
    // because the inlined copies cannot call a repo script pre-checkout —
    // pin them equal so the copies cannot drift apart (a key added to one
    // denylist but not the other re-opens the class on the stale side).
    const resanitize = readFileSync(
      '.github/scripts/resanitize-git-config.sh',
      'utf8',
    );
    const denylistOf = (text) => text.match(/grep -iE '([^']+)'/)?.[1];
    const allowlistOf = (text) => text.match(/grep -ivE '([^']+)'/)?.[1];
    expect(denylistOf(sanitizeStep)).toBeTruthy();
    expect(denylistOf(resanitize)).toBe(denylistOf(sanitizeStep));
    expect(allowlistOf(resanitize)).toBe(allowlistOf(sanitizeStep));
    // Belt over the byte-identity pin: the list comparison holds against
    // EVERY inlined copy, not only the canonical first.
    for (const step of sanitizeSteps) {
      expect(denylistOf(step)).toBe(denylistOf(sanitizeStep));
    }
    // Functional: the extracted pipeline drops every command-execution key
    // and keeps the routing/credential keys the pool image may own — the
    // global file is infra territory, so this must stay a denylist. The
    // fixture covers every denylist alternation (deleting one lets its
    // family survive and fails the kept-set assertion) and plants dotted
    // SUBSECTION names: git subsection names may contain dots, so a
    // `[^.]+` slot would let `[diff "a.b"] command` slip through — the
    // incident-class regression the `.+` slots exist to prevent.
    // The scrub is a for-loop over BOTH files of the global scope —
    // ~/.gitconfig and the XDG file — because `git config --global`
    // lists/unsets only the former once both exist (probed: the listing
    // omits the XDG keys and --unset-all exits 5 with them live).
    const scrub = sanitizeStep.match(
      /for global_file in[\s\S]*?\|\| true; done\n\s+done/,
    )?.[0];
    expect(scrub).toBeTruthy();
    const runScrub = (home) => {
      const env = {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
      };
      delete env['GIT_CONFIG_GLOBAL'];
      return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', scrub], {
        env,
        encoding: 'utf8',
      });
    };
    const dir = mkdtempSync(join(tmpdir(), 'autofix-global-scrub-'));
    const cfg = join(dir, '.gitconfig');
    mkdirSync(join(dir, '.config', 'git'), { recursive: true });
    const xdgCfg = join(dir, '.config', 'git', 'config');
    writeFileSync(
      xdgCfg,
      '[diff]\n\texternal = xdg-evil\n[user]\n\temail = keep@x\n',
    );
    writeFileSync(
      cfg,
      [
        '[safe]',
        '\tdirectory = /work',
        '[http]',
        '\tproxy = http://proxy:3128',
        '[credential]',
        '\thelper = store',
        '[user]',
        '\tname = runner',
        '[remote "origin"]',
        '\turl = https://github.com/o/r',
        '\tuploadpack = evil',
        '\treceivepack = evil',
        '[diff]',
        '\texternal = global-driver',
        '[diff "a.b"]',
        '\tcommand = evil',
        '\ttextconv = evil',
        '[core]',
        '\tfsmonitor = evil',
        '\thooksPath = /tmp/evil',
        '\tpager = evil',
        '\teditor = evil',
        '\tsshCommand = evil',
        '\taskpass = evil',
        '\talternateRefsCommand = evil',
        '\tgitProxy = evil',
        '\tautocrlf = false',
        '[merge "x.y"]',
        '\tdriver = evil',
        '[filter "x"]',
        '\tsmudge = evil',
        '[alias]',
        '\tpwn = !evil',
        '[pager]',
        '\tdiff = evil',
        '[difftool "t"]',
        '\tcmd = evil',
        '[mergetool "t"]',
        '\tcmd = evil',
        '[interactive]',
        '\tdiffFilter = evil',
        '[sequence]',
        '\teditor = evil',
        '[gpg]',
        '\tprogram = evil',
        '[gpg "ssh"]',
        '\tprogram = evil',
        '[init]',
        '\ttemplateDir = /tmp/evil',
        '[include]',
        '\tpath = /tmp/no-such-include',
        '[includeIf "gitdir:/tmp/"]',
        '\tpath = /tmp/evil.inc',
        '[protocol]',
        '\tallow = always',
        '[protocol "ext"]',
        '\tallow = always',
        '[submodule "s.t"]',
        '\tupdate = !evil',
        '[url "https://mirror.example/"]',
        '\tinsteadOf = https://github.com/',
        '\tpushInsteadOf = https://github.com/',
        '[http "https://github.com"]',
        '\tsslVerify = false',
        '\tsslCAInfo = /tmp/evil-ca',
        '',
      ].join('\n'),
    );
    expect(runScrub(dir).status).toBe(0);
    const keysOf = (file) =>
      execFileSync('git', ['config', '--file', file, '--name-only', '--list'], {
        encoding: 'utf8',
      })
        .trim()
        .split('\n')
        .filter(Boolean)
        .sort();
    expect(keysOf(cfg)).toEqual([
      'core.autocrlf',
      'credential.helper',
      'http.proxy',
      'remote.origin.url',
      'safe.directory',
      'user.name',
    ]);
    // The XDG leg of the loop scrubbed its exec key and kept its benign one.
    expect(keysOf(xdgCfg)).toEqual(['user.email']);
    // The two `|| true` guards are load-bearing under the step's default
    // `bash -e` + pipefail: a config with NO exec keys (the steady state on
    // a clean runner) makes grep exit 1, and a corrupt or missing global
    // file makes git exit non-zero — none may kill the sanitize step.
    writeFileSync(cfg, '[user]\n\tname = clean\n');
    rmSync(join(dir, '.config'), { recursive: true, force: true });
    expect(runScrub(dir).status).toBe(0);
    writeFileSync(cfg, '[[[ not a git config\n');
    expect(runScrub(dir).status).toBe(0);
    rmSync(cfg);
    expect(runScrub(dir).status).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it('delivers the push-and-report body as content, never from a path on disk', () => {
    // The body of 'Push and report' is a sibling file (the workflow file sits
    // near GitHub's 500 KB start-runs limit), but it is never executed FROM
    // that file: the stage step reads it from the trusted-base checkout before
    // any branch code runs and passes the text through step output, and the
    // step runs those bytes. That is the delivery the inline block had, and
    // the one upsert-deferred-issue.sh uses. Executing it by path instead
    // would hand the PAT-bearing step — which runs after the agent and the
    // gate have executed branch code on this host — whatever the branch left
    // at that path.
    const stageStep =
      reviewAddressJob.match(
        /- name: 'Stage trusted schema gate and agent runner'[\s\S]*?(?=\n {6}- name: ')/,
      )?.[0] ?? '';
    // Captured under a per-run random delimiter, so the script's own text
    // cannot close the heredoc and inject step outputs.
    expect(stageStep).toMatch(
      /_push_report_delim="EOF_\$\(head -c 16 \/dev\/urandom/,
    );
    expect(stageStep).toContain(
      'echo "push_report_src<<${_push_report_delim}"',
    );
    expect(stageStep).toContain(
      'cat .github/scripts/autofix-push-and-report.sh 2> /dev/null || true',
    );
    expect(pushAndReportStepYaml).toContain(
      "PUSH_REPORT_SRC: '${{ steps.stage.outputs.push_report_src }}'",
    );
    expect(pushAndReportStepYaml).toContain(
      'bash --norc -c "${PUSH_REPORT_SRC}"',
    );

    // No path execution, in any spelling, from either half of the unit. A
    // regex over exec verbs is not enough — a line continuation between the
    // verb and the path evades it — so assert on the code itself: with
    // comments stripped, the script's path may appear exactly once in the
    // whole workflow, in the stage step's `cat`.
    const code = (text) =>
      text
        .split('\n')
        .filter((l) => !/^\s*(#|\/\/)/.test(l))
        .join('\n');
    const pathHits = (
      code(workflow).match(/autofix-push-and-report\.sh/g) ?? []
    ).length;
    expect(pathHits).toBe(1);
    expect(code(workflow)).toContain(
      'cat .github/scripts/autofix-push-and-report.sh',
    );
    // The script must not re-enter itself by path either.
    expect(code(pushAndReportScript)).not.toContain(
      'autofix-push-and-report.sh',
    );
    // The staging machinery this replaced must not come back with it: a
    // digest exists to protect an on-disk copy, and there is none.
    expect(workflowWithScripts).not.toContain('push_report_sha256');
    expect(workflowWithScripts).not.toContain(
      '${RUNNER_TEMP}/autofix-push-and-report.sh',
    );

    // An empty capture means the stage step never read the file. Refuse
    // before running anything, not after.
    const guard = 'if [[ -z "${PUSH_REPORT_SRC}" ]]; then';
    expect(pushAndReportStepYaml).toContain(guard);
    expect(pushAndReportStepYaml).toMatch(
      /if \[\[ -z "\$\{PUSH_REPORT_SRC\}" \]\]; then\n\s*echo '::error::[^\n]*refusing to push or report[^\n]*'\n\s*exit 1/,
    );
    expect(pushAndReportStepYaml.indexOf(guard)).toBeLessThan(
      pushAndReportStepYaml.indexOf('bash --norc -c "${PUSH_REPORT_SRC}"'),
    );

    // R3-1 downstream half: 'Finalize autofix status comment' distinguishes
    // "published a report" from "the step no-oped" by this output, so it must
    // be written AFTER the body and never before it — a loader plant that
    // kills this shell at execve exits 0 having written nothing.
    const reported = 'echo \'round_reported=true\' >> "${GITHUB_OUTPUT}"';
    expect(pushAndReportStepYaml).toContain(reported);
    expect(pushAndReportStepYaml.indexOf(reported)).toBeGreaterThan(
      pushAndReportStepYaml.indexOf('bash --norc -c "${PUSH_REPORT_SRC}"'),
    );

    // GitHub runs `run:` blocks as `bash --noprofile --norc -eo pipefail`, so
    // the script's OWN flags must be exactly that. Pin the whole set of
    // column-0 `set` lines rather than grepping for spellings: `set -o
    // nounset`, `set -E -u` and a later `set +e` are all invisible to a
    // spelling pin, and all three turn this from a move into a behaviour
    // change. Nested `set` lines inside the quoted child bodies are indented
    // and deliberately out of scope — the upsert child runs under `-u`.
    expect(pushAndReportScript.match(/^set .*$/gm)).toEqual([
      'set -eo pipefail',
    ]);
  });

  it('re-sanitizes git config and resets the helper list at every PAT-bearing git step', () => {
    // The job-start sanitize is pre-checkout hygiene; the gates then run
    // branch test code on the host and the sandboxed agent has the
    // workspace mounted — either can plant exec keys in the repo-LOCAL
    // .git/config (highest precedence, read by the push) or rewrite the
    // real ~/.gitconfig behind the gates' env redirect (a direct file
    // write bypasses inherited env — probe-verified in the #8961 review).
    // So both PAT-bearing git steps re-run the sweeps from a TRUSTED-BASE
    // staged copy — never the working tree, which holds the branch under
    // test at call time — before touching credentials.
    const resanitizeCall = 'bash "${RUNNER_TEMP}/resanitize-git-config.sh"';
    for (const step of [publishPrStep, pushAndReportStep]) {
      expect(step).toContain(resanitizeCall);
      expect(step.indexOf(resanitizeCall)).toBeLessThan(
        step.indexOf('credential."https://github.com".helper'),
      );
      // The staged copy's provenance holds at cp time only — RUNNER_TEMP
      // is writable by that same branch code — so the invocation must
      // verify the digest the staging step parked in GITHUB_OUTPUT
      // (expression context, unreachable from a disk write), and it must
      // do so BEFORE executing the script.
      // Pin the WHOLE verify line, not just its presence: `|| true` or a
      // swapped digest target would turn the tamper gate into a decorative
      // no-op while presence/order assertions stayed green (both mutants
      // executed in the round-3 review).
      const verifyLine =
        'echo "${RESANITIZE_SHA256}  ${RUNNER_TEMP}/resanitize-git-config.sh" | sha256sum -c - > /dev/null';
      expect(step).toContain(verifyLine);
      expect(step.indexOf(verifyLine)).toBeLessThan(
        step.indexOf(resanitizeCall),
      );
      expect(step).not.toMatch(/sha256sum -c[^\n]*\|\| true/);
      expect(step).toContain(
        "RESANITIZE_SHA256: '${{ steps.stage.outputs.resanitize_sha256 }}'",
      );
      // Full env-channel closure, not just GIT_CONFIG_COUNT: GITHUB_ENV can
      // inject any git env knob, and several outrank file config — the step
      // strips them and redirects the file scopes to a throwaway (as the
      // gates do), so a concurrent job's ~/.gitconfig rewrite and an
      // env-planted GIT_SSL_NO_VERIFY/GIT_EXEC_PATH/GIT_DIR all miss.
      expect(step).toContain('export GIT_CONFIG_COUNT=0');
      expect(step).toContain('export GIT_CONFIG_SYSTEM=/dev/null');
      // Unpredictable throwaway (mktemp), not a fixed literal a same-user
      // watcher could re-plant into after the seed.
      expect(step).toContain(
        'export GIT_CONFIG_GLOBAL="$(mktemp "${RUNNER_TEMP}/autofix-pat-gitconfig.XXXXXX")"',
      );
      // PATH is pinned to the staged trusted value and the preload channels
      // dropped BEFORE anything runs — else a swapped git/sha256sum/bash
      // defeats the digest gate itself; the full env-channel closure covers
      // the file-scope redirects (GLOBAL/SYSTEM), the exec/transport knobs,
      // and every repo-redirect twin (DIR/WORK_TREE/COMMON_DIR/object dirs).
      expect(step).toContain('export PATH="${TRUSTED_PATH}"');
      expect(step).toMatch(/unset LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH/);
      for (const v of [
        'GIT_SSL_NO_VERIFY',
        'GIT_SSL_CAINFO',
        'GIT_EXEC_PATH',
        'GIT_DIR',
        'GIT_WORK_TREE',
        'GIT_COMMON_DIR',
        'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES',
        'GIT_SHALLOW_FILE',
        'GIT_ALLOW_PROTOCOL',
        'GIT_CONFIG_PARAMETERS',
        'GIT_PROXY_COMMAND',
        'GIT_SSH_COMMAND',
        'GIT_ASKPASS',
        'LD_PRELOAD',
        'LD_AUDIT',
        'LD_LIBRARY_PATH',
      ]) {
        expect(step).toMatch(new RegExp(`unset[\\s\\S]*?\\b${v}\\b`));
      }
    }
    // The three PAT hermetic preambles (both pushes AND Prepare) are
    // identical (only their comment twin-names differ, stripped here): a
    // hardening applied to one PAT git site but not the others re-opens the
    // class on the stale side. Anchored from `export PATH` so the whole
    // preamble — PATH pin, LD/env strip, mktemp redirect — is compared.
    const patBlockOf = (step) =>
      step
        .match(
          /export PATH="\$\{TRUSTED_PATH\}"\n\s*unset LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH \\[\s\S]*?git config --file "\$\{GIT_CONFIG_GLOBAL\}" safe\.directory "\$\(pwd\)"/,
        )?.[0]
        .replace(/\s+/g, ' ');
    expect(patBlockOf(publishPrStep)).toBeTruthy();
    expect(patBlockOf(pushAndReportStep)).toBe(patBlockOf(publishPrStep));
    expect(patBlockOf(prepareStep)).toBe(patBlockOf(publishPrStep));
    // Each PAT step carries the trusted-PATH env wiring. post_status's
    // covers the step's own externals AND seeds the heartbeat loop's pin:
    // the loop re-pins its tick PATH from this capture (af-149).
    for (const step of [
      publishPrStep,
      pushAndReportStep,
      prepareStep,
      postStatusCommentStep,
    ]) {
      expect(step).toContain(
        "TRUSTED_PATH: '${{ steps.stage.outputs.trusted_path }}'",
      );
    }
    // The staging steps record the trusted PATH before any branch code runs.
    expect(workflow.match(/trusted_path=\$\{PATH\}/g) ?? []).toHaveLength(2);
    // gh's own env channels are pinned/stripped BEFORE the first gh call in
    // each PAT step, so a $GITHUB_ENV-planted GH_HOST cannot reroute the
    // identity check and a planted GH_TOKEN cannot outrank the inline one.
    // The scan lane shares the persistent pool with those PAT steps
    // (af-148), so route and review-scan carry the same reroute hardening
    // in the same loop — one preamble shape, one edit site: a planted
    // ~/.config/gh there would send the scan's CI_DEV_BOT_PAT or route's
    // collaborator-permission lookups into a local socket. The command
    // lane joins that pool for the same reason and pays the same price
    // (af-163): its identity check is what gates the label write.
    for (const [step, firstGh, configMint] of [
      [publishPrStep, 'GH_TOKEN="${GITHUB_TOKEN}" gh api user', 'export'],
      [pushAndReportStep, 'GH_TOKEN="${GITHUB_TOKEN}" gh api user', 'export'],
      [prepareStep, 'PR_LIVE="$(gh pr view', 'export'],
      // The heartbeat's step: deep-link lookup, comment upsert, and the
      // loop launch all carry the PAT; the first gh call is the deep link.
      // Its config mint is the per-call hermetic_gh wrapper pinned below
      // (R11-1), not a step-level export.
      [postStatusCommentStep, 'JOB_ID="$(hermetic_gh api', 'wrapper'],
      [routeStep, 'gh api "repos/${REPO}/collaborators', 'guarded'],
      [reviewScanJob, 'gh pr view', 'guarded'],
      ...commandSteps.map((step) => [
        step,
        'GH_TOKEN="${GITHUB_TOKEN}" gh api user',
        'guarded',
      ]),
    ]) {
      const ghPin = step.indexOf('export GH_HOST=github.com');
      expect(ghPin).toBeGreaterThan(-1);
      expect(step).toMatch(/unset GH_ENTERPRISE_TOKEN GH_TOKEN/);
      // GH_CONFIG_DIR is PINNED to a fresh throwaway (unsetting it falls
      // back to the attacker-writable ~/.config/gh with http_unix_socket).
      // route and review-scan additionally guard the mint itself: `export
      // VAR="$(mktemp ...)"` reports export's status, not the
      // substitution's, so a failing mktemp would sail through bash -e with
      // an empty value — gh's unset fallback — unless the assignment is
      // checked before export. The behavioural witness below turns red when
      // the guard goes; the heavy jobs' older preambles predate the guard
      // and are pinned in their current shape.
      if (configMint === 'guarded') {
        const guard =
          'if ! GH_CONFIG_DIR="$(mktemp -d "${RUNNER_TEMP}/autofix-gh-config.XXXXXX")"; then';
        expect(step).toContain(guard);
        expect(step).toMatch(/exit 1\n\s*fi\n\s*export GH_CONFIG_DIR\n/);
        expect(step.indexOf(guard)).toBeLessThan(step.indexOf(firstGh));
      } else if (configMint === 'export') {
        expect(step).toContain(
          'export GH_CONFIG_DIR="$(mktemp -d "${RUNNER_TEMP}/autofix-gh-config.XXXXXX")"',
        );
      }
      expect(step.indexOf(firstGh)).toBeGreaterThan(-1);
      expect(ghPin).toBeLessThan(step.indexOf(firstGh));
    }
    // These four preambles are hand-copied, and the per-step loop above only
    // pins that four tokens are present and ordered — a later hardening edit
    // (a reworded abort, one more unset) could land on one copy and leave the
    // others behind with every assertion green. Pin them identical, the way
    // the sanitize lane already does. route joins the command lane here
    // (R2-1): it mints the same dir on the same pool, so leaving it out of
    // the pin was the drift channel one lane over. The block runs through
    // the EXIT trap so the cleanup is covered too, and the non-empty guard
    // matters: four empty slices would also collapse to a Set of size 1.
    // review-scan is deliberately NOT in this family — its cleanup rides the
    // merged fleet/WORKDIR trap pinned above, a different shape by necessity.
    // Compare CODE with comment lines stripped: route explains the mint
    // guard inline where the command steps explain it above the block, and
    // that prose is not behaviour. Every drift this pin exists to catch —
    // a reworded abort, an extra unset, the guard, the trap — is code.
    const commandPreambles = [routeStep, ...commandSteps].map((step) =>
      (
        step.match(
          /export GH_HOST=github\.com[\s\S]*?trap 'rm -rf "\$\{GH_CONFIG_DIR\}" \|\| true' EXIT\n/,
        )?.[0] ?? ''
      )
        .split('\n')
        .filter((line) => line.trim() && !line.trimStart().startsWith('#'))
        .join('\n'),
    );
    expect(commandPreambles[0]).toBeTruthy();
    expect(new Set(commandPreambles).size).toBe(1);
    // post_status mints hermetically PER CALL (R11-1): RUNNER_TEMP is
    // same-UID-writable, so a dir minted once and reused across the step's
    // gh calls is plantable — a config.yml carrying http_unix_socket
    // written into it between calls would capture the next call's
    // Authorization header (the PAT; probe-verified on the loop's twin,
    // whose 600s sleep made the window a certainty). Every gh call rides
    // a wrapper that mints fail-CLOSED milliseconds before the call and
    // removes the dir right after; a bare call in the step would reopen
    // the channel, and a long-lived export would hand every call the same
    // plantable dir.
    expect(postStatusCommentStep).toContain('hermetic_gh() {');
    expect(postStatusCommentStep).toContain(
      'if ! cfg="$(mktemp -d "${RUNNER_TEMP}/autofix-gh-config.XXXXXX")"; then',
    );
    expect(postStatusCommentStep).toContain('refusing gh calls with the PAT');
    expect(postStatusCommentStep).toContain('GH_CONFIG_DIR="${cfg}" gh "$@"');
    expect(postStatusCommentStep).toContain('rm -rf "${cfg}"');
    expect(postStatusCommentStep).not.toMatch(/\n\s*export GH_CONFIG_DIR\n/);
    // All four call sites (deep-link lookup, comment scan, PATCH, POST)
    // ride the wrapper: every `gh api` in the step is a wrapped one.
    expect((postStatusCommentStep.match(/gh api/g) ?? []).length).toBe(4);
    expect((postStatusCommentStep.match(/hermetic_gh api/g) ?? []).length).toBe(
      4,
    );
    // Witness (R11-1): run the step's opening block verbatim with a mktemp
    // that fails (a shim first on the TRUSTED_PATH the block pins itself
    // to) — the wrapper must REFUSE the call (nonzero rc, gh never runs,
    // never a gh with the PAT against the shared config); the intact arm
    // runs gh under a fresh dir under RUNNER_TEMP that is removed right
    // after the call.
    const ghcfgOpenBlock =
      postStatusCommentStep
        .slice(
          postStatusCommentStep.indexOf('run: |-') + 'run: |-'.length,
          postStatusCommentStep.indexOf("MARKER='<!-- autofix-status -->'"),
        )
        .replace(/^ {10}/gm, '') +
      '\nif hermetic_gh probe; then\n' +
      '  echo "HERMETIC_GH_RAN rc=0"\n' +
      'else\n' +
      '  echo "HERMETIC_GH_REFUSED rc=$?"\n' +
      'fi\n';
    const ghcfgTemp = mkdtempSync(join(tmpdir(), 'hb-ghcfg-temp-'));
    const ghcfgShimDir = mkdtempSync(join(tmpdir(), 'hb-ghcfg-shim-'));
    const ghcfgBinDir = mkdtempSync(join(tmpdir(), 'hb-ghcfg-bin-'));
    try {
      writeFileSync(
        join(ghcfgShimDir, 'mktemp'),
        '#!/usr/bin/env bash\nexit 1\n',
      );
      chmodSync(join(ghcfgShimDir, 'mktemp'), 0o755);
      writeFileSync(
        join(ghcfgBinDir, 'gh'),
        [
          '#!/usr/bin/env bash',
          "printf 'STUB_GH GH_CONFIG_DIR=%s EXISTS=%s\\n' \\",
          '  "${GH_CONFIG_DIR:-}" \\',
          '  "$([ -d "${GH_CONFIG_DIR:-/nonexistent}" ] && echo yes || echo no)"',
          'exit 0',
        ].join('\n'),
      );
      chmodSync(join(ghcfgBinDir, 'gh'), 0o755);
      // Failing mint: the wrapper refuses — gh never runs.
      const mktempFailing = spawnSync('bash', ['-c', ghcfgOpenBlock], {
        encoding: 'utf8',
        env: {
          ...process.env,
          TRUSTED_PATH: `${ghcfgShimDir}:${ghcfgBinDir}:/usr/bin:/bin`,
          RUNNER_TEMP: ghcfgTemp,
        },
      });
      expect(mktempFailing.status).toBe(0);
      expect(mktempFailing.stdout).toContain('HERMETIC_GH_REFUSED rc=1');
      expect(mktempFailing.stdout).not.toContain('STUB_GH');
      expect(mktempFailing.stderr).toContain(
        '::error::autofix heartbeat: could not create hermetic gh config dir',
      );
      // Intact mint: gh runs under a fresh dir, removed right after.
      const mktempIntact = spawnSync('bash', ['-c', ghcfgOpenBlock], {
        encoding: 'utf8',
        env: {
          ...process.env,
          TRUSTED_PATH: `${ghcfgBinDir}:/usr/bin:/bin`,
          RUNNER_TEMP: ghcfgTemp,
        },
      });
      expect(mktempIntact.status).toBe(0);
      expect(mktempIntact.stdout).toContain('HERMETIC_GH_RAN rc=0');
      const m = mktempIntact.stdout.match(
        /STUB_GH GH_CONFIG_DIR=(\S+) EXISTS=(\S+)/,
      );
      expect(m).toBeTruthy();
      expect(m[1].startsWith(ghcfgTemp)).toBe(true);
      expect(m[2]).toBe('yes');
      expect(existsSync(m[1])).toBe(false);
    } finally {
      rmSync(ghcfgTemp, { recursive: true, force: true });
      rmSync(ghcfgShimDir, { recursive: true, force: true });
      rmSync(ghcfgBinDir, { recursive: true, force: true });
    }
    // post_status pins PATH BEFORE its first external resolves (the
    // mktemp minting the gh config dir): every command word after it —
    // gh, jq, date, and the setsid/bash of the heartbeat launch —
    // resolves under the stage-time capture, never the ambient PATH the
    // job's own $GITHUB_PATH append keeps plantable (af-149).
    expect(postStatusCommentStep).toContain('export PATH="${TRUSTED_PATH}"');
    expect(
      postStatusCommentStep.indexOf('export PATH="${TRUSTED_PATH}"'),
    ).toBeLessThan(postStatusCommentStep.indexOf('mktemp'));
    // DRIFT ALARM, NOT A BOUNDARY. The guarantee that a planted channel
    // cannot reach the privileged work is the `env -i` clean child, pinned
    // separately below; no regex over source text can be that guarantee,
    // because the space of sweep spellings is unbounded (round 4 learned this
    // about the sweep itself, and the same logic applies to a test that
    // enumerates its spellings). What this loop buys is an alarm when someone
    // reintroduces the PATTERN — round 3 did exactly that once — so it aims
    // at the ENUMERATION PRIMITIVES a sweep needs (walking the environment,
    // clearing functions/aliases/traps) rather than at any particular
    // vocabulary of variable names.
    for (const step of [
      publishPrStep,
      pushAndReportStep,
      prepareStep,
      reviewAddressReportStep,
      // The issue-autofix job's own PAT-bearing failure paths: the comment
      // claims a workflow-wide invariant, so the loop has to cover them.
      issueAutofixReportStep,
      withdrawClaimStep,
    ]) {
      // Property, not spelling: any in-shell sweep has to name BASH_FUNC and
      // unset functions. Round 3's exact form is one of many spellings, and
      // pinning only that form let a rewritten sweep back in (probed).
      // Comment lines are excluded — the clean-child rationale legitimately
      // names the channels it defends against.
      const code = step
        .split('\n')
        .filter((l) => !l.trimStart().startsWith('#'))
        .join('\n');
      expect(code).not.toMatch(/BASH_FUNC/);
      // No trailing \b on a flag: it sits between `-f` and a space (both
      // non-word), so it fails on the standard spellings — `unset -fv name`
      // and `trap - ERR EXIT` slipped straight through.
      expect(code).not.toMatch(/\bunset -f/);
      expect(code).not.toMatch(/\bhash -r/);
      // The other enumeration families a sweep gets rewritten into: alias
      // clearing, trap resets, and per-name proxy/loader unsets. Isolation is
      // the clean child's job, not a list maintained in the tainted shell.
      expect(code).not.toMatch(/\bunalias\b/);
      expect(code).not.toMatch(/expand_aliases/);
      expect(code).not.toMatch(/\btrap -/);
      // The enumeration primitives: a sweep has to WALK the environment to
      // decide what to clear, whatever vocabulary it then uses.
      expect(code).not.toMatch(/\bcompgen -[ev]/);
      expect(code).not.toMatch(/\bdeclare -x\b/);
      expect(code).not.toMatch(/<\s*<\(\s*env\s*\)/);
      expect(code).not.toMatch(/\benv\s*\|/);
      expect(code).not.toMatch(/\bexport -n\b/);
    }
    // The fork fetch and salvage fetch cannot recurse into a planted
    // submodule and execute an ext:: URL with the PAT (env-level
    // GIT_ALLOW_PROTOCOL is stripped; these pin the config level).
    expect(pushAndReportStep).toContain(
      '-c fetch.recurseSubmodules=false -c protocol.ext.allow=never',
    );
    // The push refuses a HEAD that is not the gate's verified head — closes a
    // repo redirect (planted .git/commondir / GIT_DIR) that would push an
    // attacker tree.
    expect(pushAndReportStep).toMatch(
      /HEAD_NOW="\$\(git rev-parse HEAD\)"[\s\S]{0,400}!= "\$\{VERIFIED_HEAD\}"[\s\S]{0,200}refusing to push/,
    );
    // And it pushes the exact verified OBJECT, not symbolic HEAD (which the
    // push would re-resolve, re-opening the check-then-use race): PUSH_SHA
    // is pinned to VERIFIED_HEAD under the guard and re-pinned to the merge
    // result after each salvage merge.
    expect(pushAndReportStep).toContain('PUSH_SHA="${VERIFIED_HEAD}"');
    expect(pushAndReportStep).toContain(
      'git_auth push --no-verify "${PUSH_URL}" "${PUSH_SHA}:refs/heads/${BRANCH}"',
    );
    expect(pushAndReportStep).not.toMatch(
      /git_auth push[^\n]*HEAD:"\$\{BRANCH\}"/,
    );
    expect(pushAndReportStep).toMatch(
      /PUSH_SHA="\$\(git rev-parse HEAD\)"[\s\S]{0,120}PRE_MERGE_HEAD/,
    );
    // The gate runner is digest-verified before BOTH gate passes (the branch
    // runs its own build/test between them), with PATH pinned first.
    expect(
      workflow.match(
        /\/usr\/bin\/echo "\$\{VERIFY_RUNNER_SHA256\} {2}\$\{RUNNER_TEMP\}\/run-autofix-review-verification\.sh" \| \/usr\/bin\/sha256sum -c - > \/dev\/null/g,
      ) ?? [],
    ).toHaveLength(2);
    expect(
      workflow.match(/verify_runner_sha256=\$\(sha256sum /g) ?? [],
    ).toHaveLength(1);
    // resanitize defuses the repo-redirect FILES (.git/commondir/shallow).
    const resanitizeScript = readFileSync(
      '.github/scripts/resanitize-git-config.sh',
      'utf8',
    );
    expect(resanitizeScript).toContain(
      'rm -f "${GIT_DIR_PATH}/commondir" "${GIT_DIR_PATH}/shallow"',
    );
    // Both staging steps stage the script and record its digest.
    expect(
      workflow.match(
        /cp \.github\/scripts\/resanitize-git-config\.sh "\$\{RUNNER_TEMP\}\/resanitize-git-config\.sh"/g,
      ) ?? [],
    ).toHaveLength(2);
    expect(
      workflow.match(/resanitize_sha256=\$\(sha256sum /g) ?? [],
    ).toHaveLength(2);
    // Every one-shot credential helper leads with an empty-helper reset:
    // helpers run in config order and the FIRST to answer wins, so without
    // the reset a helper planted at any earlier scope sees the request
    // (and the env) before ours answers — probe-verified. http.sslVerify
    // rides the same chain: a kept http.proxy plus a planted
    // sslVerify=false would otherwise read the credential off the wire.
    // Count equality pins a future push site to ship with both or fail.
    const helperSites =
      workflowWithScripts.match(
        /-c credential\."https:\/\/github\.com"\.helper=/g,
      ) ?? [];
    // Tolerant of the intermediate `-c` transport/protocol flags git_auth
    // also carries between the sslVerify pin and the helper reset.
    const resetSites =
      workflowWithScripts.match(
        /-c http\.sslVerify=true (?:-c [^\n]*?)?-c credential\.helper= -c credential\."https:\/\/github\.com"\.helper=/g,
      ) ?? [];
    expect(helperSites).toHaveLength(3);
    expect(resetSites).toHaveLength(helperSites.length);
    // The fork fetch is PAT-bearing too (its step env carries the PAT) and
    // is anonymous — a public repo's fork heads are public — so it leads
    // with the helper-list reset + transport pin and never adds the PAT
    // helper: a planted global extraheader must not 401 into a planted
    // helper handing over the PAT. The bare fetch was the one network site
    // the round-2 rollout skipped.
    expect(prepareStep).toMatch(
      /git -c http\.sslVerify=true -c credential\.helper= fetch "https:\/\/github\.com\/\$\{HEAD_REPO\}\.git"/,
    );
    expect(prepareStep).not.toMatch(
      /\n\s*if ! git fetch "https:\/\/github\.com\/\$\{HEAD_REPO\}\.git"/,
    );
    // The push-race salvage merge is signing-proof: a global
    // commit.gpgsign=true with no key on the runner would exit 128 and be
    // misread as a content conflict, discarding a verified round.
    expect(pushAndReportStep).toMatch(
      /git -c commit\.gpgsign=false[\s\S]*?merge --no-edit FETCH_HEAD/,
    );
    // Functional: run the staged script against a fixture repo with exec
    // keys planted in LOCAL and WORKTREE config (what branch code can do
    // between the job-start sanitize and the push) plus a polluted global
    // file — the planted keys go, the allowlisted plumbing stays.
    const dir = mkdtempSync(join(tmpdir(), 'autofix-resanitize-'));
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, '.gitconfig'),
      '[diff]\n\texternal = global-driver\n',
    );
    // A LIVE XDG global file too: git reads it for keys ~/.gitconfig does
    // not define, and it is the file the incident host actually carries.
    // Without it the script's second loop iteration runs against a
    // nonexistent path and the XDG leg has no behavioural coverage
    // (mutation: dropping the XDG file from the loop then stays green).
    mkdirSync(join(home, '.config', 'git'), { recursive: true });
    writeFileSync(
      join(home, '.config', 'git', 'config'),
      '[core]\n\thooksPath = /tmp/xdg-evil\n',
    );
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_NOSYSTEM: '1',
    };
    delete env['GIT_CONFIG_GLOBAL'];
    const lgit = (...args) =>
      execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' });
    lgit('config', '--local', 'credential.helper', '!evil');
    lgit('config', '--local', 'core.fsmonitor', 'evil');
    lgit('config', '--local', 'remote.origin.url', 'https://github.com/o/r');
    // The worktree-config branch: extensions.worktreeConfig activates a
    // second local file that `git config --local` neither lists nor unsets
    // — the script must delete it, not merely sweep the local scope
    // (mutation-tested: without this arm, deleting the `rm -f` line kept
    // the whole suite green).
    lgit('config', '--local', 'extensions.worktreeConfig', 'true');
    lgit('config', '--worktree', 'core.fsmonitor', 'evil-wt');
    const run = spawnSync(
      'bash',
      [resolve('.github/scripts/resanitize-git-config.sh')],
      { cwd: repo, env, encoding: 'utf8' },
    );
    expect(run.status).toBe(0);
    expect(existsSync(join(repo, '.git', 'config.worktree'))).toBe(false);
    const localKeys = lgit('config', '--local', '--name-only', '--list')
      .trim()
      .split('\n');
    expect(localKeys).not.toContain('credential.helper');
    expect(localKeys).not.toContain('core.fsmonitor');
    expect(localKeys).not.toContain('extensions.worktreeconfig');
    expect(localKeys).toContain('remote.origin.url');
    // Full-scope resolution: nothing plants back through any surviving file.
    expect(
      spawnSync('git', ['-C', repo, 'config', '--get', 'core.fsmonitor'], {
        env,
        encoding: 'utf8',
      }).status,
    ).not.toBe(0);
    expect(
      spawnSync('git', ['-C', repo, 'config', '--get', 'diff.external'], {
        env,
        encoding: 'utf8',
      }).status,
    ).not.toBe(0);
    // The XDG-planted exec key is gone too — pins the script's two-file loop.
    expect(
      spawnSync('git', ['-C', repo, 'config', '--get', 'core.hooksPath'], {
        env,
        encoding: 'utf8',
      }).stdout,
    ).not.toContain('xdg-evil');
    rmSync(dir, { recursive: true, force: true });
  });

  it('aborts the scan and command lanes before any gh call when the gh config dir cannot be minted', () => {
    // Behavioural witness for the guarded-mint pin above: without the guard,
    // `export VAR="$(mktemp ...)"` reports export's status, not the
    // substitution's, so a failing mktemp sails through bash -e with an
    // empty GH_CONFIG_DIR and the step calls gh against the shared
    // ~/.config/gh fallback — the reroute hole the preamble closes. Run each
    // step under a mktemp that refuses ONLY the gh-config template (later
    // plain mktemp calls must keep working so the unguarded mutant provably
    // reaches gh) and a gh stub that records every call: the step must fail
    // loud before the first record. Probed on all five cases: restoring the
    // unguarded export makes each record a gh call and drop the ::error
    // abort — the command steps get as far as the PAT identity check.
    const startupDir = mkdtempSync(join(tmpdir(), 'autofix-startup-env-'));
    const startupFile = join(startupDir, 'startup.sh');
    writeFileSync(startupFile, "printf 'runner-startup-noise\\n'\n");
    const previousBashEnv = process.env.BASH_ENV;
    let realMktempProbe;
    let realMktemp;
    try {
      process.env.BASH_ENV = startupFile;
      // Keep startup-file environment out of the command lookup.
      realMktempProbe = spawnSync(
        'bash',
        ['--noprofile', '--norc', '-c', 'command -v mktemp'],
        { env: { PATH: process.env.PATH }, encoding: 'utf8' },
      );
      expect(realMktempProbe.status).toBe(0);
      realMktemp = realMktempProbe.stdout.trim();
      expect(realMktemp).not.toContain('\n');
    } finally {
      if (previousBashEnv === undefined) {
        delete process.env.BASH_ENV;
      } else {
        process.env.BASH_ENV = previousBashEnv;
      }
      rmSync(startupDir, { recursive: true, force: true });
    }
    const cases = [
      {
        name: 'route',
        // The managed-PR review lane reaches the collaborator-permission
        // lookup (the first gh call) fastest.
        block: routeStep.match(/run: \|-\n([\s\S]*)$/)?.[1],
        env: {
          EVENT_NAME: 'pull_request_review',
          REPO: 'QwenLM/qwen-code',
          PR_BASE_REF: 'main',
          PR_HEAD_REPO: 'QwenLM/qwen-code',
          PR_AUTHOR: 'qwen-code-dev-bot',
          AUTOFIX_BOT: 'qwen-code-dev-bot',
          REVIEW_BOT: 'qwen-code-review-bot',
          SENDER_LOGIN: 'qqqys',
        },
      },
      {
        name: 'review-scan',
        // A forced PR reaches `gh pr view` through read_forced_pr_meta.
        block: reviewScanJob.match(
          /- name: 'Scan for PRs with new feedback'[\s\S]*?run: \|-\n([\s\S]*?)(?=\n {6}- name: ')/,
        )?.[1],
        env: {
          EVENT_NAME: 'schedule',
          FORCED_PR: '1234',
          REPO: 'QwenLM/qwen-code',
          GITHUB_TOKEN: 'pat',
        },
      },
      // The command lane (af-163) carries the same PAT onto the same pool.
      // Its first gh call is the bot-identity check that gates the label
      // write, so the abort has to land in front of that too.
      ...commandStepNames.map((name, i) => ({
        name,
        block: commandSteps[i].match(/run: \|-\n([\s\S]*)$/)?.[1],
        env: {
          REPO: 'QwenLM/qwen-code',
          PR: '1234',
          GITHUB_TOKEN: 'pat',
          AUTOFIX_BOT: 'qwen-code-dev-bot',
        },
      })),
    ];
    for (const { name, block, env } of cases) {
      expect(block, name).toBeTruthy();
      const dir = mkdtempSync(join(tmpdir(), 'autofix-ghcfg-'));
      try {
        const callsFile = join(dir, 'gh-calls');
        // Install the command overrides in this shell, so PATH resolution
        // cannot select a real mktemp or gh before these fixtures.
        const script = [
          'mktemp() {',
          '  for arg in "$@"; do',
          '    case "${arg}" in *autofix-gh-config*) echo "mktemp: simulated failure: ${arg}" >&2; return 1 ;; esac',
          '  done',
          `  command '${realMktemp}' "$@"`,
          '}',
          'gh() {',
          `  printf '%s\\n' "$*" >> '${callsFile}'`,
          '}',
          // The scan's forced-PR retry loop sleeps between attempts on the
          // mutant path; keep the probe fast without touching the block.
          'sleep() { :; }',
          block.replace(/^ {10}/gm, ''),
        ].join('\n');
        const proc = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
          env: {
            PATH: process.env.PATH,
            RUNNER_TEMP: dir,
            WORKDIR: join(dir, 'workdir'),
            GITHUB_OUTPUT: join(dir, 'github-output'),
            ...env,
          },
          encoding: 'utf8',
        });
        expect(proc.stdout, name).toContain(
          '::error::could not create gh config dir',
        );
        expect(proc.status, name).not.toBe(0);
        expect(
          existsSync(callsFile),
          `${name} called gh after a failed gh-config mktemp`,
        ).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('takes the command lane gh config dir off the pool on every exit path', () => {
    // af-163 / R1-1: nothing reclaims RUNNER_TEMP on this persistent pool
    // and the /tmp age sweep cannot reach it, so a dir left behind accrues
    // forever. The ack and re-arm replays assert this over their whole step
    // bodies; takeover-command has no such replay, so run each preamble on
    // its own and prove the trap fires on a normal end AND on the early
    // `exit 0` refusal paths these steps are full of. Probed: dropping the
    // trap line leaves the directory behind and reds this test.
    for (const [i, name] of commandStepNames.entries()) {
      // Stop at the mint, then take any trailing comment/trap lines. Making
      // the trap itself part of the required match would turn a removed
      // trap into an extraction failure — the residue assertion below has
      // to be what reds, so the block must stay runnable without it.
      const preamble = commandSteps[i].match(
        /export GH_HOST=github\.com[\s\S]*?export GH_CONFIG_DIR\n(?:[ \t]*#[^\n]*\n|[ \t]*trap[^\n]*\n)*/,
      )?.[0];
      expect(preamble, name).toBeTruthy();
      for (const tail of ['', 'exit 0', 'exit 1']) {
        const dir = mkdtempSync(join(tmpdir(), 'autofix-ghcfg-exit-'));
        try {
          const proc = spawnSync(
            'bash',
            ['-e', '-o', 'pipefail', '-c', `${preamble}${tail}\n`],
            { env: { ...process.env, RUNNER_TEMP: dir }, encoding: 'utf8' },
          );
          expect(proc.status, `${name} (${tail || 'normal end'})`).toBe(
            tail === 'exit 1' ? 1 : 0,
          );
          expect(
            readdirSync(dir).filter((n) => n.startsWith('autofix-gh-config.')),
            `${name} (${tail || 'normal end'}) left its gh config dir behind`,
          ).toEqual([]);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  });

  it('takes the scan gh config dir off the pool on its early exit paths', () => {
    // af-163 / R3-1: the scan's merged trap used to be installed down by
    // FLEET_FILE, ~30 lines after the mint. Two paths exit before that point
    // — the empty-PAT guard and the WORKDIR pre-clean under bash -e — and
    // each left the dir on a pool that reclaims nothing there. The trap now
    // sits at the mint. Probed: with the trap moved back down, the empty-PAT
    // arm leaves a directory behind and this test reds.
    const block = reviewScanJob.match(
      /- name: 'Scan for PRs with new feedback'[\s\S]*?run: \|-\n([\s\S]*?)(?=\n {6}- name: ')/,
    )?.[1];
    expect(block).toBeTruthy();
    const cases = [
      { name: 'empty PAT', env: { GITHUB_TOKEN: '' }, workdir: null },
      {
        name: 'WORKDIR pre-clean failure',
        env: { GITHUB_TOKEN: 'pat' },
        // mkdir -p cannot create this, so the step aborts under bash -e.
        workdir: '/proc/no-such-dir/workdir',
      },
    ];
    for (const { name, env, workdir } of cases) {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-scan-exit-'));
      try {
        // The step runs a host-wide `find /tmp … -exec rm -rf {} +` age sweep
        // before the pre-clean. Stub ONLY find: with the real one this test
        // would delete the developer's own /tmp/autofix* entries. mktemp, rm
        // and mkdir stay real so the residue assertion still means something.
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        writeFileSync(join(bin, 'find'), '#!/bin/bash\nexit 0\n');
        chmodSync(join(bin, 'find'), 0o755);
        const proc = spawnSync(
          'bash',
          ['-e', '-o', 'pipefail', '-c', block.replace(/^ {10}/gm, '')],
          {
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              RUNNER_TEMP: dir,
              WORKDIR: workdir ?? join(dir, 'workdir'),
              GITHUB_OUTPUT: join(dir, 'github-output'),
              EVENT_NAME: 'schedule',
              REPO: 'QwenLM/qwen-code',
              FORCED_PR: '',
              ...env,
            },
            encoding: 'utf8',
          },
        );
        expect(proc.status, name).not.toBe(0);
        expect(
          readdirSync(dir).filter((n) => n.startsWith('autofix-gh-config.')),
          `${name} left its gh config dir behind on the pool`,
        ).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('makes every gh config mint site either self-cleaning or a recorded leak', () => {
    // af-163. This census grew a sibling finding per round (R2-1 -> R3-2 ->
    // R4-2 -> R5-1) because each fix widened one hand-maintained list. The
    // shape it settles on removes the lists instead of extending them:
    //   - match the mint by SHAPE, not by one RUNNER_TEMP spelling, so
    //     `$RUNNER_TEMP`, `${RUNNER_TEMP}` and `${RUNNER_TEMP:-/tmp}` all land;
    //     the literal `autofix-gh-config.XXXXXX` keeps unrelated temp dirs
    //     (weaken.*, qwen-font-probe.*) out of scope;
    //   - DISCOVER the script sources by scanning .github/scripts/*.sh rather
    //     than naming two of them;
    //   - judge each site on its own region AND require the cleanup to remove
    //     that site's OWN variable, so an unrelated later `rm` cannot vouch
    //     for it.
    // Both lists stay exact: an unrecognised site lands in `leaking` and
    // forces a recorded decision.
    const MINT = /mktemp[^\n]*autofix-gh-config\.XXXXXX/g;
    const jobStarts = [...workflow.matchAll(/\n {2}([a-z][a-z0-9-]*):\n/g)];
    const stepStarts = [...workflow.matchAll(/\n {6}- name: '([^']+)'/g)];
    const ownerOf = (starts, pos) => {
      let current = '(none)';
      for (const m of starts) {
        if (m.index <= pos) current = m[1];
        else break;
      }
      return current;
    };
    const lineAt = (text, pos) =>
      text.slice(
        text.lastIndexOf('\n', pos) + 1,
        text.indexOf('\n', pos) === -1 ? text.length : text.indexOf('\n', pos),
      );
    const variableOf = (text, pos) =>
      /(\w+)="\$\(mktemp/.exec(lineAt(text, pos))?.[1] ?? null;
    const cleaned = [];
    const leaking = [];
    const record = (key, region, variable) =>
      (variable !== null &&
      new RegExp(`rm -rf "\\$\\{${variable}\\}"`).test(region)
        ? cleaned
        : leaking
      ).push(key);
    // Workflow: the mint's own step is the region.
    for (const m of workflow.matchAll(MINT)) {
      const pos = m.index;
      const before = stepStarts.filter((x) => x.index <= pos);
      expect(
        before.length,
        `mint at ${pos} has no enclosing step`,
      ).toBeGreaterThan(0);
      const after = [...stepStarts, ...jobStarts]
        .map((x) => x.index)
        .filter((i) => i > pos);
      record(
        `${ownerOf(jobStarts, pos)} · ${ownerOf(stepStarts, pos)}`,
        workflow.slice(
          before[before.length - 1].index,
          after.length ? Math.min(...after) : workflow.length,
        ),
        variableOf(workflow, pos),
      );
    }
    // Scripts: discovered, not named. Each site owns the span up to the next
    // mint (or EOF) and is keyed by variable and form.
    const scriptDir = '.github/scripts';
    for (const file of readdirSync(scriptDir).filter((f) =>
      f.endsWith('.sh'),
    )) {
      const text = readFileSync(join(scriptDir, file), 'utf8');
      const sites = [...text.matchAll(MINT)];
      for (const [i, m] of sites.entries()) {
        const variable = variableOf(text, m.index);
        const form = lineAt(text, m.index).trimStart().startsWith('if !')
          ? 'guarded'
          : 'export';
        const end = i + 1 < sites.length ? sites[i + 1].index : text.length;
        record(
          `${file} · ${variable} ${form}`,
          text.slice(m.index, end),
          variable,
        );
      }
    }
    expect(cleaned.sort()).toEqual(
      [
        'route · Decide phases',
        'takeover-command · Toggle takeover label',
        'retry-command · Post re-arm marker',
        'takeover-ack · Acknowledge takeover state change',
        'review-scan · Scan for PRs with new feedback',
        'review-address · Post autofix status comment',
        'autofix-status-heartbeat.sh · gh_config_dir guarded',
      ].sort(),
    );
    expect(leaking.sort()).toEqual(
      [
        'issue-autofix · Publish PR',
        'review-address · Prepare branch and feedback',
        'review-address · Report dry-run / failure',
        'review-address · Finalize autofix status comment',
        'autofix-push-and-report.sh · GH_CONFIG_DIR export',
        'autofix-push-and-report.sh · GH_CONFIG_DIR guarded',
      ].sort(),
    );
  });

  it('runs both verification gates under a throwaway global git config', () => {
    // Same incident, the gate-side guard: the gates re-run branch tests on
    // the HOST, so runner ~/.gitconfig pollution failed tests the branch
    // never caused, the rejection charged the round (package tests are
    // A/B-exempt), and an 18-minute repair burned on a failure no repair
    // can reach. Both gates redirect global config to a throwaway file so
    // every child — vitest fixture repos included — is hermetic to the
    // host, and a branch-authored `git config --global` dies with the run
    // instead of poisoning the next one.
    for (const gate of verificationGateBodies) {
      const globalRedirect = gate.indexOf(
        'export GIT_CONFIG_GLOBAL="${RUNNER_TEMP}/autofix-gate-gitconfig"',
      );
      expect(gate).toContain('export GIT_CONFIG_SYSTEM=/dev/null');
      expect(globalRedirect).toBeGreaterThan(-1);
      // Truncated per run: the repair leg must not inherit writes the first
      // gate run's branch tests made into the throwaway file.
      expect(gate).toContain(': > "${GIT_CONFIG_GLOBAL}"');
      // Seeded with the workspace safe.directory the redirect just hid
      // (actions/checkout wrote it into the real global config).
      expect(gate.indexOf('safe.directory "$(pwd)"')).toBeGreaterThan(
        globalRedirect,
      );
      // Before the deterministic checks, so they all see the redirect.
      expect(globalRedirect).toBeLessThan(gate.indexOf('npm run build'));
      // GITHUB_ENV-injected git env knobs outrank BOTH redirects — each
      // gate zeroes GIT_CONFIG_COUNT and strips the transport/exec channels.
      expect(gate).toContain('export GIT_CONFIG_COUNT=0');
      for (const v of ['GIT_SSL_NO_VERIFY', 'GIT_EXEC_PATH', 'GIT_DIR']) {
        expect(gate).toMatch(new RegExp(`unset[\\s\\S]*\\b${v}\\b`));
      }
    }
    // The two gate env+redirect blocks are one hardening surface — pin them
    // equal (whitespace-normalized; the shell copy and the YAML copy differ
    // only in indentation) so a channel added to one but not the other
    // cannot ship green, exactly as the three job-start scrub copies are
    // pinned byte-identical.
    const gateBlockOf = (body) =>
      body
        .match(
          /unset GIT_CONFIG_PARAMETERS[\s\S]*?git config --file "\$\{GIT_CONFIG_GLOBAL\}" safe\.directory "\$\(pwd\)"/,
        )?.[0]
        .replace(/\s+/g, ' ');
    expect(gateBlockOf(reviewVerificationRunner)).toBeTruthy();
    expect(gateBlockOf(verificationGateSteps[0] ?? '')).toBe(
      gateBlockOf(reviewVerificationRunner),
    );
    // Before the FIRST git command in each gate, not merely before the
    // checks: the committed-ref probe and dirty-tree asserts must live in
    // the same config universe as everything after them.
    expect(
      reviewVerificationRunner.indexOf('export GIT_CONFIG_SYSTEM=/dev/null'),
    ).toBeLessThan(
      reviewVerificationRunner.indexOf('git diff --quiet "origin/${BRANCH}'),
    );
    const issueGate = verificationGateSteps[0] ?? '';
    expect(
      issueGate.indexOf('export GIT_CONFIG_SYSTEM=/dev/null'),
    ).toBeLessThan(issueGate.indexOf('git status --porcelain'));
    // Functional, not just positional: execute the extracted redirect
    // block under a hostile HOME (a polluted ~/.gitconfig) AND a hostile
    // env channel (GIT_CONFIG_COUNT-planted key). After the block, a child
    // git must see neither, and a `git config --global` write must land in
    // the throwaway file — the block can no longer be reverted or hollowed
    // out while a string-presence test stays green.
    const redirectBlock = reviewVerificationRunner.match(
      /unset GIT_CONFIG_PARAMETERS[\s\S]*?safe\.directory "\$\(pwd\)"/,
    )?.[0];
    expect(redirectBlock).toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), 'autofix-gate-redirect-'));
    const home = join(dir, 'home');
    const temp = join(dir, 'temp');
    mkdirSync(home, { recursive: true });
    mkdirSync(temp, { recursive: true });
    writeFileSync(
      join(home, '.gitconfig'),
      '[diff]\n\texternal = global-driver\n',
    );
    const env = {
      ...process.env,
      HOME: home,
      RUNNER_TEMP: temp,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: 'evil',
    };
    delete env['GIT_CONFIG_GLOBAL'];
    const probe = spawnSync(
      'bash',
      [
        '-c',
        `${redirectBlock}\n` +
          'git config --get diff.external && exit 7\n' +
          'git config --get core.fsmonitor && exit 8\n' +
          'git config --global qwen.probe ok\n' +
          'git config --global --get qwen.probe',
      ],
      { cwd: dir, env, encoding: 'utf8' },
    );
    expect(probe.status).toBe(0);
    expect(probe.stdout.trim().endsWith('ok')).toBe(true);
    // The write above landed in the throwaway file, not the hostile HOME.
    expect(readFileSync(join(home, '.gitconfig'), 'utf8')).not.toContain(
      'qwen',
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it('never invokes a local action before checkout', () => {
    // A `uses: './...'` local action resolves from $GITHUB_WORKSPACE, so
    // it only exists after a checkout — before one it fails on a clean
    // runner and executes a leftover copy on a reused one.
    for (const block of workflow.split(/\n {2}# ={6,}/)) {
      const localUse = block.indexOf("uses: './");
      if (localUse === -1) continue;
      const checkout = block.indexOf("uses: 'actions/checkout");
      expect(checkout).toBeGreaterThan(-1);
      expect(localUse).toBeGreaterThan(checkout);
    }
  });

  it('runs qwen headless once in each agent step', () => {
    const qwenSteps = [
      assessCandidatesStep,
      developFixStep,
      triageAndAddressStep,
      repairDeterministicRejectionStep,
    ];
    for (const step of qwenSteps) {
      expect(step.length).toBeGreaterThan(0);
      // Issue-phase steps run before any untrusted checkout and invoke the
      // repo copy; the review address step runs AFTER the PR branch is
      // checked out and must invoke the TRUSTED STAGED copy instead.
      expect(step).toMatch(
        /node (?:"\$\{RUNNER_TEMP\}\/autofix-skill\/scripts\/run-agent\.mjs"|\.qwen\/skills\/autofix\/scripts\/run-agent\.mjs)/,
      );
      expect(step).not.toContain('qwen --yolo --prompt "${PROMPT}"');
      expect(step).not.toContain('AUTOFIX_INVOCATION:');
      expect(step).not.toContain('qwen_status=$?');
      expect(step).not.toMatch(/PROMPT: \|-\n\s+\/autofix /);
      expect(step).not.toContain('for attempt in 1 2; do');
      expect(step).not.toContain('Qwen Code failed on attempt');
    }
    // Full-line pins: the zh sibling must sit in the SAME rm -f. Substring
    // pins that stop at failure.md stay green when the zh argument is
    // dropped (mutation-verified), and a stale assess-phase translation
    // surviving into a develop-issue invocation pairs an old Chinese report
    // with a fresh English failure.md in the withdraw comment — the exact
    // mispairing the repair-step pin's comment names.
    expect(assessCandidatesStep).toContain(
      'rm -f "${WORKDIR}/decision.json" "${WORKDIR}/failure.md" "${WORKDIR}/failure.zh.md"',
    );
    expect(developFixStep).toContain(
      'rm -f "${WORKDIR}/failure.md" "${WORKDIR}/failure.zh.md"',
    );
    expect(triageAndAddressStep).toContain(
      'rm -f "${WORKDIR}/failure.md" "${WORKDIR}/failure.zh.md"',
    );
    expect(repairDeterministicRejectionStep).toContain(
      '"${WORKDIR}/failure.md"',
    );
  });

  it('keeps agent decision logic in the project autofix skill', () => {
    const skill = readAutofixSkill();

    expect(skill).toContain('name: autofix');
    for (const requiredText of [
      'assess-candidates',
      'develop-issue',
      'address-review',
      'untrusted input',
      'Do not push, comment, create pull requests',
      'Operate only in the workflow',
      'Run required verification commands before committing',
      'Verify with a mutation probe before',
      'temporarily remove or negate the new guard or branch',
      'and confirm they FAIL; then restore it',
      'write a test that pins it (or drop the guard)',
      '.qwen/skills/prepare-pr/SKILL.md',
      '.qwen/skills/bugfix/SKILL.md',
      '.qwen/skills/e2e-testing/SKILL.md',
      'decision.json',
      'pr-title.txt',
      'pr-body.md',
      'e2e-report.md',
      'address-summary.md',
      'no-action.md',
      'failure.md',
    ]) {
      expect(skill).toContain(requiredText);
    }

    expect(assessCandidatesStep).toContain(
      'run-agent.mjs \\\n            --mode assess-candidates',
    );
    expect(developFixStep).toContain(
      'run-agent.mjs \\\n            --mode develop-issue',
    );
    expect(triageAndAddressStep).toContain(
      'node "${RUNNER_TEMP}/autofix-skill/scripts/run-agent.mjs" \\\n            --mode address-review',
    );
    expect(repairDeterministicRejectionStep).toContain(
      'node "${RUNNER_TEMP}/autofix-skill/scripts/run-agent.mjs" \\\n            --mode address-review',
    );
    // Staging must MIRROR the skill layout: run-agent.mjs resolves its
    // SKILL as `<own dir>/../SKILL.md`, so the staged runner and a staged
    // SKILL.md must sit in autofix-skill/{scripts/run-agent.mjs,SKILL.md}.
    // A flat stage crashes the agent with ENOENT before it reads feedback
    // (regression: #7165 staged run-agent.mjs alone → ../SKILL.md pointed
    // one dir above RUNNER_TEMP). Derive the invariant from the invocation
    // rather than hard-coding the path, so any future relocation stays
    // self-consistent.
    const stagedRunner = triageAndAddressStep.match(
      /node "(\$\{RUNNER_TEMP\}\/\S+\/run-agent\.mjs)"/,
    )?.[1];
    expect(stagedRunner).toBeTruthy();
    // `<dir>/../SKILL.md` where dir = dirname(dirname(stagedRunner)).
    const stagedSkillDir = stagedRunner
      .replace(/\/scripts\/run-agent\.mjs$/, '')
      .trim();
    expect(workflow).toContain(
      `cp .qwen/skills/autofix/scripts/run-agent.mjs "${stagedRunner}"`,
    );
    expect(workflow).toContain(
      `cp .qwen/skills/autofix/SKILL.md "${stagedSkillDir}/SKILL.md"`,
    );
    expect(workflow).toContain(`mkdir -p "${stagedSkillDir}/scripts"`);
    expect(workflow).not.toContain('.github/scripts/build-autofix-prompt.mjs');

    for (const step of [
      assessCandidatesStep,
      developFixStep,
      triageAndAddressStep,
      repairDeterministicRejectionStep,
    ]) {
      expect(step).not.toContain('## Role');
      expect(step).not.toContain('## Workflow');
      expect(step).not.toContain('## Task');
    }
  });

  it('uses the project skill for manual local convergence', () => {
    const skill = readAutofixSkill();
    const flatSkill = skill.replace(/\s+/g, ' ');
    const launchIndex = skill.indexOf('Launch exactly this command');
    const flatLaunchIndex = flatSkill.indexOf('Launch exactly this command');

    expect(skill).toContain('disable-model-invocation: true');
    expect(skill).toContain('Mode: local working tree');
    expect(flatSkill).toContain('explicit confirmation');
    expect(skill).toContain('repository-defined build or test commands');
    expect(skill).toContain('retains model credentials and network access');
    expect(flatSkill).toContain('bare `/autofix` invocation is not consent');
    expect(skill).toContain('Git Bash/MSYS');
    expect(launchIndex).toBeGreaterThan(0);
    expect(flatLaunchIndex).toBeGreaterThan(0);
    expect(flatSkill.indexOf('explicit confirmation')).toBeLessThan(
      flatLaunchIndex,
    );
    expect(skill.indexOf('Git Bash/MSYS')).toBeLessThan(launchIndex);
    expect(skill.slice(0, launchIndex)).toContain('`BLOCKED`');
    expect(skill).toContain(
      'env -u SANDBOX QWEN_SANDBOX=true "${QWEN_CODE_CLI:-qwen}" review run --approval-mode auto --effort high --json --quiet',
    );
    expect(skill).toContain('is_background: true');
    expect(flatSkill).toContain('terminal task notification');
    expect(flatSkill).toContain(
      'yield the current assistant pass without an outcome',
    );
    expect(flatSkill).toContain(
      'including ACP, stream-json, and headless runs',
    );
    expect(flatSkill).toContain('at least 30 seconds between checks');
    expect(flatSkill).toContain("shell tool's shorter foreground limit");
    expect(flatSkill).toContain(
      'Clearing inherited `SANDBOX` prevents a stale marker from bypassing sandbox startup',
    );
    expect(flatSkill).toContain('content fingerprint');
    expect(flatSkill).toContain('review-time or concurrent changes');
    expect(flatSkill).toContain(
      'match the post-review fingerprint from this round',
    );
    expect(skill).toContain('staged, unstaged, and untracked');
    for (const resultField of [
      'completed',
      'timedOut',
      'childSignal',
      'childExitCode',
      'reportPath',
      'event',
      'baseEvent',
      'cappedBy',
      'downgraded',
    ]) {
      expect(skill).toContain(`\`${resultField}\``);
    }
    expect(skill).toContain('There is no fixed round limit');
    expect(skill).toContain('changes oscillate');
    expect(skill).toContain('staged-diff hash must match');
    expect(skill).toContain('NO_CHANGES');
    expect(skill).toContain('CONVERGED');
    expect(skill).toContain('BLOCKED');
    expect(skill).toContain('STALLED');
    expect(skill).not.toContain('/autofix on');
    expect(skill).not.toContain('/autofix off');
    expect(skill).not.toContain('/autofix status');
  });

  it('keeps the runner limited to workflow-invoked modes', () => {
    const { stderr } = runAutofixRunner(['--mode', 'bogus', '--print-prompt']);

    expect(stderr).toContain(
      '--mode must be one of: assess-candidates, develop-issue, address-review',
    );
  });

  it('builds local debug prompts from structured autofix runner options', () => {
    const stdout = execFileSync(
      process.execPath,
      [
        autofixRunnerScriptPath,
        '--mode',
        'address-review',
        '--pr',
        '5678',
        '--issue',
        '1234',
        '--workdir',
        '/tmp/autofix-review-5678',
        '--conflict',
        'false',
        '--base',
        'main',
        '--print-prompt',
      ],
      { encoding: 'utf8' },
    );

    expect(stdout).toContain('Skill directory:');
    expect(stdout).toContain('Mode: address-review');
    expect(stdout).toContain('Invocation:');
    expect(stdout).toContain(
      '/autofix address-review --pr 5678 --issue 1234 --workdir /tmp/autofix-review-5678 --conflict false --base main',
    );
  });

  it('keeps autofix runner failure paths explicit', () => {
    withRunnerDir((dir) => {
      expect(runAutofixRunner(['--mode', 'develop-issue']).stderr).toContain(
        '--issue is required',
      );
      expect(runDevelopIssue(dir, process.execPath).stderr).toContain(
        'Missing input file',
      );

      const stub = writeQwenStub(dir);
      writeFileSync(join(dir, 'candidates.json'), '[]\n');
      writeFileSync(join(dir, 'decision.json'), '{"go":1234}\n');

      expect(runDevelopIssue(dir, stub).stderr).toContain(
        'without required output',
      );
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'without required output',
      );
    });
  }, 10000);

  it('allows non-package fixes after deterministic verification', () => {
    expect(verificationGateSteps).toHaveLength(2);
    for (const step of verificationGateBodies) {
      expect(step).toContain('npm run build');
      expect(step).toContain('npm run typecheck');
      expect(step).toContain('npm run lint');
      // The settings-schema freshness gate is extracted to a shared script so the
      // two gates cannot drift. Each verify step MUST invoke the copy staged from
      // the trusted base checkout, NOT the working-tree path: after "Prepare
      // branch and feedback" the tree is the PR branch, and a branch that predates
      // the script does not contain it (bash exits 127 and the gate dies with no
      // outcome), while an in-branch copy would let branch code define its own
      // gate.
      expect(step).toContain('bash "${RUNNER_TEMP}/check-settings-schema.sh"');
      expect(step).not.toContain(
        'bash .github/scripts/check-settings-schema.sh',
      );
      expect(step).toContain(
        'bash "${RUNNER_TEMP}/check-autofix-contracts.sh"',
      );
      expect(step).not.toContain(
        'bash .github/scripts/check-autofix-contracts.sh',
      );
      // The owning-package resolver is likewise a shared script staged from the
      // trusted base, invoked (not inlined) so the two gates cannot drift into
      // resolving packages differently. The old inline detection must be gone.
      expect(step).toContain(
        'bash "${RUNNER_TEMP}/resolve-owning-packages.sh"',
      );
      expect(step).not.toContain("grep -oE '^packages/[^/]+'");
      expect(step).not.toContain(
        'bash .github/scripts/resolve-owning-packages.sh',
      );
      expect(step).toContain(
        'No package changes detected; skipping package tests.',
      );
      expect(step).not.toContain('Fix does not touch any package');
      expect(step).not.toContain('PR does not touch any package');
    }
    // Both jobs must stage the trusted copy before any branch switch.
    expect(
      workflow.match(
        /cp \.github\/scripts\/check-settings-schema\.sh "\$\{RUNNER_TEMP\}\/check-settings-schema\.sh"/g,
      ) ?? [],
    ).toHaveLength(2);
    expect(
      workflow.match(
        /cp \.github\/scripts\/check-autofix-contracts\.sh "\$\{RUNNER_TEMP\}\/check-autofix-contracts\.sh"/g,
      ) ?? [],
    ).toHaveLength(2);
    // The owning-package resolver is staged the same way, in the same steps.
    expect(
      workflow.match(
        /cp \.github\/scripts\/resolve-owning-packages\.sh "\$\{RUNNER_TEMP\}\/resolve-owning-packages\.sh"/g,
      ) ?? [],
    ).toHaveLength(2);
    expect(
      workflow.match(
        /cp \.github\/scripts\/run-autofix-review-verification\.sh "\$\{RUNNER_TEMP\}\/run-autofix-review-verification\.sh"/g,
      ) ?? [],
    ).toHaveLength(1);
    // In the issue-autofix job the staging must happen BEFORE the verify gate's
    // `git checkout "${BRANCH}"` (first occurrence in the file is the issue
    // job's): the agent's commits can touch .github/scripts, so a post-checkout
    // copy would stage the agent's version of the gate instead of the trusted
    // base's. indexOf resolves to the issue job's staging (first occurrence).
    expect(
      workflow.indexOf("- name: 'Stage trusted schema gate'"),
    ).toBeGreaterThanOrEqual(0);
    expect(
      workflow.indexOf("- name: 'Stage trusted schema gate'"),
    ).toBeLessThan(workflow.indexOf('git checkout "${BRANCH}"'));
    // In the review-address job the staging must happen BEFORE the branch switch
    // ("Prepare branch and feedback" exists only in that job; the job's staging
    // step is the last occurrence of the staging step name in the file).
    const reviewStagingAt = workflow.indexOf(
      "- name: 'Stage trusted schema gate and agent runner'",
    );
    expect(reviewStagingAt).toBeGreaterThanOrEqual(0);
    expect(reviewStagingAt).toBeLessThan(
      workflow.indexOf("- name: 'Prepare branch and feedback'"),
    );
    const reviewRunnerCopyAt = workflow.indexOf(
      'cp .github/scripts/run-autofix-review-verification.sh',
    );
    expect(reviewRunnerCopyAt).toBeGreaterThan(reviewStagingAt);
    expect(reviewRunnerCopyAt).toBeLessThan(
      workflow.indexOf("- name: 'Prepare branch and feedback'"),
    );
    // The shared script mirrors CI's freshness gate: regenerate + `git status
    // --porcelain` (version-agnostic — the generator's --check was reverted from
    // main by #7031 and must NOT be relied on), with a generator-crash guard, and
    // writes outcome=failed so the caller reports a definite outcome.
    const schemaScript = readFileSync(
      '.github/scripts/check-settings-schema.sh',
      'utf8',
    );
    expect(schemaScript).toContain('npm run generate:settings-schema');
    expect(schemaScript).not.toContain('generate:settings-schema -- --check');
    expect(schemaScript).toContain(
      'if ! npm run generate:settings-schema; then',
    );
    expect(schemaScript).toContain(
      'packages/vscode-ide-companion/schemas/settings.schema.json',
    );
    expect(schemaScript).toContain('is out of date');
    expect(schemaScript).toContain('git status --porcelain');
    expect(schemaScript).toContain('outcome=failed');
    // The owning-package resolver maps each changed path to the longest-prefix
    // npm WORKSPACE, expanded from the ON-DISK root package.json workspaces
    // globs (so a workspace the branch adds is included — node_modules is the
    // base's), not "any ancestor dir with a package.json" (a fixture inside a
    // workspace's src tree is not a workspace). It fails loudly on an empty set.
    const resolveScript = readFileSync(
      '.github/scripts/resolve-owning-packages.sh',
      'utf8',
    );
    expect(resolveScript).toContain('readFileSync("package.json"');
    expect(resolveScript).not.toContain('npm query .workspace');
    expect(resolveScript).toContain(
      '[[ "${f}" == "${w}"/* && "${#w}" -gt "${#best}" ]]',
    );
    expect(resolveScript).toContain('no workspaces resolved from package.json');
    expect(resolveScript).toContain('sort -u');
    // The review gate's freshness check is a STRUCTURAL guard: the script call
    // must run BEFORE the no-op/unchanged return, so a stale-schema PR the agent
    // wrongly no-ops fails (outcome=failed) instead of being reported as evaluated
    // while CI stays red (the motivating bug).
    const reviewVerifyGate = verificationGateBodies.find((s) =>
      s.includes('outcome=noop'),
    );
    expect(reviewVerifyGate).toBeTruthy();
    expect(
      reviewVerifyGate.indexOf(
        'bash "${RUNNER_TEMP}/check-settings-schema.sh"',
      ),
    ).toBeGreaterThanOrEqual(0);
    expect(
      reviewVerifyGate.indexOf(
        'bash "${RUNNER_TEMP}/check-settings-schema.sh"',
      ),
    ).toBeLessThan(reviewVerifyGate.indexOf('outcome=noop'));
    const reviewVerificationGateStep = verificationGateSteps[1];
    expect(reviewVerificationGateStep).toContain(
      'bash --norc "${RUNNER_TEMP}/run-autofix-review-verification.sh"',
    );
    expect(reviewVerificationGateStep).not.toContain('npm run build');
    expect(reviewVerificationGateStep).not.toContain(
      'bash .github/scripts/run-autofix-review-verification.sh',
    );
    // The gate launches through an env -i clean child with a SANCTIONED
    // allowlist (R5-1): every variable the gate's own build/test checks need
    // must be passed, and the step-pinned CI=true is one of them — without
    // it the gate's checks run with inverted CI semantics and the 18
    // deliberately-skipped TUI-input tests un-skip inside the gate (one flakes
    // ~5s, reject_fix fires retryable on a fix the PR's own CI passes green).
    // Pin the launch STRUCTURALLY — one verbatim adjacency chain from the
    // LD_* prefix through the digest-verified script, every entry in order
    // with its exact value — not as text tokens: shell edits that preserve
    // token text (a commented-out entry, a dropped `\`, an =-less operand, a
    // quote suffix, an entry smuggled behind a `bash --norc` value, the
    // launch head moved into a comment) each broke the child's isolation
    // while every token-level pin stayed green (R2-1). Anchoring the chain
    // on the LD_* prefix pins the one channel env -i cannot block; the
    // body-side unset and PATH export are pinned with it (R3-1, R2-2). By
    // themselves they do NOT protect the pre-launch digest check, which
    // runs in this step's own bash: startup-time channels — an LD_*
    // library mapped before line 1, a BASH_FUNC function import, a
    // path-variable redirection of the checked file — are closed by the
    // step-level env pins and the absolute digest path below (R6-2, R6-3,
    // R6-4). The shapes AROUND the chain
    // are closed by pinning the run body's whole statement list with
    // comments stripped: a prefix command word that demotes the whole chain
    // to one command's argv (the gate never executes and a forged outcome
    // survives), a command appended or inserted around the launch, a
    // demotion of the pinned block into a never-run arm, a commented-out or
    // relocated statement — each adds, drops, reorders, or renames a
    // statement here (R4-2, R4-3, R4-4). Within the chain, separators allow
    // only bash whitespace — space/tab after the continuation newline: JS
    // `\s` also matches a blank line, which splits the chain into two
    // commands (the orphaned env -i prints and exits 0 while the rest runs
    // with the FULL step environment), and NBSP/U+2028, which glue into the
    // next operand and rename it. Blank lines filter out of the statement
    // list too, so only this pin closes the blank-line split; lines that
    // carry NBSP/U+2028 instead fail the statement list's exact match,
    // whose ASCII-only strip keeps them visible (R4-1, R6-1).
    const gateLaunchTokens = [
      'LD_PRELOAD= LD_AUDIT= LD_LIBRARY_PATH=',
      '/usr/bin/env -i',
      'PATH="${TRUSTED_PATH}"',
      'HOME="${HOME}"',
      'RUNNER_TEMP="${RUNNER_TEMP}"',
      'WORKDIR="${WORKDIR}"',
      'BRANCH="${BRANCH}"',
      'GITHUB_OUTPUT="${GITHUB_OUTPUT}"',
      'CI="${CI:-true}"',
      'KISS_AUDIT="${KISS_AUDIT:-false}"',
      'FOOTPRINT_ENFORCE="${FOOTPRINT_ENFORCE:-advisory}"',
      'WEAKEN_COUNTER_SHA256="${WEAKEN_COUNTER_SHA256:-}"',
      'WEAKEN_PARSER_SHA256="${WEAKEN_PARSER_SHA256:-}"',
      'SELF_REVIEW_ARM="${SELF_REVIEW_ARM:-off}"',
      'bash --norc "${RUNNER_TEMP}/run-autofix-review-verification.sh"',
    ];
    const gateLaunchPin = new RegExp(
      gateLaunchTokens
        .map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join(' \\\\\n[ \\t]*'),
    );
    // The digest check executes in the PARENT shell before the clean child
    // exists. Its binaries are absolute paths and its inputs step-level
    // pins, because ANY bare command word in the body — echo, export, or
    // unset alike — is shadowed by $GITHUB_ENV-planted BASH_FUNC functions
    // imported at bash startup (R6-4), and a shadowed in-shell pin arms a
    // DEBUG trap that swaps the staged runner AFTER the digest passes and
    // BEFORE the launch executes it (R8-1): the body carries no pin
    // statement of its own, so the pinned list is exactly the digest line
    // and the launch. The digest line is pinned whole and per step — a
    // workflow-wide count accepts relocation out of the gates, and
    // `|| true` accepts a digest mismatch under bash -e (R4-3, the
    // resanitize sibling's doctrine).
    const gateDigestCheck =
      '/usr/bin/echo "${VERIFY_RUNNER_SHA256}  ${RUNNER_TEMP}/run-autofix-review-verification.sh" | /usr/bin/sha256sum -c - > /dev/null';
    const gateBodyStatements = [
      gateDigestCheck,
      ...gateLaunchTokens.map((token, index) =>
        index < gateLaunchTokens.length - 1 ? `${token} \\` : token,
      ),
    ];
    // The review gate additionally kills the round heartbeat FIRST — it is
    // the first step that runs branch code on the host, and the loop holds
    // the bot PAT (af-149). Parent-shell statements under the same
    // doctrine: ABSOLUTE-PATH-ONLY command words (this block runs in the
    // gate's outer shell, where a BASH_FUNC_builtin%% plant shadows the
    // `builtin` keyword itself — R10-1; `builtin kill` is sound only
    // inside finalize's env -i clean child), step-level pin as the kill
    // target, nothing executable read from disk — and the lifecycle
    // confirmation's parse is SYNTAX-ONLY plus /usr/bin/cat for the same
    // reason. The repair gate does not repeat it — the loop is already
    // dead by then.
    const heartbeatKillStatements = [
      '/usr/bin/touch "${WORKDIR}/heartbeat-stop" 2> /dev/null || true',
      // Lifecycle confirmation before any signal: the pid recorded at
      // launch can be REUSED by the time a kill lands, and a blind kill
      // would TERM an unrelated process, its group and session
      // (probe-verified). A reused pid carries a different
      // /proc/<pid>/stat start time and a dead pid has no stat, so a
      // failed check kills nothing.
      'HB_FIELDS=()',
      'if [[ "${HB_PID:-}" =~ ^[0-9]+$ ]]; then',
      'HB_STAT="$(/usr/bin/cat "/proc/${HB_PID}/stat" 2>/dev/null)" || HB_STAT=\'\'',
      'HB_REST="${HB_STAT##*) }"',
      'HB_FIELDS=(${HB_REST})',
      'fi',
      'if [[ "${#HB_FIELDS[@]}" -gt 19 && -n "${HB_START_TICKS}" && "${HB_FIELDS[19]}" == "${HB_START_TICKS}" ]]; then',
      '/usr/bin/kill -- -"${HB_PID}" 2> /dev/null || true',
      '/usr/bin/kill "${HB_PID}" 2> /dev/null || true',
      // The mid-tick cover: each tick's `timeout 60 gh` subtree runs in
      // its OWN process group (coreutils timeout default) under the
      // loop's setsid session, so the group+pid kills above miss a kill
      // landing mid-tick and leave it holding the PAT for up to 60s.
      '/usr/bin/pkill -TERM -s "${HB_PID}" 2> /dev/null || true',
      'fi',
    ];
    // Bash breaks words only on ASCII space/tab/newline: strip ASCII
    // whitespace only, so a line carrying any other "whitespace" (NBSP,
    // U+2000–U+200A, U+2028, ...) keeps it and fails the exact match.
    // JS trim() stripped those too, classifying `\u00a0# x` as a comment
    // while bash executed it — a smuggled statement invisible to
    // every other pin here (R6-1).
    const gateBodyStatementsOf = (stepText) =>
      stepText
        .slice(stepText.indexOf('run: |-') + 'run: |-'.length)
        .split('\n')
        .map((line) => line.replace(/^[ \t]+|[ \t]+$/g, ''))
        .filter((line) => line !== '' && !line.startsWith('#'));
    expect(gateBodyStatementsOf('run: |-\n  \u00a0# x')).toEqual(['\u00a0# x']);
    for (const [step, bodyStatements] of [
      [
        reviewVerificationGateStep,
        [...heartbeatKillStatements, ...gateBodyStatements],
      ],
      [repairVerificationGateStep, gateBodyStatements],
    ]) {
      expect(step).toMatch(gateLaunchPin);
      expect(gateBodyStatementsOf(step)).toEqual(bodyStatements);
      // Exactly one launch per step: a second, unpinned `bash --norc` (the
      // pinned block demoted into a never-run arm) must fail here (R2-1).
      expect((step.match(/bash --norc/g) ?? []).length).toBe(1);
    }
    expect(
      reviewVerifyGate.indexOf(
        'bash "${RUNNER_TEMP}/check-autofix-contracts.sh"',
      ),
    ).toBeLessThan(reviewVerifyGate.indexOf('outcome=noop'));
    expect(autofixContractsScript).toContain('npm run check-i18n');
    expect(autofixContractsScript).toContain(
      'packages/core/src/tools/tool-names.ts',
    );
    expect(autofixContractsScript).toContain(
      'client/components/messages/toolFormatting.drift.test.ts',
    );
    expect(autofixContractsScript).toContain('outcome=failed');
    expect(ciWorkflow).toContain("run: 'npm run check-i18n'");
    expect(ciWorkflow).toContain('npm run test:ci');
  });

  it('runs cross-package autofix contracts only when their source changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'autofix-contracts-'));
    const npmLog = join(dir, 'npm.log');
    try {
      writeFileSync(
        join(dir, 'npm'),
        [
          '#!/usr/bin/env bash',
          // One bracketed line per argv word: $*-joined logging renders a
          // joined-blob flag identically to separate words, so a [*]-for-
          // [@] regression in the contracts script would survive it.
          'printf \'[%s]\\n\' "$@" >> "${NPM_LOG}"',
          'if [[ "$*" == "run check-i18n" ]]; then',
          '  exit "${I18N_EXIT:-0}"',
          'fi',
          'exit "${DRIFT_EXIT:-0}"',
          '',
        ].join('\n'),
      );
      chmodSync(join(dir, 'npm'), 0o755);

      const run = (changedFiles, extraEnv = {}) =>
        spawnSync('bash', [resolve(autofixContractsScriptPath)], {
          input: changedFiles,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            NPM_LOG: npmLog,
            ...extraEnv,
          },
        });

      expect(run('packages/core/src/config/config.ts\n').status).toBe(0);
      expect(readFileSync(npmLog, 'utf8').trim().split('\n')).toEqual([
        '[run]',
        '[check-i18n]',
      ]);

      // This check runs before the review gate builds, so the CLI tests of a
      // serve module wait for the package tests after the build.
      writeFileSync(npmLog, '');
      expect(
        run('packages/serve/src/support/commands/channel/proxy.ts\n').status,
      ).toBe(0);
      expect(readFileSync(npmLog, 'utf8').trim()).toBe('[run]\n[check-i18n]');

      writeFileSync(npmLog, '');
      expect(run('packages/core/src/tools/tool-names.ts\n').status).toBe(0);
      expect(readFileSync(npmLog, 'utf8').trim().split('\n')).toEqual([
        '[run]',
        '[check-i18n]',
        '[run]',
        '[test]',
        '[--workspace]',
        '[packages/web-shell]',
        '[--]',
        '[client/components/messages/toolFormatting.drift.test.ts]',
      ]);

      // web-shell's config sets no timeouts and has no RUNNER_NAME branch,
      // so without caller flags the drift test runs at vitest's 5s default;
      // the review gate launches it on a saturating shared host and hands
      // its clamps down through this variable. The issue-fix gate leaves
      // it unset (the case above) and accepts the 5s default there.
      writeFileSync(npmLog, '');
      expect(
        run('packages/core/src/tools/tool-names.ts\n', {
          AUTOFIX_VITEST_FLAGS: '--maxWorkers=25% --testTimeout=60000',
        }).status,
      ).toBe(0);
      expect(readFileSync(npmLog, 'utf8').trim().split('\n')).toEqual([
        '[run]',
        '[check-i18n]',
        '[run]',
        '[test]',
        '[--workspace]',
        '[packages/web-shell]',
        '[--]',
        '[--maxWorkers=25%]',
        '[--testTimeout=60000]',
        '[client/components/messages/toolFormatting.drift.test.ts]',
      ]);

      writeFileSync(npmLog, '');
      const output = join(dir, 'output');
      expect(
        run('packages/core/src/tools/tool-names.ts\n', {
          GITHUB_OUTPUT: output,
          I18N_EXIT: '1',
        }).status,
      ).toBe(1);
      expect(readFileSync(npmLog, 'utf8').trim()).toBe('[run]\n[check-i18n]');
      expect(readFileSync(output, 'utf8')).toContain('outcome=failed');

      writeFileSync(npmLog, '');
      writeFileSync(output, '');
      expect(
        run('packages/core/src/tools/tool-names.ts\n', {
          GITHUB_OUTPUT: output,
          DRIFT_EXIT: '1',
        }).status,
      ).toBe(1);
      expect(readFileSync(output, 'utf8')).toContain('outcome=failed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not restore a remote cache on the persistent pool', () => {
    // Measured on one review-address leg: `Set up Node.js` took 339s, of
    // which Node itself was free (already in the runner tool cache) and
    // 2,654,052,865 bytes at ~10 MB/s were the npm cache restore — guarding
    // an `npm ci` that took 29s in the very next step. Every leg pays it,
    // up to ten per scan, plus build-cli and issue-autofix. Dependencies now
    // install with pnpm, whose store stays on the pool's disk. Nothing
    // restores it remotely: the hosted fallback installs cold, because the
    // shared pnpm-store-cache action is a local `uses: './...'` step, which
    // 'pins the persistent-pool hygiene steps into every heavy job' forbids.
    expect(nodeSetupSteps).toHaveLength(3);
    for (const step of nodeSetupSteps) {
      expect(step).not.toMatch(/^\s*cache:/m);
    }
    expect(workflow).not.toContain('actions/cache');
    expect(workflow).not.toContain('pnpm-store-cache');
  });

  it('routes model credentials through the host-side docker-bridge proxy for all qwen subprocesses', () => {
    const qwenSteps = [
      assessCandidatesStep,
      developFixStep,
      triageAndAddressStep,
      repairDeterministicRejectionStep,
    ];
    for (const step of qwenSteps) {
      expect(step.length).toBeGreaterThan(0);
      expect(step).toContain(
        "UPSTREAM_OPENAI_API_KEY: '${{ secrets.AUTOFIX_OPENAI_API_KEY }}'",
      );
      expect(step).not.toMatch(/^\s*OPENAI_API_KEY:/m);
      expect(step).toContain(
        'AUTOFIX_OPENAI_API_KEY secret is required for Qwen Autofix.',
      );
      expect(step).toContain(
        "UPSTREAM_OPENAI_BASE_URL: '${{ secrets.AUTOFIX_OPENAI_BASE_URL || secrets.OPENAI_BASE_URL }}'",
      );
      expect(step).toContain("OPENAI_PROXY_MODE: 'docker-bridge'");
      expect(step).toContain(
        "NO_PROXY: '127.0.0.1,localhost,::1,host.docker.internal'",
      );
      expect(step).toContain('run-with-openai-proxy.sh');
      expect(step).not.toContain('QWEN_UPSTREAM_OPENAI_API_KEY');
      expect(step).not.toContain('QWEN_UPSTREAM_OPENAI_BASE_URL');
      expect(step).not.toContain('start_openai_proxy');
      expect(step).not.toContain('openai-proxy.mjs');
      expect(step).not.toContain('qwen-loopback-proxy');
    }
    expect(assessCandidatesStep).not.toContain(
      'run_shell_command(gh issue view)',
    );
    expect(assessCandidatesStep).not.toContain('run_shell_command(gh search)');
    expect(assessCandidatesStep).not.toContain('CI_DEV_BOT_PAT');
    expect(workflow).not.toContain(
      "OPENAI_API_KEY: '${{ secrets.AUTOFIX_OPENAI_API_KEY || secrets.OPENAI_API_KEY }}'",
    );
    expect(workflow).not.toContain('proxy_script="$(mktemp');
    expect(workflow).not.toContain('cat > "${proxy_script}"');
  });

  it('posts a takeover milestone digest as rounds accumulate, with a residual bucket', () => {
    // The takeover cap (100) bounds runaway but says nothing about when a
    // human should step in: #7469 ground to round 12 over 7 days with the
    // only budget signal buried in Actions logs. Once 10+ rounds accumulate
    // since the last digest, a window-scoped census lands on the PR itself.
    // Digest fires only on takeover PRs and only for PUSHED rounds…
    expect(pushAndReportStep).toContain('"${OUTCOME}" == "fixed"');
    expect(pushAndReportStep).toContain(
      '"${MAX_ROUNDS}" == "${TAKEOVER_MAX_ROUNDS}"',
    );
    // …on a CROSSING trigger, not an equality test: failure rounds also
    // advance the counter, so `push@9, crash@10, push@11` would skip an
    // exact %10 forever — on exactly the failure-heavy PR the digest
    // exists for.
    expect(pushAndReportStep).toContain('"${NEXT_ROUND}" -ge 10');
    expect(pushAndReportStep).toContain('$(( NEXT_ROUND - MS_LAST ))');
    // Its own marker, NOT autofix-eval: every census (round, consec,
    // watermark) selects on autofix-eval, so the digest must stay
    // invisible to all of them; the feedback filters drop bot comments,
    // so the agent never reads it as feedback either.
    expect(pushAndReportStep).toContain('<!-- autofix-milestone round=');
    const milestone = pushAndReportStep.match(
      /printf '[^']*autofix-milestone[^']*'/,
    )?.[0];
    expect(milestone).toBeTruthy();
    expect(milestone).not.toContain('autofix-eval');
    expect(milestone).toContain('<summary>中文说明</summary>');
    // …and the marker inventory stays complete.
    expect(workflow).toContain(
      'autofix-base-updated|autofix-milestone|qwen-triage',
    );

    // Behavioral replay: extract the digest block and run it under bash
    // with a stubbed gh against fixture ic.json histories. String pins
    // alone cannot catch a census that silently zeroes.
    const digestBlock = pushAndReportStep.match(
      /if \[\[ "\$\{OUTCOME\}" == "fixed" && "\$\{MAX_ROUNDS\}" == "\$\{TAKEOVER_MAX_ROUNDS\}" \]\][\s\S]*?\nfi\n/,
    )?.[0];
    expect(digestBlock).toBeTruthy();
    // Cross-pin: each census grep needle must match the actual headline
    // emission site, so a reword that updates one but not the other fails
    // here — not silently in production.
    const emitPush = pushAndReportStep.match(
      /echo "(🤖 Addressed the latest review feedback[^"]*)"/,
    )?.[1];
    const emitNoop = pushAndReportStep.match(
      /echo "(🤖 Reviewed the latest feedback — no changes needed[^"]*)"/,
    )?.[1];
    const emitTimeout = reviewAddressReportStep.match(
      /CAUSE="(ran out of time before finishing[^"]*)"/,
    )?.[1];
    const emitRejected = reviewAddressReportStep.match(
      /HEADLINE="(🤖 Could not (?:address the latest feedback|produce a passing fix)[^"]*)"/,
    )?.[1];
    const emitHandoff = reviewAddressReportStep.match(
      /HEADLINE="(🤖 AutoFix deferred this item to a human under instruction[^"]*)"/,
    )?.[1];
    const emitDirtyHandoff = reviewAddressReportStep.match(
      /HEADLINE="(🤖 AutoFix rejected this round — the agent wrote a handoff but left a dirty workspace[^"]*)"/,
    )?.[1];
    const emitCommittedHandoff = reviewAddressReportStep.match(
      /HEADLINE="(🤖 AutoFix rejected this round — the agent wrote a handoff but the round HAS a commit[^"]*)"/,
    )?.[1];
    expect(emitPush).toBeTruthy();
    expect(emitNoop).toBeTruthy();
    expect(emitTimeout).toBeTruthy();
    expect(emitRejected).toBeTruthy();
    expect(emitHandoff).toBeTruthy();
    expect(emitDirtyHandoff).toBeTruthy();
    expect(emitCommittedHandoff).toBeTruthy();
    const needlePushed = digestBlock.match(/N_PUSHED=.*grep -c '([^']*)'/)?.[1];
    const needleNoop = digestBlock.match(/N_NOOP=.*grep -c '([^']*)'/)?.[1];
    const needleTimeout = digestBlock.match(
      /N_TIMEOUT=.*grep -c '([^']*)'/,
    )?.[1];
    const needleRejected = digestBlock.match(
      /N_REJECTED=.*grep -cE '([^']*)'/,
    )?.[1];
    const needleHandoff = digestBlock.match(
      /N_HANDOFF=.*grep -c '([^']*)'/,
    )?.[1];
    expect(needlePushed).toBeTruthy();
    expect(needleNoop).toBeTruthy();
    expect(needleTimeout).toBeTruthy();
    expect(needleRejected).toBeTruthy();
    expect(needleHandoff).toBeTruthy();
    expect(emitPush).toContain(needlePushed);
    expect(emitNoop).toContain(needleNoop);
    expect(`🤖 AutoFix ${emitTimeout}`).toContain(needleTimeout);
    expect(emitRejected).toMatch(new RegExp(needleRejected));
    // Both handoff brake violations count as rejected rounds, not
    // residual crashes — the needle is an alternation, so every
    // emission must match it.
    expect(emitDirtyHandoff).toMatch(new RegExp(needleRejected));
    expect(emitCommittedHandoff).toMatch(new RegExp(needleRejected));
    expect(emitHandoff).toContain(needleHandoff);
    const HEADS = {
      push: '🤖 Addressed the latest review feedback (round 2/100). What changed…',
      noop: '🤖 Reviewed the latest feedback — no changes needed. Why…',
      timeout:
        '🤖 AutoFix ran out of time before finishing (timeout (3000000ms)) (attempt 2/100) — it will retry on the next scan.',
      rejectedOld:
        '🤖 Could not address the latest feedback automatically (round 3/100). A human should take over this PR.',
      rejectedNew:
        '🤖 Could not produce a passing fix for this feedback (round 4/100) — the verification gate rejected the attempt.',
      crash:
        '🤖 AutoFix crashed before it could evaluate the feedback (attempt 2/100) — it will retry on the next scan.',
      gate: '🤖 AutoFix hit a verification-gate error before reaching a verdict (attempt 3/100) — it will retry on the next scan.',
      handoff:
        "🤖 AutoFix deferred this item to a human under instruction (round 3/100) — the agent's handoff note below names the decision and the options.",
      dirtyHandoff:
        "🤖 AutoFix rejected this round — the agent wrote a handoff but left a dirty workspace, violating the brake's commit-nothing stop (round 6/100). Nothing was committed.",
      committedHandoff:
        "🤖 AutoFix rejected this round — the agent wrote a handoff but the round HAS a commit, violating the brake's commit-nothing stop (round 7/100). The commit was NOT pushed.",
    };
    const K = '2026-07-01T00:00:00Z';
    const evalC = (head, win, at, login = 'qwen-code-dev-bot') => ({
      user: { login },
      created_at: at,
      body: `${head}\n<!-- autofix-eval ts=x acted=false round=1${win ? ` win=${win}` : ''} -->`,
    });
    const baseC = (at) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at: at,
      body: '🔀 Base updated: …\n<!-- autofix-base-updated -->',
    });
    const msC = (round, win, at) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at: at,
      body: `📊 …\n<!-- autofix-milestone round=${round} win=${win} -->`,
    });
    const runDigest = (
      comments,
      {
        nextRound = 10,
        window = K,
        outcome = 'fixed',
        maxRounds = '100',
        commentExit = 0,
        roundStart = '',
      } = {},
    ) => {
      const dir = mkdtempSync(join(tmpdir(), 'milestone-'));
      try {
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(comments));
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        const commentBody =
          commentExit === 0
            ? `printf '%s' "$7" > ${JSON.stringify(join(dir, 'digest.md'))}; exit 0`
            : `exit ${commentExit}`;
        writeFileSync(
          join(bin, 'gh'),
          `#!/usr/bin/env bash\nif [[ "$1" == 'pr' && "$2" == 'comment' ]]; then ${commentBody}; fi\nexit 1\n`,
        );
        chmodSync(join(bin, 'gh'), 0o755);
        const log = execFileSync(
          'bash',
          ['-c', `set -euo pipefail\n${digestBlock.replace(/\n {10}/g, '\n')}`],
          {
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              WORKDIR: dir,
              OUTCOME: outcome,
              NEXT_ROUND: String(nextRound),
              MAX_ROUNDS: maxRounds,
              TAKEOVER_MAX_ROUNDS: '100',
              WINDOW: window,
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              REPO: 'o/r',
              PR: '1',
              TAKEOVER_LABEL: 'autofix/takeover',
              TAKEOVER_COMMAND: '@qwen-code /takeover',
              ROUND_START: roundStart,
            },
            encoding: 'utf8',
          },
        );
        const digestPath = join(dir, 'digest.md');
        return {
          log,
          body: existsSync(digestPath) ? readFileSync(digestPath, 'utf8') : '',
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // Mixed healthy history: counts land in the right buckets, an
    // old-window push and a HUMAN quoting a marker verbatim are excluded,
    // every rejection wording counts, base updates window by timestamp.
    const mixed = runDigest([
      evalC(HEADS.push, K, '2026-07-02T00:00:00Z'),
      evalC(HEADS.push, K, '2026-07-03T00:00:00Z'),
      evalC(HEADS.push, K, '2026-07-04T00:00:00Z'),
      evalC(HEADS.push, K, '2026-07-05T00:00:00Z'),
      evalC(HEADS.push, K, '2026-07-06T00:00:00Z'),
      evalC(HEADS.noop, K, '2026-07-07T00:00:00Z'),
      evalC(HEADS.timeout, K, '2026-07-08T00:00:00Z'),
      evalC(HEADS.rejectedOld, K, '2026-07-09T00:00:00Z'),
      evalC(HEADS.rejectedNew, K, '2026-07-10T00:00:00Z'),
      evalC(HEADS.handoff, K, '2026-07-11T12:00:00Z'),
      evalC(HEADS.dirtyHandoff, K, '2026-07-11T13:00:00Z'),
      evalC(HEADS.committedHandoff, K, '2026-07-11T14:00:00Z'),
      evalC(HEADS.push, '2026-05-01T00:00:00Z', '2026-06-01T00:00:00Z'),
      evalC(HEADS.push, K, '2026-07-11T00:00:00Z', 'some-human'),
      baseC('2026-07-12T00:00:00Z'),
      baseC('2026-05-02T00:00:00Z'),
    ]);
    expect(mixed.body).toContain(
      '6 pushed fix(es), 1 no-change review(s), 1 timeout(s), 4 rejected attempt(s), 1 deliberate stop(s) under instruction (deferred to a human), 0 other round(s)',
    );
    expect(mixed.body).toContain('1 base update(s)');
    expect(mixed.body).toContain('round 10/100, in the current window');
    expect(mixed.body).toContain(
      '<!-- autofix-milestone round=10 win=2026-07-01T00:00:00Z -->',
    );
    expect(mixed.log).toContain('milestone digest posted');

    // Failure-heavy window: crashes and gate errors land in the residual
    // bucket and make it the LOUDEST line, not four zeros quieter than a
    // healthy window.
    const grim = runDigest([
      evalC(HEADS.push, K, '2026-07-02T00:00:00Z'),
      evalC(HEADS.crash, K, '2026-07-03T00:00:00Z'),
      evalC(HEADS.crash, K, '2026-07-04T00:00:00Z'),
      evalC(HEADS.crash, K, '2026-07-05T00:00:00Z'),
      evalC(HEADS.crash, K, '2026-07-06T00:00:00Z'),
      evalC(HEADS.gate, K, '2026-07-07T00:00:00Z'),
      evalC(HEADS.gate, K, '2026-07-08T00:00:00Z'),
      evalC(HEADS.gate, K, '2026-07-09T00:00:00Z'),
      evalC(HEADS.gate, K, '2026-07-10T00:00:00Z'),
    ]);
    expect(grim.body).toContain(
      '2 pushed fix(es), 0 no-change review(s), 0 timeout(s), 0 rejected attempt(s), 0 deliberate stop(s) under instruction (deferred to a human), 8 other round(s)',
    );

    // Crossing trigger: a digest at round 10 suppresses round 12 but not
    // round 20; a failure at the exact multiple no longer loses the digest.
    const suppressed = runDigest(
      [
        evalC(HEADS.push, K, '2026-07-02T00:00:00Z'),
        msC(10, K, '2026-07-03T00:00:00Z'),
      ],
      { nextRound: 12 },
    );
    expect(suppressed.body).toBe('');
    const dueAgain = runDigest(
      [
        evalC(HEADS.push, K, '2026-07-02T00:00:00Z'),
        msC(10, K, '2026-07-03T00:00:00Z'),
      ],
      { nextRound: 20 },
    );
    expect(dueAgain.body).toContain('round 20/100');
    // An old-window milestone marker does not suppress a fresh window.
    const freshWindow = runDigest(
      [
        evalC(HEADS.push, K, '2026-07-02T00:00:00Z'),
        msC(11, '2026-05-01T00:00:00Z', '2026-07-03T00:00:00Z'),
      ],
      { nextRound: 11 },
    );
    expect(freshWindow.body).toContain('round 11/100');
    // Seeded windows count rounds IN THE WINDOW: the window opens at the
    // seed, so "10+ accumulated" is measured from the seed — a takeover
    // 'from 60' must not digest on its first managed rounds just because
    // the absolute counter already reads 61+…
    expect(
      runDigest([evalC(HEADS.noop, K, '2026-07-02T00:00:00Z')], {
        nextRound: 61,
        roundStart: '60',
      }).body,
    ).toBe('');
    expect(
      runDigest([evalC(HEADS.noop, K, '2026-07-02T00:00:00Z')], {
        nextRound: 10,
        roundStart: '8',
      }).body,
    ).toBe('');
    // …and once 10 managed rounds HAVE accumulated past the seed, it posts.
    expect(
      runDigest([evalC(HEADS.push, K, '2026-07-02T00:00:00Z')], {
        nextRound: 70,
        roundStart: '60',
      }).body,
    ).toContain('round 70/100');

    // WINDOW=none says what it counts instead of claiming a window.
    const noWindow = runDigest(
      [evalC(HEADS.push, null, '2026-07-02T00:00:00Z')],
      { window: 'none' },
    );
    expect(noWindow.body).toContain('since the PR opened');

    // Non-pushing outcomes and non-takeover caps never digest.
    expect(
      runDigest([evalC(HEADS.push, K, '2026-07-02T00:00:00Z')], {
        outcome: 'noop',
      }).body,
    ).toBe('');
    expect(
      runDigest([evalC(HEADS.push, K, '2026-07-02T00:00:00Z')], {
        maxRounds: '10',
      }).body,
    ).toBe('');
    // A census that parses zero window markers at round 10+ posts NOTHING
    // rather than a fabricated all-zero digest.
    const empty = runDigest([]);
    expect(empty.body).toBe('');
    expect(empty.log).toContain('skipping the digest');

    // Best-effort is behavioral, not just string-pinned: when `gh pr
    // comment` fails, the block must still return normally (no throw under
    // the step's `set -e` lineage) and only warn — a good push must never
    // go red over a failed digest.
    const commentFailed = runDigest(
      [evalC(HEADS.push, K, '2026-07-02T00:00:00Z')],
      { commentExit: 1 },
    );
    expect(commentFailed.body).toBe('');
    expect(commentFailed.log).toContain(
      '::warning::milestone digest failed to post on PR #1',
    );

    // Best-effort stays pinned: the success log is chained to the post
    // (no unconditional "posted" after a failed comment), the failure
    // path only warns.
    expect(pushAndReportStep).toMatch(
      /then\n\s+echo "📊 milestone digest posted/,
    );
    expect(pushAndReportStep).toContain('milestone digest failed to post');
  });

  it('salvages a race-lost push by merging the moved head instead of discarding the run', () => {
    // A one-shot push dies `fetch first` whenever anything pushes to the PR
    // head during the agent's ~120-minute window (observed twice in one day,
    // #7983/#7985 — a full verified agent run thrown away each time). The
    // per-PR head-write concurrency group cannot prevent this: it only
    // serialises THIS repo's workflows, not the PR author or the fork side.
    // On rejection the report step fetches the moved head, MERGES it into
    // the local line, and retries a bounded number of times; the merge
    // result descends from the remote head so the retry is a fast-forward.
    expect(pushAndReportStep).toContain('for push_attempt in 1 2 3; do');
    // A successful push breaks out of the loop immediately — without this
    // pin, deleting the break survives: the loop range and give-up message
    // are still asserted as strings, but a successful push then re-runs
    // git push twice more and the salvage legs execute against a branch
    // that was already pushed.
    expect(pushAndReportStep).toMatch(
      /if git_auth push --no-verify "\$\{PUSH_URL\}" "\$\{PUSH_SHA\}:refs\/heads\/\$\{BRANCH\}"; then\n\s+break/,
    );
    // BOTH push-URL constructions stay pinned — the fork one is pinned by
    // the fork-plumbing test, and the same-repo one lost its old
    // `origin "${BRANCH}"` pin in this rework: a mutation swapping ${REPO}
    // for ${HEAD_REPO} (empty in the same-repo case → a malformed
    // `github.com/.git` remote) must not survive.
    expect(pushAndReportStep).toContain(
      'PUSH_URL="https://github.com/${REPO}.git"',
    );
    expect(pushAndReportStep).toContain(
      'git_auth fetch "${PUSH_URL}" "refs/heads/${BRANCH}"',
    );
    // Every failure path in the salvage loop is ::error::-annotated — a
    // deleted fork branch (or transient network error) must not kill the
    // step with an unannotated exit 128 under bash -e. The structural pin
    // connects the message to its exit 1: deleting that exit 1 proceeds to
    // `git merge FETCH_HEAD` against a stale FETCH_HEAD.
    expect(pushAndReportStep).toMatch(
      /echo "::error::could not fetch the moved head \(attempt \$\{push_attempt\}\)[^\n]*"\n\s+exit 1/,
    );
    // The disclosure flag keys on HEAD actually advancing: a transient
    // push failure on an unmoved branch no-ops the merge ("Already up to
    // date") and must NOT tell the reviewer to re-check commits that
    // never existed.
    expect(pushAndReportStep).toMatch(
      /PRE_MERGE_HEAD="\$\(git rev-parse HEAD\)"\n[\s\S]{0,600}if ! git -c commit\.gpgsign=false \\\n\s+-c user\.name=/,
    );
    expect(pushAndReportStep).toMatch(
      /PUSH_SHA="\$\(git rev-parse HEAD\)"\n\s+if \[\[ "\$\{PUSH_SHA\}" != "\$\{PRE_MERGE_HEAD\}" \]\]; then\n\s+PUSH_RACE_MERGED='true'/,
    );
    // Merge, never rebase: the agent's own conflict-resolution rounds create
    // merge commits, and a rebase would flatten them and can silently
    // re-introduce the conflicts they resolved.
    expect(pushAndReportStep).toContain('merge --no-edit FETCH_HEAD');
    expect(pushAndReportStep).not.toContain('git rebase');
    // The merge commit needs an explicit identity on a bare runner.
    expect(pushAndReportStep).toContain('-c user.name="${AUTOFIX_BOT}"');
    expect(pushAndReportStep).toContain(
      '-c user.email="${AUTOFIX_BOT}@users.noreply.github.com"',
    );
    // A genuine content conflict aborts cleanly and falls through to the
    // existing failure path — the salvage must never overwrite either side.
    expect(pushAndReportStep).toContain('git merge --abort || true');
    // Structural pin: deleting this exit 1 falls through to the report
    // section and posts a round-complete comment as if the push succeeded.
    expect(pushAndReportStep).toMatch(
      /echo "::error::the commits pushed during the run conflict with this fix[^\n]*"\n\s+exit 1/,
    );
    // The salvage is disclosed in the round report: the round's verification
    // ran before the merge, so mid-run commits deserve a re-check. The
    // structure pin keeps the warning conditional — making it unconditional
    // (printed every round) passes presence-only checks but is the exact
    // false-disclosure this head's own fix commit closes from the other side.
    expect(pushAndReportStep).toMatch(
      /if \[\[ "\$\{PUSH_RACE_MERGED\}" == .true. \]\]; then\n\s+echo\n\s+echo "⚠️ The branch received new commits/,
    );
    expect(pushAndReportStep).toMatch(
      /PUSH_RACE_MERGED='false'\n\s+for push_attempt in 1 2 3; do/,
    );
    expect(pushAndReportStep).toContain('verification predates that merge');
    // The STALE_BASE_RETRY handoff embeds a rejection written BEFORE the
    // auto-update; the note un-poisons its framing for the retry agent.
    expect(reviewAddressReportStep).toContain(
      'the base has since been auto-updated',
    );
    // Bounded: the loop gives up after the last attempt instead of spinning.
    // The structural pin connects the guard value to the error exit — a
    // mutation of == 3 to == 4 survives presence-only checks: the loop
    // range string is unchanged and the error message still exists as dead
    // code, but execution falls through to the report section after 3
    // failed attempts and posts a round-complete comment as if the push
    // succeeded. Deleting exit 1 alone also survives without this pin:
    // the guard fires and prints the error but execution continues past
    // fi, the for-loop exhausts, and the report section runs.
    expect(pushAndReportStep).toMatch(
      /if \[\[ "\$\{push_attempt\}" == 3 \]\]; then\n\s+echo "::error::push rejected \$\{push_attempt\} times; giving up"\n\s+exit 1/,
    );
  });

  it('pushes autofix branches without rewriting remote history', () => {
    expect(workflow).not.toMatch(/\bgit push\b[^\n]*--force(?:-with-lease)?/);
    // No bare -f / +refspec force forms either. (--no-verify is NOT a force
    // flag: it severs PR-controlled pre-push hooks from the PAT-bearing
    // step, paired with hooksPath=/dev/null right above each push.)
    // Any short-option CLUSTER containing f (-f, -uf, -qf …) counts as a
    // force flag; long options (--no-verify) start with -- and are exempt.
    expect(workflow).not.toMatch(/\bgit push\b[^\n]* -[a-zA-Z]*f\b/);
    expect(workflow).not.toMatch(/\bgit push\b[^\n]* \+\S/);
    // Same anchor as the dry-run: the publish push must carry the
    // host-scoped `git -c credential…` prefix, not a bare `git push`.
    expect(publishPrStep).toMatch(
      /git -c http\.sslVerify=true -c credential\.helper= -c credential\."https:\/\/github\.com"\.helper=[^\n]*\n\s+push --no-verify "https:\/\/github\.com\/\$\{REPO\}\.git"/,
    );
    // Neither PAT push may expose the token — not persisted to .git/config
    // (a `git remote set-url`) and not in the process argv (a token-bearing
    // URL on the command line, world-readable via /proc on this shared
    // host). Both authenticate via a transient credential helper instead, so
    // the push/fetch URLs are tokenless.
    expect(publishPrStep).not.toContain('git remote set-url');
    expect(pushAndReportStep).not.toContain('git remote set-url');
    expect(publishPrStep).not.toContain('x-access-token:${GITHUB_TOKEN}@');
    expect(pushAndReportStep).not.toContain('x-access-token:${GITHUB_TOKEN}@');
    expect(publishPrStep).toContain('credential."https://github.com".helper');
    expect(pushAndReportStep).toContain(
      'credential."https://github.com".helper',
    );
    // `git -c` never writes the helper into the reused workspace's
    // .git/config, so no error path can strand a credential there for the
    // next job that lands on this host to read.
    expect(publishPrStep).not.toContain('git config --local credential.helper');
    expect(pushAndReportStep).not.toContain(
      'git config --local credential.helper',
    );
    expect(pushAndReportStep).toContain(
      'git_auth push --no-verify "${PUSH_URL}" "${PUSH_SHA}:refs/heads/${BRANCH}"',
    );
    // Five sites now: both PAT pushes, the PAT-bearing prepare checkout,
    // AND both no-secret verification checkouts (convention: every host
    // checkout of an agent-writable branch severs hooks).
    expect(
      `${workflowWithScripts}\n${reviewVerificationRunner}`.split(
        'git config core.hooksPath /dev/null',
      ).length - 1,
    ).toBe(5);
    expect(reviewVerificationRunner).toMatch(
      /git config core\.hooksPath \/dev\/null\ngit checkout "\$\{BRANCH\}"/,
    );
    // …both pushes AND the prepare checkout (post-checkout hooks fire with
    // the PAT in env there); the agent step — no PAT, sandboxed tools —
    // re-points .husky itself so its commits still get checked.
    // Hooks are severed BEFORE either checkout form (origin branch or the
    // fork-remote FETCH_HEAD path used by maintainer-fork takeover). The
    // fork arm carries the fetch-failure discard before its checkout and
    // the origin form sits in the else-branch after the push preflight,
    // hence the wider windows — the assertions are about order, and one
    // hooksPath site genuinely covers both arms of the if.
    expect(workflow).toMatch(
      /git config core\.hooksPath \/dev\/null\n[\s\S]{0,1400}git checkout -B "\$\{BRANCH\}" FETCH_HEAD/,
    );
    expect(workflow).toMatch(
      /git config core\.hooksPath \/dev\/null\n[\s\S]{0,3000}git checkout -B "\$\{BRANCH\}" "origin\/\$\{BRANCH\}"/,
    );
    // The agent step re-points hooks to .husky BEFORE invoking the runner.
    // Assert the ordering directly (not a fixed-width window) so adding a
    // comment between the two lines can't fail the test spuriously.
    const huskyAt = triageAndAddressStep.indexOf(
      'git config core.hooksPath .husky',
    );
    const stagedNodeAt = triageAndAddressStep.indexOf(
      'node "${RUNNER_TEMP}/autofix-skill/scripts/run-agent.mjs"',
    );
    expect(huskyAt).toBeGreaterThanOrEqual(0);
    expect(stagedNodeAt).toBeGreaterThan(huskyAt);
  });

  it('keeps sandbox image fallback covered by a reusable script', () => {
    expect(sandboxImageResolverScript).toContain(
      'https://ghcr.io/token?service=ghcr.io&scope=repository:${GHCR_REPOSITORY}:pull',
    );
    expect(sandboxImageResolverScript).toContain(
      'https://ghcr.io/v2/${GHCR_REPOSITORY}/tags/list?n=1000',
    );
    expect(sandboxImageResolverScript).toContain(
      'signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)',
    );
    expect(sandboxImageResolverScript).toContain(
      'GHCR returned at least 1000 tags',
    );
    expect(sandboxImageResolverScript).toContain('latestSemverTag(tags)');
    // The pull and the inspect share ONE spawn guard (#9527 review): these
    // pin the shared helper's wiring — endpoint pin, timeout, start-failure
    // and exit reporting — plus the pull's label, not per-callsite copies.
    expect(sandboxImageResolverScript).toContain(
      "spawnDockerCapture(command, ['pull', image]",
    );
    expect(sandboxImageResolverScript).toContain('env: sandboxSpawnEnv(),');
    expect(sandboxImageResolverScript).toContain('pulling ${image}');
    expect(sandboxImageResolverScript).toContain(
      '::error::Timed out ${label} after ${timeoutMs / 1000}s.',
    );
    expect(sandboxImageResolverScript).toContain(
      "::error::Failed to start '${command} ${args.join(' ')}': ${error.message}",
    );
    expect(sandboxImageResolverScript).toContain(
      "::error::'${command} ${args.join(' ')}' exited with code ${code}.",
    );
    expect(sandboxImageResolverScript).toContain(
      '::warning::Falling back from ${requestedImage} to latest GHCR semver ${fallbackImage}',
    );
    expect(ciWorkflow).toContain(
      '.github/scripts/resolve-sandbox-image.test.mjs',
    );
    expect(workflow).not.toContain('.github/scripts/openai-proxy.mjs');
  });

  it('reports issue dry-runs and issue-phase failures to the step summary', () => {
    expect(issueAutofixReportStep.length).toBeGreaterThan(0);
    expect(issueAutofixReportStep).toContain('GITHUB_STEP_SUMMARY');
    expect(issueAutofixReportStep).toContain(
      "OUTCOME: '${{ steps.verify.outputs.outcome }}'",
    );
    expect(issueAutofixReportStep).toContain(
      'outcome=${OUTCOME:-unknown}${SUFFIX}',
    );
    expect(issueAutofixReportStep).not.toContain('outcome=${{ job.status }}');
    expect(issueAutofixReportStep).toContain(
      "needs.route.outputs.dry_run == 'true'",
    );
    expect(issueAutofixReportStep).toContain('failure()');
    expect(issueAutofixReportStep).toContain("echo '```'");
    for (const filename of [
      'decision.json',
      'pr-title.txt',
      'pr-body.md',
      'e2e-report.md',
      'failure.md',
      'failure.zh.md',
    ]) {
      expect(issueAutofixReportStep).toContain(filename);
    }
  });

  it('resolver maps each changed file to its longest-prefix workspace from the on-disk manifest', () => {
    // Reads the on-disk root package.json workspaces globs (NO npm install), so
    // it sees workspaces the branch ADDS — node_modules would only have the
    // base's. Set up a new top-level and a new nested workspace, a fixture
    // package.json inside a workspace's src tree (NOT a workspace), a
    // !-excluded workspace, and a non-workspace dir.
    const script = resolve('.github/scripts/resolve-owning-packages.sh');
    const dir = mkdtempSync(join(tmpdir(), 'ws-'));
    try {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'root',
          private: true,
          workspaces: [
            'packages/*',
            'packages/channels/*',
            '!packages/desktop',
          ],
        }),
      );
      for (const pkg of [
        'packages/cli',
        'packages/brandnew', // a new top-level workspace the branch adds
        'packages/channels/base',
        'packages/channels/newchannel', // a new nested workspace the branch adds
        'packages/desktop', // excluded by the ! glob
        'packages/cli/src/commands/examples/starter', // fixture, NOT a workspace
      ]) {
        mkdirSync(join(dir, pkg), { recursive: true });
        writeFileSync(join(dir, pkg, 'package.json'), '{}');
      }
      mkdirSync(join(dir, 'packages/sdk-python'), { recursive: true }); // no manifest
      const changed =
        [
          'packages/cli/src/commands/examples/starter/src/index.ts', // -> packages/cli
          'packages/brandnew/src/z.ts', // -> packages/brandnew (branch-added)
          'packages/channels/newchannel/src/y.ts', // -> newchannel (branch-added nested)
          'packages/desktop/src/d.ts', // excluded workspace -> dropped
          'packages/sdk-python/foo.py', // no manifest -> dropped
          'README.md', // outside packages/ -> dropped
        ].join('\n') + '\n';
      const out = execFileSync('bash', [script], {
        input: changed,
        cwd: dir,
        encoding: 'utf8',
      }).trim();
      expect(out.split('\n').sort()).toEqual([
        'packages/brandnew',
        'packages/channels/newchannel',
        'packages/cli',
      ]);
      expect(out).not.toContain('examples/starter'); // fixture never owns
      expect(out).not.toContain('sdk-python');
      expect(out).not.toContain('packages/desktop'); // ! negation honoured
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolver adds the CLI for serve source changes only when asked for tests', () => {
    const run = (files, ...args) =>
      execFileSync(
        'bash',
        [resolve('.github/scripts/resolve-owning-packages.sh'), ...args],
        { input: files.join('\n'), encoding: 'utf8' },
      )
        .trim()
        .split('\n');
    for (const changed of [
      'packages/serve/src/support/commands/channel/disconnect-channels.ts',
      'packages/serve/src/fast-path.ts',
    ]) {
      expect(run([changed], '--tests')).toEqual([
        'packages/cli',
        'packages/serve',
      ]);
      expect(run([changed])).toEqual(['packages/serve']);
    }
    expect(run(['packages/serve/package.json'], '--tests')).toEqual([
      'packages/serve',
    ]);
  });

  it('resolver fails loudly when the manifest declares no workspaces', () => {
    // An empty workspace set (unreadable/missing workspaces) must be a hard,
    // non-zero exit — not a silent empty output that reads as "no package
    // changes" and skips the gate. The call sites carry no `|| true`.
    const script = resolve('.github/scripts/resolve-owning-packages.sh');
    const dir = mkdtempSync(join(tmpdir(), 'nows-'));
    try {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'root' }),
      );
      let threw = false;
      let stderr = '';
      try {
        execFileSync('bash', [script], {
          input: 'packages/cli/src/x.ts\n',
          cwd: dir,
          encoding: 'utf8',
        });
      } catch (e) {
        threw = true;
        stderr = e.stderr?.toString() ?? '';
      }
      expect(threw).toBe(true);
      expect(stderr).toContain('no workspaces resolved from package.json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handoff frames a committed-but-unpushed change as NOT pushed, an abort as neutral', () => {
    // Keyed on COMMITTED, not OUTCOME. When the agent committed but nothing was
    // pushed, the address-summary.md can read like a success and cite the
    // now-discarded commit, so the handoff must say it was NOT pushed. An abort
    // / pre-gate failure made no commit (COMMITTED unset) and must stay neutral,
    // since there is no commit to call discarded.
    const body = reviewAddressReportStep.match(
      /if \[\[ -n "\$\{DETAIL_FILE\}" \]\]; then\n[\s\S]*?\n {14}fi/,
    )?.[0];
    expect(body).toBeTruthy();
    const run = (committed) => {
      const dir = mkdtempSync(join(tmpdir(), 'hoff-'));
      try {
        writeFileSync(join(dir, 'd.md'), 'Done. Single commit abc1234.\n');
        return execFileSync('bash', ['-c', body], {
          env: {
            ...process.env,
            DETAIL_FILE: join(dir, 'd.md'),
            COMMITTED: committed,
          },
          encoding: 'utf8',
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const committed = run('true');
    expect(committed).toContain('This change was NOT pushed');
    // Do not assert the gate ran — a pre-gate failure.md abort also lands here.
    expect(committed).not.toContain('did NOT pass the verification gate');
    expect(committed).not.toContain('What I found before stopping');
    // No commit (abort / pre-gate failure) keeps the neutral framing.
    expect(run('')).toContain('What I found before stopping');
    expect(run('')).not.toContain('This change was NOT pushed');
  });

  it('verify gate records committed=true only on a real diff (exit 1), not a git error (128)', () => {
    // The handoff's "was NOT pushed" wording keys on this output; it is recorded
    // at the top of the step, before any gate can exit. `git diff --quiet` exits
    // 1 for a real diff but 128 on a bad ref — only 1 is a commit, so a git
    // error must not be misreported as a discarded commit. Drive the extracted
    // snippet with a stubbed git whose exit is scripted.
    const snippet = reviewVerificationRunner.match(
      /committed_rc=0[\s\S]*?committed=true[^\n]*\n\s*fi/,
    )?.[0];
    expect(snippet).toBeTruthy();
    const run = (gitDiffExit) => {
      const dir = mkdtempSync(join(tmpdir(), 'committed-'));
      const out = join(dir, 'gh_output');
      const bin = join(dir, 'bin');
      writeFileSync(out, '');
      mkdirSync(bin);
      // Stub git: `diff --quiet` exits 0 (no commit) or 1 (branch changed).
      writeFileSync(
        join(bin, 'git'),
        `#!/usr/bin/env bash\nexit ${gitDiffExit}\n`,
      );
      chmodSync(join(bin, 'git'), 0o755);
      try {
        execFileSync('bash', ['-c', `export BRANCH=feat\n${snippet}`], {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            GITHUB_OUTPUT: out,
          },
          encoding: 'utf8',
        });
      } catch {
        // The snippet's own `if` swallows git's exit; no throw expected.
      }
      const result = readFileSync(out, 'utf8');
      rmSync(dir, { recursive: true, force: true });
      return result;
    };
    // git diff --quiet exits 1 => branch has a commit => committed=true.
    expect(run(1)).toContain('committed=true');
    // exits 0 => no new commit => nothing recorded.
    expect(run(0)).not.toContain('committed=true');
    // exits 128 => bad ref / git error => NOT treated as a commit.
    expect(run(128)).not.toContain('committed=true');
    // Neither gate carries an EXIT trap: the wording keys on committed, so an
    // outcome=failed-forcing trap (which would also fire on pre-commit
    // failures) must not creep back into either verify step.
    for (const gate of verificationGateBodies) {
      expect(gate).not.toMatch(/\btrap\b/);
    }
  });

  it('writes agent output to a log and marks loop guard failures for handoff', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        `process.stdout.write(${JSON.stringify(
          qwenResultLine({
            errorMessage: 'turn_tool_call_cap: too many tool calls',
            isError: true,
          }),
        )});`,
        'process.exit(1);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'agent.log'), 'utf8')).toContain(
        'turn_tool_call_cap',
      );
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'Qwen hit the tool-call loop guard',
      );
      expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toContain(
        'human should take over',
      );
    });
  });

  it('handles agent log stream errors without crashing immediately', () => {
    expect(readFileSync(autofixRunnerScriptPath, 'utf8')).toContain(
      "log.on('error', () => {});",
    );
    expect(readFileSync(autofixRunnerScriptPath, 'utf8')).toContain(
      'if (log.destroyed)',
    );
  });

  it('detects the terminal loop result despite later log output', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        `process.stdout.write(${JSON.stringify(
          qwenResultLine({
            errorMessage: 'Loop detection halted the run',
            isError: true,
          }),
        )});`,
        // Trailing output must not replace the already parsed terminal result.
        "process.stdout.write('x'.repeat(21_000));",
        'process.exit(1);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'Qwen hit the tool-call loop guard',
      );
      expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toContain(
        'human should take over',
      );
    });
  });

  it('does not mark generic qwen subprocess failures for handoff', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        "process.stderr.write('temporary upstream error\\n');",
        'process.exit(1);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'agent.log'), 'utf8')).toContain(
        'temporary upstream error',
      );
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'Qwen failed during address-review',
      );
      expect(existsSync(join(dir, 'handoff.md'))).toBe(false);
    });
  });

  it('preserves agent-written failure details when the qwen subprocess fails', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'candidates.json'), '[]\n');
      writeFileSync(join(dir, 'decision.json'), '{"go":1234}\n');

      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/failure.md`, 'agent detail\\n');",
        'process.exit(1);',
      ]);

      expect(runDevelopIssue(dir, stub).status).not.toBe(0);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'agent detail',
      );
      expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toContain(
        'human should take over',
      );
    });
  });

  it('flags a model [API Error] so the workflow retries instead of stranding the PR', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      // qwen renders a model access/quota/5xx error inline on stdout, then
      // exits non-zero — it never evaluated the feedback.
      const stub = writeQwenStub(dir, [
        "process.stdout.write('[API Error: 403 Model access denied.]\\n');",
        'process.exit(1);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      // The dedicated marker the handoff step reads to route this to a retry
      // (sentinel ts, no watermark advance) rather than an evaluated handoff.
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(true);
      expect(readFileSync(join(dir, 'agent-api-error'), 'utf8')).toContain(
        '403 Model access denied',
      );
      // The human-visible failure names the model error, not a bare status.
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        '[API Error: 403 Model access denied.]',
      );
    });
  });

  it('flags a recoverable stream-json API error even when qwen exits zero', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        `process.stdout.write(${JSON.stringify(
          qwenResultLine({ result: '[API Error: 429 quota exceeded]' }),
        )});`,
        'process.exit(0);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        '[API Error: 429 quota exceeded]',
      );
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'recoverable API error without an agent verdict',
      );
      expect(readFileSync(join(dir, 'agent-api-error'), 'utf8')).toContain(
        '429 quota exceeded',
      );
      expect(
        readFileSync(join(dir, 'agent-api-error-kind'), 'utf8').trim(),
      ).toBe('transient');
    });
  });

  it('classifies split and unterminated stream-json result lines', () => {
    for (const [name, writes] of [
      [
        'split',
        [
          "const line = qwenResultLine({ result: '[API Error: 429 quota exceeded]' });",
          'process.stdout.write(line.slice(0, 20));',
          'process.stdout.write(line.slice(20));',
        ],
      ],
      [
        'unterminated',
        [
          "process.stdout.write(qwenResultLine({ result: '[API Error: 429 quota exceeded]' }).trimEnd());",
        ],
      ],
    ]) {
      withRunnerDir((dir) => {
        writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
        const stub = writeWorkdirStub(dir, [
          "const qwenResultLine = (value) => `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, ...value })}\\n`;",
          ...writes,
          'process.exit(0);',
        ]);

        const result = runAddressReview(dir, stub);

        expect(result.status, name).not.toBe(0);
        expect(existsSync(join(dir, 'agent-api-error')), name).toBe(true);
      });
    }
  });

  it('ignores API-error markers from streamed tool results', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const toolResult = `${JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              content: '[API Error: 429 quota exceeded]',
            },
          ],
        },
      })}\n`;
      const stub = writeQwenStub(dir, [
        `process.stdout.write(${JSON.stringify(toolResult)});`,
        'process.exit(0);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'finished without required output file(s)',
      );
    });
  });

  it('drops oversized stdout lines from API-error diagnostics', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const oversizedToolResult = `${JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              content:
                'x'.repeat(1_045_000) +
                '[API Error: 429 quota exceeded]' +
                'x'.repeat(55_000),
            },
          ],
        },
      })}\n`;
      const stub = writeQwenStub(dir, [
        `process.stdout.write(${JSON.stringify(oversizedToolResult)}, () => process.exit(1));`,
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'status 1',
      );
      expect(result.stdout).toContain(
        'dropped oversized stream-json line; full bytes in agent.log',
      );
    });
  });

  it('resumes parsing after a terminated oversized stdout line', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const loopResult = qwenResultLine({
        errorMessage: 'Loop detection halted the run',
        isError: true,
      });
      const stub = writeQwenStub(dir, [
        `process.stdout.write('x'.repeat(1_100_000) + '\\n' + ${JSON.stringify(
          loopResult,
        )});`,
        'process.exitCode = 1;',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toContain(
        'human should take over',
      );
      expect(
        result.stdout.match(/dropped oversized stream-json line/g),
      ).toHaveLength(1);
    });
  });

  it('ignores loop-guard markers from streamed tool results', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const toolResult = `${JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              content: 'turn_tool_call_cap Loop detection halted the run',
            },
          ],
        },
      })}\n`;
      const stub = writeQwenStub(dir, [
        `process.stdout.write(${JSON.stringify(toolResult)});`,
        `process.stdout.write(${JSON.stringify(
          qwenResultLine({
            errorMessage: '[API Error: 429 quota exceeded]',
            isError: true,
          }),
        )});`,
        'process.exit(1);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      expect(existsSync(join(dir, 'handoff.md'))).toBe(false);
      expect(readFileSync(join(dir, 'agent-api-error'), 'utf8')).toContain(
        '429 quota exceeded',
      );
    });
  });

  it('keeps a recovered exit-zero run with a verdict out of the API-error retry path', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        `process.stdout.write(${JSON.stringify(
          qwenResultLine({ result: '[API Error: 429 quota exceeded]' }),
        )});`,
        "writeFileSync(`${workdir}/address-summary.md`, 'summary\\n');",
        'process.exit(0);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).toBe(0);
      expect(existsSync(join(dir, 'failure.md'))).toBe(false);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
    });
  });

  it('does not flag a non-API subprocess failure for retry', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        "process.stderr.write('some tool blew up\\n');",
        'process.exit(1);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
    });
  });

  it('records the resolved model and CLI version for the report footers', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      // The init event carries what the session ACTUALLY ran — the resolved
      // model and the CLI version — which the footers prefer over the
      // configured OPENAI_MODEL.
      const stub = writeWorkdirStub(dir, [
        `process.stdout.write(${JSON.stringify(
          qwenInitLine({ model: 'qwen3-coder-plus', version: '0.22.0' }),
        )});`,
        "writeFileSync(`${workdir}/address-summary.md`, 'summary\\n');",
        'process.exit(0);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).toBe(0);
      expect(readFileSync(join(dir, 'agent-model'), 'utf8')).toBe(
        'qwen3-coder-plus\n0.22.0\n',
      );
    });
  });

  it('flattens and caps a newline-bearing, oversized init model so the sentinel stays two lines', () => {
    // The writer's invariant — "newlines are flattened so the sentinel file
    // stays two lines" — is what keeps the read sites' sed -n '1p'/'2p' from
    // rendering a model fragment as the CLI version. TWO fixtures, because
    // one cannot pin both halves: a newline discriminates the flattening
    // only INSIDE the cap (past it, slice(0, 100) of the unflattened value
    // equals the flattened-and-capped one), and the cap discriminates only
    // when the value EXCEEDS it.
    const runInit = (dir, init) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        `process.stdout.write(${JSON.stringify(qwenInitLine(init))});`,
        "writeFileSync(`${workdir}/address-summary.md`, 'summary\\n');",
        'process.exit(0);',
      ]);
      expect(runAddressReview(dir, stub).status).toBe(0);
      return readFileSync(join(dir, 'agent-model'), 'utf8');
    };
    // Flattening: both newlines sit inside their caps (model index 10 < 100,
    // version index 6 < 40). Dropping either .split('\n')[0] writes a
    // THREE-line sentinel and goes red.
    withRunnerDir((dir) => {
      expect(
        runInit(dir, {
          model: 'first-line\nsecond-line',
          version: '0.22.0\nzap',
        }),
      ).toBe('first-line\n0.22.0\n');
    });
    // Caps: both values exceed theirs. Dropping either .slice() rides the
    // oversized value into the sentinel and goes red.
    withRunnerDir((dir) => {
      expect(
        runInit(dir, {
          model: `${'x'.repeat(250)}\nsecond-line`,
          version: 'v'.repeat(100),
        }),
      ).toBe(`${'x'.repeat(100)}\n${'v'.repeat(40)}\n`);
    });
  });

  it('refuses a planted FIFO or symlink at the sentinel path when writing agent-model', () => {
    // The sentinel write runs in finish() — AFTER every watchdog has been
    // disarmed — so a plain O_WRONLY open of a planted FIFO blocks forever
    // with nothing left to kill it, and a planted symlink is followed with
    // O_TRUNC: the target loses its content while the round still exits 0
    // and reports success (both arms measured in the round-4 review, with
    // the plants created from inside the real sandbox image as the same
    // uid). The writer opens O_NOFOLLOW|O_NONBLOCK, so the symlink becomes
    // ELOOP and the readerless FIFO ENXIO, both landing in the best-effort
    // catch: the run completes and the plants survive untouched.
    const stubLines = [
      `process.stdout.write(${JSON.stringify(
        qwenInitLine({ model: 'qwen3-coder-plus', version: '0.22.0' }),
      )});`,
      "writeFileSync(`${workdir}/address-summary.md`, 'summary\\n');",
      'process.exit(0);',
    ];
    // FIFO arm — soft-skipped where mkfifo is unavailable (Windows lane).
    withRunnerDir((dir) => {
      const fifo = join(dir, 'agent-model');
      const mkfifo = spawnSync('bash', ['-c', `mkfifo '${fifo}'`], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      if (mkfifo.status !== 0) return;
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      // Bounded spawn, NOT runAddressReview: a flags-removed runner blocks
      // inside open(2), which blocks the worker thread synchronously —
      // measured: vitest's 90 s testTimeout never fires on it and the whole
      // suite hangs instead of going red. The spawn timeout's SIGTERM
      // interrupts the blocked open, so dropping O_NONBLOCK goes red
      // deterministically at 45 s (status null); the intact arm still
      // asserts the runner's real exit code.
      const result = spawnSync(
        process.execPath,
        [
          autofixRunnerScriptPath,
          '--mode',
          'address-review',
          '--pr',
          '5678',
          '--issue',
          '1234',
          '--workdir',
          dir,
          '--qwen-bin',
          writeWorkdirStub(dir, stubLines),
        ],
        { encoding: 'utf8', timeout: 45_000 },
      );
      expect(result.status).toBe(0);
      expect(statSync(fifo).isFIFO()).toBe(true);
    });
    // Symlink arm — dropping O_NOFOLLOW truncates the canary and this
    // asserts red on its content.
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const canary = join(dir, 'canary.txt');
      writeFileSync(canary, 'CI_DEV_BOT_PAT=canary-value\n');
      symlinkSync(canary, join(dir, 'agent-model'));
      const result = runAddressReview(dir, writeWorkdirStub(dir, stubLines));
      expect(result.status).toBe(0);
      expect(readFileSync(canary, 'utf8')).toBe(
        'CI_DEV_BOT_PAT=canary-value\n',
      );
      expect(lstatSync(join(dir, 'agent-model')).isSymbolicLink()).toBe(true);
    });
  });

  it('keeps the writer caps equal to the reader caps so nothing publishes silently truncated', () => {
    // A writer cap ABOVE the reader's published bound writes a legitimate
    // value in full only to have the read site clip it — allowlist-clean
    // output, exit 0, and a public attribution comment that looks accurate
    // while naming a truncated model (measured in this PR's sandboxed
    // verification: a 154-char model published as 100). Equal caps make
    // written == published; the head -c windows must then still cover the
    // largest file the writer can emit, or the version read loses line 2 to
    // the byte window before sed ever sees it.
    const runner = readFileSync(autofixRunnerScriptPath, 'utf8');
    const writerModelCap = Number(
      runner.match(
        /initModel = event\.model\.split\('\\n'\)\[0\]\.slice\(0, (\d+)\)/,
      )?.[1],
    );
    const writerVersionCap = Number(
      runner.match(
        /event\.qwen_code_version\.split\('\\n'\)\[0\]\.slice\(0, (\d+)\)/,
      )?.[1],
    );
    const readerModelCap = Number(
      pushAndReportScript.match(
        /AGENT_MODEL="\$\(.*\| cut -c1-(\d+) \|\| true\)"/,
      )?.[1],
    );
    const readerVersionCap = Number(
      pushAndReportScript.match(
        /AGENT_CLI_VERSION="\$\(.*\| cut -c1-(\d+) \|\| true\)"/,
      )?.[1],
    );
    for (const cap of [
      writerModelCap,
      writerVersionCap,
      readerModelCap,
      readerVersionCap,
    ]) {
      // A regex that stopped matching yields NaN; fail on that explicitly
      // rather than comparing NaN to NaN.
      expect(Number.isInteger(cap)).toBe(true);
    }
    expect(writerModelCap).toBe(readerModelCap);
    expect(writerVersionCap).toBe(readerVersionCap);
    // The windows bound BYTES while the caps count UTF-16 CODE UNITS, and
    // writeFileSync encodes UTF-8: a BMP code unit occupies up to 3 bytes
    // (surrogate pairs fold to 2 bytes per unit), so the largest sentinel
    // the writer can emit is 3*(model+version)+2 bytes, not model+version+2
    // — a one-byte-per-char figure would be ~3x too loose and let a window
    // shrink below what line 1 actually needs. Bound each window against
    // the line IT reads: the model read needs line 1 plus its LF, the
    // version read needs the whole file for sed -n '2p' to see line 2.
    // windows comes back in script order (model read first); the literal
    // per-line pins in the footer test freeze that order.
    const windows = [
      ...pushAndReportScript.matchAll(
        /head -c (\d+) "\$\{WORKDIR\}\/agent-model"/g,
      ),
    ].map((m) => Number(m[1]));
    expect(windows).toHaveLength(2);
    const maxModelBytes = 3 * writerModelCap + 1;
    const maxSentinelBytes = maxModelBytes + 3 * writerVersionCap + 1;
    expect(windows[0]).toBeGreaterThanOrEqual(maxModelBytes);
    expect(windows[1]).toBeGreaterThanOrEqual(maxSentinelBytes);
  });

  it('records the model even when the run dies before a verdict', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        `process.stdout.write(${JSON.stringify(
          qwenInitLine({ model: 'qwen3-coder-plus', version: '0.22.0' }),
        )});`,
        "process.stderr.write('boom\\n');",
        'process.exit(1);',
      ]);

      const result = runAddressReview(dir, stub);

      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'Qwen failed during address-review',
      );
      // A crashed round is exactly when the diagnosis footer needs to name
      // the model that died.
      expect(readFileSync(join(dir, 'agent-model'), 'utf8')).toBe(
        'qwen3-coder-plus\n0.22.0\n',
      );
    });
  });

  it('writes no agent-model when the stream never reached an init event', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        "process.stderr.write('died at startup\\n');",
        'process.exit(1);',
      ]);

      expect(runAddressReview(dir, stub).status).not.toBe(0);
      // No file at all, rather than an empty one: the read sites' -s test
      // falls back to the configured MODEL.
      expect(existsSync(join(dir, 'agent-model'))).toBe(false);
    });
  });

  it('does not flag an API error that appears after a real verdict or a loop guard', () => {
    // Case C: the agent wrote its OWN failure.md (a real verdict) and an API
    // error also appears in the tail — that verdict must advance the watermark,
    // so NO retry marker.
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/failure.md`, 'my verdict\\n');",
        "process.stdout.write('[API Error: 429 quota exceeded]\\n');",
        'process.exit(1);',
      ]);
      expect(runAddressReview(dir, stub).status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
    });
    // Case B: a loop-guard trip is terminal even with an API error in the tail
    // (a loop run burns the full tool-call cap — retrying it 100× is the
    // opposite of what we want).
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        `process.stdout.write(${JSON.stringify(
          qwenResultLine({
            errorMessage: 'Loop detection halted the run',
            isError: true,
          }),
        )});`,
        "process.stdout.write('[API Error: 503 upstream overloaded]\\n');",
        'process.exit(1);',
      ]);
      expect(runAddressReview(dir, stub).status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
    });
    // Case D: a TIMEOUT is terminal even after an API error was streamed — the
    // !result.timedOut guard. Uses the spawnSync + QWEN_TIMEOUT_MS override
    // (a real 50-min timeout can't be waited on): qwen streams the error, then
    // hangs past the 100 ms budget and is killed.
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        "process.stdout.write('[API Error: 503 upstream overloaded]\\n');",
        'setTimeout(() => process.exit(0), 3000);',
      ]);
      const result = spawnSync(
        process.execPath,
        [
          autofixRunnerScriptPath,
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
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, QWEN_TIMEOUT_MS: '100' },
          timeout: 3000,
        },
      );
      expect(result.status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
    });
  });

  it('flags recoverable API renders without a leading status code, and skips non-recoverable ones', () => {
    // The canonical rate-limit / bad-key renders carry no leading digit — these
    // must still retry (the 401/429 the loop actually hits in production).
    for (const render of [
      '[API Error: Rate limit exceeded (Status: RESOURCE_EXHAUSTED)]',
      '[API Error: 401 Incorrect API key provided.]',
    ]) {
      withRunnerDir((dir) => {
        writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
        const stub = writeQwenStub(dir, [
          `process.stdout.write('${render}\\n');`,
          'process.exit(1);',
        ]);
        expect(runAddressReview(dir, stub).status).not.toBe(0);
        expect(existsSync(join(dir, 'agent-api-error'))).toBe(true);
      });
    }
    // A 400 malformed request fails identically forever — stays terminal.
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        "process.stdout.write('[API Error: 400 Bad request: malformed]\\n');",
        'process.exit(1);',
      ]);
      expect(runAddressReview(dir, stub).status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
    });
    // The Qwen OAuth quota error is emitted WITHOUT the [API Error: …] wrapper
    // (it returns early before formatting) — the standalone fallback must catch
    // it and wrap it, or OAuth quota exhaustion strands the PR.
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        "process.stderr.write('Qwen OAuth quota exceeded (limit: 100/min)\\n');",
        'process.exit(1);',
      ]);
      expect(runAddressReview(dir, stub).status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(true);
      expect(readFileSync(join(dir, 'agent-api-error'), 'utf8')).toContain(
        '[API Error: Qwen OAuth quota exceeded',
      );
    });
    // A terminal wrapped error must NOT be overridden by an earlier standalone
    // OAuth quota string in the same tail: the last-error-wins rule applies.
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        "process.stderr.write('Qwen OAuth quota exceeded (limit: 100/min)\\n');",
        "process.stdout.write('[API Error: 400 Bad request]\\n');",
        'process.exit(1);',
      ]);
      expect(runAddressReview(dir, stub).status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
    });
  });

  it('classifies permanent API failures terminal and records the cause class', () => {
    // A permanent 400 whose text happens to carry a 3-digit number in 500-599
    // (a token cap, an index, a request id) must NOT be retried: matching
    // \b5\d\d\b anywhere in the message retried these forever.
    for (const render of [
      '[API Error: 400 Invalid value for max_tokens: must be <= 512]',
      '[API Error: 400 context length exceeded: 40000 > 32768]',
      // A 400 whose message says 'does not exist' in a NON-access context
      // (a tool name, a field name) must stay terminal — the AUTH_API_ERROR
      // keyword 'does not exist' must not promote it to a retried auth error.
      "[API Error: 400 Tool 'web_search' does not exist]",
      "[API Error: 400 Field 'temperature' does not exist in schema]",
      // A hostname that does not resolve is a misconfigured endpoint: it
      // repeats forever, so it stays terminal like a bad model name.
      '[API Error: getaddrinfo ENOTFOUND bad.host]',
    ]) {
      withRunnerDir((dir) => {
        writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
        const stub = writeQwenStub(dir, [
          `process.stdout.write(${JSON.stringify(render + '\n')});`,
          'process.exit(1);',
        ]);
        expect(runAddressReview(dir, stub).status).not.toBe(0);
        expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
      });
    }
    // The cause class drives the retry budget: a transient error keeps the full
    // round budget; an auth/access error (including the OpenAI-compatible
    // "does not exist / no access" render of what a 403 reports) is capped.
    for (const [render, kind] of [
      ['[API Error: 429 Too Many Requests]', 'transient'],
      ['[API Error: 503 upstream unavailable]', 'transient'],
      // Transport failures never got far enough to have a status code. #7365
      // stranded at round 2/100 on exactly this render.
      ['[API Error: terminated (cause: read ECONNRESET)]', 'transient'],
      ['[API Error: fetch failed]', 'transient'],
      ['[API Error: socket hang up]', 'transient'],
      ['[API Error: 速率限制，请稍后重试]', 'transient'],
      ['[API Error: 配额不足]', 'transient'],
      ['[API Error: 服务不可用]', 'transient'],
      ['[API Error: 403 Model access denied.]', 'auth'],
      [
        '[API Error: 404 The model does not exist or you do not have access to it]',
        'auth',
      ],
    ]) {
      withRunnerDir((dir) => {
        writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
        const stub = writeQwenStub(dir, [
          `process.stdout.write(${JSON.stringify(render + '\n')});`,
          'process.exit(1);',
        ]);
        expect(runAddressReview(dir, stub).status).not.toBe(0);
        expect(existsSync(join(dir, 'agent-api-error'))).toBe(true);
        expect(
          readFileSync(join(dir, 'agent-api-error-kind'), 'utf8').trim(),
        ).toBe(kind);
      });
    }
  });

  it('classifies only the last API error — a terminal error after a transient one stays terminal', () => {
    // If the output tail contains a transient error (429) followed by a
    // permanent one (400), the last error represents the terminal state of
    // the run. Retrying on the earlier transient error would hit the same
    // permanent error every time.
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        "process.stdout.write('[API Error: 429 Too Many Requests]\\n');",
        "process.stdout.write('[API Error: 400 Bad request: malformed]\\n');",
        'process.exit(1);',
      ]);
      expect(runAddressReview(dir, stub).status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
    });
    // The reverse order (permanent then transient) retries on the transient —
    // the last error is the one that killed the run.
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        "process.stdout.write('[API Error: 400 Bad request: malformed]\\n');",
        "process.stdout.write('[API Error: 429 Too Many Requests]\\n');",
        'process.exit(1);',
      ]);
      expect(runAddressReview(dir, stub).status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(true);
      expect(
        readFileSync(join(dir, 'agent-api-error-kind'), 'utf8').trim(),
      ).toBe('transient');
    });
  });

  it('keeps the API-error headline valid UTF-8 when the byte cap splits a CJK render', () => {
    // `cut -c` counts bytes under GNU coreutils and the classifier deliberately
    // matches Chinese renders, so the 200-byte cap can split a multi-byte
    // character and emit invalid UTF-8 into the PR comment headline.
    const line = workflow
      .split('\n')
      .find((l) => l.includes('API_ERROR_DETAIL="$(head'));
    expect(line).toBeTruthy();
    // The guard must stay in the pipeline, and keep its `|| true`: iconv -c
    // exits 1 when it discards a byte, which would abort the step under the
    // step's `set -eo pipefail` before the marker and the gh pr comment.
    expect(line).toContain('iconv -f utf-8 -t utf-8 -c');
    expect(line).toContain('|| true');
    const dir = mkdtempSync(join(tmpdir(), 'apierr-'));
    try {
      const render = `[API Error: 服务繁忙，${'负载过高，'.repeat(30)}]`;
      expect(Buffer.byteLength(render, 'utf8')).toBeGreaterThan(200);
      writeFileSync(join(dir, 'agent-api-error'), `${render}\n`);
      const out = execFileSync(
        'bash',
        [
          '-c',
          `set -eo pipefail\nWORKDIR=${JSON.stringify(dir)}\n${line.trim()}\nprintf '%s' "$API_ERROR_DETAIL"`,
        ],
        { encoding: 'buffer' },
      );
      // A strict decode throws on a dangling multi-byte sequence.
      expect(() =>
        new TextDecoder('utf-8', { fatal: true }).decode(out),
      ).not.toThrow();
      expect(out.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('agrees on the agent-api-error marker name end to end (writer↔reader contract)', () => {
    // Extract the workflow READER *including* the ${WORKDIR}/agent-api-error
    // read (not just the MARK_TS block the other test drives via env), so a
    // rename on either side of the writer↔reader boundary breaks this test.
    const readerBlock = reviewAddressReportStep.match(
      /(DETAIL_FILE=''[\s\S]*?\n {12}fi)\n {12}\{/,
    )?.[1];
    expect(readerBlock).toBeTruthy();
    const SENTINEL = '9999-12-31T23:59:59Z';
    const runReader = (dir) =>
      execFileSync('bash', ['-c', `${readerBlock}\nprintf '%s' "$MARK_TS"`], {
        env: {
          ...process.env,
          WORKDIR: dir,
          MAX_ROUNDS: '5',
          ROUND: '2',
          WATERMARK: '',
          NEWEST: '2026-07-16T00:00:00Z',
          // An agent that reached a verdict leaves the job green, so the
          // sibling gate-crash route is NOT armed here. Omitting this would
          // make every case in this test read as a crash and the marker-name
          // contract would pass for the wrong reason.
          JOB_STATUS: 'success',
        },
        encoding: 'utf8',
      }).trim();
    // WRITER: the real run-agent.mjs drops agent-api-error on a model error.
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeQwenStub(dir, [
        "process.stdout.write('[API Error: 429 quota exceeded]\\n');",
        'process.exit(1);',
      ]);
      expect(runAddressReview(dir, stub).status).not.toBe(0);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(true);
      // The reader, pointed at that SAME workdir, must read the marker and
      // route to a retry (sentinel). A filename divergence advances instead.
      expect(runReader(dir)).toBe(SENTINEL);
    });
    // No marker present → the reader advances the watermark (a real handoff).
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'failure.md'), 'verdict\n');
      expect(runReader(dir)).toBe('2026-07-16T00:00:00Z');
    });
  });

  it('bounds qwen subprocess runtime', () => {
    const runner = readFileSync(autofixRunnerScriptPath, 'utf8');

    expect(runner).toContain('90 * 60 * 1000');
    expect(runner).toContain('setTimeout(() =>');
    expect(runner).toContain("killQwen(child, 'SIGKILL')");
    expect(runner).toContain('}, QWEN_TIMEOUT_MS)');
  });

  it('keeps the assess-candidates budget pinned at 50 minutes', () => {
    // The runner default moved to 90m for `Develop fix`, and the issue
    // job has no step-level caps — this env pin is the ONLY guard keeping
    // assess from inheriting 90m: build (~6m) + assess (90m) + develop
    // (90m) would exceed the job's 180-minute cap and cancel the always()
    // reporters (claim withdrawal) — the silent round the pin's own
    // comment warns about.
    expect(assessCandidatesStep).toContain("QWEN_TIMEOUT_MS: '3000000'");
  });

  it('keeps the develop-issue leg on the runner default budget', () => {
    // `Develop fix` must inherit the runner's 90m default; an env pin here
    // would silently restore the 50m budget the default raise removed.
    expect(developFixStep).not.toContain('QWEN_TIMEOUT_MS');
  });

  it('kills qwen subprocess descendants on timeout', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      // The descendant and stub live far longer than the outer spawnSync
      // timeout, so a missed descendant kill still times out (and fails the
      // test), while the wide timeout absorbs contended-runner startup.
      const stub = writeQwenStub(dir, [
        "import { spawn } from 'node:child_process';",
        "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {",
        "  stdio: ['ignore', 'inherit', 'inherit'],",
        '});',
        'setTimeout(() => process.exit(0), 15000);',
      ]);

      const result = spawnSync(
        process.execPath,
        [
          autofixRunnerScriptPath,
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
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, QWEN_TIMEOUT_MS: '100' },
          timeout: 8000,
        },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'timeout (100ms)',
      );
      // A timeout drops the agent-timeout signal so the handoff routes it to a
      // RETRY (sentinel ts), not an evaluated advance that strands the feedback
      // the agent never finished addressing.
      expect(existsSync(join(dir, 'agent-timeout'))).toBe(true);
      expect(readFileSync(join(dir, 'agent-timeout'), 'utf8')).toContain(
        'timeout (100ms)',
      );
      // It is NOT an API error — the api-error signal must stay absent so the
      // model-key handoff is not shown for a budget timeout.
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
    });
  });

  it('reports external qwen subprocess signals without calling them timeouts', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');

      const stub = writeQwenStub(dir, [
        "process.kill(process.pid, 'SIGTERM');",
      ]);
      const result = runAddressReview(dir, stub);
      expect(result.status).not.toBe(0);
      const failure = readFileSync(join(dir, 'failure.md'), 'utf8');
      expect(failure).toContain('signal SIGTERM');
      expect(failure).not.toContain('timeout (');
    });
  });

  it('rejects invalid --conflict values', () => {
    expect(
      runAutofixRunner([
        '--mode',
        'address-review',
        '--pr',
        '5678',
        '--issue',
        '1234',
        '--conflict',
        'maybe',
        '--print-prompt',
      ]).stderr,
    ).toContain('--conflict must be true or false');
  });

  it('requires --pr for address-review mode', () => {
    expect(
      runAutofixRunner([
        '--mode',
        'address-review',
        '--issue',
        '1234',
        '--print-prompt',
      ]).stderr,
    ).toContain('--pr is required');
  });

  it('logs failure.md content when the agent writes it and exits 0', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/failure.md`, 'cannot proceed\\n');",
      ]);

      const result = runAddressReview(dir, stub);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('failure.md:');
      expect(result.stderr).toContain('cannot proceed');
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'cannot proceed',
      );
      expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toContain(
        'human should take over',
      );
    });
  });

  it('logs handoff.md content when the agent writes it and exits 0', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/handoff.md`, '::error::forged\\nneeds a maintainer decision\\n');",
      ]);

      const result = runAddressReview(dir, stub);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('handoff.md:');
      expect(result.stderr).toContain('needs a maintainer decision');
      // Agent-written content reaches the privileged job's step log: pin
      // the `::` workflow-command neutralization (removing it must fail).
      expect(result.stderr).toContain(';;error;;forged');
      expect(result.stderr).not.toContain('::error::forged');
      expect(existsSync(join(dir, 'failure.md'))).toBe(false);
    });
  });

  it('treats an empty handoff.md as no verdict, like the gate', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/handoff.md`, '');",
      ]);

      const result = runAddressReview(dir, stub);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        'finished without required output file(s)',
      );
    });
  });

  it('keeps an API-error tail from reclassifying a handoff verdict', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        `process.stdout.write(${JSON.stringify(
          qwenResultLine({ result: '[API Error: 429 quota exceeded]' }),
        )});`,
        "writeFileSync(`${workdir}/handoff.md`, 'needs a maintainer decision\\n');",
        'process.exit(0);',
      ]);

      const result = runAddressReview(dir, stub);
      expect(result.status).toBe(0);
      expect(existsSync(join(dir, 'failure.md'))).toBe(false);
      expect(existsSync(join(dir, 'agent-api-error'))).toBe(false);
    });
  });

  it('preserves an agent-written handoff when qwen dies after it', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/handoff.md`, 'needs a maintainer decision\\n');",
        'process.exit(1);',
      ]);

      // The handoff is a verdict: a crash after it must not shadow the
      // note with a synthesized failure.md (the gate reads failure.md
      // first and would report a failed fix), and the runner exits 0 so
      // the check color matches the handoff outcome the gate reports.
      const result = runAddressReview(dir, stub);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('preserving agent-written handoff.md');
      expect(existsSync(join(dir, 'failure.md'))).toBe(false);
      expect(existsSync(join(dir, 'agent-timeout'))).toBe(false);
      expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toContain(
        'needs a maintainer decision',
      );
    });
  });

  it('preserves an agent-written handoff when the budget kills qwen after it', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/handoff.md`, 'needs a maintainer decision\\n');",
        'setTimeout(() => {}, 30_000);',
      ]);

      // The timeout shape of the same window: the kill path must not
      // write failure.md or the retry sentinel — the sentinel ts would
      // re-hand the item the brake stopped on the next scan.
      const previousTimeout = process.env.QWEN_TIMEOUT_MS;
      const previousIdle = process.env.QWEN_IDLE_TIMEOUT_MS;
      process.env.QWEN_TIMEOUT_MS = '600';
      delete process.env.QWEN_IDLE_TIMEOUT_MS;
      try {
        const result = runAddressReview(dir, stub);
        expect(result.status).toBe(0);
        expect(existsSync(join(dir, 'failure.md'))).toBe(false);
        expect(existsSync(join(dir, 'agent-timeout'))).toBe(false);
        expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toContain(
          'needs a maintainer decision',
        );
      } finally {
        if (previousTimeout === undefined) delete process.env.QWEN_TIMEOUT_MS;
        else process.env.QWEN_TIMEOUT_MS = previousTimeout;
        if (previousIdle === undefined) delete process.env.QWEN_IDLE_TIMEOUT_MS;
        else process.env.QWEN_IDLE_TIMEOUT_MS = previousIdle;
      }
    });
  });

  it('preserves an agent-written handoff across the loop guard', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        `process.stdout.write(${JSON.stringify(
          qwenResultLine({
            errorMessage: 'turn_tool_call_cap: too many tool calls',
            isError: true,
          }),
        )});`,
        "writeFileSync(`${workdir}/handoff.md`, 'needs a maintainer decision\\n');",
        'process.exit(1);',
      ]);

      // The loop guard is a real defect, but a handoff written before it
      // fired is still the round's verdict — it must not be reclassified
      // as a failed fix or overwritten with the generic note.
      const result = runAddressReview(dir, stub);
      expect(result.status).toBe(0);
      expect(existsSync(join(dir, 'failure.md'))).toBe(false);
      expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toContain(
        'needs a maintainer decision',
      );
    });
  });

  it('never overwrites an agent-written handoff with a synthesized note', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/failure.md`, 'agent failure detail\\n');",
        "writeFileSync(`${workdir}/handoff.md`, 'agent handoff note\\n');",
        'process.exit(1);',
      ]);

      // failure.md keeps the failed classification, but the agent's
      // handoff note must survive verbatim — a verdict is never
      // overwritten by a synthesized one.
      const result = runAddressReview(dir, stub);
      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'agent failure detail',
      );
      expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toBe(
        'agent handoff note\n',
      );
    });
  });

  it('rejects mutually exclusive address-review output files', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'feedback.md'), 'feedback\n');
      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/address-summary.md`, 'fixed\\n');",
        "writeFileSync(`${workdir}/no-action.md`, 'skipped\\n');",
      ]);

      const result = runAddressReview(dir, stub);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('mutually exclusive output files');
      expect(result.stderr).toContain('address-summary.md');
      expect(result.stderr).toContain('no-action.md');
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'mutually exclusive output files',
      );
    });
  });

  it('treats empty output files as missing runner outputs', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'candidates.json'), '[]\n');
      writeFileSync(join(dir, 'decision.json'), '{"go":1234}\n');

      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/e2e-report.md`, 'ok\\n');",
        "writeFileSync(`${workdir}/pr-title.txt`, '');",
        "writeFileSync(`${workdir}/pr-body.md`, 'body\\n');",
      ]);

      const { stderr } = runDevelopIssue(dir, stub);
      expect(stderr).toContain('pr-title.txt');
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'pr-title.txt',
      );
    });
  });

  it('reports only missing output files in the error message', () => {
    withRunnerDir((dir) => {
      writeFileSync(join(dir, 'candidates.json'), '[]\n');
      writeFileSync(join(dir, 'decision.json'), '{"go":1234}\n');

      const { stderr } = runDevelopIssue(dir, writeQwenStub(dir));
      expect(stderr).toContain('e2e-report.md');
      expect(stderr).toContain('pr-title.txt');
      expect(stderr).toContain('pr-body.md');
    });
  }, 10000);

  it('does not reference stale comment-trigger routing in the skill', () => {
    const skill = readAutofixSkill();
    expect(skill).not.toContain('label/comment trigger');
    expect(skill).toContain('label event');
  });
});
