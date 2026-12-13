/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { hasBashMapfile } from './qwen-autofix-fixtures.js';
import { runGate } from './qwen-autofix-verification-fixtures.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { arePermissionBitsEnforced } from '../../packages/serve/src/support/test-utils/permission-bits.js';

describe('review verification gate: baseline A/B on deterministic rejection', () => {
  it('charges a failure to the round when the baseline is green', () => {
    const r = runGate({ failAt: ['feature'] });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('outcome=failed');
    expect(r.outputs).toContain('retryable=true');
    // The repair agent's only warning that dist/ now holds baseline-built
    // artifacts — dropped, it burns its budget on phantom dist-consuming
    // failures.
    expect(r.rejection).toContain('run npm run build before typecheck/tests');
    expect(r.outputs).not.toContain('preexisting=true');
    // The A/B genuinely ran — the verdict is measured, not assumed.
    expect(r.stdout).toContain('Baseline A/B');
    expect(r.rejection).not.toContain('pre-existing');
    // The tree is back on the branch for anything that reads it afterwards.
    expect(r.headAfter).toBe('feature');
  });

  it('reports pre-existing only on a matching failure signature, with the baseline transcript as evidence', () => {
    const r = runGate({ failAt: ['feature', 'origin/feature'] });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('outcome=failed');
    expect(r.outputs).toContain('preexisting=true');
    // retryable stays unset: the repair step keys on it and must not run.
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.rejection).toContain('pre-existing');
    expect(r.rejection).toContain('base update (merge main)');
    // The baseline leg's own transcript is the ONLY proof behind the
    // verdict — it must reach the rejection document.
    expect(r.rejection).toContain(`stub build FAILED at ${r.baselineSha}`);
    // No repair runs for a pre-existing failure — the dist/ steering note
    // is for the repair agent and stays out of this document.
    expect(r.rejection).not.toContain(
      'run npm run build before typecheck/tests',
    );
    expect(r.headAfter).toBe('feature');
  });

  it('charges the round when the codes match but the messages differ', () => {
    // Identity is file + code + MESSAGE: common codes (TS2339) collide
    // across unrelated defects in one file, and a code-only signature would
    // skip a repair that could have produced a green fix.
    const r = runGate({
      failAt: ['feature', 'origin/feature'],
      baselineMsg: 'an entirely different defect',
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
    expect(r.stdout).toContain('DIFFERENT reason');
  });

  it('crashes verdict-less when the baseline leg breaks the restore (retry, not handoff)', () => {
    // The baseline run recreates (untracked) a file the branch tracks
    // (`git restore -- .` touches tracked files only), so the checkout back
    // refuses — the tree can no longer be trusted, and the repair must not
    // run in it (its commit would orphan on the detached baseline). But a
    // transient git-state failure is NOT a verdict either: a plain
    // outcome=failed is an EVALUATED rejection — the watermark advances and
    // the item is handed off for good. The gate therefore leaves outcome
    // UNSET (the report's gate-crashed path retries next scan) while still
    // writing the detail document so the crash comment explains itself.
    const r = runGate({
      failAt: ['feature', 'origin/feature'],
      restoreClash: true,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).not.toContain('outcome=');
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
    expect(r.stdout).toContain('could not restore the verification tree');
    expect(r.rejection).toContain('could not restore the verification tree');
  });

  it('short-circuits before the detach when the head has no failure identity', () => {
    // vite/esbuild/crash failures carry no tsc diagnostic: an empty head
    // signature fails closed REGARDLESS of the baseline, so the gate must
    // decide before paying the detach + full baseline re-run + restore.
    const r = runGate({ failAt: ['feature'], noIdentity: true });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
    expect(r.stdout).toContain('no failure identity in the head transcript');
    expect(r.stdout).not.toContain('Baseline A/B');
  });

  it('discards tracked build dirt so a real verdict survives the restore', () => {
    // The baseline build REWRITES a tracked file (the settings-schema
    // shape): without the pre-checkout `git restore -- .` the restore
    // refuses and a clean pre-existing verdict degrades into the
    // verdict-less crash.
    const r = runGate({
      failAt: ['feature', 'origin/feature'],
      trackedDirt: true,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('preexisting=true');
    expect(r.stdout).not.toContain('could not restore the verification tree');
  });

  it('caps the LONG-preamble (pre-existing) rejection under the render window', () => {
    // The short-preamble flood is pinned above; the pre-existing path adds
    // ~490 bytes of preamble, and the ${#preamble} subtraction is what
    // keeps THIS document under the cap — a constant would pass the short
    // case and truncate this one's closing fence.
    const r = runGate({
      failAt: ['feature', 'origin/feature'],
      hugeFail: true,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('preexisting=true');
    expect(r.rejection.length).toBeLessThanOrEqual(3900);
    expect(r.rejection.endsWith('````\n')).toBe(true);
  });

  it('keeps the full message past the first n (the bracket class ate it)', () => {
    // In an ERE bracket expression `\` is literal, so the earlier
    // `[^\n]*` meant "neither backslash nor the letter n" and truncated
    // every message at its first 'n' — collapsing "Cannot find module
    // './foo'" and "'./bar'" into one signature and skipping the only
    // repair that could fix the round-caused one. `.*` keeps the message.
    const r = runGate({
      failAt: ['feature', 'origin/feature'],
      headMsg: "Cannot find module './foo'",
      baselineMsg: "Cannot find module './bar'",
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
  });

  it('charges the round when it ADDS a diagnostic to a failing baseline', () => {
    // Pre-existing means the round's failing set is a SUBSET of the
    // baseline's: sharing one signature with the baseline while adding
    // another is a round-caused failure the repair can still fix — an
    // intersection test labeled it pre-existing and skipped the repair.
    const r = runGate({
      failAt: ['feature', 'origin/feature'],
      extraRoundDiag: true,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
  });

  it('reports pre-existing when the baseline fails with a SUPERSET of the round signatures', () => {
    // The other arm of the subset semantics: every failing signature of
    // the round also fails at the baseline, which ADDITIONALLY carries a
    // baseline-only diagnostic. Still pre-existing — the repair may only
    // amend the round's fix, so the extra baseline diagnostic is equally
    // beyond its reach. A set-equality comparator instead of the subset
    // check would flip this round to retryable.
    const r = runGate({
      failAt: ['feature', 'origin/feature'],
      extraBaselineDiag: true,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('preexisting=true');
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.rejection).toContain('pre-existing');
    expect(r.headAfter).toBe('feature');
  });

  it('charges the round when the baseline fails for a DIFFERENT reason', () => {
    // A nonzero baseline is not identity: reason A there, reason B here —
    // reducing both to rc=1 would skip the only repair allowed to fix B.
    const r = runGate({
      failAt: ['feature', 'origin/feature'],
      baselineCode: '8888',
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
    expect(r.stdout).toContain('DIFFERENT reason');
    // The same repair handoff as the green path — the dist/ warning must
    // seed this rejection too.
    expect(r.rejection).toContain('run npm run build before typecheck/tests');
  });

  it('charges the round when the baseline fails without a failure identity', () => {
    // Mirror of the head-side noIdentity shape on the other leg: the
    // baseline crashes vite/esbuild-style with no tsc diagnostic, so its
    // signature is empty and identity cannot be established — fail
    // closed and charge the round, with the same repair handoff (and
    // dist/ note) as the sibling retryable exits.
    const r = runGate({
      failAt: ['feature', 'origin/feature'],
      baselineNoIdentity: true,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
    expect(r.stdout).toContain('DIFFERENT reason');
    expect(r.rejection).toContain('run npm run build before typecheck/tests');
  });

  it('seeds the dist-rebuild warning when the signature comparison itself fails', () => {
    // comm failing (SIGPIPE under pipefail, an infrastructure hiccup)
    // takes the same retryable handoff as the green/different-signature
    // exits — without the note the repair agent trusts baseline-built
    // dist/ and chases phantom dist-consuming failures.
    const r = runGate({
      failAt: ['feature', 'origin/feature'],
      commFail: true,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
    expect(r.rejection).toContain('run npm run build before typecheck/tests');
    // Like its sibling exits, this one names its verdict — an oncall must
    // distinguish "the comparison itself failed" from "baseline is green"
    // without re-running the A/B.
    expect(r.rejection).toContain('signature comparison failed');
    expect(r.headAfter).toBe('feature');
  });

  it('gates every mapfile-crossing runGate flow on the host probe', () => {
    // These flows run the REAL script past the bite section's
    // unconditional top-level `mapfile -d ''`: on a bash without mapfile
    // (macOS ships 3.2) the spawn dies there with exit 127 before the
    // semantics under test can execute, so each carries the host gate.
    // Two siblings a main merge added went ungated and turned the revived
    // macOS lane red; the pin keeps a dropped gate from doing it again.
    const self = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    for (const [title, guard] of [
      ['keeps the green path intact', '!hasBashMapfile'],
      [
        'rejects a conflict verdict whose round completed as fixed',
        '!hasBashMapfile',
      ],
      [
        'locks the runner file-command backing files against env plants',
        // Its read-only lock also needs permission bits to bind.
        '!hasBashMapfile || !arePermissionBitsEnforced()',
      ],
    ]) {
      const exact = guard.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(self).toMatch(
        // However Prettier wraps the guard.
        new RegExp(`it\\.skipIf\\(\\s*${exact},?\\s*\\)\\(\\s*'${title}'`),
      );
    }
  });

  it.skipIf(!hasBashMapfile)('keeps the green path intact', () => {
    const r = runGate({ failAt: [] });
    expect(r.status).toBe(0);
    expect(r.outputs).toContain('outcome=fixed');
    expect(r.outputs).not.toContain('preexisting');
  });

  it('keeps the failure text in the evidence window past a chatty green baseline', () => {
    const r = runGate({ failAt: ['feature'], noisySuccess: true });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('retryable=true');
    expect(r.rejection).toContain('stub build FAILED');
  });

  it('keeps the closing fence when the failure saturates the evidence window', () => {
    // The report renders head -c 3900 of the FINISHED document; reject_fix
    // sizes its own tail against the preamble so the closing fence survives
    // even when the captured failure dwarfs the window. A future preamble
    // or constant change that breaks the invariant fails here, not in a
    // posted comment.
    const r = runGate({ failAt: ['feature'], hugeFail: true });
    expect(r.status).toBe(1);
    expect(r.rejection.length).toBeLessThanOrEqual(3900);
    expect(r.rejection.endsWith('````\n')).toBe(true);
    expect(r.rejection).toContain('root cause marker line');
  });

  it('never A/Bs a check with no round commit to remove', () => {
    const r = runGate({
      agentCommit: false,
      touchCore: true,
      failAt: ['feature'],
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
    expect(r.stdout).not.toContain('Baseline A/B');
  });

  it('classifies an unchanged branch by its verdict files (handoff contract)', () => {
    // The no-commit decision table, in the gate's own precedence order: a
    // handoff outranks a co-written no-action verdict (a BLOCKED stop must
    // not close silently as "no changes needed"), failure.md keeps the crash
    // classification, and a 0-byte handoff.md is not a verdict — the same
    // non-empty convention the runner's missing() helper applies.
    const handoff = runGate({
      agentCommit: false,
      workdirFiles: { 'handoff.md': 'needs a maintainer decision\n' },
    });
    expect(handoff.status).toBe(0);
    expect(handoff.outputs).toContain('outcome=handoff');

    const handoffBeatsNoAction = runGate({
      agentCommit: false,
      workdirFiles: {
        'handoff.md': 'needs a maintainer decision\n',
        'no-action.md': 'nothing to change\n',
      },
    });
    expect(handoffBeatsNoAction.status).toBe(0);
    expect(handoffBeatsNoAction.outputs).toContain('outcome=handoff');

    const failureBeatsHandoff = runGate({
      agentCommit: false,
      workdirFiles: {
        'handoff.md': 'needs a maintainer decision\n',
        'failure.md': 'crashed before finishing\n',
      },
    });
    expect(failureBeatsHandoff.status).toBe(1);
    expect(failureBeatsHandoff.outputs).toContain('outcome=failed');

    const emptyHandoff = runGate({
      agentCommit: false,
      workdirFiles: { 'handoff.md': '' },
    });
    expect(emptyHandoff.status).toBe(1);
    expect(emptyHandoff.outputs).toContain('outcome=failed');

    const noAction = runGate({
      agentCommit: false,
      workdirFiles: { 'no-action.md': 'nothing to change\n' },
    });
    expect(noAction.status).toBe(0);
    expect(noAction.outputs).toContain('outcome=noop');

    const nothing = runGate({ agentCommit: false, workdirFiles: {} });
    expect(nothing.status).toBe(1);
    expect(nothing.outputs).toContain('outcome=failed');

    // Pins the guard's committed-side clause: with a round commit present,
    // the no-commit handoff branch must NOT fire — the round is a brake
    // VIOLATION (the brake says commit nothing), classified
    // outcome=committed_handoff before the structural checks. Falling
    // through to them would reject retryable, and the repair pass deletes
    // handoff.md and may commit again against the brake. Deleting the
    // committed-side guard flips this to outcome=handoff, skipping every
    // structural check on the committed diff; routing it through the checks
    // instead flips it to outcome=failed with retryable left unset ONLY if
    // the fixture trips nothing — the shape this pin exists to prevent.
    const committedWithHandoff = runGate({
      agentCommit: true,
      workdirFiles: { 'handoff.md': 'needs a maintainer decision\n' },
    });
    expect(committedWithHandoff.status).toBe(1);
    expect(committedWithHandoff.outputs).toContain('outcome=committed_handoff');
    expect(committedWithHandoff.outputs).not.toContain('outcome=handoff');
    expect(committedWithHandoff.outputs).not.toContain('retryable');

    // The handoff note is agent-written and lands in the privileged job's
    // step log: a line-start `::` would parse as a workflow command, so the
    // gate neutralizes it. Pin the mutation — removing the sed must fail.
    const neutralized = runGate({
      agentCommit: false,
      workdirFiles: { 'handoff.md': '::error::forged\n' },
    });
    expect(neutralized.status).toBe(0);
    expect(neutralized.outputs).toContain('outcome=handoff');
    expect(neutralized.stdout).toContain(';;error;;forged');
    expect(neutralized.stdout).not.toContain('::error::forged');
    // Eight runGate arms, each a fixture repo plus a full gate-script
    // replay under bash — this outgrows vitest's 5s default on slow runners
    // (it timed out at ~6.4s on the PR head), so it runs on the suite
    // ceiling in scripts/tests/vitest.config.ts rather than a per-test one.
  });

  it('rejects a handoff written over a dirty workspace, non-retryably', () => {
    // A handoff claims the round deliberately changed NOTHING; dirt beside
    // it is a brake-violating partial patch that would otherwise be
    // reported as a clean stop and die silently with the runner. Both dirt
    // shapes matter: the ref-level commit diff is blind to uncommitted
    // tracked edits AND untracked files.
    for (const dirtyTree of ['tracked', 'untracked']) {
      const r = runGate({
        agentCommit: false,
        dirtyTree,
        workdirFiles: { 'handoff.md': 'needs a maintainer decision\n' },
      });
      expect(r.status).toBe(1);
      // Its OWN outcome, not plain failed: the report step gives the brake
      // violation an honest headline instead of dressing it as a failed
      // fix or a stale-base retry promise.
      expect(r.outputs).toContain('outcome=dirty_handoff');
      expect(r.outputs).not.toContain('outcome=failed');
      expect(r.outputs).not.toContain('outcome=handoff');
      // The rejection must stay non-retryable: retryable=true engages the
      // repair pass, which deletes handoff.md and may commit against the
      // brake's stop.
      expect(r.outputs).not.toContain('retryable=true');
    }

    // Without handoff.md the dirt still takes the ordinary dirty assert —
    // retryable, so the new guard has not swallowed that path.
    const dirtWithoutHandoff = runGate({
      agentCommit: false,
      dirtyTree: 'tracked',
      workdirFiles: {},
    });
    expect(dirtWithoutHandoff.status).toBe(1);
    expect(dirtWithoutHandoff.outputs).toContain('retryable=true');
    expect(dirtWithoutHandoff.outputs).not.toContain('outcome=handoff');
  });

  it('classifies a no-commit handoff before the structural checks', () => {
    // The growth brake fires on red, non-converging PRs — exactly the
    // diffs that trip the structural pre-checks (a stale schema here). A
    // compliant handoff commits nothing, so classifying it AFTER those
    // checks would let the stale schema reject the round as retryable and
    // engage the repair pass — committing after the brake said commit
    // nothing.
    const r = runGate({
      agentCommit: false,
      schemaFail: true,
      workdirFiles: { 'handoff.md': 'needs a maintainer decision\n' },
    });
    expect(r.status).toBe(0);
    expect(r.outputs).toContain('outcome=handoff');
    expect(r.outputs).not.toContain('retryable=true');
  });

  it('never A/Bs the dist-coupled and stdin-fed checks', () => {
    // schema (round-built core dist), contracts (drained stdin), and now
    // typecheck (sdk-typescript resolves core d.ts from dist) are exempt.
    for (const opts of [{ schemaFail: true }, { typecheckFail: true }]) {
      const r = runGate(opts);
      expect(r.status).toBe(1);
      expect(r.outputs).toContain('retryable=true');
      expect(r.outputs).not.toContain('preexisting=true');
      expect(r.stdout).not.toContain('Baseline A/B');
    }
  });

  it('never A/Bs package tests (dist-resolving dependencies)', () => {
    const r = runGate({ addWorkspace: true });
    expect(r.status).toBe(1);
    expect(r.rejection).toContain('tests failed in packages/newpkg');
    expect(r.outputs).toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
    expect(r.stdout).not.toContain('Baseline A/B');
  });

  // Growth-audit rounds (the counting window is over its growth budget) must
  // carry the audit's machine-readable verdict — the audit IS the round's
  // judgment of the over-budget approach, and a round that skipped it must
  // not push (the rubber-stamp hole by absence). Rejection is NON-retryable:
  // a malformed verdict is agent misbehavior, not a build problem, so the
  // repair pass must never be invoked.
  const validAuditJson = JSON.stringify({
    verdict: 'sound',
    kiss: { result: 'pass', simpler_alternative: null },
    minimal_change: { result: 'pass', untraceable_hunks: [] },
    rationale: 'every hunk traces to a finding',
  });
  const driftAuditJson = JSON.stringify({
    verdict: 'drift',
    kiss: { result: 'fail', simpler_alternative: 'drop the guard stack' },
    minimal_change: { result: 'pass', untraceable_hunks: [] },
    rationale: 'the kiss axis fails',
  });
  const conflictAuditJson = JSON.stringify({
    verdict: 'conflict',
    kiss: { result: 'pass', simpler_alternative: null },
    minimal_change: { result: 'pass', untraceable_hunks: [] },
    rationale: 'two defensible directions',
  });

  it('rejects a growth-audit round that skipped the audit, non-retryably', () => {
    const r = runGate({ kissAudit: true });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('outcome=failed');
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
    // No verdict reached the gate, so none may reach the report either.
    expect(r.outputs).not.toContain('audit_verdict=');
    expect(r.rejection).toContain(
      'growth-audit round missing a valid growth-audit.json verdict',
    );
    // Rejected at the head of the check section, before any check ran.
    expect(r.stdout).not.toContain('Baseline A/B');
  });

  it('rejects a verdict-less audit round even on the no-commit path', () => {
    // Behavioral proof of the ordering the indexOf pin asserts: the verdict
    // gate sits BEFORE the no-commit/no-op exits, so an audit round whose
    // agent produced no commit still needs the artifact — a new early exit
    // added above the verdict gate would let this round escape it.
    const r = runGate({ kissAudit: true, agentCommit: false });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('outcome=failed');
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.outputs).not.toContain('audit_verdict=');
    expect(r.rejection).toContain(
      'growth-audit round missing a valid growth-audit.json verdict',
    );
  });

  it('rejects a malformed growth-audit verdict the same way (non-retryable)', () => {
    // A verdict value outside the taxonomy…
    let r = runGate({
      kissAudit: true,
      auditJson: JSON.stringify({
        verdict: 'shrug',
        kiss: { result: 'pass' },
        minimal_change: { result: 'pass' },
      }),
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('outcome=failed');
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.outputs).not.toContain('audit_verdict=');
    expect(r.rejection).toContain(
      'growth-audit round missing a valid growth-audit.json verdict',
    );
    // …and a canonical verdict missing one axis result are both inert.
    r = runGate({
      kissAudit: true,
      auditJson: JSON.stringify({
        verdict: 'drift',
        minimal_change: { result: 'pass' },
      }),
    });
    expect(r.status).toBe(1);
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.outputs).not.toContain('audit_verdict=');
  });

  it('passes a growth-audit round carrying a valid verdict and proceeds to the checks', () => {
    // A valid verdict lets the round PROCEED: the deterministic checks run
    // and their own rejection (a stubbed red build) is what ends the round —
    // retryable, unlike the verdict rejection. The all-green audit
    // composition (valid verdict + green checks → outcome=fixed) is NOT
    // executed anywhere: the green path runs into the bite section, whose
    // mapfile needs bash >= 4 (the macOS system bash is 3.2). That gap is
    // acceptable: the gate script references KISS_AUDIT/AUDIT_VERDICT only
    // inside the verdict-gate block, so past it an audit round is
    // structurally identical to a non-audit round ('keeps the green path
    // intact' covers that shape with kissAudit unset).
    // failAt terminates the run before the bite section for the same
    // bash-version reason.
    const r = runGate({
      kissAudit: true,
      auditJson: validAuditJson,
      failAt: ['feature'],
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('growth-audit verdict: sound');
    expect(r.stdout).not.toContain(
      'growth-audit round missing a valid growth-audit.json verdict',
    );
    // The gate-validated verdict is surfaced for the report — the TOCTOU
    // guard: the report consumes THIS, never a re-read of the file.
    expect(r.outputs).toContain('audit_verdict=sound');
    // The round was charged for the BUILD, on the retryable path — proof it
    // cleared the verdict gate and reached the deterministic checks.
    expect(r.outputs).toContain('outcome=failed');
    expect(r.outputs).toContain('retryable=true');
    expect(r.rejection).toContain('stub build FAILED');
  });

  it('surfaces the conflict verdict before the failure.md exit ends the round', () => {
    // The composition the conflict park lives on: a BLOCKED conflict round
    // stops via failure.md, and the verdict gate sits ABOVE that exit — so
    // audit_verdict reaches GITHUB_OUTPUT before outcome=failed. A gate
    // ordered after the exit surfaces nothing, the trail marker never posts,
    // and the idempotent park never engages.
    const r = runGate({
      kissAudit: true,
      auditJson: conflictAuditJson,
      failureMd: 'conflict handoff\n',
      // No commit: a conflict round stops BLOCKED before editing; the
      // committed shape is its own rejection test below.
      agentCommit: false,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('audit_verdict=conflict');
    expect(r.stdout).toContain('growth-audit verdict: conflict');
    expect(r.outputs).toContain('outcome=failed');
    expect(r.outputs).not.toContain('retryable=true');
  });

  it('rejects a verdict-less audit round even when failure.md is present', () => {
    // Ordering proof for the failure.md side: the verdict gate runs BEFORE
    // the failure.md early-exits, so an audit round that stopped without
    // the artifact takes the verdict rejection (non-retryable), not the
    // plain abort exit.
    const r = runGate({ kissAudit: true, failureMd: 'blocked\n' });
    expect(r.status).toBe(1);
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.outputs).not.toContain('audit_verdict=');
    expect(r.rejection).toContain(
      'growth-audit round missing a valid growth-audit.json verdict',
    );
  });

  it('passes a drift verdict end-to-end and proceeds to the checks', () => {
    // Sound is not the only verdict that must clear the gate: drift has to
    // surface as drift — a mutation reporting every verdict as sound would
    // skip the simplify-first routing (the conflict end-to-end shape is
    // the failure.md case above).
    const r = runGate({
      kissAudit: true,
      auditJson: driftAuditJson,
      failAt: ['feature'],
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('growth-audit verdict: drift');
    expect(r.outputs).toContain('audit_verdict=drift');
    expect(r.outputs).toContain('retryable=true');
  });

  it('strips the runner output channel from the branch checks', () => {
    // The stubbed build tries to append a forged audit_verdict=sound
    // (step outputs are last-write-wins): the gate strips GITHUB_OUTPUT
    // from the check subprocesses, so the forge branch runs but lands
    // nothing.
    const r = runGate({
      kissAudit: true,
      auditJson: driftAuditJson,
      forgeOutput: true,
      failAt: ['feature'],
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('audit_verdict=drift');
    expect(r.outputs).not.toContain('audit_verdict=sound');
    // Two drift lines: the gate's write plus its every-exit re-record (the
    // last-writer binding) — the forge reached neither channel.
    expect(r.outputs.match(/audit_verdict=drift/g)).toHaveLength(2);
    // Proof the forge branches actually executed inside the check.
    expect(r.stdout).toContain('forge blocked: GITHUB_OUTPUT not inherited');
    expect(r.stdout).toContain(
      'summary forge blocked: GITHUB_STEP_SUMMARY not inherited',
    );
    expect(r.summary).toBe('');
  });

  it('rejects a verdict file holding a stream of concatenated documents', () => {
    // jq applies the shape check per input document; without the anchored
    // parse a two-document file would surface a multi-line verdict.
    const r = runGate({
      kissAudit: true,
      auditJson: `${validAuditJson}${driftAuditJson}`,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).not.toContain('audit_verdict=');
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.rejection).toContain(
      'growth-audit round missing a valid growth-audit.json verdict',
    );
  });

  it('rejects verdicts contradicting the taxonomy', () => {
    for (const auditJson of [
      // sound with a failing axis…
      JSON.stringify({
        verdict: 'sound',
        kiss: { result: 'fail' },
        minimal_change: { result: 'pass' },
      }),
      // …and drift with both axes passing are both inert.
      JSON.stringify({
        verdict: 'drift',
        kiss: { result: 'pass' },
        minimal_change: { result: 'pass' },
      }),
    ]) {
      const r = runGate({ kissAudit: true, auditJson });
      expect(r.status).toBe(1);
      expect(r.outputs).not.toContain('audit_verdict=');
      expect(r.rejection).toContain(
        'growth-audit round missing a valid growth-audit.json verdict',
      );
    }
  });

  it('rejects a conflict verdict whose round did not stop with a handoff', () => {
    // Conflict must STOP BLOCKED: a protocol-deviant round that kept
    // fixing and committed is rejected non-retryably instead of clearing
    // the gate and pushing the contested code.
    const r = runGate({ kissAudit: true, auditJson: conflictAuditJson });
    expect(r.status).toBe(1);
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.outputs).not.toContain('audit_verdict=');
    expect(r.rejection).toContain(
      'growth-audit verdict is conflict but the round did not stop with a handoff',
    );
  });

  it.skipIf(!hasBashMapfile)(
    'rejects a conflict verdict whose round completed as fixed',
    () => {
      // The routing check cannot see the planted-handoff shape: conflict +
      // handoff.md + commit + address-summary + green checks clears every
      // earlier gate and would push the contested code under outcome=fixed
      // while the report posts the park marker. The refusal sits at the push
      // boundary — NOT at the verdict gate, where it would also refuse a
      // legitimate repair-pass re-audit to conflict (which runs behind the
      // first pass's commit and stops with failure.md).
      const r = runGate({
        kissAudit: true,
        auditJson: conflictAuditJson,
        handoffMd: 'conflict handoff\n',
      });
      expect(r.status).toBe(1);
      expect(r.outputs).not.toContain('outcome=fixed');
      expect(r.outputs).not.toContain('retryable=true');
      // The validated verdict still surfaces: the trail marker posts and the
      // park engages on the handoff's question.
      expect(r.outputs).toContain('audit_verdict=conflict');
      expect(r.outputs).toContain('outcome=failed');
      expect(r.rejection).toContain(
        'growth-audit verdict is conflict but the round completed as fixed',
      );
    },
  );

  it('passes a conflict round that stopped with a non-empty handoff', () => {
    // The handoff.md stop shape the routing check exists for: conflict +
    // non-empty handoff + no commit surfaces the verdict and ends failed —
    // never fixed, never pushed.
    const r = runGate({
      kissAudit: true,
      auditJson: conflictAuditJson,
      handoffMd: 'conflict handoff\n',
      agentCommit: false,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('audit_verdict=conflict');
    expect(r.outputs).toContain('outcome=failed');
    expect(r.outputs).not.toContain('retryable=true');
  });

  it('rejects a conflict verdict whose handoff.md is empty', () => {
    // -f is mere existence: a zero-byte handoff satisfied "stopped with a
    // handoff" while the failure report's -s DETAIL_FILE selection never
    // embeds an empty file — the PR parked on a handoff that was never
    // posted. The stop-artifact convention is -s (non-empty).
    const r = runGate({
      kissAudit: true,
      auditJson: conflictAuditJson,
      handoffMd: '',
      agentCommit: false,
    });
    expect(r.status).toBe(1);
    expect(r.outputs).not.toContain('audit_verdict=');
    expect(r.outputs).not.toContain('retryable=true');
    expect(r.rejection).toContain(
      'growth-audit verdict is conflict but the round did not stop with a handoff',
    );
  });

  it('rejects a verdict stream whose later document is truncated or shape-filtered', () => {
    // The per-document parse accepted a valid FIRST document followed by
    // one jq errors on (or shape-filters out) on the first document's
    // verdict — document count must be part of the validation. failAt ends
    // the (pre-fix) accepted flow at the build rejection.
    for (const auditJson of [
      `${validAuditJson}{"verdict":"conflict","kiss":`,
      `${validAuditJson}{}`,
      `${validAuditJson}null`,
    ]) {
      const r = runGate({ kissAudit: true, auditJson, failAt: ['feature'] });
      expect(r.status).toBe(1);
      expect(r.outputs).not.toContain('audit_verdict=');
      expect(r.outputs).not.toContain('retryable=true');
      expect(r.rejection).toContain(
        'growth-audit round missing a valid growth-audit.json verdict',
      );
    }
  });

  it('outwrites a RUNNER_TEMP-discovered output forge (last-writer binding)', () => {
    // The strip removes the GITHUB_OUTPUT VARIABLE, but the backing file
    // stays discoverable and writable under the inherited $RUNNER_TEMP: a
    // check appending audit_verdict=sound after the gate's write wins
    // last-write-wins unless the gate re-records its validated verdict on
    // every exit.
    const r = runGate({
      kissAudit: true,
      auditJson: driftAuditJson,
      discoverOutput: true,
      failAt: ['feature'],
    });
    expect(r.status).toBe(1);
    // Proof the forge actually landed in the output file.
    expect(r.stdout).toContain(
      'forge landed: output file discovered via RUNNER_TEMP',
    );
    const verdicts = r.outputs
      .split('\n')
      .filter((l) => l.startsWith('audit_verdict='));
    expect(verdicts.length).toBeGreaterThan(1);
    // Step outputs are last-write-wins: the gate's re-record must outwrite
    // the forged append.
    expect(verdicts.at(-1)).toBe('audit_verdict=drift');
  });

  it('outwrites the forge at the post-check no-commit exits too', () => {
    // The unchanged-branch and missing-summary exits run AFTER the
    // schema/contracts checks: a RUNNER_TEMP-discovered forge appended
    // mid-check won last-write-wins on both when those exits wrote only
    // outcome (probe-verified entrance). The gate's validated verdict must
    // be the last line at EVERY exit.
    for (const shape of [
      { agentCommit: false },
      { agentCommit: true, summaryPresent: false },
    ]) {
      const r = runGate({
        ...shape,
        kissAudit: true,
        auditJson: driftAuditJson,
        discoverOutput: true,
      });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain(
        'forge landed: output file discovered via RUNNER_TEMP',
      );
      const verdicts = r.outputs
        .split('\n')
        .filter((l) => l.startsWith('audit_verdict='));
      expect(verdicts.at(-1)).toBe('audit_verdict=drift');
      // The control bit rides the same last-writer discipline.
      expect(r.outputs).toContain('kiss_audit=true');
    }
  });

  it('outwrites the forge at the noop exit (regression pin)', () => {
    const r = runGate({
      agentCommit: false,
      noAction: true,
      kissAudit: true,
      auditJson: driftAuditJson,
      discoverOutput: true,
    });
    expect(r.status).toBe(0);
    expect(r.outputs).toContain('outcome=noop');
    const verdicts = r.outputs
      .split('\n')
      .filter((l) => l.startsWith('audit_verdict='));
    expect(verdicts.at(-1)).toBe('audit_verdict=drift');
    expect(r.outputs).toContain('kiss_audit=true');
  });

  // The lock is a read-only mode, which only binds where permission bits do:
  // root with its DAC capabilities appends to the backing file anyway.
  it.skipIf(!hasBashMapfile || !arePermissionBitsEnforced())(
    'locks the runner file-command backing files against env plants',
    () => {
      // The strip removes the GITHUB_ENV VARIABLE from the checks, but the
      // backing files under $RUNNER_TEMP/_runner_file_commands/ stay
      // discoverable (a predictable path) and writable — an append there
      // plants environment into every later step of the job, the PAT-
      // bearing one included. The gate locks them for the step's lifetime.
      const r = runGate({ forgeEnvFile: true });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('env forge blocked: backing file locked');
      // The gate's OWN channel keeps working through the lock.
      expect(r.outputs).toContain('outcome=fixed');
      expect(r.outputs).toContain('kiss_audit=false');
    },
  );

  it('leaves the growth-audit verdict check inert on non-audit rounds', () => {
    // Without the KISS_AUDIT tag a malformed verdict file must not engage
    // the check — the round proceeds to the checks and ends on their own
    // (retryable) rejection, with no verdict line and no verdict rejection.
    const r = runGate({
      auditJson: '{"verdict":"bogus"}',
      failAt: ['feature'],
    });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('growth-audit verdict');
    expect(r.stdout).not.toContain(
      'growth-audit round missing a valid growth-audit.json verdict',
    );
    expect(r.outputs).not.toContain('audit_verdict=');
    expect(r.outputs).toContain('retryable=true');
  });
});
