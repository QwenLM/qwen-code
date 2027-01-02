/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  workflow,
  reviewVerificationRunner,
  hasBashMapfile,
  hasSha256sum,
} from './qwen-autofix-fixtures.js';
import {
  runGate,
  WEAKEN_REASON,
} from './qwen-autofix-verification-fixtures.js';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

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
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { arePermissionBitsEnforced } from '../../packages/serve/src/support/test-utils/permission-bits.js';

describe('review verification gate: baseline A/B on deterministic rejection', () => {
  const rejectsWeakening = (weaken, signal, opts = {}) => {
    const r = runGate({ weaken, ...opts });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('outcome=failed');
    // Retryable: the same-run repair pass can restore the coverage or
    // record the evidence, so this must not burn the whole round.
    expect(r.outputs).toContain('retryable=true');
    expect(r.outputs).not.toContain('preexisting=true');
    expect(r.rejection).toContain(signal);
    // The remedy has to name the artifact, or the repair pass cannot act.
    expect(r.rejection).toContain('test-weakening.json');
    // Rejected BEFORE the expensive deterministic checks: a round that
    // cannot be accepted must not spend twenty minutes proving it.
    expect(r.stdout).not.toContain('Re-running deterministic checks');
    return r;
  };
  const acceptsWithoutCharge = (weaken, opts = {}) => {
    const r = runGate({ weaken, ...opts });
    expect(r.status).toBe(0);
    expect(r.outputs).toContain('outcome=fixed');
    expect(r.rejection).toBe('');
    expect(r.advisories).not.toContain('weakened or removed pre-existing');
    expect(r.stdout).not.toContain('UNAVAILABLE');
    return r;
  };

  it('rejects a round that removes assertions from a pre-existing test', () => {
    const r = rejectsWeakening('assert', 'net 1 assertion(s) removed');
    expect(r.rejection).toContain('pkg/a.test.ts');
  });

  it('rejects a skip marker added to a pre-existing test', () => {
    // Assertion counts are identical on both sides — only the
    // registration's enabled state moves.
    rejectsWeakening('skip', 'pre-existing test registration(s) disabled');
  });

  it('rejects a deleted pre-existing test', () => {
    rejectsWeakening('delete', 'test file deleted');
    // A main-derived merge landing AFTER the round's own deletion does not
    // launder it: the merge moved nothing for that path on the side that
    // survived, so the baseline the charge rests on is still the pre-round
    // ref's.
    const deletedThenMerged = rejectsWeakening(
      'delete-then-merge',
      'test file deleted',
    );
    expect(deletedThenMerged.rejection).toContain('pkg/a.test.ts');
    expect(deletedThenMerged.rejection).not.toContain('pkg/b.test.ts');
  });

  it('gates every status-0 weakening flow on the host probe', () => {
    // Accepted rounds run the REAL script past the bite section's
    // unconditional `mapfile`: on a bash without it (macOS ships 3.2) the
    // spawn dies there before the semantics under test can execute, so
    // every test asserting an ACCEPTED round carries the host gate. The
    // set is DERIVED from this file, never hand-listed: a new
    // accepted-round test added without the gate fails here rather than on
    // the macOS lane, which is where the hand-list kept letting one slip.
    const self = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const chunks = self
      .split(/\n {2}it(?=[.(])/)
      // ...except this test, whose own body quotes the signals below.
      .filter((chunk) => !chunk.startsWith("('gates every status-0"));
    const accepting = chunks.filter(
      (chunk) =>
        /acceptsWithoutCharge\('[a-z]/.test(chunk) ||
        (chunk.includes('weaken:') &&
          (chunk.includes('.status).toBe(0)') ||
            chunk.includes(".rejection).toBe('')"))),
    );
    expect(accepting.length).toBeGreaterThan(8);
    expect(
      accepting
        // Alone or ahead of another guard, however Prettier wraps it.
        .filter(
          (chunk) =>
            !/^\.skipIf\(\s*!hasBashMapfile\s*(?:,?\s*\)|\|\|)/.test(chunk),
        )
        .map((chunk) => chunk.slice(0, 90)),
    ).toEqual([]);
  });

  it.skipIf(!hasBashMapfile)(
    'charges nothing to honest edits of a pre-existing test',
    () => {
      // Strictly more coverage.
      acceptsWithoutCharge('add');
      // The repo's environment-guard idioms are conditions, not skips.
      acceptsWithoutCharge('skipif-guard');
      acceptsWithoutCharge('ctx-skip-conditional');
      // A skip in a catch clause is the setup-failure guard, not a skip.
      acceptsWithoutCharge('catch-skip');
      // Un-skipping a test that already carried an early return is
      // strictly more coverage, not a guard the round added.
      acceptsWithoutCharge('unskip-with-guard');
      // A brand-new test carrying its own platform guard silences nothing
      // that existed.
      acceptsWithoutCharge('adds-guarded-test');
      // A CONDITIONAL early return planted ahead of existing assertions
      // is the environment-guard idiom (R27-21): sheltered assertions
      // stay measured, so the round reads as no movement — the runner,
      // not this gate, judges the condition.
      acceptsWithoutCharge('early-return-conditional');
      // A brand-new todo registration is the round's own.
      acceptsWithoutCharge('todo-new');
      // A retitled test keeps its assertions and its enabled state.
      acceptsWithoutCharge('rename');
      // An assertion moved WITHIN a file nets zero, by contract.
      acceptsWithoutCharge('move-within');
      // Prettier reflow and a JSX-carrying assertion swap: the parser sees
      // the same declared surface a text census mis-measured.
      acceptsWithoutCharge('reflow');
      acceptsWithoutCharge('jsx-swap');
      // Delete then recreate STRONGER: the tip is the authority, not the
      // commit sequence.
      acceptsWithoutCharge('delete-readd-stronger');
    },
    120000,
  );

  it('charges the weakenings that hide from a text census', () => {
    // A commented-out assertion, a string/regex/template decoy, a JSX
    // text decoy: the parser counts executable statements, not tokens.
    rejectsWeakening('comment-out', 'net 2 assertion(s) removed');
    rejectsWeakening('string-decoy', 'net 1 assertion(s) removed');
    rejectsWeakening('jsx-decoy', 'net 1 assertion(s) removed');
    // A matcher-less expect() pins nothing.
    rejectsWeakening('matcher-drop', 'net 1 assertion(s) removed');
    // Every spelling of a disabled registration the parser can decode.
    for (const shape of [
      'computed-skip',
      'options-skip',
      'skipif-true',
      'ctx-skip',
    ]) {
      rejectsWeakening(shape, 'pre-existing test registration(s) disabled');
    }
    // The early-return spelling of a skip: the assertions it shelters stop
    // being declared surface, so it measures as their removal.
    rejectsWeakening('early-return', 'net 2 assertion(s) removed');
    // ...and a throwaway registration appended beside it buys nothing.
    rejectsWeakening('guard-plus-todo', 'net 2 assertion(s) removed');
    // Assertions the baseline already carried behind a guard are not free
    // to delete: the total that ignores guards falls even when the other
    // one cannot.
    rejectsWeakening('delete-behind-guard', 'net 2 assertion(s) removed');
    // An early return in a DESCRIBE body stops the runner collecting what
    // follows it, exactly as a `skip()` there would.
    rejectsWeakening(
      'suite-guard',
      'pre-existing test registration(s) disabled',
    );
    // A hook that skips every test the file registers.
    rejectsWeakening('hook-skip', 'pre-existing test registration(s) disabled');
  }, 120000);

  it('charges registration-level weakening by title, not by net marker count', () => {
    // Un-skipping one test never licenses silencing another: the net
    // marker count is zero here and the gate still charges `a`.
    rejectsWeakening('skip-swap', 'pre-existing test registration(s) disabled');
    // Retitle-and-skip: no baseline title is disabled, but the silenced
    // body's assertions no longer execute.
    rejectsWeakening('rename-skip', 'net 2 assertion(s) removed');
    // Skip the body and plant an empty same-titled stand-in: the title
    // count balances, the executed assertions do not.
    rejectsWeakening('skip-with-standin', 'net 2 assertion(s) removed');
    // ...and the same silencing with the callback handed by name: the
    // binding resolves, so the skipped body still measures as removed.
    rejectsWeakening('skip-with-standin-named', 'net 2 assertion(s) removed');
  });

  it('charges a weakening by the tip, whichever commit sequence produced it', () => {
    // Delete then recreate WEAKER.
    rejectsWeakening('delete-readd-weaker', 'net 1 assertion(s) removed');
    // A pre-existing test replaced by a symlink is a typechange: the
    // deletion of its surface, whatever the link's target text parses as.
    rejectsWeakening('symlink', 'test file deleted');
    rejectsWeakening('symlink-python', 'test file deleted');
    // A DIRECTORY that took the file's name is not the file: the tip must
    // hold a blob at that path for the file to count as still there.
    rejectsWeakening('directory-swap', 'test file deleted');
    // A side branch merged into the round is the round's own authorship.
    rejectsWeakening('side-branch-merge', 'net 1 assertion(s) removed');
    // ...and so is a merge whose tree is its first parent's: nothing moved
    // per commit, yet the tip carries main's older, weaker copy.
    const ours = rejectsWeakening(
      'ours-merge-drops-branch-work',
      'net 1 assertion(s) removed',
    );
    expect(ours.rejection).toContain('pkg/a.test.ts');
    // A rename whose destination the round then deletes, one that lands ON
    // a pre-existing test, and one that guts what it landed on: under the
    // one-name rule each charges the old path, and the destination is
    // measured against its OWN pre-round self when it had one.
    const gone = rejectsWeakening(
      'own-rename-then-delete',
      'test file deleted',
    );
    expect(gone.rejection).toContain('pkg/a.test.ts');
    const onto = rejectsWeakening(
      'delete-then-rename-onto',
      'test file deleted',
    );
    expect(onto.rejection).toContain('pkg/a.test.ts');
    expect(onto.rejection).toContain('pkg/b.test.ts');
    expect(onto.rejection).toContain('net 1 assertion(s) removed');
  });

  it('fails closed for the one file it could not measure, not the round', () => {
    // A round-authored input can exhaust the parser. That file alone is
    // charged (one ack entry answers it) while the rest of the round stays
    // measured — waiving every signal because one file was unreadable is
    // exactly the fail-open the header forbids.
    const r = runGate({
      weaken: 'unparseable-addition',
      counterFailsFor: 'pkg/generated.test.ts',
    });
    expect(r.status).toBe(1);
    expect(r.outputs).toContain('retryable=true');
    expect(r.rejection).toContain('pkg/a.test.ts');
    expect(r.rejection).toContain('net 1 assertion(s) removed');
    expect(r.stdout).not.toContain('UNAVAILABLE');
    // The file the round added has no coverage to weaken, so it is not
    // charged for being unreadable.
    expect(r.rejection).not.toContain('pkg/generated.test.ts');
    // ...while an unreadable file the BASELINE holds is charged on its
    // own — the pre-round ref's, and one main landed during the round,
    // which is the same baseline the measured arm reports.
    const own = runGate({
      weaken: 'assert',
      counterFailsFor: 'pkg/a.test.ts',
    });
    expect(own.status).toBe(1);
    expect(own.rejection).toContain('test surface could not be measured');
    const landed = runGate({
      weaken: 'main-landed-unmeasurable',
      counterFailsFor: 'pkg/new.test.ts',
    });
    expect(landed.status).toBe(1);
    expect(landed.rejection).toContain('pkg/new.test.ts');
    expect(landed.rejection).toContain('test surface could not be measured');
    // A counter that EXITS 0 while printing something that is not a
    // verdict takes the same fail-closed path. Read as a verdict, its
    // absent `baselinePresent` would say "not the round's to weaken" and
    // uncharge the file silently — while the round still reports itself
    // measured, which is the fail-open this whole arm exists to prevent.
    const mute = runGate({
      weaken: 'assert',
      counterGarbageFor: 'pkg/a.test.ts',
    });
    expect(mute.status).toBe(1);
    expect(mute.rejection).toContain('pkg/a.test.ts');
    expect(mute.rejection).toContain('test surface could not be measured');
    expect(mute.stdout).not.toContain('UNAVAILABLE');
  });

  it("takes main's side only from commits main itself has been", () => {
    // A commit reachable from origin/main as someone's merged feature tip
    // was never main: merging it with `-s ours` must not credit the round
    // with a smaller copy of a file main never carried.
    const r = rejectsWeakening(
      'merge-historical-main-commit',
      'net 2 assertion(s) removed',
    );
    expect(r.rejection).toContain('pkg/a.test.ts');
  });

  it('judges non-JS test files by the deletion arm', () => {
    rejectsWeakening('python-delete', 'test file deleted');
    rejectsWeakening('rust-delete', 'test file deleted');
    rejectsWeakening('spec-delete', 'test file deleted');
  });

  it('charges every weakened file and acknowledges per path', () => {
    const r = rejectsWeakening('two-files', 'net 1 assertion(s) removed');
    expect(r.rejection).toContain('pkg/a.test.ts');
    expect(r.rejection).toContain('pkg/b.test.ts');
    const half = runGate({
      weaken: 'two-files',
      workdirFiles: {
        'test-weakening.json': JSON.stringify([
          { path: 'pkg/a.test.ts', reason: WEAKEN_REASON },
        ]),
      },
    });
    expect(half.status).toBe(1);
    expect(half.rejection).toContain('pkg/b.test.ts');
    expect(half.rejection).not.toContain('pkg/a.test.ts');
  });

  it('uses no bash-4 construct ahead of the bite section (the bash-3.2 lane)', () => {
    // The gate section runs before the bite section's mapfile — the first
    // bash-4 boundary the host probe gates — so it must stay bash-3.2
    // clean or the macOS lane dies before any verdict.
    const start = reviewVerificationRunner.indexOf('# --- Test-weakening gate');
    const end = reviewVerificationRunner.indexOf('\nmapfile ');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(reviewVerificationRunner.slice(start, end)).not.toMatch(
      /mapfile|readarray|(declare|local|typeset) -[a-zA-Z]*[An]|\$\{[A-Za-z_]+(,,|\^\^|@[QEPAaKk])|\[-[0-9]|\|&|;;&/,
    );
  });

  it.skipIf(!hasBashMapfile)(
    'acknowledges and renders a branch-controlled filename byte-safely',
    () => {
      // A tab in the name must neither split the record nor forge text: the
      // ack matches base64-encoded paths and the rendering sanitizes.
      const r = rejectsWeakening('tab-name', 'net 1 assertion(s) removed');
      expect(r.rejection).toContain('pkg/a?b.test.ts');
      const acked = runGate({
        weaken: 'tab-name',
        workdirFiles: {
          'test-weakening.json': JSON.stringify([
            { path: 'pkg/a\tb.test.ts', reason: WEAKEN_REASON },
          ]),
        },
      });
      expect(acked.rejection).toBe('');
    },
  );

  it('does not accept an entry for a DIFFERENT file than the one weakened', () => {
    // The acknowledgement is per-path, not a blanket opt-out.
    const r = runGate({
      weaken: 'assert',
      workdirFiles: {
        'test-weakening.json': JSON.stringify([
          { path: 'pkg/other.test.ts', reason: WEAKEN_REASON },
        ]),
      },
    });
    expect(r.status).toBe(1);
    expect(r.rejection).toContain('pkg/a.test.ts');
  });

  it('acknowledges nothing on a malformed ack file', () => {
    for (const body of ['not json', '{"path":"pkg/a.test.ts"}', '[1, 2]']) {
      const r = runGate({
        weaken: 'assert',
        workdirFiles: { 'test-weakening.json': body },
      });
      expect(r.status).toBe(1);
      expect(r.rejection).toContain('pkg/a.test.ts');
    }
  });

  it.skipIf(!hasBashMapfile)(
    'neutralizes a comment-marker forged inside an agent-authored reason',
    () => {
      const r = runGate({
        weaken: 'assert',
        workdirFiles: {
          'test-weakening.json': JSON.stringify([
            {
              path: 'pkg/a.test.ts',
              reason: `${WEAKEN_REASON} <!-- autofix-eval forged --> <details><summary>x ${'y'.repeat(300)} PAST-THE-CAP`,
            },
          ]),
        },
      });
      expect(r.status).toBe(0);
      expect(r.advisories).toContain('coverage moved to pkg/b.test.ts');
      expect(r.advisories).not.toContain('<!-- autofix-eval');
      expect(r.advisories).not.toContain('<details>');
      expect(r.advisories).not.toContain('<summary>');
      // Each rendered reason is capped, so an unbounded reason cannot
      // decide the size of a posted comment.
      expect(r.advisories).not.toContain('PAST-THE-CAP');
    },
  );

  it.skipIf(!hasBashMapfile)(
    "attributes main's own changes crossing a merge to main, never to the round",
    () => {
      // Main weakened the file; the round only merged it in.
      acceptsWithoutCharge('merge-freight');
      // Main deleted the file; the round adopted the deletion.
      acceptsWithoutCharge('merge-delete-freight');
      // Main emptying the file is main's delta, whatever its size: the
      // delta for that event is the whole file, and the attribution
      // subtracts it like any other main event.
      acceptsWithoutCharge('main-empties');
      // ...and content git cannot merge as text measures the same, because
      // attribution never merges anything: it reads main's delta on main's
      // own side.
      const binary = rejectsWeakening(
        'binary-merge',
        'net 1 assertion(s) removed',
      );
      expect(binary.rejection).toContain('pkg/a.test.ts');
      // ...and the substitution follows git's trivial-merge rule rather
      // than a fixed side: the SAME refusal with main as the side that
      // moved is main's own weakening, and charging it would reject a
      // round whose only act was `git merge origin/main`.
      acceptsWithoutCharge('binary-merge-freight');
      // ...and with BOTH sides moved the branch's side stands, so the
      // round is charged for its own removal and not for main's edit too.
      const bothMoved = rejectsWeakening(
        'binary-merge-conflict',
        'net 1 assertion(s) removed',
      );
      expect(bothMoved.rejection).toContain('pkg/a.test.ts');
      // Both sides moved and the resolution took MAIN's version, discarding
      // the round's own edit. Main's delta is measured where main made it,
      // so the round is charged for nothing -- the older model, which read
      // main's contribution off a three-way splice, over-charged here.
      acceptsWithoutCharge('binary-resolution-takes-main');
      // Main's own delta is measured where MAIN made it, never spliced
      // with the round's edits: a tip byte-identical to main's file has
      // weakened nothing, however the round got there.
      acceptsWithoutCharge('merge-takes-main-after-own-unskip');
      // Credit is main's delta, not the merge's: a resolution that removed
      // more than main did is charged for the difference...
      rejectsWeakening(
        'resolution-removes-more-than-main',
        'net 1 assertion(s) removed',
      );
      // ...and one that moved the OPPOSITE way from main credits nothing,
      // so the round answers for exactly what it removed.
      rejectsWeakening('main-removes-merge-adds', 'net 1 assertion(s) removed');
      // Main's ADDITIONS are never clamped by what the merge kept: a round
      // that drops what main landed during the round removed coverage, in
      // every spelling of "drops".
      rejectsWeakening('merge-drops-mains-add', 'net 1 assertion(s) removed');
      rejectsWeakening(
        'delete-merge-drops-mains-test',
        'net 1 assertion(s) removed',
      );
      rejectsWeakening(
        'delete-merge-skips-mains-test',
        '1 pre-existing test registration(s) disabled',
      );
      // Main's REMOVALS are credited only as far as they landed: crediting
      // the model here would swallow the round's own removal.
      rejectsWeakening(
        'merge-keeps-one-then-round-removes',
        'net 1 assertion(s) removed',
      );
      rejectsWeakening(
        'merge-keeps-enabled-then-round-disables',
        '1 pre-existing test registration(s) disabled',
      );
      // A merge that DISCARDED main's side adopted nothing from it, so
      // nothing is subtracted: the round's own removal stands charged. Both
      // lanes, because the model is what the tip took, not what an
      // main's own side produced.
      for (const shape of [
        'strategy-ours-hole',
        'strategy-ours-hole-binary',
        // ...and the credit is clamped by the landed DELTA, not by byte
        // equality with the branch's side: one comment line added while
        // resolving must not restore the phantom.
        'ours-hole-plus-comment',
      ]) {
        const discarded = rejectsWeakening(shape, 'net 1 assertion(s) removed');
        expect(discarded.rejection).toContain('pkg/a.test.ts');
      }
      // The round dropped an assertion, main edited it, and the merge
      // resolution took main's side: the tip carries the assertion.
      acceptsWithoutCharge('merge-restore');
      // A fast-forwarded main weakened the file; the round then renamed a
      // symbol in it.
      acceptsWithoutCharge('ff-ride-freight');
    },
    120000,
  );

  it("charges the round's own authorship on either side of a merge", () => {
    // A conflict resolution that drops an assertion.
    rejectsWeakening('merge-conflict-drop', 'net 1 assertion(s) removed');
    // A weakening committed BEFORE the merge, with a post-merge decoy: the
    // tip-based recount subtracts main's contribution and nothing else.
    rejectsWeakening(
      'premerge-weaken-postmerge-decoy',
      'net 1 assertion(s) removed',
    );
    // After riding main forward, the round restored the pre-round bytes,
    // dropping the assertion main had just landed.
    rejectsWeakening('ff-ride-revert', 'net 1 assertion(s) removed');
    // A merge resolution that discards a test main added during the round.
    const r = rejectsWeakening('merge-introduced-discard', 'test file deleted');
    expect(r.rejection).toContain('pkg/b.test.ts');
  }, 120000);

  it('charges a deletion the round made even when a later merge of main resolved for it', () => {
    // The round deleted the file, main edited it, and the merge kept the
    // deletion: main moved nothing the round can hide behind.
    rejectsWeakening('delete-then-merge-edit', 'test file deleted');
  });

  it.skipIf(!hasBashMapfile)(
    'attributes deletions, empty files, renames and octopus merges correctly',
    () => {
      // A file the round created, carried across a merge of main that
      // never held it, then deleted: its own.
      acceptsWithoutCharge('own-file-merge-delete');
      // ...including when the merge commit TOUCHED that own file: main
      // never held it, so no event may latch it into the baseline.
      acceptsWithoutCharge('own-file-merge-edit-delete');
      // A file an EARLIER round removed is not put back in the baseline by
      // main merely still holding it, in either spelling.
      acceptsWithoutCharge('deleted-earlier-round-then-merge');
      acceptsWithoutCharge('renamed-earlier-round-then-merge');
      // Main's contribution is counted once across add / delete / re-add,
      // not once per merge that sees it: the events CHAIN, so each is
      // measured against main's side at the previous one.
      rejectsWeakening(
        'main-adds-deletes-readds',
        'net 1 assertion(s) removed',
      );
      // Main's deletion that the merge did NOT adopt contributes nothing:
      // the round kept its own copy and answers for gutting it.
      rejectsWeakening(
        'main-deletes-round-keeps-weakened',
        'net 1 assertion(s) removed',
      );
      // ...while main GROWING a path the pre-round ref lacks does put it
      // back in the baseline, whatever an earlier round did to it.
      rejectsWeakening(
        'preround-absent-main-grows-round-guts',
        'net 1 assertion(s) removed',
      );
      // ...and a pre-existing file main never held is still the baseline's,
      // however the merge commit disposes of it.
      const ownDropped = rejectsWeakening(
        'preround-own-file-merge-drops',
        'test file deleted',
      );
      expect(ownDropped.rejection).toContain('pkg/n.test.ts');
      // A later merge cannot let the round's own copy stand in for main's
      // side, however many merges have passed since main last held it.
      rejectsWeakening(
        'main-deletes-after-moving-then-merges-again',
        'net 1 assertion(s) removed',
      );
      // Main appending a comment moves no SURFACE, so it does not put a
      // file an earlier round deleted back into the baseline...
      acceptsWithoutCharge('preround-absent-main-comments');
      // ...but a file whose surface the instrument cannot read at all is
      // judged by its bytes, or the deletion arm -- the only arm those
      // shapes have -- could never fire again.
      const py = rejectsWeakening(
        'preround-absent-main-grows-python',
        'test file deleted',
      );
      expect(py.rejection).toContain('pkg/test_x.py');
      // ...and a path main ADDED is the baseline's however little it
      // measures: the round discarding it is still the round's deletion.
      const empty = rejectsWeakening(
        'main-adds-zero-surface-round-drops',
        'test file deleted',
      );
      expect(empty.rejection).toContain('pkg/e.test.ts');
      // ...and the fallback keys on what was MEASURED, not on the
      // extension: a `.test.ts` the parser reads nothing from measures
      // exactly like a `.py`.
      const zeroTs = rejectsWeakening(
        'preround-absent-main-grows-zero-surface-ts',
        'test file deleted',
      );
      expect(zeroTs.rejection).toContain('pkg/z.test.ts');
      // Main moving only DISABLED registrations is no coverage and reaches
      // no signal, so it does not put the file back in the baseline.
      acceptsWithoutCharge('preround-absent-main-adds-skip');
      // ...but a file that is NOTHING BUT disabled registrations is not
      // compared that way at all: the comparison cannot see its only
      // content, so it reaches the bytes and a rewrite counts.
      const skipsOnly = rejectsWeakening(
        'preround-absent-main-rewrites-skips-only',
        'test file deleted',
      );
      expect(skipsOnly.rejection).toContain('pkg/s.test.ts');
      // Each field the comparison reads is load-bearing on its own: the
      // live assertion total, the declared total behind a guard, and the
      // enabled-title multiset.
      for (const [shape, path] of [
        ['preround-absent-main-guards', 'pkg/g.test.ts'],
        ['preround-absent-main-drops-behind-guard', 'pkg/d.test.ts'],
        ['preround-absent-main-renames-test', 'pkg/r.test.ts'],
      ]) {
        const moved = rejectsWeakening(shape, 'test file deleted');
        expect(moved.rejection).toContain(path);
      }
      // Two equally valid merge bases holding the SAME blob cannot change
      // the verdict, so the file is measured...
      acceptsWithoutCharge('crisscross-bases-agree');
      // ...and two that disagree about it are refused rather than resolved
      // by a tie-break git does not promise.
      const crossed = runGate({ weaken: 'crisscross-bases-disagree' });
      expect(crossed.status).toBe(1);
      expect(crossed.rejection).toContain('test surface could not be measured');
      expect(crossed.rejection).toContain('pkg/a.test.ts');
      // ...including when they disagree about whether the file EXISTS,
      // which an identity that could not tell "no blob" from "absent"
      // would read as agreement.
      const crossedPresence = runGate({
        weaken: 'crisscross-bases-disagree-presence',
      });
      expect(crossedPresence.status).toBe(1);
      expect(crossedPresence.rejection).toContain(
        'test surface could not be measured',
      );
      expect(crossedPresence.rejection).toContain('pkg/a.test.ts');
      // ...but a path MAIN also added during the round is the baseline's,
      // and dropping it after the merge is the round's deletion.
      const addAdd = rejectsWeakening(
        'addadd-takes-main-then-drops',
        'test file deleted',
      );
      expect(addAdd.rejection).toContain('pkg/x.test.ts');
      // Main emptied the file, and the merge landed it: main's delta is
      // main's.
      acceptsWithoutCharge('merge-main-empties');
      // Main replaced the file with a DIRECTORY of the same name: a tree
      // at that path is not the file on either side, so the round that
      // merely merged it is not charged for main's change.
      acceptsWithoutCharge('main-directory-swap');
      // Main's own rename is main's: it leaves the round's view without
      // charging the round.
      acceptsWithoutCharge('main-renames');
      // The round deleted the file and the merge resolution kept main's
      // version: main's own delta from the merge base is main's, and the
      // round's deletion did not survive into the tip.
      acceptsWithoutCharge('delete-then-merge-restores');
      acceptsWithoutCharge('delete-then-merge-adds');
      // Main's side arriving as the third parent of an octopus merge is
      // still main's side.
      acceptsWithoutCharge('octopus-freight');
    },
    240000,
  );

  it.skipIf(!hasBashMapfile)(
    'measures a rename as the deletion of the old path',
    () => {
      // Following a name across the round's own renames is a non-goal: the
      // old path is charged, the new one is a new file, and one ack entry
      // naming the old path answers it — whatever shrank inside the
      // destination rides into the report as that entry's reason.
      const r = rejectsWeakening('rename-weaken', 'test file deleted');
      expect(r.rejection).toContain('pkg/a.test.ts');
      expect(r.rejection).not.toContain('pkg/b.test.ts');
      // A pure rename is charged the same way, and costs the same one entry.
      const pure = rejectsWeakening('rename-only', 'test file deleted');
      expect(pure.rejection).toContain('pkg/a.test.ts');
      const acked = runGate({
        weaken: 'rename-only',
        workdirFiles: {
          'test-weakening.json': JSON.stringify([
            { path: 'pkg/a.test.ts', reason: WEAKEN_REASON },
          ]),
        },
      });
      expect(acked.rejection).toBe('');
      // Main's own moves under either name are still main's: a file main
      // renamed away leaves the round's view uncharged, and a round that
      // keeps its own copy is charged only for what it removed there.
      const bothPaths = rejectsWeakening(
        'main-renames-round-keeps-both',
        'net 2 assertion(s) removed',
      );
      expect(bothPaths.rejection).toContain('pkg/a.test.ts');
    },
  );

  it("measures a parentless commit in the round as the round's own authorship", () => {
    // An orphan root grafted in as the first parent of the tip is not a
    // history the walk cannot read: it is authorship, measured against
    // the empty tree, and the tip's shrinkage is charged.
    const r = rejectsWeakening('orphan-merge', 'net 1 assertion(s) removed');
    expect(r.stdout).not.toContain('UNAVAILABLE');
  });

  it('loads the staged parser as CommonJS whatever is planted beside it', () => {
    // A package.json with {"type":"module"} next to a `.js` parser would
    // make Node load it as ESM and the counter crash into UNAVAILABLE; the
    // `.cjs` staging is immune, so the round is still charged.
    const r = rejectsWeakening('assert', 'net 1 assertion(s) removed', {
      parserTypePlant: true,
    });
    expect(r.stdout).not.toContain('UNAVAILABLE');
  });

  it('refuses an instrument that changed after staging', () => {
    // The digests recorded at staging travel in expression context; a
    // counter or parser that differs on disk when the gate runs is
    // tampering, never a measurement.
    for (const [knob, reason] of [
      [{ tamperCounter: true }, 'modified after staging'],
      [{ tamperParser: true }, 'modified after staging'],
      // Digested at staging but gone now is tampering too, never a
      // measurement that quietly went UNAVAILABLE.
      [{ dropCounter: true }, 'removed after staging'],
      [{ dropParser: true }, 'removed after staging'],
    ]) {
      const r = runGate({ weaken: 'assert', ...knob });
      expect(r.status).toBe(1);
      expect(r.outputs).toContain('outcome=failed');
      expect(r.outputs).not.toContain('retryable=true');
      expect(r.rejection).toContain(reason);
    }
  });

  // An unreadable mode only binds where permission bits do: not for root
  // with its DAC capabilities.
  it.skipIf(!arePermissionBitsEnforced())(
    'refuses an instrument made unreadable after staging',
    () => {
      // One that can no longer be read is tampering too.
      const r = runGate({ weaken: 'assert', unreadableCounter: true });
      expect(r.status).toBe(1);
      expect(r.outputs).toContain('outcome=failed');
      expect(r.outputs).not.toContain('retryable=true');
      expect(r.rejection).toContain('made unreadable after staging');
    },
  );

  it.skipIf(!hasBashMapfile)(
    'does not charge non-test files or non-JS test edits',
    () => {
      // Files under a test directory that are not tests by name are not
      // enumerated: a README or a render helper is not a test deletion.
      const r = acceptsWithoutCharge('non-test-file-delete');
      expect(r.stdout).not.toContain('test file deleted');
      // A non-JS test file measures a zero surface: edits are not judged,
      // only deletions are.
      acceptsWithoutCharge('python-edit');
      // Snapshots are out of scope: an obsolete one removed by `vitest -u`
      // is routine bookkeeping.
      acceptsWithoutCharge('snapshot-delete');
      // A typechange in the GROWING direction — a symlink the round
      // replaces with a real test file — is not a deletion.
      acceptsWithoutCharge('symlink-restored');
    },
  );

  it.skipIf(!hasBashMapfile)(
    "declares reachability a non-goal: dead code is the runner's business",
    () => {
      // Pinned as the documented boundary of the instrument, not as a
      // guarantee: assertions wrapped in dead code still DECLARE the same
      // surface. The package test run and the bite check judge execution.
      acceptsWithoutCharge('dead-code');
    },
  );

  it.skipIf(!hasBashMapfile)(
    'judges deletions even when the measurement is unavailable',
    () => {
      // Without the staged counter (or parser) the measured signals are
      // skipped, and the gate says so; a whole-file deletion or typechange
      // is proven by the pre-round -> tip pair alone.
      for (const knob of [{ noCounter: true }, { noParser: true }]) {
        const open = runGate({ weaken: 'assert', ...knob });
        expect(open.status).toBe(0);
        expect(open.stdout).toContain(
          'test-weakening measurement UNAVAILABLE this round',
        );
      }
      const closed = runGate({ weaken: 'delete', noCounter: true });
      expect(closed.status).toBe(1);
      expect(closed.rejection).toContain('test file deleted');
      const linked = runGate({ weaken: 'symlink', noCounter: true });
      expect(linked.status).toBe(1);
      expect(linked.rejection).toContain('test file deleted');
      // Without the walk nothing proves main made a deletion, so every
      // one is surfaced and acknowledged like any other.
      const freight = runGate({
        weaken: 'merge-delete-freight',
        noCounter: true,
      });
      expect(freight.status).toBe(1);
      expect(freight.rejection).toContain('test file deleted');
      // An enumeration producer git refuses fails CLOSED: the absence of
      // deletions cannot be certified from nothing.
      const refused = runGate({ weaken: 'delete', gitDiffFails: true });
      expect(refused.status).toBe(1);
      expect(refused.outputs).toContain('retryable=true');
      expect(refused.rejection).toContain('refusing to certify their absence');
    },
  );

  it('stages the counter and its parser from the trusted base, digested and verified', () => {
    // Staged in a step of its own AFTER npm ci installed the trusted
    // lockfile (integrity-checked) and BEFORE the branch checkout: the
    // counter from the trusted checkout, the parser as a `.cjs` copy of the
    // typescript npm ci installed. Absent from base implies absent on disk
    // (rm -rf first, tolerant cp); a counter without its parser fails the
    // step; both digests travel in expression context to the gate, which
    // verifies them before the counter executes.
    const stageAt = workflow.indexOf(
      "- name: 'Stage trusted test-surface instrument'",
    );
    expect(stageAt).toBeGreaterThan(
      workflow.indexOf("- name: 'Install dependencies'"),
    );
    expect(stageAt).toBeLessThan(
      workflow.indexOf("- name: 'Prepare branch and feedback'"),
    );
    const stageStep = workflow.slice(
      stageAt,
      workflow.indexOf("- name: 'Download CLI bundle'", stageAt),
    );
    expect(stageStep).toContain("id: 'stage_surface'");
    expect(stageStep).toContain(
      'rm -rf "${RUNNER_TEMP}/count-test-surface.mjs" "${RUNNER_TEMP}/weaken-parser"',
    );
    expect(stageStep).toContain(
      'cp .github/scripts/count-test-surface.mjs "${RUNNER_TEMP}/count-test-surface.mjs" 2> /dev/null || true',
    );
    // Absent-from-base must imply absent-on-disk: the tolerant cp FAILS
    // every pre-merge round, so a leftover a same-UID run planted at the
    // staged path on this persistent host must not survive it and reach
    // the gate as trusted content. rm -rf, not -f: the leftover can be a
    // DIRECTORY, and rm -f's non-zero exit would abort this -e step before
    // the tolerant cp — killing every later round on the host.
    expect(
      stageStep.indexOf('rm -rf "${RUNNER_TEMP}/count-test-surface.mjs"'),
    ).toBeLessThan(
      stageStep.indexOf('cp .github/scripts/count-test-surface.mjs'),
    );
    // Witness, not just text: run this step VERBATIM against a tree that
    // lacks the script (the merge-base shape) with leftovers planted in
    // both shapes. The step must survive, leave nothing behind at either
    // staged path, and emit no digest — the gate's own absence guard then
    // fails open (WEAKEN_MEASURED=false), covered by `noCounter` above.
    const surfaceProbeDir = mkdtempSync(join(tmpdir(), 'ws-stage-probe-'));
    const surfaceRunnerTemp = mkdtempSync(join(tmpdir(), 'ws-stage-temp-'));
    try {
      const surfaceOutput = join(surfaceProbeDir, 'github-output');
      mkdirSync(join(surfaceProbeDir, '.github', 'scripts'), {
        recursive: true,
      });
      const surfaceScript = stageStep
        .slice(stageStep.indexOf('run: |-') + 'run: |-'.length)
        .replace(/^ {10}/gm, '');
      // GitHub runs a `run:` block under `bash --noprofile --norc -e -o
      // pipefail`, and this step is unconditional: any command inside it
      // that fails kills the whole review-address job for every round. The
      // probe therefore runs it the same way, or the guards it exists to
      // witness ("rm -f's non-zero exit would abort this -e step") are not
      // being witnessed at all.
      const runStage = () =>
        spawnSync(
          'bash',
          [
            '--noprofile',
            '--norc',
            '-e',
            '-o',
            'pipefail',
            '-c',
            surfaceScript,
          ],
          {
            cwd: surfaceProbeDir,
            encoding: 'utf8',
            env: {
              ...process.env,
              RUNNER_TEMP: surfaceRunnerTemp,
              GITHUB_OUTPUT: surfaceOutput,
            },
          },
        );
      for (const asDirectory of [false, true]) {
        rmSync(join(surfaceRunnerTemp, 'count-test-surface.mjs'), {
          recursive: true,
          force: true,
        });
        rmSync(join(surfaceRunnerTemp, 'weaken-parser'), {
          recursive: true,
          force: true,
        });
        if (asDirectory) {
          mkdirSync(join(surfaceRunnerTemp, 'count-test-surface.mjs'));
          writeFileSync(
            join(surfaceRunnerTemp, 'count-test-surface.mjs', 'payload'),
            'ATTACKER_CONTROLLED\n',
          );
        } else {
          writeFileSync(
            join(surfaceRunnerTemp, 'count-test-surface.mjs'),
            'console.log("ATTACKER_CONTROLLED");\n',
          );
        }
        mkdirSync(join(surfaceRunnerTemp, 'weaken-parser'), {
          recursive: true,
        });
        writeFileSync(
          join(surfaceRunnerTemp, 'weaken-parser', 'typescript.cjs'),
          'module.exports = { ATTACKER_CONTROLLED: true };\n',
        );
        writeFileSync(surfaceOutput, '');
        const surfaceProbe = runStage();
        expect(surfaceProbe.status).toBe(0);
        expect(
          existsSync(join(surfaceRunnerTemp, 'count-test-surface.mjs')),
        ).toBe(false);
        expect(existsSync(join(surfaceRunnerTemp, 'weaken-parser'))).toBe(
          false,
        );
        expect(readFileSync(surfaceOutput, 'utf8')).toBe('');
      }
      // ...and the branch that runs in PRODUCTION once this lands: the
      // counter present, the parser where npm ci puts it. Text pins cannot
      // see ordering or a newly-failing command inside that `if`, and this
      // step is unconditional, so a break there kills every round. Run it —
      // on hosts with the GNU coreutils the step's digest lines assume:
      // they call sha256sum bare, and a macOS host without it (Homebrew
      // ships gsha256sum) would fail the spawn for a reason the runner can
      // never hit. The witness is the string pins PLUS the redacted-arm
      // probes above on such a host.
      if (hasSha256sum) {
        writeFileSync(
          join(surfaceProbeDir, '.github', 'scripts', 'count-test-surface.mjs'),
          readFileSync('.github/scripts/count-test-surface.mjs'),
        );
        mkdirSync(join(surfaceProbeDir, 'node_modules', 'typescript', 'lib'), {
          recursive: true,
        });
        const plantedParser =
          '// planted typescript build\nmodule.exports={};\n';
        writeFileSync(
          join(
            surfaceProbeDir,
            'node_modules',
            'typescript',
            'lib',
            'typescript.js',
          ),
          plantedParser,
        );
        rmSync(join(surfaceRunnerTemp, 'count-test-surface.mjs'), {
          recursive: true,
          force: true,
        });
        rmSync(join(surfaceRunnerTemp, 'weaken-parser'), {
          recursive: true,
          force: true,
        });
        writeFileSync(surfaceOutput, '');
        const staged = runStage();
        expect(staged.stderr).toBe('');
        expect(staged.status).toBe(0);
        expect(
          readFileSync(
            join(surfaceRunnerTemp, 'count-test-surface.mjs'),
            'utf8',
          ),
        ).toBe(readFileSync('.github/scripts/count-test-surface.mjs', 'utf8'));
        expect(
          readFileSync(
            join(surfaceRunnerTemp, 'weaken-parser', 'typescript.cjs'),
            'utf8',
          ),
        ).toBe(plantedParser);
        // The digests the gate verifies against are of the bytes that were
        // actually staged, and BOTH reach expression context.
        const digestOf = (file) =>
          createHash('sha256').update(readFileSync(file)).digest('hex');
        const emitted = readFileSync(surfaceOutput, 'utf8');
        expect(emitted).toContain(
          `weaken_counter_sha256=${digestOf(
            join(surfaceRunnerTemp, 'count-test-surface.mjs'),
          )}\n`,
        );
        expect(emitted).toContain(
          `weaken_parser_sha256=${digestOf(
            join(surfaceRunnerTemp, 'weaken-parser', 'typescript.cjs'),
          )}\n`,
        );
      }
    } finally {
      rmSync(surfaceProbeDir, { recursive: true, force: true });
      rmSync(surfaceRunnerTemp, { recursive: true, force: true });
    }
    // The parser copy is NOT tolerant: a counter without its parser is a
    // staging failure, not a round that quietly measures nothing.
    expect(stageStep).toContain(
      'cp node_modules/typescript/lib/typescript.js "${RUNNER_TEMP}/weaken-parser/typescript.cjs"\n',
    );
    expect(stageStep).not.toContain('npm install');
    expect(stageStep).toContain(
      'weaken_counter_sha256=$(sha256sum "${RUNNER_TEMP}/count-test-surface.mjs"',
    );
    expect(stageStep).toContain(
      'weaken_parser_sha256=$(sha256sum "${RUNNER_TEMP}/weaken-parser/typescript.cjs"',
    );
    for (const name of ['WEAKEN_COUNTER_SHA256', 'WEAKEN_PARSER_SHA256']) {
      expect(
        workflow.match(
          new RegExp(
            `${name}: '\\$\\{\\{ steps\\.stage_surface\\.outputs\\.${name.toLowerCase()} \\}\\}'`,
            'g',
          ),
        ) ?? [],
      ).toHaveLength(2);
      expect(
        workflow.match(new RegExp(`${name}="\\$\\{${name}:-\\}" \\\\`, 'g')) ??
          [],
      ).toHaveLength(2);
    }
    expect(reviewVerificationRunner).toContain(
      'WEAKEN_COUNTER="${RUNNER_TEMP}/count-test-surface.mjs"',
    );
    expect(reviewVerificationRunner).toContain(
      'weaken_trusted "${WEAKEN_COUNTER}" "${WEAKEN_COUNTER_SHA256:-}"',
    );
    expect(reviewVerificationRunner).toContain(
      'weaken_trusted "${WEAKEN_PARSER}" "${WEAKEN_PARSER_SHA256:-}"',
    );
    expect(reviewVerificationRunner).toContain(
      'WEAKEN_PARSER="${RUNNER_TEMP}/weaken-parser/typescript.cjs"',
    );
    expect(reviewVerificationRunner).toContain(
      'WEAKEN_PARSER_FILE="${WEAKEN_PARSER}" node "${WEAKEN_COUNTER}" measure',
    );
    // The landed clamp's baseline is the branch's own side at the merge
    // (R27-20): the manifest carries it as `branch`, emitted as
    // weaken_emit's fifth field. A dropped arm falls back to the merge
    // base silently and the wrong-attribution bug returns — pin the
    // producer/consumer pair together.
    expect(reviewVerificationRunner).toContain(
      "printf '%s\\n%s\\n%s\\n%s\\n%s\\n'",
    );
    expect(reviewVerificationRunner).toContain(
      'branch_side="$(sed -n 5p <<< "${weaken_pair}")"',
    );
    expect(reviewVerificationRunner).toContain('branch: (if $bs == ""');
    // R32-2: the ack remedy must not lean on the rejection document's
    // tail window for the file list — a long list is cut from the front
    // there, and the agent would ack a list it never saw. The complete
    // measured list rides in its own workdir file.
    expect(reviewVerificationRunner).toContain(
      '> "${WORKDIR}/weaken-missing.txt"',
    );
    expect(reviewVerificationRunner).toContain(
      'the complete list is <workdir>/weaken-missing.txt',
    );
  });
});
