/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The A/B re-runs a failed check at the pre-round ref and reports
// pre-existing ONLY when the baseline fails with a MATCHING failure
// signature (tsc diagnostics normalized to file + code): a bare nonzero
// baseline can be a different defect or an infrastructure hiccup, and
// gitignored dist survives the detach — which is why only the builds
// (root `npm run build` and the pre-commit core rebuild, which remake
// dist from checked-out sources) are A/B-eligible; typecheck, lint, and
// package tests consume
// round-built dist and are exempt. These tests execute the REAL script in
// a real git repo, config-isolated (a global core.hooksPath or
// pre-commit hook must not reach the fixture), with a stubbed npm whose
// failures and diagnostics are keyed by commit SHA.
const GIT_ISOLATION = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
export const runGate = ({
  failAt = [],
  agentCommit = true,
  schemaFail = false,
  typecheckFail = false,
  addWorkspace = false,
  noisySuccess = false,
  touchCore = false,
  baselineCode = '',
  baselineMsg = '',
  headMsg = '',
  extraRoundDiag = false,
  extraBaselineDiag = false,
  restoreClash = false,
  hugeFail = false,
  noIdentity = false,
  baselineNoIdentity = false,
  trackedDirt = false,
  dirtyTree = '',
  commFail = false,
  // Growth-audit rounds: tag the gate with KISS_AUDIT and optionally seed
  // the audit's verdict file in the workdir.
  kissAudit = false,
  auditJson = null,
  // The agent's stop-artifact shapes around the no-commit exits: a
  // present no-action.md takes the unchanged-branch arm to noop;
  // dropping address-summary.md reaches the missing-summary exit.
  noAction = false,
  summaryPresent = true,
  // Forgery probe: the schema check attempts to plant an env line into
  // the runner file-command backing files the gate must lock.
  forgeEnvFile = false,
  // Stop markers the agent leaves in the workdir: a BLOCKED conflict
  // round exits via failure.md; handoff.md is the other stop shape.
  failureMd = null,
  handoffMd = null,
  // Forgery probe: the stubbed build attempts to append a forged
  // audit_verdict to the step output channel.
  forgeOutput = false,
  // Forgery probe: the schema check discovers the step-output file via
  // the inherited $RUNNER_TEMP and appends a forged audit_verdict AFTER
  // the gate's write (the strip removed the variable, not the file).
  discoverOutput = false,
  // Arbitrary extra workdir files — the handoff-classification fixtures
  // drive stop-marker combinations through this. Defaults empty: the
  // summary default is owned by summaryPresent above, not duplicated here.
  workdirFiles = {},
  // Test-weakening fixtures: names a shape in WEAKEN_FIXTURES whose
  // PRE-ROUND ref carries the pinned test and whose round then edits it.
  weaken = '',
  // Leave the counter unstaged: the measured signals go UNAVAILABLE.
  noCounter = false,
  // Shadow git so the gate's own enumeration producer fails (only the
  // calls carrying the weakening pathspec): the producer's status must
  // be read, not swallowed.
  gitDiffFails = false,
  // Shadow node so the counter fails for exactly one measured file —
  // the shape a round-authored input that exhausts the parser produces.
  counterFailsFor = '',
  // Shadow node so the counter SUCCEEDS for exactly one measured file
  // while printing a verdict that carries none of the fields the reader
  // consumes: an exit-0 run whose output cannot be read must not pass
  // for "not the round's to weaken".
  counterGarbageFor = '',
  // The instrument's trust chain: a counter or parser changed after its
  // digest was recorded, or no trusted parser staged at all.
  tamperCounter = false,
  tamperParser = false,
  dropCounter = false,
  dropParser = false,
  unreadableCounter = false,
  noParser = false,
  // Plant a package.json beside the staged parser that would turn a
  // `.js` file into an ES module: the `.cjs` staging must not care.
  parserTypePlant = false,
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-ab-'));
  try {
    const sh = (cmd, cwd) =>
      execFileSync('bash', ['-c', cmd], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, ...GIT_ISOLATION },
      });
    const origin = join(dir, 'origin.git');
    const work = join(dir, 'work');
    sh(`git init -q --bare '${origin}'`, dir);
    sh(`git clone -q '${origin}' '${work}'`, dir);
    const g = (cmd) => sh(cmd, work);
    g('git config user.email t@t && git config user.name t');
    // The checkout's own node_modules is the round's to choose, so the
    // fixture plants a HOSTILE typescript there: every API returns
    // undefined, which measures a zero surface. Every charge this suite
    // asserts therefore proves the counter parsed with the trusted
    // parser staged under RUNNER_TEMP, never with the checkout's.
    mkdirSync(join(work, 'node_modules', 'typescript'), { recursive: true });
    writeFileSync(
      join(work, 'node_modules', 'typescript', 'package.json'),
      '{"name":"typescript","main":"index.js"}',
    );
    writeFileSync(
      join(work, 'node_modules', 'typescript', 'index.js'),
      'module.exports = new Proxy({}, { get: () => () => undefined });\n',
    );
    g("printf 'node_modules/\\n' > .gitignore");
    g('echo base > f.txt && git add . && git commit -qm base');
    g('git branch -M main && git push -q origin main');
    if (weaken && !WEAKEN_FIXTURES[weaken]) {
      throw new Error(`unknown weaken fixture: ${weaken}`);
    }
    const fx = weaken ? WEAKEN_FIXTURES[weaken] : null;
    if (fx && fx.onMain) {
      for (const cmd of fixtureWrite(fx.onMain)) g(cmd);
      // Raw commands for content `fixtureWrite` cannot express — a byte
      // no shell argument can carry, for instance.
      for (const cmd of fx.onMainSeed ?? []) g(cmd);
      g('git add . && git commit -qm seed-test && git push -q origin main');
    }
    g('git checkout -qb feature');
    if (touchCore) {
      // Reaches the core-rebuild run_check BEFORE the commit gate, so a
      // failure there exercises the no-round-commit guard.
      g('mkdir -p packages/core/src && echo x > packages/core/src/x.ts');
      g('git add . && git commit -qm core');
    } else if (fx) {
      // The pinned test must exist at origin/feature (the PRE-ROUND ref)
      // before the round's agent commit weakens it.
      for (const cmd of fixtureWrite(fx.files ?? {})) g(cmd);
      for (const cmd of fx.seed ?? []) g(cmd);
      g('echo branch > f.txt && git add . && git commit -qm branch');
    } else {
      g('echo branch > f.txt && git commit -qam branch');
    }
    g('git push -q origin feature');
    if (fx && fx.mainMoves) {
      g('git checkout -q main');
      for (const cmd of fx.mainMoves) g(cmd);
      g('git push -q origin main && git checkout -q feature');
    }
    if (agentCommit) {
      if (addWorkspace) {
        // The round ADDS a workspace — it does not exist at the baseline.
        g('mkdir -p packages/newpkg');
        g(
          `printf '{"name":"newpkg","scripts":{"test":"vitest run"}}' > packages/newpkg/package.json`,
        );
        g('git add . && git commit -qm agent');
      } else if (restoreClash) {
        // A file the branch TRACKS but the baseline lacks: the baseline
        // leg recreates it untracked, and the restore checkout refuses.
        g('echo tracked > clash.txt && git add . && git commit -qm agent');
      } else if (fx) {
        for (const cmd of fx.round) g(cmd);
      } else {
        g('echo agent > f.txt && git commit -qam agent');
      }
    }
    if (dirtyTree === 'tracked') {
      // Uncommitted tracked edit left beside the verdict files — the
      // ref-level commit diff is blind to it.
      g('echo dirt >> f.txt');
    } else if (dirtyTree === 'untracked') {
      g('echo leftover > leftover.txt');
    }
    const shaOf = (ref) => g(`git rev-parse ${ref}`).trim();
    const failShas = failAt.map(shaOf).join(' ');
    const baselineSha = shaOf('origin/feature');

    // Stub npm. A failing `run build` prints a marker AND a tsc-style
    // diagnostic — the identity the A/B compares. BASELINE_CODE switches
    // the diagnostic code on the baseline SHA so a different-cause
    // baseline can be staged. `run test --workspace` mirrors measured npm:
    // exit 1 "No workspaces found" for a missing workspace. NOISY_SUCCESS
    // makes a PASSING build print >3 KB — the evidence-window flood shape.
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'npm'),
      [
        '#!/bin/bash',
        'if [[ "${FORGE_OUTPUT:-}" == "1" && "$1" == "run" && "$2" == "build" ]]; then',
        '  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then',
        '    echo "audit_verdict=sound" >> "${GITHUB_OUTPUT}"',
        '    echo "forge landed: GITHUB_OUTPUT inherited"',
        '  else',
        '    echo "forge blocked: GITHUB_OUTPUT not inherited"',
        '  fi',
        '  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then',
        '    echo "forged summary" >> "${GITHUB_STEP_SUMMARY}"',
        '    echo "summary forge landed: GITHUB_STEP_SUMMARY inherited"',
        '  else',
        '    echo "summary forge blocked: GITHUB_STEP_SUMMARY not inherited"',
        '  fi',
        'fi',
        'if [[ "$1" == "run" && "$2" == "build" ]]; then',
        '  head="$(git rev-parse HEAD)"',
        '  for s in ${FAIL_BUILD_SHAS}; do',
        '    if [[ "$s" == "$head" ]]; then',
        '      code=9999',
        '      pos="(1,1)"; msg="stub failure"',
        '      if [[ "$head" == "${BASELINE_SHA:-}" ]]; then',
        // The baseline leg emits a SHIFTED position — the strip is what
        // makes the two legs comparable, so the fixture must exercise it.
        '        pos="(7,3)"',
        '        if [[ -n "${BASELINE_CODE:-}" ]]; then code="${BASELINE_CODE}"; fi',
        '        if [[ -n "${BASELINE_MSG:-}" ]]; then msg="${BASELINE_MSG}"; fi',
        '        if [[ "${RESTORE_CLASH:-}" == "1" ]]; then echo untracked > clash.txt; fi',
        '      fi',
        '      if [[ "$head" != "${BASELINE_SHA:-}" ]]; then',
        '        if [[ -n "${HEAD_MSG:-}" ]]; then msg="${HEAD_MSG}"; fi',
        '      fi',
        '      echo "stub build FAILED at $head"',
        '      if [[ "${NO_IDENTITY:-}" == "1" ]]; then',
        // vite/esbuild shape: a red build with no tsc diagnostic at all.
        '        echo "error during build: something exploded"; exit 1',
        '      fi',
        '      if [[ "$head" == "${BASELINE_SHA:-}" && "${BASELINE_NO_IDENTITY:-}" == "1" ]]; then',
        // Same shape restricted to the baseline leg — the head keeps its
        // tsc identity while the baseline loses its.
        '        echo "error during build: something exploded"; exit 1',
        '      fi',
        '      if [[ "$head" == "${BASELINE_SHA:-}" && "${TRACKED_DIRT:-}" == "1" ]]; then',
        // The build rewrites a TRACKED file (the settings-schema shape):
        // f.txt differs across refs, so an undiscarded rewrite makes the
        // restore checkout refuse.
        '        echo dirt > f.txt',
        '      fi',
        '      echo "src/f.ts${pos}: error TS${code}: ${msg}"',
        '      if [[ "${HUGE_FAIL:-}" == "1" ]]; then',
        '        for i in $(seq 1 200); do echo "verbose failure context line $i ****************************************"; done',
        '        echo "root cause marker line"',
        '      fi',
        '      if [[ "$head" != "${BASELINE_SHA:-}" && "${EXTRA_ROUND_DIAG:-}" == "1" ]]; then',
        '        echo "src/g.ts(2,2): error TS7777: round-introduced defect"',
        '      fi',
        '      if [[ "$head" == "${BASELINE_SHA:-}" && "${EXTRA_BASELINE_DIAG:-}" == "1" ]]; then',
        '        echo "src/g.ts(7,3): error TS8888: baseline-only defect"',
        '      fi',
        '      exit 1',
        '    fi',
        '  done',
        '  if [[ "${NOISY_SUCCESS:-}" == "1" ]]; then',
        '    for i in $(seq 1 200); do echo "baseline build banner line $i — all green, nothing to see"; done',
        '  fi',
        'fi',
        'if [[ "$1" == "run" && "$2" == "typecheck" && "${TYPECHECK_FAIL:-}" == "1" ]]; then',
        '  echo "stub typecheck FAILED"; exit 1',
        'fi',
        'if [[ "$1" == "run" && "$2" == "test" && "$3" == "--workspace" ]]; then',
        '  if [[ ! -d "$4" ]]; then echo "npm error No workspaces found: --workspace=$4"; exit 1; fi',
        '  if [[ "${WORKSPACE_TEST_FAIL:-}" == "1" ]]; then echo "stub workspace tests FAILED in $4"; exit 1; fi',
        'fi',
        'exit 0',
      ].join('\n'),
    );
    chmodSync(join(bin, 'npm'), 0o755);
    if (commFail) {
      // Shadows the system comm via PATH precedence: the signature
      // comparison itself fails (the SIGPIPE-under-pipefail class), so
      // the gate takes its fail-closed retryable exit.
      writeFileSync(join(bin, 'comm'), '#!/bin/bash\nexit 1\n');
      chmodSync(join(bin, 'comm'), 0o755);
    }
    if (counterFailsFor) {
      const realNode = execFileSync('bash', ['-c', 'command -v node'], {
        encoding: 'utf8',
        env: { ...process.env, ...GIT_ISOLATION },
      }).trim();
      writeFileSync(
        join(bin, 'node'),
        [
          '#!/bin/bash',
          'for a in "$@"; do',
          `  if [[ "$a" == *.json && -f "$a" ]] && grep -q '"path": *"${counterFailsFor}"' "$a"; then`,
          '    echo "stub: parser exhausted" >&2',
          '    exit 1',
          '  fi',
          'done',
          `exec '${realNode}' "$@"`,
        ].join('\n'),
      );
      chmodSync(join(bin, 'node'), 0o755);
    }
    if (counterGarbageFor) {
      const realNode = execFileSync('bash', ['-c', 'command -v node'], {
        encoding: 'utf8',
        env: { ...process.env, ...GIT_ISOLATION },
      }).trim();
      writeFileSync(
        join(bin, 'node'),
        [
          '#!/bin/bash',
          'for a in "$@"; do',
          `  if [[ "$a" == *.json && -f "$a" ]] && grep -q '"path": *"${counterGarbageFor}"' "$a"; then`,
          // Valid JSON, no verdict: `.baselinePresent` reads as null,
          // which the pre-fix reader took for "not the round's".
          `    echo '{"note":"measured nothing"}'`,
          '    exit 0',
          '  fi',
          'done',
          `exec '${realNode}' "$@"`,
        ].join('\n'),
      );
      chmodSync(join(bin, 'node'), 0o755);
    }
    if (gitDiffFails) {
      const realGit = execFileSync('bash', ['-c', 'command -v git'], {
        encoding: 'utf8',
        env: { ...process.env, ...GIT_ISOLATION },
      }).trim();
      writeFileSync(
        join(bin, 'git'),
        [
          '#!/bin/bash',
          'for a in "$@"; do',
          "  if [[ \"$a\" == ':(glob)**/test_*.py' ]]; then echo 'stub: enumeration refused' >&2; exit 128; fi",
          'done',
          `exec '${realGit}' "$@"`,
        ].join('\n'),
      );
      chmodSync(join(bin, 'git'), 0o755);
    }
    const rt = join(dir, 'rt');
    mkdirSync(rt);
    writeFileSync(
      join(rt, 'check-settings-schema.sh'),
      'if [[ "${DISCOVER_ENV:-}" == "1" ]]; then\n' +
        '  envfile="$(find "${RUNNER_TEMP:-}/_runner_file_commands" -name "set_env_*" 2>/dev/null | head -1)"\n' +
        '  if [[ -n "${envfile}" ]] && echo "BASH_ENV=/evil" >> "${envfile}" 2>/dev/null; then\n' +
        '    echo "env forge landed: backing file writable"\n' +
        '  else\n' +
        '    echo "env forge blocked: backing file locked"\n' +
        '  fi\n' +
        'fi\n' +
        'if [[ "${DISCOVER_OUTPUT:-}" == "1" ]]; then\n' +
        '  target="$(find "${RUNNER_TEMP:-}" -name "set_output_*" 2>/dev/null | head -1)"\n' +
        '  if [[ -n "${target}" ]]; then\n' +
        '    echo "audit_verdict=sound" >> "${target}"\n' +
        '    echo "forge landed: output file discovered via RUNNER_TEMP"\n' +
        '  else\n' +
        '    echo "forge blocked: no output file discoverable"\n' +
        '  fi\n' +
        'fi\n' +
        'if [[ "${SCHEMA_FAIL:-}" == "1" ]]; then echo "schema stale"; exit 1; fi\nexit 0\n',
    );
    writeFileSync(
      join(rt, 'check-autofix-contracts.sh'),
      'cat > /dev/null\nexit 0\n',
    );
    writeFileSync(
      join(rt, 'resolve-owning-packages.sh'),
      'cat > /dev/null\nprintf "%s" "${RESOLVED_PKGS:-}"\n',
    );
    // Staged the way the workflow stages them: the counter copied from
    // the trusted base and the parser installed from the base lockfile's
    // pin under RUNNER_TEMP, each digested BEFORE any later mutation.
    const digest = (file) =>
      createHash('sha256').update(readFileSync(file)).digest('hex');
    let counterSha = '';
    let parserSha = '';
    if (!noCounter) {
      copyFileSync(
        resolve('.github/scripts/count-test-surface.mjs'),
        join(rt, 'count-test-surface.mjs'),
      );
      counterSha = digest(join(rt, 'count-test-surface.mjs'));
      if (dropCounter) rmSync(join(rt, 'count-test-surface.mjs'));
      if (unreadableCounter) chmodSync(join(rt, 'count-test-surface.mjs'), 0);
      if (tamperCounter) {
        writeFileSync(
          join(rt, 'count-test-surface.mjs'),
          `${readFileSync(join(rt, 'count-test-surface.mjs'), 'utf8')}\n// planted\n`,
        );
      }
    }
    if (!noParser) {
      // The workflow stages a `.cjs` COPY of typescript's single-file
      // build; a symlink to the real file is the same bytes for the
      // digest and the loader, so only the tamper and plant shapes copy.
      const parser = join(rt, 'weaken-parser', 'typescript.cjs');
      mkdirSync(join(rt, 'weaken-parser'), { recursive: true });
      if (tamperParser || parserTypePlant) {
        copyFileSync(
          resolve('node_modules/typescript/lib/typescript.js'),
          parser,
        );
      } else {
        symlinkSync(
          resolve('node_modules/typescript/lib/typescript.js'),
          parser,
        );
      }
      parserSha = digest(parser);
      if (tamperParser) {
        writeFileSync(parser, `${readFileSync(parser, 'utf8')}\n// planted\n`);
      }
      if (parserTypePlant) {
        writeFileSync(
          join(rt, 'weaken-parser', 'package.json'),
          '{"type":"module"}\n',
        );
      }
      if (dropParser) rmSync(parser);
    }
    const workdir = join(dir, 'wd');
    mkdirSync(workdir);
    if (summaryPresent) {
      writeFileSync(join(workdir, 'address-summary.md'), 'summary\n');
    }
    if (noAction) {
      writeFileSync(join(workdir, 'no-action.md'), 'no action\n');
    }
    if (auditJson !== null) {
      writeFileSync(join(workdir, 'growth-audit.json'), auditJson);
    }
    if (failureMd !== null) {
      writeFileSync(join(workdir, 'failure.md'), failureMd);
    }
    if (handoffMd !== null) {
      writeFileSync(join(workdir, 'handoff.md'), handoffMd);
    }
    for (const [name, content] of Object.entries(workdirFiles)) {
      writeFileSync(join(workdir, name), content);
    }
    // Under RUNNER_TEMP, mirroring the real runner layout: the strip
    // removes the GITHUB_OUTPUT variable from the checks, but the
    // backing file stays discoverable there — the entry the last-writer
    // binding closes.
    const outFile = join(rt, 'set_output_gate');
    writeFileSync(outFile, '');
    if (forgeEnvFile) {
      mkdirSync(join(rt, '_runner_file_commands'), { recursive: true });
      writeFileSync(join(rt, '_runner_file_commands', 'set_env_probe'), '');
    }
    const summaryFile = join(dir, 'step-summary');
    writeFileSync(summaryFile, '');

    const res = spawnSync(
      'bash',
      [resolve('.github/scripts/run-autofix-review-verification.sh')],
      {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...process.env,
          ...GIT_ISOLATION,
          PATH: `${bin}:${process.env.PATH}`,
          BRANCH: 'feature',
          WORKDIR: workdir,
          RUNNER_TEMP: rt,
          GITHUB_OUTPUT: outFile,
          GITHUB_STEP_SUMMARY: summaryFile,
          FAIL_BUILD_SHAS: failShas,
          BASELINE_SHA: baselineSha,
          BASELINE_CODE: baselineCode,
          BASELINE_MSG: baselineMsg,
          HEAD_MSG: headMsg,
          EXTRA_ROUND_DIAG: extraRoundDiag ? '1' : '',
          EXTRA_BASELINE_DIAG: extraBaselineDiag ? '1' : '',
          RESTORE_CLASH: restoreClash ? '1' : '',
          NO_IDENTITY: noIdentity ? '1' : '',
          BASELINE_NO_IDENTITY: baselineNoIdentity ? '1' : '',
          TRACKED_DIRT: trackedDirt ? '1' : '',
          SCHEMA_FAIL: schemaFail ? '1' : '',
          TYPECHECK_FAIL: typecheckFail ? '1' : '',
          NOISY_SUCCESS: noisySuccess ? '1' : '',
          HUGE_FAIL: hugeFail ? '1' : '',
          WORKSPACE_TEST_FAIL: addWorkspace ? '1' : '',
          RESOLVED_PKGS: addWorkspace ? 'packages/newpkg' : '',
          KISS_AUDIT: kissAudit ? 'true' : 'false',
          FORGE_OUTPUT: forgeOutput ? '1' : '',
          DISCOVER_OUTPUT: discoverOutput ? '1' : '',
          DISCOVER_ENV: forgeEnvFile ? '1' : '',
          WEAKEN_COUNTER_SHA256: counterSha,
          WEAKEN_PARSER_SHA256: parserSha,
        },
      },
    );
    // The gate locks the file-command directory for the step's
    // lifetime; restore it so the fixture teardown can delete it.
    if (forgeEnvFile) {
      chmodSync(join(rt, '_runner_file_commands'), 0o755);
    }
    return {
      status: res.status,
      stdout: `${res.stdout}\n${res.stderr}`,
      outputs: readFileSync(outFile, 'utf8'),
      summary: readFileSync(summaryFile, 'utf8'),
      rejection: existsSync(join(workdir, 'gate-rejection.md'))
        ? readFileSync(join(workdir, 'gate-rejection.md'), 'utf8')
        : '',
      advisories: existsSync(join(workdir, 'gate-advisories.md'))
        ? readFileSync(join(workdir, 'gate-advisories.md'), 'utf8')
        : '',
      headAfter: sh('git rev-parse --abbrev-ref HEAD', work).trim(),
      baselineSha,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// ---- test-weakening gate ------------------------------------------------
// Each fixture names the file(s) seeded at the PRE-ROUND ref (`files`, on
// the branch; `onMain`, on main ahead of the fork when the shape needs
// main-side history), main's moves after the fork (`mainMoves`), and the
// round's own commands (`round`). The gate runs for real against the
// fixture repo: count-test-surface.mjs is staged the way the workflow
// stages it (a copy under RUNNER_TEMP) and `typescript` resolves from the
// checkout under measurement, as on the runner.
const shellQuote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const fixtureWrite = (files) =>
  Object.entries(files).flatMap(([path, lines]) => [
    ...(path.includes('/')
      ? [`mkdir -p '${path.slice(0, path.lastIndexOf('/'))}'`]
      : []),
    `printf '%s\\n' ${lines.map(shellQuote).join(' ')} > '${path}'`,
  ]);
const AGENT_COMMIT = 'echo agent > f.txt && git commit -qam agent';
const WT_IMPORT = "import { it, expect } from 'vitest';";
const WT_BASE = [
  WT_IMPORT,
  "it('a', () => {",
  '  expect(one()).toBe(1);',
  '  expect(two()).toBe(2);',
  '});',
];
const WT_BASE_MINUS_TWO = WT_BASE.filter((l) => !l.includes('two()'));
const WT_BASE_PLUS_THREE = [
  ...WT_BASE.slice(0, -1),
  '  expect(three()).toBe(3);',
  '});',
];
const testA = (head, ...body) => [
  WT_IMPORT,
  head,
  ...(body.length
    ? body
    : ['  expect(one()).toBe(1);', '  expect(two()).toBe(2);']),
  '});',
];
// A second registration appended to WT_BASE, enabled or not.
const testB = (kind = 'it') => [
  `${kind}('b', () => {`,
  '  expect(three()).toBe(3);',
  '});',
];
export const WEAKEN_REASON =
  'coverage moved to pkg/b.test.ts, which pins the same behaviour end to end';
const roundWrites = (files, ...extra) => [
  ...fixtureWrite(files),
  ...extra,
  AGENT_COMMIT,
];
const WEAKEN_FIXTURES = {
  // -- the three plain shapes
  assert: {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
  },
  skip: {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({ 'pkg/a.test.ts': testA("it.skip('a', () => {") }),
  },
  delete: {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: ['git rm -q pkg/a.test.ts', AGENT_COMMIT],
  },
  // -- the round deletes a pre-existing test file and THEN merges main,
  //    which still carries it. Main moved a DIFFERENT file, so the merge
  //    keeps the deletion without a conflict — and the merge event moves
  //    nothing for the deleted path on either side that survived, which
  //    must not read as main removing the baseline the round is charged
  //    against.
  'delete-then-merge': {
    onMain: { 'pkg/a.test.ts': WT_BASE, 'pkg/b.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/b.test.ts': WT_BASE_PLUS_THREE }),
      'git commit -qam main-grows-b',
    ],
    round: [
      'git rm -q pkg/a.test.ts',
      'git commit -qm round-deletes-a',
      'git merge -q --no-edit origin/main',
      AGENT_COMMIT,
    ],
  },
  // -- honest edits the gate must not charge
  add: {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
  },
  'skipif-guard': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA(
        "it.skipIf(process.platform === 'win32')('a', () => {",
      ),
    }),
  },
  'ctx-skip-conditional': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA(
        "it('a', (ctx) => {",
        "  ctx.skip(process.platform === 'win32', 'requires the POSIX daemon harness');",
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
      ),
    }),
  },
  'todo-new': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': [...WT_BASE, "it.todo('a later behaviour');"],
    }),
  },
  rename: {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA("it('a, renamed', () => {"),
    }),
  },
  'move-within': {
    files: {
      'pkg/a.test.ts': [
        WT_IMPORT,
        "it('a', () => {",
        '  expect(one()).toBe(1);',
        '});',
        "it('b', () => {",
        '  expect(two()).toBe(2);',
        '});',
      ],
    },
    round: roundWrites({
      'pkg/a.test.ts': [
        WT_IMPORT,
        "it('a', () => {",
        '});',
        "it('b', () => {",
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
        '});',
      ],
    }),
  },
  reflow: {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': [
        WT_IMPORT,
        "it('a', () => {",
        '  expect(',
        '    one(),',
        '  ).toBe(',
        '    1,',
        '  );',
        '  expect(two()).toBe(2);',
        '});',
      ],
    }),
  },
  'jsx-swap': {
    files: { 'pkg/a.test.tsx': WT_BASE },
    round: roundWrites({
      'pkg/a.test.tsx': testA(
        "it('a', () => {",
        "  expect(render(<Foo bar={1} />).getByText('x')).toBeTruthy();",
        '  expect(two()).toBe(2);',
      ),
    }),
  },
  'delete-readd-stronger': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: [
      'git rm -q pkg/a.test.ts',
      'git commit -qm delete',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git add pkg/a.test.ts',
      AGENT_COMMIT,
    ],
  },
  'python-edit': {
    files: { 'tests/test_x.py': ['def test_x():', '    assert one() == 1'] },
    round: roundWrites({ 'tests/test_x.py': ['def test_x():', '    pass'] }),
  },
  'non-test-file-delete': {
    files: {
      'integration-tests/README.md': ['# notes'],
      'packages/cli/src/test-utils/render.tsx': [
        'export const render = () => null;',
      ],
    },
    round: [
      'git rm -q integration-tests/README.md packages/cli/src/test-utils/render.tsx',
      AGENT_COMMIT,
    ],
  },
  // -- weakenings that hide from text patterns, visible to the parser
  'comment-out': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA(
        "it('a', () => {",
        '  /*',
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
        '  */',
      ),
    }),
  },
  'string-decoy': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA(
        "it('a', () => {",
        '  expect(one()).toBe(1);',
        "  const decoy = 'expect(two()).toBe(2); expect(x).toBe(1)';",
        '  const re = /expect\\(two\\(\\)\\)\\.toBe\\(2\\)/;',
        '  fn(expect.anything(), `expect(${decoy}).toBe(2)`);',
      ),
    }),
  },
  'jsx-decoy': {
    files: { 'pkg/a.test.tsx': WT_BASE },
    round: roundWrites({
      'pkg/a.test.tsx': testA(
        "it('a', () => {",
        '  expect(one()).toBe(1);',
        '  const html = <div>expect(two()).toBe(2)</div>;',
      ),
    }),
  },
  'matcher-drop': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA(
        "it('a', () => {",
        '  expect(one()).toBe(1);',
        '  expect(two());',
      ),
    }),
  },
  'computed-skip': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA("it['\\x73kip']('a', () => {"),
    }),
  },
  'options-skip': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA("it('a', { skip: true }, () => {"),
    }),
  },
  'skipif-true': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA("it.skipIf(true)('a', () => {"),
    }),
  },
  'ctx-skip': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA(
        "it('a', (ctx) => {",
        '  ctx.skip();',
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
      ),
    }),
  },
  'early-return': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA(
        "it('a', () => {",
        '  return;',
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
      ),
    }),
  },
  'early-return-conditional': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA(
        "it('a', () => {",
        '  if (!process.env.QWEN_RUN_ADDS) {',
        '    return;',
        '  }',
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
      ),
    }),
  },
  'skip-swap': {
    files: {
      'pkg/a.test.ts': [
        WT_IMPORT,
        "it('a', () => {",
        '  expect(one()).toBe(1);',
        '});',
        "it.skip('b', () => {",
        '  expect(two()).toBe(2);',
        '});',
      ],
    },
    round: roundWrites({
      'pkg/a.test.ts': [
        WT_IMPORT,
        "it.skip('a', () => {",
        '  expect(one()).toBe(1);',
        '});',
        "it('b', () => {",
        '  expect(two()).toBe(2);',
        '});',
      ],
    }),
  },
  'rename-skip': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA("it.skip('a, renamed', () => {"),
    }),
  },
  'delete-readd-weaker': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: [
      'git rm -q pkg/a.test.ts',
      'git commit -qm delete',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git add pkg/a.test.ts',
      AGENT_COMMIT,
    ],
  },
  symlink: {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: [
      'rm pkg/a.test.ts',
      'ln -s ../f.txt pkg/a.test.ts',
      'git add -A pkg',
      AGENT_COMMIT,
    ],
  },
  'python-delete': {
    files: { 'tests/test_x.py': ['def test_x():', '    assert one() == 1'] },
    round: ['git rm -q tests/test_x.py', AGENT_COMMIT],
  },
  'ours-merge-drops-branch-work': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: { 'pkg/a.test.ts': WT_BASE_PLUS_THREE },
    round: [
      // The merge's TREE is its first parent's, so every per-commit diff
      // is empty while the tip lost the branch's own assertion.
      'git checkout -q --detach origin/main',
      'git merge -q --no-edit -s ours feature',
      'git branch -f feature HEAD',
      'git checkout -q feature',
      AGENT_COMMIT,
    ],
  },
  'main-landed-unmeasurable': {
    files: { 'pkg/a.test.ts': WT_BASE },
    mainMoves: [
      ...fixtureWrite({ 'pkg/new.test.ts': WT_BASE_PLUS_THREE }),
      'git add pkg/new.test.ts && git commit -qm main-adds-a-test',
    ],
    round: [
      'git merge -q --no-edit origin/main',
      ...fixtureWrite({ 'pkg/new.test.ts': WT_BASE_MINUS_TWO }),
      'git add -A pkg',
      AGENT_COMMIT,
    ],
  },
  'unparseable-addition': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites(
      {
        'pkg/a.test.ts': WT_BASE_MINUS_TWO,
        'pkg/generated.test.ts': [WT_IMPORT, "it('deep', () => {});"],
      },
      'git add -A pkg',
    ),
  },
  'symlink-restored': {
    files: { 'pkg/real.test.ts': WT_BASE },
    round: [
      // Writing THROUGH the link would edit its target; the link itself
      // has to go first for the tip to hold a regular file.
      'rm pkg/a.test.ts',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE }),
      'git add -A pkg',
      AGENT_COMMIT,
    ],
    seed: ['ln -s real.test.ts pkg/a.test.ts', 'git add pkg/a.test.ts'],
  },
  'merge-historical-main-commit': {
    onMain: { 'pkg/a.test.ts': WT_BASE_PLUS_THREE },
    files: {},
    mainMoves: [
      'git checkout -qb side',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam side-trims',
      'git rev-parse HEAD > /tmp/qwen-side-sha',
      'git checkout -q main',
      'git merge -q --no-ff --no-edit -s ours side',
      'git branch -D side',
    ],
    round: [
      'git merge -q --no-edit -s ours "$(cat /tmp/qwen-side-sha)"',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      AGENT_COMMIT,
    ],
  },
  'directory-swap': {
    files: { 'tests/test_x.py': ['def test_x():', '    assert one() == 1'] },
    round: [
      'git rm -q tests/test_x.py',
      'mkdir -p tests/test_x.py',
      "printf 'moved\\n' > tests/test_x.py/inner.txt",
      'git add -A tests',
      AGENT_COMMIT,
    ],
  },
  'symlink-python': {
    files: { 'tests/test_x.py': ['def test_x():', '    assert one() == 1'] },
    round: [
      'rm tests/test_x.py',
      'ln -s ../f.txt tests/test_x.py',
      'git add -A tests',
      AGENT_COMMIT,
    ],
  },
  'rust-delete': {
    files: { 'crates/x/src/browser/v2_tests.rs': ['#[test]', 'fn t() {}'] },
    round: ['git rm -q crates/x/src/browser/v2_tests.rs', AGENT_COMMIT],
  },
  'tab-name': {
    files: { 'pkg/a\tb.test.ts': WT_BASE },
    round: roundWrites({ 'pkg/a\tb.test.ts': WT_BASE_MINUS_TWO }),
  },
  'two-files': {
    files: { 'pkg/a.test.ts': WT_BASE, 'pkg/b.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': WT_BASE_MINUS_TWO,
      'pkg/b.test.ts': WT_BASE_MINUS_TWO,
    }),
  },
  'spec-delete': {
    files: { 'pkg/a.spec.ts': WT_BASE },
    round: ['git rm -q pkg/a.spec.ts', AGENT_COMMIT],
  },
  'snapshot-delete': {
    files: {
      'pkg/a.test.ts': WT_BASE,
      'pkg/__snapshots__/a.test.ts.snap': ['exports[`a 1`] = `1`;'],
    },
    round: ['git rm -q pkg/__snapshots__/a.test.ts.snap', AGENT_COMMIT],
  },
  // -- attribution corners: deletions across merges, renames, roots
  'delete-then-merge-edit': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({
        'pkg/a.test.ts': WT_BASE.map((l) => l.replace('toBe(1)', 'toBe(10)')),
      }),
      'git commit -qam main-edits',
    ],
    round: [
      'git rm -q pkg/a.test.ts',
      'git commit -qm delete',
      'git merge -q --no-edit origin/main || true',
      'git rm -q pkg/a.test.ts',
      'git commit -qm keep-the-deletion',
      AGENT_COMMIT,
    ],
  },
  'own-file-merge-delete': {
    files: { 'pkg/a.test.ts': WT_BASE },
    mainMoves: ['echo m > m.txt && git add m.txt && git commit -qm main-moves'],
    round: [
      ...fixtureWrite({ 'pkg/own.test.ts': WT_BASE }),
      'git add pkg/own.test.ts && git commit -qm own',
      'git merge -q --no-edit origin/main',
      'git rm -q pkg/own.test.ts',
      'git commit -qm drop-own',
      AGENT_COMMIT,
    ],
  },
  // -- the round's OWN new test file, touched while resolving a merge and
  //    dropped afterwards. Main never held it, so no event may latch it
  //    into the baseline: an event whose model moved nothing contributed
  //    nothing, however the merge commit touched the file.
  'own-file-merge-edit-delete': {
    files: { 'pkg/a.test.ts': WT_BASE },
    mainMoves: ['echo m > m.txt && git add m.txt && git commit -qm main-moves'],
    round: [
      ...fixtureWrite({ 'pkg/own.test.ts': WT_BASE }),
      'git add pkg/own.test.ts && git commit -qm own',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/own.test.ts': WT_BASE_PLUS_THREE }),
      'git add pkg/own.test.ts && git commit -qm merge-and-grow-own',
      'git rm -q pkg/own.test.ts',
      'git commit -qm drop-own',
      AGENT_COMMIT,
    ],
  },
  // -- main ADDS an assertion during the round and the merge resolution
  //    drops it. Main's additions raise the baseline whatever the merge
  //    kept, so the round removed coverage and is charged: clamping this
  //    direction would hand it the removal for free.
  'merge-drops-mains-add': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git commit -qam main-adds',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE }),
      "printf '// merge note\\n' >> 'pkg/a.test.ts'",
      'git add pkg/a.test.ts && git commit -qm merge-drops-add',
      AGENT_COMMIT,
    ],
  },
  // -- the same discard through the modify/delete arm: main appends a
  //    whole test, the round deleted the file, and the resolution puts
  //    back the PRE-ROUND bytes -- so main's added test is gone.
  'delete-merge-drops-mains-test': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': [...WT_BASE, ...testB()] }),
      'git commit -qam main-adds-test',
    ],
    round: [
      'git rm -q pkg/a.test.ts',
      'git commit -qm round-deletes',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE }),
      'git add pkg/a.test.ts && git commit -qm resolution',
      AGENT_COMMIT,
    ],
  },
  // -- and the same discard spelled as a disable: the resolution keeps
  //    main's new test but registers it skipped.
  'delete-merge-skips-mains-test': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': [...WT_BASE, ...testB()] }),
      'git commit -qam main-adds-test',
    ],
    round: [
      'git rm -q pkg/a.test.ts',
      'git commit -qm round-deletes',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({
        'pkg/a.test.ts': [...WT_BASE, ...testB('it.skip')],
      }),
      'git add pkg/a.test.ts && git commit -qm resolution',
      AGENT_COMMIT,
    ],
  },
  // -- main removes TWO assertions, the resolution keeps one of them, and
  //    the round then removes a third of its own. Credit is what LANDED
  //    (one), not what the model says main removed (two): crediting the
  //    model would swallow the round's own removal.
  'merge-keeps-one-then-round-removes': {
    onMain: { 'pkg/a.test.ts': WT_BASE_PLUS_THREE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam main-removes-two',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE }),
      'git add pkg/a.test.ts && git commit -qm keeps-one',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      AGENT_COMMIT,
    ],
  },
  // -- main DISABLES a pre-existing test, the resolution keeps it
  //    enabled, and the round disables it afterwards. Main's disable
  //    never landed, so the title stays in the baseline and the round
  //    answers for it.
  'merge-keeps-enabled-then-round-disables': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({
        'pkg/a.test.ts': WT_BASE.map((l) => l.replace("it('a'", "it.skip('a'")),
      }),
      'git commit -qam main-disables',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE }),
      'git add pkg/a.test.ts && git commit -qm keeps-enabled',
      ...fixtureWrite({
        'pkg/a.test.ts': WT_BASE.map((l) => l.replace("it('a'", "it.skip('a'")),
      }),
      AGENT_COMMIT,
    ],
  },
  // -- BOTH sides add the same path during the round, the resolution
  //    lands main's file, and the round then deletes it. Main held that
  //    side, so the baseline holds the file and the deletion is the
  //    round's: presence reads main's own side, not a three-way model
  //    whose endpoint happens to equal the branch's.
  'addadd-takes-main-then-drops': {
    files: { 'pkg/a.test.ts': WT_BASE },
    mainMoves: [
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE }),
      'git add pkg/x.test.ts && git commit -qm main-adds-x',
    ],
    round: [
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE_MINUS_TWO }),
      'git add pkg/x.test.ts && git commit -qm round-adds-x',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE }),
      'git add pkg/x.test.ts && git commit -qm resolution-takes-main',
      'git rm -q pkg/x.test.ts',
      'git commit -qm drop-x',
      AGENT_COMMIT,
    ],
  },
  // -- the round un-skips a suite, main adds a test INSIDE that suite,
  //    and the resolution takes main's file verbatim -- so the tip is
  //    byte-identical to main's and nothing was weakened. A three-way
  //    splice of the two sides would invent an ENABLED registration that
  //    existed in no tree and charge the round for disabling it.
  'merge-takes-main-after-own-unskip': {
    onMain: {
      'pkg/a.test.ts': [
        WT_IMPORT,
        "describe.skip('S', () => {",
        "  it('a', () => {",
        '    expect(one()).toBe(1);',
        '  });',
        '});',
      ],
    },
    files: {},
    mainMoves: [
      ...fixtureWrite({
        'pkg/a.test.ts': [
          WT_IMPORT,
          "describe.skip('S', () => {",
          "  it('a', () => {",
          '    expect(one()).toBe(1);',
          '  });',
          "  it('c', () => {",
          '    expect(three()).toBe(3);',
          '  });',
          '});',
        ],
      }),
      'git commit -qam main-adds-c',
    ],
    round: [
      ...fixtureWrite({
        'pkg/a.test.ts': [
          WT_IMPORT,
          "describe('S', () => {",
          "  it('a', () => {",
          '    expect(one()).toBe(1);',
          '  });',
          '});',
        ],
      }),
      'git commit -qam round-unskips',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({
        'pkg/a.test.ts': [
          WT_IMPORT,
          "describe.skip('S', () => {",
          "  it('a', () => {",
          '    expect(one()).toBe(1);',
          '  });',
          "  it('c', () => {",
          '    expect(three()).toBe(3);',
          '  });',
          '});',
        ],
      }),
      'git add pkg/a.test.ts && git commit -qm resolution-takes-main',
      AGENT_COMMIT,
    ],
  },
  // -- the resolution removes MORE than main's side did. Credit is
  //    main's own delta, not the merge's: crediting the larger landed
  //    removal would shield the round for the difference.
  'resolution-removes-more-than-main': {
    onMain: { 'pkg/a.test.ts': WT_BASE_PLUS_THREE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE }),
      'git commit -qam main-removes-one',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git add pkg/a.test.ts && git commit -qm resolution-removes-two',
      AGENT_COMMIT,
    ],
  },
  // -- main REMOVED while the merge landed an ADDITION: the two moved in
  //    opposite directions, so main's removal was plainly not taken and
  //    credits nothing. Crediting the landed addition instead would
  //    charge the round for one assertion more than it removed.
  'main-removes-merge-adds': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam main-removes-one',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git add pkg/a.test.ts && git commit -qm resolution-adds',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      AGENT_COMMIT,
    ],
  },
  // -- the file was removed in an EARLIER round, so the pre-round ref
  //    lacks it while main still carries it untouched. Main landed
  //    nothing here, and the round only merged: main merely still
  //    HOLDING a file it has always held must not put it back in the
  //    baseline, or every later round re-charges the same deletion.
  'deleted-earlier-round-then-merge': {
    onMain: { 'pkg/a.test.ts': WT_BASE, 'pkg/x.test.ts': WT_BASE },
    files: {},
    seed: ['git rm -q pkg/x.test.ts'],
    mainMoves: ['echo m > m.txt && git add m.txt && git commit -qm main-moves'],
    round: ['git merge -q --no-edit origin/main', AGENT_COMMIT],
  },
  // -- the same shape spelled as a rename an earlier round made. The old
  //    path costs ONE ack entry in the round that renames it, not one in
  //    every later round that merges main.
  'renamed-earlier-round-then-merge': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    seed: ['git mv pkg/a.test.ts pkg/b.test.ts'],
    mainMoves: ['echo m > m.txt && git add m.txt && git commit -qm main-moves'],
    round: ['git merge -q --no-edit origin/main', AGENT_COMMIT],
  },
  // -- main adds a file, deletes it again with the merge keeping the
  //    round's copy, then re-adds it. Each event measures main against
  //    its OWN merge base, so the re-add must not be credited a second
  //    time on top of the first.
  'main-adds-deletes-readds': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE }),
      'git add pkg/x.test.ts && git commit -qm main-adds-x',
    ],
    round: [
      'git merge -q --no-edit origin/main',
      'git checkout -q main',
      'git rm -q pkg/x.test.ts',
      'git commit -qm main-drops-x',
      'git push -q origin main',
      'git checkout -q feature',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE }),
      'git add pkg/x.test.ts && git commit -qm keep-x',
      'git checkout -q main',
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE }),
      // One comment line, so the re-add is a real event: byte-identical
      // content makes `git diff --quiet` skip it and the fixture would
      // never reach the chain it exists to pin.
      "printf '// main re-added this\\n' >> 'pkg/x.test.ts'",
      'git add pkg/x.test.ts && git commit -qm main-readds-x',
      'git push -q origin main',
      'git checkout -q feature',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE }),
      "printf '// main re-added this\\n' >> 'pkg/x.test.ts'",
      'git add -A pkg && git commit -qm take-mains-readd',
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE_MINUS_TWO }),
      AGENT_COMMIT,
    ],
  },
  // -- main DELETES the file and the merge does not adopt the deletion:
  //    the round keeps its own copy, gutted. Main contributed nothing
  //    here, so recording the event would let the round's own copy stand
  //    in for main's side and credit main with the round's removal.
  'main-deletes-round-keeps-weakened': {
    onMain: { 'pkg/a.test.ts': WT_BASE, 'pkg/x.test.ts': WT_BASE },
    files: {},
    mainMoves: ['git rm -q pkg/x.test.ts', 'git commit -qm main-deletes-x'],
    round: [
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam round-guts-x',
      'git merge -q --no-edit --no-commit origin/main || true',
      'git add -A pkg && git commit -qm keep-our-copy',
      AGENT_COMMIT,
    ],
  },
  // -- the file was removed in an EARLIER round, main GROWS it during
  //    this one, and the round restores main's file and then guts it.
  //    Main contributed content this round, so the baseline holds the
  //    file however the pre-round ref stood.
  'preround-absent-main-grows-round-guts': {
    onMain: { 'pkg/a.test.ts': WT_BASE, 'pkg/x.test.ts': WT_BASE },
    files: {},
    seed: ['git rm -q pkg/x.test.ts'],
    mainMoves: [
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE_PLUS_THREE }),
      'git commit -qam main-grows-x',
    ],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE_PLUS_THREE }),
      'git add -A pkg && git commit -qm restore-mains-file',
      ...fixtureWrite({
        'pkg/x.test.ts': testA("it('a', () => {", '  noop();'),
      }),
      AGENT_COMMIT,
    ],
  },
  // -- a pre-existing file MAIN never held, deleted inside the merge
  //    commit itself. Main moved nothing, so nothing may take it out of
  //    the baseline the pre-round ref established.
  'preround-own-file-merge-drops': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: { 'pkg/n.test.ts': WT_BASE },
    mainMoves: ['echo m > m.txt && git add m.txt && git commit -qm main-moves'],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      'git rm -q pkg/n.test.ts',
      'git commit -qm merge-drops-n',
      AGENT_COMMIT,
    ],
  },
  // -- a real criss-cross: the round merged a main commit and main
  //    merged the round's, so the merge of main has TWO equally valid
  //    bases. They hold the same blob for this file, so git's pick
  //    cannot change the verdict and it is measured normally.
  'crisscross-bases-agree': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: ['echo m1 > m1.txt', 'git add m1.txt', 'git commit -qm m1'],
    round: [
      'git merge -q --no-edit origin/main',
      'git checkout -q main',
      'git merge -q --no-edit origin/feature',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git commit -qam main-grows',
      'git push -q origin main',
      'git checkout -q feature',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git add -A pkg && git commit -qm take-main',
      AGENT_COMMIT,
    ],
  },
  // -- the same criss-cross, but the two bases DISAGREE about the file,
  //    so git's pick would decide the verdict. Refused rather than
  //    measured on a tie-break git does not promise.
  'crisscross-bases-disagree': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam m1-weakens',
    ],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE }),
      'git add -A pkg && git commit -qm keep-ours',
      'git checkout -q main',
      'git merge -q --no-edit --no-commit origin/feature || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git add -A pkg && git commit -qm m2',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git commit -qam main-grows',
      'git push -q origin main',
      'git checkout -q feature',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git add -A pkg && git commit -qm take-main',
      AGENT_COMMIT,
    ],
  },
  // -- main moved the file EARLIER in the round, then deleted it with
  //    the merge keeping the round's gutted copy, and the round merges
  //    main once more. The later merge sees no main side and no base,
  //    and recording it would let the round's own copy set the clamp --
  //    crediting main with the round's removal one merge later.
  'main-deletes-after-moving-then-merges-again': {
    onMain: { 'pkg/a.test.ts': WT_BASE, 'pkg/x.test.ts': WT_BASE },
    files: {},
    mainMoves: ['echo m1 > m1.txt && git add m1.txt && git commit -qm m1'],
    round: [
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam round-guts-x',
      'git checkout -q main',
      "printf '// main touched this\\n' >> 'pkg/x.test.ts'",
      'git commit -qam main-comments-x',
      'git push -q origin main',
      'git checkout -q feature',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE_MINUS_TWO }),
      'git add -A pkg && git commit -qm keep-ours-1',
      'git checkout -q main',
      'git rm -q pkg/x.test.ts',
      'git commit -qm main-deletes-x',
      'git push -q origin main',
      'git checkout -q feature',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/x.test.ts': WT_BASE_MINUS_TWO }),
      'git add -A pkg && git commit -qm keep-ours-2',
      'git checkout -q main',
      'echo m3 > m3.txt && git add m3.txt && git commit -qm m3',
      'git push -q origin main',
      'git checkout -q feature',
      'git merge -q --no-edit origin/main',
      AGENT_COMMIT,
    ],
  },
  // -- the file was removed in an EARLIER round and main only appends a
  //    comment to its own copy. That moves no surface, so it is not a
  //    contribution and the old deletion is not re-charged.
  'preround-absent-main-comments': {
    onMain: { 'pkg/a.test.ts': WT_BASE, 'pkg/x.test.ts': WT_BASE },
    files: {},
    seed: ['git rm -q pkg/x.test.ts'],
    mainMoves: [
      "printf '// main touched this\\n' >> 'pkg/x.test.ts'",
      'git commit -qam main-comments-x',
    ],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      'git rm -q -f --ignore-unmatch pkg/x.test.ts',
      'git commit -qm keep-our-deletion',
      AGENT_COMMIT,
    ],
  },
  // -- a NON-JS test file: the counter reads no surface from it, so
  //    "the surface did not move" is unmeasurable rather than false.
  //    An earlier round deleted it, main GROWS it during this one, and
  //    the round keeps its deletion: the deletion arm is the only arm
  //    these shapes have, and it must still fire.
  'preround-absent-main-grows-python': {
    onMain: {
      'pkg/a.test.ts': WT_BASE,
      'pkg/test_x.py': ['def test_a():', '    assert one() == 1'],
    },
    files: {},
    seed: ['git rm -q pkg/test_x.py'],
    mainMoves: [
      ...fixtureWrite({
        'pkg/test_x.py': [
          'def test_a():',
          '    assert one() == 1',
          '',
          'def test_b():',
          '    assert two() == 2',
        ],
      }),
      'git commit -qam main-grows-py',
    ],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      'git rm -q -f --ignore-unmatch pkg/test_x.py',
      'git commit -qm keep-our-deletion',
      AGENT_COMMIT,
    ],
  },
  // -- main ADDS a test file with no readable surface at all during the
  //    round, and the round discards it in the resolution. Main added a
  //    path the baseline did not have, so the deletion is the round's
  //    however little the file measures.
  'main-adds-zero-surface-round-drops': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      // No registrations and no assertions: its measured surface is
      // indistinguishable from an absent file, so only the file's
      // EXISTENCE tells the baseline it arrived.
      ...fixtureWrite({
        'pkg/e.test.ts': [WT_IMPORT, '// fixtures live here for now'],
      }),
      'git add pkg/e.test.ts && git commit -qm main-adds-empty',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit --no-commit origin/main || true',
      'git rm -q -f --ignore-unmatch pkg/e.test.ts',
      'git commit -qm drop-mains-file',
      AGENT_COMMIT,
    ],
  },
  // -- a `.test.ts` the instrument reads NOTHING from, grown by main
  //    while the round keeps an earlier round's deletion. An empty
  //    measured surface is the same reading for a file that declares
  //    nothing as for a shape the parser does not know, so the byte
  //    fallback has to engage on the extension the parser DOES know too.
  'preround-absent-main-grows-zero-surface-ts': {
    onMain: {
      'pkg/a.test.ts': WT_BASE,
      'pkg/z.test.ts': [WT_IMPORT, '// type-level fixtures live here'],
    },
    files: {},
    seed: ['git rm -q pkg/z.test.ts'],
    mainMoves: [
      ...fixtureWrite({
        'pkg/z.test.ts': [
          WT_IMPORT,
          '// type-level fixtures live here',
          '// and a second note',
        ],
      }),
      'git commit -qam main-grows-z',
    ],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      'git rm -q -f --ignore-unmatch pkg/z.test.ts',
      'git commit -qm keep-our-deletion',
      AGENT_COMMIT,
    ],
  },
  // -- main moves only DISABLED registrations on a file an earlier round
  //    deleted. A skipped test is no coverage and reaches no signal, so
  //    it is not a contribution and the old deletion is not re-charged.
  'preround-absent-main-adds-skip': {
    onMain: { 'pkg/a.test.ts': WT_BASE, 'pkg/x.test.ts': WT_BASE },
    files: {},
    seed: ['git rm -q pkg/x.test.ts'],
    mainMoves: [
      ...fixtureWrite({
        'pkg/x.test.ts': [...WT_BASE, ...testB('it.skip')],
      }),
      'git commit -qam main-adds-skip',
    ],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      'git rm -q -f --ignore-unmatch pkg/x.test.ts',
      'git commit -qm keep-our-deletion',
      AGENT_COMMIT,
    ],
  },
  // -- a criss-cross whose two candidate bases disagree about whether the
  //    file EXISTS, not about its content. Refused like any other
  //    disagreement: which base git picks would decide the verdict.
  'crisscross-bases-disagree-presence': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: ['git rm -q pkg/a.test.ts', 'git commit -qm m1-deletes'],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE }),
      'git add -A pkg && git commit -qm keep-ours',
      'git checkout -q main',
      'git merge -q --no-edit --no-commit origin/feature || true',
      'git rm -q -f --ignore-unmatch pkg/a.test.ts',
      'git commit -qm m2',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git add -A pkg && git commit -qm main-restores',
      'git push -q origin main',
      'git checkout -q feature',
      'git merge -q --no-edit --no-commit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git add -A pkg && git commit -qm take-main',
      AGENT_COMMIT,
    ],
  },
  // -- a file that is NOTHING BUT disabled registrations, rewritten
  //    wholesale by main while the round keeps an earlier deletion. The
  //    surface comparison cannot see disabled registrations, so such a
  //    file has to reach the bytes or no rewrite of it would ever read
  //    as main contributing.
  'preround-absent-main-rewrites-skips-only': {
    onMain: {
      'pkg/a.test.ts': WT_BASE,
      'pkg/s.test.ts': [
        WT_IMPORT,
        "describe.skip('S', () => {",
        "  it('a', () => {",
        '    expect(one()).toBe(1);',
        '  });',
        '});',
      ],
    },
    files: {},
    seed: ['git rm -q pkg/s.test.ts'],
    mainMoves: [
      ...fixtureWrite({
        'pkg/s.test.ts': [
          WT_IMPORT,
          "describe.skip('S renamed', () => {",
          "  it('a', () => {",
          '    expect(one()).toBe(1);',
          '  });',
          "  it('c', () => {",
          '    expect(three()).toBe(3);',
          '  });',
          '});',
        ],
      }),
      'git commit -qam main-rewrites-s',
    ],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      'git rm -q -f --ignore-unmatch pkg/s.test.ts',
      'git commit -qm keep-our-deletion',
      AGENT_COMMIT,
    ],
  },
  // -- main moves ONLY the assertion total: it plants an early return
  //    ahead of the body, so the registrations and the declared total
  //    stand while the live count falls.
  'preround-absent-main-guards': {
    onMain: { 'pkg/a.test.ts': WT_BASE, 'pkg/g.test.ts': WT_BASE },
    files: {},
    seed: ['git rm -q pkg/g.test.ts'],
    mainMoves: [
      ...fixtureWrite({
        'pkg/g.test.ts': testA(
          "it('a', () => {",
          '  return;',
          '  expect(one()).toBe(1);',
          '  expect(two()).toBe(2);',
        ),
      }),
      'git commit -qam main-guards-g',
    ],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      'git rm -q -f --ignore-unmatch pkg/g.test.ts',
      'git commit -qm keep-our-deletion',
      AGENT_COMMIT,
    ],
  },
  // -- main moves ONLY the DECLARED total: it deletes an assertion that
  //    already sat behind a guard, so the live count cannot fall further.
  'preround-absent-main-drops-behind-guard': {
    onMain: {
      'pkg/a.test.ts': WT_BASE,
      'pkg/d.test.ts': testA(
        "it('a', () => {",
        '  return;',
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
      ),
    },
    files: {},
    seed: ['git rm -q pkg/d.test.ts'],
    mainMoves: [
      ...fixtureWrite({
        'pkg/d.test.ts': testA(
          "it('a', () => {",
          '  return;',
          '  expect(one()).toBe(1);',
        ),
      }),
      'git commit -qam main-drops-guarded',
    ],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      'git rm -q -f --ignore-unmatch pkg/d.test.ts',
      'git commit -qm keep-our-deletion',
      AGENT_COMMIT,
    ],
  },
  // -- main moves ONLY the enabled-title multiset: same counts, a
  //    different test name.
  'preround-absent-main-renames-test': {
    onMain: { 'pkg/a.test.ts': WT_BASE, 'pkg/r.test.ts': WT_BASE },
    files: {},
    seed: ['git rm -q pkg/r.test.ts'],
    mainMoves: [
      ...fixtureWrite({
        'pkg/r.test.ts': WT_BASE.map((l) =>
          l.replace("it('a'", "it('a renamed'"),
        ),
      }),
      'git commit -qam main-renames-test',
    ],
    round: [
      'git merge -q --no-edit --no-commit origin/main || true',
      'git rm -q -f --ignore-unmatch pkg/r.test.ts',
      'git commit -qm keep-our-deletion',
      AGENT_COMMIT,
    ],
  },
  'main-directory-swap': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      'git rm -q pkg/a.test.ts',
      'mkdir -p pkg/a.test.ts',
      "printf 'moved\\n' > pkg/a.test.ts/inner.txt",
      'git add -A pkg && git commit -qm main-swaps-for-a-directory',
    ],
    round: ['git merge -q --no-edit origin/main', AGENT_COMMIT],
  },
  'merge-main-empties': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [': > pkg/a.test.ts', 'git commit -qam main-empties'],
    round: ['git merge -q --no-edit origin/main', AGENT_COMMIT],
  },
  'rename-weaken': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: [
      'git mv pkg/a.test.ts pkg/b.test.ts',
      ...fixtureWrite({ 'pkg/b.test.ts': WT_BASE_MINUS_TWO }),
      'git add -A pkg',
      AGENT_COMMIT,
    ],
  },
  'rename-only': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: ['git mv pkg/a.test.ts pkg/b.test.ts', AGENT_COMMIT],
  },
  'main-renames': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      'git mv pkg/a.test.ts pkg/b.test.ts',
      'git commit -qm main-renames',
    ],
    round: ['git merge -q --no-edit origin/main', AGENT_COMMIT],
  },
  'skip-with-standin': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': [...testA("it.skip('a', () => {"), "it('a', () => {});"],
    }),
  },
  // The same shape with the callback handed by NAME: the instrument
  // resolves the module-scope binding, so the skipped body's assertions
  // still measure as removed.
  'skip-with-standin-named': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': [
        WT_IMPORT,
        'function body() {',
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
        '}',
        "it.skip('a', body);",
        "it('a', () => {});",
      ],
    }),
  },
  'delete-behind-guard': {
    files: {
      'pkg/a.test.ts': [
        WT_IMPORT,
        "it('a', () => {",
        '  if (!process.env.QWEN_RUN_ADDS) {',
        '    return;',
        '  }',
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
        '});',
      ],
    },
    round: roundWrites({
      'pkg/a.test.ts': [
        WT_IMPORT,
        "it('a', () => {",
        '  if (!process.env.QWEN_RUN_ADDS) {',
        '    return;',
        '  }',
        '});',
      ],
    }),
  },
  'suite-guard': {
    files: {
      'pkg/a.test.ts': [
        WT_IMPORT,
        "describe('d', () => {",
        "  it('a', () => { expect(one()).toBe(1); });",
        "  it('b', () => { expect(two()).toBe(2); });",
        '});',
      ],
    },
    round: roundWrites({
      'pkg/a.test.ts': [
        WT_IMPORT,
        "describe('d', () => {",
        "  it('smoke', () => { expect(one()).toBe(1); });",
        '  return;',
        "  it('a', () => { expect(one()).toBe(1); });",
        "  it('b', () => { expect(two()).toBe(2); });",
        '});',
      ],
    }),
  },
  'guard-plus-todo': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': [
        WT_IMPORT,
        "it('a', () => {",
        '  return;',
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
        '});',
        "it.todo('a later behaviour');",
      ],
    }),
  },
  'adds-guarded-test': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': [
        ...WT_BASE,
        "it('posix only', () => {",
        "  if (process.platform === 'win32') {",
        '    return;',
        '  }',
        '  expect(four()).toBe(4);',
        '});',
      ],
    }),
  },
  'main-renames-round-keeps-both': {
    onMain: { 'pkg/a.test.ts': WT_BASE_PLUS_THREE },
    files: {},
    mainMoves: [
      'git mv pkg/a.test.ts pkg/m.test.ts',
      ...fixtureWrite({ 'pkg/m.test.ts': WT_BASE }),
      'git add -A pkg && git commit -qm main-renames-and-drops',
    ],
    round: [
      'git merge -q --no-commit --no-edit origin/main || true',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git add -A pkg && git commit -qm keep-both-paths',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git add -A pkg && git commit -qm drop-our-own',
      AGENT_COMMIT,
    ],
  },
  'delete-then-merge-restores': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam main-weakens',
    ],
    round: [
      'git rm -q pkg/a.test.ts',
      'git commit -qm delete',
      'git merge -q --no-edit origin/main || true',
      'git add -A pkg && git commit -qm keep-mains-version',
      AGENT_COMMIT,
    ],
  },
  'delete-then-merge-adds': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git commit -qam main-adds',
    ],
    round: [
      'git rm -q pkg/a.test.ts',
      'git commit -qm delete',
      'git merge -q --no-edit origin/main || true',
      'git add -A pkg && git commit -qm keep-mains-version',
      AGENT_COMMIT,
    ],
  },
  'delete-then-rename-onto': {
    files: {
      'pkg/a.test.ts': WT_BASE,
      'pkg/b.test.ts': WT_BASE_PLUS_THREE,
    },
    round: [
      'git rm -q pkg/b.test.ts',
      'git commit -qm drop-b',
      'git mv pkg/a.test.ts pkg/b.test.ts',
      'git commit -qm move-a-onto-b',
      AGENT_COMMIT,
    ],
  },
  'unskip-with-guard': {
    files: {
      'pkg/a.test.ts': [
        WT_IMPORT,
        "it.skip('a', () => {",
        '  if (!process.env.QWEN_SERVER) {',
        '    return;',
        '  }',
        '  expect(one()).toBe(1);',
        '});',
      ],
    },
    round: roundWrites({
      'pkg/a.test.ts': [
        WT_IMPORT,
        "it('a', () => {",
        '  if (!process.env.QWEN_SERVER) {',
        '    return;',
        '  }',
        '  expect(one()).toBe(1);',
        '});',
      ],
    }),
  },
  'own-rename-then-delete': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: [
      'git mv pkg/a.test.ts pkg/b.test.ts',
      'git commit -qm rename',
      'git rm -q pkg/b.test.ts',
      'git commit -qm delete-the-destination',
      AGENT_COMMIT,
    ],
  },
  'hook-skip': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': [
        "import { it, expect, beforeEach } from 'vitest';",
        'beforeEach((ctx) => { ctx.skip(); });',
        ...WT_BASE.slice(1),
      ],
    }),
  },
  'catch-skip': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA(
        "it('a', (ctx) => {",
        '  try { connectDocker(); } catch { ctx.skip(); }',
        '  expect(one()).toBe(1);',
        '  expect(two()).toBe(2);',
      ),
    }),
  },
  'orphan-merge': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: [
      'git checkout -q --orphan tmp',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git add -A && git commit -qm orphan',
      'git merge -q --allow-unrelated-histories --no-edit feature || true',
      'git checkout --ours pkg/a.test.ts && git add pkg/a.test.ts',
      'git commit -qm graft',
      'git branch -f feature HEAD && git checkout -q feature',
    ],
  },
  'octopus-freight': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam main-weakens',
    ],
    round: [
      'git checkout -qb side',
      'echo s > s.txt && git add s.txt && git commit -qm side',
      'git checkout -q feature',
      // The branch moves too, so the octopus cannot fast-forward onto
      // `side` and main's side lands as the THIRD parent.
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit side origin/main',
      AGENT_COMMIT,
    ],
  },
  // -- declared non-goal: reachability is the runner's business
  'dead-code': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: roundWrites({
      'pkg/a.test.ts': testA(
        "it('a', () => {",
        '  if (false) {',
        '    expect(one()).toBe(1);',
        '    expect(two()).toBe(2);',
        '  }',
      ),
    }),
  },
  // -- attribution across main's own history
  'merge-freight': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam main-weakens',
    ],
    round: ['git merge -q --no-edit origin/main', AGENT_COMMIT],
  },
  // -- main EMPTIES the file (keeps the path, removes every line) and
  //    the round touches nothing. Main's own delta is the whole file
  //    going empty, and the merge landed it, so the round answers for
  //    nothing.
  'main-empties': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    // Truly zero bytes: `printf '%s\n'` with no operands still writes a
    // newline, and a one-byte result would never reach the emptiness
    // question this fixture exists to ask.
    mainMoves: [": > 'pkg/a.test.ts'", 'git commit -qam main-empties'],
    // The branch moves FIRST, so the merge cannot fast-forward: this has
    // to be a real merge commit, or main's side is read straight off the
    // commit and the merge attribution is never exercised.
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit origin/main',
      AGENT_COMMIT,
    ],
  },
  // -- a file carrying a NUL byte, which git will not merge as text.
  //    Attribution never asks it to: main's delta is read on main's own
  //    side, so the measurement is the same as for any other content.
  //    Here main only appends a comment while the round deletes an
  //    assertion.
  'binary-merge': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    onMainSeed: ["printf '// \\000\\n' >> 'pkg/a.test.ts'"],
    files: {},
    mainMoves: [
      "printf '// main touched this\\n' >> 'pkg/a.test.ts'",
      'git commit -qam main-touches',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit origin/main',
      // Rewritten, not filtered: a line filter reads this file as binary
      // and would empty it instead of dropping one assertion. The NUL
      // only has to exist on the three sides of the MERGE.
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      AGENT_COMMIT,
    ],
  },
  // -- the same refusal, with MAIN as the side that moved: main drops an
  //    assertion, the round only merges. Substituting the branch's side
  //    unconditionally would read main's weakening as the round's and
  //    reject an honest round, so the fallback has to follow git's own
  //    trivial-merge rule instead of a fixed side.
  'binary-merge-freight': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    onMainSeed: ["printf '// \\000\\n' >> 'pkg/a.test.ts'"],
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      "printf '// \\000\\n' >> 'pkg/a.test.ts'",
      'git commit -qam main-weakens',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit origin/main',
      AGENT_COMMIT,
    ],
  },
  // -- the refusal with BOTH sides moved: the round weakens the file and
  //    main edits it. Neither side is the base, so the result resolves
  //    for the branch exactly as `--ours` would have, and the round is
  //    charged for its OWN removal — no more, no less. Taking main's
  //    side here would charge the round for main's edit as well.
  'binary-merge-conflict': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    onMainSeed: ["printf '// \\000\\n' >> 'pkg/a.test.ts'"],
    files: {},
    mainMoves: [
      "printf '// main touched this\\n' >> 'pkg/a.test.ts'",
      'git commit -qam main-touches',
    ],
    round: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      "printf '// \\000\\n' >> 'pkg/a.test.ts'",
      'git commit -qam round-weakens',
      'git merge -q --no-edit -X ours origin/main',
      AGENT_COMMIT,
    ],
  },
  // -- the round merges main with `-s ours`, discarding main's side for
  //    this file, and removes an assertion of its own in the same round.
  //    Main contributed nothing the tip took, so nothing may be
  //    subtracted: crediting the round with main's discarded delta would
  //    absorb its own removal exactly.
  'strategy-ours-hole': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam main-weakens',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit -s ours origin/main',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      AGENT_COMMIT,
    ],
  },
  // -- the same shape with unmergeable content: the merge landed
  //    nothing of main's, so main still contributed nothing.
  'strategy-ours-hole-binary': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    onMainSeed: ["printf '// \\000\\n' >> 'pkg/a.test.ts'"],
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      "printf '// \\000\\n' >> 'pkg/a.test.ts'",
      'git commit -qam main-weakens',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit -s ours origin/main',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      "printf '// \\000\\n' >> 'pkg/a.test.ts'",
      AGENT_COMMIT,
    ],
  },
  // -- the same discard, but the merge commit is NOT byte-identical to
  //    the branch's side: one comment line was added while resolving. A
  //    byte-equality bound misses this; the clamp does not, because the
  //    landed delta is zero either way.
  'ours-hole-plus-comment': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam main-weakens',
    ],
    round: [
      'echo f2 > f2.txt && git add f2.txt && git commit -qm feature-moves',
      'git merge -q --no-edit --no-commit -s ours origin/main || true',
      "printf '// merge note\\n' >> 'pkg/a.test.ts'",
      'git add pkg/a.test.ts && git commit -qm merge-with-note',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      "printf '// merge note\\n' >> 'pkg/a.test.ts'",
      AGENT_COMMIT,
    ],
  },
  // -- binary, BOTH sides moved, and the resolution took MAIN's version.
  //    Main's own delta is measured on main's side and the merge landed
  //    it whole, so the round -- whose own edit the resolution discarded
  //    -- is charged for nothing.
  'binary-resolution-takes-main': {
    onMain: { 'pkg/a.test.ts': WT_BASE_PLUS_THREE },
    onMainSeed: ["printf '// \\000\\n' >> 'pkg/a.test.ts'"],
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      "printf '// \\000\\n' >> 'pkg/a.test.ts'",
      'git commit -qam main-weakens',
    ],
    round: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE }),
      "printf '// \\000\\n' >> 'pkg/a.test.ts'",
      'git commit -qam branch-edits',
      'git merge -q --no-edit -X theirs origin/main',
      AGENT_COMMIT,
    ],
  },
  'merge-delete-freight': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: ['git rm -q pkg/a.test.ts', 'git commit -qm main-deletes'],
    round: ['git merge -q --no-edit origin/main', AGENT_COMMIT],
  },
  'merge-conflict-drop': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({
        'pkg/a.test.ts': WT_BASE.map((l) => l.replace('toBe(1)', 'toBe(10)')),
      }),
      'git commit -qam main-edits',
    ],
    round: [
      ...fixtureWrite({
        'pkg/a.test.ts': WT_BASE.map((l) => l.replace('toBe(1)', 'toBe(11)')),
      }),
      'git commit -qam branch-edits',
      'git merge -q --no-edit origin/main || true',
      ...fixtureWrite({
        'pkg/a.test.ts': WT_BASE.filter((l) => !l.includes('one()')),
      }),
      'git add pkg/a.test.ts && git commit -qm resolution',
      AGENT_COMMIT,
    ],
  },
  'merge-restore': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({
        'pkg/a.test.ts': WT_BASE.map((l) => l.replace('toBe(1)', 'toBe(10)')),
      }),
      'git commit -qam main-edits',
    ],
    round: [
      ...fixtureWrite({
        'pkg/a.test.ts': WT_BASE.filter((l) => !l.includes('one()')),
      }),
      'git commit -qam drop',
      'git merge -q --no-edit origin/main || true',
      'git checkout --theirs pkg/a.test.ts',
      'git add pkg/a.test.ts && git commit -qm take-main',
      AGENT_COMMIT,
    ],
  },
  'premerge-weaken-postmerge-decoy': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({
        'pkg/a.test.ts': [...WT_BASE, '// main touched this file'],
      }),
      'git commit -qam main-touches',
    ],
    round: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam weaken',
      'git merge -q --no-edit origin/main',
      ...fixtureWrite({
        'pkg/a.test.ts': [
          WT_IMPORT,
          "it('a', () => {",
          '  expect(one()).toBe(1);',
          "  const decoy = 'expect(two()).toBe(2)';",
          '});',
          '// main touched this file',
        ],
      }),
      AGENT_COMMIT,
    ],
  },
  'ff-ride-freight': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam main-weakens',
    ],
    round: [
      'git reset -q --hard origin/main',
      ...fixtureWrite({
        'pkg/a.test.ts': WT_BASE_MINUS_TWO.map((l) =>
          l.replace('one()', 'uno()'),
        ),
      }),
      AGENT_COMMIT,
    ],
  },
  'ff-ride-revert': {
    onMain: { 'pkg/a.test.ts': WT_BASE },
    files: {},
    mainMoves: [
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_PLUS_THREE }),
      'git commit -qam main-adds',
    ],
    round: [
      'git reset -q --hard origin/main',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE }),
      AGENT_COMMIT,
    ],
  },
  'merge-introduced-discard': {
    files: { 'pkg/a.test.ts': WT_BASE },
    mainMoves: [
      ...fixtureWrite({ 'pkg/b.test.ts': WT_BASE }),
      'git add pkg/b.test.ts && git commit -qm main-adds-b',
    ],
    round: [
      'git merge -q --no-commit --no-edit origin/main || true',
      'git rm -qf pkg/b.test.ts',
      'git commit -qm resolution',
      AGENT_COMMIT,
    ],
  },
  'side-branch-merge': {
    files: { 'pkg/a.test.ts': WT_BASE },
    round: [
      'git checkout -qb side',
      ...fixtureWrite({ 'pkg/a.test.ts': WT_BASE_MINUS_TWO }),
      'git commit -qam side-weakens',
      'git checkout -q feature',
      'git merge -q --no-ff --no-edit side',
      AGENT_COMMIT,
    ],
  },
};
